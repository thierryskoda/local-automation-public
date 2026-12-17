#!/usr/bin/env python3
"""Behavior tests for the independent GitHub Local Runner watchdog."""

from __future__ import annotations

import json
import fcntl
import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "connectors" / "github"))
import watchdog


def timestamp(value: datetime) -> str:
    return value.isoformat().replace("+00:00", "Z")


class WatchdogTest(unittest.TestCase):
    @patch.object(watchdog, "repair_service")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_ambiguous_conflict_history_is_visible_without_automatic_repair(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["conflict_episodes"] = {
            "acme/widget#7": {"active": True, "ambiguous_history": True}
        }
        self.runner_state.write_text(json.dumps(state))
        result = watchdog.check(self.config, state_directory=self.state_directory,
                                current_time=self.current_time)
        self.assertEqual([item["code"] for item in result["issues"]], ["conflict_history_ambiguous"])
        repair.assert_not_called()

    @patch.object(watchdog, "repair_service")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_attention_outcome_is_one_incident_until_a_newer_result_resolves_it(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        event = {"id": "comment:7:1", "repository": "acme/widget",
                 "pull_request": {"number": 7, "head_sha": "a" * 40}}
        state["jobs"] = {"review-job": {
            "rule": "review", "status": "complete", "outcome_status": "needs_decision",
            "event": event, "queued_at": timestamp(self.current_time - timedelta(minutes=2)),
        }}
        self.runner_state.write_text(json.dumps(state))
        first = watchdog.check(self.config, state_directory=self.state_directory,
                               current_time=self.current_time)
        second = watchdog.check(self.config, state_directory=self.state_directory,
                                current_time=self.current_time + timedelta(minutes=1))
        self.assertEqual([item["code"] for item in first["issues"]], ["handler_attention"])
        self.assertEqual(first["issues"], second["issues"])
        repair.assert_not_called()

        state["jobs"]["other-rule"] = {
            "rule": "notify", "status": "complete", "event": event,
            "queued_at": timestamp(self.current_time),
        }
        self.runner_state.write_text(json.dumps(state))
        other_rule = watchdog.check(self.config, state_directory=self.state_directory,
                                    current_time=self.current_time + timedelta(minutes=1))
        self.assertEqual([item["code"] for item in other_rule["issues"]], ["handler_attention"])

        state["jobs"]["queued-retry"] = {
            "rule": "review", "status": "pending", "event": event,
            "queued_at": timestamp(self.current_time),
        }
        self.runner_state.write_text(json.dumps(state))
        still_pending = watchdog.check(self.config, state_directory=self.state_directory,
                                       current_time=self.current_time + timedelta(minutes=2))
        self.assertEqual([item["code"] for item in still_pending["issues"]], ["handler_attention"])

        state["jobs"]["retry-job"] = {
            "rule": "review", "status": "complete", "event": event,
            "queued_at": timestamp(self.current_time + timedelta(minutes=1)),
        }
        self.runner_state.write_text(json.dumps(state))
        resolved = watchdog.check(self.config, state_directory=self.state_directory,
                                  current_time=self.current_time + timedelta(minutes=2))
        self.assertTrue(resolved["healthy"])

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.state_directory = self.directory / "state"
        self.state_directory.mkdir()
        self.config = self.directory / "config.json"
        self.config.write_text(
            json.dumps(
                {
                    "github_account": "maintainer",
                    "rules": [
                        {
                            "name": "review",
                            "repository": "acme/widget",
                            "event": "pull_request_changed",
                            "command": ["true"],
                            "working_directory": str(self.directory),
                            "timeout_seconds": 7200,
                        }
                    ],
                }
            )
        )
        self.current_time = datetime(2026, 9, 16, 16, 0, tzinfo=timezone.utc)
        self.runner_state = self.state_directory / "state.json"
        self.runner_state.write_text(
            json.dumps(
                {
                    "version": 1,
                    "repositories": {},
                    "jobs": {},
                    "last_poll_started_at": timestamp(self.current_time),
                    "last_successful_poll_at": timestamp(self.current_time),
                }
            )
        )

    def tearDown(self) -> None:
        self.temp.cleanup()

    @patch.object(watchdog, "repair_service")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_healthy_runner_does_not_repair(
        self, _registered, repair
    ) -> None:
        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertTrue(result["healthy"])
        repair.assert_not_called()

    @patch.object(
        watchdog, "repair_service", return_value="kickstarted the registered runner"
    )
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_stale_poll_repairs_only_once_per_incident(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["last_successful_poll_at"] = timestamp(
            self.current_time - timedelta(minutes=11)
        )
        self.runner_state.write_text(json.dumps(state))

        first = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )
        second = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time + timedelta(minutes=10),
        )

        self.assertFalse(first["healthy"])
        self.assertFalse(second["healthy"])
        self.assertEqual(repair.call_count, 1)
        saved = json.loads(
            (self.state_directory / "watchdog-state.json").read_text()
        )
        self.assertEqual(saved["active_incident"]["repair"], "kickstarted the registered runner")

    @patch.object(
        watchdog, "repair_service", return_value="kickstarted the registered runner"
    )
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_recovery_clears_the_incident(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["last_successful_poll_at"] = timestamp(
            self.current_time - timedelta(minutes=11)
        )
        self.runner_state.write_text(json.dumps(state))
        watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )
        state["last_successful_poll_at"] = timestamp(
            self.current_time + timedelta(minutes=1)
        )
        self.runner_state.write_text(json.dumps(state))

        recovered = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time + timedelta(minutes=1),
        )
        repeated = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time + timedelta(minutes=2),
        )

        self.assertTrue(recovered["healthy"])
        self.assertTrue(repeated["healthy"])
        self.assertEqual(repair.call_count, 1)
        saved = json.loads(
            (self.state_directory / "watchdog-state.json").read_text()
        )
        self.assertNotIn("active_incident", saved)

    @patch.object(watchdog, "repair_service")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_long_review_is_healthy_until_its_configured_timeout(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["last_successful_poll_at"] = timestamp(
            self.current_time - timedelta(minutes=1)
        )
        state["jobs"] = {
            "review-job": {
                "rule": "review",
                "status": "running",
                "started_at": timestamp(self.current_time - timedelta(hours=1)),
            }
        }
        self.runner_state.write_text(json.dumps(state))

        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertTrue(result["healthy"])
        repair.assert_not_called()

    @patch.object(watchdog, "repair_service", return_value="kickstarted")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_stale_polling_is_reported_while_a_review_runs(
        self, _registered, _repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["last_successful_poll_at"] = timestamp(
            self.current_time - timedelta(hours=1)
        )
        state["jobs"] = {
            "review-job": {
                "rule": "review",
                "status": "running",
                "started_at": timestamp(self.current_time - timedelta(hours=1)),
            }
        }
        self.runner_state.write_text(json.dumps(state))

        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertFalse(result["healthy"])
        self.assertIn("poll_stale", [item["code"] for item in result["issues"]])

    @patch.object(watchdog, "repair_service", return_value="kickstarted")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_review_beyond_timeout_is_repaired_and_reported(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["jobs"] = {
            "review-job": {
                "rule": "review",
                "status": "running",
                "started_at": timestamp(
                    self.current_time - timedelta(hours=2, minutes=6)
                ),
            }
        }
        self.runner_state.write_text(json.dumps(state))

        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertFalse(result["healthy"])
        self.assertIn("job_stuck", {item["code"] for item in result["issues"]})
        repair.assert_called_once()

    @patch.object(watchdog, "repair_service")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_terminal_failure_records_without_unsafe_retry(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["jobs"] = {"review-job": {"status": "failed_terminal"}}
        self.runner_state.write_text(json.dumps(state))

        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertFalse(result["healthy"])
        repair.assert_not_called()



    @patch.object(watchdog, "repair_service", return_value="reloaded")
    @patch.object(watchdog, "service_status", return_value=(False, False))
    def test_missing_service_attempts_one_reload(self, _registered, repair) -> None:
        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
            main_plist=self.directory / "runner.plist",
        )

        self.assertFalse(result["healthy"])
        repair.assert_called_once_with(
            registered=False, main_plist=self.directory / "runner.plist"
        )


    @patch.object(watchdog, "repair_service", return_value="kickstarted")
    @patch.object(watchdog, "service_status", return_value=(True, True))
    def test_poll_process_running_too_long_is_repaired(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["last_successful_poll_at"] = timestamp(
            self.current_time - timedelta(minutes=20)
        )
        state["last_poll_started_at"] = timestamp(
            self.current_time - timedelta(minutes=20)
        )
        self.runner_state.write_text(json.dumps(state))

        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertFalse(result["healthy"])
        self.assertIn("poll_stale", {item["code"] for item in result["issues"]})
        repair.assert_called_once()

    @patch.object(watchdog, "repair_service", return_value="kickstarted")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_overdue_queue_is_repaired_and_reported(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["jobs"] = {
            "pending-job": {
                "status": "pending",
                "queued_at": timestamp(
                    self.current_time - timedelta(minutes=11)
                ),
            }
        }
        self.runner_state.write_text(json.dumps(state))

        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertFalse(result["healthy"])
        self.assertIn("queue_overdue", {item["code"] for item in result["issues"]})
        repair.assert_called_once()

    @patch.object(watchdog, "repair_service", return_value="unexpected wake")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_recent_same_rule_completion_keeps_overdue_alarm_without_restart(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["jobs"] = {
            "pending": {"status": "pending", "rule": "review",
                        "queued_at": timestamp(self.current_time - timedelta(minutes=11))},
            "finished": {"status": "complete", "rule": "review",
                         "finished_at": timestamp(self.current_time - timedelta(seconds=25))},
        }
        self.runner_state.write_text(json.dumps(state))
        result = watchdog.check(self.config, state_directory=self.state_directory,
                                current_time=self.current_time)
        self.assertEqual([item["code"] for item in result["issues"]], ["queue_overdue"])
        self.assertFalse(result["healthy"])
        repair.assert_not_called()

    @patch.object(watchdog, "repair_service", return_value="woke runner")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_same_overdue_incident_wakes_once_after_progress_ages_out(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["jobs"] = {
            "pending": {"status": "pending", "rule": "review",
                        "queued_at": timestamp(self.current_time - timedelta(minutes=11))},
            "finished": {"status": "complete", "rule": "review",
                         "finished_at": timestamp(self.current_time - timedelta(seconds=25))},
        }
        self.runner_state.write_text(json.dumps(state))
        watchdog.check(self.config, state_directory=self.state_directory, current_time=self.current_time)
        repair.assert_not_called()
        later = self.current_time + timedelta(minutes=11)
        state["last_successful_poll_at"] = timestamp(later)
        state["last_poll_started_at"] = timestamp(later)
        self.runner_state.write_text(json.dumps(state))
        watchdog.check(self.config, state_directory=self.state_directory, current_time=later)
        watchdog.check(self.config, state_directory=self.state_directory, current_time=later)
        repair.assert_called_once_with(registered=True, main_plist=watchdog.MAIN_PLIST,
                                       preserve_running=True)

    @patch.object(watchdog, "repair_service", return_value="woke runner")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_every_overdue_rule_needs_its_own_recent_completion(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        due = timestamp(self.current_time - timedelta(minutes=11))
        state["jobs"] = {
            "review-pending": {"status": "pending", "rule": "review", "queued_at": due},
            "notify-pending": {"status": "pending", "rule": "notify", "queued_at": due},
            "review-finished": {"status": "complete", "rule": "review",
                                "finished_at": timestamp(self.current_time - timedelta(seconds=25))},
        }
        self.runner_state.write_text(json.dumps(state))
        result = watchdog.check(self.config, state_directory=self.state_directory,
                                current_time=self.current_time)
        self.assertEqual(len([x for x in result["issues"] if x["code"] == "queue_overdue"]), 2)
        repair.assert_called_once_with(registered=True, main_plist=watchdog.MAIN_PLIST,
                                       preserve_running=True)

    @patch.object(watchdog, "repair_service", return_value="woke runner")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_bad_or_stale_completion_timestamps_do_not_establish_progress(
        self, _registered, repair
    ) -> None:
        for stamp, qualifies in [
            ("bad", False),
            (timestamp(self.current_time + timedelta(seconds=1)), False),
            (timestamp(self.current_time - timedelta(minutes=11)), False),
            (timestamp(self.current_time - timedelta(minutes=10)), True),
        ]:
            with self.subTest(stamp=stamp):
                state_file = self.state_directory / "watchdog-state.json"
                if state_file.exists():
                    state_file.unlink()
                repair.reset_mock()
                state = json.loads(self.runner_state.read_text())
                state["jobs"] = {
                    "pending": {"status": "pending", "rule": "review",
                                "queued_at": timestamp(self.current_time - timedelta(minutes=11))},
                    "finished": {"status": "complete", "rule": "review", "finished_at": stamp},
                }
                self.runner_state.write_text(json.dumps(state))
                watchdog.check(self.config, state_directory=self.state_directory, current_time=self.current_time)
                self.assertEqual(repair.call_count, 0 if qualifies else 1)

    @patch.object(watchdog, "repair_service", return_value="woke runner")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_partial_blocked_and_failed_attempts_do_not_establish_queue_completion(
        self, _registered, repair
    ) -> None:
        for status, outcome in [("complete", "PARTIAL"), ("complete", "blocked"),
                                ("complete", "needs_decision"), ("failed_terminal", None)]:
            with self.subTest(status=status, outcome=outcome):
                state_file = self.state_directory / "watchdog-state.json"
                if state_file.exists():
                    state_file.unlink()
                repair.reset_mock()
                state = json.loads(self.runner_state.read_text())
                state["jobs"] = {
                    "pending": {"status": "pending", "rule": "review",
                                "queued_at": timestamp(self.current_time - timedelta(minutes=11))},
                    "finished": {"status": status, "rule": "review", "outcome_status": outcome,
                                 "finished_at": timestamp(self.current_time - timedelta(seconds=25))},
                }
                self.runner_state.write_text(json.dumps(state))
                watchdog.check(self.config, state_directory=self.state_directory, current_time=self.current_time)
                repair.assert_called_once_with(registered=True, main_plist=watchdog.MAIN_PLIST,
                                               preserve_running=True)

    @patch.object(watchdog, "repair_service", return_value="woke runner")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_other_rule_completion_does_not_hide_an_overdue_rule(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["jobs"] = {
            "pending": {"status": "pending", "rule": "review",
                        "queued_at": timestamp(self.current_time - timedelta(minutes=11))},
            "finished": {"status": "complete", "rule": "notify",
                         "finished_at": timestamp(self.current_time - timedelta(seconds=25))},
        }
        self.runner_state.write_text(json.dumps(state))
        watchdog.check(self.config, state_directory=self.state_directory, current_time=self.current_time)
        repair.assert_called_once_with(registered=True, main_plist=watchdog.MAIN_PLIST,
                                       preserve_running=True)

    @patch.object(watchdog, "repair_service", return_value="kickstarted")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_stale_poll_still_repairs_despite_a_recent_job_completion(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["last_successful_poll_at"] = timestamp(self.current_time - timedelta(minutes=20))
        state["jobs"] = {
            "pending": {"status": "pending", "rule": "review",
                        "queued_at": timestamp(self.current_time - timedelta(minutes=11))},
            "finished": {"status": "complete", "rule": "review",
                         "finished_at": timestamp(self.current_time - timedelta(seconds=25))},
        }
        self.runner_state.write_text(json.dumps(state))
        result = watchdog.check(self.config, state_directory=self.state_directory,
                                current_time=self.current_time)
        self.assertIn("poll_stale", {item["code"] for item in result["issues"]})
        repair.assert_called_once_with(registered=True, main_plist=watchdog.MAIN_PLIST)

    @patch.object(watchdog.subprocess, "run")
    def test_queue_wake_never_kills_a_runner_that_started_after_inspection(self, run) -> None:
        run.return_value.returncode = 0
        watchdog.repair_service(registered=True, preserve_running=True)
        self.assertEqual(run.call_args.args[0][1], "kickstart")
        self.assertNotIn("-k", run.call_args.args[0])

    @patch.object(watchdog, "repair_service")
    @patch.object(watchdog, "service_status", return_value=(True, True))
    def test_active_poll_is_not_interrupted_for_an_overdue_queue_item(
        self, _registered, repair
    ) -> None:
        state = json.loads(self.runner_state.read_text())
        state["jobs"] = {
            "pending-job": {
                "status": "pending",
                "queued_at": timestamp(
                    self.current_time - timedelta(minutes=11)
                ),
            }
        }
        self.runner_state.write_text(json.dumps(state))

        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertTrue(result["healthy"])
        repair.assert_not_called()

    @patch.object(watchdog, "repair_service")
    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_invalid_config_is_reported_without_attempting_a_restart(
        self, _registered, repair
    ) -> None:
        self.config.write_text("not json")

        result = watchdog.check(
            self.config,
            state_directory=self.state_directory,
            current_time=self.current_time,
        )

        self.assertFalse(result["healthy"])
        self.assertEqual(result["issues"][0]["code"], "config_unreadable")
        repair.assert_not_called()

    @patch.object(watchdog, "check")
    def test_overlapping_cli_check_exits_without_duplicate_work(self, check) -> None:
        lock_path = self.state_directory / "watchdog.lock"
        with lock_path.open("a+", encoding="utf-8") as lock:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            output = io.StringIO()
            with patch.dict(
                os.environ,
                {"GITHUB_LOCAL_RUNNER_STATE_DIR": str(self.state_directory)},
            ), patch.object(
                sys,
                "argv",
                ["watchdog.py", "--config", str(self.config), "check"],
            ), redirect_stdout(output):
                result = watchdog.main()

        self.assertEqual(result, 0)
        self.assertIn("already running", output.getvalue())
        check.assert_not_called()

    def test_legacy_notification_state_is_ignored(self) -> None:
        path = self.state_directory / "watchdog-state.json"
        path.write_text(json.dumps({"version": 1, "seen_attention_jobs": ["old"],
                                    "active_incident": {"fingerprint": "old",
                                                        "notification_sent": True,
                                                        "notified_at": "2026-09-16T16:00:00Z"}}))
        loaded = watchdog.load_watchdog_state(self.state_directory)
        self.assertNotIn("seen_attention_jobs", loaded)
        self.assertNotIn("notification_sent", loaded["active_incident"])
        self.assertNotIn("notified_at", loaded["active_incident"])

    @patch.object(watchdog, "service_status", return_value=(True, False))
    def test_status_does_not_erase_a_prior_watchdog_error(self, _service) -> None:
        error_log = self.state_directory / "watchdog-error.log"
        error_log.write_text("important diagnostic\n")
        with patch.dict(
            os.environ,
            {"GITHUB_LOCAL_RUNNER_STATE_DIR": str(self.state_directory)},
        ), patch.object(sys, "argv", ["watchdog.py", "status"]), redirect_stdout(
            io.StringIO()
        ):
            result = watchdog.main()

        self.assertEqual(result, 0)
        self.assertEqual(error_log.read_text(), "important diagnostic\n")


if __name__ == "__main__":
    unittest.main()
