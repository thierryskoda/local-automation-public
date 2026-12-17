#!/usr/bin/env python3
"""Disposable project-owned fixture, NOT an installable worker or general reply parser.

Replays a recorded model judgment; exact structured replies exercise mechanical gates.
GitHub question publication is a local file. No network, agent, or live deletion runs here.
"""
import fcntl
import json
import os
from pathlib import Path
import sys


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w") as stream:
        os.chmod(temporary, 0o600)
        json.dump(value, stream)
    os.replace(temporary, path)


root = Path.cwd()
event = json.load(sys.stdin)
with (root / "project.lock").open("a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    state = json.loads((root / "project.json").read_text())
    result = {"status": "no_change"}
    if state["status"] == "stopped" or (root / "STOP").exists():
        state["status"] = "stopped"
    elif (event.get("repository") != state["repository"]
          or event.get("pull_request", {}).get("number") != state["number"]):
        result = {"status": "blocked"}
    elif event["pull_request"]["head_sha"] != state["head_sha"]:
        result = {"status": "needs_new_head"}
    elif state["status"] != "complete":
        if "question" not in state:
            analysis = json.loads((root / "analysis.json").read_text())
            choice = next(item for item in analysis["data"]["results"] if item["id"] == "retention-choice")
            assert choice["status"] == "needs_decision" and choice["question"]
            state["question"] = {"id": "retention-7", "body": choice["question"], "comment_id": 123}
            # Simulated publication, keyed by the stable project-owned question identity.
            write_json(root / "published-questions.json", [state["question"]])
        result = {"status": "needs_decision", "decision_url": "https://github.com/acme/widget/pull/7#issuecomment-123"}
        comment = event.get("comment", {})
        try:
            reply = json.loads(comment.get("body", ""))
        except json.JSONDecodeError:
            reply = None
        matches = (isinstance(reply, dict) and event.get("actor") == state["owner"]
                   and reply.get("question_id") == state["question"]["id"]
                   and reply.get("scope") == state["scope"]
                   and type(reply.get("days")) is int and reply["days"] in (7, 30))
        if matches:
            if not (root / "ALLOW_LOCAL_EDIT").exists():
                result = {"status": "blocked"}
            else:
                # Deterministic writer: only the approved numeric choice in this exact file.
                days = reply["days"]
                (root / "expiry.py").write_text(f"def expired(age_days):\n    return age_days >= {days}\n")
                state["status"] = "complete"
                state["applied_days"] = days
                result = {"status": "complete"}
    write_json(root / "project.json", state)
    print(json.dumps(result))
