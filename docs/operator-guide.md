# Operator guide

Setup, commands and recovery for each connector and for the agent launcher. The [README](../README.md) covers the architecture, requirements, personal triggers, the GitHub connector and where private files live.

## Where new automation belongs

Choose the code owner and the project shown in the deck separately:

| What you are adding | Where it belongs |
|---|---|
| Polling, source authentication, cursors, queues, locks, LaunchAgents, and the deck | `local-automation`, in the owning connector or shared runtime |
| A reusable connector worker with no fixed project, repository, account, or workspace | `local-automation`, with its own tests and owning skill; the mention worker is an example |
| A workflow with a project's identity, prompts, policies, builds, or code edits | That project repository, including its owning skill and any helper scripts |
| Live selectors and credentials | The connector's private configuration path; GitHub accepts an ignored `connectors/github/config.json` or an absolute `--config` path. Never commit these files |
| Runtime state and receipts | The owner-only Application Support directory |

New GitHub jobs record a digest of the signed-in account, routing rules, permissions and handler command. Changing those settings can put a queued job into `failed_terminal`. Check the event and restore the authorized policy before retrying. Older jobs lack this digest. The runner checks their retained event metadata against current rules. It cannot verify their original account, handler or working directory. Review outstanding jobs before changing those settings. It keeps validated result fields, an output digest and exit diagnostics. Existing state and logs may still contain older handler output.

The GitHub runner keeps its newest 200 terminal jobs in `state.json`. Before an older job leaves that active state, it writes a compact receipt to `terminal-receipts/YYYY-MM-DD.jsonl` in the same owner-only directory. The receipt keeps the rule, repository and PR or issue number when present, exact PR head, terminal status and time, attempt count, and validated handler outcome fields. It does not copy event bodies, handler output, or error text. Daily files rotate the record; the runner does not automatically delete them. Auditors should read the current state and these receipts together, deduplicate by job identity and terminal time, and report any missing interval. Receipts already pruned before this feature was installed cannot be recovered from the runner.

Each Mac opts in through its private connector configs. A project can version its own handler scripts and example rules, but changing a checked-in project file must not silently change what a running connector listens to or executes. Copy and validate proposed rules into private machine config as an explicit installation step.

For project-specific work, configure a static GitHub command or one Slack handler command in the owning connector. The project handler checks the live source, chooses the prompt and capability profile, and asks `agents/chat.mjs` to create a visible Codex chat. A watched Slack reply may continue only its saved chat ID. The launcher records delivery, and the consuming project owns authorization and verification of any effect. A project-agent may use its normal tools; the specialized writer profile below has its own narrower sandbox. A completed runner job or chat receipt does not prove publication.

The reusable launcher exposes `node bin/local-automation.mjs chat deliver`, `chat status`, `chat reconcile`, and `chat screen`. Project workers own the request packet and any public-effect receipt. The [GitHub runner skill](../.agents/skills/github-runner/SKILL.md) owns GitHub source delivery; the consuming project's skill owns its agent and publisher.

The consuming project keeps its own workflow map, policies and evidence. Check that
project and the relevant connector's status for current bindings.

The `project-agent` capability starts one fresh native Codex session in an existing canonical project directory. It accepts a free-text task and returns the agent's free-text answer, inheriting the configured tools, permissions, and global and project instructions. Native approval review is explicitly `on-request` with `auto_review` and must be confirmed by Codex before the task runs; approval and user-input requests still routed to this client are declined. An optional model and reasoning effort must be confirmed by Codex before the turn. Project-agent turns have no execution deadline by default; `timeoutMs: 0` explicitly selects the same behavior. A positive `timeoutMs` requests a finite deadline and must fit a Node timer (at most 2,147,483,647 milliseconds). Native process failures and individual protocol-request timeouts are still reported; disabling the execution deadline does not certify task completion. Continuation and case fields and arbitrary configuration overrides are rejected. Private receipts retain task/results as needed for delivery and reconciliation; status output exposes only delivery metadata and hashes. The consuming project owns task authorization and verification of its effects.

During launcher-owned execution, `project-agent` also receives `codex_chats_list`
and `codex_chat_read`. These read native local chat history over the existing launcher
connection; the sandboxed worker starts no nested CLI. The index spans projects and
working directories, excludes the current chat, and exposes open/archived modes,
25-entry pages and short previews. Reads preserve original user-message IDs and the
latest three assistant messages per turn, two turns per page, with cursors and omitted
assistant counts. Native status is context, not proof that another client is idle.
Only those declared tools, a null namespace and the bound project-agent thread are
served. Restricted profiles cannot enable them; approvals, user input and unknown
requests retain the existing refusal path. Private session evidence records result IDs.
The consuming project decides relevance, scope and how to reconcile reported work.
A later Desktop continuation does not inherit the launcher's closed tool handler.


Known accepted limitation: configuration, deduplication, and locks are local to each Mac. Keep only one Mac's routes enabled for a project at a time. If two Macs run the same project concurrently, both may process an event and make the same external change, such as posting duplicate GitHub comments; cross-Mac coordination is deferred.

