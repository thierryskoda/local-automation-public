# Working on Local Automation

## Run the tests first

On macOS with Node 24+ and Python 3.9+, run `npm run check` from the repository
root. It checks source syntax and runs the Node and Python suites. Tests use
synthetic data. Leave live accounts, LaunchAgents and private configuration alone.
The optional review engine tests skip when the external engine is unavailable.

For the same checks as continuous integration, install the development tools.

```sh
npm ci --ignore-scripts
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
npm run quality
```

`npm run typecheck` checks TypeScript strictly and checks JavaScript files marked
with `// @ts-check` in the migration scope. Use erasable TypeScript and explicit
file extensions so Node can load the sources directly. Run `npm run lint` for
Biome and Ruff. Format touched TypeScript with `npx biome format --write PATH`
and Python with `ruff format PATH`. Formatting checks start with the extracted
modules to avoid unrelated rewrites. Control-character regexes deliberately
reject unsafe inputs, so Biome permits them.

## Add a connector

```mermaid
flowchart LR
  A[Source] --> B[Connector client]
  B --> C[Monitor]
  C <--> D[Private cursor and queue]
  C --> E[Notification or static handler]
  E --> F[Validated receipt]
  F --> C
  E -. optional .-> G[Chat policy]
  G --> H[Agent launcher]
```

1. Start with the [Gmail connector](connectors/gmail). Put provider calls in
   `client`, configuration and cursor rules in `monitor`, and commands in `cli`.
   Add a synthetic example config. Give the connector its own LaunchAgent.
2. Define how the first poll seeds, which observations identify a duplicate,
   and when a partial response prevents advancing the cursor. Keep these
   decisions local. Reuse [private state](core/private-state.mjs) for locking
   and atomic writes.
3. For a JSON subprocess, validate the command with [isHandler](core/json-handler.ts)
   and enforce any stricter provider limits. Validate the receipt at runtime.
   A command that failed to start may be retried. If it ran and the receipt
   is missing or invalid, reconcile before retrying to avoid duplicate effects.
4. For optional chat delivery, [validate the request](agents/chat-policy.mjs)
   before constructing [launch options](agents/chat-options.ts). Test fresh
   and continued turns, including attempts to gain extra permissions.
5. Add tests under `tests/` for seeding, duplicates, partial results, restart,
   retries and redaction. Keep source content, credentials, machine paths and
   real account identifiers out of fixtures, logs, screenshots and commits.

## GitHub runner

The [runner](connectors/github/runner.py) owns locks, checkpoint ordering and
worker dispatch. Its sibling modules validate configuration (`gh_config`),
select repositories (`gh_discovery`), match rules and group jobs (`gh_jobs`),
and construct handler inputs and interpret outputs (`gh_delivery`).
The pre-poll baseline prevents replay. A later repository failure must not
publish a partial checkpoint or start work. See the
[transaction test](tests/github/test_discovery.py).

## Submit a change

Keep each change focused. Include the behavior it protects, reproduction
steps and checks run. Review the entire staged diff and commit metadata for
private details before sharing. Report testing gaps, especially any dependency
on an optional engine or a live provider.
