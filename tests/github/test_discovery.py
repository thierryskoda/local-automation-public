"""A later repository failure must not commit half a poll or dispatch jobs."""

import unittest
from pathlib import Path
from unittest.mock import patch

from connectors.github import runner


class PollBoundaryTest(unittest.TestCase):
    def test_second_repository_failure_keeps_only_pre_poll_checkpoint(self):
        config = {
            "rules": [
                {"name": "watch", "event": "pull_request_changed", "repository": name}
                for name in ["org/a", "org/b"]
            ]
        }
        state = runner.empty_state()
        saved = []
        with (
            patch.object(runner, "recover_finished_workers"),
            patch.object(runner, "StateLock"),
            patch.object(runner, "load_state", return_value=state),
            patch.object(
                runner, "save_state", side_effect=lambda s: saved.append(list(s["repositories"]))
            ),
            patch.object(
                runner, "list_pull_requests", side_effect=[[], runner.RunnerError("unavailable")]
            ) as read,
            patch.object(runner, "claim_jobs") as claim,
            patch.object(runner, "spawn_worker") as spawn,
        ):
            with self.assertRaisesRegex(runner.RunnerError, "unavailable"):
                runner.run_once(config, Path("unused"))
        self.assertEqual([c.args[0] for c in read.call_args_list], ["org/a", "org/b"])
        self.assertEqual(saved, [[]])
        claim.assert_not_called()
        spawn.assert_not_called()
