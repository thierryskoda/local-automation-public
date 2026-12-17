#!/usr/bin/env python3
"""Contract tests for the macOS LaunchAgent installer."""

from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "connectors" / "github"))
import install


class InstallTest(unittest.TestCase):
    @patch.object(install.shutil, "which")
    def test_launch_path_includes_installed_model_wrapper(self, mocked_which) -> None:
        mocked_which.side_effect = lambda name: {
            "python3": "/opt/homebrew/bin/python3",
            "gh": "/opt/homebrew/bin/gh",
            "git": "/usr/bin/git",
            "codex": "/Users/test/.nvm/bin/codex",
            "node": "/Users/test/.nvm/bin/node",
            "llm-call": "/Users/test/.local/bin/llm-call",
        }.get(name)

        self.assertIn("/Users/test/.local/bin", install.launch_path().split(":"))

    def test_watchdog_launch_agent_runs_at_login_and_every_ten_minutes(self) -> None:
        job = install.watchdog_job(install.ROOT / "config.example.json")

        self.assertEqual(job["Label"], install.WATCHDOG_LABEL)
        self.assertTrue(job["RunAtLoad"])
        self.assertEqual(job["StartInterval"], 600)
        self.assertEqual(job["ProgramArguments"][-1], "check")
        self.assertIn(str(install.WATCHDOG), job["ProgramArguments"])

    @patch.object(install.time, "sleep")
    @patch.object(install.time, "monotonic", side_effect=(0, 0, 1, 2))
    @patch.object(install, "run")
    def test_long_running_first_job_is_accepted_after_three_checks(
        self, mocked_run, _mocked_monotonic, mocked_sleep
    ) -> None:
        mocked_run.return_value = subprocess.CompletedProcess(
            args=["launchctl", "print"],
            returncode=0,
            stdout="state = running\n",
            stderr="",
        )

        install.wait_for_first_run("gui/502/com.example.runner")

        self.assertEqual(mocked_run.call_count, 3)
        self.assertEqual(mocked_sleep.call_count, 2)


if __name__ == "__main__":
    unittest.main()
