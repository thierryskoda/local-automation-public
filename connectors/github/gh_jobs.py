"""Routing rules, delivery identity and job scopes."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from .gh_config import ORGANIZATION_PATTERN, REPOSITORY_PATTERN


def repository_matches(rule: dict[str, Any], repository: str) -> bool:
    selector = rule["repository"]
    return selector == repository or (
        rule["event"]
        in {"pull_request_conflicted", "pull_request_comment", "pull_request_reconcile"}
        and selector.casefold() == (repository.split("/", 1)[0] + "/*").casefold()
    )


def matching_rules(
    config: dict[str, Any],
    repository: str,
    event: dict[str, Any],
    *,
    source_body: str | None = None,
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
        if (
            event_name == "issue_comment"
            and event.get("action") == "edited"
            and not rule.get("mention_only")
        ):
            continue
        if rule.get("mention_only"):
            body = source_body
            if body is None:
                comment = event.get("comment")
                body = comment.get("body") if isinstance(comment, dict) else None
            if (
                not isinstance(actor, str)
                or actor.casefold() == config["github_account"].casefold()
                or not mentions_account(body, config["github_account"])
            ):
                continue
        matches.append(rule)
    return matches


def mentions_account(body: Any, account: str) -> bool:
    """A GitHub @handle, not part of an email address or longer username."""
    return (
        isinstance(body, str)
        and re.search(
            rf"(?<![A-Za-z0-9-])@{re.escape(account)}(?![A-Za-z0-9-])",
            body,
            flags=re.IGNORECASE,
        )
        is not None
    )


def delivery_binding(config: dict[str, Any], rule: dict[str, Any]) -> str:
    """Bind a retry to the handler and permissions of its whole delivery group."""
    group = rule.get("coalesce_group")
    members = (
        [rule]
        if not group
        else [
            item
            for item in config.get("rules", [rule])
            if item.get("coalesce_group") == group
            and item.get("repository") == rule.get("repository")
        ]
    )
    fields = (
        "repository",
        "event",
        "coalesce_group",
        "actors",
        "pull_request_authors",
        "issue_authors",
        "include_drafts",
        "mention_only",
        "command",
        "working_directory",
    )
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
        if not group or not any(
            item.get("coalesce_group") == group and item["repository"] == rule["repository"]
            for item in matches
        ):
            return False
    return bool(events)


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
    return bool(
        ORGANIZATION_PATTERN.fullmatch(selector)
        and REPOSITORY_PATTERN.fullmatch(repository)
        and selector.casefold() == (repository.split("/", 1)[0] + "/*").casefold()
    )


def expand_flow_scope(scope: str, config: dict[str, Any]) -> list[str]:
    """Keep old rule-scoped holds effective when their rule now belongs to a group."""
    if not scope.startswith("rule:"):
        return [scope]
    rule = next(
        (rule for rule in config["rules"] if rule["name"] == scope.removeprefix("rule:")), None
    )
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
    return f"group:{repository}:{group}" if group else f"rule:{job.get('rule', 'unknown')}"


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
    return flow_scope_matches(configured, actual) and any(
        flow_scope_matches(control, actual) for control in controls
    )


def same_pull_request_version(first: dict[str, Any], second: dict[str, Any]) -> bool:
    first_pr = first.get("pull_request")
    second_pr = second.get("pull_request")
    return (
        isinstance(first_pr, dict)
        and isinstance(second_pr, dict)
        and first.get("repository") == second.get("repository")
        and first_pr.get("number") == second_pr.get("number")
        and first_pr.get("head_sha") == second_pr.get("head_sha")
    )


def exclusive_key(job: dict[str, Any]) -> str:
    """Jobs sharing this key never run at the same time: one job per PR or issue across all rules."""
    events = job_events(job)
    first = events[0] if events else {}
    subject = first.get("pull_request") if "pull_request" in first else first.get("issue")
    number = subject.get("number") if isinstance(subject, dict) else None
    if type(number) is not int:
        return f"{job_scope(job)}:unknown"
    return f"{first.get('repository')}#{number}"


def configured_flows(config: dict[str, Any]) -> dict[str, list[str]]:
    flows: dict[str, list[str]] = {}
    for rule in config["rules"]:
        group = rule.get("coalesce_group")
        scope = f"group:{rule['repository']}:{group}" if group else f"rule:{rule['name']}"
        flows.setdefault(scope, []).append(rule["name"])
    return flows


def flow_pause_state(
    scope: str, paused: set[str], config: dict[str, Any]
) -> tuple[bool, bool, list[str]]:
    relevant = [
        hold
        for hold in sorted(paused)
        if any(
            flow_scope_matches(control, scope) or flow_scope_matches(scope, control)
            for control in expand_flow_scope(hold, config)
        )
    ]
    fully_paused = any(
        flow_scope_matches(control, scope)
        for hold in relevant
        for control in expand_flow_scope(hold, config)
    )
    return fully_paused, bool(relevant) and not fully_paused, relevant
