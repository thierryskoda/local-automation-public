#!/usr/bin/env python3
"""Run one explicitly installed, read-only Cursor routine with launchd."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import plistlib
import re
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta
from pathlib import Path


LABEL_PREFIX = "org.localautomation.local-automation.routine."
STATE_ROOT = Path.home() / "Library/Application Support/Local Automation/routines"
LAUNCH_AGENTS = Path.home() / "Library/LaunchAgents"
USER_SANDBOX = Path.home() / ".cursor/sandbox.json"
ID = re.compile(r"^[a-z][a-z0-9-]{2,63}$")
MAX_OUTPUT = 256 * 1024


class RoutineError(Exception):
    pass


def private_directory(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.chmod(0o700)


def atomic_bytes(path: Path, data: bytes, private_parent: bool = True) -> None:
    if private_parent:
        private_directory(path.parent)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False) as item:
        temporary = Path(item.name)
        os.fchmod(item.fileno(), 0o600)
        item.write(data)
        item.flush()
        os.fsync(item.fileno())
    os.replace(temporary, path)


def read_json(path: Path) -> dict:
    try:
        info = path.lstat()
        if not path.is_file() or path.is_symlink() or info.st_mode & 0o077 or info.st_size > 64 * 1024:
            raise RoutineError("Unsafe routine configuration or state")
        value = json.loads(path.read_text())
        if not isinstance(value, dict):
            raise ValueError("Expected object")
        return value
    except (OSError, ValueError) as error:
        raise RoutineError(f"Cannot read private file: {path.name}") from error


def config_path(routine_id: str) -> Path:
    if not ID.fullmatch(routine_id):
        raise RoutineError("Invalid routine id")
    return STATE_ROOT / routine_id / "config.json"


def validate(raw: dict, *, installed: bool = False, check_paths: bool = True) -> dict:
    expected = {"id", "workspace", "prompt_file", "expected_account", "schedule", "timeout_seconds"}
    if installed:
        expected.add("prompt_sha256")
    if not isinstance(raw, dict) or set(raw) != expected or not isinstance(raw["id"], str) or not ID.fullmatch(raw["id"]):
        raise RoutineError("Invalid routine manifest fields or id")
    workspace = Path(raw["workspace"])
    prompt = Path(raw["prompt_file"])
    if not workspace.is_absolute() or not prompt.is_absolute():
        raise RoutineError("Workspace and prompt must be absolute paths")
    if not (prompt.resolve().is_relative_to(workspace.resolve()) if check_paths else prompt.is_relative_to(workspace)):
        raise RoutineError("Prompt must belong to the workspace")
    if check_paths:
        if not workspace.is_dir() or workspace.is_symlink() or not prompt.is_file() or prompt.is_symlink():
            raise RoutineError("Workspace and prompt must be existing, regular paths")
        if prompt.stat().st_size > 16 * 1024:
            raise RoutineError("Prompt is too large")
    if installed and (not isinstance(raw["prompt_sha256"], str) or
                      not re.fullmatch(r"[0-9a-f]{64}", raw["prompt_sha256"])):
        raise RoutineError("Installed prompt digest is missing or malformed")
    account = raw["expected_account"]
    if not isinstance(account, str) or not re.fullmatch(r"[^\s@]+@[^\s@]+", account):
        raise RoutineError("Expected Cursor account email is required")
    schedule = raw["schedule"]
    if not isinstance(schedule, dict) or set(schedule) != {"hour", "minute", "weekdays"}:
        raise RoutineError("Schedule requires hour, minute, and weekdays")
    hour, minute, weekdays = schedule["hour"], schedule["minute"], schedule["weekdays"]
    if type(hour) is not int or not 0 <= hour <= 23 or type(minute) is not int or not 0 <= minute <= 59:
        raise RoutineError("Invalid schedule time")
    if not isinstance(weekdays, list) or not weekdays or any(type(day) is not int or not 1 <= day <= 7 for day in weekdays) or len(set(weekdays)) != len(weekdays):
        raise RoutineError("Weekdays must be distinct ISO day numbers, 1 to 7")
    if type(raw["timeout_seconds"]) is not int or not 30 <= raw["timeout_seconds"] <= 1800:
        raise RoutineError("Timeout must be 30 to 1800 seconds")
    return raw


def agent_path() -> str:
    candidate = shutil.which("agent")
    if not candidate:
        raise RoutineError("Cursor CLI agent is missing")
    return str(Path(candidate).absolute())


def account_check(agent: str, expected: str) -> None:
    result = subprocess.run([agent, "status", "--format", "json"], capture_output=True, text=True, timeout=20)
    try:
        state = json.loads(result.stdout)
    except ValueError:
        state = {}
    actual = (state.get("userInfo") or {}).get("email")
    if result.returncode or state.get("isAuthenticated") is not True or not isinstance(actual, str) or actual.casefold() != expected.casefold():
        raise RoutineError("Cursor CLI is signed out or logged into a different account")


def sandbox_check(workspace: Path) -> None:
    # Ask mode describes intent; explicit sandbox policy narrows unattended reads.
    path = workspace / ".cursor/sandbox.json"
    if not path.is_file() or path.is_symlink():
        raise RoutineError("Project Cursor sandbox.json is required")
    try:
        settings = json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise RoutineError("Project Cursor sandbox.json is unreadable") from error
    if (not isinstance(settings, dict) or settings.get("type") != "workspace_readonly" or
            settings.get("readBoundary") != "workspace" or settings.get("additionalReadPaths") or
            settings.get("additionalReadonlyPaths")):
        raise RoutineError("Project Cursor sandbox must be workspace-readonly with workspace read boundary and no extra read paths")
    # Cursor unions user-level additionalReadonlyPaths with the project policy.
    if USER_SANDBOX.exists():
        if not USER_SANDBOX.is_file() or USER_SANDBOX.is_symlink():
            raise RoutineError("User Cursor sandbox file is unsafe")
        try:
            user_settings = json.loads(USER_SANDBOX.read_text())
        except (OSError, ValueError) as error:
            raise RoutineError("User Cursor sandbox is unreadable") from error
        if (not isinstance(user_settings, dict) or user_settings.get("additionalReadonlyPaths") or
                user_settings.get("additionalReadPaths")):
            raise RoutineError("User Cursor sandbox grants extra read paths")


def doctor(config: dict) -> dict:
    validate(config, installed="prompt_sha256" in config)
    sandbox_check(Path(config["workspace"]))
    agent = agent_path()
    account_check(agent, config["expected_account"])
    if "prompt_sha256" in config and hashlib.sha256(Path(config["prompt_file"]).read_bytes()).hexdigest() != config["prompt_sha256"]:
        raise RoutineError("Prompt changed after installation")
    return {"status": "ready", "id": config["id"], "agent": agent, "workspace": config["workspace"]}


def plist(config: dict, agent: str) -> bytes:
    routine_id = config["id"]
    schedule = config["schedule"]
    calendar = [{"Hour": schedule["hour"], "Minute": schedule["minute"], "Weekday": day % 7}
                for day in schedule["weekdays"]]
    return plistlib.dumps({
        "Label": LABEL_PREFIX + routine_id,
        "ProgramArguments": [sys.executable, str(Path(__file__).resolve()), "run", routine_id],
        "WorkingDirectory": config["workspace"],
        "EnvironmentVariables": {
            "HOME": str(Path.home()),
            "PATH": os.pathsep.join(dict.fromkeys([str(Path(agent).parent), str(Path(sys.executable).parent),
                                                  "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])),
        },
        "StartCalendarInterval": calendar,
        "ProcessType": "Background",
        "StandardOutPath": "/dev/null",
        "StandardErrorPath": str(STATE_ROOT / routine_id / "last-error.log"),
    })


def launchd_loaded(label: str) -> bool:
    result = subprocess.run(["/bin/launchctl", "print", f"gui/{os.getuid()}/{label}"],
                            capture_output=True, timeout=20)
    return result.returncode == 0


def install(manifest: Path) -> dict:
    if not manifest.is_file() or manifest.is_symlink():
        raise RoutineError("Manifest must be a regular file")
    config = validate(json.loads(manifest.read_text()))
    checked = doctor(config)
    config = {**config, "prompt_sha256": hashlib.sha256(Path(config["prompt_file"]).read_bytes()).hexdigest()}
    routine_id = config["id"]
    target = config_path(routine_id)
    plist_path = LAUNCH_AGENTS / f"{LABEL_PREFIX}{routine_id}.plist"
    installed_path = target.parent / "installation.json"
    label = LABEL_PREFIX + routine_id
    private_directory(target.parent)
    LAUNCH_AGENTS.mkdir(parents=True, exist_ok=True)
    previous = {path: path.read_bytes() if path.exists() else None for path in (target, plist_path, installed_path)}
    was_loaded = launchd_loaded(label)
    if was_loaded:
        stopped = subprocess.run(["/bin/launchctl", "bootout", f"gui/{os.getuid()}/{label}"],
                                 capture_output=True, timeout=20)
        if stopped.returncode or launchd_loaded(label):
            raise RoutineError("Could not stop the existing routine; its configuration was not changed")
    try:
        atomic_bytes(target, json.dumps(config, indent=2).encode() + b"\n")
        atomic_bytes(plist_path, plist(config, checked["agent"]), private_parent=False)
        result = subprocess.run(["/bin/launchctl", "bootstrap", f"gui/{os.getuid()}", str(plist_path)],
                                capture_output=True, timeout=20)
        if result.returncode or not launchd_loaded(label):
            raise RoutineError("launchd rejected the new routine")
        atomic_bytes(installed_path, json.dumps({"installed_at": datetime.now().astimezone().isoformat()}).encode() + b"\n")
    except (OSError, RoutineError, subprocess.TimeoutExpired) as error:
        if launchd_loaded(label):
            stopped = subprocess.run(["/bin/launchctl", "bootout", f"gui/{os.getuid()}/{label}"],
                                     capture_output=True, timeout=20)
            if stopped.returncode or launchd_loaded(label):
                raise RoutineError("New install failed and its LaunchAgent may still be loaded; configuration was kept") from error
        for path, contents in previous.items():
            if contents is None:
                path.unlink(missing_ok=True)
            else:
                atomic_bytes(path, contents, private_parent=path != plist_path)
        if was_loaded and previous[plist_path] is not None:
            restored = subprocess.run(["/bin/launchctl", "bootstrap", f"gui/{os.getuid()}", str(plist_path)],
                                      capture_output=True, timeout=20)
            if restored.returncode or not launchd_loaded(label):
                raise RoutineError("New install failed and the previous routine could not be restarted") from error
        raise RoutineError("New install failed; previous routine state restored") from error
    return {"status": "installed", "id": routine_id, "plist": str(plist_path)}


def last_due(config: dict, now: datetime) -> datetime:
    schedule = config["schedule"]
    for back in range(8):
        day = now.date() - timedelta(days=back)
        if day.isoweekday() not in schedule["weekdays"]:
            continue
        candidate = datetime(day.year, day.month, day.day, schedule["hour"], schedule["minute"]).astimezone()
        if candidate <= now:
            return candidate
    raise RoutineError("Cannot determine last scheduled time")


def status(routine_id: str) -> dict:
    config = validate(read_json(config_path(routine_id)), installed=True, check_paths=False)
    enabled = (LAUNCH_AGENTS / f"{LABEL_PREFIX}{routine_id}.plist").exists()
    try:
        prompt_changed = hashlib.sha256(Path(config["prompt_file"]).read_bytes()).hexdigest() != config["prompt_sha256"]
    except OSError:
        prompt_changed = True
    state_path = config_path(routine_id).parent / "last-run.json"
    try:
        receipt = read_json(state_path)
    except RoutineError:
        receipt = None
    try:
        installed = read_json(config_path(routine_id).parent / "installation.json")
        installed_at = datetime.fromisoformat(installed["installed_at"])
    except (RoutineError, KeyError, ValueError):
        installed_at = None
    due = last_due(config, datetime.now().astimezone())
    started = receipt.get("started_at") if receipt else None
    was_due_since_install = installed_at is None or due >= installed_at
    overdue = datetime.now().astimezone() >= due + timedelta(minutes=10)
    missed = enabled and overdue and was_due_since_install and (not started or datetime.fromisoformat(started) < due)
    if receipt and receipt.get("status") == "running":
        lock_path = config_path(routine_id).parent / "run.lock"
        if not lock_path.exists():
            return {"id": routine_id, "enabled": enabled, "prompt_changed": prompt_changed, "last_due": due.isoformat(), "missed": missed,
                    "last_run": {**receipt, "status": "interrupted"}}
        with lock_path.open("r") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                receipt = {**receipt, "status": "interrupted"}
            except BlockingIOError:
                pass
    return {"id": routine_id, "enabled": enabled, "prompt_changed": prompt_changed, "last_due": due.isoformat(), "missed": missed, "last_run": receipt}


def capture_agent(command: list[str], prompt: str, workspace: str, timeout_seconds: int) -> tuple[int, bytes, str]:
    proc = subprocess.Popen(command, cwd=workspace, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
    selector = selectors.DefaultSelector()
    output = bytearray()
    error_bytes = 0
    reason = "exited"
    deadline = time.monotonic() + timeout_seconds
    try:
        proc.stdin.write(prompt.encode())
        proc.stdin.close()
        selector.register(proc.stdout, selectors.EVENT_READ)
        selector.register(proc.stderr, selectors.EVENT_READ)
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                reason = "timeout"
                break
            for key, _ in selector.select(min(remaining, 0.25)):
                chunk = os.read(key.fileobj.fileno(), 64 * 1024)
                if not chunk:
                    selector.unregister(key.fileobj)
                    continue
                if key.fileobj is proc.stdout:
                    output.extend(chunk)
                    too_large = len(output) > MAX_OUTPUT
                else:
                    error_bytes += len(chunk)
                    too_large = error_bytes > 16 * 1024
                if too_large:
                    reason = "output-limit"
                    break
            if reason == "output-limit":
                break
        if reason == "exited":
            try:
                proc.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                reason = "timeout"
        if reason != "exited":
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
    finally:
        selector.close()
        proc.stdout.close()
        proc.stderr.close()
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
    return proc.returncode, bytes(output), reason


def run(routine_id: str) -> dict:
    config = validate(read_json(config_path(routine_id)), installed=True, check_paths=False)
    base = config_path(routine_id).parent
    private_directory(base)
    with (base / "run.lock").open("a+") as lock:
        os.fchmod(lock.fileno(), 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"status": "already-running", "id": routine_id}
        started = datetime.now().astimezone().isoformat()
        atomic_bytes(base / "last-run.json", json.dumps({"id": routine_id, "status": "running", "started_at": started}).encode() + b"\n")
        try:
            agent = agent_path()
            account_check(agent, config["expected_account"])
            workspace = Path(config["workspace"])
            if not workspace.is_dir() or workspace.is_symlink():
                raise RoutineError("Installed workspace path is no longer safe")
            sandbox_check(workspace)
            prompt_path = Path(config["prompt_file"])
            if not prompt_path.is_file() or prompt_path.is_symlink() or not prompt_path.resolve().is_relative_to(workspace.resolve()):
                raise RoutineError("Installed prompt path is no longer safe")
            prompt_bytes = prompt_path.read_bytes()
            if hashlib.sha256(prompt_bytes).hexdigest() != config["prompt_sha256"]:
                raise RoutineError("Prompt changed after installation")
            prompt = prompt_bytes.decode()
            command = [agent, "-p", "--mode", "ask", "--sandbox", "enabled", "--output-format", "json", "--trust",
                       "--workspace", config["workspace"]]
            node = shutil.which("node")
            if node is None:
                raise RoutineError("Node is required for durable session recording")
            command = [node, str(Path(__file__).resolve().parents[1] / "bin" / "local-automation.mjs"),
                       "sessions", "exec", "--owns-process-group", "cursor-routine", routine_id, config["workspace"], "--", *command]
            exit_code, stdout, exit_reason = capture_agent(command, prompt, config["workspace"], config["timeout_seconds"])
        except (RoutineError, OSError, subprocess.TimeoutExpired) as error:
            receipt = {"id": routine_id, "status": "blocked", "started_at": started,
                       "finished_at": datetime.now().astimezone().isoformat(),
                       "error": str(error) if isinstance(error, RoutineError) else type(error).__name__}
            atomic_bytes(base / "last-run.json", json.dumps(receipt).encode() + b"\n")
            return receipt
        result = None
        if exit_reason == "exited" and exit_code == 0:
            try:
                result = json.loads(stdout)
            except ValueError:
                pass
        succeeded = isinstance(result, dict) and result.get("type") == "result" and result.get("subtype") == "success" and result.get("is_error") is False
        outcome = "timeout" if exit_reason == "timeout" else "complete" if succeeded else "failed"
        if succeeded:
            atomic_bytes(base / "last-result.txt", str(result.get("result", "")).encode()[:MAX_OUTPUT])
        receipt = {
            "id": routine_id, "status": outcome, "started_at": started,
            "finished_at": datetime.now().astimezone().isoformat(),
            "exit_code": exit_code, "session_id": result.get("session_id") if succeeded else None,
            "result_path": str(base / "last-result.txt") if succeeded else None,
            "error": exit_reason if exit_reason != "exited" else "CLI failed; inspect authentication and permissions" if outcome == "failed" else None,
        }
        atomic_bytes(base / "last-run.json", json.dumps(receipt, indent=2).encode() + b"\n")
        return receipt


def disable(routine_id: str) -> dict:
    config_path(routine_id)
    label = LABEL_PREFIX + routine_id
    if launchd_loaded(label):
        stopped = subprocess.run(["/bin/launchctl", "bootout", f"gui/{os.getuid()}/{label}"],
                                 capture_output=True, timeout=20)
        if stopped.returncode or launchd_loaded(label):
            raise RoutineError("launchd did not stop the routine; plist was kept")
    (LAUNCH_AGENTS / f"{label}.plist").unlink(missing_ok=True)
    return {"status": "disabled", "id": routine_id}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("doctor", "install", "run", "status", "disable"))
    parser.add_argument("target")
    args = parser.parse_args()
    try:
        if args.action == "install":
            result = install(Path(args.target))
        elif args.action == "disable":
            result = disable(args.target)
        elif args.action == "status":
            result = status(args.target)
        else:
            config = validate(read_json(config_path(args.target)), installed=True,
                              check_paths=args.action == "doctor")
            result = doctor(config) if args.action == "doctor" else run(args.target)
        print(json.dumps(result, indent=2))
        return 0 if result.get("status") not in ("failed", "timeout", "blocked") else 1
    except (RoutineError, OSError, ValueError, subprocess.TimeoutExpired) as error:
        print(json.dumps({"status": "blocked", "message": str(error)}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
