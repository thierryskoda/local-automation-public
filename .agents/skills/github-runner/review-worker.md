# Connect GitHub to local review

Read this before configuring, manually running or recovering the optional
[review worker](../../../connectors/github/review_worker.py). The existing
`github-runner` skill owns delivery and this shared mechanical worker; the
`local-review` pack skill owns the engine. The receiving project owns its context,
checks, selected executor and publication policy. No new project review loop is
needed. For a custom reviewer, retain that project's owning skill instead.

## Set up one project

1. Follow `local-review` to install or resolve the existing package, preflight its
   selected subscription executor and create project-owned task/configuration.
   Resolve the scripts directory to its real path. The worker requires the core's
   `repository.py export` command; an older package is not sufficient.
2. Read the public [worker configuration](../../../connectors/github/review.config.example.json)
   and [worker validation](../../../connectors/github/review_worker.py). Fill
   a versioned project copy with the exact repository, GitHub account, trusted
   same-repository PR authors and canonical paths. Supply every changed file and
   decision-changing governing source in the engine configuration. Include linked
   requirements in the task/context when needed: this worker does not discover PR
   discussions or linked issues. Missing context must block the reviewers.
3. Set engine `max_repairs` to zero and retain all four role IDs: alternatives,
   quality, security and context. The worker enforces both. Checks execute candidate
   code; assess their effects and execution boundary before explicitly enabling
   `allow_candidate_execution`. The worker is not an OS security sandbox. Do not
   enable this route for forks, hostile input or arbitrary authors. The project
   must approve any sensitive context sent to its selected provider.
4. Make the output directory private and ignored, preserving existing ignore rules.
   Keep configuration/task files outside ignored output. The worker clones locally
   into its own output directory, fetches missing exact commit objects and prepares
   a named source branch plus the core's detached candidate. It leaves the developer
   checkout unchanged. Engine limits still apply: modified existing regular text
   files only, complete source/packet limits, no omitted changes or truncation.
5. Keep `publish_comments` false for local evidence only, or explicitly authorize
   comments before a manual GitHub proof. Supply one exact PR-change event on stdin:

   ```sh
   python3 -B /absolute/path/to/local-automation/connectors/github/review_worker.py --config /absolute/path/to/project/local-review/github.json < /private/path/to/approved-event.json
   ```

   The worker checks account, author, repository, open/non-draft state, exact head,
   base and PR title/body. A finding or semantic block is completed delivery, with
   the review outcome preserved separately. Each valid role gets its own advisory
   comment when authorized, including a no-finding report. There is no PR approval,
   fixer, push, merge or extra counting agent. Roles run sequentially in independent
   contexts. Invalid/unavailable receipts produce no new comments.
6. Only after a manual proof, adapt the public [PR-change rule](../../../connectors/github/review.rule.example.json)
   through the parent skill's doctor/seed/installation procedure when authorized.
   The example is inert and has no comment trigger or quiet timer. Its handler
   timeout allows the core's 7,200-second maximum plus preparation/publication;
   reconcile actual limits before installing. One enabled Mac per project remains
   required. A checked-in rule is not a running event flow.

## Read and recover evidence

Runs live under the configured output directory, then PR number and exact head.
The worker's `delivery.json` owns binding and publication receipts; `event.json`
retains the original event for explicit replay. The `job/` directory belongs to
the engine. Inspect its validated export and private command diagnostics rather
than accepting Markdown or a successful handler exit as review acceptance.

Replay uses the same entry command and saved event. Matching accepted model work
and confirmed comments are reused. A changed head is stale; a changed base,
title/body, configuration, task, engine or worker at the same head blocks existing
work instead of creating a fresh identity. Reconcile the old run before any
deliberate new review. Do not delete receipts, move jobs or reset attempts to get
past this gate; preserve the old contract/code and let the project's owner decide
how renewed evidence should be identified.

Before POST the worker saves intent. A lost response is reconciled only from one
exact body/marker/account/target match read from GitHub. An absent, conflicting,
edited or duplicated effect stays blocked; it is never blindly posted again.
Keep the receipt for a successful post even if the PR moves immediately afterwards.
GitHub cannot atomically create an issue comment conditional on the PR head, so
the worker checks before/after and labels each comment with its reviewed commit;
it does not promise that a just-superseded comment is never briefly visible.

Cancellation stops the handler and core parent, preventing further calls/posts.
An already detached, bounded model/check child may survive until its timeout and
retain the core lock. Do not remove that lock or kill its wrapper blindly. Replay
may report busy until it exits; an unreceipted model call may then consume a
remaining attempt. Accepted work and persisted attempt/deadline bounds survive.

For operational failure, inspect the fixed `reason_code`, saved event and private
prepare/run/export diagnostics. Correct the cause and explicitly replay the same
event when safe. A terminal blocked outcome is visible attention, not an automatic
request to reset the job or broaden permissions.

Retryable Git/gh command failures, interrupted core execution and a busy owner
return exit 75 with `status: retryable`; the existing event queue supplies its
bounded retry. Semantic findings/missing context, invalid evidence and unresolved
publication return exit zero with their separate blocked review outcome. A failed
POST still has a saved intent: a retry reconciles it before any further effect,
and an absent uncertain post remains blocked. Neither delivery success nor a
retryable exit grants review acceptance.

## Verification

Run the worker tests with the installed engine path, then the repository gate:

```sh
LOCAL_REVIEW_ENGINE_DIR=/resolved/path/to/local-review/scripts python3 -B -m unittest discover -s tests/github -p test_review_worker.py -v
npm run check
```

The cross-package tests are skipped without that explicit path; a default gate
alone does not prove the optional engine integration. The finite trial
records real model, simulated effect and untested live-operation limits.