For a GitHub rule, `working_directory` is the handler's current directory and determines its project card in the deck. The command can point to a script elsewhere. Use the project directory when the worker supports it; check for card-name collisions. Organization-wide `OWNER/*` rules currently have no deck card. The [GitHub runner skill](../.agents/skills/github-runner/SKILL.md) owns rule setup and verification.

## Session recording and review

The goal is to make every AI launch by this runtime discoverable, retain its task
and tool evidence, and review failures without confusing a finished process with a
fulfilled request. The user approved this implementation and daily review on
2026-11-04. Code owns capture, identity and review receipts; an ordinary agent using
[automation-review](../.agents/skills/automation-review/SKILL.md) judges causes and
worthwhile repairs. This replaces reliance on scattered chat receipts and selective
session collectors; it does not replace connector recovery or widen effect permissions.

Private bundles live under the user's Local Automation Application Support directory,
in `sessions/`. Each contains a manifest, ordered event journal, available native
thread snapshots and version-bound review receipts. The directory itself is the
index; there is no second status database. Files are owner-only and are not committed.
There is no automatic deletion. Terminal delivery receipts in `chats/` remain unchanged.

The shared App Server launcher records normal chats, continuations and temporary
screen/reviewer decisions before dispatch. It exports full native turn items before
closing temporary sessions and follows children even when they fail or remain unfinished.
Temporary threads use their validated completed-item stream: Codex rejects them through
the saved-history API. The repair-ephemeral command can rebuild an export from that
same journal without another AI call; missing item/turn evidence still fails closed.
The GitHub mention and local Cursor routine launchers use the same process recorder.
Cursor is requested in stream-JSON mode internally, while its caller still receives
one final result object. ConnectedTools performs direct provider calls without a model
turn and is outside the AI-session set.

Consumers using several connected Google accounts pass the intended email as
`new ConnectedTools({ tools, account })`. The transport resolves its current `link_id`
from provider metadata and refuses missing or ambiguous matches. Keep the consumer's
profile identity check too; account selection does not replace verification. Gmail's
detector derives this email from its existing private configuration.

```sh
node bin/local-automation.mjs sessions import
node bin/local-automation.mjs sessions list
node bin/local-automation.mjs sessions pending
node bin/local-automation.mjs sessions pending --since 2026-11-09T05:00:00Z
node bin/local-automation.mjs sessions read RUN_ID 0
node bin/local-automation.mjs sessions review REPORT_FILE
```

Import uses Codex's existing read-only session index to select authoritative rollouts,
including compressed logs. It joins exact saved event receipts and sessions in this
runtime's project, then follows recorded child lineage, including internal approval
agents. Those agents are absent from the ordinary spawn-edge table, so their native
metadata matters. New child evidence enriches every affected capture of a continued
native thread, conservatively reopening earlier review rather than guessing event
ownership from timestamps. Imported child evidence is marked as thread history.
Unavailable or
previously discarded history remains explicitly incomplete. Old temporary sessions
that were never saved cannot be reconstructed. Native index-schema changes, missing
rollouts or decompression errors must be reported, not replaced with inferred success.

The optional UTC `--since` cutoff selects runs with activity on or after the supplied
instant, while preserving the unfiltered commands for an explicit historical review.
For imported native history, it uses the saved native activity rather than the import
time; missing or unreadable timestamps remain eligible. The daily reviewer uses the
fixed local-midnight boundary from its first day, so old recordings are retained but
do not become required review backlog. A current event can still need older evidence.

Review reads are paginated and bound to the native reviewer session. A complete
acknowledgment requires every page delivered to that reviewer, the exact
session set, an unchanged evidence fingerprint, and complete retained evidence.
Limited reviews preserve findings but remain unresolved. New evidence invalidates the
old receipt. A failed turn can have complete review evidence; complete evidence never
means that the underlying task succeeded. The current native reviewer is excluded by
its actual CODEX_THREAD_ID and becomes eligible after its turn ends.

Configuration/account inventories are omitted. Known credential fields and token
patterns are redacted before writing. Content deltas are omitted because a credential
can be split across fragments; assembled native items and completed stream records
retain reviewable text. This is a private evidence store, not a public diagnostics feed.
Do not publish source content or assume generic redaction recognizes every possible
secret. A storage failure before dispatch stops the launch. After dispatch, retain
partial evidence and reconcile the existing receipt; never replay an uncertain effect.

The daily reviewer belongs on a local native Codex task: it needs these private local
files and produces an ordinary inspectable agent result. A cloud task cannot read them;
another CLI scheduler would add a separate lifecycle to maintain. Local execution
requires an awake Mac and Codex running. Unreviewed work carries forward across missed
or interrupted runs; the schedule cannot guarantee every day's backlog will finish.
The reviewer groups unfinished events by their current source and subject, and can
archive verified complete or obsolete event chats and recover needed work through its
owning workflow. It retains uncertain effects for reconciliation and follows receiving
projects' repair, outreach and approval rules; it does not change scheduler settings.

The project routine registry identifies the native daily review.
The scheduler owns its live timing and enabled state; inspect its saved configuration
rather than treating this document as run health.
The two actual startup runs on 2026-11-04 exercised private reads/report writes,
correctly found an incomplete temporary export, then accepted its original-event
reconstruction. This proves those cases, not full historical-review throughput.

