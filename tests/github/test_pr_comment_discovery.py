#!/usr/bin/env python3
"""PR-comment discovery across authored repositories and moving heads."""

import importlib.util
import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("runner_pr_discovery", ROOT / "connectors/github/runner.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)


def rule(event="pull_request_comment"):
    return {"name": event, "repository": "acme/*", "event": event,
            "pull_request_authors": ["maintainer"], "include_drafts": True,
            "actors": ["reviewbot"] if event == "pull_request_comment" else ["maintainer"],
            "command": ["true"], "working_directory": "/tmp",
            **({"preserve_comment_on_head_change": True} if event == "pull_request_comment" else {})}


def pr(head="a" * 40):
    return {"number": 7, "url": "https://github.com/acme/widget/pull/7",
            "head_sha": head, "author": "maintainer", "draft": False, "raw": {}}


def review(body, submitted="2026-11-04T12:01:00Z"):
    return {"id": 71, "body": body, "state": "CHANGES_REQUESTED",
            "user": {"login": "reviewbot", "type": "Bot"}, "submitted_at": submitted,
            "pull_request_url": "https://api.github.com/repos/acme/widget/pulls/7",
            "html_url": "https://github.com/acme/widget/pull/7#pullrequestreview-71"}


class AuthoredPRDiscoveryTest(unittest.TestCase):
    def test_new_repository_recovers_comments_after_org_baseline(self):
        config = {"github_account": "maintainer", "rules": [rule()]}
        state = runner.empty_state()
        with patch.object(runner, "list_authored_pull_requests", return_value=[]):
            runner.poll(config, state, "2026-11-04T12:00:00Z")
        with patch.object(runner, "list_authored_pull_requests", return_value=[{"repository": "acme/widget"}]), \
             patch.object(runner, "list_pull_requests", return_value=[pr()]), \
             patch.object(runner, "list_comments", return_value=[
                 ("review_summary", review("old", "2026-11-04T11:59:00Z")),
                 ("review_summary", {**review("new"), "id": 72}),
             ]):
            runner.poll(config, state, "2026-11-04T12:02:00Z")
        jobs = list(state["jobs"].values())
        self.assertEqual(len(jobs), 2)
        self.assertEqual(jobs[0]["event"]["comment"]["body"], "old")
        self.assertEqual(jobs[0]["event"]["action"], "first_observed")
        self.assertEqual(jobs[1]["event"]["comment"]["body"], "new")

    def test_changed_review_body_with_same_submission_timestamp_is_new_activity(self):
        config = {"github_account": "maintainer", "rules": [rule()]}
        state = runner.empty_state()
        state["repositories"]["acme/widget"] = runner.initial_repository_state([pr()])
        state["repositories"]["acme/widget"]["comment_baseline"] = "2026-11-04T12:00:00Z"
        with patch.object(runner, "list_comments", return_value=[("review_summary", review("first"))]):
            runner.discover_comments(config, state, "acme/widget", [pr()], "2026-11-04T12:02:00Z")
        with patch.object(runner, "list_comments", return_value=[("review_summary", review("corrected"))]):
            runner.discover_comments(config, state, "acme/widget", [pr()], "2026-11-04T12:03:00Z")
        jobs = list(state["jobs"].values())
        self.assertEqual([job["event"]["comment"]["body"] for job in jobs], ["first", "corrected"])
        self.assertNotEqual(jobs[0]["event"]["id"], jobs[1]["event"]["id"])

    def test_queued_finding_survives_head_change_but_not_pr_close(self):
        config = {"github_account": "maintainer", "rules": [rule()]}
        event = runner.normalize_comment_event("acme/widget", "review_summary", review("finding"), {7: pr()})
        state = runner.empty_state()
        runner.queue_event(state, [rule()], event, config)
        runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [pr("b" * 40)])
        job = next(iter(state["jobs"].values()))
        self.assertEqual(job["status"], "pending")
        runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [])
        self.assertEqual(job["status"], "superseded")

    def test_opted_in_closed_comment_batch_is_custody_only_even_after_reopen(self):
        configured = {**rule(), "coalesce_group": "feedback", "preserve_comment_on_close": True}
        config = {"github_account": "maintainer", "rules": [configured]}
        state = runner.empty_state()
        first = runner.normalize_comment_event("acme/widget", "review_summary", review("first"), {7: pr()})
        second = runner.normalize_comment_event("acme/widget", "review_summary", {**review("second"), "id": 72}, {7: pr()})
        runner.queue_event(state, [configured], first, config)
        runner.queue_event(state, [configured], second, config)
        job = next(iter(state["jobs"].values()))
        job["status"] = "failed_retryable"
        job["attempts"] = 2
        job["last_error"] = "previous delivery failed"
        before = json.loads(json.dumps(job["events"]))
        with patch.object(runner, "recheck_closed_pull_request", return_value=True) as check:
            runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [])
        check.assert_called_once_with("acme/widget", 7)
        self.assertEqual(job["status"], "failed_retryable")
        self.assertEqual(job["attempts"], 2)
        self.assertEqual(job["closed_custody_previous_attempts"], 2)
        self.assertEqual(job["events"], before)
        self.assertEqual(runner.delivery_event(job)["delivery_mode"], "closed_pr_custody")
        runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [pr("b" * 40)])
        self.assertEqual(runner.delivery_event(job)["delivery_mode"], "closed_pr_custody")
        newer = runner.normalize_comment_event("acme/widget", "review_summary", {**review("new"), "id": 73}, {7: pr()})
        runner.queue_event(state, [configured], newer, config)
        self.assertEqual(len(state["jobs"]), 2)
        self.assertEqual(job["events"], before)
        other = next(item for item in state["jobs"].values() if item is not job)
        self.assertNotIn("delivery_mode", runner.delivery_event(other))
        covering = {"name": "covering", "supersedes_rules": [configured["name"]]}
        config["rules"].append(covering)
        state["jobs"]["covering"] = {"rule": "covering", "status": "complete", "event": first}
        runner.supersede_jobs_covered_by_completed_work(config, state)
        self.assertEqual(job["status"], "failed_retryable")
        self.assertEqual(other["status"], "superseded")
        job["status"] = "complete"
        configured["supersedes_rules"] = ["covering"]
        state["jobs"]["covering"]["status"] = "pending"
        runner.supersede_jobs_covered_by_completed_work(config, state)
        self.assertEqual(state["jobs"]["covering"]["status"], "pending")
        receipt = runner.terminal_receipt("old-job", {**job, "status": "complete"})
        self.assertEqual(receipt["delivery_mode"], "closed_pr_custody")
        self.assertEqual(receipt["previous_attempts"], 2)
        self.assertEqual(receipt["previous_error_sha256"], runner.hashlib.sha256(b"previous delivery failed").hexdigest())
        job["attempts"] = 3
        runner.record_failure(job, "custody write failed")
        self.assertEqual(job["status"], "failed_terminal")
        self.assertTrue(job["closed_custody_only"])

    def test_closed_custody_requires_confirmed_closure_and_a_pure_batch(self):
        configured = {**rule(), "coalesce_group": "feedback", "preserve_comment_on_close": True}
        config = {"github_account": "maintainer", "rules": [configured]}
        event = runner.normalize_comment_event("acme/widget", "review_summary", review("finding"), {7: pr()})
        state = runner.empty_state()
        runner.queue_event(state, [configured], event, config)
        job = next(iter(state["jobs"].values()))
        with patch.object(runner, "recheck_closed_pull_request", return_value=False):
            with self.assertRaises(runner.RunnerError):
                runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [])
        self.assertEqual(job["status"], "pending")
        self.assertNotIn("closed_custody_only", job)
        job["events"].append({**event, "event": "pull_request_reconcile"})
        with self.assertRaises(runner.RunnerError):
            runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [])
        job["closed_custody_only"] = True
        with self.assertRaises(runner.RunnerError):
            runner.delivery_event(job)
        job["events"] = [event, {**event, "id": "another"}]
        job.pop("coalesce_key")
        with self.assertRaises(runner.RunnerError):
            runner.delivery_event(job)
        job["events"] = "not-a-list"
        with self.assertRaises(runner.RunnerError):
            runner.delivery_event(job)
        job["events"] = [{**event, "issue": {"number": 7}}]
        with self.assertRaises(runner.RunnerError):
            runner.delivery_event(job)
        job["events"] = [{**event, "id": "different-from-primary"}]
        with self.assertRaises(runner.RunnerError):
            runner.delivery_event(job)

    def test_closed_custody_is_explicit_and_cannot_cancel_running_workers(self):
        runner.validate_rule({**rule(), "preserve_comment_on_close": True}, 0)
        for invalid in ({**rule(), "preserve_comment_on_close": "yes"},
                        {**rule(), "preserve_comment_on_close": True, "cancel_superseded": True},
                        {**rule("pull_request_reconcile"), "preserve_comment_on_close": True}):
            with self.assertRaises(runner.RunnerError):
                runner.validate_rule(invalid, 0)

    def test_closed_custody_does_not_misclassify_a_draft_or_interrupt_a_worker(self):
        configured = {**rule(), "include_drafts": False, "preserve_comment_on_close": True}
        config = {"github_account": "maintainer", "rules": [configured]}
        event = runner.normalize_comment_event("acme/widget", "review_summary", review("finding"), {7: pr()})
        state = runner.empty_state()
        runner.queue_event(state, [configured], event, config)
        job = next(iter(state["jobs"].values()))
        with patch.object(runner, "recheck_closed_pull_request") as check:
            runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [{**pr(), "draft": True}])
        check.assert_not_called()
        self.assertEqual(job["status"], "superseded")
        job["status"] = "running"
        with patch.object(runner, "recheck_closed_pull_request") as check:
            runner.supersede_stale_pull_request_jobs(config, state, "acme/widget", [])
        check.assert_not_called()
        self.assertEqual(job["status"], "running")
        self.assertNotIn("cancel_requested", job)

    def test_legacy_timestamp_or_missing_snapshot_surfaces_uncertain_summary(self):
        config = {"github_account": "maintainer", "rules": [rule()]}
        for mode in ("timestamp", "uninitialized", "uninitialized_timestamp", "seen_only"):
            with self.subTest(mode=mode):
                state = runner.empty_state()
                state["repositories"]["acme/widget"] = runner.initial_repository_state([pr()])
                repo_state = state["repositories"]["acme/widget"]
                repo_state["comment_baseline"] = "2026-11-04T12:00:00Z"
                if mode in ("timestamp", "uninitialized_timestamp"):
                    repo_state["comment_versions"]["review_summary:71"] = "2026-11-04T11:59:00Z"
                    repo_state["seen_comment_ids"] = ["review_summary:71"]
                if mode in ("uninitialized", "uninitialized_timestamp"):
                    repo_state["comment_versions_initialized"] = False
                if mode == "seen_only":
                    repo_state["seen_comment_ids"] = ["review_summary:71"]
                body = review("edited after activation", "2026-11-04T11:59:00Z")
                with patch.object(runner, "list_comments", return_value=[("review_summary", body)]):
                    runner.discover_comments(config, state, "acme/widget", [pr()], "2026-11-04T12:02:00Z")
                    runner.discover_comments(config, state, "acme/widget", [pr()], "2026-11-04T12:03:00Z")
                jobs = list(state["jobs"].values())
                self.assertEqual(len(jobs), 1)
                self.assertEqual(jobs[0]["event"]["action"], "first_observed")

    def test_new_summary_during_legacy_migration_is_delivered_as_submitted(self):
        config = {"github_account": "maintainer", "rules": [rule()]}
        for mode in ("uninitialized", "timestamp", "seen_only"):
            with self.subTest(mode=mode):
                state = runner.empty_state()
                state["authored_pr_baselines"] = {"acme": "2026-11-04T12:00:00Z"}
                state["repositories"]["acme/widget"] = runner.initial_repository_state([pr()])
                repo_state = state["repositories"]["acme/widget"]
                repo_state["comment_baseline"] = "2026-11-04T11:00:00Z"
                if mode == "uninitialized":
                    repo_state["comment_versions_initialized"] = False
                if mode == "timestamp":
                    repo_state["comment_versions"]["review_summary:71"] = "2026-11-04T12:01:00Z"
                if mode == "seen_only":
                    repo_state["seen_comment_ids"] = ["review_summary:71"]
                with patch.object(runner, "list_comments", return_value=[("review_summary", review("new"))]):
                    runner.discover_comments(config, state, "acme/widget", [pr()], "2026-11-04T12:02:00Z")
                jobs = list(state["jobs"].values())
                self.assertEqual(len(jobs), 1)
                self.assertEqual(jobs[0]["event"]["action"], "submitted")

    def test_last_authored_pr_closing_retires_its_queued_comment(self):
        config = {"github_account": "maintainer", "rules": [rule()]}
        state = runner.empty_state()
        state["repositories"]["acme/widget"] = runner.initial_repository_state([pr()])
        event = runner.normalize_comment_event("acme/widget", "review_summary", review("finding"), {7: pr()})
        runner.queue_event(state, [rule()], event, config)
        with patch.object(runner, "list_authored_pull_requests", return_value=[]), \
             patch.object(runner, "list_pull_requests", return_value=[]), \
             patch.object(runner, "list_comments", return_value=[]):
            runner.poll(config, state, "2026-11-04T12:02:00Z")
        self.assertEqual(next(iter(state["jobs"].values()))["status"], "superseded")

    def test_doctor_checks_a_discovered_repository(self):
        config = {"github_account": "maintainer", "rules": [rule()]}
        with patch.object(runner, "load_config", return_value=config), \
             patch.object(runner, "require_tools"), patch.object(runner, "validate_commands"), \
             patch.object(runner, "verify_identity"), \
             patch.object(runner, "list_authored_pull_requests", return_value=[{"repository": "acme/widget"}]), \
             patch.object(runner, "list_pull_requests", side_effect=runner.RunnerError("no access")) as read, \
             patch("sys.argv", ["runner.py", "--config", "/tmp/config.json", "doctor"]), \
             redirect_stderr(io.StringIO()):
            self.assertEqual(runner.main(), 1)
            read.assert_called_once_with("acme/widget")

    def test_wildcard_requires_exact_authenticated_author(self):
        with tempfile.TemporaryDirectory() as tmp:
            config_path = Path(tmp) / "config.json"
            invalid = rule()
            invalid["pull_request_authors"] = ["someone-else"]
            config_path.write_text(json.dumps({"github_account": "maintainer", "rules": [invalid]}))
            with self.assertRaises(runner.RunnerError):
                runner.load_config(config_path)
            config_path.write_text(json.dumps({"github_account": "maintainer", "rules": [rule()]}))
            self.assertEqual(runner.load_config(config_path)["rules"][0]["repository"], "acme/*")


if __name__ == "__main__":
    unittest.main()
