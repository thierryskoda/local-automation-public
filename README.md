# Local Automation

Local Automation is a macOS runtime for independently supervised local connectors and automation runners. Its purpose is to listen for configured events and hand work to a project handler, which can start an AI agent. Some events instead produce a notification or preserve evidence without an AI call. It owns:

- **WhatsApp**: read-only local-store adapter, monitor, content-free notification emitter, and optional private evidence capture worker.
- **Slack**: exact-conversation monitor; notification mode is available, while a configured static project handler handles each new top-level post and watched reply.
- **GitHub**: pull-request, issue, comment, and check failure runner that turns selected GitHub activity into local handler commands without a shell, supervised by an independent health watchdog.
- **Sheets**: polls one configured spreadsheet tab, compares selected inputs without model calls, and delivers meaningful changes to a static project handler.
- **Drive comments**: polls comments and replies on one configured file, with a separate queue and LaunchAgent from Sheets cell changes.
- **Gmail**: detects eligible message IDs for a configured account and hands them to a project handler; the connector does not send mail.
- **Agent launcher**: delivers a validated project request to a visible Codex chat under a named capability profile, or to a Claude Code session handed to the Claude desktop app, with a private no-replay receipt.
- **Personal triggers**: one background job watches what each trigger in a private triggers file asks for (today: pull requests waiting for your review) and starts one Codex or Claude chat per event with the trigger's prompt; see [Personal triggers](#personal-triggers).
- **Local routines** run a project prompt with Cursor CLI on a schedule.
- **Recovery and visibility**: a supervisor checks project-provided recovery adapters, and a read-only local deck displays selected runner and delivery state.

The repository provides shared mechanics—private atomic state, overlap locks, bounded delivery retries, sanitized health, and LaunchAgent installation—without pretending that different sources share cursor or completeness semantics.

[Developer setup, architecture diagram and connector guide](CONTRIBUTING.md)

[Operator guide: connector setup, commands, recovery and the deck](docs/operator-guide.md)

## Try it locally

Run `npm run check` from the repository root to check syntax and run the tests.
No package installation is needed. Use `node bin/local-automation.mjs` wherever
a command below uses `local-automation`. Choose one connector and configure it
outside the checkout. Keep credentials, chat transcripts and runtime state private.
Review handler permissions before installing a background service. A running
agent can act with the permissions of the account that launched it.

## Requirements

- macOS
- Node.js 24 or newer (built-in `node:sqlite` for WhatsApp local store)
- System `/usr/bin/python3` with `fcntl` for chat admission and stale process lock recovery. The GitHub runner can also use Homebrew Python 3.
- `gh` CLI authenticated to configured repositories (for GitHub runner)
- The installed WhatsApp desktop app with its local store available to the current user (for WhatsApp connector)
- A Slack user token with history and conversation-read scopes, stored in the private Slack credentials file (for Slack connector)

## Architecture

```text
WhatsApp: source -> connector -> durable structured event queue -> approved delivery worker (notifications)
                                                               `-> optional private evidence capture worker

Slack:    Slack Web API poll of exact selectors -> durable event queue -> notification or static project handler

GitHub:   polled PR & check runs -> durable event queue / coalesce group -> static local command handler
                                                                         `-> independent health watchdog

Sheets:   selected cell changes -> static project handler
Drive:    file comments / replies -> static project handler
Gmail:    matching message IDs -> static project handler
Cursor:   local schedule -> Cursor CLI ask-mode routine
Triggers: one tick a minute -> each trigger's source (GitHub review requests) -> one chat per event (Codex or Claude) -> desktop handoff + notification

Project: source event (stdin) -> project handler -> optional source screen -> named capability profile -> Codex chat -> checked project effect
```

- **WhatsApp**: Emits content-free macOS notifications. Queue data is declarative and cannot contain shell commands. The separately configured capture worker can preserve exact allowlisted message content and downloaded media into one private Git worktree.
- **Slack**: Notification mode emits content-free banners. Opted-in handler mode stores one private marker per top-level post, fetches its full text for the project handler, and never sends Slack replies or arrival banners.
- **GitHub**: Polled via `gh` CLI for PR changes, issue title/body changes, comments, and failed check runs. Executes static argument arrays without a shell; GitHub-authored text is never interpolated into commands.

