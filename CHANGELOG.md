# Changelog

## Unreleased

### Fixes
- Maestro no longer records project trust for a Pi child when Pi cannot read or parse its global `settings.json`. Pi then falls back to `defaultProjectTrust: ask` and reports the failure only through `drainErrors()`, so a launch could record trust that the user's own setting, perhaps `never`, refuses. Maestro now records nothing and stops the launch with `Pi project trust not recorded for <dir>: cannot read Pi's global settings <path>: <reason>`. The reason is the error code (such as `EACCES`), `invalid JSON` or `unreadable`, never the file's text, which can hold keys. A missing settings file is still Pi's `ask` default, and saved decisions, `always` and `never` behave as before.

## 0.5.8 (2026-12-14)

### Fixes
- When bundled Pi supplies a virtual module, Maestro now loads the trust lock from Pi’s own package. Child sessions can start without installing another copy of Pi or bundling a lock library. Thanks to [Allen](https://github.com/wayne930242/maestro/pull/1) for reporting the failure and contributing the regression test.

## 0.5.7 (2026-12-12)

- Republishes 0.5.6, whose publish stopped at the coverage gate: the owned-file coverage line map is re-mapped (`provenance/coverage-manifest.json`). No code change from 0.5.6.

## 0.5.6 (2026-12-12, not published)

### Fixes
- The subagent model catalog follows `enabledModels` across `/reload`. Pi resolves a session's model scope only when it creates the session, so a model added to `enabledModels` stayed out of `subagents_list`, its task shortlists and the models `subagent` accepts until pi restarted. A `/reload` that finds `enabledModels` changed since Pi resolved its scope now re-resolves it with Pi's own pattern rules. A scope from `--models` stays as Pi has it. A session-only `/scoped-models` pick (all models included) stays through later reloads until the settings change again. A `/model` default that Pi appends to its old scope is no pick. So is a `/scoped-models` pick made of the old scope plus allowed models (any allowed pick when Pi started unscoped): the settings scope applies. The `herdr-agents/config.json` routing is read again at every load, as before.
- A routed model that is dropped and replaced is said, not swallowed. When a `task:` category's first choice is not in the session's scope, not registered or not authenticated, or a fallback replaces an earlier candidate that failed or was refused, the launch result starts with one line and the child's pane title (a worktree child's label too) carries it: `⚠ MODEL SUBSTITUTED: requested <model>, using <model> (<why>)`. A pane the caller created keeps its own title. A fallback that starts after the launch returned sends the parent the same line as a `subagent_status` message, without starting a turn. The completion's "Requested model" names the model routing asked for. The plan's `substitution` field holds the same in the launch details.

## 0.5.5 (2026-12-12)

### codex children

A `subagent` whose model is `codex/<model>` (for example `codex/gpt-6.3-astra`) now runs `codex exec` in its own Herdr pane instead of a Pi child. Its last message reaches the parent as the usual `subagent_result`, and a question block becomes a `subagent_ping`.
See [codex children](README.md#codex-children) for the command and what a codex child cannot do.

- Maestro passes only the model (`-m`). Codex's own configuration sets its sandbox, approvals, reasoning effort and tools; a `thinking` level is not passed on.
- The prompt goes to `codex exec` on stdin, so the task never appears in a process listing.
- `subagent_resume` with a codex run file and a message continues the same Codex session (`codex exec resume`).
- A running codex child takes no message and has no turn to interrupt: `send`, `subagent_send` and `subagent_interrupt` refuse with the reason.
- A fallback list that mixes `codex/` with `agy/` or Pi models is refused before launch.

## 0.5.4 (2026-12-11)

Republish of 0.5.3, which was tagged but never reached npm: its release check failed because the resume fix changed six files copied from the H1 pin without recording the owned changes in `provenance/copy-manifest.json`. The packaged code is the same as 0.5.3.

## 0.5.3 (2026-12-11)

### Fixes
- Resuming a Pi child whose named role does not auto-exit (such as `planner`) keeps the role's behaviour: the resume runs with auto-exit off and keeps `subagent_done`, instead of defaulting to auto-exit. Before, 11 of 18 such resumes got a reply with only thinking and exited within seconds. An `autoExit` the caller passes still wins; a session with no known role keeps the old default.

## 0.5.2 (2026-12-10)

### Fixes
- Startup trust: a Pi child whose folder Pi would ask about is trusted for exactly that folder before launch or resume (only under `defaultProjectTrust: ask`; an existing refusal or `never` is kept and reported; a symlinked `trust.json` stays a link). An agy child gets its folder, by its physical path, as the only `trustedWorkspaces` entry of its session-only settings, so agy neither asks nor withholds the workspace from its hooks (CC Safety Net no longer denies every tool call).
- agy model: the requested model is set by its display name, which agy's interactive mode honours; "Model used" comes from the transcript, with a warning when it differs.
- Resuming an agy run in a session reloaded from an older Maestro works, and a failed resume reports its real cause.

## 0.5.1 (2026-12-10)

Republish of 0.5.0, which was tagged but never reached npm: its release check failed because the new `subagent_send` description had no entry in the fork's recorded changes to the archived host contract. The packaged code is the same as 0.5.0.

- The `subagent_send` description change is recorded.
- `npm test` now checks the source factory against the archived host contract plus those recorded changes, so a tool-schema change without its entry fails before a release is tagged, not only in the packed-release check.

## 0.5.0 (2026-12-10)

Tagged but not published; use 0.5.1.

### agy children

A `subagent` whose model is `agy/<model>` now runs the unmodified Antigravity CLI (`agy`) in its own Herdr pane instead of a Pi child, and its result reaches the parent as the usual `subagent_result` or `subagent_ping`.
See [agy children](README.md#agy-children) for what the host must install, the report and question blocks, and what an agy child cannot do.

- A fallback list that mixes `agy/` and Pi models is refused before launch.
- At most two agy children run at once on a machine.
- A message the parent sends to a running agy child through the session's `send` goes into its pane through Herdr.
- `subagent_resume` with an agy run file and a message continues the same agy conversation.
- Messages to an agy child start with `Parent: `, are folded to one line without control characters, and are not typed while its pane waits on agy's own prompt.
- Only the root conversation's Stop ends an agy run; a stop at an agy limit is an error result.
- The required Stop hook also runs when installed through a symlinked path.
- `subagent_send` to an agy child sends the message into its pane through Herdr, and its description says so.
- A run that moves to a new conversation counts queued parent messages afresh, so its Stop does not wait out the one-minute steer grace.
- A new root conversation (a model switch, `/fork`, a resume that lands on a new id) is followed to its answer, and a closed pane always ends an agy run and frees its slot.
- A resume message gets the `Parent: ` lead and folding of any parent message; nothing is typed while the pane's state cannot be read.

## 0.4.3

Same features as 0.4.0. The isolated-role test now imports the child entries itself instead of loading them through Pi's extension loader, whose transpiled second copy of each file hid real line hits from the coverage gate. 0.4.2 failed that gate and was not published.

## 0.4.2

Same code as 0.4.0. 0.4.1 failed its release check (a test pinned the package version) and was not published.

## 0.4.1

Same code as 0.4.0, which was tagged but never published (the fork's GitHub Actions were not enabled yet). This is the first release published by the trusted-publishing workflow.

## 0.4.0

- Isolated roles no longer send the user memory block from `@pify/memory` to the model, in requests or in compaction summaries.
- Children no longer wait on `@pify/memory`'s project-memory consent dialog: each launch and resume sets `PIFY_TRUST_PROJECT` from the consent already recorded for the child's working directory (empty when the project's memory was approved, `0` otherwise).
  See [Project memory in children](README.md#project-memory-in-children).

## 0.3.0

Pi roles can now set `isolated: true` to skip skills and global instructions on launch and resume while keeping project instructions.
See [Isolated Pi roles](README.md#isolated-pi-roles) for the frontmatter and launch rules.

## 0.2.0

The maintained fork is now named `@weihung1017/maestro` (formerly
`@nubl/maestro`). The rename does not change runtime behavior.

### A run's end names its run and its attempts

- `subagent_result` and `subagent_ping` details carry `id`, the run id the
  launch or resume acknowledged, so a host ties an end to its launch without
  matching names or session files.
- They also carry `attempts`: every spawned attempt in order, failed
  fallbacks included, as `{ model?, sessionFile?, elapsed }`. A host that
  books a run's spend reads each attempt's file, not only the last one's.
- A `subagent_ping` now carries `elapsed` in its details, as a result does.
  All three fields are additive; nothing else in the delivery changes.

### Tracked-run snapshot probe

- New synchronous event-bus probe `pi-herdr-agents:runs:v1`: another
  in-process extension emits `{}` and the run owner sets
  `snapshot = { version: 1, runs: [{ id, name, agent?, persistent, delivery }] }`
  with the runs it tracks now (no delivered history). No listener is needed
  by any existing behaviour. See
  [docs/tools.md](docs/tools.md#tracked-run-snapshot-pi-herdr-agentsrunsv1).
- `maestro/core/tracked-runs.ts` (new) holds the projection;
  `hasUndeliveredChildren`, the auto-exit guard for children that launch
  children, now reads it. Its behaviour and tests are unchanged.

### Idle and blocked children no longer project as running

- A live child whose turn ended stayed `active` in the Subagents widget and
  the run rows: the shared pane list proves only presence, so Herdr's
  `done`/`idle`/`blocked` never reached the lifecycle, and Pi's ended turn did
  not end the fallback active turn. Until a child's turn is known to be
  waiting, its supervisor now reads Herdr's status from the child's own pane:
  `done` or `idle` after a turn projects `waiting`, `blocked` projects
  `blocked`, `working` stays `active`. Without a Herdr status (Herdr Core, or
  a pane without agent detection), Pi's waiting or done phase projects
  `waiting`. A persistent specialist between tasks is `waiting`.
- Coarse status is still not exit evidence: a child that is done but alive
  delivers nothing and keeps its run open.

## 0.1.2 (2026-11-16)

Fixes for giuseppecrj/pi-herdr-agents#149, where every child failed with a bare
"exit code 1" because `config.json` held only `models`.

- An omitted `status` section, or an omitted `status.enabled`, now keeps the
  shipped default (enabled), as every other section already did. A present but
  malformed section still stops the load with an error naming the file and key.
- The task-model writer publishes `config.json` with mode `0600`. It already
  kept every other key; it now also keeps the file owner-only.
- A child that exits before its session starts reports its last terminal lines
  (at most 12 lines and 2,000 characters, with credential-shaped values masked)
  after the exit code, so the parent sees why it failed. Masking covers AWS
  access key IDs (`AKIA`, `ASIA` and the other documented prefixes), 40-character
  AWS secret keys (including `/` and `+`), JWTs of any length, `Authorization`
  headers in any case, and the earlier API-key, token, URL and opaque shapes.
  Rows a terminal wrapped are rejoined and masked again, so a credential split
  across rows is masked on each one. The terminal read waits at most 3 seconds.
- Copies may now carry a recorded `owned_change` (the reason and the exact blob):
  after H2 Maestro owns the source, and `check:copy-fidelity` still verifies
  the pinned original and fails on any unrecorded edit.

## 0.1.1

Corrective packaging release. No code changes.

- `engines.node` is widened from `>=26.12.1` to `>=22.19.0`, pi's own floor.
  With npm `engine-strict`, 0.1.0's `>=26.12.1` stopped Node 22 users from
  installing pi-herdr-agents. The published JavaScript passes the
  packed-tarball package tests on Node 22.19.0, and CI now runs those tests on
  Node 22 too (`node22-runtime`).
- Development and the source suite still need Node `>=26.12.1`.

## 0.1.0

First extracted release. See
[`docs/release-readiness.md`](docs/release-readiness.md).
