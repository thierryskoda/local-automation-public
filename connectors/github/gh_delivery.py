"""Handler payloads and sanitized result interpretation."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from .gh_config import REPOSITORY_PATTERN, RunnerError
from .gh_jobs import job_events

ATTENTION_OUTCOMES = {"blocked", "needs_decision", "needs_new_head"}


ARCHIVED_HANDLER_STATUSES = {
    "already_reviewed",
    "blocked",
    "clear",
    "complete",
    "failed",
    "needs_decision",
    "needs_new_head",
    "no_change",
    "posted",
    "skipped",
}


def expand_command(rule: dict[str, Any], event: dict[str, Any]) -> list[str]:
    if "issue" in event:
        number = event["issue"].get("number")
        if type(number) is not int or number < 1:
            raise RunnerError(f"Job for rule {rule['name']} has no valid issue number.")
        return [
            str(number) if argument == "{issue_number}" else argument
            for argument in rule["command"]
        ]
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
        if (
            not isinstance(primary, dict)
            or primary != first
            or "issue" in first
            or not isinstance(pr, dict)
            or type(pr.get("number")) is not int
            or pr["number"] < 1
            or ("events" in job and not isinstance(job["events"], list))
            or (len(events) > 1 and not job.get("coalesce_key"))
            or (isinstance(job.get("events"), list) and len(job["events"]) != len(events))
            or any(
                event.get("event") != "pull_request_comment"
                or event.get("repository") != repository
                or not isinstance(event.get("pull_request"), dict)
                or event["pull_request"].get("number") != pr["number"]
                for event in events
            )
        ):
            raise RunnerError("Closed-comment custody requires a single-PR comment batch.")
    if not job.get("coalesce_key"):
        if len(events) > 1 and all(
            event.get("event") == "pull_request_reconcile" for event in events
        ):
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
    if (
        not isinstance(repository, str)
        or not REPOSITORY_PATTERN.fullmatch(repository)
        or type(number) is not int
        or number <= 0
        or not isinstance(value, str)
    ):
        return None
    route = "pull" if kind == "pull_request" else "issues"
    anchor = (
        r"(?:issuecomment-[1-9][0-9]*|discussion_r[1-9][0-9]*|pullrequestreview-[1-9][0-9]*)"
        if kind == "pull_request"
        else r"issuecomment-[1-9][0-9]*"
    )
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
    if (
        not isinstance(key[0], str)
        or not REPOSITORY_PATTERN.fullmatch(key[0])
        or type(key[2]) is not int
        or key[2] <= 0
    ):
        return True  # Legacy/incomplete records cannot retire another item's question.
    head = (job.get("event", {}).get("pull_request") or {}).get("head_sha")
    for candidate in jobs:
        if candidate is job or identity(candidate) != key:
            continue
        candidate_head = (candidate.get("event", {}).get("pull_request") or {}).get("head_sha")
        if (
            head
            and candidate_head
            and head != candidate_head
            and candidate.get("queued_at", "") >= job.get("queued_at", "")
        ):
            return False
        if (
            candidate_head == head
            and candidate.get("rule") == job.get("rule")
            and candidate.get("status") == "complete"
            and order(candidate) > order(job)
        ):
            return False
    return True