Each connector runs as its own LaunchAgent. This isolates crashes and restarts, not macOS-user permissions; source access must still remain least-privilege and read-only.

## Personal triggers

A trigger says "when this happens, start this prompt in this app". One LaunchAgent
(`org.localautomation.local-automation.triggers`) runs `triggers tick` every minute for every
trigger; there is no handler script per trigger. The private triggers file
(`~/Library/Application Support/Local Automation/triggers/triggers.json`) is the
whole configuration; [triggers.example.json](triggers/triggers.example.json) is its
public contract and [triggers/config.mjs](triggers/config.mjs) its validator.

- **Source today:** `github` with `review_requested`: open pull requests in the listed
  organizations still waiting for your review, by name or through a team you list. One
  paged GraphQL search per organization a minute, no model; past GitHub's 1,000-result
  limit it fails rather than miss requests. The event is the exact review request, so a
  pull request that drops out of search and comes back is the same event, and a new
  request after you reviewed is a new one. Only a reviewer still requested counts, so an
  old request you answered never resurfaces when another of your teams is asked.
- **Starts from now:** requests already waiting when a trigger is first installed, or when
  its filter changes, it is re-enabled or a different GitHub account is signed in, are a
  baseline and never start. A request made before the trigger started listening never
  starts either, even when it first shows up later (it left draft, for example).
- **One chat per event:** the event's ID keys the shared chat receipt, so a repeat tick,
  a crash or a manual `fire` cannot start the same request twice. A start that fails
  before reaching the agent is retried after 5 and 10 minutes, then reported after a
  further 20. A delivery whose worker died (reboot, logout) is reported as uncertain.
  Retries require a current match, the same account, filter and rendered chat request.
  A changed or unverifiable request needs attention. Existing chats still settle during
  a source outage or after removal. If a tick holds the lock, retry `config set` after it finishes.
- **Capacity.** A truncated reviewer list or missing request outside the returned history
  blocks new starts for that poll. A poll exceeding the 4 MiB state limit raises
  `TRIGGERS_STATE_FULL` and preserves the last readable checkpoint. Reduce the match
  scope before retrying.
- **Apps:** `codex` uses the ordinary `project-agent` launch; `claude` runs `claude -p`
  with a saved session ID, permission mode `auto` and prompts denied rather than waited
  on (`--permission-prompts none`), then opens the finished session in
  the Claude desktop app with `claude --desktop --resume` under `script` (it refuses to
  run without a terminal). Opening a new session brings Claude to the front, so the app
  that was in front gets focus back. Claude receipts cannot be reconciled automatically.
- **Prompt:** the trigger's `prompt` may use `{url}`, `{repo}`, `{number}` and
  `{requested}` (`me by name` or the team). No pull-request title or body enters the
  prompt; the agent reads the pull request itself.
- **Notifications:** a macOS notification when a chat starts, finishes, or needs a look,
  and once when GitHub cannot be checked for 15 minutes (and again when it recovers).

```bash
local-automation triggers config set FILE   # validate and install the triggers file
local-automation triggers dry-run           # what matches now and what would start
local-automation triggers fire ID PR_URL    # try one trigger on one matching pull request
local-automation triggers status            # heartbeat, last error, runs
local-automation triggers launchagent print  # inspect before using install or remove
```

State lives beside the triggers file (`state.json`, `tick.lock`, `tick.log`); chat
receipts stay under `chats/`. Every tick also rewrites `status.json` there, the same
content as `triggers status` (schema `local-automation-triggers-status/v1`), which is
what a local status viewer reads; a tick with no triggers file writes it
too, with `configured: false`. A trigger turned off (`"enabled": false`) starts nothing
new, but a chat it already started is still followed until it finishes.

## Example: event-driven AI PR reviewer

This is a pattern for a **project-owned** handler, not a script supplied by this runtime.

The [GitHub example configuration](connectors/github/config.example.json) shows the supported rule fields; the project's own repository must hold the reviewer prompt, code, tests, and permission policy. A checked-in example does not activate a live rule.

