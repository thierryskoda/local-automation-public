"""Configuration, command validation and shared input errors."""

from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path
from typing import Any

MAX_PARALLEL_JOBS_LIMIT = 8


ALLOWED_EVENTS = {
    "pull_request_changed",
    "pull_request_reconcile",
    "pull_request_conflicted",
    "pull_request_comment",
    "pull_request_check_failed",
    "issue_changed",
    "issue_comment",
}


REPOSITORY_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")


ORGANIZATION_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+/\*$")


RULE_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+$")


class RunnerError(RuntimeError):
    """A concise operational error safe to print to the terminal."""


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
    if (
        not {"github_account", "rules"}
        <= set(value)
        <= {"github_account", "rules", "max_parallel_jobs"}
    ):
        raise RunnerError(
            "Config must contain github_account, rules, and optionally max_parallel_jobs."
        )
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
        if (
            ORGANIZATION_PATTERN.fullmatch(rule["repository"])
            and rule["event"] in {"pull_request_comment", "pull_request_reconcile"}
            and rule.get("pull_request_authors") != [account]
        ):
            raise RunnerError(
                f"Rule {rule['name']} requires the signed-in account as its sole PR author."
            )
        if rule["name"] in names:
            raise RunnerError(f"Rule name is duplicated: {rule['name']}")
        names.add(rule["name"])
    for rule in rules:
        for target in rule.get("supersedes_rules", []):
            if target not in names:
                raise RunnerError(f"Rule {rule['name']} supersedes unknown rule {target}.")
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
            issue_group = reference["event"].startswith("issue_") and rule["event"].startswith(
                "issue_"
            )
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
                rule.get(field, defaults.get(field)) != reference.get(field, defaults.get(field))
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
        or (
            event in {"pull_request_conflicted", "pull_request_comment", "pull_request_reconcile"}
            and organization_rule
        )
    ):
        raise RunnerError(
            f"Rule {name} repository must be owner/name, or owner/* for supported PR events."
        )
    if not isinstance(event, str) or event not in ALLOWED_EVENTS:
        raise RunnerError(f"Rule {name} has unsupported event {event!r}.")
    if (
        not isinstance(command, list)
        or not command
        or not all(isinstance(argument, str) and argument for argument in command)
    ):
        raise RunnerError(f"Rule {name} command must be a non-empty string array.")
    for argument in command:
        if "{" in argument or "}" in argument:
            placeholder = "{issue_number}" if event.startswith("issue_") else "{pr_number}"
            if argument != placeholder:
                raise RunnerError(f"Rule {name} may only use {placeholder} as a complete argument.")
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
        or not all(isinstance(author, str) and author for author in pull_request_authors)
    ):
        raise RunnerError(f"Rule {name} pull_request_authors must be a non-empty string array.")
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
        not isinstance(coalesce_group, str) or not RULE_NAME_PATTERN.fullmatch(coalesce_group)
    ):
        raise RunnerError(f"Rule {name} coalesce_group has an invalid name.")
    seed_existing = rule.get("seed_existing", False)
    if type(seed_existing) is not bool:
        raise RunnerError(f"Rule {name} seed_existing must be true or false.")
    if seed_existing and event != "pull_request_changed":
        raise RunnerError(f"Rule {name} seed_existing is only valid for pull_request_changed.")
    include_drafts = rule.get("include_drafts", False)
    if type(include_drafts) is not bool:
        raise RunnerError(f"Rule {name} include_drafts must be true or false.")
    if include_drafts and event not in {
        "pull_request_changed",
        "pull_request_reconcile",
        "pull_request_comment",
        "pull_request_check_failed",
        "pull_request_conflicted",
    }:
        raise RunnerError(
            f"Rule {name} include_drafts is only valid for PR change, comment, check failure, or conflict events."
        )
    continue_partial = rule.get("continue_partial", False)
    if type(continue_partial) is not bool:
        raise RunnerError(f"Rule {name} continue_partial must be true or false.")
    if continue_partial and event.startswith("issue_"):
        raise RunnerError(f"Rule {name} continue_partial applies only to PR events.")
    coalesce_wakes = rule.get("coalesce_reconciliation_wakes", False)
    if type(coalesce_wakes) is not bool or (
        coalesce_wakes
        and (
            event != "pull_request_reconcile"
            or not continue_partial
            or coalesce_group is not None
            or settle != 0
        )
    ):
        raise RunnerError(
            f"Rule {name} coalesce_reconciliation_wakes requires an ungrouped PR reconciliation rule with continue_partial and no settle delay."
        )
    if type(rule.get("run_first", False)) is not bool:
        raise RunnerError(f"Rule {name} run_first must be true or false.")
    cancel_superseded = rule.get("cancel_superseded", False)
    if type(cancel_superseded) is not bool:
        raise RunnerError(f"Rule {name} cancel_superseded must be true or false.")
    if cancel_superseded and event.startswith("issue_"):
        raise RunnerError(f"Rule {name} cancel_superseded applies only to PR events.")
    preserve = rule.get("preserve_comment_on_head_change", False)
    if type(preserve) is not bool or (preserve and event != "pull_request_comment"):
        raise RunnerError(
            f"Rule {name} preserve_comment_on_head_change applies only to PR comments."
        )
    preserve_closed = rule.get("preserve_comment_on_close", False)
    if type(preserve_closed) is not bool or (
        preserve_closed and (event != "pull_request_comment" or cancel_superseded)
    ):
        raise RunnerError(
            f"Rule {name} preserve_comment_on_close requires PR comments without cancellation."
        )
    supersedes = rule.get("supersedes_rules")
    if supersedes is not None and (
        not isinstance(supersedes, list)
        or not supersedes
        or not all(
            isinstance(target, str) and RULE_NAME_PATTERN.fullmatch(target) for target in supersedes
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
            raise RunnerError(f"Rule {rule['name']} command is not executable: {program}")
        if (
            re.fullmatch(r"python(?:\d+(?:\.\d+)*)?|node(?:js)?", Path(program).name)
            and len(rule["command"]) > 1
            and not rule["command"][1].startswith("-")
        ):
            script = Path(rule["command"][1]).expanduser()
            if not script.is_absolute():
                script = Path(rule["working_directory"]).expanduser() / script
            if not script.is_file():
                raise RunnerError(f"Rule {rule['name']} script does not exist: {script}")
