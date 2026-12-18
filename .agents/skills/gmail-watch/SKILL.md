---
name: gmail-watch
description: Operates the local Gmail incoming-mail detector. Use when configuring, installing, checking, or recovering Gmail polling and delivery.
---

# Gmail watcher

## Overview

This skill owns the reusable detector and delivery mechanics. The consuming project owns
mail retrieval, its isolated source guard, interpretation, capture, and checked outcomes.
Read [the monitor](../../../connectors/gmail/monitor.mjs) and [CLI](../../../connectors/gmail/cli.mjs)
when changing or recovering the runner. Deterministic code checks IDs, accounts, paging,
locks and receipts; agents judge untrusted message meaning inside the project boundary.

## When to use

Use for setup, health checks, detector changes, or delivery recovery. For interpreting or
capturing email, use the consuming project's mail skill. For composing or sending mail,
use that project's authorized communication workflow; this connector has no mail writes.

## Workflow

1. Inspect the exact project handler and existing `node bin/local-automation.mjs gmail status`.
   Keep account selection in private config. Confirm the connected Gmail account with
   `gmail doctor`; it performs a bounded ID read without seeding or revealing the address.
2. When setup is authorized, send the contract in the [operator guide](../../../docs/operator-guide.md#gmail-connector)
   to `gmail configure` on stdin. Replacing a config needs `configure --replace` and a
   watcher restart. State is bound to the complete config hash; replacement cannot reuse
   another configuration's seed. Keep credentials and message text out of config.
   For a distinct authorized source query, use `gmail --instance NAME COMMAND`.
   Named paths are `gmail/instances/NAME/`, with their own activation, state, health,
   logs and LaunchAgent label; default incoming-mail state is untouched. Optional
   trusted configuration `query` replaces the incoming-only filter, allowing Sent
   messages only in that opted-in instance. Interval bounds and Drafts/Spam/Trash
   exclusions still apply. Recheck full labels, account and native received time
   against this instance's activation before interpreting a body.
3. Run authorized `gmail seed` once. Activation is saved before the provider read; existing
   state cannot be reseeded. A failed initial proof leaves an `initializing` state and
   blocks operation: fix the underlying read failure, then use `gmail resume-seed`. It
   re-proves account and source while preserving activation; it cannot reset a ready seed.
   Arrivals during seeding are retained for the next poll; the project must reject internal dates before activation.
4. Run `gmail run` and inspect status. Search includes CC and alias deliveries and excludes
   Sent, Drafts, Spam and Trash. The project must recheck full-message labels and exact
   internal date before its isolated guard sees any body. Ordinary unchanged polls use no
   model calls. Each tick completely reads the current UTC day and one older day since
   activation, rotating forever; delayed indexing remains discoverable. Incomplete pages,
   more than 1,000 IDs per interval or admission exceeding 500 queued or 100,000 seen IDs
   fail visibly without advancing source cursors or marking unqueued IDs seen. Existing work is checked
   before admission so a full queue can drain. Do not prune IDs or shorten reconciliation
   to hide a bound failure.
5. Before authorized installation, prove fixtures and the consumer's approved live canary.
   Only for an explicitly requested replay, `gmail enqueue MESSAGE_ID` queues one exact
   ID; already seen IDs remain no-ops. Historical canary admission belongs to the project.
   `gmail install` starts the separate `org.localautomation.local-automation.gmail` LaunchAgent; check
   a later advancing heartbeat. The Mac must remain awake and logged in.
6. The static handler receives identity metadata on stdin and returns `complete`, `running`
   with a 64-character lowercase hex receipt, `busy`, or known `failed`. Terminal rejection
   uses `complete` plus a safe reason code and receipt so later messages can proceed.
   Running receipts are checked serially while new IDs keep queuing. Transport loss or
   invalid output leaves `uncertain` and blocks replay. When a saved running receipt
   exists, `gmail reconcile MESSAGE_ID` only rechecks that exact receipt; failed or busy
   checks preserve uncertainty and cannot start fresh work. Without a receipt, uncertainty
   remains blocked for project-owner investigation. Known fresh-invocation failure stops
   after three attempts. `gmail retry MESSAGE_ID` accepts only the exact exhausted failed ID, after checking its project outcome. Never clear state or
   receipts to force work through uncertainty. Completion receipts live beside state in
   its private receipts directory.
7. For code changes run `node --test tests/gmail*.test.mjs`, `npm run check`, and read the
   final diff. Report detector heartbeat, delivery receipt and project capture separately.
   Check the real capture evidence before claiming the email was filed.

## Common rationalizations

| Temptation | Correction |
|---|---|
| "Unread or Inbox is the incoming-mail filter." | Read status and archive location do not decide arrival; retain all delivered candidates. |
| "A rolling lookback is enough." | Delayed indexing can outlive it; retain rotating UTC-day reconciliation. |
| "Running means capture completed." | Reconcile the project's receipt and verify capture evidence. |
| "A reset will fix uncertainty." | It can duplicate effects; reconcile the exact event first. |

## Red flags

- A send/reply or label mutation tool, body text in logs, account addresses in public status.
- Advancing state after a partial read, pruning seen IDs, or installation before consumer proof.
- Historical enqueue without explicit authorization, or replay after an uncertain result.

## Verification

- [ ] Exact account, private paths, handler and project guard/capture boundaries checked.
- [ ] Doctor, activation race, delayed indexing, duplicates and bounded paging verified.
- [ ] Serial receipts, receipt-only reconciliation, seed resumption, queue drain and retries proved.
- [ ] Authorized installation has an advancing heartbeat and checked canary capture.
- [ ] Focused tests, full repository checks and final diff reviewed for code changes.