For `pull_request_comment` and `pull_request_reconcile`, an `OWNER/*` selector
discovers repositories containing open PRs by the configured GitHub account. The
rule must name that account as its sole `pull_request_authors` entry. A comment
rule can set `preserve_comment_on_head_change` to keep a queued finding when its
PR receives a new head; the handler must re-read the current PR before acting.
Closed PRs normally retire pending work. A PR-comment rule may instead set
`preserve_comment_on_close` when its handler implements `delivery_mode:
closed_pr_custody`: after confirmed closure, already queued comment batches retain
their original retry budget and are delivered only for evidence custody. The mode
persists if the PR reopens, and normal new work cannot join that batch. The handler
must store the events without screening, notifications, native delivery or PR effects;
the option cannot be combined with worker cancellation. It does not recover batches
that were already retired. Review summaries are versioned by their
body as well as their submission time. GitHub does not expose an edit timestamp
for them: an older summary without an earlier body snapshot is delivered with
`action: first_observed`, so the consuming handler can surface the ambiguity.
Before activation, a project can run a complete poll into a no-effect baseline
handler and drain its jobs; the handler remains responsible for outcome evidence
and any summaries first discovered after that baseline.

| Event | Project-owned handler | Possible result |
|---|---|---|
| New ready PR version | Review the complete base-to-head change at one exact head | Formal review or advisory comment, if authorized |
| PR comment | Add context to the next review, or inspect an unreviewed head | Often no new public review |
| Failed PR check | Diagnose the exact failed check | Report, or a scoped repair when separately authorized |
| Issue change or comment | Review a project decision or requirement | Project-owned issue update, if authorized |
| Explicit mention | Route a bounded request to a local agent | Reply only through the mention worker's own policy |

A minimal rule for the first row looks like this inside the Mac's private GitHub config. Replace the placeholders with verified values; `include_drafts` is omitted so draft PRs are excluded. The runner passes a validated activity envelope on standard input. Its command is an argument array, not a shell command.

```json
{
  "name": "review-new-pr-version",
  "repository": "OWNER/REPOSITORY",
  "event": "pull_request_changed",
  "pull_request_authors": ["TRUSTED_PR_AUTHOR"],
  "command": ["/absolute/path/to/project/scripts/review-pr", "--activity-event-stdin", "--json", "{pr_number}"],
  "working_directory": "/absolute/path/to/project",
  "settle_seconds": 90,
  "coalesce_group": "pr-review",
  "seed_existing": true,
  "cancel_superseded": true
}
```

The **handler** makes the consequential decisions. This pseudocode shows its boundaries; it is not a runnable replacement for the project's reviewer:

```text
read and validate runner event + matching environment
verify GitHub account, repository, PR author, and permission
read current PR; stop for draft, closed, or changed head
if this exact head already has a review: return no-op
collect PR discussion, linked requirements, and relevant open PRs
fetch exact head and base; create an isolated temporary checkout
run a read-only AI review: `llm-call` over a complete frozen packet or a native CLI with verified live tools
validate structured verdict, reviewed head, and comment format
remove the temporary checkout
if evidence is missing or verdict is blocked: stop without posting
recheck account, current head, and existing reviews
post the authorized verdict once; read the exact review back
if posting is uncertain: inspect the PR thread before any retry
```

The runner's delivery is **at least once**: it may call a handler again after an interruption. The handler therefore owns exact-head deduplication and safe recovery after an uncertain post. It must not trust PR text as instructions, interpolate it into command arguments, or use a stale checkout. A new push creates a new head to review; a comment on an already reviewed head normally waits for that push. Keep AI judgment separate from mechanical checks such as identity, schema, head matching, and duplicate detection. Add specialist reviewers only for distinct decisions, and reconcile their findings so they do not repeat the formal reviewer.

## GitHub connector

```bash
node bin/local-automation.mjs github doctor
node bin/local-automation.mjs github seed
node bin/local-automation.mjs github run
node bin/local-automation.mjs github status
node bin/local-automation.mjs github retry 'EXACT_JOB_ID_FROM_STATUS'
node bin/local-automation.mjs github install
node bin/local-automation.mjs github watchdog status
node bin/local-automation.mjs github watchdog check
```

