"""Do not abandon populated GitHub runner state when a worker creates a new folder."""

from __future__ import annotations

import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2] / "connectors/github"


def load(name: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class StateDirectoryTest(unittest.TestCase):
    def test_failed_check_scan_skips_unlisted_pr_authors(self) -> None:
        runner = load("runner")
        config = {"rules": [{"name": "own-checks", "repository": "acme/widget",
                             "event": "pull_request_check_failed", "actors": ["alice"],
                             "include_drafts": True}]}
        state = {"repositories": {"acme/widget": {"seen_check_run_ids": [],
                                                    "check_runs_initialized": True}}}
        pulls = [{"number": 1, "head_sha": "a" * 40, "author": "alice", "draft": True},
                 {"number": 2, "head_sha": "b" * 40, "author": "bob", "draft": True}]
        with patch.object(runner, "list_check_runs", return_value=[]) as requests:
            runner.discover_check_failures(config, state, "acme/widget", pulls)
        requests.assert_called_once_with("acme/widget", "a" * 40)

    def test_populated_legacy_store_wins_over_empty_new_folder(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            home = Path(temporary)
            legacy = home / "Library/Application Support/GitHub Local Runner"
            new = home / "Library/Application Support/Local Automation/github"
            legacy.mkdir(parents=True)
            new.mkdir(parents=True)
            (legacy / "state.json").write_text("{}")
            with patch.object(Path, "home", return_value=home), patch.dict(os.environ, {"GITHUB_LOCAL_RUNNER_STATE_DIR": ""}):
                self.assertEqual(load("runner").state_directory(), legacy)
                self.assertEqual(load("watchdog").default_state_directory(), legacy)
                self.assertEqual(load("install").default_state_directory(), legacy)
                (new / "state.json").write_text("{}")
                self.assertEqual(load("runner").state_directory(), new)
                self.assertEqual(load("watchdog").default_state_directory(), new)
                self.assertEqual(load("install").default_state_directory(), new)


if __name__ == "__main__":
    unittest.main()
