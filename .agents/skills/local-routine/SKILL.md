---
name: local-routine
description: Install, verify, inspect, or disable one local read-only Cursor CLI routine scheduled by macOS launchd. Use for a reviewed project routine with an explicit manifest and account. Do not use for Cursor cloud Automations, event connectors, or write-capable agent workflows.
---

# Local routine

The runner is `routines/local_routine.py`. It runs only Cursor CLI `agent -p --mode ask` with a project-owned prompt sent on stdin. One LaunchAgent owns one routine. The project that owns the prompt also owns its permissions, evidence interpretation, and routine registry.

## Before install

1. Read the project's routine owner and existing schedule. Do not create a second active trigger.
2. Confirm the exact Cursor account with `agent status` in the macOS user context that will run the LaunchAgent. A sandboxed shell may report a false sign-out; do not change account based on that result alone.
3. Test the prompt manually in a safe workspace, with `--mode ask`, and check that the output is useful without writing or contacting anyone. A synthetic success alone does not prove project MCP access.
4. Put `.cursor/sandbox.json` in the project workspace with `type: "workspace_readonly"`, `readBoundary: "workspace"`, and no extra read paths; probe an inside file and an outside synthetic sentinel under `--sandbox enabled`. The runner requires this file and rejects user-level extra read paths, which Cursor unions into the project policy. `--mode ask` alone did not prevent shell commands or reads outside the workspace in the 2026-10-08 project trial because the global CLI sandbox was disabled.
5. Review the manifest's exact workspace, prompt file, account, time, and timeout. The current worker is **read-only only**; do not add `--force`, a shell command field, or external writes by changing a manifest. A write-capable worker needs its own authorization and review.

## Install and inspect

From the stable `local-automation` checkout after the worker review:

```bash
python3 routines/local_routine.py install /absolute/project/path/to/manifest.json
python3 routines/local_routine.py status routine-id
launchctl print gui/$(id -u)/org.localautomation.local-automation.routine.routine-id
```

The installer creates a private configuration and a separate `~/Library/LaunchAgents/org.localautomation.local-automation.routine.<id>.plist`. The manifest uses `id`, absolute `workspace`, absolute `prompt_file` inside that workspace, `expected_account`, `timeout_seconds`, and `schedule: {hour, minute, weekdays}` in the Mac's local time. Weekdays are ISO 1=Monday through 7=Sunday. The installed configuration pins the prompt's SHA-256 digest; a changed or missing prompt blocks the run and records that failure. Prompt and workspace changes need another end-to-end proof before the next unattended run.

The worker passes `--sandbox enabled` on every run and rechecks the project and user sandbox files. Cursor may retry a failed sandboxed command outside its sandbox after approval review, so this is a narrowing measure, **not a process-level confidentiality boundary**. Do not install a sensitive project routine unattended until the whole CLI process has a verified host-level restriction or the task's actual external reads and tool permissions have been explicitly reviewed. The current Mac's user Cursor sandbox has extra read paths, so this worker blocks installation there. Inspect the trace for indirect shell calls and approval rejections before any project installation.

`status` reads only the private receipt. The private `last-result.txt` is the actual CLI prose, not a machine-checked verdict. Treat a successful exit as **transport success**; verify the routine's own completion predicate before retiring its old host. The CLI's JSON `result` can include progress prose even when asked for exact output. A CLI session ID does not prove a visible desktop Scheduled item.

## Recovery

If the receipt is blocked, inspect `agent status` in the LaunchAgent's user context, the prompt path, CLI permissions, and the routine's own result. If a run was interrupted, reconcile its project-level effects before running it again. Do not treat an elapsed timer or a generated result file as proof that the work completed.

To stop future runs, use `python3 routines/local_routine.py disable routine-id`. This unloads and removes the LaunchAgent plist but preserves the private configuration and receipts for diagnosis. Reconcile the owning project's routine registry after the live scheduler change.
