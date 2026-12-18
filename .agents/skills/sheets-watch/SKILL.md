---
name: sheets-watch
description: Operates local Google Sheets polling. Use when configuring, installing, checking, or recovering a Sheets watcher.
---

# Sheets watcher

## Overview

This skill owns the local Sheets connector's setup, heartbeat, and delivery recovery.
The consuming project owns its agent, interpretation, publication, and checked outcome.

## When to use

- Configure or install a watcher for one exact spreadsheet tab.
- Check whether a Sheets poller is advancing or recover a failed delivery.
- Change the runtime's Sheets polling or delivery mechanics.

For editing spreadsheet contents, use the connected Sheets skill. For project page
quality or publication, use the consuming project's skill. Scheduled prompts belong
to `local-routine`; GitHub events belong to `github-runner`.

## Workflow

1. **Inspect the contract.** Read [config validation and event handling](../../../connectors/sheets/monitor.mjs)
   (`validateConfig`, `handleActive`) and [the CLI](../../../connectors/sheets/cli.mjs)
   before setup or recovery. Read the configured static project handler before
   authorizing effects. Never turn source cells into shell commands.
2. **Inspect live state.** From this repository run `node bin/local-automation.mjs sheets status`.
   Configuration, cursor state, sanitized watcher health, and private logs live in
   the Sheets folder under the user's Local Automation Application Support directory;
   `defaultSheetsPaths` owns the exact paths. Inspect status codes and the project's
   receipt before opening private source data. Keep one Mac enabled per project.
3. **Configure the exact source.** When setup is authorized, pass one validated JSON
   object on stdin to `node bin/local-automation.mjs sheets configure`; replacing an
   existing configuration requires `configure --replace`. Use the real spreadsheet
   and immutable tab IDs, selected headers, and a static handler argument array.
   Read [the connected reader](../../../connectors/sheets/client.mjs) for tab resolution
   and complete-read bounds. Do not copy credentials or private rows into documentation.
4. **Prove access and zero replay.** Run `node bin/local-automation.mjs sheets doctor`:
   it reads and validates the tab without seeding. For a new, authorized watcher,
   run `sheets seed`, then `sheets run` and `sheets status` through the same CLI.
   Initial seeding records current rows without generating historical events;
   an existing state file cannot be reseeded. Config changes cannot reuse its cursor.
5. **Prove the consumer, then install.** An unchanged poll uses no model calls.
   Verify a meaningful change, duplicate delivery, stale input, failure, and a checked
   project outcome before authorized `sheets install`. The LaunchAgent runs
   `sheets watch`; never start a second foreground watcher beside it. Verify a later
   `lastSuccessfulPollAt` and the separate watcher failure count after installation.
6. **Recover by exact event.** `sheets status` exposes only safe counts, timestamps,
   codes, and the active event ID. Check the project receipt and external effect
   before `sheets retry EXACT_EVENT_ID`; retry only accepts the active exhausted
   failed event. An uncertain delivery halts automatic replay and cannot use retry:
   reconcile it through the project owner first. Never clear receipts or reset state
   to force another attempt. A running delivery is not a completed project outcome.
7. **Verify runtime changes.** Run focused Sheets tests, `npm run check`, and inspect
   the diff. For operating work, report the observed heartbeat and consumer outcome
   separately; a successful poll or accepted delivery does not prove publication.

## Common rationalizations

| Temptation | Correction |
|---|---|
| "Seeding again will fix the queue." | Existing state is protected; inspect the failed event and project receipt. |
| "The handler returned running, so it worked." | Running means delivery continues; completion requires its checked outcome. |

## Red flags

- Source text in logs or command arguments, a second active Mac, or a changed source reusing state.
- Installation before consumer proof, heartbeat claims without a later timestamp, or retrying uncertainty.

## Verification

- [ ] Exact source, selected inputs, handler, and private runtime paths were checked.
- [ ] Doctor, zero-replay initialization when applicable, and unchanged polling were verified.
- [ ] The project's outcome and any uncertain effects were checked independently of delivery.
- [ ] An authorized installation has a later heartbeat and no unresolved watcher failure.