The archive is additive; recovery is to
revert the recording integration, pause its native review task, and preserve `sessions/`
and original source receipts. Never delete evidence to clear a pending count. Tests
in `tests/session-records.test.mjs` and `tests/session-history.test.mjs` cover pre-dispatch
capture, child/partial history, stale and unread acknowledgments, credential fragments,
native-history reconciliation and the Cursor result adapter.

## Optional shared local-review worker

The [review worker](../connectors/github/review_worker.py) connects this GitHub runner
to the separately installed `local-review` package. Projects supply their context,
checks, executor and permissions using the [configuration example](../connectors/github/review.config.example.json);
they do not copy the engine or implement another review loop. Manual folder-based
review keeps working without Local Automation.

This first slice is review-only: four independent reviewer contexts, sequential
execution, zero repairs, and one advisory comment per role when authorized. It
validates core receipts, rechecks the PR version and retains publication intents
and read-back receipts under the project's private `.local-review/` output. It
does not approve, fix, push or merge. The [operating guide](../.agents/skills/github-runner/review-worker.md)
owns setup, context/effect limits and recovery. The [rule example](../connectors/github/review.rule.example.json)
is inert; no live rule or service is installed by adding these files.

The integration trial distinguishes
mechanical recovery proof, real model execution and untested real GitHub effects.

## Recovery supervisor

The shared supervisor polls configured project adapters with deterministic code. It makes no AI calls. Each project adapter owns diagnosis, AI work, authorization, idempotent recovery, and proof of the intended effect. A successful process exit or a finished chat is insufficient proof.

```bash
node bin/local-automation.mjs supervisor configure < /private/path/supervisor-config.json
node bin/local-automation.mjs supervisor doctor
node bin/local-automation.mjs supervisor status
node bin/local-automation.mjs supervisor run
node bin/local-automation.mjs supervisor install
```

Configuration replacement requires `configure --replace`. Configuration, durable incident receipts, health and logs are owner-only under `~/Library/Application Support/Local Automation/supervisor/`. Installation creates the single `org.localautomation.local-automation.supervisor` LaunchAgent, whose static entrypoint is `supervisor watch`. Other connectors retain their independent LaunchAgents and recovery mechanisms; enrollment is explicit.

```json
{
  "schemaVersion": 1,
  "intervalSeconds": 60,
  "maxAttempts": 2,
  "recoveryTimeoutSeconds": 2700,
  "targets": [{
    "id": "project-flows",
    "command": ["/absolute/path/to/node", "/absolute/path/to/project/adapter.mjs"],
    "cwd": "/absolute/path/to/project",
    "timeoutSeconds": 90
  }]
}
```

Each static command receives one bounded JSON object on stdin. `inspect` receives `{"operation":"inspect"}` and returns `{"schemaVersion":1,"items":[...]}`. Each item has a stable `id` for one input or job, a lowercase SHA-256 `fingerprint` identifying its current state, `status`, nullable safe `code`, boolean `recoverable`, and ISO timestamp `updatedAt`. Inspection statuses are `running`, `failed`, `blocked`, `uncertain`, `complete`, and `superseded`.

`recover` and `verify` receive `operation`, `id`, `fingerprint`, the incident's fixed `deadlineAt`, and an `attemptId` once a recovery intent exists. `verify` uses the attempted fingerprint; the next `recover` uses the newest inspected fingerprint. The target must clamp its own recovery work and effects to the supplied deadline. Both operations return `status` with an optional safe `code` and bounded `proof` object. Their statuses are `running`, `complete`, `superseded`, `blocked`, `uncertain`, and `retryable`. Codes contain only uppercase letters, digits and underscores. Both inspection and operation results require a nonempty proof object for `complete` or `superseded`; the project owns whether that proof establishes the domain outcome.

The supervisor records intent and reserves an attempt before dispatch, serializes recovery for each target, and permits at most two dispatches for an incident. A crash before dispatch can conservatively consume a reservation. Lost replies, interrupted intent and running recoveries always enter verification. Only an explicit `retryable` verification can authorize another dispatch, subject to backoff, current source eligibility and the original deadline. Missing inspected items are explicitly verified. Expiration stops further recovery dispatches while verification continues to observe late completion. An optional boolean `quiescent` is honored only on a `blocked` verification result: the project must prove that no parent or child worker remains and no external intent is unresolved. That incident stays visibly held and deduped, while releasing the target for its next queued incident. A recover response cannot make that assertion. Later source status changes do not replay a held job; explicit terminal proof can still close its receipt.

Changing a fingerprint, restarting a process, or replacing configuration preserves the incident's attempt count and deadline. Completed receipts suppress stale failed observations; a genuinely new input needs a new stable item ID. Removing or changing a target with unresolved incidents fails closed. Receipts are retained without automatic eviction; the 10,000-incident/8 MiB state ceiling stops dispatch until an operator reviews the store. Commands run without a shell, with bounded stdout/stderr and a finite timeout; timeout signals only the owned command. Project adapters own any detached workers they launch. Status and change-only watcher logs omit item IDs, fingerprints, proof and raw command output. Empty successful polling is silent and makes no AI calls.

