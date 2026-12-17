#!/usr/bin/env python3
"""Poll GitHub and run configured local commands for PR and issue activity."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import secrets
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any


STATE_VERSION = 1
MAX_ATTEMPTS = 3
MAX_PARALLEL_JOBS_LIMIT = 8
CANCEL_GRACE_SECONDS = 30
WORKER_TOKEN_PATTERN = re.compile(r"^[0-9a-f]{32}$")
ATTENTION_OUTCOMES = {"blocked", "needs_decision", "needs_new_head"}
MAX_COALESCED_EVENTS = 50
MAX_TERMINAL_JOBS_IN_STATE = 200
ARCHIVED_HANDLER_STATUSES = {
    "already_reviewed", "blocked", "clear", "complete", "failed",
    "needs_decision", "needs_new_head", "no_change", "posted", "skipped",
}
ALLOWED_EVENTS = {
    "pull_request_changed",
    "pull_request_reconcile",
    "pull_request_conflicted",
    "pull_request_comment",
    "pull_request_check_failed",
    "issue_changed",
    "issue_comment",
}
FAILED_CHECK_CONCLUSIONS = {"failure", "timed_out"}
NON_FAILED_CHECK_CONCLUSIONS = {
    "success",
    "neutral",
    "cancelled",
    "skipped",
    "action_required",
    "stale",
}
IN_PROGRESS_CHECK_STATUSES = {
    "queued",
    "in_progress",
    "waiting",
    "requested",
    "pending",
}
REPOSITORY_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
ORGANIZATION_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+/\*$")
RULE_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+$")
CONFLICT_SEARCH = """query($q:String!,$after:String){
  search(query:$q,type:ISSUE,first:100,after:$after){
    issueCount pageInfo{hasNextPage endCursor}
    nodes{... on PullRequest{
      number url isDraft author{login} repository{nameWithOwner}
      headRefOid baseRef{target{oid}} mergeable mergeStateStatus
    }}
  }
}"""
CONFLICT_RECHECK = """query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){state author{login} mergeable}
  }
}"""


class RunnerError(RuntimeError):
    """A concise operational error safe to print to the terminal."""


class RunLock:
    def __init__(self) -> None:
        self.handle: Any = None
        self.acquired = False

    def __enter__(self) -> "RunLock":
        directory = state_directory()
        directory.mkdir(parents=True, exist_ok=True)
        self.handle = (directory / "run.lock").open("a+", encoding="utf-8")
        try:
            fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return self
        self.acquired = True
        return self

    def __exit__(self, *_: object) -> None:
        if self.handle is None:
            return
        if self.acquired:
            fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
        self.handle.close()


class StateLock:
    """Serializes every read-modify-write of state.json across the poller and job workers."""

    def __enter__(self) -> "StateLock":
        directory = state_directory()
        directory.mkdir(parents=True, exist_ok=True)
        self.handle = (directory / "state.lock").open("a+", encoding="utf-8")
        fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX)
        return self

    def __exit__(self, *_: object) -> None:
        fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
        self.handle.close()


class Cancelled(Exception):
    """The worker received SIGTERM, usually because its PR moved to a newer head."""


CANCEL_SIGNAL = {"received": False}


def note_cancel(_signal_number: int, _frame: Any) -> None:
    CANCEL_SIGNAL["received"] = True


def worker_lock_path(token: str) -> Path:
    return state_directory() / "workers" / f"{token}.lock"


def hold_worker_lock(token: str) -> int:
    """Create and lock a job's liveness file; the lock lives as long as any holder of the descriptor."""
    directory = state_directory() / "workers"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(worker_lock_path(token), os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return descriptor


def worker_alive(job: dict[str, Any]) -> bool:
    worker = job.get("worker")
    token = worker.get("token") if isinstance(worker, dict) else None
    if not isinstance(token, str) or not WORKER_TOKEN_PATTERN.fullmatch(token):
        return False
    path = worker_lock_path(token)
    try:
        descriptor = os.open(path, os.O_RDWR)
    except FileNotFoundError:
        return False
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        path.unlink(missing_ok=True)
        return False
    finally:
        os.close(descriptor)


def owns_job(job: Any, token: str) -> bool:
    return (
        isinstance(job, dict)
        and job.get("status") == "running"
        and isinstance(job.get("worker"), dict)
        and job["worker"].get("token") == token
    )


def now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def state_directory() -> Path:
    override = os.environ.get("GITHUB_LOCAL_RUNNER_STATE_DIR")
    if override:
        return Path(override).expanduser()
    new_dir = (
        Path.home() / "Library" / "Application Support" / "Local Automation" / "github"
    )
    legacy_dir = (
        Path.home() / "Library" / "Application Support" / "GitHub Local Runner"
    )
    # A worker may create a folder under the new root before the runner state moves.
    # Keep using the populated legacy store until a new state.json really exists.
    if (legacy_dir / "state.json").is_file() and not (new_dir / "state.json").is_file():
        return legacy_dir
    if not new_dir.exists() and legacy_dir.exists():
        return legacy_dir
    return new_dir


def reset_error_log() -> None:
    path = os.environ.get("GITHUB_LOCAL_RUNNER_ERROR_LOG")
    if path:
        try:
            Path(path).write_text("", encoding="utf-8")
        except OSError:
            pass


def write_error_log(message: str) -> None:
    path = os.environ.get("GITHUB_LOCAL_RUNNER_ERROR_LOG")
    if path:
        try:
            error_path = Path(path)
            error_path.write_text(message.rstrip() + "\n", encoding="utf-8")
            error_path.chmod(0o600)
        except OSError:
            pass


def has_terminal_failures() -> bool:
    try:
        state = load_state()
    except (OSError, RunnerError):
        return False
    return any(
        job.get("status") == "failed_terminal"
        for job in state["jobs"].values()
        if isinstance(job, dict)
    )


def run_command(
    command: list[str],
    *,
    cwd: Path | None = None,
    stdin: str | None = None,
    timeout: int = 60,
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            command,
            cwd=cwd,
            input=stdin,
            text=True,
            capture_output=True,
            check=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        raise RunnerError(f"Command timed out: {command[0]}") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "no diagnostic output").strip()
        raise RunnerError(f"Command failed: {command[0]}\n{detail}") from exc


def load_json_text(text: str, source: str) -> Any:
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise RunnerError(f"{source} contains invalid JSON: {exc}") from exc


def load_config(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise RunnerError(f"Config file not found: {path}")
    value = load_json_text(path.read_text(encoding="utf-8"), str(path))
    if not isinstance(value, dict):
        raise RunnerError("Config must be a JSON object.")
    if not {"github_account", "rules"} <= set(value) <= {"github_account", "rules", "max_parallel_jobs"}:
        raise RunnerError("Config must contain github_account, rules, and optionally max_parallel_jobs.")
    account = value.get("github_account")
    rules = value.get("rules")
    if not isinstance(account, str) or not account:
        raise RunnerError("github_account must be a non-empty string.")
    if not isinstance(rules, list) or not rules:
        raise RunnerError("rules must be a non-empty array.")
    parallel = value.get("max_parallel_jobs", 1)
    if type(parallel) is not int or not 1 <= parallel <= MAX_PARALLEL_JOBS_LIMIT:
        raise RunnerError(f"max_parallel_jobs must be between 1 and {MAX_PARALLEL_JOBS_LIMIT}.")

    names: set[str] = set()
    for index, rule in enumerate(rules):
        validate_rule(rule, index)
        if (ORGANIZATION_PATTERN.fullmatch(rule["repository"])
                and rule["event"] in {"pull_request_comment", "pull_request_reconcile"}
                and rule.get("pull_request_authors") != [account]):
            raise RunnerError(f"Rule {rule['name']} requires the signed-in account as its sole PR author.")
        if rule["name"] in names:
            raise RunnerError(f"Rule name is duplicated: {rule['name']}")
        names.add(rule["name"])
    for rule in rules:
        for target in rule.get("supersedes_rules", []):
            if target not in names:
                raise RunnerError(
                    f"Rule {rule['name']} supersedes unknown rule {target}."
                )
            if target == rule["name"]:
                raise RunnerError(f"Rule {rule['name']} cannot supersede itself.")
            target_rule = next(item for item in rules if item["name"] == target)
            if target_rule["repository"] != rule["repository"]:
                raise RunnerError(
                    f"Rule {rule['name']} cannot supersede a rule for another repository."
                )
        if rule.get("continue_partial") and not any(
            candidate["repository"] == rule["repository"]
            and candidate["event"] == "pull_request_reconcile"
            and candidate.get("continue_partial", False)
            for candidate in rules
        ):
            raise RunnerError(
                f"Rule {rule['name']} continue_partial requires a pull_request_reconcile rule for its repository."
            )
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for rule in rules:
        group = rule.get("coalesce_group")
        if group:
            groups.setdefault((rule["repository"], group), []).append(rule)
    for (_repository, group), grouped_rules in groups.items():
        reference = grouped_rules[0]
        for rule in grouped_rules[1:]:
            issue_group = reference["event"].startswith("issue_") and rule["event"].startswith("issue_")
            comparable = [
                "repository",
                "command",
                "working_directory",
                "timeout_seconds",
                "settle_seconds",
                "mention_only",
                "cancel_superseded",
                "include_drafts",
                "continue_partial",
                "preserve_comment_on_head_change",
                "preserve_comment_on_close",
            ]
            if not issue_group:
                comparable.extend(("actors", "pull_request_authors"))
            defaults = {
                "timeout_seconds": 900,
                "settle_seconds": 0,
                "mention_only": False,
                "cancel_superseded": False,
                "include_drafts": False,
                "continue_partial": False,
                "preserve_comment_on_head_change": False,
                "preserve_comment_on_close": False,
            }
            if any(
                rule.get(field, defaults.get(field))
                != reference.get(field, defaults.get(field))
                for field in comparable
            ):
                raise RunnerError(
                    f"Rules in coalesce_group {group} must share their repository, "
                    "command, working directory, timeout, settle window, and PR filters."
                )
            if reference["event"].startswith("issue_") != rule["event"].startswith("issue_"):
                raise RunnerError(f"Rules in coalesce_group {group} cannot mix issues and PRs.")
    return value


def validate_rule(rule: Any, index: int) -> None:
    if not isinstance(rule, dict):
        raise RunnerError(f"Rule {index + 1} must be a JSON object.")
    allowed = {
        "name",
        "repository",
        "event",
        "actors",
        "pull_request_authors",
        "issue_authors",
        "command",
        "working_directory",
        "timeout_seconds",
        "settle_seconds",
        "supersedes_rules",
        "coalesce_group",
        "seed_existing",
        "mention_only",
        "run_first",
        "cancel_superseded",
        "include_drafts",
        "continue_partial",
        "coalesce_reconciliation_wakes",
        "preserve_comment_on_head_change",
        "preserve_comment_on_close",
    }
    unknown = set(rule) - allowed
    required = {"name", "repository", "event", "command", "working_directory"}
    missing = required - set(rule)
    if missing or unknown:
        raise RunnerError(
            f"Rule {index + 1} has invalid fields; missing={sorted(missing)}, "
            f"unknown={sorted(unknown)}."
        )
    name = rule["name"]
    repository = rule["repository"]
    event = rule["event"]
    command = rule["command"]
    working_directory = rule["working_directory"]
    if not isinstance(name, str) or not RULE_NAME_PATTERN.fullmatch(name):
        raise RunnerError(f"Rule {index + 1} has an invalid name.")
    organization_rule = isinstance(repository, str) and ORGANIZATION_PATTERN.fullmatch(repository)
    if not isinstance(repository, str) or not (
        REPOSITORY_PATTERN.fullmatch(repository)
        or (event in {"pull_request_conflicted", "pull_request_comment", "pull_request_reconcile"}
            and organization_rule)
    ):
        raise RunnerError(f"Rule {name} repository must be owner/name, or owner/* for supported PR events.")
    if not isinstance(event, str) or event not in ALLOWED_EVENTS:
        raise RunnerError(f"Rule {name} has unsupported event {event!r}.")
    if not isinstance(command, list) or not command or not all(
        isinstance(argument, str) and argument for argument in command
    ):
        raise RunnerError(f"Rule {name} command must be a non-empty string array.")
    for argument in command:
        if "{" in argument or "}" in argument:
            placeholder = "{issue_number}" if event.startswith("issue_") else "{pr_number}"
            if argument != placeholder:
                raise RunnerError(
                    f"Rule {name} may only use {placeholder} as a complete argument."
                )
    if not isinstance(working_directory, str):
        raise RunnerError(f"Rule {name} working_directory must be a string.")
    cwd = Path(working_directory).expanduser()
    if not cwd.is_dir():
        raise RunnerError(f"Rule {name} working_directory does not exist: {cwd}")
    actors = rule.get("actors")
    if actors is not None and (
        not isinstance(actors, list)
        or not actors
        or not all(isinstance(actor, str) and actor for actor in actors)
    ):
        raise RunnerError(f"Rule {name} actors must be a non-empty string array.")
    pull_request_authors = rule.get("pull_request_authors")
    if pull_request_authors is not None and (
        not isinstance(pull_request_authors, list)
        or not pull_request_authors
        or not all(
            isinstance(author, str) and author for author in pull_request_authors
        )
    ):
        raise RunnerError(
            f"Rule {name} pull_request_authors must be a non-empty string array."
        )
    issue_authors = rule.get("issue_authors")
    if issue_authors is not None and (
        not isinstance(issue_authors, list)
        or not issue_authors
        or not all(isinstance(author, str) and author for author in issue_authors)
    ):
        raise RunnerError(f"Rule {name} issue_authors must be a non-empty string array.")
    if issue_authors is not None and not event.startswith("issue_"):
        raise RunnerError(f"Rule {name} issue_authors applies only to issue events.")
    if pull_request_authors is not None and event.startswith("issue_"):
        raise RunnerError(f"Rule {name} pull_request_authors applies only to PR events.")
    mention_only = rule.get("mention_only", False)
    if type(mention_only) is not bool:
        raise RunnerError(f"Rule {name} mention_only must be true or false.")
    if mention_only and event not in {"pull_request_comment", "issue_comment"}:
        raise RunnerError(f"Rule {name} mention_only applies only to comment events.")
    if mention_only and actors is None:
        raise RunnerError(f"Rule {name} mention_only requires an actors allowlist.")
    timeout = rule.get("timeout_seconds", 900)
    if type(timeout) is not int or not 1 <= timeout <= 86_400:
        raise RunnerError(f"Rule {name} timeout_seconds must be between 1 and 86400.")
    settle = rule.get("settle_seconds", 0)
    if type(settle) is not int or not 0 <= settle <= 3_600:
        raise RunnerError(f"Rule {name} settle_seconds must be between 0 and 3600.")
    coalesce_group = rule.get("coalesce_group")
    if coalesce_group is not None and (
        not isinstance(coalesce_group, str)
        or not RULE_NAME_PATTERN.fullmatch(coalesce_group)
    ):
        raise RunnerError(f"Rule {name} coalesce_group has an invalid name.")
    seed_existing = rule.get("seed_existing", False)
    if type(seed_existing) is not bool:
        raise RunnerError(f"Rule {name} seed_existing must be true or false.")
    if seed_existing and event != "pull_request_changed":
        raise RunnerError(
            f"Rule {name} seed_existing is only valid for pull_request_changed."
        )
    include_drafts = rule.get("include_drafts", False)
    if type(include_drafts) is not bool:
        raise RunnerError(f"Rule {name} include_drafts must be true or false.")
    if include_drafts and event not in {"pull_request_changed", "pull_request_reconcile", "pull_request_comment", "pull_request_check_failed", "pull_request_conflicted"}:
        raise RunnerError(
            f"Rule {name} include_drafts is only valid for PR change, comment, check failure, or conflict events."
        )
    continue_partial = rule.get("continue_partial", False)
    if type(continue_partial) is not bool:
        raise RunnerError(f"Rule {name} continue_partial must be true or false.")
    if continue_partial and event.startswith("issue_"):
        raise RunnerError(f"Rule {name} continue_partial applies only to PR events.")
    coalesce_wakes = rule.get("coalesce_reconciliation_wakes", False)
    if type(coalesce_wakes) is not bool or (coalesce_wakes and (
        event != "pull_request_reconcile" or not continue_partial or coalesce_group is not None or settle != 0
    )):
        raise RunnerError(f"Rule {name} coalesce_reconciliation_wakes requires an ungrouped PR reconciliation rule with continue_partial and no settle delay.")
    if type(rule.get("run_first", False)) is not bool:
        raise RunnerError(f"Rule {name} run_first must be true or false.")
    cancel_superseded = rule.get("cancel_superseded", False)
    if type(cancel_superseded) is not bool:
        raise RunnerError(f"Rule {name} cancel_superseded must be true or false.")
    if cancel_superseded and event.startswith("issue_"):
        raise RunnerError(f"Rule {name} cancel_superseded applies only to PR events.")
    preserve = rule.get("preserve_comment_on_head_change", False)
    if type(preserve) is not bool or (preserve and event != "pull_request_comment"):
        raise RunnerError(f"Rule {name} preserve_comment_on_head_change applies only to PR comments.")
    preserve_closed = rule.get("preserve_comment_on_close", False)
    if type(preserve_closed) is not bool or (preserve_closed and (
            event != "pull_request_comment" or cancel_superseded)):
        raise RunnerError(f"Rule {name} preserve_comment_on_close requires PR comments without cancellation.")
    supersedes = rule.get("supersedes_rules")
    if supersedes is not None and (
        not isinstance(supersedes, list)
        or not supersedes
        or not all(
            isinstance(target, str) and RULE_NAME_PATTERN.fullmatch(target)
            for target in supersedes
        )
        or len(set(supersedes)) != len(supersedes)
    ):
        raise RunnerError(
            f"Rule {name} supersedes_rules must be a unique, non-empty rule-name array."
        )


def require_tools() -> None:
    if shutil.which("gh") is None:
        raise RunnerError("Missing required command: gh")


def validate_commands(config: dict[str, Any]) -> None:
    for rule in config["rules"]:
        program = rule["command"][0]
        if "/" in program:
            path = Path(program).expanduser()
            if not path.is_absolute():
                path = Path(rule["working_directory"]).expanduser() / path
            valid = path.is_file() and os.access(path, os.X_OK)
        else:
            valid = shutil.which(program) is not None
        if not valid:
            raise RunnerError(
                f"Rule {rule['name']} command is not executable: {program}"
            )
        if (re.fullmatch(r"python(?:\d+(?:\.\d+)*)?|node(?:js)?", Path(program).name)
                and len(rule["command"]) > 1
                and not rule["command"][1].startswith("-")):
            script = Path(rule["command"][1]).expanduser()
            if not script.is_absolute():
                script = Path(rule["working_directory"]).expanduser() / script
            if not script.is_file():
                raise RunnerError(f"Rule {rule['name']} script does not exist: {script}")


def verify_identity(account: str) -> None:
    actual = run_command(["gh", "api", "user", "--jq", ".login"]).stdout.strip()
    if actual != account:
        raise RunnerError(
            f"GitHub account is {actual or 'unknown'}, expected {account}. No action ran."
        )


def gh_list(
    endpoint: str, fields: list[str], *, item_key: str | None = None
) -> list[dict[str, Any]]:
    command = [
        "gh",
        "api",
        "--method",
        "GET",
        endpoint,
        "--paginate",
        "--slurp",
    ]
    for field in fields:
        command.extend(["-f", field])
    pages = load_json_text(run_command(command).stdout, f"gh api {endpoint}")
    if not isinstance(pages, list):
        raise RunnerError(f"GitHub returned an unexpected response for {endpoint}.")
    items: list[dict[str, Any]] = []
    for page in pages:
        if item_key is None:
            if not isinstance(page, list) or not all(
                isinstance(item, dict) for item in page
            ):
                raise RunnerError(f"GitHub returned an invalid page for {endpoint}.")
            items.extend(page)
            continue
        if not isinstance(page, dict):
            raise RunnerError(f"GitHub returned an invalid page for {endpoint}.")
        chunk = page.get(item_key)
        if not isinstance(chunk, list) or not all(
            isinstance(item, dict) for item in chunk
        ):
            raise RunnerError(f"GitHub returned an invalid page for {endpoint}.")
        items.extend(chunk)
    return items


def list_pull_requests(repository: str) -> list[dict[str, Any]]:
    values = gh_list(
        f"repos/{repository}/pulls",
        ["state=open", "sort=updated", "direction=asc", "per_page=100"],
    )
    result: list[dict[str, Any]] = []
    for value in values:
        head = value.get("head")
        user = value.get("user")
        number = value.get("number")
        head_sha = head.get("sha") if isinstance(head, dict) else None
        author = user.get("login") if isinstance(user, dict) else None
        if (
            type(number) is not int
            or not isinstance(head_sha, str)
            or not re.fullmatch(r"[0-9a-fA-F]{40}", head_sha)
            or not isinstance(author, str)
            or not isinstance(value.get("html_url"), str)
        ):
            raise RunnerError(f"GitHub returned incomplete PR metadata for {repository}.")
        result.append(
            {
                "number": number,
                "head_sha": head_sha.lower(),
                "author": author,
                "draft": bool(value.get("draft")),
                "url": value["html_url"],
                "updated_at": value.get("updated_at"),
                "raw": value,
            }
        )
    return result


def normalize_issue(repository: str, value: dict[str, Any]) -> dict[str, Any]:
    number = value.get("number")
    user = value.get("user")
    author = user.get("login") if isinstance(user, dict) else None
    title = value.get("title")
    body = value.get("body")
    url = value.get("html_url")
    created_at = value.get("created_at")
    updated_at = value.get("updated_at")
    if (
        type(number) is not int
        or number < 1
        or not isinstance(author, str)
        or not isinstance(title, str)
        or body is not None and not isinstance(body, str)
        or not isinstance(url, str)
        or not isinstance(created_at, str)
        or not isinstance(updated_at, str)
    ):
        raise RunnerError(f"GitHub returned incomplete issue metadata for {repository}.")
    parse_time(created_at, "Issue creation")
    parse_time(updated_at, "Issue update")
    digest = hashlib.sha256(
        json.dumps([title, body or ""], ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    return {
        "number": number,
        "author": author,
        "url": url,
        "created_at": created_at,
        "updated_at": updated_at,
        "content_sha256": digest,
        "is_pull_request": "pull_request" in value,
    }


def list_issues(repository: str, cursor: str | None = None) -> list[dict[str, Any]]:
    fields = ["state=all", "sort=updated", "direction=asc", "per_page=100"]
    if cursor is not None:
        fields.insert(0, f"since={comments_since(cursor)}")
    values = gh_list(f"repos/{repository}/issues", fields)
    return [normalize_issue(repository, value) for value in values]


def get_issue(repository: str, number: int) -> dict[str, Any]:
    value = load_json_text(
        run_command(["gh", "api", f"repos/{repository}/issues/{number}"]).stdout,
        f"Issue {repository}#{number}",
    )
    if not isinstance(value, dict):
        raise RunnerError(f"GitHub returned an invalid issue for {repository}#{number}.")
    issue = normalize_issue(repository, value)
    if issue["number"] != number:
        raise RunnerError(f"GitHub returned the wrong issue for {repository}#{number}.")
    return issue


def list_check_runs(repository: str, head_sha: str) -> list[dict[str, Any]]:
    return gh_list(
        f"repos/{repository}/commits/{head_sha}/check-runs",
        ["filter=latest", "per_page=100"],
        item_key="check_runs",
    )


def parse_time(value: str, source: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, ValueError) as exc:
        raise RunnerError(f"{source} has an invalid timestamp.") from exc
    if parsed.tzinfo is None:
        raise RunnerError(f"{source} timestamp must include a timezone.")
    return parsed.astimezone(timezone.utc)


def comments_since(cursor: str) -> str:
    value = parse_time(cursor, "Comment cursor") - timedelta(minutes=10)
    return value.isoformat().replace("+00:00", "Z")


def list_comments(
    repository: str,
    cursor: str | None,
    pull_requests: list[dict[str, Any]],
) -> list[tuple[str, dict[str, Any]]]:
    fields = ["sort=created", "direction=asc", "per_page=100"]
    if cursor is not None:
        fields.insert(0, f"since={comments_since(cursor)}")
    conversation = gh_list(f"repos/{repository}/issues/comments", fields)
    review = gh_list(f"repos/{repository}/pulls/comments", fields)
    summaries = []
    for pull_request in pull_requests:
        summaries.extend(
            gh_list(
                f"repos/{repository}/pulls/{pull_request['number']}/reviews",
                ["per_page=100"],
            )
        )
    return [("conversation", item) for item in conversation] + [
        ("review", item) for item in review
    ] + [
        ("review_summary", item)
        for item in summaries
        if isinstance(item.get("body"), str) and item["body"].strip()
    ]


def empty_state() -> dict[str, Any]:
    return {"version": STATE_VERSION, "repositories": {}, "jobs": {}}


def load_state() -> dict[str, Any]:
    path = state_directory() / "state.json"
    if not path.is_file():
        raise RunnerError(f"State is not initialized; run seed first. Expected {path}")
    value = load_json_text(path.read_text(encoding="utf-8"), str(path))
    if (
        not isinstance(value, dict)
        or value.get("version") != STATE_VERSION
        or not isinstance(value.get("repositories"), dict)
        or not isinstance(value.get("jobs"), dict)
    ):
        raise RunnerError(f"State at {path} has an unsupported shape.")
    return value


def save_state(state: dict[str, Any]) -> None:
    directory = state_directory()
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", dir=directory, prefix="state-", delete=False
    ) as temporary:
        json.dump(state, temporary, indent=2, sort_keys=True)
        temporary.write("\n")
        temporary.flush()
        os.fsync(temporary.fileno())
        temporary_path = Path(temporary.name)
    temporary_path.chmod(0o600)
    os.replace(temporary_path, directory / "state.json")


def repositories(config: dict[str, Any]) -> list[str]:
    return sorted({rule["repository"] for rule in config["rules"]
                   if REPOSITORY_PATTERN.fullmatch(rule["repository"])})


def repository_matches(rule: dict[str, Any], repository: str) -> bool:
    selector = rule["repository"]
    return selector == repository or (
        rule["event"] in {"pull_request_conflicted", "pull_request_comment", "pull_request_reconcile"}
        and selector.casefold() == (repository.split("/", 1)[0] + "/*").casefold()
    )


def authored_pr_organizations(config: dict[str, Any]) -> list[str]:
    return sorted({rule["repository"].split("/", 1)[0] for rule in config["rules"]
                   if rule["event"] in {"pull_request_comment", "pull_request_reconcile"}
                   and ORGANIZATION_PATTERN.fullmatch(rule["repository"])})


def prepare_authored_pr_baselines(config: dict[str, Any], state: dict[str, Any], timestamp: str) -> None:
    baselines = state.setdefault("authored_pr_baselines", {})
    for organization in authored_pr_organizations(config):
        baselines.setdefault(organization.casefold(), timestamp)


def conflict_organizations(config: dict[str, Any]) -> list[str]:
    return sorted({rule["repository"].split("/", 1)[0] for rule in config["rules"]
                   if rule["event"] == "pull_request_conflicted"
                   and ORGANIZATION_PATTERN.fullmatch(rule["repository"])})


def list_authored_pull_requests(organization: str, account: str) -> list[dict[str, Any]]:
    """A complete org-wide snapshot; an incomplete page must never clear an episode."""
    query = f"org:{organization} is:pr is:open author:{account}"
    cursor = None
    result: list[dict[str, Any]] = []
    while True:
        command = ["gh", "api", "graphql", "-f", "query=" + CONFLICT_SEARCH,
                   "-f", "q=" + query]
        if cursor is not None:
            command += ["-f", "after=" + cursor]
        body = load_json_text(run_command(command).stdout, "GitHub conflict search")
        if not isinstance(body, dict) or body.get("errors"):
            raise RunnerError("GitHub conflict search returned errors; no conflict state advanced.")
        search = (body.get("data") or {}).get("search")
        if not isinstance(search, dict) or not isinstance(search.get("issueCount"), int) \
                or search["issueCount"] > 1000 or not isinstance(search.get("nodes"), list):
            raise RunnerError("GitHub conflict search was incomplete; no conflict state advanced.")
        page = search.get("pageInfo")
        if not isinstance(page, dict) or type(page.get("hasNextPage")) is not bool:
            raise RunnerError("GitHub conflict search has no valid page cursor.")
        for node in search["nodes"]:
            if not isinstance(node, dict):
                raise RunnerError("GitHub conflict search returned an incomplete PR.")
            repo = (node.get("repository") or {}).get("nameWithOwner")
            author = (node.get("author") or {}).get("login")
            head, base = node.get("headRefOid"), ((node.get("baseRef") or {}).get("target") or {}).get("oid")
            number, url = node.get("number"), node.get("url")
            if not isinstance(repo, str) or repo.split("/", 1)[0].casefold() != organization.casefold() \
                    or not REPOSITORY_PATTERN.fullmatch(repo) or author != account \
                    or type(number) is not int or number < 1 \
                    or not isinstance(url, str) or url.casefold() != f"https://github.com/{repo}/pull/{number}".casefold() \
                    or type(node.get("isDraft")) is not bool \
                    or node.get("mergeable") not in {"CONFLICTING", "MERGEABLE", "UNKNOWN"} \
                    or not isinstance(node.get("mergeStateStatus"), str):
                raise RunnerError("GitHub conflict search returned malformed PR metadata.")
            if node["mergeable"] == "CONFLICTING" and (
                    not isinstance(head, str) or not re.fullmatch(r"[0-9a-fA-F]{40}", head)
                    or not isinstance(base, str) or not re.fullmatch(r"[0-9a-fA-F]{40}", base)):
                raise RunnerError("GitHub conflict search returned a conflict without valid branch commits.")
            result.append({"repository": repo, "number": number, "url": url,
                           "author": author, "head_sha": head.lower() if isinstance(head, str) else None,
                           "base_sha": base.lower() if isinstance(base, str) else None,
                           "draft": node["isDraft"], "mergeable": node["mergeable"]})
        if not page["hasNextPage"]:
            if len(result) != search["issueCount"]:
                raise RunnerError("GitHub conflict search count changed during paging; retry next poll.")
            return result
        next_cursor = page.get("endCursor")
        if not isinstance(next_cursor, str) or not next_cursor or next_cursor == cursor:
            raise RunnerError("GitHub conflict search pagination stalled.")
        cursor = next_cursor


def recheck_absent_conflict(key: str, account: str) -> str:
    """Search may lag; only a direct PR lookup can retire an absent episode."""
    repository, number_text = key.split("#", 1)
    owner, name = repository.split("/", 1)
    command = ["gh", "api", "graphql", "-f", "query=" + CONFLICT_RECHECK,
               "-f", "owner=" + owner, "-f", "name=" + name,
               "-F", "number=" + number_text]
    body = load_json_text(run_command(command).stdout, "GitHub conflict recheck")
    if not isinstance(body, dict) or body.get("errors") or not isinstance(body.get("data"), dict):
        raise RunnerError("GitHub conflict recheck was incomplete; no conflict state advanced.")
    repo = body["data"].get("repository")
    if not isinstance(repo, dict):
        raise RunnerError("GitHub conflict recheck could not find the repository.")
    pr = repo.get("pullRequest")
    if pr is None:
        return "closed"
    if not isinstance(pr, dict) or (pr.get("author") or {}).get("login") != account \
            or pr.get("state") not in {"OPEN", "CLOSED", "MERGED"}:
        raise RunnerError("GitHub conflict recheck returned ambiguous PR metadata.")
    if pr["state"] != "OPEN":
        return "closed"
    if pr.get("mergeable") not in {"CONFLICTING", "MERGEABLE", "UNKNOWN"}:
        raise RunnerError("GitHub conflict recheck returned ambiguous mergeability.")
    return pr["mergeable"]


def retire_conflict_jobs(config: dict[str, Any], state: dict[str, Any], key: str) -> None:
    cancellable = {rule["name"] for rule in config["rules"]
                   if rule["event"] == "pull_request_conflicted" and rule.get("cancel_superseded", False)}
    for job in state["jobs"].values():
        event = job.get("event")
        if not isinstance(event, dict) or event.get("event") != "pull_request_conflicted":
            continue
        pr = event.get("pull_request") or {}
        if f"{event.get('repository')}#{pr.get('number')}" != key:
            continue
        if job.get("status") in {"pending", "failed_retryable"}:
            job["status"] = "superseded"
            job["superseded_at"] = now()
            job["superseded_by"] = "conflict-cleared"
        elif job.get("status") == "running" and job.get("rule") in cancellable:
            job["cancel_requested"] = "conflict-cleared"


def discover_conflicts(config: dict[str, Any], state: dict[str, Any], organization: str) -> None:
    prs = list_authored_pull_requests(organization, config["github_account"])
    episodes = state.setdefault("conflict_episodes", {})
    seen: set[str] = set()
    for pr in prs:
        key = f"{pr['repository']}#{pr['number']}"
        seen.add(key)
        if pr["mergeable"] == "UNKNOWN":
            continue
        if pr["mergeable"] != "CONFLICTING":
            if key in episodes and episodes[key]["active"]:
                episodes[key]["active"] = False
                retire_conflict_jobs(config, state, key)
            continue
        event = {
            "schema_version": 1,
            "event": "pull_request_conflicted",
            "repository": pr["repository"],
            "pull_request": {"number": pr["number"], "url": pr["url"],
                             "head_sha": pr["head_sha"], "base_sha": pr["base_sha"],
                             "author": pr["author"], "draft": pr["draft"]},
        }
        rules = matching_rules(config, pr["repository"], event)
        if not rules:
            continue
        record = episodes.setdefault(key, {"generation": 0, "active": False})
        revision = f"{pr['head_sha']}:{pr['base_sha']}"
        if record["active"]:
            if record.get("ambiguous_history"):
                continue
            # A completed repair that remains conflicted may have an uncertain project
            # effect. Replaying it after a base-only move is unsafe; a new PR head or
            # a clean interval is the next safe trigger.
            if record.get("head_sha") is None:
                prior = [job for job in state["jobs"].values()
                         if any(event.get("id", "").startswith(
                             f"pull_request_conflicted:{key}:{record['generation']}:")
                             for event in job_events(job))]
                if prior:
                    last = max(prior, key=lambda job: job.get("queued_at", ""))
                    old_event = next(event for event in job_events(last)
                                     if event.get("id", "").startswith(
                                         f"pull_request_conflicted:{key}:{record['generation']}:"))
                    record["head_sha"] = old_event["pull_request"]["head_sha"]
                else:
                    # Old terminal jobs may have been pruned. We cannot distinguish
                    # a new head from the same unresolved delivery; keep the episode
                    # for manual review until GitHub reports a clean interval.
                    record["ambiguous_history"] = True
                    continue
            if record["head_sha"] == pr["head_sha"]:
                continue
            record["head_sha"] = pr["head_sha"]
            event["id"] = f"pull_request_conflicted:{key}:{record['generation']}:{revision}"
            queue_event(state, rules, event, config)
            continue
        record["generation"] += 1
        record["active"] = True
        record["head_sha"] = pr["head_sha"]
        record.pop("ambiguous_history", None)
        event["id"] = f"pull_request_conflicted:{key}:{record['generation']}:{revision}"
        queue_event(state, rules, event, config)
    for key, record in episodes.items():
        if key.split("/", 1)[0].casefold() == organization.casefold() \
                and key not in seen and record["active"]:
            if recheck_absent_conflict(key, config["github_account"]) in {"closed", "MERGEABLE"}:
                record["active"] = False
                retire_conflict_jobs(config, state, key)


def initial_repository_state(
    pull_requests: list[dict[str, Any]], *, baseline_heads: bool = True
) -> dict[str, Any]:
    timestamp = now()
    return {
        "pull_request_heads": (
            {str(pr["number"]): pr["head_sha"] for pr in pull_requests if not pr["draft"]}
            if baseline_heads else {}
        ),
        "draft_including_pull_request_heads": (
            {str(pr["number"]): pr["head_sha"] for pr in pull_requests}
            if baseline_heads else {}
        ),
        "comment_baseline": timestamp,
        "comment_cursor": timestamp,
        "seen_comment_ids": [],
        "comment_versions": {},
        "comment_versions_initialized": True,
        "seen_check_run_ids": [],
        "check_runs_initialized": False,
    }


def has_issue_rules(config: dict[str, Any], repository: str) -> bool:
    return any(
        rule["repository"] == repository and rule["event"].startswith("issue_")
        for rule in config["rules"]
    )


def scans_draft_check_failures(config: dict[str, Any], repository: str) -> bool:
    return any(
        rule["repository"] == repository
        and rule["event"] == "pull_request_check_failed"
        and rule.get("include_drafts", False)
        for rule in config["rules"]
    )


def draft_including_rule_names(config: dict[str, Any]) -> set[str]:
    return {
        rule["name"] for rule in config["rules"] if rule.get("include_drafts", False)
    }


def initialize_issue_state(repo_state: dict[str, Any], repository: str) -> None:
    # An explicit baseline prevents activating a rule from replaying old issues.
    baseline_started_at = now()
    issues = list_issues(repository)
    repo_state["issue_versions"] = {
        str(issue["number"]): issue["content_sha256"]
        for issue in issues
        if not issue["is_pull_request"]
        and parse_time(issue["created_at"], "Issue creation")
        < parse_time(baseline_started_at, "Issue baseline").replace(microsecond=0)
    }
    repo_state["issue_cursor"] = baseline_started_at
    repo_state["issue_comment_cursor"] = repo_state["issue_cursor"]
    repo_state["seen_issue_comment_ids"] = []
    repo_state["issue_comment_versions"] = {}


def seed(config: dict[str, Any]) -> int:
    path = state_directory() / "state.json"
    if path.exists():
        load_state()
        print(f"State already exists at {path}; nothing was reseeded.")
        return 0
    state = empty_state()
    for repository in repositories(config):
        recover_existing = any(
            rule["repository"] == repository
            and rule["event"] == "pull_request_changed"
            and rule.get("seed_existing", False)
            for rule in config["rules"]
        )
        state["repositories"][repository] = initial_repository_state(
            list_pull_requests(repository), baseline_heads=not recover_existing
        )
        if has_issue_rules(config, repository):
            initialize_issue_state(state["repositories"][repository], repository)
    save_state(state)
    print(f"Seeded {len(state['repositories'])} repository baseline(s); no action ran.")
    return 0


def matching_rules(
    config: dict[str, Any], repository: str, event: dict[str, Any],
    *, source_body: str | None = None,
) -> list[dict[str, Any]]:
    matches = []
    event_name = event["event"]
    actor = event.get("actor")
    pull = event.get("pull_request") if isinstance(event.get("pull_request"), dict) else {}
    pr_author = pull.get("author") if isinstance(pull, dict) else None
    issue = event.get("issue") if isinstance(event.get("issue"), dict) else {}
    issue_author = issue.get("author") if isinstance(issue, dict) else None
    for rule in config["rules"]:
        if rule["event"] != event_name or not repository_matches(rule, repository):
            continue
        allowed_actors = rule.get("actors")
        if allowed_actors is not None and actor not in allowed_actors:
            continue
        allowed_authors = rule.get("pull_request_authors")
        if allowed_authors is not None and pr_author not in allowed_authors:
            continue
        allowed_issue_authors = rule.get("issue_authors")
        if allowed_issue_authors is not None and issue_author not in allowed_issue_authors:
            continue
        if pull.get("draft") and not rule.get("include_drafts", False):
            continue
        if event_name == "issue_comment" and event.get("action") == "edited" and not rule.get("mention_only"):
            continue
        if rule.get("mention_only"):
            body = source_body
            if body is None:
                comment = event.get("comment")
                body = comment.get("body") if isinstance(comment, dict) else None
            if not isinstance(actor, str) or actor.casefold() == config["github_account"].casefold() or not mentions_account(body, config["github_account"]):
                continue
        matches.append(rule)
    return matches


def mentions_account(body: Any, account: str) -> bool:
    """A GitHub @handle, not part of an email address or longer username."""
    return isinstance(body, str) and re.search(
        rf"(?<![A-Za-z0-9-])@{re.escape(account)}(?![A-Za-z0-9-])",
        body,
        flags=re.IGNORECASE,
    ) is not None


def delivery_binding(config: dict[str, Any], rule: dict[str, Any]) -> str:
    """Bind a retry to the handler and permissions of its whole delivery group."""
    group = rule.get("coalesce_group")
    members = [rule] if not group else [
        item for item in config.get("rules", [rule])
        if item.get("coalesce_group") == group and item.get("repository") == rule.get("repository")
    ]
    fields = ("repository", "event", "coalesce_group", "actors", "pull_request_authors",
              "issue_authors", "include_drafts", "mention_only", "command", "working_directory")
    policies = sorted(json.dumps([member.get(key) for key in fields]) for member in members)
    return hashlib.sha256(json.dumps([config.get("github_account"), policies]).encode()).hexdigest()


def delivery_allowed(config, rule, job, binding: str) -> bool:
    if "delivery_binding" in job:
        return job["delivery_binding"] == binding
    # Legacy jobs can prove only the permissions in retained event metadata.
    # Missing evidence (for example a redacted mention) requires manual review.
    group = rule.get("coalesce_group")
    events = job_events(job)
    for event in events:
        if not isinstance(event.get("event"), str) or not isinstance(event.get("repository"), str):
            return False
        matches = matching_rules(config, event["repository"], event)
        if rule in matches:
            continue
        if not group or not any(item.get("coalesce_group") == group and
                                item["repository"] == rule["repository"] for item in matches):
            return False
    return bool(events)


def queue_event(
    state: dict[str, Any], rules: list[dict[str, Any]], event: dict[str, Any], config: dict[str, Any],
) -> None:
    for rule in rules:
        coalesce_group = rule.get("coalesce_group")
        scope = (
            f"group:{event['repository']}:{coalesce_group}"
            if coalesce_group
            else f"rule:{rule['name']}"
        )
        if any(flow_scope_matches(control, scope) for paused in state.get("paused_flows", [])
               for control in expand_flow_scope(paused, config)):
            skipped = state.setdefault("skipped_event_ids", {}).setdefault(scope, [])
            if event["id"] not in skipped:
                skipped.append(event["id"])
                del skipped[:-5000]
            continue
        if any(flow_scope_matches(control, scope) and event["id"] in skipped
               for saved_scope, skipped in state.get("skipped_event_ids", {}).items()
               for control in expand_flow_scope(saved_scope, config)):
            continue
        queued_at = datetime.now(timezone.utc)
        if any(
            job_matches_flow(scope, job, config)
            and event["id"] in {
                queued_event.get("id")
                for queued_event in job_events(job)
                if isinstance(queued_event, dict)
            }
            for job in state["jobs"].values()
        ):
            continue
        binding = delivery_binding(config, rule)
        if rule.get("coalesce_reconciliation_wakes") and event.get("event") == "pull_request_reconcile":
            # A pending reconciliation rechecks the whole durable PR case. Preserve
            # every wake identity, but do not reset retries or touch running jobs.
            carrier = next((candidate for candidate in state["jobs"].values()
                if candidate.get("rule") == rule["name"]
                and delivery_allowed(config, rule, candidate, binding)
                and candidate.get("status") == "pending"
                and candidate.get("attempts", 0) == 0
                and not candidate.get("started_at")
                and parse_time(candidate.get("not_before", candidate["queued_at"]), "Reconciliation wake due") <= queued_at
                and not candidate.get("coalesce_key")
                and len(job_events(candidate)) < MAX_COALESCED_EVENTS
                and isinstance(candidate.get("event"), dict)
                and candidate["event"].get("event") == "pull_request_reconcile"
                and (candidate["event"].get("action") == "closed") == (event.get("action") == "closed")
                and same_pull_request_version(candidate["event"], event)), None)
            if carrier is not None:
                carrier["delivery_binding"] = binding
                carrier.setdefault("events", job_events(carrier)).append(event)
                continue
        coalesce_key = None
        existing_job = None
        if coalesce_group:
            if "issue" in event:
                coalesce_key = ":".join(
                    (coalesce_group, event["repository"], "issue", str(event["issue"]["number"]))
                )
            else:
                pull_request = event["pull_request"]
                coalesce_key = ":".join(
                    (
                        coalesce_group,
                        event["repository"],
                        str(pull_request["number"]),
                        pull_request["head_sha"],
                    )
                )
                if event.get("event") == "pull_request_reconcile" and event.get("action") == "closed":
                    coalesce_key += ":closed"
            existing_job = next(
                (
                    candidate
                    for candidate in state["jobs"].values()
                    if candidate.get("coalesce_key") == coalesce_key
                    and delivery_allowed(config, rule, candidate, binding)
                    and candidate.get("status") in {"pending", "failed_retryable"}
                    and not candidate.get("closed_custody_only")
                    and len(job_events(candidate)) < MAX_COALESCED_EVENTS
                ),
                None,
            )
        if existing_job is not None:
            existing_job["delivery_binding"] = binding
            existing_job.setdefault("events", job_events(existing_job)).append(event)
            existing_job["status"] = "pending"
            existing_job["attempts"] = 0
            existing_job["queued_at"] = queued_at.isoformat().replace("+00:00", "Z")
            existing_job.pop("last_error", None)
            existing_job.pop("started_at", None)
            existing_job.pop("finished_at", None)
            settle_seconds = rule.get("settle_seconds", 0)
            if settle_seconds:
                existing_job["not_before"] = (
                    queued_at + timedelta(seconds=settle_seconds)
                ).isoformat().replace("+00:00", "Z")
            else:
                existing_job.pop("not_before", None)
            continue
        job_id_base = f"{rule['name']}:{event['id']}"
        job_id = job_id_base
        generation = 2
        while job_id in state["jobs"]:
            job_id = f"{job_id_base}:{generation}"
            generation += 1
        job = {
            "rule": rule["name"],
            "delivery_binding": binding,
            "event": event,
            "status": "pending",
            "attempts": 0,
            "queued_at": queued_at.isoformat().replace("+00:00", "Z"),
        }
        if coalesce_key:
            job["coalesce_group"] = coalesce_group
            job["coalesce_key"] = coalesce_key
            job["events"] = [event]
        settle_seconds = rule.get("settle_seconds", 0)
        if settle_seconds:
            job["not_before"] = (
                queued_at + timedelta(seconds=settle_seconds)
            ).isoformat().replace("+00:00", "Z")
        state["jobs"][job_id] = job


def job_events(job: dict[str, Any]) -> list[dict[str, Any]]:
    events = job.get("events")
    if isinstance(events, list):
        return [event for event in events if isinstance(event, dict)]
    event = job.get("event")
    return [event] if isinstance(event, dict) else []


def flow_scope_matches(configured: str, actual: str) -> bool:
    """Match a configured flow selector without combining jobs across repositories."""
    if configured == actual:
        return True
    if not configured.startswith("group:") or not actual.startswith("group:"):
        return False
    try:
        selector, group = configured.removeprefix("group:").split(":", 1)
        repository, actual_group = actual.removeprefix("group:").split(":", 1)
    except ValueError:
        return False
    if group != actual_group:
        return False
    if selector.casefold() == repository.casefold():
        return True
    return bool(ORGANIZATION_PATTERN.fullmatch(selector) and REPOSITORY_PATTERN.fullmatch(repository)
                and selector.casefold() == (repository.split("/", 1)[0] + "/*").casefold())


def expand_flow_scope(scope: str, config: dict[str, Any]) -> list[str]:
    """Keep old rule-scoped holds effective when their rule now belongs to a group."""
    if not scope.startswith("rule:"):
        return [scope]
    rule = next((rule for rule in config["rules"] if rule["name"] == scope.removeprefix("rule:")), None)
    if not rule or not rule.get("coalesce_group"):
        return [scope]
    return [scope, f"group:{rule['repository']}:{rule['coalesce_group']}"]


def job_scope(job: dict[str, Any]) -> str:
    events = job_events(job)
    repository = events[0].get("repository") if events else "unknown"
    group = job.get("coalesce_group")
    if not isinstance(group, str):
        coalesce_key = job.get("coalesce_key")
        group = coalesce_key.split(":", 1)[0] if isinstance(coalesce_key, str) else None
    return (
        f"group:{repository}:{group}"
        if group
        else f"rule:{job.get('rule', 'unknown')}"
    )


def job_matches_flow(scope: str, job: dict[str, Any], config: dict[str, Any]) -> bool:
    """Honor old rule-scoped jobs and pauses without rewriting queued events."""
    controls = expand_flow_scope(scope, config)
    actual_scope = job_scope(job)
    if any(flow_scope_matches(control, actual_scope) for control in controls):
        return True
    if actual_scope != f"rule:{job.get('rule', 'unknown')}":
        return False
    rule = next((rule for rule in config["rules"] if rule["name"] == job.get("rule")), None)
    events = job_events(job)
    repository = events[0].get("repository") if events else None
    if not rule or not rule.get("coalesce_group") or not isinstance(repository, str):
        return False
    configured = f"group:{rule['repository']}:{rule['coalesce_group']}"
    actual = f"group:{repository}:{rule['coalesce_group']}"
    return flow_scope_matches(configured, actual) and any(flow_scope_matches(control, actual) for control in controls)


def same_pull_request_version(
    first: dict[str, Any], second: dict[str, Any]
) -> bool:
    first_pr = first.get("pull_request")
    second_pr = second.get("pull_request")
    return (
        isinstance(first_pr, dict)
        and isinstance(second_pr, dict)
        and first.get("repository") == second.get("repository")
        and first_pr.get("number") == second_pr.get("number")
        and first_pr.get("head_sha") == second_pr.get("head_sha")
    )


def supersede_jobs_covered_by_completed_work(
    config: dict[str, Any], state: dict[str, Any]
) -> None:
    rules = {rule["name"]: rule for rule in config["rules"]}
    timestamp = now()
    for covering_id, covering_job in state["jobs"].items():
        if covering_job.get("status") != "complete" or covering_job.get("closed_custody_only") is True:
            continue
        rule = rules.get(covering_job.get("rule"))
        target_rules = set(rule.get("supersedes_rules", [])) if rule else set()
        if not target_rules:
            continue
        covering_event = covering_job.get("event")
        if not isinstance(covering_event, dict):
            continue
        for covered_job in state["jobs"].values():
            if (
                covered_job.get("rule") not in target_rules
                or covered_job.get("status") not in {"pending", "failed_retryable"}
                or covered_job.get("closed_custody_only") is True
            ):
                continue
            covered_event = covered_job.get("event")
            if not isinstance(covered_event, dict) or not same_pull_request_version(
                covering_event, covered_event
            ):
                continue
            covered_job["status"] = "superseded"
            covered_job["superseded_at"] = timestamp
            covered_job["superseded_by"] = covering_id
            covered_job.pop("last_error", None)


def supersede_stale_pull_request_jobs(
    config: dict[str, Any],
    state: dict[str, Any],
    repository: str,
    pull_requests: list[dict[str, Any]],
) -> None:
    ready_heads = {
        pr["number"]: pr["head_sha"] for pr in pull_requests if not pr["draft"]
    }
    all_heads = {pr["number"]: pr["head_sha"] for pr in pull_requests}
    draft_rules = draft_including_rule_names(config)
    cancellable = {
        rule["name"] for rule in config["rules"] if rule.get("cancel_superseded", False)
    }
    preserved_comments = {rule["name"] for rule in config["rules"]
                          if rule.get("preserve_comment_on_head_change", False)}
    preserved_closed_comments = {rule["name"] for rule in config["rules"]
                                 if rule.get("preserve_comment_on_close", False)}
    checked_closures: dict[int, bool] = {}
    timestamp = now()
    for job in state["jobs"].values():
        if job.get("status") in {"complete", "superseded"}:
            continue
        if job.get("closed_custody_only") is True:
            # Once restricted, reopening must never turn this into a writer.
            continue
        if job.get("status") == "running" and (
            job.get("rule") not in cancellable or job.get("cancel_requested")
        ):
            continue
        events = job_events(job)
        if not events:
            continue
        older_event = events[0]
        if older_event.get("event") == "pull_request_conflicted":
            # Base-only movement and UNKNOWN are not proof this conflict cleared.
            # The org-wide conflict scan owns cancellation for these jobs.
            continue
        older_pull_request = older_event.get("pull_request")
        if (
            older_event.get("repository") != repository
            or not isinstance(older_pull_request, dict)
        ):
            continue
        number = older_pull_request.get("number")
        current_heads = all_heads if job.get("rule") in draft_rules else ready_heads
        current_head = current_heads.get(number)
        if older_event.get("event") == "pull_request_reconcile" \
                and older_event.get("action") == "closed" and current_head is None:
            # Closure was directly rechecked before queueing. The closed PR is
            # absent from the open-head map by design, not a stale event.
            continue
        if older_pull_request.get("head_sha") == current_head:
            continue
        if (current_head is not None and older_event.get("event") == "pull_request_comment"
                and job.get("rule") in preserved_comments):
            # The finding survives a push. The consumer must inspect the current head.
            continue
        if (current_head is None and number not in all_heads
                and job.get("status") in {"pending", "failed_retryable"}
                and job.get("rule") in preserved_closed_comments):
            if not events or any(event.get("event") != "pull_request_comment"
                    or event.get("repository") != repository
                    or (event.get("pull_request") or {}).get("number") != number for event in events):
                raise RunnerError("Closed-comment custody requires a single-PR comment batch.")
            if type(number) is not int or number < 1:
                raise RunnerError("Closed-comment custody requires a valid PR number.")
            if number not in checked_closures:
                checked_closures[number] = recheck_closed_pull_request(repository, number)
            if not checked_closures[number]:
                raise RunnerError(f"PR {repository}#{number} is open but missing from the open-PR list.")
            attempts = job.get("attempts", 0)
            if type(attempts) is not int or not 0 <= attempts < MAX_ATTEMPTS:
                raise RunnerError("Closed-comment custody has an invalid remaining retry budget.")
            # Keep the original batch and attempt budget; only its delivery is restricted.
            job["closed_custody_only"] = True
            job["closed_custody_previous_attempts"] = attempts
            if isinstance(job.get("last_error"), str):
                job["closed_custody_previous_error_sha256"] = hashlib.sha256(job["last_error"].encode()).hexdigest()
            continue
        reason = (
            f"pull_request_changed:{repository}:{number}:{current_head}"
            if current_head is not None
            else f"pull_request_closed:{repository}:{number}"
        )
        if job.get("status") == "running":
            job["cancel_requested"] = reason
            continue
        job["status"] = "superseded"
        job["superseded_at"] = timestamp
        job["superseded_by"] = reason
        job.pop("last_error", None)


def reconcile_jobs_with_config(config: dict[str, Any], state: dict[str, Any]) -> None:
    rules = {rule["name"]: rule for rule in config["rules"]}
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for rule in config["rules"]:
        group = rule.get("coalesce_group")
        if group:
            groups.setdefault((rule["repository"], group), []).append(rule)
    timestamp = now()
    for job in state["jobs"].values():
        if job.get("status") in {"complete", "superseded", "running"}:
            continue
        coalesce_key = job.get("coalesce_key")
        group = job.get("coalesce_group")
        if not isinstance(group, str):
            group = coalesce_key.split(":", 1)[0] if isinstance(coalesce_key, str) else None
        current_rule = rules.get(job.get("rule"))
        events = job_events(job)
        repository = events[0].get("repository") if events else None
        if current_rule is not None:
            still_matches = (
                current_rule.get("coalesce_group") == group
                if group
                else bool(events)
                and repository_matches(current_rule, str(events[0].get("repository", "")))
                and current_rule["event"] == events[0].get("event")
            )
            if still_matches:
                continue
        replacement = groups.get((repository, group), [None])[0] if group else None
        if replacement is not None:
            job["rule"] = replacement["name"]
            continue
        job["status"] = "superseded"
        job["superseded_at"] = timestamp
        job["superseded_by"] = "rule-removed"
        job.pop("last_error", None)


def discover_pull_request_changes(
    config: dict[str, Any],
    state: dict[str, Any],
    repository: str,
    pull_requests: list[dict[str, Any]],
) -> None:
    repo_state = state["repositories"][repository]
    ready_heads = repo_state["pull_request_heads"]
    all_heads = repo_state["draft_including_pull_request_heads"]
    for pr in pull_requests:
        key = str(pr["number"])
        previous_ready_head = ready_heads.get(key)
        ready_changed = not pr["draft"] and previous_ready_head != pr["head_sha"]
        previous_all_head = all_heads.get(key)
        all_changed = previous_all_head != pr["head_sha"]
        if pr["draft"]:
            ready_heads.pop(key, None)
        else:
            ready_heads[key] = pr["head_sha"]
        all_heads[key] = pr["head_sha"]
        if not ready_changed and not all_changed:
            continue
        event = {
            "schema_version": 1,
            "id": f"pull_request_changed:{repository}:{pr['number']}:{pr['head_sha']}",
            "event": "pull_request_changed",
            "action": "opened" if (previous_all_head if pr["draft"] else previous_ready_head) is None else "synchronize",
            "repository": repository,
            "actor": pr["author"],
            "pull_request": {
                "number": pr["number"],
                "url": pr["url"],
                "head_sha": pr["head_sha"],
                "author": pr["author"],
                "draft": pr["draft"],
            },
            "raw": pr["raw"],
        }
        rules = [
            rule for rule in matching_rules(config, repository, event)
            if (all_changed if rule.get("include_drafts", False) else ready_changed)
        ]
        queue_event(state, rules, event, config)


def discover_pull_request_reconciliation(
    config: dict[str, Any],
    state: dict[str, Any],
    repository: str,
    pull_requests: list[dict[str, Any]],
    poll_started_at: str,
) -> None:
    """Wake project handlers periodically, even when a PR and its head are unchanged.

    A handler owns the meaning of its current PR snapshot and any due unfinished work.
    This runner only guarantees a fresh delivery ID and a confirmed close wake.
    """
    if not any(repository_matches(rule, repository) and rule["event"] == "pull_request_reconcile"
               for rule in config["rules"]):
        return
    repo_state = state["repositories"][repository]
    previous = repo_state.setdefault("reconcile_open_pull_requests", {})
    current = {str(pr["number"]): pr for pr in pull_requests}
    eligible: dict[str, dict[str, Any]] = {}
    slot = int(parse_time(poll_started_at, "Poll start").timestamp()) // 900
    for number, pr in current.items():
        peers = sorted(
            (other["number"], other["head_sha"], other["draft"])
            for other in pull_requests
            if other["author"] == pr["author"] and other["number"] != pr["number"]
        )
        peer_version = hashlib.sha256(json.dumps(peers).encode()).hexdigest()[:20]
        old_peer_version = previous.get(number, {}).get("peer_version")
        peer_revision = previous.get(number, {}).get("peer_revision", 0)
        if old_peer_version is not None and old_peer_version != peer_version:
            peer_revision += 1
        event = {
            "schema_version": 1,
            "id": f"pull_request_reconcile:{repository}:{number}:{pr['head_sha']}:{peer_revision}:{peer_version}:{slot}",
            "event": "pull_request_reconcile",
            "action": "periodic",
            "reason": "peer_version_changed" if old_peer_version is not None
                      and old_peer_version != peer_version else "periodic",
            "peer_version": peer_version,
            "peer_revision": peer_revision,
            "repository": repository,
            "actor": pr["author"],
            "pull_request": {
                "number": pr["number"], "url": pr["url"],
                "head_sha": pr["head_sha"], "author": pr["author"],
                "draft": pr["draft"],
            },
        }
        rules = matching_rules(config, repository, event)
        if rules:
            eligible[number] = {**pr, "peer_version": peer_version,
                                "peer_revision": peer_revision}
            queue_event(state, rules, event, config)
    for number, old in previous.items():
        if number in current:
            continue
        if not recheck_closed_pull_request(repository, int(number)):
            raise RunnerError(f"PR {repository}#{number} disappeared from the open list but is still open.")
        event = {
            "schema_version": 1,
            "id": f"pull_request_reconcile:{repository}:{number}:closed:{slot}",
            "event": "pull_request_reconcile",
            "action": "closed",
            "repository": repository,
            "actor": old["author"],
            "pull_request": {
                "number": int(number), "url": old["url"],
                "head_sha": old["head_sha"], "author": old["author"],
                "draft": old["draft"],
            },
        }
        rules = matching_rules(config, repository, event)
        if rules:
            queue_event(state, rules, event, config)
    repo_state["reconcile_open_pull_requests"] = {
        number: {"author": pr["author"], "url": pr["url"],
                 "head_sha": pr["head_sha"], "draft": pr["draft"],
                 "peer_version": pr["peer_version"],
                 "peer_revision": pr["peer_revision"]}
        for number, pr in eligible.items()
    }
    discover_due_pull_request_continuations(config, state, repository, current, poll_started_at)


def discover_due_pull_request_continuations(
    config: dict[str, Any], state: dict[str, Any], repository: str,
    current: dict[str, dict[str, Any]], poll_started_at: str,
) -> None:
    """A zero-exit PARTIAL handler owns a new wake after its durable due time."""
    poll_time = parse_time(poll_started_at, "Poll start")
    for source_id, job in list(state["jobs"].items()):
        if job.get("status") != "complete" or job.get("outcome_status") != "PARTIAL":
            continue
        if job.get("continuation_queued_at"):
            continue
        due_at = job.get("continuation_due_at")
        if not isinstance(due_at, str) or parse_time(due_at, "Continuation due") > poll_time:
            continue
        source_event = job.get("event")
        source_pr = source_event.get("pull_request") if isinstance(source_event, dict) else None
        if not isinstance(source_pr, dict) or source_event.get("repository") != repository:
            continue
        number = source_pr.get("number")
        pr = current.get(str(number))
        closed = pr is None and source_event.get("action") == "closed"
        if closed:
            # A closed PR may still own an accepted native worker. Keep its
            # read-only settlement wake, but recheck closure on every retry.
            if type(number) is not int or number < 1 or not recheck_closed_pull_request(repository, number):
                continue
            pr = source_pr
        if pr is None or (not closed and pr["head_sha"] != source_pr.get("head_sha")):
            continue
        receipt = hashlib.sha256(source_id.encode()).hexdigest()[:20]
        event = {
            "schema_version": 1,
            "id": f"pull_request_reconcile:{repository}:{number}:continue:{receipt}",
            "event": "pull_request_reconcile", "action": "closed" if closed else "continue",
            "reason": "partial_run_due", "source_delivery_id": source_event["id"],
            "repository": repository, "actor": pr["author"],
            "pull_request": {
                "number": pr["number"], "url": pr["url"],
                "head_sha": pr["head_sha"], "author": pr["author"],
                "draft": pr["draft"],
            },
        }
        rules = matching_rules(config, repository, event)
        if rules:
            queue_event(state, rules, event, config)
            job["continuation_queued_at"] = poll_started_at


def recheck_closed_pull_request(repository: str, number: int) -> bool:
    value = load_json_text(
        run_command(["gh", "api", f"repos/{repository}/pulls/{number}"]).stdout,
        f"PR {repository}#{number} closure recheck",
    )
    if not isinstance(value, dict) or value.get("number") != number \
            or value.get("state") not in {"open", "closed"}:
        raise RunnerError(f"GitHub returned ambiguous closure state for {repository}#{number}.")
    return value["state"] == "closed"


def number_from_api_url(repository: str, kind: str, value: Any) -> int:
    endpoint = "issues" if kind == "conversation" else "pulls"
    if not isinstance(value, str):
        raise RunnerError(f"GitHub returned a {kind} comment without its PR URL.")
    match = re.search(
        rf"/repos/{re.escape(repository)}/{endpoint}/([1-9][0-9]*)/?$",
        value,
        flags=re.IGNORECASE,
    )
    if not match:
        raise RunnerError(f"GitHub returned a {kind} comment for another repository.")
    return int(match.group(1))


def comment_version(kind: str, comment: dict[str, Any]) -> str | None:
    timestamp = comment.get("submitted_at" if kind == "review_summary" else "updated_at")
    if not isinstance(timestamp, str):
        return None
    if kind != "review_summary":
        return timestamp
    body = comment.get("body")
    if not isinstance(body, str):
        return None
    return timestamp + ":" + hashlib.sha256(body.encode("utf-8")).hexdigest()


def normalize_comment_event(
    repository: str,
    kind: str,
    comment: dict[str, Any],
    pull_requests: dict[int, dict[str, Any]],
) -> dict[str, Any] | None:
    comment_id = comment.get("id")
    user = comment.get("user")
    actor = user.get("login") if isinstance(user, dict) else None
    created_at = (
        comment.get("submitted_at")
        if kind == "review_summary"
        else comment.get("created_at")
    )
    updated_at = (
        comment.get("submitted_at")
        if kind == "review_summary"
        else comment.get("updated_at")
    )
    html_url = comment.get("html_url")
    body = comment.get("body")
    if (
        type(comment_id) is not int
        or comment_id < 1
        or not isinstance(actor, str)
        or not isinstance(created_at, str)
        or not isinstance(updated_at, str)
        or not isinstance(html_url, str)
        or not isinstance(body, str)
    ):
        raise RunnerError(f"GitHub returned incomplete {kind} comment metadata.")
    url_key = "issue_url" if kind == "conversation" else "pull_request_url"
    number = number_from_api_url(repository, kind, comment.get(url_key))
    pr = pull_requests.get(number)
    if pr is None:
        return None
    event = {
        "schema_version": 1,
        "id": (
            f"pull_request_comment:{kind}:{repository}:{comment_id}:{comment_version(kind, comment)}"
        ),
        "event": "pull_request_comment",
        "action": (
            "submitted"
            if kind == "review_summary"
            else "created" if updated_at == created_at else "edited"
        ),
        "repository": repository,
        "actor": actor,
        "pull_request": {
            "number": number,
            "url": pr["url"],
            "head_sha": pr["head_sha"],
            "author": pr["author"],
            "draft": pr["draft"],
        },
        "comment": {
            "id": comment_id,
            "kind": kind,
            "url": html_url,
            "body": body,
            "created_at": created_at,
            "updated_at": updated_at,
        },
        "raw": comment,
    }
    if kind == "review":
        event["comment"]["path"] = comment.get("path")
        event["comment"]["line"] = comment.get("line")
    if kind == "review_summary":
        event["comment"]["state"] = comment.get("state")
    return event


def queue_wildcard_summary(
    config: dict[str, Any], state: dict[str, Any], repository: str,
    comment: dict[str, Any], pulls_by_number: dict[int, dict[str, Any]], action: str,
) -> None:
    # Summary APIs expose submission time, not edit time. A first body snapshot
    # cannot establish whether a post-baseline edit has already occurred.
    if not any(rule["event"] == "pull_request_comment"
               and ORGANIZATION_PATTERN.fullmatch(rule["repository"])
               and repository_matches(rule, repository) for rule in config["rules"]):
        return
    event = normalize_comment_event(repository, "review_summary", comment, pulls_by_number)
    if event is None:
        return
    event["action"] = action
    rules = [rule for rule in matching_rules(config, repository, event)
             if ORGANIZATION_PATTERN.fullmatch(rule["repository"])]
    queue_event(state, rules, event, config)


def discover_comments(
    config: dict[str, Any],
    state: dict[str, Any],
    repository: str,
    pull_requests: list[dict[str, Any]],
    poll_started_at: str,
) -> None:
    comment_rules = [rule for rule in config["rules"]
                     if rule["event"] == "pull_request_comment" and repository_matches(rule, repository)]
    if comment_rules and all(rule.get("pull_request_authors") for rule in comment_rules):
        authors = {author for rule in comment_rules for author in rule["pull_request_authors"]}
        pull_requests = [pr for pr in pull_requests if pr["author"] in authors]
    repo_state = state["repositories"][repository]
    baseline = parse_time(repo_state["comment_baseline"], "Comment baseline")
    org = repository.split("/", 1)[0].casefold()
    wildcard_baseline = parse_time(state.get("authored_pr_baselines", {}).get(org, repo_state["comment_baseline"]), "Authored PR baseline")
    seen_order: list[str] = repo_state["seen_comment_ids"]
    seen = set(seen_order)
    versions: dict[str, str] = repo_state.setdefault("comment_versions", {})
    pulls_by_number = {pr["number"]: pr for pr in pull_requests}
    if not repo_state.get("comment_versions_initialized", False):
        for kind, comment in list_comments(repository, None, pull_requests):
            identifier = f"{kind}:{comment.get('id')}"
            version = comment_version(kind, comment)
            if not isinstance(version, str):
                continue
            if kind == "review_summary":
                previous = versions.get(identifier)
                submitted = parse_time(comment.get("submitted_at"), f"Summary {identifier}")
                if previous is None or previous == comment.get("submitted_at"):
                    action = "submitted" if submitted >= wildcard_baseline else "first_observed"
                    queue_wildcard_summary(config, state, repository, comment, pulls_by_number, action)
                elif previous != version:
                    queue_wildcard_summary(config, state, repository, comment, pulls_by_number, "edited")
            if identifier in seen or kind == "review_summary":
                seen.add(identifier)
                seen_order.append(identifier)
                versions[identifier] = version
        repo_state["comment_versions_initialized"] = True
    comments = list_comments(repository, repo_state["comment_cursor"], pull_requests)
    comments.sort(
        key=lambda item: (
            item[1].get("created_at", item[1].get("submitted_at", "")),
            item[1].get("id", 0),
        )
    )
    for kind, comment in comments:
        identifier = f"{kind}:{comment.get('id')}"
        updated_at = comment_version(kind, comment)
        if not isinstance(updated_at, str):
            raise RunnerError(f"GitHub returned incomplete {kind} comment metadata.")
        previous_version = versions.get(identifier)
        if previous_version == updated_at:
            continue
        if kind == "review_summary" and (
                previous_version == comment.get("submitted_at")
                or (identifier in seen and identifier not in versions)):
            # Legacy timestamp-only or seen-only state cannot prove the old body.
            submitted = parse_time(comment.get("submitted_at"), f"Summary {identifier}")
            action = "submitted" if submitted >= wildcard_baseline else "first_observed"
            queue_wildcard_summary(config, state, repository, comment, pulls_by_number, action)
            versions[identifier] = updated_at
            continue
        if identifier in seen and identifier not in versions:
            versions[identifier] = updated_at
            continue
        created_at = parse_time(
            comment.get(
                "submitted_at" if kind == "review_summary" else "created_at"
            ),
            f"Comment {identifier}",
        )
        seen.add(identifier)
        seen_order.append(identifier)
        versions.pop(identifier, None)
        versions[identifier] = updated_at
        wildcard_historical = kind == "review_summary" and previous_version is None and created_at < wildcard_baseline
        if wildcard_historical:
            # An old first-seen body might contain a post-activation edit.
            queue_wildcard_summary(config, state, repository, comment, pulls_by_number, "first_observed")
        if created_at < baseline and previous_version is None:
            continue
        event = normalize_comment_event(repository, kind, comment, pulls_by_number)
        if event is None:
            continue
        if kind == "review_summary" and previous_version is not None:
            event["action"] = "edited"
        rules = matching_rules(config, repository, event)
        if wildcard_historical:
            rules = [rule for rule in rules if not ORGANIZATION_PATTERN.fullmatch(rule["repository"])]
        queue_event(state, rules, event, config)
    repo_state["seen_comment_ids"] = seen_order[-5000:]
    retained = set(repo_state["seen_comment_ids"])
    repo_state["comment_versions"] = {
        identifier: version
        for identifier, version in versions.items()
        if identifier in retained
    }
    repo_state["comment_cursor"] = poll_started_at


def discover_issue_changes(
    config: dict[str, Any], state: dict[str, Any], repository: str, poll_started_at: str
) -> None:
    repo_state = state["repositories"][repository]
    versions: dict[str, str] = repo_state["issue_versions"]
    cursor = repo_state["issue_cursor"]
    for issue in list_issues(repository, cursor):
        if issue["is_pull_request"]:
            continue
        key = str(issue["number"])
        previous = versions.get(key)
        current = issue["content_sha256"]
        if previous == current:
            continue
        versions[key] = current
        action = (
            "opened"
            if previous is None and parse_time(issue["created_at"], "Issue creation")
            >= parse_time(cursor, "Issue cursor").replace(microsecond=0)
            else "content_changed"
        )
        event = {
            "schema_version": 1,
            "id": f"issue_changed:{repository}:{key}:{issue['updated_at']}:{current[:16]}",
            "event": "issue_changed",
            "action": action,
            "repository": repository,
            "actor": issue["author"] if action == "opened" else None,
            "issue": {field: issue[field] for field in ("number", "url", "author", "content_sha256")},
        }
        queue_event(state, matching_rules(config, repository, event), event, config)
    repo_state["issue_cursor"] = poll_started_at


def discover_issue_comments(
    config: dict[str, Any], state: dict[str, Any], repository: str, poll_started_at: str
) -> None:
    repo_state = state["repositories"][repository]
    cursor = repo_state["issue_comment_cursor"]
    seen_order: list[int] = repo_state["seen_issue_comment_ids"]
    seen = set(seen_order)
    versions: dict[str, str] = repo_state.setdefault("issue_comment_versions", {})
    comments = gh_list(
        f"repos/{repository}/issues/comments",
        [f"since={comments_since(cursor)}", "sort=created", "direction=asc", "per_page=100"],
    )
    for comment in comments:
        comment_id = comment.get("id")
        user = comment.get("user")
        actor = user.get("login") if isinstance(user, dict) else None
        created_at = comment.get("created_at")
        updated_at = comment.get("updated_at", created_at)
        url = comment.get("html_url")
        if (
            type(comment_id) is not int
            or comment_id < 1
            or not isinstance(actor, str)
            or not isinstance(created_at, str)
            or not isinstance(updated_at, str)
            or not isinstance(url, str)
        ):
            raise RunnerError(f"GitHub returned incomplete issue comment metadata for {repository}.")
        previously_seen = comment_id in seen
        previous_version = versions.get(str(comment_id))
        if previously_seen and previous_version == updated_at:
            continue
        if comment_id not in seen:
            seen.add(comment_id)
            seen_order.append(comment_id)
        versions[str(comment_id)] = updated_at
        # Existing state has seen IDs but no version map. Record those versions
        # without redelivering an overlapping comment after this upgrade.
        if previously_seen and previous_version is None:
            continue
        # GitHub comment timestamps have second precision while our cursor has
        # microseconds. Include the cursor's whole second and dedupe by ID.
        cursor_second = parse_time(cursor, "Issue comment cursor").replace(microsecond=0)
        created_in_window = parse_time(created_at, "Issue comment") >= cursor_second
        updated_in_window = parse_time(updated_at, "Issue comment update") >= cursor_second
        edited = (previously_seen or not created_in_window) and updated_at != created_at and updated_in_window
        if not created_in_window and not edited:
            continue
        if not any(
            rule["repository"] == repository
            and rule["event"] == "issue_comment"
            and actor in rule.get("actors", [actor])
            and (
                not rule.get("mention_only")
                or mentions_account(comment.get("body"), config["github_account"])
            )
            for rule in config["rules"]
        ):
            continue
        number = number_from_api_url(repository, "conversation", comment.get("issue_url"))
        issue = get_issue(repository, number)
        if issue["is_pull_request"]:
            continue
        event = {
            "schema_version": 1,
            "id": (
                f"issue_comment:{repository}:{comment_id}:{updated_at}"
                if edited else f"issue_comment:{repository}:{comment_id}"
            ),
            "event": "issue_comment",
            "action": "edited" if edited else "created",
            "repository": repository,
            "actor": actor,
            "issue": {field: issue[field] for field in ("number", "url", "author", "content_sha256")},
            "comment": {"id": comment_id, "url": url, "created_at": created_at, "updated_at": updated_at},
        }
        rules = matching_rules(config, repository, event, source_body=comment.get("body"))
        queue_event(state, rules, event, config)
    repo_state["seen_issue_comment_ids"] = seen_order[-5000:]
    versions_in_window = {str(identifier) for identifier in repo_state["seen_issue_comment_ids"]}
    repo_state["issue_comment_versions"] = {
        identifier: version for identifier, version in versions.items()
        if identifier in versions_in_window
    }
    repo_state["issue_comment_cursor"] = poll_started_at


def normalize_check_failed_event(
    repository: str,
    pull_request: dict[str, Any],
    check: dict[str, Any],
) -> dict[str, Any] | None:
    status = check.get("status")
    if status in IN_PROGRESS_CHECK_STATUSES:
        return None
    check_id = check.get("id")
    name = check.get("name")
    conclusion = check.get("conclusion")
    html_url = check.get("html_url")
    head_sha = check.get("head_sha")
    if (
        status != "completed"
        or type(check_id) is not int
        or check_id < 1
        or not isinstance(name, str)
        or not name
        or not isinstance(conclusion, str)
        or not isinstance(html_url, str)
        or not html_url
        or not isinstance(head_sha, str)
        or not re.fullmatch(r"[0-9a-fA-F]{40}", head_sha)
    ):
        raise RunnerError(
            f"GitHub returned incomplete check run metadata for {repository}."
        )
    if head_sha.lower() != pull_request["head_sha"]:
        return None
    if conclusion in NON_FAILED_CHECK_CONCLUSIONS:
        return None
    if conclusion not in FAILED_CHECK_CONCLUSIONS:
        raise RunnerError(
            f"GitHub returned incomplete check run metadata for {repository}."
        )
    event = {
        "schema_version": 1,
        "id": f"pull_request_check_failed:{repository}:{check_id}",
        "event": "pull_request_check_failed",
        "action": "completed",
        "repository": repository,
        "actor": pull_request["author"],
        "pull_request": {
            "number": pull_request["number"],
            "url": pull_request["url"],
            "head_sha": pull_request["head_sha"],
            "author": pull_request["author"],
            "draft": pull_request["draft"],
        },
        "check": {
            "id": check_id,
            "name": name,
            "conclusion": conclusion,
            "url": html_url,
        },
        "raw": check,
    }
    details_url = check.get("details_url")
    if isinstance(details_url, str) and details_url:
        event["check"]["details_url"] = details_url
    app = check.get("app")
    app_slug = app.get("slug") if isinstance(app, dict) else None
    if isinstance(app_slug, str) and app_slug:
        event["check"]["app"] = app_slug
    suite = check.get("check_suite")
    suite_id = suite.get("id") if isinstance(suite, dict) else None
    if type(suite_id) is int and suite_id > 0:
        event["check"]["check_suite_id"] = suite_id
    return event


def discover_check_failures(
    config: dict[str, Any],
    state: dict[str, Any],
    repository: str,
    pull_requests: list[dict[str, Any]],
) -> None:
    repo_state = state["repositories"][repository]
    seen_order: list[str] = repo_state.setdefault("seen_check_run_ids", [])
    seen = set(seen_order)
    initialized = bool(repo_state.get("check_runs_initialized", False))
    scan_drafts = scans_draft_check_failures(config, repository)
    drafts_initialized = bool(repo_state.get("draft_check_runs_initialized", False))
    # Failures a draft already had when a rule opted in stay out of `seen`, so they
    # are still delivered when the draft becomes ready, as they were before the opt-in.
    draft_baseline_order: list[str] = (
        repo_state.get("draft_baseline_check_run_ids", []) if scan_drafts else []
    )
    draft_baseline = set(draft_baseline_order)
    check_rules = [rule for rule in config["rules"]
                   if rule["repository"] == repository
                   and rule["event"] == "pull_request_check_failed"]
    for pull_request in pull_requests:
        if pull_request["draft"] and not scan_drafts:
            continue
        author = pull_request["author"]
        # The failed-check event actor is the PR author; avoid API calls for PRs
        # that no configured rule could ever deliver.
        if not any(
            (rule.get("include_drafts", False) or not pull_request["draft"])
            and (rule.get("actors") is None or author in rule["actors"])
            and (rule.get("pull_request_authors") is None
                 or author in rule["pull_request_authors"])
            for rule in check_rules
        ):
            continue
        for check in list_check_runs(repository, pull_request["head_sha"]):
            event = normalize_check_failed_event(repository, pull_request, check)
            if event is None:
                continue
            identifier = str(event["check"]["id"])
            if identifier in seen:
                continue
            if pull_request["draft"] and initialized and (
                not drafts_initialized or identifier in draft_baseline
            ):
                if identifier not in draft_baseline:
                    draft_baseline.add(identifier)
                    draft_baseline_order.append(identifier)
                continue
            seen.add(identifier)
            seen_order.append(identifier)
            if not initialized:
                continue
            queue_event(
                state,
                matching_rules(config, repository, event),
                event,
                config,
            )
    repo_state["seen_check_run_ids"] = seen_order[-5000:]
    repo_state["check_runs_initialized"] = True
    repo_state["draft_check_runs_initialized"] = scan_drafts
    if scan_drafts:
        repo_state["draft_baseline_check_run_ids"] = [
            identifier for identifier in draft_baseline_order if identifier not in seen
        ][-5000:]
    else:
        repo_state.pop("draft_baseline_check_run_ids", None)


def expand_command(rule: dict[str, Any], event: dict[str, Any]) -> list[str]:
    if "issue" in event:
        number = event["issue"].get("number")
        if type(number) is not int or number < 1:
            raise RunnerError(f"Job for rule {rule['name']} has no valid issue number.")
        return [str(number) if argument == "{issue_number}" else argument for argument in rule["command"]]
    pull_request = event.get("pull_request")
    number = pull_request.get("number") if isinstance(pull_request, dict) else None
    if type(number) is not int or number < 1:
        raise RunnerError(f"Job for rule {rule['name']} has no valid PR number.")
    return [str(number) if argument == "{pr_number}" else argument for argument in rule["command"]]


def delivery_event(job: dict[str, Any]) -> dict[str, Any]:
    events = job_events(job)
    if not events:
        raise RunnerError("Queued job has no valid events.")
    custody = job.get("closed_custody_only", False)
    if type(custody) is not bool:
        raise RunnerError("Invalid closed-comment custody mode.")
    if custody:
        first = events[0]
        primary = job.get("event")
        repository = first.get("repository")
        pr = first.get("pull_request") or {}
        if (not isinstance(primary, dict) or primary != first
                or "issue" in first or not isinstance(pr, dict) or type(pr.get("number")) is not int
                or pr["number"] < 1 or ("events" in job and not isinstance(job["events"], list))
                or (len(events) > 1 and not job.get("coalesce_key"))
                or (isinstance(job.get("events"), list)
                and len(job["events"]) != len(events))
                or any(event.get("event") != "pull_request_comment"
                       or event.get("repository") != repository
                       or not isinstance(event.get("pull_request"), dict)
                       or event["pull_request"].get("number") != pr["number"]
                       for event in events)):
            raise RunnerError("Closed-comment custody requires a single-PR comment batch.")
    if not job.get("coalesce_key"):
        if len(events) > 1 and all(event.get("event") == "pull_request_reconcile" for event in events):
            return {**events[0], "reconciliation_wake_ids": [event["id"] for event in events]}
        return {**events[0], **({"delivery_mode": "closed_pr_custody"} if custody else {})}
    first = events[0]
    event_ids = sorted(str(event.get("id", "")) for event in events)
    fingerprint = hashlib.sha256("\n".join(event_ids).encode()).hexdigest()[:20]
    if "issue" in first:
        return {
            "schema_version": 1,
            "id": f"issue_activity:{fingerprint}",
            "event": "issue_activity",
            "repository": first["repository"],
            "issue": first["issue"],
            "events": events,
        }
    return {
        "schema_version": 1,
        "id": f"pull_request_activity:{fingerprint}",
        "event": "pull_request_activity",
        "repository": first["repository"],
        "actor": events[-1]["actor"],
        "pull_request": first["pull_request"],
        "events": events,
        **({"delivery_mode": "closed_pr_custody"} if custody else {}),
    }


def prune_terminal_jobs(state: dict[str, Any]) -> None:
    # Persist retirement before evicting the newer result/head that proves it.
    # Otherwise a retained late-finishing question could become current again.
    jobs = list(state["jobs"].values())
    for candidate in jobs:
        if (candidate.get("status") == "complete"
                and candidate.get("outcome_status") in ATTENTION_OUTCOMES
                and not attention_is_current(candidate, jobs)):
            candidate["attention_retired"] = True
    terminal_jobs = sorted(
        (
            (candidate_id, candidate)
            for candidate_id, candidate in state["jobs"].items()
            if candidate.get("status")
            in {"complete", "superseded", "failed_terminal"}
        ),
        key=lambda item: item[1].get(
            "finished_at", item[1].get("superseded_at", "")
        ),
        reverse=True,
    )
    # Keep the latest completed outcome for each event while it needs a person.
    # Otherwise the watchdog loses that decision after unrelated jobs finish.
    latest_completed: dict[tuple[str, str], tuple[str, dict[str, Any]]] = {}
    for candidate_id, candidate in sorted(
        terminal_jobs,
        key=lambda item: (item[1].get("queued_at", ""), item[0]),
        reverse=True,
    ):
        if candidate.get("status") != "complete":
            continue
        for event in job_events(candidate):
            event_id = event.get("id")
            if isinstance(event_id, str):
                latest_completed.setdefault((candidate.get("rule", ""), event_id),
                                            (candidate_id, candidate))
    retained_attention = {
        candidate_id for candidate_id, candidate in latest_completed.values()
        if candidate.get("outcome_status") == "needs_decision"
        and attention_is_current(candidate, list(state["jobs"].values()))
    }
    retained_due = {
        candidate_id for candidate_id, candidate in terminal_jobs
        if candidate.get("outcome_status") == "PARTIAL"
        and isinstance(candidate.get("continuation_due_at"), str)
        and not candidate.get("continuation_queued_at")
    }
    evicted = [(candidate_id, candidate)
               for candidate_id, candidate in terminal_jobs[MAX_TERMINAL_JOBS_IN_STATE:]
               if candidate_id not in retained_attention and candidate_id not in retained_due]
    if evicted:
        archive_terminal_receipts(evicted)
    for candidate_id, _ in evicted:
        del state["jobs"][candidate_id]


def terminal_receipt(job_id: str, job: dict[str, Any]) -> dict[str, Any]:
    """Keep audit facts without copying event bodies, errors, or handler output."""
    event = job.get("event") if isinstance(job.get("event"), dict) else {}
    subject_kind = "pull_request" if isinstance(event.get("pull_request"), dict) else "issue"
    subject = event.get(subject_kind) if isinstance(event.get(subject_kind), dict) else {}
    terminal_at = job.get("finished_at") or job.get("superseded_at")
    if not isinstance(terminal_at, str) or not re.match(r"^\d{4}-\d{2}-\d{2}T", terminal_at):
        terminal_at = now()
    receipt: dict[str, Any] = {
        "schema_version": 1,
        "receipt_id": hashlib.sha256(f"{job_id}:{terminal_at}".encode()).hexdigest(),
        "job_id_sha256": hashlib.sha256(job_id.encode()).hexdigest(),
        "rule": job.get("rule"),
        "status": job.get("status"),
        "queued_at": job.get("queued_at"),
        "terminal_at": terminal_at,
        "attempts": job.get("attempts"),
    }
    if job.get("closed_custody_only") is True:
        receipt["delivery_mode"] = "closed_pr_custody"
        previous_attempts = job.get("closed_custody_previous_attempts")
        previous_error = job.get("closed_custody_previous_error_sha256")
        if type(previous_attempts) is int and 0 <= previous_attempts < MAX_ATTEMPTS:
            receipt["previous_attempts"] = previous_attempts
        if isinstance(previous_error, str) and re.fullmatch(r"[a-f0-9]{64}", previous_error):
            receipt["previous_error_sha256"] = previous_error
    repository = event.get("repository")
    if isinstance(repository, str) and REPOSITORY_PATTERN.fullmatch(repository):
        receipt["repository"] = repository
    number = subject.get("number")
    if type(number) is int and number > 0:
        receipt["subject_kind"] = subject_kind
        receipt["subject_number"] = number
    if event.get("event") == "pull_request_reconcile" and isinstance(repository, str) and type(number) is int:
        identities = [item.get("id") for item in job_events(job)]
        prefix = f"pull_request_reconcile:{repository}:{number}:"
        if len(identities) > 1 and all(isinstance(identity, str) and len(identity) <= 500
                                       and identity.startswith(prefix) for identity in identities):
            receipt["reconciliation_event_ids"] = identities
    head = subject.get("head_sha")
    if isinstance(head, str) and re.fullmatch(r"[0-9a-f]{40}", head):
        receipt["head_sha"] = head
    decision_url = decision_url_for_event(job.get("decision_url"), event)
    if job.get("outcome_status") == "needs_decision" and decision_url:
        receipt["decision_url"] = decision_url
    # Older jobs stored raw output. Project only the same validated facts.
    output = job.get("stdout")
    if isinstance(output, str):
        receipt.update(handler_facts(output))
    else:
        for field in ("stdout_sha256", "handler_status", "handler_pr_number", "handler_head_sha"):
            if field in job:
                receipt[field] = job[field]
    return receipt


def handler_facts(output: str) -> dict[str, Any]:
    receipt: dict[str, Any] = {}
    if isinstance(output, str):
        receipt["stdout_sha256"] = hashlib.sha256(output.encode()).hexdigest()
        try:
            result = json.loads(output)
        except json.JSONDecodeError:
            result = None
        if isinstance(result, dict):
            status = result.get("status")
            if isinstance(status, str) and status in ARCHIVED_HANDLER_STATUSES:
                receipt["handler_status"] = status
            result_number = result.get("pr_number")
            if type(result_number) is int and result_number > 0:
                receipt["handler_pr_number"] = result_number
            result_head = result.get("reviewed_head_sha")
            if isinstance(result_head, str) and re.fullmatch(r"[0-9a-f]{40}", result_head):
                receipt["handler_head_sha"] = result_head
    return receipt


def archive_terminal_receipts(jobs: list[tuple[str, dict[str, Any]]]) -> None:
    """Atomically rotate sanitized receipts by UTC day before dropping queue jobs."""
    directory = state_directory() / "terminal-receipts"
    if directory.is_symlink():
        raise RunnerError("Terminal receipt directory is a symlink.")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory.chmod(0o700)
    by_day: dict[str, list[dict[str, Any]]] = {}
    for job_id, job in jobs:
        receipt = terminal_receipt(job_id, job)
        day = str(receipt["terminal_at"])[:10]
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
            day = now()[:10]
        by_day.setdefault(day, []).append(receipt)
    for day, receipts in by_day.items():
        path = directory / f"{day}.jsonl"
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise RunnerError("Terminal receipt archive is not a regular file.")
        previous = path.read_text(encoding="utf-8") if path.exists() else ""
        seen: set[str] = set()
        for line in previous.splitlines():
            try:
                existing = json.loads(line)
            except json.JSONDecodeError as exc:
                raise RunnerError("Terminal receipt archive is malformed.") from exc
            if not isinstance(existing, dict) or not isinstance(existing.get("receipt_id"), str):
                raise RunnerError("Terminal receipt archive has an unsupported entry.")
            seen.add(existing["receipt_id"])
        fresh = [item for item in receipts if item["receipt_id"] not in seen]
        if not fresh:
            continue
        with tempfile.NamedTemporaryFile(
            "w", encoding="utf-8", dir=directory, prefix="receipts-", delete=False
        ) as temporary:
            if previous:
                temporary.write(previous)
                if not previous.endswith("\n"):
                    temporary.write("\n")
            for item in fresh:
                temporary.write(json.dumps(item, sort_keys=True) + "\n")
            temporary.flush()
            os.fsync(temporary.fileno())
            temporary_path = Path(temporary.name)
        temporary_path.chmod(0o600)
        os.replace(temporary_path, path)


def stop_process_group(process: subprocess.Popen[str], grace_seconds: int) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        process.communicate()
        return
    # Keep the group leader unreaped until the last group signal, so its PID
    # cannot be reused while a descendant still needs to be stopped. Drain
    # output during the grace period so a handler can finish its cleanup.
    deadline = time.monotonic() + grace_seconds
    with selectors.DefaultSelector() as selector:
        for stream in (process.stdout, process.stderr):
            if stream is not None and not stream.closed:
                selector.register(stream, selectors.EVENT_READ)
        while (remaining := deadline - time.monotonic()) > 0:
            if not selector.get_map():
                time.sleep(remaining)
                break
            for key, _ in selector.select(remaining):
                if not os.read(key.fd, 65536):
                    selector.unregister(key.fileobj)
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        # Darwin returns EPERM for a group containing only the unreaped
        # zombie leader. Never suppress a denial for a surviving descendant.
        groups = subprocess.check_output(["/bin/ps", "-axo", "pgid=,stat="], text=True, timeout=5)
        members = [status for pgid, status in (row.split() for row in groups.splitlines())
                   if pgid == str(process.pid)]
        if not members or any(not status.startswith("Z") for status in members):
            raise
    process.communicate()


def run_handler_command(
    command: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    stdin: str,
    timeout: int,
    pass_fds: tuple[int, ...] = (),
    on_start: Any = None,
) -> subprocess.CompletedProcess[str]:
    """Run a handler in its own process group so a timeout or cancel stops descendants too."""
    # A timed-out communicate() cannot safely resume a partially written stdin
    # pipe. Give the child the complete finite event through an unlinked file.
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as event_input:
        event_input.write(stdin)
        event_input.seek(0)
        process = subprocess.Popen(
            command,
            cwd=cwd,
            env=env,
            stdin=event_input,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
            pass_fds=pass_fds,
        )
        if on_start is not None:
            on_start(process.pid)
        deadline = time.monotonic() + timeout
        while True:
            if CANCEL_SIGNAL["received"]:
                stop_process_group(process, CANCEL_GRACE_SECONDS)
                raise Cancelled()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    process.kill()
                process.communicate()
                raise subprocess.TimeoutExpired(command, timeout)
            try:
                stdout, stderr = process.communicate(timeout=min(1.0, remaining))
                break
            except subprocess.TimeoutExpired:
                continue
    completed = subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
    if completed.returncode != 0:
        raise subprocess.CalledProcessError(
            completed.returncode, command, completed.stdout, completed.stderr
        )
    return completed


def handler_attention_status(output: str) -> str | None:
    try:
        outcome = json.loads(output)
    except (json.JSONDecodeError, TypeError):
        return None
    if isinstance(outcome, dict):
        status = outcome.get("status")
        if isinstance(status, str) and status in ATTENTION_OUTCOMES:
            return status
    return None


def decision_url_for_event(value: Any, event: dict[str, Any]) -> str | None:
    """Accept only a comment on this exact source item, without free-form text."""
    repository = event.get("repository")
    kind = "pull_request" if isinstance(event.get("pull_request"), dict) else "issue"
    subject = event.get(kind) or {}
    number = subject.get("number") if isinstance(subject, dict) else None
    if (not isinstance(repository, str) or not REPOSITORY_PATTERN.fullmatch(repository)
            or type(number) is not int or number <= 0 or not isinstance(value, str)):
        return None
    route = "pull" if kind == "pull_request" else "issues"
    anchor = r"(?:issuecomment-[1-9][0-9]*|discussion_r[1-9][0-9]*|pullrequestreview-[1-9][0-9]*)" if kind == "pull_request" else r"issuecomment-[1-9][0-9]*"
    pattern = rf"https://github\.com/{re.escape(repository)}/{route}/{number}#{anchor}"
    return value if re.fullmatch(pattern, value) else None


def handler_decision_url(output: str, event: dict[str, Any]) -> str | None:
    try:
        outcome = json.loads(output)
    except (json.JSONDecodeError, TypeError):
        return None
    if not isinstance(outcome, dict) or outcome.get("status") != "needs_decision":
        return None
    return decision_url_for_event(outcome.get("decision_url"), event)


def attention_is_current(job: dict[str, Any], jobs: list[dict[str, Any]]) -> bool:
    """History stays inspectable; newer heads or completed owning runs retire attention."""
    if job.get("attention_retired") is True:
        return False
    def identity(record: dict[str, Any]) -> tuple[Any, str, Any]:
        event = record.get("event") or {}
        kind = "pull_request" if isinstance(event.get("pull_request"), dict) else "issue"
        subject = event.get(kind) or {}
        return event.get("repository"), kind, subject.get("number")

    def order(record: dict[str, Any]) -> tuple[str, str]:
        return record.get("finished_at", ""), record.get("queued_at", "")

    key = identity(job)
    if (not isinstance(key[0], str) or not REPOSITORY_PATTERN.fullmatch(key[0])
            or type(key[2]) is not int or key[2] <= 0):
        return True  # Legacy/incomplete records cannot retire another item's question.
    head = (job.get("event", {}).get("pull_request") or {}).get("head_sha")
    for candidate in jobs:
        if candidate is job or identity(candidate) != key:
            continue
        candidate_head = (candidate.get("event", {}).get("pull_request") or {}).get("head_sha")
        if (head and candidate_head and head != candidate_head
                and candidate.get("queued_at", "") >= job.get("queued_at", "")):
            return False
        if (candidate_head == head and candidate.get("rule") == job.get("rule")
                and candidate.get("status") == "complete"
                and order(candidate) > order(job)):
            return False
    return True


def handler_continuation(output: str) -> str | None:
    """Read the due time from a successful project's PARTIAL receipt."""
    try:
        outcome = json.loads(output)
    except (json.JSONDecodeError, TypeError):
        return None
    if not isinstance(outcome, dict) or outcome.get("status") != "PARTIAL":
        return None
    due_at = outcome.get("next_due_at")
    if not isinstance(due_at, str):
        raise RunnerError("PARTIAL handler result has no next_due_at timestamp.")
    parse_time(due_at, "PARTIAL next_due_at")
    return due_at


def exclusive_key(job: dict[str, Any]) -> str:
    """Jobs sharing this key never run at the same time: one job per PR or issue across all rules."""
    events = job_events(job)
    first = events[0] if events else {}
    subject = first.get("pull_request") if "pull_request" in first else first.get("issue")
    number = subject.get("number") if isinstance(subject, dict) else None
    if type(number) is not int:
        return f"{job_scope(job)}:unknown"
    return f"{first.get('repository')}#{number}"


def record_failure(job: dict[str, Any], detail: str) -> None:
    job["status"] = (
        "failed_terminal" if int(job.get("attempts", 0)) >= MAX_ATTEMPTS else "failed_retryable"
    )
    job["finished_at"] = now()
    job["last_error"] = detail[-4000:]


def record_superseded(job: dict[str, Any], reason: str) -> None:
    job["status"] = "superseded"
    job["superseded_at"] = now()
    job["superseded_by"] = reason
    job.pop("last_error", None)


def process_field(pid: int, field: str) -> str | None:
    try:
        completed = subprocess.run(
            ["/bin/ps", "-ww", "-o", f"{field}=", "-p", str(pid)],
            text=True,
            capture_output=True,
            check=False,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    value = completed.stdout.strip()
    return value if completed.returncode == 0 and value else None


def is_job_worker(pid: Any, token: Any) -> bool:
    if type(pid) is not int or pid < 2 or not isinstance(token, str):
        return False
    command = process_field(pid, "command")
    return command is not None and " work " in command and f"--token {token}" in command


def stop_orphaned_handler(worker: dict[str, Any]) -> None:
    """Kill a handler whose worker is gone, only if its pid still names the same process."""
    handler = worker.get("handler")
    if not isinstance(handler, dict):
        return
    pid = handler.get("pid")
    started = handler.get("started")
    if type(pid) is not int or pid < 2 or not isinstance(started, str):
        return
    if process_field(pid, "lstart") != started:
        return
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def held_past_deadline(job: dict[str, Any], timeouts: dict[str, int], current: datetime) -> bool:
    """A held lock is recoverable only when the recorded worker is provably absent."""
    worker = job.get("worker") if isinstance(job.get("worker"), dict) else {}
    try:
        started_at = parse_time(job.get("started_at"), "Job start")
    except RunnerError:
        return False
    deadline = started_at + timedelta(
        seconds=timeouts.get(job.get("rule"), 900) + 2 * CANCEL_GRACE_SECONDS + 60
    )
    pid = worker.get("pid")
    if current <= deadline or type(pid) is not int or pid < 2:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    return False


def sweep_worker_locks(referenced: set[str]) -> None:
    directory = state_directory() / "workers"
    if not directory.is_dir():
        return
    for path in directory.glob("*.lock"):
        if path.stem in referenced:
            continue
        try:
            descriptor = os.open(path, os.O_RDWR)
        except OSError:
            continue
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            path.unlink(missing_ok=True)
        except BlockingIOError:
            pass
        finally:
            os.close(descriptor)


def recover_finished_workers(config: dict[str, Any], state: dict[str, Any]) -> None:
    timeouts = {rule["name"]: rule.get("timeout_seconds", 900) for rule in config["rules"]}
    current = datetime.now(timezone.utc)
    referenced: set[str] = set()
    for job in state["jobs"].values():
        if job.get("status") != "running":
            continue
        worker = job.get("worker") if isinstance(job.get("worker"), dict) else {}
        if worker_alive(job):
            if held_past_deadline(job, timeouts, current):
                stop_orphaned_handler(worker)
            # A descendant may still hold the inherited lock after the worker
            # dies or an orphan is signalled. Do not retry until it is released.
            referenced.add(str(worker.get("token")))
            continue
        job.pop("worker", None)
        reason = job.pop("cancel_requested", None)
        if reason:
            record_superseded(job, reason)
        else:
            record_failure(job, "The job worker ended before recording a result.")
    sweep_worker_locks(referenced)


def signal_cancelled_workers(state: dict[str, Any]) -> None:
    for job in state["jobs"].values():
        worker = job.get("worker")
        if (
            job.get("status") != "running"
            or not job.get("cancel_requested")
            or not isinstance(worker, dict)
            or worker.get("signalled_at")
        ):
            continue
        pid = worker.get("pid")
        if not is_job_worker(pid, worker.get("token")):
            continue
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            continue
        worker["signalled_at"] = now()


def due_jobs(state: dict[str, Any], config: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
    current_time = datetime.now(timezone.utc)
    return [
        (job_id, job)
        for job_id, job in state["jobs"].items()
        if job.get("status") in {"pending", "failed_retryable"}
        and not any(job_matches_flow(paused, job, config) for paused in state.get("paused_flows", []))
        and parse_time(
            job.get("not_before", job["queued_at"]), f"Job {job_id} not-before time"
        )
        <= current_time
    ]


def claim_jobs(
    config: dict[str, Any], state: dict[str, Any], candidates: list[tuple[str, dict[str, Any]]]
) -> list[tuple[str, str, int]]:
    rules = {rule["name"]: rule for rule in config["rules"]}
    ordered = sorted(
        candidates,
        key=lambda item: (
            0 if rules.get(item[1].get("rule"), {}).get("supersedes_rules") else 1,
            0 if rules.get(item[1].get("rule"), {}).get("run_first") else 1,
            item[1]["queued_at"],
            item[0],
        ),
    )
    running = [job for job in state["jobs"].values() if job.get("status") == "running"]
    busy = {exclusive_key(job) for job in running}
    slots = config.get("max_parallel_jobs", 1) - len(running)
    claims: list[tuple[str, str, int]] = []
    for job_id, job in ordered:
        if slots <= 0:
            break
        key = exclusive_key(job)
        if key in busy:
            continue
        token = secrets.token_hex(16)
        descriptor = hold_worker_lock(token)
        busy.add(key)
        slots -= 1
        job["status"] = "running"
        job["attempts"] = int(job.get("attempts", 0)) + 1
        job["started_at"] = now()
        job["worker"] = {"token": token}
        job.pop("finished_at", None)
        job.pop("cancel_requested", None)
        claims.append((job_id, token, descriptor))
    return claims


def spawn_worker(config_path: Path, job_id: str, token: str, descriptor: int) -> subprocess.Popen[bytes]:
    """Start a detached worker that inherits the job's liveness lock."""
    log_descriptor = os.open(
        state_directory() / "worker-errors.log", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600
    )
    try:
        if os.fstat(log_descriptor).st_size > 1_000_000:
            os.ftruncate(log_descriptor, 0)
        return subprocess.Popen(
            [
                sys.executable,
                str(Path(__file__).resolve()),
                "--config",
                str(config_path),
                "work",
                job_id,
                "--token",
                token,
                "--lock-fd",
                str(descriptor),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=log_descriptor,
            pass_fds=(descriptor,),
            start_new_session=True,
        )
    finally:
        os.close(log_descriptor)
        os.close(descriptor)


WORKER_MODE = {"active": False}


def work(config: dict[str, Any], job_id: str, token: str, lock_fd: int) -> int:
    """Run one claimed job; the result is recorded only while this worker still owns it."""
    WORKER_MODE["active"] = True
    try:
        os.fstat(lock_fd)
    except OSError as exc:
        raise RunnerError("The worker did not inherit its liveness lock.") from exc
    signal.signal(signal.SIGTERM, note_cancel)
    try:
        return run_claimed_job(config, job_id, token, lock_fd)
    finally:
        worker_lock_path(token).unlink(missing_ok=True)


def run_claimed_job(config: dict[str, Any], job_id: str, token: str, lock_fd: int) -> int:
    with StateLock():
        state = load_state()
        job = state["jobs"].get(job_id)
        if not owns_job(job, token):
            print(json.dumps({"job_id": job_id, "status": "not_owned"}, sort_keys=True))
            return 0
        reason = job.get("cancel_requested")
        if reason:
            job.pop("worker", None)
            job.pop("cancel_requested", None)
            record_superseded(job, reason)
            save_state(state)
            print(json.dumps({"job_id": job_id, "status": "superseded"}, sort_keys=True))
            return 0
        job["worker"]["pid"] = os.getpid()
        rule = next((item for item in config["rules"] if item["name"] == job["rule"]), None)
        try:
            if rule is None:
                raise RunnerError(f"Queued job {job_id} refers to missing rule {job['rule']}.")
            binding = delivery_binding(config, rule)
            if not delivery_allowed(config, rule, job, binding):
                job.pop("worker", None)
                job["status"] = "failed_terminal"
                job["finished_at"] = now()
                job["last_error"] = "Delivery policy changed. Reconcile the queued job before retrying."
                save_state(state)
                return 1
            job["delivery_binding"] = binding
            event = delivery_event(job)
            command = expand_command(rule, event)
        except RunnerError as exc:
            job.pop("worker", None)
            record_failure(job, str(exc))
            save_state(state)
            raise
        save_state(state)

    def remember_handler(pid: int) -> None:
        started = process_field(pid, "lstart")
        if started is None:
            return
        with StateLock():
            current = load_state()
            owned = current["jobs"].get(job_id)
            if owns_job(owned, token):
                owned["worker"]["handler"] = {"pid": pid, "started": started}
                save_state(current)

    environment = os.environ.copy()
    environment.update(
        {
            "GITHUB_LOCAL_EVENT": event["event"],
            "GITHUB_LOCAL_EVENT_ID": event["id"],
            "GITHUB_LOCAL_REPOSITORY": event["repository"],
            "GITHUB_LOCAL_ACTOR": event.get("actor") or "",
        }
    )
    if "issue" in event:
        environment["GITHUB_LOCAL_ISSUE_NUMBER"] = str(event["issue"]["number"])
    else:
        environment["GITHUB_LOCAL_PR_NUMBER"] = str(event["pull_request"]["number"])
    completed = None
    failure = None
    cancelled = False
    try:
        completed = run_handler_command(
            command,
            cwd=Path(rule["working_directory"]).expanduser(),
            env=environment,
            stdin=json.dumps(event, sort_keys=True),
            timeout=rule.get("timeout_seconds", 900),
            pass_fds=(lock_fd,),
            on_start=remember_handler,
        )
    except Cancelled:
        cancelled = True
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as exc:
        if isinstance(exc, subprocess.CalledProcessError):
            failure = f"handler exited with status {exc.returncode}"
        elif isinstance(exc, subprocess.TimeoutExpired):
            failure = "command timed out"
        else:
            failure = "handler could not start"
    continuation_due_at = None
    parse_continuation = (
        failure is None and not cancelled and completed is not None
        and rule.get("continue_partial", False)
    )
    if parse_continuation:
        try:
            continuation_due_at = handler_continuation(completed.stdout)
        except RunnerError as exc:
            failure = str(exc)
    with StateLock():
        state = load_state()
        job = state["jobs"].get(job_id)
        if not owns_job(job, token):
            print(json.dumps({"job_id": job_id, "status": "not_owned"}, sort_keys=True))
            return 0
        job.pop("worker", None)
        reason = job.pop("cancel_requested", None)
        if reason and (cancelled or failure is not None):
            record_superseded(job, reason)
        elif cancelled:
            record_failure(job, "The job worker was stopped before its handler finished.")
        elif failure is not None:
            record_failure(job, failure)
        else:
            job["status"] = "complete"
            job["finished_at"] = now()
            job.pop("attention_retired", None)
            job.pop("stdout", None)
            job.pop("stderr", None)
            job.update(handler_facts(completed.stdout))
            outcome_status = handler_attention_status(completed.stdout)
            if outcome_status:
                job["outcome_status"] = outcome_status
            else:
                job.pop("outcome_status", None)
            decision_url = handler_decision_url(completed.stdout, event)
            if decision_url:
                job["decision_url"] = decision_url
            else:
                job.pop("decision_url", None)
            if continuation_due_at:
                job["outcome_status"] = "PARTIAL"
                job["continuation_due_at"] = continuation_due_at
            else:
                job.pop("continuation_due_at", None)
            job.pop("last_error", None)
            prune_terminal_jobs(state)
        status = job["status"]
        save_state(state)
    if status != "superseded" and failure is not None:
        raise RunnerError(f"Job {job_id} failed: {failure}")
    print(json.dumps({"job_id": job_id, "status": status}, sort_keys=True))
    return 0


def run_once(config: dict[str, Any], config_path: Path, *, wait: bool = False) -> int:
    with StateLock():
        state = load_state()
        poll_started_at = now()
        state["last_poll_started_at"] = poll_started_at
        recover_finished_workers(config, state)
        reconcile_jobs_with_config(config, state)
        # Persist the no-replay boundary before any search or dispatch can fail.
        prepare_authored_pr_baselines(config, state, poll_started_at)
        save_state(state)
        poll(config, state, poll_started_at)
        signal_cancelled_workers(state)
        state["last_successful_poll_at"] = now()
        candidates = due_jobs(state, config)
        claims = claim_jobs(config, state, candidates)
        save_state(state)
        waiting = any(
            job.get("status") in {"pending", "failed_retryable"}
            for job in state["jobs"].values()
        )
    if not claims:
        if candidates:
            print("Due GitHub activity is waiting for a free worker slot.")
        else:
            print(
                "Matching GitHub activity is waiting for its settle window."
                if waiting
                else "No new matching GitHub activity."
            )
        return 0
    result = 0
    workers: list[subprocess.Popen[bytes]] = []
    for job_id, token, descriptor in claims:
        try:
            workers.append(spawn_worker(config_path, job_id, token, descriptor))
        except OSError as exc:
            write_error_log(f"github-local-runner: could not start a worker for {job_id}: {exc}")
            result = 1
    print(json.dumps({"started": [job_id for job_id, _token, _descriptor in claims]}, sort_keys=True))
    if wait:
        for worker in workers:
            if worker.wait() != 0:
                result = 1
    return result


def poll(config: dict[str, Any], state: dict[str, Any], poll_started_at: str) -> None:
    prepare_authored_pr_baselines(config, state, poll_started_at)
    selected = set(repositories(config))
    organizations = authored_pr_organizations(config)
    for organization in organizations:
        selected.update(pr["repository"] for pr in list_authored_pull_requests(
            organization, config["github_account"]))
        # Continue until previously tracked PRs have had a confirmed close wake.
        selected.update(repository for repository, value in state["repositories"].items()
                        if repository.split("/", 1)[0].casefold() == organization.casefold()
                        and value.get("reconcile_open_pull_requests"))
        wildcard_names = {rule["name"] for rule in config["rules"]
                          if rule["event"] in {"pull_request_comment", "pull_request_reconcile"}
                          and rule["repository"].casefold() == (organization + "/*").casefold()}
        for job in state["jobs"].values():
            continuation_due = (job.get("status") == "complete" and job.get("outcome_status") == "PARTIAL"
                                and job.get("continuation_due_at") and not job.get("continuation_queued_at"))
            if job.get("rule") not in wildcard_names or (job.get("status") in {"complete", "superseded", "failed_terminal"}
                                                           and not continuation_due):
                continue
            for event in job_events(job):
                repository = event.get("repository")
                if isinstance(repository, str) and repository.split("/", 1)[0].casefold() == organization.casefold():
                    selected.add(repository)
    for repository in sorted(selected):
        pull_requests = list_pull_requests(repository)
        if repository not in state["repositories"]:
            recover_existing = any(
                rule["repository"] == repository
                and rule["event"] == "pull_request_changed"
                and rule.get("seed_existing", False)
                for rule in config["rules"]
            )
            state["repositories"][repository] = initial_repository_state(
                pull_requests, baseline_heads=not recover_existing
            )
            if has_issue_rules(config, repository):
                initialize_issue_state(state["repositories"][repository], repository)
            if recover_existing:
                discover_pull_request_changes(
                    config, state, repository, pull_requests
                )
            organization = repository.split("/", 1)[0].casefold()
            baseline = state["authored_pr_baselines"].get(organization)
            if baseline is not None and any(repository_matches(rule, repository)
                    and rule["event"] == "pull_request_comment" for rule in config["rules"]):
                repo_state = state["repositories"][repository]
                repo_state["comment_baseline"] = baseline
                repo_state["comment_cursor"] = baseline
                discover_comments(config, state, repository, pull_requests, poll_started_at)
            discover_pull_request_reconciliation(
                config, state, repository, pull_requests, poll_started_at
            )
            continue
        if has_issue_rules(config, repository):
            repo_state = state["repositories"][repository]
            if "issue_cursor" not in repo_state:
                initialize_issue_state(repo_state, repository)
            else:
                if any(
                    rule["repository"] == repository and rule["event"] == "issue_changed"
                    for rule in config["rules"]
                ):
                    discover_issue_changes(config, state, repository, poll_started_at)
                if any(
                    rule["repository"] == repository and rule["event"] == "issue_comment"
                    for rule in config["rules"]
                ):
                    discover_issue_comments(config, state, repository, poll_started_at)
        repo_state = state["repositories"][repository]
        # Existing installations baseline drafts once when this cursor is introduced.
        repo_state.setdefault(
            "draft_including_pull_request_heads",
            {str(pr["number"]): pr["head_sha"] for pr in pull_requests},
        )
        discover_pull_request_changes(config, state, repository, pull_requests)
        discover_pull_request_reconciliation(
            config, state, repository, pull_requests, poll_started_at
        )
        supersede_stale_pull_request_jobs(config, state, repository, pull_requests)
        if any(
            repository_matches(rule, repository)
            and rule["event"] == "pull_request_comment"
            for rule in config["rules"]
        ):
            discover_comments(
                config, state, repository, pull_requests, poll_started_at
            )
        if any(
            rule["repository"] == repository
            and rule["event"] == "pull_request_check_failed"
            for rule in config["rules"]
        ):
            discover_check_failures(config, state, repository, pull_requests)
        active = {str(pr["number"]) for pr in pull_requests if not pr["draft"]}
        heads = state["repositories"][repository]["pull_request_heads"]
        for number in set(heads) - active:
            del heads[number]
        all_active = {str(pr["number"]) for pr in pull_requests}
        all_heads = state["repositories"][repository]["draft_including_pull_request_heads"]
        for number in set(all_heads) - all_active:
            del all_heads[number]
    for organization in conflict_organizations(config):
        discover_conflicts(config, state, organization)
    supersede_jobs_covered_by_completed_work(config, state)
    prune_terminal_jobs(state)


def show_status() -> int:
    state = load_state()
    counts: dict[str, int] = {}
    failed: list[dict[str, Any]] = []
    attention: list[dict[str, Any]] = []
    jobs = list(state["jobs"].values())
    for job_id, job in state["jobs"].items():
        status = job.get("status", "unknown")
        counts[status] = counts.get(status, 0) + 1
        if status == "failed_terminal":
            failed.append({"job_id": job_id, "error": job.get("last_error")})
        outcome_status = job.get("outcome_status") or handler_attention_status(
            job.get("stdout", "")
        )
        if status == "complete" and outcome_status in ATTENTION_OUTCOMES:
            event = job.get("event") or {}
            pr = event.get("pull_request") or {}
            if not attention_is_current(job, jobs):
                continue
            attention.append(
                {
                    "job_id": job_id,
                    "rule": job.get("rule"),
                    "repository": event.get("repository"),
                    "outcome_status": outcome_status,
                    "pr_number": pr.get("number"),
                    "head_sha": pr.get("head_sha"),
                    "finished_at": job.get("finished_at"),
                }
            )
            decision_url = decision_url_for_event(job.get("decision_url"), event)
            if outcome_status == "needs_decision" and decision_url:
                attention[-1]["decision_url"] = decision_url
    print(
        json.dumps(
            {
                "state_file": str(state_directory() / "state.json"),
                "paused_flows": sorted(state.get("paused_flows", [])),
                "status_counts": counts,
                "failed_jobs": failed,
                "attention_jobs": attention,
                "conflict_episodes_needing_review": sorted(
                    key for key, record in state.get("conflict_episodes", {}).items()
                    if isinstance(record, dict) and record.get("active")
                    and record.get("ambiguous_history")
                ),
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0


def configured_flows(config: dict[str, Any]) -> dict[str, list[str]]:
    flows: dict[str, list[str]] = {}
    for rule in config["rules"]:
        group = rule.get("coalesce_group")
        scope = (f"group:{rule['repository']}:{group}" if group
                 else f"rule:{rule['name']}")
        flows.setdefault(scope, []).append(rule["name"])
    return flows


def flow_pause_state(scope: str, paused: set[str], config: dict[str, Any]) -> tuple[bool, bool, list[str]]:
    relevant = [hold for hold in sorted(paused)
                if any(flow_scope_matches(control, scope) or flow_scope_matches(scope, control)
                       for control in expand_flow_scope(hold, config))]
    fully_paused = any(flow_scope_matches(control, scope) for hold in relevant
                       for control in expand_flow_scope(hold, config))
    return fully_paused, bool(relevant) and not fully_paused, relevant


def show_flows(config: dict[str, Any]) -> int:
    state = load_state()
    flows = configured_flows(config)
    paused = set(state.get("paused_flows", []))
    mapped = {hold for scope in flows for hold in flow_pause_state(scope, paused, config)[2]}
    print(json.dumps({"flows": [
        {"scope": scope, "rules": sorted(names), "enabled": not flow_pause_state(scope, paused, config)[0],
         "partially_paused": flow_pause_state(scope, paused, config)[1],
         "pause_scopes": flow_pause_state(scope, paused, config)[2],
         "running_jobs": sum(job_matches_flow(scope, job, config) and job.get("status") == "running"
                             for job in state["jobs"].values())}
        for scope, names in sorted(flows.items())
    ], "unmapped_paused_scopes": sorted(paused - mapped)}, indent=2, sort_keys=True))
    return 0


def set_flow_paused(config: dict[str, Any], rule_name: str, paused: bool) -> int:
    flows = configured_flows(config)
    scope = next((key for key, names in flows.items() if rule_name in names), None)
    if scope is None:
        raise RunnerError(f"Unknown rule: {rule_name}")
    state = load_state()
    paused_flows = set(state.get("paused_flows", []))
    discarded = 0
    if paused:
        paused_flows.add(scope)
        skipped_by_scope = state.setdefault("skipped_event_ids", {})
        touched_scopes = set()
        for job in state["jobs"].values():
            if not job_matches_flow(scope, job, config) or job.get("status") not in {"pending", "failed_retryable"}:
                continue
            for event in job_events(job):
                event_scope = scope
                repository = event.get("repository")
                if scope.startswith("group:") and isinstance(repository, str):
                    concrete = f"group:{repository}:{scope.rsplit(':', 1)[1]}"
                    if flow_scope_matches(scope, concrete):
                        event_scope = concrete
                skipped = skipped_by_scope.setdefault(event_scope, [])
                if event.get("id") not in skipped:
                    skipped.append(event["id"])
                touched_scopes.add(event_scope)
            record_superseded(job, "flow-paused")
            discarded += 1
        for event_scope in touched_scopes:
            del skipped_by_scope[event_scope][:-5000]
    else:
        if scope in paused_flows and any(
            job_matches_flow(scope, job, config) and job.get("status") in {"pending", "failed_retryable"}
            for job in state["jobs"].values()
        ):
            raise RunnerError("Cannot resume a paused flow with queued jobs; reconcile them first.")
        paused_flows.discard(scope)
    state["paused_flows"] = sorted(paused_flows)
    save_state(state)
    fully_paused, partially_paused, relevant = flow_pause_state(scope, paused_flows, config)
    print(json.dumps({"scope": scope, "rules": sorted(flows[scope]),
                      "enabled": not fully_paused, "partially_paused": partially_paused,
                      "pause_scopes": relevant,
                      "discarded_queued_jobs": discarded,
                      "running_jobs": sum(job_matches_flow(scope, job, config) and job.get("status") == "running"
                                          for job in state["jobs"].values())}, sort_keys=True))
    return 0


def retry_job(job_id: str, config: dict[str, Any]) -> int:
    state = load_state()
    job = state["jobs"].get(job_id)
    if not isinstance(job, dict):
        raise RunnerError(f"Unknown job: {job_id}")
    if job.get("status") != "failed_terminal":
        raise RunnerError(f"Job {job_id} is not terminally failed.")
    if any(job_matches_flow(paused, job, config) for paused in state.get("paused_flows", [])):
        raise RunnerError(f"Job {job_id} belongs to a paused flow.")
    job["status"] = "pending"
    job["attempts"] = 0
    job.pop("last_error", None)
    save_state(state)
    print(f"Queued {job_id} for an explicit retry.")
    return 0


def run_cli() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument(
        "operation", choices=("seed", "run", "status", "flows", "pause", "resume", "doctor", "retry", "work")
    )
    parser.add_argument("job_id", nargs="?")
    parser.add_argument("--wait", action="store_true", help="run: wait for started jobs to finish")
    parser.add_argument("--token", help=argparse.SUPPRESS)
    parser.add_argument("--lock-fd", type=int, help=argparse.SUPPRESS)
    arguments = parser.parse_args()
    try:
        config_path = arguments.config.expanduser().resolve()
        config = load_config(config_path)
        if arguments.operation == "work":
            if (
                not arguments.job_id
                or not isinstance(arguments.token, str)
                or not WORKER_TOKEN_PATTERN.fullmatch(arguments.token)
                or arguments.lock_fd is None
            ):
                raise RunnerError("work is started only by the runner.")
            return work(config, arguments.job_id, arguments.token, arguments.lock_fd)
        if arguments.token is not None or arguments.lock_fd is not None:
            raise RunnerError("--token and --lock-fd are only for runner workers.")
        if arguments.wait and arguments.operation != "run":
            raise RunnerError("--wait applies only to run.")
        if arguments.operation == "retry":
            if not arguments.job_id:
                raise RunnerError("retry requires the exact job ID shown by status.")
            with RunLock() as lock:
                if not lock.acquired:
                    print("GitHub Local Runner is already running; retry did nothing.")
                    return 0
                with StateLock():
                    return retry_job(arguments.job_id, config)
        if arguments.operation in {"pause", "resume"}:
            if not arguments.job_id:
                raise RunnerError(f"{arguments.operation} requires a rule name shown by flows.")
            with StateLock():
                return set_flow_paused(config, arguments.job_id, arguments.operation == "pause")
        if arguments.job_id:
            raise RunnerError(f"{arguments.operation} does not accept a job ID.")
        if arguments.operation == "status":
            return show_status()
        if arguments.operation == "flows":
            return show_flows(config)
        require_tools()
        if arguments.operation == "doctor":
            validate_commands(config)
            verify_identity(config["github_account"])
            checked_repositories = set(repositories(config))
            for organization in set(authored_pr_organizations(config)) | set(conflict_organizations(config)):
                checked_repositories.update(pr["repository"] for pr in list_authored_pull_requests(
                    organization, config["github_account"]))
            for repository in sorted(checked_repositories):
                pull_requests = list_pull_requests(repository)
                if has_issue_rules(config, repository):
                    list_issues(repository, now())
                if not any(
                    rule["repository"] == repository
                    and rule["event"] == "pull_request_check_failed"
                    for rule in config["rules"]
                ):
                    continue
                ready = next(
                    (
                        pr
                        for pr in pull_requests
                        if scans_draft_check_failures(config, repository) or not pr["draft"]
                    ),
                    None,
                )
                if ready is not None:
                    list_check_runs(repository, ready["head_sha"])
            print("Config, GitHub identity, discovered repository access, and local paths are valid.")
            return 0
        with RunLock() as lock:
            if not lock.acquired:
                print("GitHub Local Runner is already running; this invocation did nothing.")
                return 0
            verify_identity(config["github_account"])
            if arguments.operation == "seed":
                with StateLock():
                    return seed(config)
            return run_once(config, config_path, wait=arguments.wait)
    except (OSError, RunnerError) as exc:
        message = f"github-local-runner: {exc}"
        write_error_log(message)
        print(message, file=sys.stderr)
        return 1


def main() -> int:
    result = run_cli()
    if result == 0 and not WORKER_MODE["active"] and not has_terminal_failures():
        reset_error_log()
    return result


if __name__ == "__main__":
    raise SystemExit(main())