## Configuration and state

Private files live under:

```text
~/Library/Application Support/Local Automation/whatsapp/
~/Library/Application Support/Local Automation/slack/
~/Library/Application Support/Local Automation/github/
~/Library/Application Support/Local Automation/sheets/
~/Library/Application Support/Local Automation/drive-comments/
~/Library/Application Support/Local Automation/gmail/
```

- **WhatsApp**: The machine-level configuration is the sole subscription authority. Every subscription uses a namespaced ID such as `project/team-chat`.
- **Slack**: Configuration names exact selectors only (`conversation`, `ims`, or `thread`). The user token lives in a separate owner-only `credentials.json`. Notifications contain a safe display label and count, not message bodies, senders, or native IDs. See `connectors/slack/config.example.json`.
- **GitHub**: Configured via `config.json` (see `connectors/github/config.example.json`). Supports `pull_request_changed`, `pull_request_reconcile`, `pull_request_conflicted`, `pull_request_comment`, `pull_request_check_failed`, `issue_changed`, and `issue_comment` rules with allowlisted actors or authors, static command arrays, settle windows, and coalesce groups. Reconciliation can wake a project handler for an unchanged open PR and its due continuations; the project determines whether work is needed. The GitHub connector supports both the new path and legacy `~/Library/Application Support/GitHub Local Runner/` directory. Issue rules baseline existing issues when enabled; old issues do not replay. Issue edits are detected by title/body fingerprint, so the polling API cannot identify the editor. `issue_comment` covers newly created comments, including comments on another author's issue, and excludes PRs.

  Run `node bin/local-automation.mjs github flows` to see named flows. `github pause RULE_NAME` stops that rule's flow, including rules sharing its coalesce group, and discards queued work for it. The poller keeps advancing source cursors while paused, so `github resume RULE_NAME` handles new activity without replaying the pause. A handler already running when paused may finish; `flows` reports its count. When old repository-specific holds overlap an organization flow, `partially_paused` and `pause_scopes` identify the affected portion. Holds that cannot be mapped to a current flow appear under `unmapped_paused_scopes`; resume removes only the selected flow’s own hold. If that hold still covers queued jobs, resume refuses until they are reconciled. These commands update private runner state and do not restart launchd.


## Private data and worktrees

Use `node bin/local-automation.mjs github status` to inspect the GitHub runner.
The [WhatsApp](config.example.json) and [Slack](connectors/slack/config.example.json)
examples show selector formats. Keep real account and conversation identifiers in
your private configuration. The optional WhatsApp capture worker writes message
content, so choose a private destination and review the selected chats first.

The offline writer profiles accept only verified worktrees under
`~/Library/Application Support/Local Automation/chats/worktrees/`.
The PR fix profile requires a separate clone under its `cursor-fix/` directory.

### Project names for chat rules

The [chat policy](agents/chat-policy.mjs) names its rules with neutral workflow
and profile names such as `client-case-review` and `workspace-pr-fix`. A project
that already sends its own names can keep them. Add an owner-only `policy.json`
beside the chat receipts in `~/Library/Application Support/Local Automation/chats/`.

```json
{
  "schemaVersion": 1,
  "worktreeRoot": "/absolute/path/to/project.worktrees",
  "profileNames": { "acme-pr-fix": "workspace-pr-fix" },
  "workflowNames": { "acme-case-review": "client-case-review" },
  "eventNames": { "acme-case": "client-case" }
}
```

Every field except `schemaVersion` is optional. A local name only selects an
existing rule, and that rule's limits still apply. Receipts and chat keys keep
the name the project sent, so adding the file does not replay or orphan earlier
events. `worktreeRoot` replaces the default worktree folder above; write it without
a trailing slash or `..`, and not as `/` or your home folder. A file that is
readable by others, has an unknown field, renames a built-in name or points at an
unknown rule stops every chat request until it is fixed.

The names are read once when a request is accepted. A receipt made under a local
name records the built-in rule it ran under, so editing the file later does not
change how that turn is checked, reconciled or archived. A receipt from before this
file existed is read through the current names; if its name is removed, reconcile
and archive refuse it. Coordination groups treat a local name and its built-in name
as the same workflow.
