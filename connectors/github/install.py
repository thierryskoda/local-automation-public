#!/usr/bin/env python3
"""Install GitHub Local Runner as a per-user macOS LaunchAgent."""

from __future__ import annotations

import argparse
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path


LABEL = "org.localautomation.github-local-runner"
WATCHDOG_LABEL = "org.localautomation.github-local-runner-watchdog"
ROOT = Path(__file__).resolve().parent
RUNNER = ROOT / "runner.py"
WATCHDOG = ROOT / "watchdog.py"
PLIST = Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
WATCHDOG_PLIST = (
    Path.home() / "Library" / "LaunchAgents" / f"{WATCHDOG_LABEL}.plist"
)
def default_state_directory() -> Path:
    override = os.environ.get("GITHUB_LOCAL_RUNNER_STATE_DIR")
    if override:
        return Path(override).expanduser()
    new_dir = (
        Path.home() / "Library" / "Application Support" / "Local Automation" / "github"
    )
    legacy_dir = (
        Path.home() / "Library" / "Application Support" / "GitHub Local Runner"
    )
    # A worker may create a folder under the new root before the runner state moves.
    # Keep using the populated legacy store until a new state.json really exists.
    if (legacy_dir / "state.json").is_file() and not (new_dir / "state.json").is_file():
        return legacy_dir
    if not new_dir.exists() and legacy_dir.exists():
        return legacy_dir
    return new_dir


STATE_DIRECTORY = default_state_directory()
ERROR_LOG = STATE_DIRECTORY / "last-error.log"
WATCHDOG_ERROR_LOG = STATE_DIRECTORY / "watchdog-error.log"
LAUNCHCTL = Path("/bin/launchctl")


class InstallError(RuntimeError):
    """A concise installation error safe to print to the terminal."""


def command_path(name: str) -> Path:
    value = shutil.which(name)
    if value is None:
        raise InstallError(f"Missing required command: {name}")
    return Path(value)


def launch_path() -> str:
    directories: list[str] = []
    for name in ("python3", "gh", "git", "codex", "node", "llm-call"):
        value = shutil.which(name)
        if value and str(Path(value).parent) not in directories:
            directories.append(str(Path(value).parent))
    for directory in ("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"):
        if directory not in directories:
            directories.append(directory)
    return ":".join(directories)


def job(config: Path) -> dict[str, object]:
    if not RUNNER.is_file():
        raise InstallError(f"Runner not found: {RUNNER}")
    if not config.is_file():
        raise InstallError(f"Config not found: {config}")
    return {
        "Label": LABEL,
        "ProgramArguments": [
            str(command_path("python3")),
            str(RUNNER),
            "--config",
            str(config),
            "run",
        ],
        "WorkingDirectory": str(ROOT),
        "EnvironmentVariables": {
            "GITHUB_LOCAL_RUNNER_ERROR_LOG": str(ERROR_LOG),
            "HOME": str(Path.home()),
            "PATH": launch_path(),
        },
        "RunAtLoad": True,
        "StartInterval": 60,
        "ProcessType": "Background",
        "StandardOutPath": "/dev/null",
        "StandardErrorPath": str(ERROR_LOG),
    }


def watchdog_job(config: Path) -> dict[str, object]:
    if not WATCHDOG.is_file():
        raise InstallError(f"Watchdog not found: {WATCHDOG}")
    if not config.is_file():
        raise InstallError(f"Config not found: {config}")
    return {
        "Label": WATCHDOG_LABEL,
        "ProgramArguments": [
            str(command_path("python3")),
            str(WATCHDOG),
            "--config",
            str(config),
            "check",
        ],
        "WorkingDirectory": str(ROOT),
        "EnvironmentVariables": {
            "HOME": str(Path.home()),
            "PATH": launch_path(),
        },
        "RunAtLoad": True,
        "StartInterval": 600,
        "ProcessType": "Background",
        "StandardOutPath": "/dev/null",
        "StandardErrorPath": str(WATCHDOG_ERROR_LOG),
    }


def run(command: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            command,
            text=True,
            capture_output=True,
            check=check,
            timeout=90,
        )
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "no diagnostic output").strip()
        raise InstallError(f"Command failed: {command[0]}\n{detail}") from exc
    except subprocess.TimeoutExpired as exc:
        raise InstallError(f"Command timed out: {command[0]}") from exc