Commands report JSON. Valid inspection or run results, including domain incidents needing attention, return exit 0; invalid commands, unavailable configuration, unsafe state, overlapping runs and failed installation throw a sanitized error and return exit 1. Check `healthy`, `status`, and safe codes when consuming health programmatically.

## Decision handoffs

A GitHub handler may return `{"status":"needs_decision","decision_url":"https://github.com/OWNER/REPO/pull/7#issuecomment-123"}`. The optional URL must identify a comment on the exact event repository and PR or issue; issue comments, PR review comments and review summaries are supported. Status and the deck expose only that validated link, never the question body. Invalid links are omitted without retrying a successful handler. Existing handlers need no change.

The project owns the durable question and must return its current decision state on each invocation. Any newly observed PR head invalidates old-head attention. On the same head, only a later successful completion of the owning rule retires earlier attention; other rules and failed runs do not resolve it. Retirement survives queue pruning. A link is not permission to resume. Projects must verify the answer's author, question identity, current source, original scope, stop state and effect permission. The runner does not interpret replies or post questions.

The 2026-11-01 decision-handoff trial retains the source comparison, matched model prompts/results, disposable runner journey, failures and limits. It activates no live workflow.

## AI agent integration

Every reusable runner has one owning AI skill for setup, recovery, evidence interpretation, and downstream routing. Runtime code owns deterministic source access, cursors, queues, capture, and health.

- WhatsApp is owned by a `whatsapp-macos` skill in the operator's own skill catalog. Its capture-review reference keeps raw bubbles separate while grouping related messages into reviewed conversation episodes.
- Slack notification mode is owned by `slack-macos`; handler mode follows the consuming project skill. Neither mode sends Slack replies.
- The project-local [Sheets watcher skill](../.agents/skills/sheets-watch/SKILL.md) owns Sheets setup and delivery recovery; the consuming project owns research, page edits, and publication.
- The project-local [Drive comments watcher skill](../.agents/skills/drive-comments-watch/SKILL.md) owns comment polling and delivery recovery; the consuming project owns interpretation and effects.
- The project-local `github-runner` skill owns GitHub rules and delivery mechanics; project-specific handlers have skills in their consuming repositories.
- The project-local [local-routine skill](../.agents/skills/local-routine/SKILL.md) owns setup and recovery for scheduled Cursor CLI routines intended only for read-only work. It is separate from event handlers and Cursor cloud automations. Its sandbox is not a process-level confidentiality boundary; follow the skill's checks before installation.
- A project may add a narrower project-local skill for its exact allowlist, private destination, and evidence routing; it must compose with rather than duplicate or weaken the runner skill.
- The project-local [Gmail watcher skill](../.agents/skills/gmail-watch/SKILL.md) owns incoming-mail detection, setup and receipt recovery; the consuming project owns its isolated guard and evidence capture.
- Future runners get their own skills after their runtime and authorization contracts are proven. Do not grow one generic watcher skill that hides source-specific identity, completeness, privacy, or reply rules.

## Commands

Run from the repository root:

### WhatsApp connector

```bash
node bin/local-automation.mjs whatsapp doctor
node bin/local-automation.mjs whatsapp status
node bin/local-automation.mjs whatsapp run
node bin/local-automation.mjs whatsapp install
node bin/local-automation.mjs whatsapp test-notification
node bin/local-automation.mjs whatsapp retry 'EXACT_FAILED_EVENT_ID'
node bin/local-automation.mjs whatsapp capture status
```

`watch` is the long-running LaunchAgent entrypoint. Ordinary successful polls are silent.

The skill-facing read-only interface accepts one structured request on stdin:

```bash
node bin/local-automation.mjs whatsapp local
```

Supported operations are `localStatus` and `localRead`. Unknown fields are rejected and canonical database paths cannot be overridden through the request. Never place selectors or message requests in command-line arguments.

### Slack connector

```bash
node bin/local-automation.mjs slack configure-credentials
node bin/local-automation.mjs slack doctor
node bin/local-automation.mjs slack conversations
node bin/local-automation.mjs slack configure
node bin/local-automation.mjs slack seed
node bin/local-automation.mjs slack status
node bin/local-automation.mjs slack run
node bin/local-automation.mjs slack install
node bin/local-automation.mjs slack test-notification
node bin/local-automation.mjs slack retry 'EXACT_FAILED_EVENT_ID'
node bin/local-automation.mjs slack job status
node bin/local-automation.mjs slack job finish 'namespace/name'
```

`configure-credentials` and `configure` accept structured JSON on stdin. Never put a Slack token, conversation ID, or thread timestamp in a command-line argument. `watch` is the long-running LaunchAgent entrypoint. Ordinary successful polls are silent.

`slack job add` reads one JSON object on stdin (`jobId`, `displayName`, `conversationId`, `threadTs`, `expiresAt`, `goal`) and seeds the cursor at the latest reply, so earlier history is not replayed. The watch must use the configured handler conversation. A reply starts one Codex chat for that watch. Later replies go to the same chat. `slack job finish` closes the watch. The Mac has to be awake. The goal stays in the jobs file; Slack text is untrusted and cannot close the watch by itself.

Use the `slack-macos` skill for notification mode. The consuming project owns the handler, source screen, chat prompt, and checked result for event delivery. The private Slack config names one exact conversation and one static handler command; no Slack reply is sent. `slack blocked` and `slack acknowledge EVENT_ID` inspect and clear screened-out markers after review.

