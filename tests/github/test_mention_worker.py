"""Focused safety tests for the opt-in GitHub mention worker."""

from __future__ import annotations

import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "connectors" / "github"))
SPEC = importlib.util.spec_from_file_location(
    "mention_worker", ROOT / "connectors" / "github" / "mention_worker.py"
)
assert SPEC and SPEC.loader
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)

REPOSITORY = "acme/widget"
ACCOUNT = "maintainer"
SHA = "a" * 40
COMMENT_URL = "https://github.com/acme/widget/pull/7#issuecomment-91"
VERSION = "2099-01-01T00:00:01Z"


def event() -> dict:
    return {
        "id": f"pull_request_comment:conversation:{REPOSITORY}:91:{VERSION}",
        "event": "pull_request_comment", "repository": REPOSITORY,
        "actor": "alice", "pull_request": {"number": 7, "head_sha": SHA},
        "comment": {
            "id": 91, "kind": "conversation", "url": COMMENT_URL,
            "created_at": VERSION, "updated_at": VERSION,
        },
    }


def responses(body: str = "@maintainer please fix this.") -> dict:
    return {
        "user": {"login": ACCOUNT},
        f"repos/{REPOSITORY}/issues/comments/91": {
            "id": 91, "user": {"login": "alice"}, "body": body,
            "html_url": COMMENT_URL,
            "issue_url": f"https://api.github.com/repos/{REPOSITORY}/issues/7",
            "updated_at": VERSION,
        },
        f"repos/{REPOSITORY}/pulls/7": {
            "state": "open", "head": {"sha": SHA, "repo": {"full_name": REPOSITORY}},
            "base": {"sha": "b" * 40, "ref": "main", "repo": {"full_name": REPOSITORY}},
            "title": "A PR", "html_url": "https://github.com/acme/widget/pull/7",
            "user": {"login": "alice"},
        },
    }