def write_plist(path: Path, label: str, contents: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        "wb", dir=path.parent, prefix=f"{label}-", delete=False
    ) as temporary:
        temporary.write(contents)
        temporary.flush()
        os.fsync(temporary.fileno())
        temporary_path = Path(temporary.name)
    temporary_path.chmod(0o644)
    os.replace(temporary_path, path)


def completed_exit_code(details: str) -> int | None:
    if "state = running" in details:
        return None
    match = re.search(r"(?m)^\s*last exit code = (-?\d+)$", details)
    return int(match.group(1)) if match else None


def wait_for_first_run(service: str, error_log: Path = ERROR_LOG) -> None:
    deadline = time.monotonic() + 60
    consecutive_running_checks = 0
    while time.monotonic() < deadline:
        details = run([str(LAUNCHCTL), "print", service])
        if "state = running" in details.stdout:
            consecutive_running_checks += 1
            if consecutive_running_checks >= 3:
                return
            time.sleep(1)
            continue
        consecutive_running_checks = 0
        exit_code = completed_exit_code(details.stdout)
        if exit_code is None:
            time.sleep(1)
            continue
        if exit_code == 0:
            return
        run([str(LAUNCHCTL), "bootout", service], check=False)
        diagnostic = error_log.read_text(encoding="utf-8").strip() if error_log.exists() else ""
        suffix = f"\n{diagnostic}" if diagnostic else ""
        raise InstallError(f"The first scheduled run failed with exit code {exit_code}.{suffix}")
    run([str(LAUNCHCTL), "bootout", service], check=False)
    raise InstallError("The first scheduled run did not finish within 60 seconds.")


def install(config: Path) -> None:
    if sys.platform != "darwin" or not LAUNCHCTL.is_file():
        raise InstallError("Installation requires macOS launchd.")
    runner_command = [str(command_path("python3")), str(RUNNER), "--config", str(config)]
    run([*runner_command, "doctor"])
    seeded = run([*runner_command, "seed"])
    if seeded.stdout:
        print(seeded.stdout.strip())

    rendered = plistlib.dumps(job(config), fmt=plistlib.FMT_XML, sort_keys=True)
    watchdog_rendered = plistlib.dumps(
        watchdog_job(config), fmt=plistlib.FMT_XML, sort_keys=True
    )
    STATE_DIRECTORY.mkdir(parents=True, exist_ok=True)
    ERROR_LOG.write_text("", encoding="utf-8")
    ERROR_LOG.chmod(0o600)
    WATCHDOG_ERROR_LOG.write_text("", encoding="utf-8")
    WATCHDOG_ERROR_LOG.chmod(0o600)
    write_plist(PLIST, LABEL, rendered)
    write_plist(WATCHDOG_PLIST, WATCHDOG_LABEL, watchdog_rendered)
    domain = f"gui/{os.getuid()}"
    service = f"{domain}/{LABEL}"
    watchdog_service = f"{domain}/{WATCHDOG_LABEL}"
    run([str(LAUNCHCTL), "bootout", service], check=False)
    run([str(LAUNCHCTL), "bootstrap", domain, str(PLIST)])
    wait_for_first_run(service)
    run([str(LAUNCHCTL), "bootout", watchdog_service], check=False)
    run([str(LAUNCHCTL), "bootstrap", domain, str(WATCHDOG_PLIST)])
    wait_for_first_run(watchdog_service, WATCHDOG_ERROR_LOG)
    print(f"Installed and started {LABEL} and {WATCHDOG_LABEL}.")
    print(f"LaunchAgents: {PLIST} and {WATCHDOG_PLIST}")
    print(f"State: {STATE_DIRECTORY / 'state.json'}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=ROOT / "config.json")
    parser.add_argument("--dry-run", action="store_true")
    arguments = parser.parse_args()
    config = arguments.config.expanduser().resolve()
    try:
        rendered = plistlib.dumps(job(config), fmt=plistlib.FMT_XML, sort_keys=True)
        if arguments.dry_run:
            sys.stdout.buffer.write(rendered)
            return 0
        install(config)
    except (InstallError, OSError) as exc:
        print(f"github-local-runner install: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
