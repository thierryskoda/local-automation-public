import importlib.util
import hashlib
import json
import os
import plistlib
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("local_routine", Path(__file__).resolve().parents[2] / "routines" / "local_routine.py")
routine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routine)


class LocalRoutineTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        home_patch = patch.dict(os.environ, {"HOME": str(self.root)})
        home_patch.start()
        self.addCleanup(home_patch.stop)
        old_user_sandbox = routine.USER_SANDBOX
        routine.USER_SANDBOX = self.root / "user-sandbox.json"
        self.addCleanup(setattr, routine, "USER_SANDBOX", old_user_sandbox)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        (self.workspace / ".cursor").mkdir()
        (self.workspace / ".cursor/sandbox.json").write_text(
            json.dumps({"type": "workspace_readonly", "readBoundary": "workspace"}))
        self.prompt = self.workspace / "prompt.txt"
        self.prompt.write_text("Synthetic input only.")
        self.config = {
            "id": "synthetic-read",
            "workspace": str(self.workspace),
            "prompt_file": str(self.prompt),
            "expected_account": "test@example.com",
            "schedule": {"hour": 9, "minute": 15, "weekdays": [1, 2, 3, 4, 5]},
            "timeout_seconds": 30,
        }
        self.installed = {**self.config, "prompt_sha256": hashlib.sha256(self.prompt.read_bytes()).hexdigest()}

    def test_manifest_rejects_unsafe_shape(self):
        self.assertEqual(routine.validate(self.config), self.config)
        bad = {**self.config, "command": ["/bin/sh", "-c", "anything"]}
        with self.assertRaises(routine.RoutineError):
            routine.validate(bad)
        bad = {**self.config, "schedule": {"hour": 25, "minute": 15, "weekdays": [1]}}
        with self.assertRaises(routine.RoutineError):
            routine.validate(bad)
        bad = {**self.config, "prompt_file": str(self.root / "outside.txt")}
        with self.assertRaises(routine.RoutineError):
            routine.validate(bad)

    def test_plist_uses_launchd_calendar_and_static_argv(self):
        job = plistlib.loads(routine.plist(self.config, "/Users/example/.local/bin/agent"))
        self.assertEqual(job["ProgramArguments"][2:], ["run", "synthetic-read"])
        self.assertEqual(job["StartCalendarInterval"][0], {"Hour": 9, "Minute": 15, "Weekday": 1})
        self.assertNotIn("Shell", job)
        self.assertNotIn("prompt.txt", json.dumps(job))
        self.assertIn("/Users/example/.local/bin", job["EnvironmentVariables"]["PATH"].split(os.pathsep))

    def test_run_keeps_prompt_out_of_argv_and_saves_private_receipt(self):
        fake = self.root / "agent"
        fake.write_text(
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            "if sys.argv[1:] == ['status','--format','json']:\n"
            " print(json.dumps({'isAuthenticated':True,'userInfo':{'email':'test@example.com'}}))\n"
            "else:\n"
            " assert 'Synthetic input only.' not in ' '.join(sys.argv)\n"
            " assert '--sandbox' in sys.argv and sys.argv[sys.argv.index('--sandbox')+1] == 'enabled'\n"
            " assert sys.stdin.read() == 'Synthetic input only.'\n"
            " print(json.dumps({'type':'result','subtype':'success','is_error':False,"
            "'result':'Synthetic result','session_id':'fixture-session'}))\n"
        )
        fake.chmod(0o700)
        state_root = self.root / "state"
        config_path = state_root / self.config["id"] / "config.json"
        routine.atomic_bytes(config_path, json.dumps(self.installed).encode())
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "agent_path", return_value=str(fake)):
            result = routine.run(self.config["id"])
            observed = routine.status(self.config["id"])
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["session_id"], "fixture-session")
        self.assertEqual((state_root / "synthetic-read" / "last-result.txt").read_text(), "Synthetic result")
        self.assertEqual(observed["last_run"]["status"], "complete")
        self.assertEqual(config_path.stat().st_mode & 0o077, 0)

    def test_account_mismatch_blocks_before_agent_run(self):
        fake = self.root / "agent"
        fake.write_text("#!/usr/bin/env python3\nimport json\nprint(json.dumps({'isAuthenticated':True,'userInfo':{'email':'othertest@example.com'}}))\n")
        fake.chmod(0o700)
        state_root = self.root / "state"
        routine.atomic_bytes(state_root / "synthetic-read" / "config.json", json.dumps(self.installed).encode())
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "agent_path", return_value=str(fake)):
            result = routine.run("synthetic-read")
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(json.loads((state_root / "synthetic-read" / "last-run.json").read_text())["status"], "blocked")

    def test_missing_workspace_sandbox_blocks_and_records_run(self):
        state_root = self.root / "state"
        routine.atomic_bytes(state_root / "synthetic-read" / "config.json", json.dumps(self.installed).encode())
        (self.workspace / ".cursor/sandbox.json").unlink()
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "agent_path", return_value="/bin/agent"), \
             patch.object(routine, "account_check"):
            with self.assertRaises(routine.RoutineError):
                routine.doctor(self.installed)
            result = routine.run("synthetic-read")
        self.assertEqual(result["status"], "blocked")
        self.assertIn("sandbox.json", result["error"])

    def test_extra_sandbox_read_path_is_rejected(self):
        (self.workspace / ".cursor/sandbox.json").write_text(json.dumps({
            "type": "workspace_readonly", "readBoundary": "workspace",
            "additionalReadPaths": ["/Users/example/.config"]}))
        with self.assertRaises(routine.RoutineError):
            routine.sandbox_check(self.workspace)

    def test_user_sandbox_extra_read_path_is_rejected(self):
        routine.USER_SANDBOX.write_text(json.dumps({"additionalReadonlyPaths": ["/Users/example/.config"]}))
        with self.assertRaises(routine.RoutineError):
            routine.sandbox_check(self.workspace)

    def test_new_install_has_no_missed_run_before_install_time(self):
        state_root = self.root / "state"
        routine.atomic_bytes(state_root / "synthetic-read" / "config.json", json.dumps(self.installed).encode())
        routine.atomic_bytes(state_root / "synthetic-read" / "installation.json",
                             json.dumps({"installed_at": "2099-01-01T00:00:00+00:00"}).encode())
        with patch.object(routine, "STATE_ROOT", state_root):
            observed = routine.status("synthetic-read")
        self.assertFalse(observed["missed"])

    def test_disabled_routine_does_not_become_missed(self):
        state_root = self.root / "state"
        routine.atomic_bytes(state_root / "synthetic-read" / "config.json", json.dumps(self.installed).encode())
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "LAUNCH_AGENTS", self.root / "LaunchAgents"):
            observed = routine.status("synthetic-read")
        self.assertFalse(observed["enabled"])
        self.assertFalse(observed["missed"])

    def test_changed_prompt_blocks_run_and_is_visible_in_status(self):
        state_root = self.root / "state"
        routine.atomic_bytes(state_root / "synthetic-read" / "config.json", json.dumps(self.installed).encode())
        self.prompt.write_text("Different instructions")
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "agent_path", return_value="/bin/agent"), \
             patch.object(routine, "account_check"):
            result = routine.run("synthetic-read")
            observed = routine.status("synthetic-read")
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(result["error"], "Prompt changed after installation")
        self.assertTrue(observed["prompt_changed"])
        self.assertEqual(observed["last_run"]["status"], "blocked")

    def test_missing_prompt_keeps_status_readable_and_records_blocked_run(self):
        state_root = self.root / "state"
        routine.atomic_bytes(state_root / "synthetic-read" / "config.json", json.dumps(self.installed).encode())
        self.prompt.unlink()
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "agent_path", return_value="/bin/agent"), \
             patch.object(routine, "account_check"):
            result = routine.run("synthetic-read")
            observed = routine.status("synthetic-read")
        self.assertEqual(result["status"], "blocked")
        self.assertTrue(observed["prompt_changed"])
        self.assertEqual(observed["last_run"]["status"], "blocked")

    def test_prompt_retargeted_outside_workspace_records_blocked_run(self):
        state_root = self.root / "state"
        routine.atomic_bytes(state_root / "synthetic-read" / "config.json", json.dumps(self.installed).encode())
        outside = self.root / "outside.txt"
        outside.write_text("Other data")
        self.prompt.unlink()
        self.prompt.symlink_to(outside)
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "agent_path", return_value="/bin/agent"), \
             patch.object(routine, "account_check"):
            result = routine.run("synthetic-read")
            observed = routine.status("synthetic-read")
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(observed["last_run"]["status"], "blocked")

    def test_spawn_failure_is_recorded(self):
        state_root = self.root / "state"
        routine.atomic_bytes(state_root / "synthetic-read" / "config.json", json.dumps(self.installed).encode())
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "agent_path", return_value="/bin/agent"), \
             patch.object(routine, "account_check"), patch.object(routine, "capture_agent", side_effect=OSError("private")):
            result = routine.run("synthetic-read")
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(json.loads((state_root / "synthetic-read" / "last-run.json").read_text())["status"], "blocked")
        self.assertNotIn("private", json.dumps(result))

    def test_disable_keeps_plist_when_bootout_fails(self):
        agents = self.root / "LaunchAgents"
        agents.mkdir()
        plist = agents / f"{routine.LABEL_PREFIX}synthetic-read.plist"
        plist.write_text("existing")
        with patch.object(routine, "LAUNCH_AGENTS", agents), patch.object(routine, "launchd_loaded", return_value=True), \
             patch.object(routine.subprocess, "run", return_value=SimpleNamespace(returncode=1)):
            with self.assertRaises(routine.RoutineError):
                routine.disable("synthetic-read")
        self.assertEqual(plist.read_text(), "existing")

    def test_failed_update_restores_previous_config_and_plist(self):
        state_root = self.root / "state"
        agents = self.root / "LaunchAgents"
        agents.mkdir()
        config_path = state_root / "synthetic-read" / "config.json"
        plist_path = agents / f"{routine.LABEL_PREFIX}synthetic-read.plist"
        routine.atomic_bytes(config_path, b"old config")
        plist_path.write_bytes(b"old plist")
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps(self.config))
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "LAUNCH_AGENTS", agents), \
             patch.object(routine, "doctor", return_value={"agent": "/bin/agent"}), \
             patch.object(routine, "launchd_loaded", side_effect=[True, False, False, True]), \
             patch.object(routine.subprocess, "run", side_effect=[
                 SimpleNamespace(returncode=0), SimpleNamespace(returncode=1), SimpleNamespace(returncode=0)]):
            with self.assertRaises(routine.RoutineError):
                routine.install(manifest)
        self.assertEqual(config_path.read_bytes(), b"old config")
        self.assertEqual(plist_path.read_bytes(), b"old plist")

    def test_process_deadline_applies_after_output_streams_close(self):
        start = time.monotonic()
        exit_code, output, reason = routine.capture_agent(
            [sys.executable, "-c", "import os,time;os.close(1);os.close(2);time.sleep(10)"],
            "", str(self.workspace), 1)
        self.assertEqual(reason, "timeout")
        self.assertNotEqual(exit_code, 0)
        self.assertEqual(output, b"")
        self.assertLess(time.monotonic() - start, 3)

    def test_failed_install_receipt_unloads_new_job_before_restoring_old(self):
        state_root = self.root / "state"
        agents = self.root / "LaunchAgents"
        agents.mkdir()
        config_path = state_root / "synthetic-read" / "config.json"
        plist_path = agents / f"{routine.LABEL_PREFIX}synthetic-read.plist"
        routine.atomic_bytes(config_path, b"old config")
        plist_path.write_bytes(b"old plist")
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps(self.config))
        real_atomic = routine.atomic_bytes
        def fail_install_receipt(path, data, private_parent=True):
            if path.name == "installation.json":
                raise OSError("disk full")
            return real_atomic(path, data, private_parent)
        with patch.object(routine, "STATE_ROOT", state_root), patch.object(routine, "LAUNCH_AGENTS", agents), \
             patch.object(routine, "doctor", return_value={"agent": "/bin/agent"}), \
             patch.object(routine, "launchd_loaded", side_effect=[True, False, True, True, False, True]), \
             patch.object(routine, "atomic_bytes", side_effect=fail_install_receipt), \
             patch.object(routine.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as launched:
            with self.assertRaises(routine.RoutineError):
                routine.install(manifest)
        self.assertEqual(config_path.read_bytes(), b"old config")
        self.assertEqual(plist_path.read_bytes(), b"old plist")
        self.assertEqual(sum("bootout" in call.args[0] for call in launched.call_args_list), 2)


if __name__ == "__main__":
    unittest.main()
