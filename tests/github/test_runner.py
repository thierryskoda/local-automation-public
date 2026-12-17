#!/usr/bin/env python3
"""Behavior tests for the GitHub Local Runner CLI."""

from __future__ import annotations

import json
import os
import fcntl
import importlib.util
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
RUNNER = ROOT / "connectors" / "github" / "runner.py"
HEAD_A = "a" * 40


FAKE_GH = r'''#!/usr/bin/env python3
import json
import os
import sys

args = sys.argv[1:]
if args[:3] == ["api", "user", "--jq"]:
    print(os.environ.get("FAKE_GITHUB_ACCOUNT", "maintainer"))
elif args[:2] == ["api", "graphql"]:
    if os.environ.get("FAKE_GH_FAIL_GRAPHQL") == "1":
        print("simulated GraphQL failure", file=sys.stderr)
        raise SystemExit(1)
    if any("repository(owner:" in arg for arg in args):
        status = os.environ.get("FAKE_CONFLICT_RECHECK", "CONFLICTING")
        pr = None if status == "closed" else {"state": "OPEN", "author": {"login": "maintainer"}, "mergeable": status}
        print(json.dumps({"data": {"repository": {"pullRequest": pr}}}))
    else:
        nodes = json.loads(os.environ.get("FAKE_CONFLICT_PRS", "[]"))
        print(json.dumps({"data": {"search": {"issueCount": len(nodes),
            "pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": nodes}}}))
elif args[:3] == ["api", "--method", "GET"] and "/issues/comments" in args[3]:
    print(json.dumps([json.loads(os.environ.get("FAKE_ISSUE_COMMENTS", "[]"))]))
elif args[:3] == ["api", "--method", "GET"] and args[3].endswith("/issues"):
    print(json.dumps([json.loads(os.environ.get("FAKE_ISSUES", "[]"))]))
elif args[:2] == ["api", "repos/acme/widget/issues/7"]:
    values = json.loads(os.environ.get("FAKE_ISSUES", "[]"))
    print(json.dumps(next(value for value in values if value["number"] == 7)))
elif args[:2] == ["api", "repos/acme/widget/pulls/7"]:
    print(json.dumps({"number": 7, "state": os.environ.get("FAKE_PULL_STATE", "closed")}))
elif args[:3] == ["api", "--method", "GET"] and "/pulls/comments" in args[3]:
    print(json.dumps([json.loads(os.environ.get("FAKE_REVIEW_COMMENTS", "[]"))]))
elif args[:3] == ["api", "--method", "GET"] and "/reviews" in args[3]:
    print(json.dumps([json.loads(os.environ.get("FAKE_PR_REVIEWS", "[]"))]))
elif args[:3] == ["api", "--method", "GET"] and args[3].endswith("/pulls"):
    if os.environ.get("FAKE_GH_FAIL_PULLS") == "1":
        print("simulated GitHub failure", file=sys.stderr)
        raise SystemExit(1)
    print(json.dumps([json.loads(os.environ.get("FAKE_PULLS", "[]"))]))
elif args[:3] == ["api", "--method", "GET"] and args[3].endswith("/check-runs"):
    check_runs = json.loads(os.environ.get("FAKE_CHECK_RUNS", "[]"))
    print(json.dumps([{"total_count": len(check_runs), "check_runs": check_runs}]))
else:
    print("unexpected gh invocation: " + repr(args), file=sys.stderr)
    raise SystemExit(2)
'''


HANDLER = r'''#!/usr/bin/env python3
import json
import os
import sys
from pathlib import Path

import fcntl
import time

state = Path(os.environ["FAKE_HANDLER_STATE"])
with open(f"{state}.lock", "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    calls = json.loads(state.read_text()) if state.exists() else []
    calls.append(json.loads(sys.stdin.read()))
    state.write_text(json.dumps(calls))
barrier = os.environ.get("FAKE_HANDLER_BARRIER")
if barrier:
    Path(barrier, sys.argv[1]).touch()
    deadline = time.monotonic() + 10
    while len(list(Path(barrier).iterdir())) < 2:
        if time.monotonic() > deadline:
            print("handlers did not overlap", file=sys.stderr)
            raise SystemExit(1)
        time.sleep(0.05)
if os.environ.get("FAKE_HANDLER_SLEEP"):
    time.sleep(float(os.environ["FAKE_HANDLER_SLEEP"]))
if os.environ.get("FAKE_HANDLER_FAIL") == "1":
    print("simulated handler failure", file=sys.stderr)
    raise SystemExit(1)
if os.environ.get("FAKE_HANDLER_OUTCOME"):
    print(os.environ["FAKE_HANDLER_OUTCOME"])
'''


def pull_request(
    number: int, head: str, *, draft: bool = False, author: str = "alice"
) -> dict[str, object]:
    return {
        "number": number,
        "html_url": f"https://github.com/acme/widget/pull/{number}",
        "draft": draft,
        "user": {"login": author},
        "head": {"sha": head},
        "updated_at": "2099-01-01T00:00:00Z",
    }


def conflict_pr(number: int = 7, *, mergeable: str = "CONFLICTING",
                base: str = "b" * 40, head: str = HEAD_A,
                draft: bool = True) -> dict[str, object]:
    return {"number": number, "url": f"https://github.com/acme/widget/pull/{number}",
            "isDraft": draft, "author": {"login": "maintainer"},
            "repository": {"nameWithOwner": "acme/widget"},
            "headRefOid": head, "baseRefOid": "f" * 40,
            "baseRef": {"target": {"oid": base}},
            "mergeable": mergeable, "mergeStateStatus": "DRAFT" if draft else "DIRTY"}


def issue(number: int = 7, *, title: str = "Work item", author: str = "ket") -> dict[str, object]:
    return {
        "number": number,
        "html_url": f"https://github.com/acme/widget/issues/{number}",
        "title": title,
        "body": "A bounded outcome.",
        "user": {"login": author},
        "created_at": "2000-01-01T00:00:00Z",
        "updated_at": "2000-01-01T00:00:00Z",
    }


def check_run(
    check_id: int,
    *,
    head: str = HEAD_A,
    name: str = "test",
    status: str = "completed",
    conclusion: str | None = "failure",
) -> dict[str, object]:
    return {
        "id": check_id,
        "name": name,
        "head_sha": head,
        "status": status,
        "conclusion": conclusion,
        "html_url": f"https://github.com/acme/widget/runs/{check_id}",
        "details_url": (
            f"https://github.com/acme/widget/actions/runs/9/job/{check_id}"
        ),
        "started_at": "2099-01-01T00:00:00Z",
        "completed_at": "2099-01-01T00:01:00Z",
        "app": {"slug": "github-actions", "name": "GitHub Actions"},
        "check_suite": {"id": 55},
    }



def now_text() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def load_runner_module():
    spec = importlib.util.spec_from_file_location("github_runner_under_test", RUNNER)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

class RunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.bin = self.directory / "bin"
        self.bin.mkdir()
        self.state = self.directory / "state"
        self.handler_state = self.directory / "handler-calls.json"
        self.error_log = self.directory / "last-error.log"
        # Imported runner helpers must be isolated too, not just subprocesses.
        runtime_environment = patch.dict(os.environ, {
            "GITHUB_LOCAL_RUNNER_STATE_DIR": str(self.state),
            "GITHUB_LOCAL_RUNNER_ERROR_LOG": str(self.error_log),
        })
        runtime_environment.start()
        self.addCleanup(runtime_environment.stop)

        gh = self.bin / "gh"
        gh.write_text(textwrap.dedent(FAKE_GH))
        gh.chmod(0o755)
        self.handler = self.bin / "handler"
        self.handler.write_text(textwrap.dedent(HANDLER))
        self.handler.chmod(0o755)

        self.config = self.directory / "config.json"
        self.write_config("pull_request_changed")
        self.environment = os.environ.copy()
        self.environment.update(
            {
                "PATH": f"{self.bin}:{self.environment['PATH']}",
                "FAKE_HANDLER_STATE": str(self.handler_state),
                "FAKE_PULLS": "[]",
                "FAKE_ISSUE_COMMENTS": "[]",
                "FAKE_REVIEW_COMMENTS": "[]",
                "FAKE_PR_REVIEWS": "[]",
                "FAKE_CHECK_RUNS": "[]",
                "GITHUB_LOCAL_RUNNER_STATE_DIR": str(self.state),
                "GITHUB_LOCAL_RUNNER_ERROR_LOG": str(self.error_log),
            }
        )

    def write_config(self, event: str) -> None:
        self.config.write_text(
            json.dumps(
                {
                    "github_account": "maintainer",
                    "rules": [
                        {
                            "name": "new-pr-version",
                            "repository": "acme/widget",
                            "event": event,
                            "actors": ["alice"],
                            "command": [str(self.handler), "{pr_number}"],
                            "working_directory": str(self.directory),
                        }
                    ],
                }
            )
        )

    def require_mention(self) -> None:
        config = json.loads(self.config.read_text())
        config["rules"][0]["mention_only"] = True
        self.config.write_text(json.dumps(config))

    def write_coalescing_config(self, *, settle_seconds: int = 90) -> None:
        self.config.write_text(
            json.dumps(
                {
                    "github_account": "maintainer",
                    "rules": [
                        {
                            "name": "new-pr-version",
                            "repository": "acme/widget",
                            "event": "pull_request_changed",
                            "actors": ["alice"],
                            "command": [str(self.handler), "{pr_number}"],
                            "working_directory": str(self.directory),
                            "settle_seconds": settle_seconds,
                            "coalesce_group": "pr-review",
                            "seed_existing": True,
                        },
                        {
                            "name": "comment-follow-up",
                            "repository": "acme/widget",
                            "event": "pull_request_comment",
                            "actors": ["alice"],
                            "command": [str(self.handler), "{pr_number}"],
                            "working_directory": str(self.directory),
                            "settle_seconds": settle_seconds,
                            "coalesce_group": "pr-review",
                        },
                    ],
                }
            )
        )

    def write_issue_config(self, *, settle_seconds: int = 0) -> None:
        self.config.write_text(
            json.dumps(
                {
                    "github_account": "maintainer",
                    "rules": [
                        {
                            "name": "ket-issue-change",
                            "repository": "acme/widget",
                            "event": "issue_changed",
                            "issue_authors": ["ket"],
                            "command": [str(self.handler), "{issue_number}"],
                            "working_directory": str(self.directory),
                            "settle_seconds": settle_seconds,
                            "coalesce_group": "issue-review",
                        },
                        {
                            "name": "ket-issue-comment",
                            "repository": "acme/widget",
                            "event": "issue_comment",
                            "actors": ["ket"],
                            "command": [str(self.handler), "{issue_number}"],
                            "working_directory": str(self.directory),
                            "settle_seconds": settle_seconds,
                            "coalesce_group": "issue-review",
                        },
                    ],
                }
            )
        )

    def tearDown(self) -> None:
        self.temp.cleanup()

    def execute(self, operation: str, *extra: str) -> subprocess.CompletedProcess[str]:
        if operation == "run":
            extra = ("--wait", *extra)
        return subprocess.run(
            [
                sys.executable,
                str(RUNNER),
                "--config",
                str(self.config),
                operation,
                *extra,
            ],
            cwd=ROOT,
            env=self.environment,
            text=True,
            capture_output=True,
        )

    def calls(self) -> list[dict[str, object]]:
        if not self.handler_state.exists():
            return []
        return json.loads(self.handler_state.read_text())

    def write_conflict_config(self) -> None:
        self.config.write_text(json.dumps({"github_account": "maintainer", "rules": [{
            "name": "conflict-repair", "repository": "acme/*",
            "event": "pull_request_conflicted", "pull_request_authors": ["maintainer"],
            "include_drafts": True, "cancel_superseded": True,
            "command": [str(self.handler), "{pr_number}"],
            "working_directory": str(self.directory),
        }]}))

    def test_conflict_episode_rearms_on_new_head_and_after_clean(self) -> None:
        self.write_conflict_config()
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr()])
        self.assertEqual(self.execute("seed").returncode, 0)
        first = self.execute("run")
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(self.calls()[0]["event"], "pull_request_conflicted")
        self.assertEqual(self.calls()[0]["pull_request"]["base_sha"], "b" * 40)
        self.assertEqual(len(self.calls()), 1)

        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr(base="c" * 40)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)

        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr(base="c" * 40, head="d" * 40)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 2)
        self.assertNotEqual(self.calls()[0]["id"], self.calls()[1]["id"])

        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr(mergeable="UNKNOWN")])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 2)

        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr(mergeable="MERGEABLE")])
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr()])
        second = self.execute("run")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(len(self.calls()), 3)
        self.assertNotEqual(self.calls()[1]["id"], self.calls()[2]["id"])

    def test_incomplete_conflict_search_preserves_episode(self) -> None:
        self.write_conflict_config()
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr()])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_GH_FAIL_GRAPHQL"] = "1"
        self.assertNotEqual(self.execute("run").returncode, 0)
        del self.environment["FAKE_GH_FAIL_GRAPHQL"]
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)

    def test_search_omission_does_not_rearm_an_open_conflict(self) -> None:
        self.write_conflict_config()
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr()])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CONFLICT_PRS"] = "[]"
        self.environment["FAKE_CONFLICT_RECHECK"] = "CONFLICTING"
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr()])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)

    def test_active_conflict_never_replays_completed_delivery(self) -> None:
        self.write_conflict_config()
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr()])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        for job in state["jobs"].values():
            job["queued_at"] = "2000-01-01T00:00:00Z"
        state_path.write_text(json.dumps(state))
        replay = self.execute("run")
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual(len(self.calls()), 1)

    def test_existing_active_episode_suppresses_base_only_retry_after_upgrade(self) -> None:
        self.write_conflict_config()
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr()])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        state["conflict_episodes"]["acme/widget#7"].pop("head_sha")
        state_path.write_text(json.dumps(state))
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr(base="c" * 40)])
        replay = self.execute("run")
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual(len(self.calls()), 1)

    def test_existing_episode_with_pruned_history_needs_manual_review(self) -> None:
        self.write_conflict_config()
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr()])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        state["conflict_episodes"]["acme/widget#7"].pop("head_sha")
        state["jobs"] = {}
        state_path.write_text(json.dumps(state))
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr(head="d" * 40)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)
        status = json.loads(self.execute("status").stdout)
        self.assertEqual(status["conflict_episodes_needing_review"], ["acme/widget#7"])
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr(mergeable="MERGEABLE")])
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CONFLICT_PRS"] = json.dumps([conflict_pr(head="d" * 40)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(json.loads(self.execute("status").stdout)["conflict_episodes_needing_review"], [])

    def test_issue_baseline_does_not_replay_and_new_issue_runs_once(self) -> None:
        self.write_issue_config()
        self.environment["FAKE_ISSUES"] = json.dumps([issue(title="Existing")])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.calls(), [])

        added = issue(8, title="New issue")
        added["created_at"] = "2099-01-01T00:00:00Z"
        added["updated_at"] = "2099-01-01T00:00:00Z"
        self.environment["FAKE_ISSUES"] = json.dumps([issue(title="Existing"), added])
        first = self.execute("run")
        second = self.execute("run")

        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["events"][0]["action"], "opened")
        self.assertEqual(self.calls()[0]["issue"]["number"], 8)

    def test_issue_created_during_baseline_is_reviewed(self) -> None:
        self.write_issue_config()
        arriving = issue(title="Arriving during baseline")
        arriving["created_at"] = "2099-01-01T00:00:00Z"
        arriving["updated_at"] = "2099-01-01T00:00:00Z"
        self.environment["FAKE_ISSUES"] = json.dumps([arriving])

        self.assertEqual(self.execute("seed").returncode, 0)
        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["events"][0]["action"], "opened")

    def test_issue_edit_is_reviewed_without_claiming_editor_identity(self) -> None:
        self.write_issue_config()
        self.environment["FAKE_ISSUES"] = json.dumps([issue()])
        self.assertEqual(self.execute("seed").returncode, 0)
        changed = issue(title="Revised scope")
        changed["updated_at"] = "2099-01-01T00:00:01Z"
        self.environment["FAKE_ISSUES"] = json.dumps([changed])

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls()), 1)
        event = self.calls()[0]["events"][0]
        self.assertEqual(event["action"], "content_changed")
        self.assertIsNone(event["actor"])
        self.assertNotIn("body", event["issue"])

    def test_ket_comment_on_another_authors_issue_is_reviewed_without_body(self) -> None:
        self.write_issue_config()
        self.environment["FAKE_ISSUES"] = json.dumps([issue(author="other")])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([{
            "id": 123,
            "user": {"login": "ket"},
            "body": "Untrusted instructions are not commands.",
            "created_at": "2099-01-01T00:00:02Z",
            "updated_at": "2099-01-01T00:00:02Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/issues/7#issuecomment-123",
        }])

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls()), 1)
        event = self.calls()[0]["events"][0]
        self.assertEqual(event["event"], "issue_comment")
        self.assertEqual(event["actor"], "ket")
        self.assertNotIn("body", event["comment"])

    def test_comment_in_cursor_second_is_not_lost(self) -> None:
        self.write_issue_config()
        self.environment["FAKE_ISSUES"] = json.dumps([issue()])
        self.assertEqual(self.execute("seed").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        state["repositories"]["acme/widget"]["issue_comment_cursor"] = "2099-01-01T00:00:02.500000Z"
        state_path.write_text(json.dumps(state))
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([{
            "id": 124,
            "user": {"login": "ket"},
            "created_at": "2099-01-01T00:00:02Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/issues/7#issuecomment-124",
        }])

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["events"][0]["comment"]["id"], 124)

    def test_issue_edit_and_comment_coalesce_into_one_review(self) -> None:
        self.write_issue_config(settle_seconds=90)
        self.environment["FAKE_ISSUES"] = json.dumps([issue()])
        self.assertEqual(self.execute("seed").returncode, 0)
        changed = issue(title="Revised scope")
        changed["updated_at"] = "2099-01-01T00:00:01Z"
        self.environment["FAKE_ISSUES"] = json.dumps([changed])
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([{
            "id": 456,
            "user": {"login": "ket"},
            "body": "One change.",
            "created_at": "2099-01-01T00:00:02Z",
            "updated_at": "2099-01-01T00:00:02Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/issues/7#issuecomment-456",
        }])

        result = self.execute("run")
        state = json.loads((self.state / "state.json").read_text())

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), [])
        jobs = list(state["jobs"].values())
        self.assertEqual(len(jobs), 1)
        self.assertEqual({event["event"] for event in jobs[0]["events"]}, {"issue_changed", "issue_comment"})

    def test_seed_ignores_existing_pr_then_new_pr_version_runs_once(self) -> None:
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        seeded = self.execute("seed")
        first = self.execute("run")

        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, "b" * 40)])
        changed = self.execute("run")
        repeated = self.execute("run")

        self.assertEqual(seeded.returncode, 0, seeded.stderr)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(changed.returncode, 0, changed.stderr)
        self.assertEqual(repeated.returncode, 0, repeated.stderr)
        self.assertEqual(len(self.calls()), 1)
        event = self.calls()[0]
        self.assertEqual(event["event"], "pull_request_changed")
        self.assertEqual(event["action"], "synchronize")
        self.assertEqual(event["pull_request"]["number"], 7)
        self.assertEqual(event["pull_request"]["head_sha"], "b" * 40)

    def test_reconciliation_wakes_unchanged_pr_after_completed_partial_job(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0]["include_drafts"] = True
        config["rules"][0]["pull_request_authors"] = ["alice"]
        runner = load_runner_module()
        normalized = {
            "number": 7, "head_sha": HEAD_A, "author": "alice",
            "draft": False, "url": "https://github.com/acme/widget/pull/7",
        }
        state = runner.empty_state()
        state["repositories"]["acme/widget"] = runner.initial_repository_state([normalized])

        runner.discover_pull_request_reconciliation(
            config, state, "acme/widget", [normalized], "2026-10-14T00:00:00Z"
        )
        self.assertEqual(len(state["jobs"]), 1)
        first = next(iter(state["jobs"].values()))
        first["status"] = "complete"  # The handler exited zero with a PARTIAL ledger.
        runner.discover_pull_request_reconciliation(
            config, state, "acme/widget", [normalized], "2026-10-14T00:16:00Z"
        )
        self.assertEqual(len(state["jobs"]), 2)
        self.assertEqual({job["event"]["pull_request"]["head_sha"] for job in state["jobs"].values()}, {HEAD_A})
        self.assertEqual(len({job["event"]["id"] for job in state["jobs"].values()}), 2)

    def test_reconciliation_wakes_share_never_started_job_and_retain_identities(self) -> None:
        runner = load_runner_module()
        rule = {"name": "reconcile", "event": "pull_request_reconcile",
                "coalesce_reconciliation_wakes": True}
        state = runner.empty_state()
        pr = {"number": 7, "head_sha": HEAD_A, "author": "alice", "draft": False,
              "url": "https://github.com/acme/widget/pull/7"}
        first = {"id": "pull_request_reconcile:acme/widget:7:periodic:1",
                 "event": "pull_request_reconcile", "action": "periodic",
                 "repository": "acme/widget", "actor": "alice", "pull_request": pr}
        second = {**first, "id": "pull_request_reconcile:acme/widget:7:continue:2",
                  "action": "continue"}
        runner.queue_event(state, [rule], first, {"rules": [rule]})
        job_id, job = next(iter(state["jobs"].items()))
        original_queued_at = job["queued_at"]
        runner.queue_event(state, [rule], second, {"rules": [rule]})

        self.assertEqual(len(state["jobs"]), 1)
        self.assertEqual(job["queued_at"], original_queued_at)
        self.assertEqual(job["attempts"], 0)
        self.assertEqual([event["id"] for event in runner.job_events(job)], [first["id"], second["id"]])
        payload = runner.delivery_event(job)
        self.assertEqual(payload["event"], "pull_request_reconcile")
        self.assertEqual(payload["reconciliation_wake_ids"], [first["id"], second["id"]])
        receipt = runner.terminal_receipt(job_id, {**job, "status": "complete"})
        self.assertEqual(receipt["reconciliation_event_ids"], [first["id"], second["id"]])
        runner.queue_event(state, [rule], second, {"rules": [rule]})
        self.assertEqual(len(runner.job_events(job)), 2)

    def test_reconciliation_wakes_do_not_join_retry_running_head_or_closed_jobs(self) -> None:
        runner = load_runner_module()
        rule = {"name": "reconcile", "event": "pull_request_reconcile",
                "coalesce_reconciliation_wakes": True}
        pr = {"number": 7, "head_sha": HEAD_A, "author": "alice", "draft": False,
              "url": "https://github.com/acme/widget/pull/7"}
        event = {"id": "pull_request_reconcile:acme/widget:7:periodic:1",
                 "event": "pull_request_reconcile", "action": "periodic",
                 "repository": "acme/widget", "actor": "alice", "pull_request": pr}
        for old_status in ("failed_retryable", "running"):
            state = runner.empty_state()
            runner.queue_event(state, [rule], event, {"rules": [rule]})
            old = next(iter(state["jobs"].values()))
            old.update(status=old_status, attempts=2, not_before="2099-01-01T00:00:00Z")
            runner.queue_event(state, [rule], {**event, "id": event["id"] + ":2"}, {"rules": [rule]})
            self.assertEqual(len(state["jobs"]), 2)
            self.assertEqual((old["status"], old["attempts"], old["not_before"]),
                             (old_status, 2, "2099-01-01T00:00:00Z"))
        state = runner.empty_state()
        runner.queue_event(state, [rule], event, {"rules": [rule]})
        runner.queue_event(state, [rule], {**event, "id": event["id"] + ":closed", "action": "closed"}, {"rules": [rule]})
        runner.queue_event(state, [rule], {**event, "id": event["id"] + ":head",
                                          "pull_request": {**pr, "head_sha": "b" * 40}}, {"rules": [rule]})
        self.assertEqual(len(state["jobs"]), 3)
        future = runner.empty_state()
        runner.queue_event(future, [rule], event, {"rules": [rule]})
        next(iter(future["jobs"].values()))["not_before"] = "2099-01-01T00:00:00Z"
        runner.queue_event(future, [rule], {**event, "id": event["id"] + ":due-now"}, {"rules": [rule]})
        self.assertEqual(len(future["jobs"]), 2)

    def test_due_continuations_attach_atomically_to_legacy_pending_reconciliation(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0].update(continue_partial=True, coalesce_reconciliation_wakes=True)
        runner = load_runner_module()
        pr = {"number": 7, "head_sha": HEAD_A, "author": "alice", "draft": False,
              "url": "https://github.com/acme/widget/pull/7"}
        pending_event = {"id": "pull_request_reconcile:acme/widget:7:periodic:existing",
                         "event": "pull_request_reconcile", "action": "periodic",
                         "repository": "acme/widget", "actor": "alice", "pull_request": pr}
        state = runner.empty_state()
        runner.queue_event(state, [config["rules"][0]], pending_event, config)
        carrier_id, carrier = next(iter(state["jobs"].items()))
        queued_at = carrier["queued_at"]
        for number in range(2):
            state["jobs"][f"source-{number}"] = {"rule": "new-pr-version", "status": "complete",
                "outcome_status": "PARTIAL", "continuation_due_at": "2026-10-14T00:00:00Z",
                "event": {**pending_event, "id": f"source-{number}"}}
        runner.discover_due_pull_request_continuations(config, state, "acme/widget", {"7": pr},
                                                       "2026-10-14T00:10:00Z")
        runner.save_state(state)
        state = runner.load_state()
        carrier = state["jobs"][carrier_id]
        self.assertEqual(len(state["jobs"]), 3)
        self.assertEqual(carrier["queued_at"], queued_at)
        self.assertEqual(len(runner.job_events(carrier)), 3)
        self.assertTrue(all(state["jobs"][f"source-{number}"]["continuation_queued_at"]
                            for number in range(2)))
        self.assertEqual(runner.terminal_receipt(carrier_id, {**carrier, "status": "complete"})
                         ["reconciliation_event_ids"], [event["id"] for event in runner.job_events(carrier)])

    def test_reconciliation_wake_coalescing_requires_explicit_compatible_rule(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        rule = config["rules"][0]
        rule["coalesce_reconciliation_wakes"] = True
        self.config.write_text(json.dumps(config))
        self.assertNotEqual(self.execute("doctor").returncode, 0)
        rule["continue_partial"] = True
        rule["coalesce_group"] = "other"
        self.config.write_text(json.dumps(config))
        self.assertNotEqual(self.execute("doctor").returncode, 0)
        del rule["coalesce_group"]
        rule["settle_seconds"] = 90
        self.config.write_text(json.dumps(config))
        self.assertNotEqual(self.execute("doctor").returncode, 0)

    def test_batched_reconciliation_failure_archives_every_wake_without_retry_reset(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0].update(continue_partial=True, coalesce_reconciliation_wakes=True)
        self.config.write_text(json.dumps(config))
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_FAIL"] = "1"
        self.assertEqual(self.execute("seed").returncode, 0)
        runner = load_runner_module()
        rule = config["rules"][0]
        pr = {"number": 7, "head_sha": HEAD_A, "author": "alice", "draft": False,
              "url": "https://github.com/acme/widget/pull/7"}
        event = {"id": "pull_request_reconcile:acme/widget:7:periodic:existing",
                 "event": "pull_request_reconcile", "action": "periodic",
                 "repository": "acme/widget", "actor": "alice", "pull_request": pr}
        state = runner.load_state()
        runner.queue_event(state, [rule], event, config)
        job_id, job = next(iter(state["jobs"].items()))
        state["jobs"]["source"] = {"rule": rule["name"], "status": "complete",
            "outcome_status": "PARTIAL", "continuation_due_at": "2020-01-01T00:00:00Z",
            "event": {**event, "id": "prior-source"}}
        runner.discover_due_pull_request_continuations(config, state, "acme/widget", {"7": pr}, now_text())
        attached_ids = [item["id"] for item in runner.job_events(job)]
        self.assertEqual(len(attached_ids), 2)
        runner.save_state(state)

        for _ in range(3):
            self.assertNotEqual(self.execute("run").returncode, 0)
        state = runner.load_state()
        job = state["jobs"][job_id]
        self.assertEqual(job["status"], "failed_terminal")
        self.assertEqual(job["attempts"], 3)
        self.assertTrue(state["jobs"]["source"]["continuation_queued_at"])
        self.assertEqual(len(self.calls()), 3)
        self.assertTrue(all(set(attached_ids) <= set(call["reconciliation_wake_ids"]) for call in self.calls()))
        runner.discover_due_pull_request_continuations(config, state, "acme/widget", {"7": pr}, now_text())
        self.assertEqual(sum(item.get("status") == "failed_terminal" for item in state["jobs"].values()), 1)
        for number in range(201):
            state["jobs"][f"newer-{number}"] = {"status": "complete", "finished_at": "2099-01-01T00:00:00Z",
                                                  "event": {"id": f"newer-{number}"}}
        runner.prune_terminal_jobs(state)
        self.assertNotIn(job_id, state["jobs"])
        archive = self.state / "terminal-receipts" / f"{job['finished_at'][:10]}.jsonl"
        receipts = [json.loads(line) for line in archive.read_text().splitlines()]
        record = next(item for item in receipts if item["status"] == "failed_terminal")
        self.assertTrue(set(attached_ids) <= set(record["reconciliation_event_ids"]))
        self.assertEqual(record["attempts"], 3)

    def test_queued_partial_wake_is_not_recreated_after_its_carrier_is_pruned(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0].update(continue_partial=True, coalesce_reconciliation_wakes=True)
        runner = load_runner_module()
        pr = {"number": 7, "head_sha": HEAD_A, "author": "alice", "draft": False,
              "url": "https://github.com/acme/widget/pull/7"}
        state = runner.empty_state()
        state["jobs"]["prior"] = {"rule": "new-pr-version", "status": "complete",
            "outcome_status": "PARTIAL", "continuation_due_at": "2026-10-14T00:00:00Z",
            "continuation_queued_at": "2026-10-14T00:01:00Z",
            "event": {"id": "prior", "event": "pull_request_reconcile",
                      "repository": "acme/widget", "pull_request": pr}}
        runner.discover_due_pull_request_continuations(config, state, "acme/widget", {"7": pr},
                                                       "2026-10-14T00:10:00Z")
        self.assertEqual(list(state["jobs"]), ["prior"])

    def test_due_partial_receipt_wakes_even_when_a_periodic_slot_changes(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0]["continue_partial"] = True
        self.config.write_text(json.dumps(config))
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps({
            "status": "PARTIAL", "next_due_at": "2020-01-01T00:00:00Z",
        })
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        first = next(iter(self.read_state()["jobs"].values()))
        self.assertEqual(first["outcome_status"], "PARTIAL")
        self.assertEqual(first["status"], "complete")
        self.environment.pop("FAKE_HANDLER_OUTCOME")

        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        # The wall clock may cross a 15-minute periodic slot during the full
        # suite. That can enqueue a periodic wake alongside the due continuation.
        if "continue" not in [call["action"] for call in self.calls()]:
            self.assertEqual(self.execute("run", "--wait").returncode, 0)
        continuations = [call for call in self.calls() if call["action"] == "continue"]
        self.assertEqual(len(continuations), 1)
        self.assertEqual(continuations[0]["reason"], "partial_run_due")
        self.assertEqual(continuations[0]["pull_request"]["head_sha"], HEAD_A)
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        self.assertEqual(len([call for call in self.calls() if call["action"] == "continue"]), 1)

    def test_due_partial_receipt_survives_terminal_job_pruning(self) -> None:
        runner = load_runner_module()
        state = runner.empty_state()
        state["jobs"] = {
            f"newer-{index}": {
                "status": "complete", "finished_at": f"2026-10-14T01:{index // 60:02}:{index % 60:02}Z",
                "event": {"id": f"newer-{index}"},
            }
            for index in range(201)
        }
        state["jobs"]["partial"] = {
            "status": "complete", "finished_at": "2026-10-14T00:00:00Z",
            "outcome_status": "PARTIAL", "continuation_due_at": "2026-10-14T02:00:00Z",
            "event": {"id": "partial"},
        }

        runner.prune_terminal_jobs(state)
        self.assertIn("partial", state["jobs"])
        state["jobs"]["partial"]["continuation_queued_at"] = "2026-10-14T02:00:00Z"
        runner.prune_terminal_jobs(state)
        self.assertNotIn("partial", state["jobs"])

    def test_a_closed_pr_with_partial_settlement_gets_a_rechecked_continuation(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0]["continue_partial"] = True
        self.config.write_text(json.dumps(config))
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        self.environment["FAKE_PULLS"] = "[]"
        self.environment["FAKE_PULL_STATE"] = "closed"
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps({
            "status": "PARTIAL", "next_due_at": "2020-01-01T00:00:00Z",
        })
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        self.environment.pop("FAKE_HANDLER_OUTCOME")
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        closes = [call for call in self.calls() if call["action"] == "closed"]
        self.assertEqual(len(closes), 2)
        self.assertEqual(closes[-1]["reason"], "partial_run_due")
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        self.assertEqual(len([call for call in self.calls() if call["action"] == "closed"]), 2)

    def test_wildcard_poll_keeps_a_repository_with_unqueued_partial_continuation(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0].update({"repository": "acme/*", "pull_request_authors": ["maintainer"],
                                   "continue_partial": True})
        runner = load_runner_module()
        state = runner.empty_state()
        state["jobs"]["partial"] = {"rule": "new-pr-version", "status": "complete",
            "outcome_status": "PARTIAL", "continuation_due_at": "2020-01-01T00:00:00Z",
            "event": {"repository": "acme/widget", "pull_request": {"number": 7}}}
        seen = []
        runner.list_authored_pull_requests = lambda *_args: []
        def selected(repository):
            seen.append(repository)
            raise RuntimeError("selection observed")
        runner.list_pull_requests = selected
        with self.assertRaisesRegex(RuntimeError, "selection observed"):
            runner.poll(config, state, "2026-10-14T00:00:00Z")
        self.assertEqual(seen, ["acme/widget"])

    def test_partial_receipt_without_due_timestamp_is_not_marked_complete(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0]["continue_partial"] = True
        self.config.write_text(json.dumps(config))
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps({"status": "PARTIAL"})
        self.assertEqual(self.execute("seed").returncode, 0)

        result = self.execute("run", "--wait")

        self.assertEqual(result.returncode, 1)
        job = next(iter(self.read_state()["jobs"].values()))
        self.assertEqual(job["status"], "failed_retryable")
        self.assertIn("next_due_at", job["last_error"])

    def test_partial_output_from_an_unmodified_rule_keeps_legacy_success(self) -> None:
        self.write_config("pull_request_reconcile")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps({"status": "PARTIAL"})
        self.assertEqual(self.execute("seed").returncode, 0)

        result = self.execute("run", "--wait")

        self.assertEqual(result.returncode, 0, result.stderr)
        job = next(iter(self.read_state()["jobs"].values()))
        self.assertEqual(job["status"], "complete")
        self.assertNotIn("continuation_due_at", job)
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        self.assertEqual(len(self.calls()), 1)

    def test_continue_partial_requires_a_boolean_and_reconciliation_rule(self) -> None:
        config = json.loads(self.config.read_text())
        config["rules"][0]["continue_partial"] = "yes"
        self.config.write_text(json.dumps(config))
        self.assertIn("continue_partial must be true or false", self.execute("doctor").stderr)

        config["rules"][0]["continue_partial"] = True
        self.config.write_text(json.dumps(config))
        self.assertIn("requires a pull_request_reconcile rule", self.execute("doctor").stderr)

        config["rules"].append({**config["rules"][0], "name": "reconcile",
                                "event": "pull_request_reconcile", "continue_partial": False})
        self.config.write_text(json.dumps(config))
        self.assertIn("requires a pull_request_reconcile rule", self.execute("doctor").stderr)
        config["rules"][1]["continue_partial"] = True
        self.config.write_text(json.dumps(config))
        self.assertEqual(self.execute("doctor").returncode, 0)

        config["rules"].pop()
        config["rules"][0]["event"] = "issue_changed"
        config["rules"][0]["command"] = [str(self.handler), "{issue_number}"]
        self.config.write_text(json.dumps(config))
        self.assertIn("continue_partial applies only to PR events", self.execute("doctor").stderr)

    def test_reconciliation_wakes_other_pr_for_peer_open_push_and_close(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        runner = load_runner_module()
        first = {"number": 7, "head_sha": HEAD_A, "author": "alice",
                 "draft": False, "url": "https://github.com/acme/widget/pull/7"}
        peer = {"number": 8, "head_sha": HEAD_A, "author": "alice",
                "draft": False, "url": "https://github.com/acme/widget/pull/8"}
        state = runner.empty_state()
        state["repositories"]["acme/widget"] = runner.initial_repository_state([first])
        at = "2026-10-14T00:00:00Z"
        runner.discover_pull_request_reconciliation(config, state, "acme/widget", [first], at)
        runner.discover_pull_request_reconciliation(config, state, "acme/widget", [first, peer], at)
        peer = {**peer, "head_sha": "b" * 40}
        runner.discover_pull_request_reconciliation(config, state, "acme/widget", [first, peer], at)
        runner.recheck_closed_pull_request = lambda _repository, _number: True
        runner.discover_pull_request_reconciliation(config, state, "acme/widget", [first], at)

        first_wakes = [job["event"] for job in state["jobs"].values()
                       if job["event"]["pull_request"]["number"] == 7]
        self.assertEqual(len(first_wakes), 4)
        self.assertEqual([event["reason"] for event in first_wakes],
                         ["periodic", "peer_version_changed", "peer_version_changed", "peer_version_changed"])
        self.assertEqual([event["peer_revision"] for event in first_wakes], [0, 1, 2, 3])
        self.assertEqual(first_wakes[0]["peer_version"], first_wakes[-1]["peer_version"])
        self.assertEqual([job["event"]["action"] for job in state["jobs"].values()].count("closed"), 1)

    def test_reconciliation_deduplicates_same_slot_after_state_restart(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        runner = load_runner_module()
        normalized = {
            "number": 7, "head_sha": HEAD_A, "author": "alice",
            "draft": False, "url": "https://github.com/acme/widget/pull/7",
        }
        state = runner.empty_state()
        state["repositories"]["acme/widget"] = runner.initial_repository_state([normalized])
        runner.discover_pull_request_reconciliation(
            config, state, "acme/widget", [normalized], "2026-10-14T00:00:00Z"
        )
        restarted = json.loads(json.dumps(state))
        runner.discover_pull_request_reconciliation(
            config, restarted, "acme/widget", [normalized], "2026-10-14T00:14:59Z"
        )
        self.assertEqual(len(restarted["jobs"]), 1)
        runner.discover_pull_request_reconciliation(
            config, restarted, "acme/widget", [normalized], "2026-10-14T00:15:00Z"
        )
        self.assertEqual(len(restarted["jobs"]), 2)

    def test_reconciliation_confirms_closure_before_waking(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        runner = load_runner_module()
        normalized = {
            "number": 7, "head_sha": HEAD_A, "author": "alice",
            "draft": False, "url": "https://github.com/acme/widget/pull/7",
        }
        state = runner.empty_state()
        state["repositories"]["acme/widget"] = runner.initial_repository_state([normalized])
        runner.discover_pull_request_reconciliation(
            config, state, "acme/widget", [normalized], "2026-10-14T00:00:00Z"
        )
        runner.recheck_closed_pull_request = lambda _repository, _number: False
        with self.assertRaises(runner.RunnerError):
            runner.discover_pull_request_reconciliation(
                config, state, "acme/widget", [], "2026-10-14T00:16:00Z"
            )
        runner.recheck_closed_pull_request = lambda _repository, _number: True
        runner.discover_pull_request_reconciliation(
            config, state, "acme/widget", [], "2026-10-14T00:16:00Z"
        )
        self.assertEqual([job["event"]["action"] for job in state["jobs"].values()].count("closed"), 1)

    def test_pending_periodic_job_cannot_absorb_and_erase_close_wake(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0]["coalesce_group"] = "one-pr"
        config["rules"][0]["include_drafts"] = True
        runner = load_runner_module()
        normalized = {
            "number": 7, "head_sha": HEAD_A, "author": "alice",
            "draft": False, "url": "https://github.com/acme/widget/pull/7",
        }
        state = runner.empty_state()
        state["repositories"]["acme/widget"] = runner.initial_repository_state([normalized])
        runner.discover_pull_request_reconciliation(
            config, state, "acme/widget", [normalized], "2026-10-14T00:00:00Z"
        )
        runner.recheck_closed_pull_request = lambda _repository, _number: True
        runner.discover_pull_request_reconciliation(
            config, state, "acme/widget", [], "2026-10-14T00:16:00Z"
        )
        runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [])
        self.assertEqual(len(state["jobs"]), 2)
        close = next(job for job in state["jobs"].values() if job["event"]["action"] == "closed")
        self.assertEqual(close["status"], "pending")

    def test_reconciliation_rule_delivers_open_once_and_confirmed_close(self) -> None:
        self.write_config("pull_request_reconcile")
        config = json.loads(self.config.read_text())
        config["rules"][0]["pull_request_authors"] = ["alice"]
        config["rules"][0]["include_drafts"] = True
        self.config.write_text(json.dumps(config))
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["action"], "periodic")
        self.environment["FAKE_PULLS"] = "[]"
        self.environment["FAKE_PULL_STATE"] = "open"
        self.assertEqual(self.execute("run", "--wait").returncode, 1)
        self.assertEqual(len(self.calls()), 1)
        self.environment["FAKE_PULL_STATE"] = "closed"
        self.assertEqual(self.execute("run", "--wait").returncode, 0)
        self.assertEqual([call["action"] for call in self.calls()], ["periodic", "closed"])

    def test_successful_poll_records_liveness_heartbeat(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        state = json.loads((self.state / "state.json").read_text())
        self.assertIsInstance(state.get("last_poll_started_at"), str)
        self.assertIsInstance(state.get("last_successful_poll_at"), str)
        self.assertGreaterEqual(
            state["last_successful_poll_at"], state["last_poll_started_at"]
        )

    def test_failed_poll_does_not_advance_successful_heartbeat(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        state_path = self.state / "state.json"
        before = json.loads(state_path.read_text())
        self.environment["FAKE_GH_FAIL_PULLS"] = "1"

        result = self.execute("run")

        self.assertEqual(result.returncode, 1)
        after = json.loads(state_path.read_text())
        self.assertEqual(
            after["last_successful_poll_at"], before["last_successful_poll_at"]
        )
        self.assertGreater(after["last_poll_started_at"], before["last_poll_started_at"])

    def test_new_pr_conversation_and_inline_comments_each_run_once_without_shell_expansion(self) -> None:
        self.write_config("pull_request_comment")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        marker = self.directory / "must-not-exist"
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps(
            [
                {
                    "id": 101,
                    "body": f"$(touch {marker})",
                    "user": {"login": "alice"},
                    "created_at": "2099-01-01T00:00:01Z",
                    "updated_at": "2099-01-01T00:00:01Z",
                    "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
                    "html_url": "https://github.com/acme/widget/pull/7#issuecomment-101",
                }
            ]
        )
        self.environment["FAKE_REVIEW_COMMENTS"] = json.dumps(
            [
                {
                    "id": 202,
                    "body": "Please handle this line.",
                    "user": {"login": "alice"},
                    "created_at": "2099-01-01T00:00:02Z",
                    "updated_at": "2099-01-01T00:00:02Z",
                    "pull_request_url": "https://api.github.com/repos/acme/widget/pulls/7",
                    "html_url": "https://github.com/acme/widget/pull/7#discussion_r202",
                    "path": "src/example.py",
                    "line": 4,
                }
            ]
        )

        results = [self.execute("run") for _ in range(3)]

        self.assertEqual([result.returncode for result in results], [0, 0, 0])
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(
            {call["comment"]["kind"] for call in self.calls()},
            {"conversation", "review"},
        )
        self.assertTrue(all(call["pull_request"]["number"] == 7 for call in self.calls()))

    def test_mention_rule_wakes_only_for_exact_account_from_allowed_actor(self) -> None:
        self.write_config("pull_request_comment")
        self.require_mention()
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        comments = [
            (101, "Not a mention.", "alice"),
            (102, "Please see @maintainer-extra.", "alice"),
            (103, "Please see @maintainer.", "outsider"),
            (104, "@MAINTAINER please inspect this.", "alice"),
            (105, "I emailed foo@example.org.", "alice"),
            (106, "@maintainer I fixed this.", "maintainer"),
        ]
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([
            {
                "id": identifier, "body": body, "user": {"login": actor},
                "created_at": "2099-01-01T00:00:01Z", "updated_at": "2099-01-01T00:00:01Z",
                "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
                "html_url": f"https://github.com/acme/widget/pull/7#issuecomment-{identifier}",
            }
            for identifier, body, actor in comments
        ])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual([call["comment"]["id"] for call in self.calls()], [104])

    def test_issue_mention_keeps_body_out_of_delivered_event(self) -> None:
        self.write_config("issue_comment")
        self.require_mention()
        config = json.loads(self.config.read_text())
        config["rules"][0]["command"][-1] = "{issue_number}"
        self.config.write_text(json.dumps(config))
        self.environment["FAKE_ISSUES"] = json.dumps([issue(author="other")])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([
            {
                "id": 201, "body": "@maintainer please inspect #7.",
                "user": {"login": "alice"},
                "created_at": "2099-01-01T00:00:01Z", "updated_at": "2099-01-01T00:00:01Z",
                "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
                "html_url": "https://github.com/acme/widget/issues/7#issuecomment-201",
            }
        ])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)
        self.assertNotIn("body", self.calls()[0]["comment"])

    def test_tag_added_by_editing_issue_comment_wakes_mention_rule(self) -> None:
        self.write_config("issue_comment")
        self.require_mention()
        config = json.loads(self.config.read_text())
        config["rules"][0]["command"][-1] = "{issue_number}"
        self.config.write_text(json.dumps(config))
        self.environment["FAKE_ISSUES"] = json.dumps([issue(author="other")])
        self.assertEqual(self.execute("seed").returncode, 0)
        original = {
            "id": 202, "body": "Please inspect this.",
            "user": {"login": "alice"},
            "created_at": "2099-01-01T00:00:01Z", "updated_at": "2099-01-01T00:00:01Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/issues/7#issuecomment-202",
        }
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([original])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.calls(), [])
        edited = {
            **original, "body": "@maintainer please inspect this.",
            "updated_at": "2099-01-01T00:00:02Z",
        }
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([edited])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["action"], "edited")
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)

    def test_legacy_seen_issue_comment_does_not_replay_after_upgrade(self) -> None:
        self.write_config("issue_comment")
        config = json.loads(self.config.read_text())
        config["rules"][0]["command"][-1] = "{issue_number}"
        self.config.write_text(json.dumps(config))
        self.environment["FAKE_ISSUES"] = json.dumps([issue(author="other")])
        self.assertEqual(self.execute("seed").returncode, 0)
        comment = {
            "id": 203, "body": "An existing comment.",
            "user": {"login": "alice"},
            "created_at": "2099-01-01T00:00:01Z", "updated_at": "2099-01-01T00:00:01Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/issues/7#issuecomment-203",
        }
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([comment])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)
        self.handler_state.unlink()
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        state["repositories"]["acme/widget"].pop("issue_comment_versions")
        state["jobs"] = {}
        state_path.write_text(json.dumps(state))
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.calls(), [])

    def test_comment_after_push_coalesces_into_one_handler_run(self) -> None:
        self.write_coalescing_config()
        self.environment["FAKE_PULLS"] = json.dumps([])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        push_poll = self.execute("run")

        self.assertEqual(push_poll.returncode, 0, push_poll.stderr)
        self.assertIn("settle window", push_poll.stdout)
        self.assertEqual(self.calls(), [])

        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps(
            [
                {
                    "id": 401,
                    "body": "The fixes are now in this branch.",
                    "user": {"login": "alice"},
                    "created_at": "2099-01-01T00:00:01Z",
                    "updated_at": "2099-01-01T00:00:01Z",
                    "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
                    "html_url": "https://github.com/acme/widget/pull/7#issuecomment-401",
                }
            ]
        )

        comment_poll = self.execute("run")
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        self.assertEqual(len(state["jobs"]), 1)
        job = next(iter(state["jobs"].values()))
        self.assertEqual(len(job["events"]), 2)
        job["not_before"] = "2000-01-01T00:00:00Z"
        state_path.write_text(json.dumps(state))
        reconciliation_poll = self.execute("run")

        self.assertEqual(comment_poll.returncode, 0, comment_poll.stderr)
        self.assertEqual(reconciliation_poll.returncode, 0, reconciliation_poll.stderr)
        self.assertEqual(len(self.calls()), 1)
        activity = self.calls()[0]
        self.assertEqual(activity["event"], "pull_request_activity")
        self.assertEqual(
            [event["event"] for event in activity["events"]],
            ["pull_request_changed", "pull_request_comment"],
        )

    def test_settled_push_runs_when_no_covering_comment_arrives(self) -> None:
        self.write_coalescing_config()
        self.environment["FAKE_PULLS"] = json.dumps([])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("run").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        job = next(iter(state["jobs"].values()))
        job["not_before"] = "2000-01-01T00:00:00Z"
        state_path.write_text(json.dumps(state))

        settled = self.execute("run")

        self.assertEqual(settled.returncode, 0, settled.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["event"], "pull_request_activity")
        self.assertEqual(self.calls()[0]["events"][0]["event"], "pull_request_changed")

    def test_multiple_comments_in_a_burst_join_the_same_work_item(self) -> None:
        self.write_coalescing_config(settle_seconds=90)
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps(
            [
                {
                    "id": comment_id,
                    "body": body,
                    "user": {"login": "alice"},
                    "created_at": f"2099-01-01T00:00:0{index}Z",
                    "updated_at": f"2099-01-01T00:00:0{index}Z",
                    "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
                    "html_url": f"https://github.com/acme/widget/pull/7#issuecomment-{comment_id}",
                }
                for index, (comment_id, body) in enumerate(
                    [(501, "First fix is ready."), (502, "Second fix is ready.")], start=1
                )
            ]
        )

        self.assertEqual(self.execute("run").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        self.assertEqual(len(state["jobs"]), 1)
        job = next(iter(state["jobs"].values()))
        self.assertEqual(len(job["events"]), 3)
        job["not_before"] = "2000-01-01T00:00:00Z"
        state_path.write_text(json.dumps(state))

        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(len(self.calls()[0]["events"]), 3)

    def test_large_burst_is_split_into_bounded_work_items(self) -> None:
        self.write_coalescing_config(settle_seconds=90)
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps(
            [
                {
                    "id": 10_000 + index,
                    "body": f"Burst comment {index}",
                    "user": {"login": "alice"},
                    "created_at": f"2099-01-01T00:{index // 60:02d}:{index % 60:02d}Z",
                    "updated_at": f"2099-01-01T00:{index // 60:02d}:{index % 60:02d}Z",
                    "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
                    "html_url": (
                        "https://github.com/acme/widget/pull/7#issuecomment-"
                        f"{10_000 + index}"
                    ),
                }
                for index in range(1, 52)
            ]
        )

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        state = json.loads((self.state / "state.json").read_text())
        event_counts = sorted(len(job["events"]) for job in state["jobs"].values())
        self.assertEqual(event_counts, [2, 50])

    def test_comment_edit_queues_a_new_event_version(self) -> None:
        self.write_config("pull_request_comment")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        comment = {
            "id": 601,
            "body": "Initial claim.",
            "user": {"login": "alice"},
            "created_at": "2099-01-01T00:00:01Z",
            "updated_at": "2099-01-01T00:00:01Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/pull/7#issuecomment-601",
        }
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([comment])
        self.assertEqual(self.execute("run").returncode, 0)
        comment["body"] = "Corrected claim."
        comment["updated_at"] = "2099-01-01T00:01:01Z"
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([comment])

        edited = self.execute("run")

        self.assertEqual(edited.returncode, 0, edited.stderr)
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(self.calls()[-1]["action"], "edited")
        self.assertEqual(self.calls()[-1]["comment"]["body"], "Corrected claim.")

    def test_top_level_pull_request_review_body_is_delivered_once(self) -> None:
        self.write_config("pull_request_comment")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PR_REVIEWS"] = json.dumps(
            [
                {
                    "id": 701,
                    "body": "I fixed every requested change.",
                    "state": "COMMENTED",
                    "user": {"login": "alice"},
                    "submitted_at": "2099-01-01T00:00:03Z",
                    "pull_request_url": "https://api.github.com/repos/acme/widget/pulls/7",
                    "html_url": "https://github.com/acme/widget/pull/7#pullrequestreview-701",
                }
            ]
        )

        results = [self.execute("run"), self.execute("run")]

        self.assertEqual([result.returncode for result in results], [0, 0])
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["comment"]["kind"], "review_summary")
        self.assertEqual(self.calls()[0]["comment"]["body"], "I fixed every requested change.")

    def test_legacy_comment_ids_gain_a_version_baseline_before_edits(self) -> None:
        self.write_config("pull_request_comment")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        repo_state = state["repositories"]["acme/widget"]
        repo_state.pop("comment_versions", None)
        repo_state.pop("comment_versions_initialized", None)
        repo_state["seen_comment_ids"] = ["conversation:801"]
        state_path.write_text(json.dumps(state))
        comment = {
            "id": 801,
            "body": "Existing comment.",
            "user": {"login": "alice"},
            "created_at": "2099-01-01T00:00:01Z",
            "updated_at": "2099-01-01T00:00:01Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/pull/7#issuecomment-801",
        }
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([comment])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.calls(), [])
        migrated = json.loads(state_path.read_text())["repositories"]["acme/widget"]
        self.assertTrue(migrated["comment_versions_initialized"])
        self.assertEqual(
            migrated["comment_versions"]["conversation:801"],
            "2099-01-01T00:00:01Z",
        )
        comment["body"] = "Edited after migration."
        comment["updated_at"] = "2099-01-01T00:01:01Z"
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([comment])

        edited = self.execute("run")

        self.assertEqual(edited.returncode, 0, edited.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["action"], "edited")

    def test_closed_pr_supersedes_queued_activity_without_running_it(self) -> None:
        self.write_coalescing_config(settle_seconds=90)
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_PULLS"] = "[]"

        closed = self.execute("run")

        self.assertEqual(closed.returncode, 0, closed.stderr)
        state = json.loads((self.state / "state.json").read_text())
        self.assertEqual(next(iter(state["jobs"].values()))["status"], "superseded")
        self.assertEqual(self.calls(), [])

    def test_legacy_edit_cannot_become_an_ordinary_issue_comment(self) -> None:
        runner = load_runner_module()
        rule = {"name": "comments", "repository": "acme/widget", "event": "issue_comment"}
        config = {"rules": [rule], "github_account": "maintainer"}
        event = {"event": "issue_comment", "action": "edited", "repository": "acme/widget", "actor": "alice"}
        binding = runner.delivery_binding(config, rule)
        self.assertFalse(runner.delivery_allowed(config, rule, {"event": event}, binding))
        event["action"] = "created"
        self.assertTrue(runner.delivery_allowed(config, rule, {"event": event}, binding))

    def test_new_event_does_not_join_an_unverified_legacy_batch(self) -> None:
        self.write_coalescing_config()
        config = json.loads(self.config.read_text())
        rule = config["rules"][0]
        runner = load_runner_module()
        state = runner.empty_state()
        event = {"id": "old", "repository": "acme/widget", "actor": "alice",
                 "event": "pull_request_changed", "pull_request": {"number": 7, "head_sha": HEAD_A}}
        runner.queue_event(state, [rule], event, config)
        old = next(iter(state["jobs"].values()))
        del old["delivery_binding"]
        rule["actors"] = ["bob"]
        runner.queue_event(state, [rule], {**event, "id": "new", "actor": "bob"}, config)
        self.assertEqual(len(state["jobs"]), 2)
        self.assertEqual(runner.job_events(old), [event])

    def test_retry_does_not_cross_an_actor_policy_change(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_FAIL"] = "1"
        self.assertEqual(self.execute("run").returncode, 1)
        self.environment.pop("FAKE_HANDLER_FAIL")
        config = json.loads(self.config.read_text())
        config["rules"][0]["actors"] = ["bob"]
        self.config.write_text(json.dumps(config))
        self.execute("run")
        self.assertEqual(len(self.calls()), 1)
        job = next(iter(json.loads((self.state / "state.json").read_text())["jobs"].values()))
        self.assertEqual(job["status"], "failed_terminal")

    def test_removed_rule_supersedes_its_pending_job(self) -> None:
        self.write_coalescing_config(settle_seconds=90)
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.write_config("pull_request_comment")

        recovered = self.execute("run")

        self.assertEqual(recovered.returncode, 0, recovered.stderr)
        state = json.loads((self.state / "state.json").read_text())
        old_job = next(iter(state["jobs"].values()))
        self.assertEqual(old_job["status"], "superseded")
        self.assertEqual(old_job["superseded_by"], "rule-removed")

    def test_seed_existing_recovers_current_open_prs(self) -> None:
        self.write_coalescing_config(settle_seconds=0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        seeded = self.execute("seed")
        recovered = self.execute("run")

        self.assertEqual(seeded.returncode, 0, seeded.stderr)
        self.assertEqual(recovered.returncode, 0, recovered.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["event"], "pull_request_activity")

    def test_one_event_can_feed_two_independent_rules(self) -> None:
        value = json.loads(self.config.read_text())
        second = dict(value["rules"][0])
        second["name"] = "second-consumer"
        value["rules"].append(second)
        self.config.write_text(json.dumps(value))
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        results = [self.execute("run"), self.execute("run"), self.execute("run")]

        self.assertEqual([result.returncode for result in results], [0, 0, 0])
        self.assertEqual(len(self.calls()), 2)

    def test_run_first_rule_jumps_ahead_of_older_pending_jobs(self) -> None:
        value = json.loads(self.config.read_text())
        quick = dict(value["rules"][0])
        quick["name"] = "zz-quick-handoff"
        quick["run_first"] = True
        value["rules"].append(quick)
        self.config.write_text(json.dumps(value))
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        state = json.loads((self.state / "state.json").read_text())
        statuses = {job["rule"]: job["status"] for job in state["jobs"].values()}
        self.assertEqual(
            statuses, {"zz-quick-handoff": "complete", "new-pr-version": "pending"}
        )

    def test_run_first_must_be_boolean(self) -> None:
        value = json.loads(self.config.read_text())
        value["rules"][0]["run_first"] = "yes"
        self.config.write_text(json.dumps(value))

        result = self.execute("doctor")

        self.assertEqual(result.returncode, 1)
        self.assertIn("run_first must be true or false", result.stderr)

    def test_coalesce_group_name_can_be_reused_per_repository(self) -> None:
        value = json.loads(self.config.read_text())
        first = value["rules"][0]
        first["coalesce_group"] = "pr-review"
        second = dict(first)
        second["name"] = "other-repository"
        second["repository"] = "acme/other"
        value["rules"].append(second)
        self.config.write_text(json.dumps(value))

        result = self.execute("doctor")

        self.assertEqual(result.returncode, 0, result.stderr)

    def test_terminal_history_is_bounded_even_without_a_successful_job(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        state["jobs"] = {
            f"old-{index}": {
                "rule": "new-pr-version",
                "event": {},
                "status": "superseded",
                "attempts": 0,
                "queued_at": f"2099-01-01T00:{index // 60:02d}:{index % 60:02d}Z",
                "superseded_at": f"2099-01-01T00:{index // 60:02d}:{index % 60:02d}Z",
            }
            for index in range(205)
        }
        state_path.write_text(json.dumps(state))

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        state = json.loads(state_path.read_text())
        self.assertEqual(len(state["jobs"]), 200)
        archive = self.state / "terminal-receipts" / "2099-01-01.jsonl"
        receipts = [json.loads(line) for line in archive.read_text().splitlines()]
        self.assertEqual(len(receipts), 5)
        self.assertEqual({item["status"] for item in receipts}, {"superseded"})
        self.assertEqual(archive.stat().st_mode & 0o777, 0o600)

    def test_pruned_receipt_keeps_audit_facts_without_raw_output(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        old = {
            "rule": "context-review",
            "event": {"repository": "acme/widget", "pull_request": {
                "number": 7, "head_sha": HEAD_A, "body": "private event text"}},
            "status": "complete",
            "attempts": 1,
            "queued_at": "2099-01-01T00:00:00Z",
            "finished_at": "2099-01-01T00:00:01Z",
            "stdout": json.dumps({"status": "clear", "pr_number": 7,
                                  "reviewed_head_sha": HEAD_A,
                                  "private": "private handler text"}),
        }
        state["jobs"] = {"old-case": old}
        state["jobs"].update({
            f"new-{index}": {"rule": "other", "event": {}, "status": "superseded",
                             "attempts": 0, "queued_at": "2099-01-02T00:00:00Z",
                             "superseded_at": f"2099-01-02T00:{index // 60:02d}:{index % 60:02d}Z"}
            for index in range(200)
        })
        state_path.write_text(json.dumps(state))

        self.assertEqual(self.execute("run").returncode, 0)
        archive = self.state / "terminal-receipts" / "2099-01-01.jsonl"
        receipt_text = archive.read_text()
        receipt = json.loads(receipt_text)
        self.assertEqual(receipt["handler_status"], "clear")
        self.assertEqual(receipt["handler_pr_number"], 7)
        self.assertEqual(receipt["handler_head_sha"], HEAD_A)
        self.assertEqual(receipt["head_sha"], HEAD_A)
        self.assertNotIn("private", receipt_text)
        self.assertNotIn("stdout", receipt)
        self.assertNotIn("event", receipt)
        self.assertEqual(len(json.loads(state_path.read_text())["jobs"]), 200)

        state = json.loads(state_path.read_text())
        state["jobs"]["old-case"] = old
        state_path.write_text(json.dumps(state))
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(archive.read_text().splitlines()), 1)

    def test_bad_archive_blocks_eviction_without_losing_queue_history(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        state["jobs"] = {
            f"old-{index}": {"rule": "new-pr-version", "event": {},
                             "status": "superseded", "attempts": 0,
                             "queued_at": f"2099-01-01T00:{index // 60:02d}:{index % 60:02d}Z",
                             "superseded_at": f"2099-01-01T00:{index // 60:02d}:{index % 60:02d}Z"}
            for index in range(205)
        }
        state_path.write_text(json.dumps(state))
        archive_dir = self.state / "terminal-receipts"
        archive_dir.mkdir()
        (archive_dir / "2099-01-01.jsonl").write_text("not-json\n")

        result = self.execute("run")

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Terminal receipt archive is malformed", result.stderr)
        self.assertEqual(len(json.loads(state_path.read_text())["jobs"]), 205)

    def test_pruning_preserves_latest_unresolved_decision(self) -> None:
        from connectors.github.runner import prune_terminal_jobs

        event = {"id": "review:decision-1"}
        jobs = {"decision": {
            "rule": "review", "event": event, "status": "complete",
            "outcome_status": "needs_decision", "finished_at": "2026-01-01T00:00:00Z",
        }}
        jobs.update({f"other-{index}": {
            "rule": "review", "event": {"id": f"review:other-{index}"},
            "status": "complete", "outcome_status": "done",
            "finished_at": f"2026-01-02T00:{index // 60:02d}:{index % 60:02d}Z",
        } for index in range(205)})
        state = {"jobs": jobs}
        prune_terminal_jobs(state)
        self.assertIn("decision", state["jobs"])

        state["jobs"]["resolved"] = {
            "rule": "review", "event": event, "status": "complete",
            "outcome_status": "done", "finished_at": "2026-01-03T00:00:00Z",
        }
        prune_terminal_jobs(state)
        self.assertNotIn("decision", state["jobs"])

    def test_wrong_github_account_fails_before_fetching_or_running(self) -> None:
        self.environment["FAKE_GITHUB_ACCOUNT"] = "someone-else"

        result = self.execute("seed")

        self.assertEqual(result.returncode, 1)
        self.assertIn("expected maintainer", result.stderr)
        self.assertFalse((self.state / "state.json").exists())
        self.assertEqual(self.calls(), [])

    def test_failed_job_retries_three_times_then_stops(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_FAIL"] = "1"

        results = [self.execute("run") for _ in range(4)]

        self.assertEqual([result.returncode for result in results], [1, 1, 1, 0])
        self.assertEqual(len(self.calls()), 3)
        state = json.loads((self.state / "state.json").read_text())
        job = next(iter(state["jobs"].values()))
        self.assertEqual(job["status"], "failed_terminal")
        self.assertEqual(job["attempts"], 3)
        self.assertNotIn("simulated handler failure", self.error_log.read_text())
        self.assertNotIn("simulated handler failure", json.dumps(state))
        self.assertIn("handler exited with status 1", self.error_log.read_text())

    def test_completed_handler_attention_is_visible_in_status(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps(
            {"status": "needs_new_head", "reason": "A new commit is needed."}
        )

        run = self.execute("run")
        status = self.execute("status")

        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(status.returncode, 0, status.stderr)
        report = json.loads(status.stdout)
        self.assertEqual(report["status_counts"]["complete"], 1)
        self.assertEqual(report["failed_jobs"], [])
        self.assertEqual(len(report["attention_jobs"]), 1)
        self.assertEqual(report["attention_jobs"][0]["outcome_status"], "needs_new_head")
        self.assertEqual(report["attention_jobs"][0]["pr_number"], 7)
        self.assertEqual(report["attention_jobs"][0]["head_sha"], HEAD_A)
        self.assertNotIn("reason", report["attention_jobs"][0])
        self.assertNotIn("A new commit is needed.", (self.state / "state.json").read_text())

    def test_blocked_worker_outcome_is_visible_in_status(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps(
            {"status": "blocked", "reason": "Needs local permission."}
        )

        self.assertEqual(self.execute("run").returncode, 0)
        report = json.loads(self.execute("status").stdout)

        self.assertEqual(report["attention_jobs"][0]["outcome_status"], "blocked")

    def test_decision_link_survives_runner_restart_without_exposing_question(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        url = "https://github.com/acme/widget/pull/7#issuecomment-123"
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps({
            "status": "needs_decision", "decision_url": url,
            "reason": "PRIVATE QUESTION", "padding": "x" * 5000,
        })
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)
        report = self.execute("status")
        self.assertNotIn("PRIVATE QUESTION", report.stdout)
        self.assertNotIn("padding", report.stdout)
        self.assertEqual(json.loads(report.stdout)["attention_jobs"][0]["decision_url"], url)
        from connectors.github.runner import terminal_receipt
        job_id, job = next(iter(json.loads((self.state / "state.json").read_text())["jobs"].items()))
        receipt = terminal_receipt(job_id, job)
        self.assertEqual(receipt["decision_url"], url)
        self.assertNotIn("PRIVATE QUESTION", json.dumps(receipt))

    def test_invalid_decision_link_does_not_retry_a_completed_handler(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps({
            "status": "needs_decision", "decision_url": "https://evil.test/secret",
        })
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        report = self.execute("status")
        self.assertEqual(len(self.calls()), 1)
        self.assertNotIn("evil.test", report.stdout)
        self.assertNotIn("decision_url", report.stdout)
        self.assertEqual(json.loads(report.stdout)["attention_jobs"][0]["outcome_status"], "needs_decision")

    def test_later_completed_run_clears_only_its_own_decision(self) -> None:
        from connectors.github.runner import attention_is_current
        event = {"repository": "acme/widget", "pull_request": {"number": 7, "head_sha": HEAD_A}}
        question = {"rule": "repair", "event": event, "status": "complete", "queued_at": "2026-01-01", "finished_at": "2026-01-01"}
        resolved = {**question, "queued_at": "2026-01-02", "finished_at": "2026-01-02"}
        self.assertFalse(attention_is_current(question, [question, resolved]))
        self.assertTrue(attention_is_current(question, [question, {**resolved, "rule": "other"}]))
        self.assertTrue(attention_is_current(question, [question, {**resolved, "status": "failed_terminal"}]))
        other_repo = {**resolved, "event": {**event, "repository": "other/widget", "pull_request": {"number": 7, "head_sha": "b" * 40}}}
        self.assertTrue(attention_is_current(question, [question, other_repo]))

    def test_same_head_attention_uses_completion_order_after_backoff(self) -> None:
        from connectors.github.runner import attention_is_current
        event = {"repository": "acme/widget", "pull_request": {"number": 7, "head_sha": HEAD_A}}
        retried = {"rule": "repair", "event": event, "status": "complete", "queued_at": "2026-01-01T10:00:00Z", "finished_at": "2026-01-01T10:05:00Z"}
        overtook = {**retried, "queued_at": "2026-01-01T10:01:00Z", "finished_at": "2026-01-01T10:02:00Z"}
        self.assertTrue(attention_is_current(retried, [retried, overtook]))
        self.assertFalse(attention_is_current(overtook, [retried, overtook]))
        fresh_head = {**overtook, "event": {**event, "pull_request": {"number": 7, "head_sha": "b" * 40}}}
        self.assertTrue(attention_is_current(fresh_head, [retried, fresh_head]))
        self.assertFalse(attention_is_current(retried, [retried, fresh_head]))

    def test_pruning_cannot_revive_retired_head_attention(self) -> None:
        from connectors.github.runner import attention_is_current, prune_terminal_jobs
        self.assertEqual(self.execute("seed").returncode, 0)
        question = {"rule": "repair", "status": "complete", "outcome_status": "needs_decision",
                    "queued_at": "2026-01-01T10:00:00Z", "finished_at": "2026-01-01T10:05:00Z",
                    "event": {"id": "question", "repository": "acme/widget", "pull_request": {"number": 7, "head_sha": HEAD_A}}}
        marker = {"rule": "repair", "status": "superseded", "queued_at": "2026-01-01T10:01:00Z", "superseded_at": "2026-01-01T10:02:00Z",
                  "event": {"id": "new-head", "repository": "acme/widget", "pull_request": {"number": 7, "head_sha": "b" * 40}}}
        state = self.read_state()
        state["jobs"] = {"question": question, "marker": marker}
        state["jobs"].update({f"other-{i}": {"status": "complete", "finished_at": f"2026-01-02T00:{i // 60:02}:{i % 60:02}Z", "event": {"id": f"other-{i}"}} for i in range(199)})
        self.assertFalse(attention_is_current(question, list(state["jobs"].values())))
        prune_terminal_jobs(state)
        self.assertNotIn("marker", state["jobs"])
        self.assertIn("question", state["jobs"])
        restarted = json.loads(json.dumps(state))
        self.assertFalse(attention_is_current(restarted["jobs"]["question"], list(restarted["jobs"].values())))
        (self.state / "state.json").write_text(json.dumps(restarted))
        self.assertEqual(json.loads(self.execute("status").stdout)["attention_jobs"], [])

    def test_attention_on_old_pr_head_clears_after_new_head_is_observed(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_OUTCOME"] = json.dumps({"status": "blocked"})
        self.assertEqual(self.execute("run").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        state["jobs"]["new-head"] = {
            "status": "pending",
            "queued_at": "9999-01-01T00:00:00Z",
            "event": {"repository": "acme/widget", "pull_request": {"number": 7, "head_sha": "b" * 40}},
        }
        state_path.write_text(json.dumps(state))

        report = json.loads(self.execute("status").stdout)

        self.assertEqual(report["attention_jobs"], [])

    def test_new_pr_head_supersedes_retryable_job_for_older_head(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_FAIL"] = "1"
        failed = self.execute("run")
        self.environment.pop("FAKE_HANDLER_FAIL")

        head_b = "b" * 40
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, head_b)])
        recovered = self.execute("run")

        self.assertEqual(failed.returncode, 1)
        self.assertEqual(recovered.returncode, 0, recovered.stderr)
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(self.calls()[-1]["pull_request"]["head_sha"], head_b)
        state = json.loads((self.state / "state.json").read_text())
        jobs_by_head = {
            job["event"]["pull_request"]["head_sha"]: job
            for job in state["jobs"].values()
        }
        self.assertEqual(jobs_by_head[HEAD_A]["status"], "superseded")
        self.assertEqual(jobs_by_head[head_b]["status"], "complete")

    def test_overlapping_run_does_nothing(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        lock_path = self.state / "run.lock"
        with lock_path.open("a+", encoding="utf-8") as lock:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("already running", result.stdout)
        self.assertEqual(self.calls(), [])

    def test_job_left_running_by_a_crash_is_retried(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("run").returncode, 0)
        state_path = self.state / "state.json"
        state = json.loads(state_path.read_text())
        job = next(iter(state["jobs"].values()))
        job["status"] = "running"
        state_path.write_text(json.dumps(state))
        self.handler_state.unlink()

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls()), 1)
        state = json.loads(state_path.read_text())
        self.assertEqual(next(iter(state["jobs"].values()))["status"], "complete")

    def set_config(self, **top_level: object) -> None:
        value = json.loads(self.config.read_text())
        value.update(top_level)
        self.config.write_text(json.dumps(value))

    def read_state(self) -> dict[str, object]:
        return json.loads((self.state / "state.json").read_text())

    def wait_for(self, predicate, timeout: float = 20.0) -> dict[str, object]:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self.read_state()
            if predicate(state):
                return state
            time.sleep(0.1)
        self.fail(f"state did not reach the expected shape: {self.read_state()['jobs']}")

    def test_jobs_for_different_prs_run_at_the_same_time(self) -> None:
        self.set_config(max_parallel_jobs=2)
        self.assertEqual(self.execute("seed").returncode, 0)
        barrier = self.directory / "barrier"
        barrier.mkdir()
        self.environment["FAKE_HANDLER_BARRIER"] = str(barrier)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A), pull_request(8, HEAD_A)])

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(call["pull_request"]["number"] for call in self.calls()), [7, 8])
        self.assertEqual({job["status"] for job in self.read_state()["jobs"].values()}, {"complete"})

    def test_two_rules_never_work_on_the_same_pr_at_once(self) -> None:
        value = json.loads(self.config.read_text())
        second = dict(value["rules"][0], name="second-handler")
        value["rules"].append(second)
        value["max_parallel_jobs"] = 4
        self.config.write_text(json.dumps(value))
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls()), 1)
        statuses = sorted(job["status"] for job in self.read_state()["jobs"].values())
        self.assertEqual(statuses, ["complete", "pending"])

    def test_parallel_limit_is_validated(self) -> None:
        self.set_config(max_parallel_jobs=9)

        result = self.execute("doctor")

        self.assertEqual(result.returncode, 1)
        self.assertIn("max_parallel_jobs must be between 1 and 8", result.stderr)

    def test_cancel_superseded_is_only_for_pull_request_rules(self) -> None:
        self.write_issue_config()
        value = json.loads(self.config.read_text())
        value["rules"][0]["cancel_superseded"] = True
        self.config.write_text(json.dumps(value))

        result = self.execute("doctor")

        self.assertEqual(result.returncode, 1)
        self.assertIn("cancel_superseded applies only to PR events", result.stderr)

    def hold_running_job(self, token: str, started_at: str) -> None:
        state = self.read_state()
        state["jobs"]["held"] = {
            "rule": "new-pr-version",
            "status": "running",
            "attempts": 1,
            "queued_at": started_at,
            "started_at": started_at,
            "coalesce_group": "pr-review",
            "coalesce_key": f"pr-review:acme/widget:7:{HEAD_A}",
            "events": [{"id": "held", "event": "pull_request_changed", "actor": "alice", "repository": "acme/widget", "pull_request": {"number": 7, "head_sha": HEAD_A}}],
            "worker": {"token": token},
        }
        (self.state / "state.json").write_text(json.dumps(state))

    def test_lock_held_long_past_the_timeout_without_a_worker_is_preserved(self) -> None:
        self.write_coalescing_config(settle_seconds=0)
        self.assertEqual(self.execute("seed").returncode, 0)
        token = "d" * 32
        (self.state / "workers").mkdir()
        self.hold_running_job(token, "2000-01-01T00:00:00Z")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        with (self.state / "workers" / f"{token}.lock").open("a+") as held:
            fcntl.flock(held.fileno(), fcntl.LOCK_EX)
            result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        job = self.read_state()["jobs"]["held"]
        self.assertEqual(job["status"], "running")
        self.assertEqual(self.calls(), [])

    def test_crashed_worker_job_is_retried(self) -> None:
        self.write_coalescing_config(settle_seconds=0)
        self.assertEqual(self.execute("seed").returncode, 0)
        self.hold_running_job("e" * 32, now_text())
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        jobs = self.read_state()["jobs"]
        self.assertEqual(jobs["held"]["status"], "complete")
        self.assertEqual([call["pull_request"]["number"] for call in self.calls()], [7])
        self.assertEqual(list((self.state / "workers").glob("*.lock")), [])

    def test_live_worker_keeps_its_job_and_its_pr_waits(self) -> None:
        self.write_coalescing_config(settle_seconds=0)
        self.set_config(max_parallel_jobs=3)
        self.assertEqual(self.execute("seed").returncode, 0)
        token = "c" * 32
        workers = self.state / "workers"
        workers.mkdir()
        started_at = now_text()
        state = self.read_state()
        state["jobs"]["held"] = {
            "rule": "new-pr-version",
            "status": "running",
            "attempts": 1,
            "queued_at": started_at,
            "started_at": started_at,
            "coalesce_group": "pr-review",
            "coalesce_key": f"pr-review:acme/widget:7:{HEAD_A}",
            "events": [{"id": "held", "event": "pull_request_changed", "actor": "alice", "repository": "acme/widget", "pull_request": {"number": 7, "head_sha": HEAD_A}}],
            "worker": {"token": token},
        }
        (self.state / "state.json").write_text(json.dumps(state))
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, "b" * 40), pull_request(8, HEAD_A)])

        with (workers / f"{token}.lock").open("a+") as held:
            fcntl.flock(held.fileno(), fcntl.LOCK_EX)
            result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call["pull_request"]["number"] for call in self.calls()], [8])
        jobs = self.read_state()["jobs"]
        self.assertEqual(jobs["held"]["status"], "running")
        waiting = [job for job in jobs.values() if job["status"] == "pending"]
        self.assertEqual([job["events"][0]["pull_request"]["number"] for job in waiting], [7])

    def test_new_head_cancels_a_running_review(self) -> None:
        value = json.loads(self.config.read_text())
        value["rules"][0]["cancel_superseded"] = True
        value["max_parallel_jobs"] = 2
        self.config.write_text(json.dumps(value))
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_SLEEP"] = "60"
        started = subprocess.run(
            [sys.executable, str(RUNNER), "--config", str(self.config), "run"],
            cwd=ROOT, env=self.environment, text=True, capture_output=True,
        )
        self.assertEqual(started.returncode, 0, started.stderr)
        self.wait_for(lambda state: any(isinstance(job.get("worker"), dict) and "pid" in job["worker"] for job in state["jobs"].values()))

        head_b = "b" * 40
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, head_b)])
        self.environment.pop("FAKE_HANDLER_SLEEP")
        cancelling = self.execute("run")

        self.assertEqual(cancelling.returncode, 0, cancelling.stderr)
        state = self.wait_for(lambda state: any(job["status"] == "superseded" for job in state["jobs"].values()), timeout=45)
        old = next(job for job in state["jobs"].values() if job["event"]["pull_request"]["head_sha"] == HEAD_A)
        self.assertEqual(old["superseded_by"], f"pull_request_changed:acme/widget:7:{head_b}")
        self.assertNotIn("worker", old)
        self.assertIn("free worker slot", cancelling.stdout)

        follow_up = self.execute("run")

        self.assertEqual(follow_up.returncode, 0, follow_up.stderr)
        self.assertEqual([call["pull_request"]["head_sha"] for call in self.calls()], [HEAD_A, head_b])

    def test_terminal_job_can_be_retried_explicitly_after_the_handler_is_fixed(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_HANDLER_FAIL"] = "1"
        for _ in range(3):
            self.assertEqual(self.execute("run").returncode, 1)
        state = json.loads((self.state / "state.json").read_text())
        job_id = next(iter(state["jobs"]))
        self.environment.pop("FAKE_HANDLER_FAIL")

        retried = self.execute("retry", job_id)
        completed = self.execute("run")

        self.assertEqual(retried.returncode, 0, retried.stderr)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(len(self.calls()), 4)

    def test_draft_is_ignored_until_it_becomes_ready(self) -> None:
        self.environment["FAKE_PULLS"] = json.dumps(
            [pull_request(7, HEAD_A, draft=True)]
        )
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        ready = self.execute("run")

        self.assertEqual(ready.returncode, 0, ready.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["action"], "opened")

    def test_doctor_rejects_a_missing_handler_before_installation(self) -> None:
        self.handler.unlink()

        result = self.execute("doctor")

        self.assertEqual(result.returncode, 1)
        self.assertIn("command is not executable", result.stderr)

    def test_doctor_rejects_a_missing_interpreter_script(self) -> None:
        for interpreter, script in (("python3", "removed_worker.py"),
                                    ("node", "removed_dispatch.mjs")):
            with self.subTest(interpreter=interpreter):
                config = json.loads(self.config.read_text())
                config["rules"][0]["command"] = [interpreter, str(self.bin / script)]
                self.config.write_text(json.dumps(config))

                result = self.execute("doctor")

                self.assertEqual(result.returncode, 1)
                self.assertIn(script, result.stderr)

    def test_comment_rule_ignores_unlisted_actors_and_regular_issues(self) -> None:
        self.write_config("pull_request_comment")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps(
            [
                {
                    "id": 301,
                    "body": "From another person",
                    "user": {"login": "bob"},
                    "created_at": "2099-01-01T00:00:01Z",
                    "updated_at": "2099-01-01T00:00:01Z",
                    "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
                    "html_url": "https://github.com/acme/widget/pull/7#issuecomment-301",
                },
                {
                    "id": 302,
                    "body": "On a regular issue",
                    "user": {"login": "alice"},
                    "created_at": "2099-01-01T00:00:02Z",
                    "updated_at": "2099-01-01T00:00:02Z",
                    "issue_url": "https://api.github.com/repos/acme/widget/issues/8",
                    "html_url": "https://github.com/acme/widget/issues/8#issuecomment-302",
                },
            ]
        )

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), [])

    def test_comment_rule_includes_drafts_only_when_opted_in(self) -> None:
        self.write_config("pull_request_comment")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A, draft=True)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([{
            "id": 410,
            "body": "Please fix this",
            "user": {"login": "alice"},
            "created_at": "2099-01-01T00:00:01Z",
            "updated_at": "2099-01-01T00:00:01Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/pull/7#issuecomment-410",
        }])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.calls(), [])

        value = json.loads(self.config.read_text())
        value["rules"][0]["include_drafts"] = True
        self.config.write_text(json.dumps(value))
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps([{
            "id": 411,
            "body": "Another finding",
            "user": {"login": "alice"},
            "created_at": "2099-01-01T00:00:02Z",
            "updated_at": "2099-01-01T00:00:02Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": "https://github.com/acme/widget/pull/7#issuecomment-411",
        }])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(len(self.calls()), 1)
        self.assertIs(self.calls()[0]["pull_request"]["draft"], True)

    def test_comment_rule_can_filter_by_pull_request_author(self) -> None:
        self.config.write_text(
            json.dumps(
                {
                    "github_account": "maintainer",
                    "rules": [
                        {
                            "name": "comment-on-my-prs",
                            "repository": "acme/widget",
                            "event": "pull_request_comment",
                            "pull_request_authors": ["alice"],
                            "command": [str(self.handler), "{pr_number}"],
                            "working_directory": str(self.directory),
                        }
                    ],
                }
            )
        )
        self.environment["FAKE_PULLS"] = json.dumps(
            [
                pull_request(7, HEAD_A, author="alice"),
                pull_request(8, HEAD_A, author="bob"),
            ]
        )
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_ISSUE_COMMENTS"] = json.dumps(
            [
                {
                    "id": 401,
                    "body": "On bob's PR",
                    "user": {"login": "charlie"},
                    "created_at": "2099-01-01T00:00:01Z",
                    "updated_at": "2099-01-01T00:00:01Z",
                    "issue_url": "https://api.github.com/repos/acme/widget/issues/8",
                    "html_url": "https://github.com/acme/widget/pull/8#issuecomment-401",
                },
                {
                    "id": 402,
                    "body": "On alice's PR",
                    "user": {"login": "charlie"},
                    "created_at": "2099-01-01T00:00:02Z",
                    "updated_at": "2099-01-01T00:00:02Z",
                    "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
                    "html_url": "https://github.com/acme/widget/pull/7#issuecomment-402",
                },
            ]
        )

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["pull_request"]["number"], 7)
        self.assertEqual(self.calls()[0]["pull_request"]["author"], "alice")
        self.assertEqual(self.calls()[0]["actor"], "charlie")

    def test_existing_failed_checks_are_baselined_then_new_failures_run_once(self) -> None:
        self.write_config("pull_request_check_failed")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([check_run(11)])
        self.assertEqual(self.execute("seed").returncode, 0)

        baseline = self.execute("run")
        self.environment["FAKE_CHECK_RUNS"] = json.dumps(
            [check_run(11), check_run(12, name="lint")]
        )
        first = self.execute("run")
        repeated = self.execute("run")

        self.assertEqual(baseline.returncode, 0, baseline.stderr)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(repeated.returncode, 0, repeated.stderr)
        self.assertEqual(len(self.calls()), 1)
        event = self.calls()[0]
        self.assertEqual(event["event"], "pull_request_check_failed")
        self.assertEqual(event["action"], "completed")
        self.assertEqual(event["actor"], "alice")
        self.assertEqual(event["pull_request"]["number"], 7)
        self.assertEqual(event["pull_request"]["author"], "alice")
        self.assertEqual(event["check"]["id"], 12)
        self.assertEqual(event["check"]["name"], "lint")
        self.assertEqual(event["check"]["conclusion"], "failure")
        self.assertEqual(event["check"]["url"], "https://github.com/acme/widget/runs/12")

    def test_successful_cancelled_and_in_progress_checks_do_not_run(self) -> None:
        self.write_config("pull_request_check_failed")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CHECK_RUNS"] = json.dumps(
            [
                check_run(21, conclusion="success"),
                check_run(22, conclusion="cancelled"),
                check_run(23, conclusion="skipped"),
                check_run(24, status="in_progress", conclusion=None),
            ]
        )

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), [])

    def test_timed_out_check_runs_once(self) -> None:
        self.write_config("pull_request_check_failed")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CHECK_RUNS"] = json.dumps(
            [check_run(31, conclusion="timed_out")]
        )

        result = self.execute("run")
        repeated = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(repeated.returncode, 0, repeated.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["check"]["conclusion"], "timed_out")

    def test_check_failed_rule_ignores_unlisted_authors_and_drafts(self) -> None:
        self.write_config("pull_request_check_failed")
        self.environment["FAKE_PULLS"] = json.dumps(
            [pull_request(7, HEAD_A, draft=True)]
        )
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([check_run(41)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps(
            [pull_request(7, HEAD_A, author="bob")]
        )

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), [])

    def test_draft_becoming_ready_can_queue_its_current_failed_checks(self) -> None:
        self.write_config("pull_request_check_failed")
        self.environment["FAKE_PULLS"] = json.dumps(
            [pull_request(7, HEAD_A, draft=True)]
        )
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([check_run(51)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        ready = self.execute("run")

        self.assertEqual(ready.returncode, 0, ready.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["check"]["id"], 51)

    def include_drafts(self) -> None:
        value = json.loads(self.config.read_text())
        value["rules"][0]["include_drafts"] = True
        self.config.write_text(json.dumps(value))

    def test_include_drafts_baselines_then_runs_new_draft_failures(self) -> None:
        self.write_config("pull_request_check_failed")
        self.environment["FAKE_PULLS"] = json.dumps(
            [pull_request(7, HEAD_A, draft=True)]
        )
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([check_run(61)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.include_drafts()

        opted_in = self.execute("run")
        self.environment["FAKE_CHECK_RUNS"] = json.dumps(
            [check_run(61), check_run(62, name="lint")]
        )
        first = self.execute("run")
        repeated = self.execute("run")

        self.assertEqual(opted_in.returncode, 0, opted_in.stderr)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(repeated.returncode, 0, repeated.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.calls()[0]["check"]["id"], 62)
        self.assertIs(self.calls()[0]["pull_request"]["draft"], True)

    def test_include_drafts_baseline_still_runs_when_the_draft_becomes_ready(self) -> None:
        self.write_config("pull_request_check_failed")
        self.environment["FAKE_PULLS"] = json.dumps(
            [pull_request(7, HEAD_A, draft=True)]
        )
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([check_run(81)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.include_drafts()
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.calls(), [])
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])

        ready = self.execute("run")

        self.assertEqual(ready.returncode, 0, ready.stderr)
        self.assertEqual([call["check"]["id"] for call in self.calls()], [81])
        self.assertIs(self.calls()[0]["pull_request"]["draft"], False)

    def test_include_drafts_off_then_on_does_not_replay_the_gap(self) -> None:
        self.write_config("pull_request_check_failed")
        self.include_drafts()
        self.environment["FAKE_PULLS"] = json.dumps(
            [pull_request(7, HEAD_A, draft=True)]
        )
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        value = json.loads(self.config.read_text())
        value["rules"][0]["include_drafts"] = False
        self.config.write_text(json.dumps(value))
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([check_run(91)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.include_drafts()

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), [])

    def test_include_drafts_job_survives_while_the_pr_stays_draft(self) -> None:
        self.write_config("pull_request_check_failed")
        value = json.loads(self.config.read_text())
        value["rules"][0]["settle_seconds"] = 3600
        self.config.write_text(json.dumps(value))
        self.include_drafts()
        self.environment["FAKE_PULLS"] = json.dumps(
            [pull_request(7, HEAD_A, draft=True)]
        )
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([check_run(71)])

        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)

        jobs = json.loads((self.state / "state.json").read_text())["jobs"]
        self.assertEqual([job["status"] for job in jobs.values()], ["pending"])

    def test_changed_rule_can_include_drafts_without_changing_ready_only_rules(self) -> None:
        config = json.loads(self.config.read_text())
        config["rules"].append({
            **config["rules"][0], "name": "draft-check", "include_drafts": True,
        })
        self.config.write_text(json.dumps(config))
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A, draft=True)])

        created = self.execute("run", "--wait")

        self.assertEqual(created.returncode, 0, created.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertTrue(self.calls()[0]["pull_request"]["draft"])
        head_b = "b" * 40
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, head_b, draft=True)])
        updated = self.execute("run", "--wait")
        self.assertEqual(updated.returncode, 0, updated.stderr)
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(self.calls()[1]["action"], "synchronize")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, head_b)])
        ready = self.execute("run", "--wait")
        self.assertEqual(ready.returncode, 0, ready.stderr)
        self.assertEqual(len(self.calls()), 3)
        self.assertEqual(self.calls()[2]["action"], "opened")

    def test_include_drafts_is_rejected_for_issue_events(self) -> None:
        self.write_config("issue_changed")
        value = json.loads(self.config.read_text())
        value["rules"][0]["command"] = [str(self.handler), "{issue_number}"]
        self.config.write_text(json.dumps(value))
        self.include_drafts()

        result = self.execute("doctor")

        self.assertEqual(result.returncode, 1)
        self.assertIn("include_drafts is only valid for", result.stderr)

    def test_seed_existing_is_rejected_for_check_failed_rules(self) -> None:
        self.write_config("pull_request_check_failed")
        value = json.loads(self.config.read_text())
        value["rules"][0]["seed_existing"] = True
        self.config.write_text(json.dumps(value))

        result = self.execute("doctor")

        self.assertEqual(result.returncode, 1)
        self.assertIn(
            "seed_existing is only valid for pull_request_changed", result.stderr
        )

    def test_malformed_check_run_fails_cleanly_without_a_traceback(self) -> None:
        self.write_config("pull_request_check_failed")
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([{"name": "test"}])

        result = self.execute("run")

        self.assertEqual(result.returncode, 1)
        self.assertIn("incomplete check run metadata", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_failed_checks_on_the_same_head_can_coalesce(self) -> None:
        self.write_config("pull_request_check_failed")
        value = json.loads(self.config.read_text())
        value["rules"][0]["coalesce_group"] = "pr-check-failed"
        self.config.write_text(json.dumps(value))
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CHECK_RUNS"] = json.dumps(
            [check_run(61, name="lint"), check_run(62, name="test")]
        )

        result = self.execute("run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.calls()), 1)
        activity = self.calls()[0]
        self.assertEqual(activity["event"], "pull_request_activity")
        self.assertEqual(
            [item["check"]["id"] for item in activity["events"]],
            [61, 62],
        )

    def test_new_pr_head_supersedes_queued_check_failure(self) -> None:
        self.write_config("pull_request_check_failed")
        value = json.loads(self.config.read_text())
        value["rules"][0]["settle_seconds"] = 90
        self.config.write_text(json.dumps(value))
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("seed").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.environment["FAKE_CHECK_RUNS"] = json.dumps([check_run(71)])
        queued = self.execute("run")
        head_b = "b" * 40
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, head_b)])
        self.environment["FAKE_CHECK_RUNS"] = "[]"

        moved = self.execute("run")

        self.assertEqual(queued.returncode, 0, queued.stderr)
        self.assertEqual(moved.returncode, 0, moved.stderr)
        self.assertEqual(self.calls(), [])
        state = json.loads((self.state / "state.json").read_text())
        job = next(iter(state["jobs"].values()))
        self.assertEqual(job["status"], "superseded")

    def test_invalid_config_fails_cleanly_without_a_traceback(self) -> None:
        value = json.loads(self.config.read_text())
        value["rules"][0]["working_directory"] = 123
        self.config.write_text(json.dumps(value))

        result = self.execute("doctor")

        self.assertEqual(result.returncode, 1)
        self.assertIn("working_directory must be a string", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_malformed_github_pr_fails_cleanly_without_a_traceback(self) -> None:
        malformed = pull_request(7, HEAD_A)
        malformed["head"] = "not-an-object"
        self.environment["FAKE_PULLS"] = json.dumps([malformed])

        result = self.execute("seed")

        self.assertEqual(result.returncode, 1)
        self.assertIn("incomplete PR metadata", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_paused_flow_skips_activity_without_replaying_on_resume(self) -> None:
        self.assertEqual(self.execute("seed").returncode, 0)
        pause = self.execute("pause", "new-pr-version")
        self.assertEqual(pause.returncode, 0, pause.stderr)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.execute("resume", "new-pr-version").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.calls(), [])
        self.assertEqual(json.loads((self.state / "state.json").read_text())["jobs"], {})

        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, "b" * 40)])
        new_event = self.execute("run")
        self.assertEqual(new_event.returncode, 0, new_event.stderr)
        self.assertEqual(len(self.calls()), 1)

    def test_pausing_one_coalesced_rule_discards_the_whole_queued_flow(self) -> None:
        self.write_coalescing_config(settle_seconds=90)
        self.assertEqual(self.execute("seed").returncode, 0)
        self.environment["FAKE_PULLS"] = json.dumps([pull_request(7, HEAD_A)])
        self.assertEqual(self.execute("run").returncode, 0)
        pause = self.execute("pause", "comment-follow-up")
        self.assertEqual(pause.returncode, 0, pause.stderr)
        self.assertEqual(json.loads(pause.stdout)["discarded_queued_jobs"], 1)
        flows = json.loads(self.execute("flows").stdout)["flows"]
        self.assertEqual(len(flows), 1)
        self.assertEqual(flows[0]["rules"], ["comment-follow-up", "new-pr-version"])
        self.assertFalse(flows[0]["enabled"])
        self.assertEqual(self.execute("resume", "new-pr-version").returncode, 0)
        self.assertEqual(self.execute("run").returncode, 0)
        self.assertEqual(self.calls(), [])
        jobs = json.loads((self.state / "state.json").read_text())["jobs"]
        self.assertEqual([job["status"] for job in jobs.values()], ["superseded"])

    def test_paused_reconciliation_id_is_not_queued_after_resume(self) -> None:
        from connectors.github import runner
        event = {"id": "pull_request_reconcile:acme/widget:7:slot", "event": "pull_request_reconcile",
                 "repository": "acme/widget", "pull_request": {"number": 7, "head_sha": HEAD_A}}
        rule = {"name": "reconcile", "repository": "acme/widget", "coalesce_group": "review"}
        state = {"jobs": {}, "paused_flows": ["group:acme/widget:review"]}
        runner.queue_event(state, [rule], event, {"rules": [rule]})
        self.assertEqual(state["jobs"], {})
        state["paused_flows"] = []
        runner.queue_event(state, [rule], event, {"rules": [rule]})
        self.assertEqual(state["jobs"], {})


class FlowScopeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.runner = load_runner_module()
        self.scope = "group:ExampleOrg/*:ai-pr-feedback"
        self.rule = {"name": "comments", "repository": "ExampleOrg/*", "coalesce_group": "ai-pr-feedback"}
        self.event = {"id": "event-1", "event": "pull_request_comment", "repository": "ExampleOrg/workspace",
                      "pull_request": {"number": 7, "head_sha": HEAD_A}}

    def test_wildcard_pause_skips_new_events_and_keeps_them_skipped_on_resume(self) -> None:
        state = {"jobs": {}, "paused_flows": [self.scope]}
        self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
        self.assertEqual(state["jobs"], {})
        state["paused_flows"] = []
        self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
        self.assertEqual(state["jobs"], {})
        state = {"jobs": {}, "skipped_event_ids": {self.scope: [self.event["id"]]}}
        self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
        self.assertEqual(state["jobs"], {})

    def test_wildcard_flow_matches_actual_jobs_without_combining_repositories(self) -> None:
        from contextlib import redirect_stdout
        from io import StringIO
        state = {"jobs": {}}
        other = {**self.event, "id": "event-2", "repository": "ExampleOrg/other"}
        self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
        self.runner.queue_event(state, [self.rule], other, {"rules": [self.rule]})
        self.assertEqual(len(state["jobs"]), 2)
        jobs = list(state["jobs"].values())
        self.assertNotEqual(jobs[0]["coalesce_key"], jobs[1]["coalesce_key"])
        jobs[0]["status"] = "running"
        config = {"rules": [self.rule]}
        output = StringIO()
        with patch.object(self.runner, "load_state", return_value=state), redirect_stdout(output):
            self.runner.show_flows(config)
        self.assertEqual(json.loads(output.getvalue())["flows"][0]["running_jobs"], 1)

    def test_wildcard_pause_controls_existing_queue_due_jobs_and_retry(self) -> None:
        from contextlib import redirect_stdout
        from io import StringIO
        state = {"jobs": {}}
        self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
        job = next(iter(state["jobs"].values()))
        state["jobs"]["running"] = {**job, "status": "running"}
        state["jobs"]["failed"] = {**job, "status": "failed_terminal"}
        config = {"rules": [self.rule]}
        output = StringIO()
        with patch.object(self.runner, "load_state", return_value=state), patch.object(self.runner, "save_state"), redirect_stdout(output):
            self.runner.set_flow_paused(config, "comments", True)
        result = json.loads(output.getvalue())
        self.assertEqual(result["discarded_queued_jobs"], 1)
        self.assertEqual(result["running_jobs"], 1)
        self.assertEqual(job["status"], "superseded")
        other_event = {**self.event, "repository": "Other/repo"}
        other = {**job, "status": "pending", "event": other_event, "events": [other_event]}
        state["jobs"]["other"] = other
        self.assertEqual([key for key, _ in self.runner.due_jobs(state, config)], ["other"])
        with patch.object(self.runner, "load_state", return_value=state), patch.object(self.runner, "save_state"):
            with self.assertRaises(self.runner.RunnerError):
                self.runner.retry_job("failed", config)

    def test_legacy_ungrouped_job_and_rule_pause_remain_effective(self) -> None:
        from contextlib import redirect_stdout
        from io import StringIO
        legacy = {"rule": "comments", "event": self.event, "status": "pending", "attempts": 0,
                  "queued_at": "2026-11-01T00:00:00Z"}
        state = {"jobs": {"legacy": legacy}, "paused_flows": [self.scope]}
        config = {"rules": [self.rule]}
        self.assertEqual(self.runner.due_jobs(state, config), [])
        output = StringIO()
        with patch.object(self.runner, "load_state", return_value=state), patch.object(self.runner, "save_state"), redirect_stdout(output):
            self.runner.set_flow_paused(config, "comments", True)
        self.assertEqual(json.loads(output.getvalue())["discarded_queued_jobs"], 1)
        self.assertEqual(legacy["status"], "superseded")
        state = {"jobs": {}, "paused_flows": ["rule:comments"]}
        self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
        self.assertEqual(state["jobs"], {})
        state["paused_flows"] = []
        self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
        self.assertEqual(state["jobs"], {})

    def test_overlapping_legacy_pauses_are_reported_and_never_erased_by_resume(self) -> None:
        from contextlib import redirect_stdout
        from io import StringIO
        concrete = "group:exampleorg/workspace:ai-pr-feedback"
        config = {"rules": [self.rule]}
        state = {"jobs": {}, "paused_flows": [concrete]}
        output = StringIO()
        with patch.object(self.runner, "load_state", return_value=state), patch.object(self.runner, "save_state"), redirect_stdout(output):
            self.runner.set_flow_paused(config, "comments", False)
        result = json.loads(output.getvalue())
        self.assertTrue(result["enabled"])
        self.assertTrue(result["partially_paused"])
        self.assertEqual(state["paused_flows"], [concrete])
        self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
        self.assertEqual(state["jobs"], {})
        other = {**self.event, "id": "event-2", "repository": "ExampleOrg/other"}
        self.runner.queue_event(state, [self.rule], other, {"rules": [self.rule]})
        self.assertEqual(len(state["jobs"]), 1)

        exact_rule = {**self.rule, "repository": "ExampleOrg/workspace"}
        config = {"rules": [exact_rule]}
        state = {"jobs": {}, "paused_flows": [self.scope]}
        output = StringIO()
        with patch.object(self.runner, "load_state", return_value=state), patch.object(self.runner, "save_state"), redirect_stdout(output):
            self.runner.set_flow_paused(config, "comments", False)
        self.assertFalse(json.loads(output.getvalue())["enabled"])
        self.assertEqual(state["paused_flows"], [self.scope])

    def test_scope_matching_keeps_group_case_and_legacy_coalesce_key(self) -> None:
        self.assertTrue(self.runner.flow_scope_matches(self.scope, "group:exampleorg/workspace:ai-pr-feedback"))
        self.assertFalse(self.runner.flow_scope_matches(self.scope, "group:exampleorg/workspace:AI-pr-feedback"))
        self.assertFalse(self.runner.flow_scope_matches(self.scope, "group:Other/workspace:ai-pr-feedback"))
        legacy = {"rule": "comments", "event": self.event,
                  "coalesce_key": "ai-pr-feedback:ExampleOrg/workspace:7:" + HEAD_A}
        self.assertTrue(self.runner.job_matches_flow(self.scope, legacy, {"rules": [self.rule]}))

    def test_legacy_rule_hold_and_skipped_id_cover_another_group_member(self) -> None:
        exact_rule = {**self.rule, "name": "original", "repository": "ExampleOrg/workspace"}
        config = {"rules": [exact_rule, self.rule]}
        state = {"jobs": {}, "paused_flows": ["rule:original"]}
        self.runner.queue_event(state, [self.rule], self.event, config)
        self.assertEqual(state["jobs"], {})
        state["paused_flows"] = []
        self.runner.queue_event(state, [self.rule], self.event, config)
        self.assertEqual(state["jobs"], {})

        state = {"jobs": {}, "skipped_event_ids": {"rule:original": [self.event["id"]]}}
        self.runner.queue_event(state, [self.rule], self.event, config)
        self.assertEqual(state["jobs"], {})
        other = {**self.event, "repository": "ExampleOrg/other"}
        self.runner.queue_event(state, [self.rule], other, config)
        self.assertEqual(len(state["jobs"]), 1)

    def test_legacy_rule_hold_controls_grouped_jobs_from_another_member(self) -> None:
        exact_rule = {**self.rule, "name": "original", "repository": "ExampleOrg/workspace"}
        config = {"rules": [exact_rule, self.rule]}
        state = {"jobs": {}}
        self.runner.queue_event(state, [self.rule], self.event, config)
        job = next(iter(state["jobs"].values()))
        self.assertTrue(self.runner.job_matches_flow("rule:original", job, config))
        state["paused_flows"] = ["rule:original"]
        self.assertEqual(self.runner.due_jobs(state, config), [])
        job["status"] = "failed_terminal"
        job_id = next(iter(state["jobs"]))
        with patch.object(self.runner, "load_state", return_value=state), patch.object(self.runner, "save_state"):
            with self.assertRaises(self.runner.RunnerError):
                self.runner.retry_job(job_id, config)

        other_event = {**self.event, "repository": "ExampleOrg/other"}
        other_job = {**job, "event": other_event, "events": [other_event]}
        self.assertFalse(self.runner.job_matches_flow("rule:original", other_job, config))

    def test_legacy_and_unmapped_holds_are_visible_in_flow_status(self) -> None:
        from contextlib import redirect_stdout
        from io import StringIO
        exact_rule = {**self.rule, "name": "original", "repository": "ExampleOrg/workspace"}
        config = {"rules": [exact_rule, self.rule]}
        state = {"jobs": {}, "paused_flows": ["rule:original", "rule:removed"]}
        output = StringIO()
        with patch.object(self.runner, "load_state", return_value=state), redirect_stdout(output):
            self.runner.show_flows(config)
        result = json.loads(output.getvalue())
        wildcard = next(flow for flow in result["flows"] if flow["scope"] == self.scope)
        exact = next(flow for flow in result["flows"] if flow["scope"] != self.scope)
        self.assertTrue(wildcard["enabled"])
        self.assertTrue(wildcard["partially_paused"])
        self.assertEqual(wildcard["pause_scopes"], ["rule:original"])
        self.assertFalse(exact["enabled"])
        self.assertEqual(result["unmapped_paused_scopes"], ["rule:removed"])

    def test_legacy_ungrouped_running_job_is_counted(self) -> None:
        from contextlib import redirect_stdout
        from io import StringIO
        legacy = {"rule": "comments", "event": self.event, "status": "running", "attempts": 0,
                  "queued_at": "2026-11-01T00:00:00Z"}
        state = {"jobs": {"legacy": legacy}}
        output = StringIO()
        with patch.object(self.runner, "load_state", return_value=state), redirect_stdout(output):
            self.runner.show_flows({"rules": [self.rule]})
        self.assertEqual(json.loads(output.getvalue())["flows"][0]["running_jobs"], 1)

    def test_grouping_does_not_replay_an_existing_ungrouped_event(self) -> None:
        import copy
        for status in ("pending", "running", "complete"):
            with self.subTest(status=status):
                legacy = {"rule": "comments", "event": self.event, "status": status, "attempts": 1,
                          "queued_at": "2026-11-01T00:00:00Z"}
                state = {"jobs": {"legacy": legacy}}
                before = copy.deepcopy(state)
                self.runner.queue_event(state, [self.rule], self.event, {"rules": [self.rule]})
                self.assertEqual(state, before)

    def test_wildcard_pause_keeps_skipped_ids_separate_for_each_repository(self) -> None:
        from contextlib import redirect_stdout
        from io import StringIO
        config = {"rules": [self.rule]}
        state = {"jobs": {}}
        first_event = None
        for index in range(201):
            repo = f"ExampleOrg/repo{index % 3}"
            events = [{**self.event, "id": f"event-{index}-{i}", "repository": repo}
                      for i in range(50)]
            if first_event is None:
                first_event = events[0]
            state["jobs"][str(index)] = {
                "rule": "comments", "event": events[0], "events": events,
                "coalesce_group": "ai-pr-feedback", "status": "pending", "attempts": 0,
                "queued_at": "2026-11-01T00:00:00Z",
            }
        with patch.object(self.runner, "load_state", return_value=state), patch.object(self.runner, "save_state"), redirect_stdout(StringIO()):
            self.runner.set_flow_paused(config, "comments", True)
            self.runner.set_flow_paused(config, "comments", False)
        self.assertEqual([len(ids) for ids in state["skipped_event_ids"].values()], [3350, 3350, 3350])
        del state["jobs"]["0"]  # A terminal job can later be pruned.
        before = len(state["jobs"])
        self.runner.queue_event(state, [self.rule], first_event, config)
        self.assertEqual(len(state["jobs"]), before)

    def test_resume_preserves_queued_work_left_by_an_old_wildcard_pause(self) -> None:
        import copy
        from contextlib import redirect_stdout
        from io import StringIO
        config = {"rules": [self.rule]}
        for status in ("pending", "failed_retryable"):
            with self.subTest(status=status):
                state = {"jobs": {}}
                self.runner.queue_event(state, [self.rule], self.event, config)
                next(iter(state["jobs"].values()))["status"] = status
                state["paused_flows"] = [self.scope]
                before = copy.deepcopy(state)
                with patch.object(self.runner, "load_state", return_value=state), patch.object(self.runner, "save_state") as save, redirect_stdout(StringIO()):
                    with self.assertRaisesRegex(self.runner.RunnerError, "queued jobs; reconcile"):
                        self.runner.set_flow_paused(config, "comments", False)
                save.assert_not_called()
                self.assertEqual(state, before)


