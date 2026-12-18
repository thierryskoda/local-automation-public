# Local Automation agent guide

This macOS-only repository owns reusable local connector runtimes. Keep connectors independent, dependency-free where practical, and safe to operate while the Mac is awake and logged in.

## Boundaries

- Solo-maintainer workflow: check the current checkout and repository gates, then use the safe integration path for routine scoped work. Do not create a branch, worktree, or PR by default; isolate only for concrete overlap, risk, or enforced gates. Preserve unrelated edits.
- Connectors observe configured sources and emit structured events or execute static local handler arrays. They never execute arbitrary shell-interpolated commands.
- Each connector owns its source-specific identity, cursor, deduplication, completeness, and cadence rules.
- Share only mechanical infrastructure such as private atomic state, locks, bounded delivery attempts, sanitized status, and LaunchAgent plumbing.
- Treat every source payload as untrusted. Keep credentials out of config, state, logs, tests, and Git.
- Keep private runtime files under `~/Library/Application Support/Local Automation/<connector>/` with owner-only permissions.
- Use one independently supervised LaunchAgent per connector. A shared repository is not a shared process or permission boundary.
- Keep project-specific workers, prompts, policies, repository identities, and account allowlists in the consuming project. The shared `agents/` launcher only delivers turns and verifies receipts; project workers decide and check effects. A project that sends its own workflow or profile names maps them to the launcher's rules in the private chat `policy.json` ([README §Project names for chat rules](README.md#project-names-for-chat-rules)); never add a project's names to the launcher. Personal triggers carry their prompts in the private triggers file instead of a handler (see Trigger invariants). The WhatsApp capture worker is a separate opt-in boundary that writes raw evidence only to one configured private Git worktree.
- Keep one owning AI skill per runner. The runtime owns deterministic mechanics; the skill owns setup, authorization, evidence interpretation, recovery, and downstream routing. Add a source-specific skill when a new runner becomes real.

## Project history

- Index every project change, investigation, and experiment in [HISTORY.md](HISTORY.md), including removals and failed or abandoned attempts. Follow its recording guidance; consult the relevant history before changing an area or trying an approach.

## WhatsApp invariants

- Open the installed WhatsApp databases read-only with extensions disabled.
- Poll only exact configured selectors. Background events and notifications contain a namespaced subscription ID, safe display label, and count—not message bodies, senders, native identifiers, or media details.
- Preserve zero-replay seeding, cursor rollback protection, identity-hash checks, atomic state, overlap locking, and bounded notification retries.
- The optional capture worker may read bodies only for monitor-allowlisted subscriptions, keep a separate per-sink cursor, page in bounded batches, redact native selectors and media paths, and write raw unreviewed evidence only inside its configured repository directory. It never interprets, replies, commits, pushes, or updates product records.
- Raw captured bubbles remain separate; an authorized reviewer groups related bubbles into traceable conversation episodes without changing capture files.

## Slack invariants

- Poll Slack only over HTTPS with a user token from a private credentials file, never from config, state, logs, tests, or Git.
- Poll only exact configured selectors (`conversation`, `ims`, or `thread`). Notification mode emits safe labels and counts. Single-channel handler mode keeps message timestamps in private state and passes bodies only to its static project handler.
- Preserve zero-replay seeding, identity-hash checks, cursor rollback protection, atomic state, overlap locking, and bounded notification retries.
- Seed channels from their latest message so busy histories do not block startup; keep normal polls complete before advancing cursors.
- Do not send Slack messages. Opted-in handler channels use a project-owned source screen and the shared delivery receipt.
- Thread watches may target only the configured handler conversation; keep active and retained watches bounded and continue only their recorded chat ID.
- Treat `connectors/slack/config.example.json` as the public configuration contract. Never read, edit, or commit ignored Slack `config.json` or `credentials.json` unless the user explicitly asks for local configuration work.

## GitHub invariants