#### Batched conversation instances

`slack --instance NAME configure|doctor|seed|run|watch|status|retry|reconcile|review-no-action|migrate-attachments|install`
operates an isolated whole-conversation intake. The contract is
[`conversation.config.example.json`](../connectors/slack/conversation.config.example.json).
Configuration is structured JSON on stdin. Each instance has private state under
`slack/instances/NAME/` and label `org.localautomation.local-automation.slack.NAME`; it references
the existing private Slack credential rather than copying it. Default Slack feed and
notification state stays separate.

Complete bounded history and thread paging includes own messages and replies to old
parents. Seed records current versions without replay. New/edited messages accumulate
until 60 seconds of observed quiet, or five busy minutes; source polling is every
30 seconds, so quiet-window delivery can take one extra tick. Every submitted batch keeps
its frozen message versions. A running or unresolved handoff does not block a later batch
from another Slack thread; later changes in the same thread wait for the original handoff.
Each eligible change keeps its own batching time, so a blocked reply cannot shorten the
quiet period for a new, unrelated message. Frozen unresolved snapshots live in separate
owner-only files referenced by the bounded state; they are retained without automatic deletion.
Uncertain, blocked and exhausted handoffs stay in private state and appear in sanitized
status until reconciled. Known running receipts are checked in turn; uncertain deliveries
are never replayed automatically. A saved terminal receipt repairs an interrupted state
update without sending the batch again. The consuming project judges relevance, checks
for work on the same external target across threads and verifies effects. Terminal
`complete` may mean custody, no change or quarantine, not business completion.
The consuming project may still serialize its agents when earlier work could change the
same target; listener delivery alone does not prove that a later agent has started.

After inspecting the exact current source and any possible effects, an operator can close
an unresolved batch that needs no action with `review-no-action EVENT_ID`. Supply a JSON
object containing `reason` and `source` on stdin. The original batch and the review are
kept privately before the state advances; this records an operator review, not a handler
receipt or proof of work. A running handoff cannot be closed this way. Repeated submission
of the same review is safe; it does not clear other pending changes.

On the first poll, version-two state upgrades atomically without reseeding, dropping the
active event, or clearing pending changes. Before a live upgrade, retain a private copy of the actual state. After
later deliveries, never restore that old copy wholesale: it would forget those deliveries.
Stop intake and preserve the current state and receipts before translating or rolling back.
Explicit removal or archival disables the instance; source bounds and missing scopes fail
visibly. Installation still requires authorization, source doctor, a proven consumer and
a later advancing heartbeat.

New seeds use attachment-aware V2 message identities. Existing V1 state remains readable
by `status` and `doctor`; polling requires an explicit migration. Before updating an
existing instance, drain any active V1 batch with the previous runtime and stop its named
watcher. Then run:

```bash
node bin/local-automation.mjs slack --instance NAME migrate-attachments
```

Migration uses the poll lock, checks the same account and configuration, and preserves
activation, observed-message history, terminal counts and pending work. It records current
file metadata for unchanged, previously seen messages without dispatching history; new
messages and text edits remain pending with their current attachments. V1 never recorded
files, so attachment-only changes before cutover cannot be reconstructed. The result
reports this limit and the owner-only recovery archive at `migration.backupPath`, which
contains the original state bytes and migration audit. An interrupted migration verifies
that archive before retrying and never overwrites it. An active batch or a missing pending
source blocks migration. Project ledgers keyed by message versions need compatible handling
before the watcher resumes; the runtime does not rewrite those project records.

### Sheets connector

```bash
node bin/local-automation.mjs sheets configure
node bin/local-automation.mjs sheets doctor
node bin/local-automation.mjs sheets seed
node bin/local-automation.mjs sheets run
node bin/local-automation.mjs sheets watch
node bin/local-automation.mjs sheets status
node bin/local-automation.mjs sheets retry 'EXACT_ACTIVE_FAILED_EVENT_ID'
node bin/local-automation.mjs sheets install
```

`configure` reads validated JSON from stdin; replacement requires `configure --replace`.
`doctor` checks the live tab without seeding. Initial `seed` records current input
without replaying existing rows and refuses an existing state file. `watch` is the
long-running LaunchAgent entry point; unchanged polls spend no model calls. The
[Sheets watcher skill](../.agents/skills/sheets-watch/SKILL.md) owns setup and recovery;
the [monitor](../connectors/sheets/monitor.mjs) owns config, event, and delivery validation.
The project handler must report its checked outcome. A running delivery or completed
chat does not prove publication; uncertainty blocks replay. Configuration, state,
sanitized health, and private logs live under the user's Local Automation Sheets
Application Support folder. Checked-in code does not enable a watcher: prove the
consumer before installation and verify an advancing heartbeat afterwards.

### Drive comments connector

The independent [Drive comments watcher skill](../.agents/skills/drive-comments-watch/SKILL.md)
owns `node bin/local-automation.mjs drive-comments configure|doctor|seed|run|watch|status|retry|install`.
Configure accepts one JSON object on stdin (`--replace` is required for replacement):

