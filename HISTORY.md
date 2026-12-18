# Project history

Start here to find project changes and experiments. Current behavior belongs in its owning documentation and code; this history preserves why work happened and what it established. Entries start on 2026-12-18, when this repository became the project's working home. Earlier decisions were not carried over.

## Recording guidance

Add a dated entry for every project change, investigation, and experiment, including removals and failed or abandoned attempts. Group related work in one entry. Record what changed or was tried and why, relevant context and alternatives considered, results and supporting evidence, and limitations or unknowns. Say when an outcome was not verified.

Keep detail in the relevant project record and link it here; if no other record fits, include the explanation in the entry. Preserve prior reasoning and results when a decision changes, mark the old decision as superseded, and link to its replacement. Keep credentials and private source content out of tracked records.

## 2026-12-18: Make this repository the single working home

The runtime had been developed in a private checkout and published here as a
sanitized copy. Maintaining both meant every change was ported by hand. This
entry records the work to make one repository enough.

- **Project names stay with the project.** The chat rules named their workflows
  and writer profiles in code, so a project with its own names needed a private
  fork. A project now maps its names to the built-in rules in an owner-only
  `policy.json` ([README](README.md#project-names-for-chat-rules)). Rules read
  the mapped name. Receipts, chat keys and case predecessors keep the name the
  project sent, so existing receipts stay valid and no event is replayed.
  A local name cannot rename a built-in name or point at an unknown rule, and an
  invalid file stops every chat request. Moving whole rules into configuration
  was considered and left out: it would turn a reviewed permission table into
  user data. The pinned case model remains in code.
- **WhatsApp coverage.** When one approved chat cannot be found, the monitor
  and the capture worker keep checking the others, and the deck shows partial
  coverage instead of a stale success time.
- **Agent guide and operator skills.** [AGENTS.md](AGENTS.md), the project
  skills under `.agents/skills/`, the deck's product and design notes and an
  [operator guide](docs/operator-guide.md) now live here. The operator guide
  restores the setup, command and recovery sections that the first public
  README left out.

Verification: `npm run check` passed with 469 Node, 206 GitHub and 17 routine
tests; type checks and Biome lint passed. Ruff was not run locally. New tests
cover local names, a custom worktree root, the case sequence under a local event
name, an end-to-end case continuation and nine invalid policy files. No
LaunchAgent, private configuration or live provider was changed.
