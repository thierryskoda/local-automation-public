"""Real runner subprocesses; disposable project state; simulated GitHub and publication."""
import json
from pathlib import Path
import unittest

from tests.github import test_runner as runner_fixture


class DecisionJourneyTest(unittest.TestCase):
    def setUp(self):
        self.runner = runner_fixture.RunnerTest()
        self.runner.setUp()
        self.addCleanup(self.runner.doCleanups)
        self.addCleanup(self.runner.tearDown)
        self.project = self.runner.directory
        self.runner.handler.write_text((Path(__file__).parent / "fixtures" / "decision_worker.py").read_text())
        self.runner.write_config("pull_request_comment")
        self.runner.environment["FAKE_PULLS"] = json.dumps([runner_fixture.pull_request(7, runner_fixture.HEAD_A)])
        (self.project / "analysis.json").write_text((runner_fixture.ROOT / "tests/fixtures/decision-result.json").read_text())
        (self.project / "project.json").write_text(json.dumps({
            "job_id": "expiry-7", "repository": "acme/widget", "number": 7, "head_sha": runner_fixture.HEAD_A,
            "owner": "alice", "scope": "expiry-calculation-only", "status": "open",
        }))
        (self.project / "ALLOW_LOCAL_EDIT").touch()
        self.comments = []
        self.assert_run("seed")

    def assert_run(self, command="run"):
        result = self.runner.execute(command)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout) if command == "status" else None

    def comment(self, body, *, actor="alice"):
        number = len(self.comments) + 101
        self.comments.append({
            "id": number, "body": body, "user": {"login": actor},
            "created_at": f"2099-01-01T00:{number // 60:02d}:{number % 60:02d}Z",
            "updated_at": f"2099-01-01T00:{number // 60:02d}:{number % 60:02d}Z",
            "issue_url": "https://api.github.com/repos/acme/widget/issues/7",
            "html_url": f"https://github.com/acme/widget/pull/7#issuecomment-{number}",
        })
        self.runner.environment["FAKE_ISSUE_COMMENTS"] = json.dumps(self.comments)
        self.assert_run()

    def reply(self, **changes):
        return json.dumps({"question_id": "retention-7", "days": 7, "scope": "expiry-calculation-only", **changes})

    def begin_question(self):
        self.comment("Review the expiry calculation.")
        self.assertFalse((self.project / "expiry.py").exists())
        report = self.assert_run("status")
        self.assertEqual(report["attention_jobs"][0]["decision_url"], "https://github.com/acme/widget/pull/7#issuecomment-123")
        self.assertNotIn("Should diagnostic", json.dumps(report))

    def test_question_restart_reply_and_resolution(self):
        self.begin_question()
        self.assert_run()  # Separate process: queue replay and durable project state.
        self.comment("Unrelated discussion, no decision.")
        self.comment(self.reply(question_id="old-question"))
        self.comment(self.reply(scope="live-deletion"))
        self.comment(self.reply(), actor="mallory")
        self.assertFalse((self.project / "expiry.py").exists())
        self.assertEqual(len(json.loads((self.project / "published-questions.json").read_text())), 1)
        self.comment(self.reply())
        namespace = {}
        exec((self.project / "expiry.py").read_text(), namespace)
        self.assertFalse(namespace["expired"](6))
        self.assertTrue(namespace["expired"](7))
        self.assertEqual(self.assert_run("status")["attention_jobs"], [])
        self.assert_run()
        self.assertEqual(json.loads((self.project / "project.json").read_text())["status"], "complete")

    def test_permission_is_rechecked_after_answer(self):
        self.begin_question()
        (self.project / "ALLOW_LOCAL_EDIT").unlink()
        self.comment(self.reply())
        self.assertFalse((self.project / "expiry.py").exists())
        self.assertEqual(self.assert_run("status")["attention_jobs"][0]["outcome_status"], "blocked")

    def test_source_change_invalidates_answer(self):
        self.begin_question()
        self.runner.environment["FAKE_PULLS"] = json.dumps([runner_fixture.pull_request(7, "b" * 40)])
        self.comment(self.reply())
        self.assertFalse((self.project / "expiry.py").exists())
        attention = self.assert_run("status")["attention_jobs"]
        self.assertEqual(attention[0]["outcome_status"], "needs_new_head")
        self.assertNotIn("decision_url", attention[0])

    def test_stopped_job_cannot_be_revived_by_answer(self):
        self.begin_question()
        (self.project / "STOP").touch()
        self.comment(self.reply())
        self.assertFalse((self.project / "expiry.py").exists())
        self.assertEqual(json.loads((self.project / "project.json").read_text())["status"], "stopped")
        self.assertEqual(self.assert_run("status")["attention_jobs"], [])