```json
{
  "schemaVersion": 1,
  "subscriptionId": "project/comments",
  "fileId": "EXACT_NATIVE_FILE_ID",
  "pollIntervalSeconds": 30,
  "handler": {
    "command": ["/absolute/node", "/absolute/project-handler.mjs"],
    "cwd": "/absolute/project"
  }
}
```

`seed` records existing comments and replies without replay. Complete reads are bounded
at ten pages of 100 threads; incomplete reads do not advance state. New or edited item
versions from every author produce an event with full thread context and changed item IDs.
The project agent interprets requests and ignores completion-only responses; own-account
comments remain visible because they may be the user's new instructions. Unchanged polls
make no model calls. Deleted items do not create actionable activity.

The handler receives `{schemaVersion:1,source:"drive-comments",eventId,subscriptionId,
sequence,fileId,createdAt,thread,activity,delivery}` on stdin. Native activity identities use
`comment:<threadId>` or `reply:<threadId>:<replyId>`. `thread` includes text, native IDs,
quoted context, authors (`displayName`, `me`), times, resolved/deleted state and replies.
`validateEvent` in the [monitor](../connectors/drive-comments/monitor.mjs) validates this contract.
The static handler returns `complete`, `running` with a receipt, `busy`, `failed`, or
terminal `blocked` with a receipt and safe reason code. A blocked project outcome saves
its receipt and lets later events continue; delivery failure keeps the queue held.
Uncertain outcomes stop automatic replay. Failed deliveries stop after three attempts.
Use `retry EXACT_EVENT_ID` only after checking the project receipt and effect.

Private configuration, versions, queue, per-event completion receipts, health and logs live
under `~/Library/Application Support/Local Automation/drive-comments/`. Configuration
changes require a watcher restart. `org.localautomation.local-automation.drive-comments` supervises
this connector independently, so a blocked Sheets cell delivery cannot block comments.
Installation and external comment writes require authorization; the connector only reads.

### Gmail connector

The [Gmail watcher skill](../.agents/skills/gmail-watch/SKILL.md) owns
`node bin/local-automation.mjs gmail configure|doctor|seed|resume-seed|run|watch|status|enqueue|retry|reconcile|install`.
Configure accepts this exact JSON on stdin; replacement requires `configure --replace`:

```json
{
  "schemaVersion": 1,
  "subscriptionId": "project/mail",
  "account": "exact@example.com",
  "pollIntervalSeconds": 60,
  "handler": {
    "command": ["/absolute/node", "/absolute/project-handler.mjs"],
    "cwd": "/absolute/project"
  }
}
```

The detector verifies the exact connected account and reads message IDs only. It does
not require Inbox or Unread status, so archived mail, CC and alias deliveries remain
candidates. Search excludes Sent, Drafts, Spam and Trash. The project fetches each full
message, rechecks its labels and exact Gmail internal date, then runs its separate source
guard and capture workflow. The connector cannot send, reply or mutate the mailbox.

`gmail --instance NAME COMMAND` operates a distinct authorized source under
`gmail/instances/NAME/`, supervised by `org.localautomation.local-automation.gmail.NAME`.
It has its own configuration, activation, cursor, receipts and health; the default
incoming-mail source is untouched. Optional trusted config `query` selects that source
(for example a separately authorized self-booking notice feed). Only this explicit
query mode permits Sent messages; interval bounds and Drafts/Spam/Trash exclusions
still apply. The project must independently verify native labels, account, received
time and allowed effects. Never change the ordinary incoming capture guard to accept
Sent mail merely because another source needs it.

`doctor` proves account and bounded reads without creating state. `seed` saves activation
before its provider read and refuses existing state; arrivals racing setup are eligible
on the next poll. A failed seed remains visibly initializing and blocks dispatch;
`gmail resume-seed` re-proves the account and bounded source read while preserving the original activation
and every racing ID. It cannot reset a completed seed. The project rejects pre-activation
messages, including possible subsecond query overlap.
Each poll completely reads the current UTC day and one older day since activation,
rotating indefinitely. Each rotation freezes its final day so an infrequently awake Mac
still revisits old days. This discovers late indexing without a rolling lookback. Each
interval is bounded at ten pages of 100 IDs; incomplete reads do not advance source
cursors or mark new IDs seen. Immutable seen IDs prevent duplicates. The queue stops
visibly at 500
pending IDs or 100,000 seen IDs; it never silently drops IDs or resets history. Existing
work is checked before admitting new candidates, so a full queue can drain; overflow
leaves unqueued IDs eligible for the next complete scan.

The handler receives exactly `{schemaVersion:1,source:"gmail",eventId,subscriptionId,
account,messageId,activatedAt,createdAt,delivery}` on stdin. The event identity is
`gmail:<subscriptionId>:<messageId>`; `delivery` has `status`, `attempts`, `receipt`,
`nextAttemptAt`, and `code`. See [validation and delivery](../connectors/gmail/monitor.mjs).
The static local command returns `{status:"complete"}`, `running` with a lowercase
64-character hex receipt, `busy`, or known `failed`, optionally with a safe reason code.
A project rejection returns terminal `complete` with its receipt and code. Running
receipts are reconciled serially while new mail continues queuing. Completion receipts
are saved before removing a queued ID. Lost or malformed output leaves uncertainty
persisted and blocks automatic replay. If uncertainty retains a running receipt,
`gmail reconcile MESSAGE_ID` only rechecks that receipt; it never starts fresh work.
A failed check preserves uncertainty and the receipt. Uncertainty without a saved receipt
remains blocked. Known failures of a fresh invocation stop after three attempts;
`gmail retry MESSAGE_ID` requires the exact exhausted failed ID and a checked project
outcome. Use `gmail enqueue MESSAGE_ID` only for an explicitly requested canary replay;
already seen IDs remain no-ops. Historical canary admission is project-owned.

