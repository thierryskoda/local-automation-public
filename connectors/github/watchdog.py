#!/usr/bin/env python3
"""Monitor and recover the macOS GitHub Local Runner LaunchAgent."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any


MAIN_LABEL = "org.localautomation.github-local-runner"
ROOT = Path(__file__).resolve().parent
DEFAULT_CONFIG = ROOT / "config.json"
def default_state_directory() -> Path:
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


DEFAULT_STATE_DIRECTORY = default_state_directory()
MAIN_PLIST = Path.home() / "Library" / "LaunchAgents" / f"{MAIN_LABEL}.plist"
LAUNCHCTL = Path("/bin/launchctl")
POLL_STALE_AFTER = timedelta(minutes=10)
POLL_IN_PROGRESS_GRACE = timedelta(minutes=15)
QUEUE_OVERDUE_AFTER = timedelta(minutes=10)
RUNNING_GRACE = timedelta(minutes=5)
REPAIRABLE_CODES = {"service_missing", "poll_stale", "queue_overdue", "job_stuck"}
ATTENTION_OUTCOMES = {"needs_decision"}


class WatchdogError(RuntimeError):
    """A concise operational error safe to write to the local error log."""


class WatchdogLock:
    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.handle: Any = None
        self.acquired = False

    def __enter__(self) -> "WatchdogLock":
        self.directory.mkdir(parents=True, exist_ok=True)
        path = self.directory / "watchdog.lock"
        self.handle = path.open("a+", encoding="utf-8")
        path.chmod(0o600)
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


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def parse_time(value: Any, source: str) -> datetime:
    if not isinstance(value, str):
        raise WatchdogError(f"{source} is missing a timestamp.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise WatchdogError(f"{source} has an invalid timestamp.") from exc
    if parsed.tzinfo is None:
        raise WatchdogError(f"{source} timestamp must include a timezone.")
    return parsed.astimezone(timezone.utc)


def state_path(directory: Path) -> Path:
    return directory / "state.json"


def watchdog_state_path(directory: Path) -> Path:
    return directory / "watchdog-state.json"


def watchdog_error_path(directory: Path) -> Path:
    return directory / "watchdog-error.log"


def load_json(path: Path, description: str) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise WatchdogError(f"{description} is missing: {path}") from exc
    except (OSError, json.JSONDecodeError) as exc:
        raise WatchdogError(f"{description} cannot be read: {path}") from exc
    if not isinstance(value, dict):
        raise WatchdogError(f"{description} must be a JSON object: {path}")
    return value


def load_config(path: Path) -> dict[str, Any]:
    config = load_json(path, "Runner config")
    rules = config.get("rules")
    if not isinstance(rules, list):
        raise WatchdogError("Runner config rules must be an array.")
    return config


def load_watchdog_state(directory: Path) -> dict[str, Any]:
    path = watchdog_state_path(directory)
    if not path.exists():
        return {"version": 1}
    value = load_json(path, "Watchdog state")
    if value.get("version") != 1:
        raise WatchdogError("Watchdog state has an unsupported version.")
    # Drop fields left by the retired macOS notification path.
    value.pop("seen_attention_jobs", None)
    incident = value.get("active_incident")
    if isinstance(incident, dict):
        incident.pop("notification_sent", None)
        incident.pop("notified_at", None)
    return value


def save_watchdog_state(directory: Path, state: dict[str, Any]) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", dir=directory, prefix="watchdog-state-", delete=False
    ) as temporary:
        json.dump(state, temporary, indent=2, sort_keys=True)
        temporary.write("\n")
        temporary.flush()
        os.fsync(temporary.fileno())
        temporary_path = Path(temporary.name)
    temporary_path.chmod(0o600)
    os.replace(temporary_path, watchdog_state_path(directory))


def service_status() -> tuple[bool, bool]:
    service = f"gui/{os.getuid()}/{MAIN_LABEL}"
    completed = subprocess.run(
        [str(LAUNCHCTL), "print", service],
        text=True,
        capture_output=True,
        check=False,
        timeout=15,
    )
    if completed.returncode != 0:
        return False, False
    return True, "state = running" in completed.stdout


def repair_service(*, registered: bool, main_plist: Path = MAIN_PLIST,
                   preserve_running: bool = False) -> str:
    domain = f"gui/{os.getuid()}"
    service = f"{domain}/{MAIN_LABEL}"
    if registered:
        command = [str(LAUNCHCTL), "kickstart", *([] if preserve_running else ["-k"]), service]
        action = "requested a non-forcing runner wake" if preserve_running else "kickstarted the registered runner"
    else:
        if not main_plist.is_file():
            return f"could not repair because {main_plist} is missing"
        command = [str(LAUNCHCTL), "bootstrap", domain, str(main_plist)]
        action = "reloaded the runner LaunchAgent"
    completed = subprocess.run(
        command,
        text=True,
        capture_output=True,
        check=False,
        timeout=30,
    )
    if completed.returncode == 0:
        return action
    detail = (completed.stderr or completed.stdout or "no diagnostic output").strip()
    return f"repair failed: {detail[:300]}"


def issue(code: str, summary: str, identity: str = "") -> dict[str, str]:
    return {"code": code, "summary": summary, "identity": identity}


def evaluate_health(
    config: dict[str, Any],
    runner_state: dict[str, Any],
    *,
    registered: bool,
    service_running: bool,
    current_time: datetime,
) -> list[dict[str, str]]:
    issues: list[dict[str, str]] = []
    if not registered:
        issues.append(issue("service_missing", "the runner LaunchAgent is not loaded"))

    jobs = runner_state.get("jobs")
    if runner_state.get("version") != 1 or not isinstance(jobs, dict):
        return issues + [issue("state_invalid", "the runner state has an unsupported shape")]
    episodes = runner_state.get("conflict_episodes", {})
    if isinstance(episodes, dict):
        for subject, record in episodes.items():
            if isinstance(subject, str) and isinstance(record, dict) \
                    and record.get("active") and record.get("ambiguous_history"):
                issues.append(issue("conflict_history_ambiguous",
                                    f"conflict {subject} needs manual review before another repair turn",
                                    subject))

    rule_timeouts = {
        rule.get("name"): rule.get("timeout_seconds", 900)
        for rule in config.get("rules", [])
        if isinstance(rule, dict)
        and isinstance(rule.get("name"), str)
        and type(rule.get("timeout_seconds", 900)) is int
    }
    latest_completed_by_event: dict[tuple[str, str], tuple[str, str]] = {}
    for job_id, job in jobs.items():
        if not isinstance(job, dict) or job.get("status") != "complete":
            continue
        event = job.get("event") if isinstance(job.get("event"), dict) else {}
        queued_at = job.get("queued_at") if isinstance(job.get("queued_at"), str) else ""
        event_id = event.get("id")
        rule = job.get("rule")
        if isinstance(event_id, str) and isinstance(rule, str):
            key = (queued_at, str(job_id))
            if key > latest_completed_by_event.get((rule, event_id), ("", "")):
                latest_completed_by_event[(rule, event_id)] = key
    running_within_timeout = False
    for job_id, job in jobs.items():
        if not isinstance(job, dict):
            issues.append(issue("state_invalid", f"job {job_id} has an invalid shape", str(job_id)))
            continue
        status = job.get("status")
        if status == "failed_terminal":
            issues.append(
                issue("terminal_failure", f"job {job_id} needs manual retry", str(job_id))
            )
        if status == "complete" and job.get("outcome_status") in ATTENTION_OUTCOMES:
            event = job.get("event") if isinstance(job.get("event"), dict) else {}
            event_id = event.get("id")
            rule = job.get("rule")
            if isinstance(event_id, str) and isinstance(rule, str) \
                    and latest_completed_by_event.get((rule, event_id)) == (job.get("queued_at"), str(job_id)):
                issues.append(issue("handler_attention",
                                    f"job {job_id} ended {job['outcome_status']}; inspect its recorded outcome",
                                    f"{rule}:{event_id}"))
        if status != "running":
            continue
        try:
            started_at = parse_time(job.get("started_at"), f"Job {job_id} start")
        except WatchdogError:
            issues.append(issue("job_stuck", f"running job {job_id} has no valid start time", str(job_id)))
            continue
        timeout_seconds = rule_timeouts.get(job.get("rule"), 900)
        allowed_until = started_at + timedelta(seconds=timeout_seconds) + RUNNING_GRACE
        if current_time <= allowed_until:
            running_within_timeout = True
        else:
            issues.append(issue("job_stuck", f"job {job_id} exceeded its configured timeout", str(job_id)))

    poll_process_within_grace = False
    if service_running:
        try:
            last_started = parse_time(
                runner_state.get("last_poll_started_at"), "Last poll start"
            )
        except WatchdogError:
            pass
        else:
            poll_process_within_grace = (
                current_time - last_started <= POLL_IN_PROGRESS_GRACE
            )

    try:
        last_success = parse_time(
            runner_state.get("last_successful_poll_at"), "Last successful poll"
        )
    except WatchdogError:
        issues.append(issue("poll_missing", "no successful runner heartbeat is recorded"))
    else:
        if current_time - last_success > POLL_STALE_AFTER:
            if not poll_process_within_grace:
                age_minutes = int((current_time - last_success).total_seconds() // 60)
                issues.append(
                    issue("poll_stale", f"the last successful poll was {age_minutes} minutes ago")
                )

    if not running_within_timeout:
        queued_jobs = () if poll_process_within_grace else jobs.items()
        for job_id, job in queued_jobs:
            if not isinstance(job, dict) or job.get("status") not in {
                "pending",
                "failed_retryable",
            }:
                continue
            due_value = job.get("not_before", job.get("queued_at"))
            try:
                due_at = parse_time(due_value, f"Job {job_id} due time")
            except WatchdogError:
                issues.append(issue("state_invalid", f"job {job_id} has no valid due time", str(job_id)))
                continue
            if current_time - due_at > QUEUE_OVERDUE_AFTER:
                issues.append(issue("queue_overdue", f"job {job_id} has been due for over 10 minutes", str(job_id)))
    return issues


def incident_fingerprint(issues: list[dict[str, str]]) -> str:
    identities = sorted(f"{item['code']}:{item['identity']}" for item in issues)
    return hashlib.sha256("\n".join(identities).encode()).hexdigest()[:20]


def overdue_rules_have_recent_completions(
    runner_state: dict[str, Any], issues: list[dict[str, str]], current_time: datetime
) -> bool:
    """Avoid a queue-only restart when every overdue rule has recently processed work."""
    jobs = runner_state.get("jobs", {})
    if not isinstance(jobs, dict):
        return False
    latest: dict[str, datetime] = {}
    for job in jobs.values():
        if (not isinstance(job, dict) or job.get("status") != "complete"
                or job.get("outcome_status") is not None or not isinstance(job.get("rule"), str)):
            continue
        try:
            finished = parse_time(job.get("finished_at"), "Job finish")
        except WatchdogError:
            continue
        if current_time - QUEUE_OVERDUE_AFTER <= finished <= current_time:
            rule = job["rule"]
            latest[rule] = max(latest.get(rule, finished), finished)
    overdue = [item for item in issues if item["code"] == "queue_overdue"]
    for item in overdue:
        job = jobs.get(item["identity"])
        if not isinstance(job, dict) or not isinstance(job.get("rule"), str) or job["rule"] not in latest:
            return False
        try:
            due = parse_time(job.get("not_before", job.get("queued_at")), "Job due")
        except WatchdogError:
            return False
        if latest[job["rule"]] < due:
            return False
    return bool(overdue)


def check(
    config_path: Path,
    *,
    state_directory: Path = DEFAULT_STATE_DIRECTORY,
    current_time: datetime | None = None,
    main_plist: Path = MAIN_PLIST,
) -> dict[str, Any]:
    checked_at = current_time or utc_now()
    registered, service_running = service_status()
    runner_state: dict[str, Any] = {}
    try:
        config = load_config(config_path)
    except WatchdogError as exc:
        config = {"rules": []}
        issues = [issue("config_unreadable", str(exc))]
    else:
        try:
            runner_state = load_json(state_path(state_directory), "Runner state")
            issues = evaluate_health(
                config,
                runner_state,
                registered=registered,
                service_running=service_running,
                current_time=checked_at,
            )
        except WatchdogError as exc:
            issues = [issue("state_unreadable", str(exc))]
    if not registered and not any(
        item["code"] == "service_missing" for item in issues
    ):
        issues.insert(
            0, issue("service_missing", "the runner LaunchAgent is not loaded")
        )

    monitor_state = load_watchdog_state(state_directory)
    previous = monitor_state.get("active_incident")
    if not issues:
        if isinstance(previous, dict):
            monitor_state.pop("active_incident", None)
            monitor_state["last_recovered_at"] = checked_at.isoformat().replace("+00:00", "Z")
            save_watchdog_state(state_directory, monitor_state)
        return {"healthy": True, "issues": [], "action": None}

    fingerprint = incident_fingerprint(issues)
    same_incident = isinstance(previous, dict) and previous.get("fingerprint") == fingerprint
    other_repair = any(item["code"] in REPAIRABLE_CODES - {"queue_overdue"} for item in issues)
    queue_overdue = any(item["code"] == "queue_overdue" for item in issues)
    observed_at = current_time or utc_now()
    queue_repair = queue_overdue and not overdue_rules_have_recent_completions(runner_state, issues, observed_at)
    needs_repair = other_repair or queue_repair
    if not same_incident:
        previous = {
            "fingerprint": fingerprint,
            "first_seen_at": checked_at.isoformat().replace("+00:00", "Z"),
            "issues": issues,
            "repair": None,
        }
    attempted = needs_repair and previous.get("repair") is None
    if attempted:
        if queue_repair and not other_repair:
            previous["repair"] = repair_service(registered=registered, main_plist=main_plist, preserve_running=True)
        else:
            previous["repair"] = repair_service(registered=registered, main_plist=main_plist)
    if not same_incident or attempted:
        previous["issues"] = issues
        monitor_state["active_incident"] = previous
        save_watchdog_state(state_directory, monitor_state)

    return {
        "healthy": False,
        "issues": issues,
        "action": previous.get("repair"),
    }


def write_error(directory: Path, message: str) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    path = watchdog_error_path(directory)
    path.write_text(message.rstrip() + "\n", encoding="utf-8")
    path.chmod(0o600)


def clear_error(directory: Path) -> None:
    write_error(directory, "")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument(
        "operation", nargs="?", choices=("check", "status"), default="check"
    )
    arguments = parser.parse_args()
    state_directory = Path(
        os.environ.get("GITHUB_LOCAL_RUNNER_STATE_DIR", DEFAULT_STATE_DIRECTORY)
    ).expanduser()
    try:
        if arguments.operation == "status":
            registered, service_running = service_status()
            result = {
                "service_registered": registered,
                "service_running": service_running,
                "watchdog_state": load_watchdog_state(state_directory),
            }
        else:
            with WatchdogLock(state_directory) as lock:
                if not lock.acquired:
                    print("GitHub Local Runner watchdog is already running; check did nothing.")
                    return 0
                result = check(
                    arguments.config.expanduser().resolve(),
                    state_directory=state_directory,
                )
        if arguments.operation == "check":
            clear_error(state_directory)
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0
    except (OSError, WatchdogError, subprocess.SubprocessError) as exc:
        message = f"github-local-runner watchdog: {exc}"
        try:
            write_error(state_directory, message)
        except OSError:
            pass
        print(message, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
