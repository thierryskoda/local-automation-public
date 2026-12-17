"""Synthetic effect-boundary tests; fake provider outputs are not AI judgments."""

import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

DIRECTORY = Path(__file__).resolve().parents[2] / "connectors" / "github"
sys.path.insert(0, str(DIRECTORY))
import review_worker as worker  # noqa: E402
import runner as event_runner  # noqa: E402


class FakeGitHub:
    def __init__(self, head="a" * 40, base="b" * 40):
        self.pr = {"number": 7, "state": "open", "draft": False, "title": "Synthetic PR", "body": "Synthetic requirements",
                   "user": {"login": "author"}, "head": {"sha": head, "repo": {"full_name": "example/repo"}},
                   "base": {"sha": base, "repo": {"full_name": "example/repo"}}}
        self.items, self.posts, self.lost = [], 0, False
        self.change_after_post = False

    def account(self):
        return "reviewer"

    def pull(self, repo, number):
        return self.pr

    def comments(self, repo, number):
        return self.items

    def post(self, repo, number, body):
        self.posts += 1
        item = {"id": self.posts, "body": body, "user": {"login": "reviewer"},
                "issue_url": "https://api.github.com/repos/example/repo/issues/7"}
        self.items.append(item)
        if self.change_after_post:
            self.pr["head"]["sha"] = "c" * 40
        if self.lost:
            self.lost = False
            raise worker.ReviewError("synthetic_lost_response")
        return item

    def comment(self, repo, identifier):
        return next(c for c in self.items if c["id"] == identifier)


def event(head):
    return {"schema_version": 1, "event": "pull_request_changed", "id": f"pull_request_changed:example/repo:7:{head}",
            "actor": "author", "repository": "example/repo", "pull_request": {"number": 7, "head_sha": head}}


class ReviewFixture:
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.project = self.root / "project"
        self.project.mkdir()
        engine = self.root / "engine"
        engine.mkdir()
        for name in ("runner.py", "repository.py"):
            (engine / name).write_text("# Synthetic boundary only\n")
        self.spec_path, self.task = self.root / "job.json", self.root / "task.md"
        self.spec = {"reviewers": [{"id": r, "focus": "Synthetic"} for r in sorted(worker.ROLES)],
                     "bounds": {"max_repairs": 0, "job_timeout_seconds": 60}}
        self.spec_path.write_text(json.dumps(self.spec))
        self.task.write_text("Synthetic task; no live effects.")
        self.config = {"schema_version": 1, "repository": "example/repo", "account": "reviewer", "allowed_authors": ["author"],
                       "project_dir": str(self.project), "output_dir": str(self.project / ".local-review/github"),
                       "engine_dir": str(engine), "job_config": str(self.spec_path), "task_file": str(self.task),
                       "publish_comments": True, "allow_candidate_execution": True}
        self.config_path = self.root / "config.json"
        self.config_path.write_text(json.dumps(self.config))
        self.github = FakeGitHub()

    def delivery(self):
        return worker.Worker(self.config_path, json.dumps(event(self.github.pr["head"]["sha"])), self.github)

    def run_delivery(self, outcome="clear"):
        instance = self.delivery()
        evidence = {"status": "complete" if outcome == "clear" else "blocked" if outcome == "blocked" else "exhausted",
                    "source_head": instance.head, "checks": [{"id": "unit", "passed": True}],
                    "reviews": [{"role_id": r, "outcome": outcome, "summary": "Synthetic fixture, not AI review", "findings": [],
                                 "missing_context": ["Synthetic missing evidence"] if outcome == "blocked" else []} for r in sorted(worker.ROLES)]}
        with patch.object(instance, "prepare", return_value=instance.root / "job"), patch.object(instance, "core", return_value=evidence):
            return instance.run()

