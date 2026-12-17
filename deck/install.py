#!/usr/bin/env python3
"""Manage the deck's per-user macOS login service."""

import argparse
import os
import plistlib
import shutil
import subprocess
from pathlib import Path


LABEL = "org.localautomation.local-automation.deck"
ROOT = Path(__file__).resolve().parent.parent
PLIST = Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
LOG_DIR = Path.home() / "Library" / "Application Support" / "Local Automation" / "deck"
DOMAIN = f"gui/{os.getuid()}"


def launchctl(*args):
    return subprocess.run(["/bin/launchctl", *args], capture_output=True, text=True)


def installed():
    return launchctl("print", f"{DOMAIN}/{LABEL}").returncode == 0


def install():
    node = shutil.which("node")
    if not node:
        raise SystemExit("Node.js is not on PATH.")
    if installed() or PLIST.exists():
        raise SystemExit(f"Deck service already exists. Remove it first: python3 deck/install.py uninstall")
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    LOG_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(LOG_DIR, 0o700)
    log = LOG_DIR / "server.log"
    log.touch(mode=0o600, exist_ok=True)
    os.chmod(log, 0o600)
    job = {
        "Label": LABEL,
        "ProgramArguments": [node, str(ROOT / "bin" / "local-automation.mjs"), "deck", "--no-open"],
        "WorkingDirectory": str(ROOT),
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 30,
        "StandardOutPath": str(log),
        "StandardErrorPath": str(log),
    }
    PLIST.write_bytes(plistlib.dumps(job))
    os.chmod(PLIST, 0o600)
    result = launchctl("bootstrap", DOMAIN, str(PLIST))
    if result.returncode:
        PLIST.unlink()
        raise SystemExit(result.stderr.strip() or "Could not start the deck service.")
    print("Deck service installed. Open http://127.0.0.1:7787/")


def uninstall():
    if installed():
        result = launchctl("bootout", f"{DOMAIN}/{LABEL}")
        if result.returncode:
            raise SystemExit(result.stderr.strip() or "Could not stop the deck service.")
    PLIST.unlink(missing_ok=True)
    print("Deck service removed.")


def status():
    result = launchctl("print", f"{DOMAIN}/{LABEL}")
    if result.returncode:
        print("not installed")
    elif "state = running" in result.stdout:
        print("running")
    else:
        print("installed; launchd is restarting it")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "status", "uninstall"))
    action = parser.parse_args().action
    {"install": install, "status": status, "uninstall": uninstall}[action]()