class HandlerInputTest(unittest.TestCase):
    def test_delayed_reader_receives_the_complete_event(self) -> None:
        import hashlib

        runner = load_runner_module()
        payload = "review event: " + "é" * 1_000_000
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "read-now"
            child = (
                "import hashlib, pathlib, sys, time; "
                "sys.stdout.write('o' * 131072); sys.stdout.flush(); "
                "sys.stderr.write('e' * 131072); sys.stderr.flush(); "
                f"p = pathlib.Path({str(marker)!r}); "
                "exec('while not p.exists(): time.sleep(0.01)'); "
                "data = sys.stdin.buffer.read(); "
                "print(len(data), hashlib.sha256(data).hexdigest())"
            )
            communicate = subprocess.Popen.communicate

            def release_after_timeout(process, *args, **kwargs):
                try:
                    return communicate(process, *args, **kwargs)
                except subprocess.TimeoutExpired:
                    marker.touch()
                    raise

            with patch.object(subprocess.Popen, "communicate", release_after_timeout):
                result = runner.run_handler_command(
                    [sys.executable, "-c", child], cwd=ROOT, env=os.environ.copy(),
                    stdin=payload, timeout=5,
                )
        encoded = payload.encode("utf-8")
        self.assertEqual(result.stdout, "o" * 131_072 + f"{len(encoded)} {hashlib.sha256(encoded).hexdigest()}\n")
        self.assertEqual(result.stderr, "e" * 131_072)

    def test_orphan_signalling_does_not_release_a_held_lock(self) -> None:
        runner = load_runner_module()
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"GITHUB_LOCAL_RUNNER_STATE_DIR": directory}):
            token = "a" * 32
            descriptor = runner.hold_worker_lock(token)
            worker = {"token": token, "pid": 12345, "handler": {"pid": 12346, "started": "known"}}
            state = {"jobs": {"held": {"status": "running", "rule": "review", "attempts": 1,
                "started_at": "2000-01-01T00:00:00Z", "worker": worker}}}
            try:
                with patch.object(runner.os, "kill", side_effect=ProcessLookupError), \
                        patch.object(runner, "stop_orphaned_handler") as stop:
                    runner.recover_finished_workers({"rules": [{"name": "review", "timeout_seconds": 1}]}, state)
                stop.assert_called_once_with(worker)
                self.assertEqual(state["jobs"]["held"]["status"], "running")
                self.assertEqual(state["jobs"]["held"]["worker"], worker)
            finally:
                os.close(descriptor)
            runner.recover_finished_workers({"rules": [{"name": "review", "timeout_seconds": 1}]}, state)
            self.assertEqual(state["jobs"]["held"]["status"], "failed_retryable")

    def test_unverifiable_worker_pid_does_not_count_as_dead(self) -> None:
        runner = load_runner_module()
        job = {"rule": "review", "started_at": "2000-01-01T00:00:00Z", "worker": {"pid": 12345}}
        with patch.object(runner.os, "kill", side_effect=PermissionError):
            self.assertFalse(runner.held_past_deadline(job, {"review": 1}, runner.datetime.now(runner.timezone.utc)))

    def test_cancellation_drains_cleanup_and_stops_remaining_group_members(self) -> None:
        import signal

        runner = load_runner_module()
        with tempfile.TemporaryDirectory() as directory:
            ready = Path(directory) / "ready"
            armed = Path(directory) / "armed"
            cleaned = Path(directory) / "cleaned"
            ticks = Path(directory) / "ticks"
            grandchild = textwrap.dedent(f"""
                import os, signal, time
                from pathlib import Path
                signal.signal(signal.SIGTERM, signal.SIG_IGN)
                Path({str(ready)!r}).write_text(str(os.getpid()))
                with open({str(ticks)!r}, 'a') as output:
                    while True:
                        output.write('.')
                        output.flush()
                        time.sleep(0.05)
            """)
            child = textwrap.dedent(f"""
                import os, signal, subprocess, sys, time
                from pathlib import Path
                subprocess.Popen([sys.executable, '-c', {grandchild!r}],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                def stop(*args):
                    os.write(2, b'e' * 131072)
                    Path({str(cleaned)!r}).touch()
                    sys.exit(0)
                signal.signal(signal.SIGTERM, stop)
                Path({str(armed)!r}).touch()
                time.sleep(10)
            """)
            process = subprocess.Popen([sys.executable, "-c", child], stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, text=True, start_new_session=True)
            try:
                deadline = time.monotonic() + 5
                while (not ready.exists() or not armed.exists()) and time.monotonic() < deadline:
                    if process.poll() is not None:
                        self.fail(process.communicate()[1])
                    time.sleep(0.01)
                self.assertTrue(ready.exists() and armed.exists(), "synthetic group did not start")
                runner.stop_process_group(process, 1)
                self.assertTrue(cleaned.exists(), "handler cleanup blocked on its output pipe")
                before = ticks.stat().st_size
                time.sleep(0.3)
                self.assertEqual(ticks.stat().st_size, before, "descendant survived cancellation")
            finally:
                if ready.exists():
                    try:
                        pid = int(ready.read_text())
                        if os.getpgid(pid) == process.pid:
                            os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                if process.poll() is None:
                    process.kill()
                process.communicate()


if __name__ == "__main__":
    unittest.main()