class MentionWorkerTest(unittest.TestCase):
    def test_requires_trusted_author_and_unchanged_tag(self) -> None:
        fixture = event()
        for data in (
            responses("No tag anymore"),
            {**responses(), f"repos/{REPOSITORY}/issues/comments/91": {
                **responses()[f"repos/{REPOSITORY}/issues/comments/91"],
                "updated_at": "2099-01-01T00:00:02Z",
            }},
        ):
            with self.subTest(data=data), patch.object(
                worker, "gh_json", side_effect=lambda endpoint: data[endpoint]
            ):
                with self.assertRaises(worker.MentionError):
                    worker.verify_source(REPOSITORY, ACCOUNT, {"alice"}, "pr", 7, fixture, {"alice"})
        with patch.object(worker, "gh_json", side_effect=lambda endpoint: responses()[endpoint]):
            with self.assertRaises(worker.MentionError):
                worker.verify_source(REPOSITORY, ACCOUNT, {"bob"}, "pr", 7, fixture, {"alice"})

    def test_rejects_stale_pr_head_and_wrong_account(self) -> None:
        fixture = event()
        changed = responses()
        changed[f"repos/{REPOSITORY}/pulls/7"]["head"]["sha"] = "b" * 40
        with patch.object(worker, "gh_json", side_effect=lambda endpoint: changed[endpoint]):
            with self.assertRaises(worker.MentionError):
                worker.verify_source(REPOSITORY, ACCOUNT, {"alice"}, "pr", 7, fixture, {"alice"})
        changed = responses()
        changed["user"]["login"] = "somebody-else"
        with patch.object(worker, "gh_json", side_effect=lambda endpoint: changed[endpoint]):
            with self.assertRaises(worker.MentionError):
                worker.verify_source(REPOSITORY, ACCOUNT, {"alice"}, "pr", 7, fixture, {"alice"})

    def test_rejects_untrusted_pr_author_or_fork(self) -> None:
        fixture = event()
        data = responses()
        with patch.object(worker, "gh_json", side_effect=lambda endpoint: data[endpoint]):
            with self.assertRaises(worker.MentionError):
                worker.verify_source(REPOSITORY, ACCOUNT, {"alice"}, "pr", 7, fixture, {"bob"})
        data[f"repos/{REPOSITORY}/pulls/7"]["head"]["repo"]["full_name"] = "other/widget"
        with patch.object(worker, "gh_json", side_effect=lambda endpoint: data[endpoint]):
            with self.assertRaises(worker.MentionError):
                worker.verify_source(REPOSITORY, ACCOUNT, {"alice"}, "pr", 7, fixture, {"alice"})

    def test_one_session_receipt_prevents_replay(self) -> None:
        fixture = event()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch("sys.stdin", io.StringIO(json.dumps(fixture))), patch.object(
                worker, "state_directory", return_value=root
            ), patch.object(
                worker, "gh_json", side_effect=lambda endpoint: responses()[endpoint]
            ), patch.object(
                worker, "verify_checkout"
            ), patch.object(
                worker, "prepare_worktree", return_value=(root / "worktree", "Base rules.")
            ), patch.object(
                worker, "run_codex", return_value=(0, "thread-1")
            ) as codex:
                receipt_path = worker.handle(
                    REPOSITORY, ACCOUNT, ["alice"], root, "pr", 7, ["alice"]
                )
                self.assertEqual(json.loads(receipt_path.read_text())["status"], "session_finished")
                self.assertEqual(receipt_path.stat().st_mode & 0o777, 0o600)
                self.assertEqual(codex.call_count, 1)
            with patch("sys.stdin", io.StringIO(json.dumps(fixture))), patch.object(
                worker, "state_directory", return_value=root
            ), patch.object(worker, "run_codex") as codex:
                worker.handle(REPOSITORY, ACCOUNT, ["alice"], root, "pr", 7, ["alice"])
                codex.assert_not_called()

    def test_issue_uses_default_branch_from_github(self) -> None:
        with patch.object(worker, "command", side_effect=["", SHA, ""] ) as command:
            with tempfile.TemporaryDirectory() as directory:
                worker.prepare_worktree(Path(directory), Path(directory), "issue", 7, SHA, "develop")
        self.assertEqual(command.call_args_list[0].args[0][-1], "refs/heads/develop")

    def test_pr_changed_agent_instructions_block_session(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(
                worker, "command", side_effect=["", SHA, "", "b" * 40, "AGENTS.md"]
            ):
                with self.assertRaises(worker.MentionError):
                    worker.prepare_worktree(
                        Path(directory), Path(directory), "pr", 7, SHA, "main", "b" * 40
                    )

    def test_prepare_mode_never_enables_unattended_approval(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fake_process = type("Process", (), {
                "returncode": 0,
                "communicate": lambda self, **kwargs: (
                    '{"type":"thread.started","thread_id":"test"}', ""
                ),
            })()
            with patch.object(worker.shutil, "which", return_value="/bin/codex"), patch.object(
                worker.subprocess, "Popen", return_value=fake_process
            ) as launch:
                worker.run_codex(root, root, {}, "Base rules.")
        self.assertIn("--sandbox", launch.call_args.args[0])
        self.assertIn("--ignore-rules", launch.call_args.args[0])
        self.assertNotIn("--approve-for-me", launch.call_args.args[0])
        self.assertNotEqual(
            launch.call_args.args[0][launch.call_args.args[0].index("-C") + 1],
            str(root),
        )

    def test_codex_timeout_kills_its_process_group(self) -> None:
        class TimedOutProcess:
            pid = 4321

            def communicate(self, **kwargs):
                if "timeout" in kwargs:
                    raise subprocess.TimeoutExpired("codex", 3600)
                return "", ""

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(worker.shutil, "which", return_value="/bin/codex"), patch.object(
                worker.subprocess, "Popen", return_value=TimedOutProcess()
            ), patch.object(worker.os, "killpg") as kill:
                with self.assertRaises(worker.MentionError):
                    worker.run_codex(root, root, {}, "")
        kill.assert_called_once_with(4321, worker.signal.SIGKILL)


if __name__ == "__main__":
    unittest.main()
