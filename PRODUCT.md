# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Plain HTML, CSS, and JavaScript served by a dependency-free Node.js server inside this repository (`node bin/local-automation.mjs deck`). No build step, no external network requests. Chosen by the owner.

## Users

One person operating this runtime on a Mac. They open the deck for quick glances when curious ("is anything running? did that issue get picked up?") and close it again. It is not a wall screen.

## Product Purpose

Local Automation runs background connectors on a Mac for GitHub, WhatsApp, Slack, Gmail, Sheets and Drive comments. Configured project handlers can start visible Codex chats. The deck makes supported runtime activity visible: for each displayed project, what is being listened to, and right now, what is running, where, and for how long. Success is understanding that displayed state in a few seconds without reading logs or JSON.

## Positioning

The deck shows only Local Automation, organized by project and by the path an event takes (source, then runner, then the handler or Codex thread it lands in). It excludes general AI-session browsing, unrelated scheduled tasks, and app heartbeats.

## Operating Context

- Runtime files live under `~/Library/Application Support/Local Automation/<connector>/` with owner-only permissions; each connector also has a sanitized `status` command.
- Services run as macOS LaunchAgents, one per connector and one for the GitHub watchdog.
- The GitHub runner can run a configured number of jobs concurrently, but only one job per PR or issue across its rules; project deliveries run in detached workers.
- Project cards come from configured GitHub rules and monitored subscriptions.

## Capabilities and Constraints

- Read-only. The deck never starts, stops, retries, or edits anything.
- Allowed actions: links out to the GitHub issue or pull request, and copying a Codex thread ID.
- Never show message bodies, handler stdout or stderr, credentials, source-system chat identifiers, or issue titles; show rule names, repositories, numbers, authors, safe display labels, timing, and outcomes. A Codex thread ID may be copied from its button.
- Serve on the loopback interface only and reject other hosts.
- Must stay minimalist and easy to understand for someone who did not build the connectors.

## Evidence on Hand

Live data from this Mac's private runtime state. No synthetic data in the product; tests use fixtures.

## Product Principles

- Show the path, not the plumbing: source, then what runs, then where it lands.
- Now first: what is running and what is waiting outranks history.
- Plain words over internal rule names (say "AI reviews new pull request versions", not a rule ID).
- Calm when idle, unmistakable when something runs or breaks.
- Safe by construction: nothing private leaves the state files.
