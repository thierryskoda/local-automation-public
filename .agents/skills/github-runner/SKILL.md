---
name: github-runner
description: Operates this repository's local GitHub event runner, including pausing and resuming flows, rules, queue, watchdog, and LaunchAgent. Use when switching a GitHub flow on or off, adding a generic rule, choosing its working directory, installing the runner, or recovering a failed job. Use the consuming project's skill for a handler's review, repair, mention, or publication policy.
---

# GitHub runner

## Overview

The GitHub runner polls configured repositories and launches static local handler commands. This skill owns the shared rule and delivery procedure. A handler's own skill owns what its worker may read, decide, or write.

## When to use

- Add or change a GitHub event rule, its scheduling, or its handler placement.
- Pause or resume one GitHub event flow without replaying activity from the pause.
- Inspect or recover the runner queue, watchdog, installation, or heartbeat.

For generic mentions use `github-mentions`; for a project Codex job use the consuming project's skill and the shared `agents/chat.mjs` launcher. Apply this skill to shared runner mechanics when a handler task also changes its rule.

## Workflow

For the optional shared `review_worker.py`, read [review-worker.md](review-worker.md)
before setup, manual execution or recovery. It calls the existing `local-review`
package; project-specific review policy stays with the receiving project.

1. **Find the owner.** Read `AGENTS.md` and the operator guide's section on where new automation belongs (`docs/operator-guide.md`). Put polling, identity, cursor, queue, and worker boundaries here; put project-specific coding decisions in that project's repository. Read `connectors/github/config.example.json`, the relevant rule validation in `connectors/github/runner.py`, and the target handler before choosing fields. Treat the example as the public contract, not a live configuration.
2. **Inspect current state.** Check the checkout and the relevant diff. For an authorized local configuration or recovery task, inspect runner `status`, watchdog `status`, the installed config path, and the exact job or rule before changing it. Do not read or edit ignored `connectors/github/config.json` for an ordinary code change. Keep credentials and GitHub-authored text out of commands, state, and logs.
3. **Design one rule.** Use an exact event, repository, actor or author filters where required, and a static argument array with only supported placeholders. Choose settle, coalescing, draft, priority, parallelism, and supersession fields from the actual schema and handler semantics. Keep side-effecting handlers idempotent; a handler sharing a checkout with parallel jobs must hold its own lock. Never use a shell or interpolate source text into a command.
4. **Choose location separately from presentation.** Set the command to the worker's actual absolute path. Set `working_directory` to the project root for a project rule when the worker does not require another current directory; otherwise use its required directory and explain the deck card it will create. Check `deck/snapshot.mjs` for the current grouping and normalized-name collision behavior. Organization-wide `OWNER/*` rules currently have no deck card, so do not claim deck visibility for them.
5. **Prove the proposed change.** Run focused tests, then `npm run check`, and inspect the diff. Before an authorized live configuration or activation, run `github doctor` against the proposed config, inspect existing runner state, and use `seed` only for a deliberate zero-replay initialization. Never reseed an active queue to repair a failure. After installation or reload, prove the heartbeat advances and, for a visible project rule, inspect the deck or `collectSnapshot()` for its card.
6. **Recover by exact identity.** Use `github status` to identify a terminally failed job, inspect its cause and any handler receipt or external effect, then use `github retry EXACT_JOB_ID` only when replay is safe. Preserve uncertain receipts and state. The watchdog records unhealthy runner state; inspect job outcomes before deciding whether a handler failed or succeeded.
7. **Pause a flow.** Use `github flows` to identify its rule names, then `github pause RULE_NAME` or `github resume RULE_NAME`. A coalesced flow switches as a unit. Pause discards queued work but lets a running handler finish. Polling continues and skipped event IDs are retained, so resume does not replay activity from the pause. Verify `github flows` and `github status` after switching.

The CLI entry point is `node bin/local-automation.mjs github <operation>`. For non-default config paths, pass the absolute `--config` path. Live `seed`, `run`, installation, and reload require the task to authorize those actions explicitly.

## Common rationalizations

| Rationalization | Reality |
|---|---|
| “The worker script lives here, so its deck card belongs here.” | Code location and `working_directory` are separate; verify the process's directory requirement and project card. |
| “A failed job can just be retried.” | Delivery is at least once. Inspect the exact job and handler effects before replay. |
| “Seeding will clear a stuck queue.” | Seeding sets event baselines. Diagnose the queue and retry only a safe exact job. |

## Red flags

- A command contains a shell string or GitHub-authored content.
- A new rule changes another handler's queue or cursor without review.
- A deck card is inferred from the script path rather than the configured working directory.
- A live action or exact-job retry runs before state and effect review.

## Verification

- [ ] The proposed rule passes `github doctor` when live configuration is in scope, and `npm run check` passes for code or example changes.
- [ ] The command path, working directory, filters, event, placeholders, and handler policy were checked against code and the public example.
- [ ] Any authorized installation has an advancing runner heartbeat and the expected deck grouping where the deck supports it.
- [ ] Any retry used one inspected failed job ID and reconciled possible handler effects first.
