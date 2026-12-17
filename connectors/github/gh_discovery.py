"""Select explicit repositories, active pull requests and unfinished work."""

from __future__ import annotations

from typing import Any, Callable

from .gh_config import ORGANIZATION_PATTERN, REPOSITORY_PATTERN
from .gh_jobs import job_events


def repositories(config: dict[str, Any]) -> list[str]:
    return sorted(
        {
            rule["repository"]
            for rule in config["rules"]
            if REPOSITORY_PATTERN.fullmatch(rule["repository"])
        }
    )


def authored_pr_organizations(config: dict[str, Any]) -> list[str]:
    return sorted(
        {
            rule["repository"].split("/", 1)[0]
            for rule in config["rules"]
            if rule["event"] in {"pull_request_comment", "pull_request_reconcile"}
            and ORGANIZATION_PATTERN.fullmatch(rule["repository"])
        }
    )


def prepare_authored_pr_baselines(
    config: dict[str, Any], state: dict[str, Any], timestamp: str
) -> None:
    baselines = state.setdefault("authored_pr_baselines", {})
    for organization in authored_pr_organizations(config):
        baselines.setdefault(organization.casefold(), timestamp)


def conflict_organizations(config: dict[str, Any]) -> list[str]:
    return sorted(
        {
            rule["repository"].split("/", 1)[0]
            for rule in config["rules"]
            if rule["event"] == "pull_request_conflicted"
            and ORGANIZATION_PATTERN.fullmatch(rule["repository"])
        }
    )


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
    return {rule["name"] for rule in config["rules"] if rule.get("include_drafts", False)}


def selected_repositories(
    config: dict[str, Any],
    state: dict[str, Any],
    list_authored_pull_requests: Callable[[str, str], list[dict[str, Any]]],
) -> list[str]:
    selected = set(repositories(config))
    organizations = authored_pr_organizations(config)
    for organization in organizations:
        selected.update(
            pr["repository"]
            for pr in list_authored_pull_requests(organization, config["github_account"])
        )
        # Continue until previously tracked PRs have had a confirmed close wake.
        selected.update(
            repository
            for repository, value in state["repositories"].items()
            if repository.split("/", 1)[0].casefold() == organization.casefold()
            and value.get("reconcile_open_pull_requests")
        )
        wildcard_names = {
            rule["name"]
            for rule in config["rules"]
            if rule["event"] in {"pull_request_comment", "pull_request_reconcile"}
            and rule["repository"].casefold() == (organization + "/*").casefold()
        }
        for job in state["jobs"].values():
            continuation_due = (
                job.get("status") == "complete"
                and job.get("outcome_status") == "PARTIAL"
                and job.get("continuation_due_at")
                and not job.get("continuation_queued_at")
            )
            if job.get("rule") not in wildcard_names or (
                job.get("status") in {"complete", "superseded", "failed_terminal"}
                and not continuation_due
            ):
                continue
            for event in job_events(job):
                repository = event.get("repository")
                if (
                    isinstance(repository, str)
                    and repository.split("/", 1)[0].casefold() == organization.casefold()
                ):
                    selected.add(repository)
    return sorted(selected)