Private config, state, completion receipts, health and logs live under
`~/Library/Application Support/Local Automation/gmail/` with owner-only permissions.
Public status includes safe metadata and IDs, never account addresses or message text.
`gmail install` requires a completed seed and starts the independent
`org.localautomation.local-automation.gmail` LaunchAgent while the Mac is awake and logged in.
Prove the project consumer with fixtures and an authorized live canary before installing,
then check a later advancing heartbeat. Config changes require a restart and cannot
reuse state bound to another config.

## Visible Codex chats

Project handlers call the shared `chat` launcher with a validated event ID, workflow, prompt, and named capability profile. It starts a visible chat for an event or continues a recorded watched chat. Private receipts distinguish accepted delivery from a completed turn; an uncertain result blocks replay until `chat reconcile` settles the exact turn or proves that no turn was ever dispatched. When a project uses a source screen, it runs without external tools. The consuming project decides whether the agent or a separate publisher may write, and owns live-state and effect checks. No generic routing table or AI chat-selection step is installed.

A chat created before a naming or setup failure can be empty. New launches save a
dispatch marker before sending their first turn; reconciliation returns an empty,
provably undispatched launch to pending for the normal worker. An attempted turn
stays uncertain even when history is empty. For older receipts without that marker,
`chat reconcile RECEIPT_KEY --session-run RUN_ID` can use the original completed
session journal. Recovery verifies the saved request, exact launch identity, absence
of any turn dispatch, empty archived trace and complete current native history. It
retains the abandoned chat ID and evidence fingerprint, then returns the receipt
to pending; the consuming handler can start fresh through the original capability
profile. Missing or conflicting evidence keeps recovery
blocked; an empty UI or elapsed time alone is insufficient. These checks live in
[chat reconciliation](../agents/chat.mjs) and its [regression tests](../tests/chat-not-started.test.mjs).

When Codex supplies a structured usage-limit or rate-limit reason on a failed
turn, the launcher retains that safe enum in the private receipt and exposes it
with chat status. It does not retain the provider's message or diagnostic details
in the receipt. The reason does not prove when capacity will return, whether an
effect already ran, or whether an event is still relevant; it never authorizes a
retry. Older receipts or errors without that native field may have no reason.

Projects that have checked an event's outcome can call `archiveCompletedDelivery`
from `agents/chat-archive.mjs`. The helper accepts a named capability profile and
either a fresh event chat or a continuation, provided the receipt has its exact
saved request, native turn ID, prompt and answer. The project must verify the entire
outcome before calling it; for a watched chat, the watch itself must be finished,
not just its latest turn. The helper acquires the chat, checks that its latest turn
still matches and that it is not in a sidebar section, then asks Codex to archive it.
Receipts without a saved request or turn ID and changed or busy chats do not pass the
checks. This is best-effort: if Codex does not reply, the archive result may be
uncertain, and there is no cleanup retry queue.
Codex does not offer a conditional archive tied to sidebar-section state, so a chat
pinned or moved between the check and archive may still be archived. The project owns
the success decision and must not retry the original work if sidebar cleanup fails.
Archiving is reversible through Codex. Existing event workflows are not changed
unless their handler explicitly calls this helper.

Handlers that share a writing target can pass `exclusive: { group, legacyWorkflows }` to `acceptChat` or `deliverChat`. A saved pending, delivering, queued or uncertain receipt keeps that group occupied until the turn reaches a terminal state. The short admission transaction also sees pending legacy workflows named in the policy; it does not hold a lock during the native chat. Use a stable group and legacy-workflow list for every participating caller, including recovery of saved requests. Coordinated deliveries must start fresh chats. `CHAT_EXCLUSIVE_BUSY` means wait and retry the same saved request; malformed shared state or a changed policy fails closed. Project handlers still own effect verification after a chat completes and must prevent another writer from starting until that verification is settled. The group cannot control manually started chats or processes running an older launcher.

Chat admission and stale process lock recovery use macOS `flock` through isolated system Python. Normal process locks still use an atomic hard link. Recovery holds the abandoned file open and compares its identity under the recovery lock before removing it. Let older handlers finish and verify saved receipts before relying on coordination across an upgrade. Older processes still use the previous recovery protocol.