class DeliveryTests(ReviewFixture, unittest.TestCase):
    def test_overlapping_invocation_does_not_dispatch(self):
        instance = self.delivery()
        worker.private_dir(instance.output)
        worker.private_dir(instance.pr_dir)
        fd = os.open(instance.pr_dir / ".lock", os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with patch.object(instance, "core") as core:
                with self.assertRaisesRegex(worker.ReviewError, "review_already_running"):
                    instance.run()
                core.assert_not_called()
        finally:
            os.close(fd)

    def test_four_role_comments_and_replay(self):
        self.assertEqual(self.run_delivery()["status"], "complete")
        self.assertEqual(self.github.posts, 4)
        self.run_delivery()
        self.assertEqual(self.github.posts, 4)
        for comment in self.github.items:
            self.assertIn("advisory", comment["body"])
            self.assertIn("No actionable findings", comment["body"])

    def test_findings_and_semantic_block_are_completed_deliveries(self):
        result = self.run_delivery("findings")
        self.assertEqual((result["status"], result["review_status"], self.github.posts), ("blocked", "exhausted", 4))

    def test_missing_context_publishes_blocked_not_clear(self):
        self.run_delivery("blocked")
        self.assertTrue(all("**blocked**" in c["body"] for c in self.github.items))

    def test_lost_post_response_reconciles_without_duplicate(self):
        self.github.lost = True
        with self.assertRaisesRegex(worker.ReviewError, "lost_response"):
            self.run_delivery()
        self.assertEqual(self.github.posts, 1)
        self.run_delivery()
        self.assertEqual(self.github.posts, 4)

    def test_uncertain_absent_post_never_retries(self):
        self.github.lost = True
        with self.assertRaises(worker.ReviewError):
            self.run_delivery()
        self.github.items.clear()
        with self.assertRaisesRegex(worker.ReviewError, "publication_uncertain"):
            self.run_delivery()
        self.assertEqual(self.github.posts, 1)

    def test_missing_delivery_state_cannot_reset_uncertain_post(self):
        self.github.lost = True
        with self.assertRaises(worker.ReviewError):
            self.run_delivery()
        instance = self.delivery()
        state_path = instance.root / "delivery.json"
        state_path.unlink()
        self.github.items.clear()
        before = {p.name: p.read_bytes() for p in instance.root.iterdir()}
        with self.assertRaisesRegex(worker.ReviewError, "missing_delivery_state"):
            self.run_delivery()
        self.assertEqual(self.github.posts, 1)
        self.assertFalse(state_path.exists())
        self.assertEqual({p.name: p.read_bytes() for p in instance.root.iterdir()}, before)

    def test_changed_contract_cannot_bypass_uncertain_post(self):
        self.github.lost = True
        with self.assertRaises(worker.ReviewError):
            self.run_delivery()
        self.task.write_text("Changed setup")
        with self.assertRaisesRegex(worker.ReviewError, "existing_target_contract_changed"):
            self.run_delivery()
        self.assertEqual(self.github.posts, 1)

    def test_changed_head_after_post_retains_effect_and_stops(self):
        self.github.change_after_post = True
        with self.assertRaises(worker.Stale):
            self.run_delivery()
        self.assertEqual(self.github.posts, 1)
        delivery = next((self.project / ".local-review/github").glob("pr-*/*/delivery.json"))
        self.assertEqual(next(iter(json.loads(delivery.read_text())["publications"].values()))["state"], "confirmed")

    def test_changed_base_does_not_reuse_old_evidence(self):
        self.run_delivery()
        self.github.pr["base"]["sha"] = "d" * 40
        with self.assertRaisesRegex(worker.ReviewError, "existing_target_contract_changed"):
            self.run_delivery()
        self.assertEqual(self.github.posts, 4)

    def test_edited_comment_is_not_silently_replaced(self):
        self.run_delivery()
        self.github.items[0]["body"] += "edited"
        with self.assertRaisesRegex(worker.ReviewError, "readback_mismatch"):
            self.run_delivery()
        self.assertEqual(self.github.posts, 4)

    def test_four_roles_and_zero_repairs_are_enforced(self):
        self.spec["bounds"]["max_repairs"] = 1
        self.spec_path.write_text(json.dumps(self.spec))
        with self.assertRaisesRegex(worker.ReviewError, "four_roles_zero_repairs"):
            self.delivery()
        self.spec["bounds"]["max_repairs"] = 0
        self.spec["reviewers"].pop()
        self.spec_path.write_text(json.dumps(self.spec))
        with self.assertRaises(worker.ReviewError):
            self.delivery()

    def test_no_publish_permission_means_local_only(self):
        self.config["publish_comments"] = False
        self.config_path.write_text(json.dumps(self.config))
        self.assertEqual(self.run_delivery()["publication_status"], "reviewed")
        self.assertEqual(self.github.posts, 0)

    def test_comment_events_cannot_retrigger_review(self):
        raw = event("a" * 40)
        raw["event"] = "pull_request_comment"
        with self.assertRaises(worker.ReviewError):
            worker.read_event(json.dumps(raw), "example/repo")

    def test_private_output_and_no_unintended_mentions(self):
        self.run_delivery()
        self.assertEqual((self.project / ".local-review/github").stat().st_mode & 0o077, 0)
        self.assertNotIn("@someone", worker.plain("<script> @someone [click](url)"))


ENGINE = os.environ.get("LOCAL_REVIEW_ENGINE_DIR")

FAKE_LLM = r'''
import json, os, sys, time
from pathlib import Path
args = sys.argv[1:]
packet = json.loads(Path(args[args.index("--input-file") + 1]).read_text())
with open(os.environ["REVIEW_CALLS"], "a") as stream:
    stream.write(packet["role_id"] + "\n")
if os.environ.get("REVIEW_MODE") == "sleep":
    deadline = time.monotonic() + 15
    while not Path(os.environ["REVIEW_RELEASE"]).exists() and time.monotonic() < deadline:
        time.sleep(0.03)
data = {key: packet[key] for key in ("schema_version", "job_id", "round", "target_hash", "role_id")}
outcome = os.environ.get("REVIEW_MODE", "clear")
if outcome == "sleep": outcome = "clear"
data.update(outcome=outcome, summary="Synthetic provider fixture, not an AI judgment", findings=[], missing_context=[])
if outcome == "findings":
    data["findings"] = [{"id":"bug", "severity":"medium", "path":"sample.py", "line":1, "message":"Synthetic finding", "suggestion":"Synthetic suggestion"}]
if outcome == "blocked": data["missing_context"] = ["Synthetic missing requirement"]
print(json.dumps({"status":"success", "platform":"codex", "model":None, "requestedModel":"synthetic-model", "reasoning":"xhigh",
                  "attempts":1, "skipped":[], "data":data}))
'''

FAKE_GH = r'''
import json, os, sys
from pathlib import Path
if os.environ.get("REVIEW_GH_FAILURE"):
    sys.exit(1)  # Synthetic operational failure; no provider call.
path = Path(os.environ["REVIEW_GITHUB"])
state = json.loads(path.read_text())
args = sys.argv[1:]
endpoint = next(a for a in args if a == "user" or a.startswith("repos/"))
if endpoint == "user": result = {"login":"reviewer"}
elif "/pulls/" in endpoint: result = state["pr"]
elif "/issues/comments/" in endpoint:
    result = next(c for c in state["comments"] if c["id"] == int(endpoint.rsplit("/",1)[1]))
elif "POST" in args:
    body = json.load(sys.stdin)["body"]
    result = {"id":len(state["comments"])+1, "body":body, "user":{"login":"reviewer"}, "issue_url":"https://api.github.com/repos/example/repo/issues/7"}
    state["comments"].append(result)
    state["posts"] = state.get("posts", 0) + 1
    path.write_text(json.dumps(state))
    if os.environ.get("REVIEW_GH_LOST_POST"):
        sys.exit(1)  # Synthetic lost response after the recorded external effect.
else: result = [state["comments"]]
print(json.dumps(result))
'''


@unittest.skipUnless(ENGINE, "Set LOCAL_REVIEW_ENGINE_DIR to the installed local-review scripts for cross-package proof")
class CoreIntegrationTests(ReviewFixture, unittest.TestCase):
    # Exercise the full CLI/core/provider/effect path when the optional package is installed.
    def setUp(self):
        super().setUp()
        self.config["engine_dir"] = str(Path(ENGINE).resolve())
        self.spec = {"schema_version":1, "job_id":"synthetic-job", "read_paths":["README.md", "sample.py", "test_sample.py"],
            "editable_paths":["sample.py"], "reviewers":[{"id":r,"focus":"Synthetic boundary"} for r in sorted(worker.ROLES)],
            "executor":{"platform":"codex","model":"synthetic-model","reasoning":"xhigh"},
            "checks":[{"id":"unit","argv":[sys.executable,"-B","-m","unittest","test_sample.py"]}],
            "bounds":{"max_rounds":1,"max_repairs":0,"max_attempts":2,"call_timeout_seconds":5,"check_timeout_seconds":5,"job_timeout_seconds":60}}
        self.spec_path.write_text(json.dumps(self.spec))
        self.config_path.write_text(json.dumps(self.config))
        for args in (["init"], ["config","user.name","Synthetic test"], ["config","user.email","test@example.invalid"],
                     ["remote","add","origin","https://github.com/example/repo.git"]):
            worker.command(["git", *args], cwd=self.project)
        (self.project / "README.md").write_text("Synthetic full requirements: VALUE must be 2 after this change.\n")
        (self.project / "sample.py").write_text("VALUE = 1\n")
        (self.project / "test_sample.py").write_text("import unittest\nfrom sample import VALUE\nclass Test(unittest.TestCase):\n def test_value(self): self.assertEqual(VALUE, 2)\n")
        (self.project / ".gitignore").write_text(".local-review/\n")
        worker.command(["git","add","."], cwd=self.project)
        worker.command(["git","commit","-m","Synthetic base"], cwd=self.project)
        base = worker.command(["git","rev-parse","HEAD"], cwd=self.project)
        (self.project / "sample.py").write_text("VALUE = 2\n")
        worker.command(["git","add","sample.py"], cwd=self.project)
        worker.command(["git","commit","-m","Synthetic candidate"], cwd=self.project)
        self.head = worker.command(["git","rev-parse","HEAD"], cwd=self.project)
        self.github = FakeGitHub(self.head, base)
        self.github_path = self.root / "github.json"
        self.github_path.write_text(json.dumps({"pr":self.github.pr, "comments":[]}))
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for name, script in (("llm-call", FAKE_LLM), ("gh", FAKE_GH)):
            path = self.bin / name
            path.write_text(f"#!{sys.executable}\n" + script)
            path.chmod(0o700)
        self.calls = self.root / "calls.txt"
        self.environment = {**os.environ,"PATH":str(self.bin)+os.pathsep+os.environ["PATH"],
                            "REVIEW_GITHUB":str(self.github_path), "REVIEW_CALLS":str(self.calls), "REVIEW_MODE":"clear"}

    def cli(self, mode="clear", expected_exit=0):
        process = subprocess.run([sys.executable,"-B",str(DIRECTORY / "review_worker.py"),"--config",str(self.config_path)],
            input=json.dumps(event(self.head)), env={**self.environment,"REVIEW_MODE":mode}, capture_output=True, text=True, timeout=30)
        self.assertEqual(process.returncode, expected_exit, process.stderr + process.stdout)
        return json.loads(process.stdout)

    def test_cli_transient_github_failure_is_retryable(self):
        self.environment["REVIEW_GH_FAILURE"] = "1"
        result = self.cli(expected_exit=75)
        self.assertEqual(result["status"], "retryable")
        self.assertEqual(result["reason_code"], "command_failed")
        self.assertFalse(self.calls.exists())
        self.assertEqual(json.loads(self.github_path.read_text())["comments"], [])
        del self.environment["REVIEW_GH_FAILURE"]
        self.assertEqual(self.cli()["review_status"], "complete")
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)

    def test_cli_lost_post_response_reconciles_before_retry(self):
        self.environment["REVIEW_GH_LOST_POST"] = "1"
        self.assertEqual(self.cli(expected_exit=75)["status"], "retryable")
        self.assertEqual(json.loads(self.github_path.read_text())["posts"], 1)
        del self.environment["REVIEW_GH_LOST_POST"]
        self.assertEqual(self.cli()["review_status"], "complete")
        self.assertEqual(json.loads(self.github_path.read_text())["posts"], 4)
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)

    def test_cli_uncertain_absent_post_is_terminal_delivery(self):
        self.environment["REVIEW_GH_LOST_POST"] = "1"
        self.cli(expected_exit=75)
        remote = json.loads(self.github_path.read_text())
        remote["comments"] = []
        self.github_path.write_text(json.dumps(remote))
        del self.environment["REVIEW_GH_LOST_POST"]
        result = self.cli()
        self.assertEqual((result["status"], result["reason_code"]), ("blocked", "publication_uncertain"))
        self.assertEqual(json.loads(self.github_path.read_text())["posts"], 1)
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)

    def test_cli_core_busy_is_retryable_without_repeating_effects(self):
        self.cli()
        job = next((self.project / ".local-review/github").glob("pr-*/*/job"))
        fd = os.open(job / ".lock", os.O_RDWR)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.cli(expected_exit=75)
            self.assertEqual((result["status"], result["reason_code"]), ("retryable", "engine_busy"))
        finally:
            os.close(fd)
        self.assertEqual(self.cli()["review_status"], "complete")
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)
        self.assertEqual(len(json.loads(self.github_path.read_text())["comments"]), 4)

    def test_real_core_clear_and_duplicate_do_not_recall_models(self):
        self.assertEqual(self.cli()["review_status"], "complete")
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)
        self.assertEqual(len(json.loads(self.github_path.read_text())["comments"]), 4)
        self.assertEqual(self.cli()["review_status"], "complete")
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)
        self.assertEqual(len(json.loads(self.github_path.read_text())["comments"]), 4)
        self.assertEqual(worker.command(["git","rev-parse","HEAD"],cwd=self.project), self.head)

    def test_real_core_findings_are_not_delivery_failure(self):
        result = self.cli("findings")
        self.assertEqual((result["status"],result["review_status"]), ("blocked","exhausted"))
        self.assertEqual(len(json.loads(self.github_path.read_text())["comments"]), 4)
        self.cli("findings")
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)

    def test_real_core_missing_context_and_tampered_receipts(self):
        self.assertEqual(self.cli("blocked")["review_status"], "blocked")
        receipt = next((self.project / ".local-review/github").glob("pr-*/*/job/rounds/001/quality/accepted.json"))
        receipt.write_text("{}")
        self.assertEqual(self.cli()["status"], "blocked")
        self.assertEqual(len(self.calls.read_text().splitlines()), 4)
        self.assertEqual(len(json.loads(self.github_path.read_text())["comments"]), 4)

    def test_real_core_unavailable_models_never_publish(self):
        self.assertEqual(self.cli("unavailable")["status"], "blocked")
        self.assertEqual(len(json.loads(self.github_path.read_text())["comments"]), 0)
        calls = self.calls.read_text()
        self.cli("unavailable")
        self.assertEqual(self.calls.read_text(), calls)

    def test_incomplete_scope_blocks_before_model_or_publication(self):
        self.spec["read_paths"].remove("sample.py")
        self.spec["editable_paths"] = ["README.md"]
        self.spec_path.write_text(json.dumps(self.spec))
        self.assertEqual(self.cli()["status"], "blocked")
        self.assertFalse(self.calls.exists())
        self.assertEqual(json.loads(self.github_path.read_text())["comments"], [])

    def test_actual_runner_cancellation_keeps_child_lock_and_bounds(self):
        def cancel_when_model_starts():
            deadline = time.monotonic()+15
            while time.monotonic()<deadline:
                if self.calls.exists():
                    event_runner.CANCEL_SIGNAL["received"] = True
                    return
                time.sleep(0.03)
        release = self.root / "release"
        self.environment["REVIEW_RELEASE"] = str(release)
        self.addCleanup(release.touch)
        thread = threading.Thread(target=cancel_when_model_starts)
        event_runner.CANCEL_SIGNAL["received"] = False
        thread.start()
        try:
            with patch.object(event_runner, "CANCEL_GRACE_SECONDS", 0.1), self.assertRaises(event_runner.Cancelled):
                event_runner.run_handler_command([sys.executable,"-B",str(DIRECTORY / "review_worker.py"),"--config",str(self.config_path)],
                    cwd=self.project, env={**self.environment,"REVIEW_MODE":"sleep"}, stdin=json.dumps(event(self.head)), timeout=25)
        finally:
            thread.join(timeout=16)
            event_runner.CANCEL_SIGNAL["received"] = False
        self.assertEqual(json.loads(self.github_path.read_text())["comments"], [])
        result = self.cli(expected_exit=75)
        self.assertEqual((result["status"], result["reason_code"]), ("retryable", "engine_busy"), result)
        release.touch()
        job = next((self.project / ".local-review/github").glob("pr-*/*/job"))
        with (job / ".lock").open("rb") as lock:
            deadline = time.monotonic() + 5
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        self.fail("Interrupted provider retained its lock")
                    time.sleep(0.03)
        result = self.cli()
        self.assertEqual(result["review_status"], "complete", result)
        # Unreceipted interrupted work may retry, without resetting core counters.
        self.assertEqual(len(self.calls.read_text().splitlines()), 5)
        self.assertEqual(len(json.loads(self.github_path.read_text())["comments"]), 4)


if __name__ == "__main__":
    unittest.main()