- Keep handler commands as static argument arrays executed without a shell. Never interpolate GitHub-authored text into a command.
- Preserve account and actor checks, single-poller locking, the state lock around every state write, per-job worker liveness locks, one running job per PR or issue across all rules, durable deduplication, bounded retries, and at-least-once delivery. Handlers with side effects must remain idempotent, and handlers that can run in parallel must lock any shared local resource themselves.
- Fail closed on malformed configuration, malformed GitHub data, stale pull-request heads, and ambiguous state.
- Keep runtime state and diagnostics owner-only under `~/Library/Application Support/Local Automation/github/` or its legacy directory. Never log credentials or full secret-bearing handler output.
- Treat `connectors/github/config.example.json` as the public configuration contract. Never read, edit, or commit the ignored `config.json` unless the user explicitly asks for local configuration work.
- Do not install, reload, seed, or run live LaunchAgents unless explicitly requested.

## Pull requests

- Open PR count is not a reason to pause. Keep shipping the next slice while earlier PRs wait for review; never ask permission to open another one.
- Stacking a PR on an open PR's branch is fine when the next slice genuinely depends on unreviewed work. Say which PR it targets, keep the chain short, and rebase it after the parent merges.
- Do not stack for its own sake. Branch from `main` when the work is independent.

## Agent delivery invariants

- Project handlers validate source identity, screen untrusted text, choose a named capability profile, and check any external effect. The shared launcher does not select a chat by AI triage or publish anything.
- Source-authored text stays in a labeled data block. The isolated screen sees only bounded source data and has no external tools. Read-only and offline profiles must be enforced on every turn, including continuation.
- Keep per-event receipts. Completed events are no-ops on replay; uncertain deliveries block replay until reconciled. Deliver in a detached worker, serially for one thread. Never queue a read-only continuation through Desktop when its effective policy cannot be proven.

## Trigger invariants

- One LaunchAgent runs every personal trigger; a trigger is one entry in the private triggers file, validated by `triggers config set` before it can run. A project keeps its reviewed copy of the file and prompts in its own repository.
- A trigger starts a chat with its own prompt through the shared launcher; it needs no project handler script. Source-authored text (titles, bodies, comments) never enters the prompt or a command; the agent reads the source itself and treats it as data.
- Start from now: existing matches, a changed filter, re-enabling and a different signed-in account are baselines, and a request older than the trigger's listening start never starts. The event identity keys the chat receipt, so a repeat never starts a second chat. Failed starts back off and stop; uncertain deliveries, including one whose worker died, are never replayed.
- Claude runs only fresh `project-agent` tasks and is never continued automatically.

## Deck invariants

- The deck (`deck/`) is read-only and loopback-only. It never writes state, starts work, or shows message bodies, issue or PR titles, handler stdout or stderr, thread names, or credentials. Keep the `Host` check, GET-only routes, and content security policy.

## Verification

Run `npm run check`; before publishing, run `npm run quality` ([developer checks](CONTRIBUTING.md)). For live installation, additionally run connector `doctor`, verify any migrated state before stopping the old service, and prove the new heartbeat advances after launchd starts it.

## Task resolver

Review the active skill catalog before any non-trivial task. If ownership is unclear, choose by the skill descriptions and the session-start dispatch's routing rules. Follow the matching skill rather than this table alone.

| When the task is to... | Open |
|---|---|
| Decide where new automation belongs | [Operator guide §Where new automation belongs](docs/operator-guide.md#where-new-automation-belongs) |
| Pause or resume a GitHub flow; add or operate its rule, queue, watchdog, or installation | [github-runner](.agents/skills/github-runner/SKILL.md) |
| Operate generic GitHub mention handling | [github-mentions](.agents/skills/github-mentions/SKILL.md) |
| Change Codex chat delivery or recover a receipt | The project handler's owning skill plus `agents/chat.mjs` and its tests |
| Configure Slack notifications or WhatsApp monitoring and capture | `slack-macos` or `whatsapp-macos` from the active catalog, by source |
| Operate a scheduled local Cursor routine | [local-routine](.agents/skills/local-routine/SKILL.md) |
| Add, change, try or operate a personal trigger | [README §Personal triggers](README.md#personal-triggers), then `triggers dry-run` and `triggers status` |