The specialized `workspace-pr-fix` writer profile is reserved for the `pr-review-fix` workflow and a fresh chat in a throwaway clone its project made: `cursor-fix/pr-<n>-<review>` under the [worktree root](../README.md#private-data-and-worktrees), with the clone's Git folder beside it as `<clone>.git`. Its turn runs in a workspace-write sandbox with network, so it can push and reply. It can write only the clone, that Git folder, and a home made for this chat beside them as `<clone>.home` (also its temp folder; `HOME`, `TMPDIR`, `GRADLE_USER_HOME` and Java's `user.home` and `java.io.tmpdir` point there, and git and `gh` read their settings and the login keychain from the real home). The launcher makes that home before the chat starts and refuses a path that already exists, so nothing one chat leaves there reaches another; it starts from copy-on-write copies of the real Gradle wrapper, JDK and dependency downloads, and the project deletes it with the clone. Its Gradle settings there turn the Gradle and Kotlin daemons off, since a daemon keeps the sandbox of the chat that started it, and load Mockito's agent when each test JVM starts, since attaching it later needs the system temp folder. `/tmp`, the system temp folder, the real home and every other repository stay read-only, and the project runs no Git in the clone once the chat starts. Hooks and the turn-end `notify` program stay off, because they run outside the sandbox in the chat's folder and one hook runs `git status` there. Connected apps keep only their read-only tools, minus Gmail and Google Calendar; MCP servers, plugins, browser and computer use stay off. The sandbox protects this Mac's files, not GitHub: with the network on and the user's `gh` login, the chat can do on GitHub whatever the user can, and it can reach services listening on this Mac, such as a running Gradle daemon. A push it makes also starts any local runner rule that builds the user's PR heads outside the sandbox. The iOS Simulator service is unreachable from this sandbox. The project handler checks the trigger before starting the chat and audits the pushed change afterwards.

```bash
node bin/local-automation.mjs chat status RECEIPT_KEY
node bin/local-automation.mjs chat reconcile RECEIPT_KEY
```

## Deck

```bash
node bin/local-automation.mjs deck              # serves http://127.0.0.1:7787/ and opens it
node bin/local-automation.mjs deck --port 8080 --no-open
python3 deck/install.py install                 # once: start at login and restart if it exits
python3 deck/install.py status
python3 deck/install.py uninstall               # remove the login service
```

The deck is a read-only patch panel for glancing at what runs. Each project is a faceplate: what it listens to sits on the left, what handles it sits on the right, and a cable joins them. Slack subscriptions show their configured destination, Mac notification or Codex project handler, and listener health. While a job runs, light travels down that cable and the handler shows a live timer. Each problem shows once, where it applies: a silent source (for example WhatsApp) is noted on the faceplates it feeds, a broken handler says so on its own line, and failed or blocked runs from the last week stay in the Jobs timeline. That timeline lists every job, running, waiting (with why it waits), and finished, along with what triggered it, linked to the exact comment, review, or commit, plus a copy button for Codex thread IDs.

It reads the same private state as the `status` commands and pushes changes every two seconds while a page is open. For GitHub, it follows the installed LaunchAgent's config path and reads the current or legacy runner state. It never shows message bodies, issue or PR titles, handler output, or credentials. The server listens on loopback only, rejects other `Host` headers, accepts only GET, and makes no outside requests. The optional per-user LaunchAgent starts after macOS login and restarts the server if it exits, while the Mac is awake. Bookmark http://127.0.0.1:7787/; the repository must remain at its installed path.

The optional owner-only `~/Library/Application Support/Local Automation/deck/config.json` can group a source namespace under a project folder name without changing connector identities or cursors. See [deck/config.example.json](../deck/config.example.json) for the `projectAliases` format; for example, mapping `team-chat` to `app` puts WhatsApp subscriptions named `team-chat/...` on the same card as GitHub rules whose working directory is `app`.

## Optional private evidence capture

`whatsapp capture` is a separate opt-in worker that writes raw, unreviewed message evidence only for monitor-allowlisted chats into one configured private Git worktree. It has its own cursor; it never interprets, replies, commits, pushes, or updates product records. Available media is copied under neutral hashed names, without WhatsApp-internal paths. The `whatsapp-macos` skill owns authorization, seeding, setup, and review boundaries.

```bash
node bin/local-automation.mjs whatsapp capture status
```

## Safe legacy migration

`migrate-legacy` copies the old WhatsApp monitor config and cursor state without reading message bodies or replaying history. It requires a complete source-to-subscription mapping on stdin and blocks when a legacy notification is pending or the new destination already exists.

Cutover order is intentionally operational, not hidden inside migration:

1. Run tests and `doctor` from this checkout.
2. Confirm the old service is healthy with no pending notification, then stop its LaunchAgent.
3. Immediately run `migrate-legacy` from the stopped service's final state.
4. Run one foreground poll from the migrated cursor; restore the old service if this fails.
5. Install the new LaunchAgent and verify a later heartbeat.
6. Keep the old plist as rollback evidence until the new service is proven, then retire it.

Never run both services at the same time.

## Verification

```bash
npm run check
```

Runs syntax checks for Node.js scripts, bytecode compilation for Python scripts, Node.js unit tests (WhatsApp local store, capture worker, Slack monitor, queue, CLI, personal triggers), and Python unit tests (GitHub runner, watchdog, installer).

## Updating

Use `status` to confirm no event is pending, update the checkout, run `npm run check`, then run `whatsapp doctor` / `slack doctor` / `github doctor` and `whatsapp install` / `slack install` / `github install` to restart the connector on the verified code. Git rollback plus another verified install is the recovery path.
