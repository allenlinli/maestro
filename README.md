# @weihung1017/maestro

Harness-neutral subagent engine for Pi: delegation, checked outcomes and a pluggable execution seam.

This is Wei Hung's maintained fork of [nublai/maestro](https://github.com/nublai/maestro), published as `@weihung1017/maestro`. The maintained branch is `weihung-integration`; it is based on upstream `0.1.2` and does not yet include upstream's P3 work (ExecProvider seam, OutcomeStore, worker provider, parent admission, bound checks).

## What this fork adds

Launch and delegation
- `solutionSpace` on `subagent`: the delegator describes how open-ended the work is; the child receives it as `PI_SUBAGENT_SOLUTION_SPACE`, so an extension can pick its thinking level.
- A `complex-coding` task category, and a catalog that states how an omitted model and thinking level resolve.
- Stale model references are dropped from a child's scope; an empty authenticated scope gets an explanatory error.
- Isolated roles (`isolated: true`, below).
- Children load only project memory the user approved, without a consent dialog ([below](#project-memory-in-children)).
- Launches and outcomes can name a todo item (`item`), linking the run to the delegator's plan.
- `agy/<model>` runs the Antigravity CLI as a child in a Herdr pane ([below](#agy-children)).
- `codex/<model>` runs `codex exec` as a child in a Herdr pane ([below](#codex-children)).

Lifecycle and delivery
- An unconfirmed cancel settles once the pane or process is seen gone.
- Idle and blocked live children are reported as not running.
- An extension can hold a child's exit on a settled run.
- A run's end names its id and every spawned attempt.
- Resume restores the launch's saved system prompt; routine host tools register directly so the prompt stays stable.
- Launch works under a kernel adopted across reload that passes no cancel signal.
- Tracked-run snapshot probe on the `pi-herdr-agents:runs:v1` wire protocol.
- The Pi entry exports the loaded build's version and root, for host load stamps.

Worktrees and placement
- New managed worktrees get the project's installed Pi packages, seeded in the child's cwd.
- Worktree cleanup stays off the event loop, bounds Git output and inspects only removal candidates.
- macOS: a worktree child's process identity is captured.
- `panes.minSplitCols` (below).

Packaging
- `dist/` is committed and built on `prepare`, so a Git dependency installs without lifecycle scripts.
- Fork-owned changes are recorded in `provenance/` and the fidelity gates account for them.

## Development

Develop on Node **>=26.12.1** with `npm ci`. Installed consumers need only
Node **>=22.19.0**, pi's own floor. `npm run build` emits JavaScript,
declarations and source maps into `dist/`; `npm run test:package` installs a
fresh tarball and tests the emitted package without Pi peers or TypeScript loaders.

The package root (`@weihung1017/maestro`) and `@weihung1017/maestro/engine` are the same
engine entry. `@weihung1017/maestro/engine` exposes `createRunSession`, `defaultRetainSurface` and
existing core/run-session types without Pi peers, config discovery or provider
initialization. `@weihung1017/maestro/testing` exposes the two fakes and reusable
conformance runners. These entries execute emitted JavaScript.

`@weihung1017/maestro/runtime` is the Pi-aware runtime barrel (`createDefaultRunSession`
and its option types). A terminal host composes it with an explicit
`HostSurfaceBinding` (`@weihung1017/maestro/runtime/host-surface-binding`): binding
resolution, the owning provider, a per-launch provider and the optional marker
transport. Without that binding or the closed injected-infrastructure test
composition, session creation fails. `@weihung1017/maestro/pi/child` exports the
protocol-only child extension (default; the same instance the emitted launch
entry `DEFAULT_CHILD_ENTRY_PATH` loads) and `createChildExtension(renderWidget)`
for a host's child wrapper; a host may pass that wrapper as `childEntryPath`. Entries that
import Pi or TypeBox require the optional peers; the root, `./engine` and
`./testing` stay Pi-free.

`@weihung1017/maestro/pi` exports `createPiExtension(hostOptions)`, the per-load Pi
factory for the public tools (`subagent`, `subagent_cancel`, `subagent_send`,
`caller_ping` and the rest; see [the tool reference](docs/tools.md) and
[the delegation-outcome contract](docs/delegation-outcome-contract.md)). A host
calls it once per Pi load with its `HostSurfaceBinding`, `PiPresentationHooks`
(widgets, message and tool renderers) and optional child entry/config asset
paths; the package registers nothing by itself and ships no Pi auto-discovery.
`@weihung1017/maestro/pi/extension` is the same factory as a callable default export,
for a host wrapper; it is not a zero-config extension path.

The finite `./core/*`, `./runtime/*`, `./adapters/pi/*` and `./pi/subagents/*`
compatibility families (including nested config/roles modules, the child
protocol modules and `./pi/subagents/index`, whose default delegates to the
factory) are
**internal-compat, no stability promise**. The stars describe a family, not
wildcard exports.
For tracked runs, the versioned contract is the `pi-herdr-agents:runs:v1` wire protocol; `readTrackedRuns` and its `./core/tracked-runs` module are internal-compat.
No Herdr provider, terminal widget or renderer, terminal
entry or experimental worker entry ships here.

Run `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm test`,
`npm run test:fidelity`, `npm run check:copy-fidelity`, `npm run build`,
`npm run check:boundaries`, `npm run docs:tools:check`,
`npm run test:package` and `npm pack --dry-run` before submission. Unit runs use an isolated HOME,
agent directory and credential-free environment; reports remain under ignored
`evidence/`. This fork runs no coverage gate: CI and publish skip `npm run test:coverage`.
See [the extraction plan](docs/plan/extraction.md) and
[provenance records](provenance/README.md) for pins, coverage and later gates.

## Isolated Pi roles

Set `isolated: true` in a role's frontmatter to start it without Pi's discovered or configured skills and without the context file from Pi's agent directory (normally `~/.pi/agent/AGENTS.md` or `CLAUDE.md`).
Pi still loads project instructions from the child's working directory and its ancestors, and the role keeps its usual tools, extensions, model and thinking level.
Omit `skills:` (and its `skill:` alias) from an isolated role; passing `skills` at launch is also an error.
An isolated role cannot use `session-mode: fork` or launch with `fork: true`: a fork copies the parent's conversation, including its system messages.
Use `lineage-only` to record the parent session without copying its messages.
Resuming the session keeps its original isolation setting even if the role definition changes.
An isolated child's model requests and compaction summaries also leave out the user memory block that `@pify/memory` injects (custom message type `memory-context`); its memory tools stay available.
Isolation does not restrict filesystem access.

## Project memory in children

`@pify/memory` asks before loading a project's own memory file, and a child has nobody to answer.
Every fresh or resumed child therefore gets `PIFY_TRUST_PROJECT` set from the consent the user already gave in `<agent dir>/pify-project-consent.json` for the child's working directory, so a child never asks about project memory and never loads unapproved project memory.
When the project's memory was approved, the variable is set empty, which `@pify` treats as unset: the remembered answers decide, each for its own kind of file.
Otherwise it is `0`, which also refuses the project's other `@pify` files in that child, such as the agent definitions `@pify/subagent` and `@pify/swarm` load.
A value left in the pane's shell never reaches the child.
Maestro reads the consent file but never writes it, and Pi's own project-trust refusal still wins.
Before launch or resume, a Pi child keeps the nearest saved trust decision for its working directory or any ancestor.
If project resources need trust and no decision exists, Maestro checks the child's global `defaultProjectTrust` setting.
With `ask`, Maestro records trust for the child's working directory in `<agent dir>/trust.json`, never for its parent.
With `always` or `never`, Maestro writes nothing; `never` is reported as a refusal, as is an explicit saved refusal.
If Pi cannot read or parse its global settings, it falls back to `ask`; Maestro then writes nothing and stops the launch with an error naming the settings file and a bounded reason (an error code, `invalid JSON`, or `unreadable`), never the file's text.
This does not grant consent to project memory.
A worktree handoff, which the user drives, is left to ask as usual.

## agy children

A `subagent` whose model is `agy/<model>` (for example `agy/Gemini 3.8 Flash (Medium)`) launches the unmodified Antigravity CLI in its own Herdr pane:
`agy --settings <session settings> -i "<brief>" --model <id>`, plus `--effort` when the request or role sets `thinking` explicitly (`off` maps to `none`, `minimal` to `low`).
agy owns its model list and its login, so `agy/` refs skip Pi's model registry, authentication and model scope.
Maestro passes the child's physical working directory as the sole `trustedWorkspaces` entry in agy's session-only `--settings`; it does not change the user's saved workspaces or approve commands.
The launch script records the trusted directory.
Maestro resolves the requested ID or display name with `agy models` and sets `model` to its display name in the same session settings: agy 1.5.27's interactive mode can keep the user's previous model when given just `--model <id>`.
“Model used” comes only from the last `PLANNER_RESPONSE.model` in the current transcript turn; a different ID produces a warning, and a missing ID leaves the used model unreported.
Maestro never reads agy's credentials, passes `--dangerously-skip-permissions`, or replaces agy's system prompt: the brief is agy's first user message.
Each run is one whole task; Pi never drives agy turn by turn.

**Channel.** The parent and an agy child talk only through Herdr.
The parent reaches the child by typing into its pane (`herdr pane run`: the text, then Enter); `send` on the run session routes a message for an agy child this way, and so does the `subagent_send` tool.
Every message starts with `Parent: `, so a leading `/` or `!` is never an agy command, and newlines and other control characters are folded into spaces, so a message is never submitted in parts.
While Herdr reports the pane blocked (agy's own permission prompt), or its state cannot be read, nothing is typed and `send` fails with the reason: that prompt is answered in the pane, never by a parent message.
The state is read just before typing, so a prompt that opens in that moment can still receive the text.
The child runs no command to reach its parent. It ends every turn with one block as the last part of its final message:

```
=== MAESTRO REPORT BEGIN ===
<what it did, what it checked, what is left>
=== MAESTRO REPORT END ===
```

or, when it needs a decision before going on,

```
=== MAESTRO QUESTION BEGIN ===
<one question, the options, its recommendation>
=== MAESTRO QUESTION END ===
```

A report becomes the run's `subagent_result`; a question becomes a `subagent_ping`, answered with `subagent_resume` on the run file, which continues the same agy conversation (`agy --conversation <id>`).
An agy resume needs a `message`, which gets the same lead and folding: started without one, agy waits for input and never ends the run.
A final message without a block is delivered as it stands.

**Completion.** The hook is required: without it an interactive agy never ends its run, which then lasts until it is cancelled or agy exits.
The host installs [`dist/maestro/adapters/agy/stop-hook.js`](maestro/adapters/agy/stop-hook.ts) once in `~/.gemini/config/hooks.json` as a flat `Stop` entry, and optionally a `SessionStart` entry, which records the conversation early for resumes and progress:

```json
{
  "maestro-agy": {
    "SessionStart": [{ "command": "node '<maestro>/dist/maestro/adapters/agy/stop-hook.js'" }],
    "Stop": [{ "command": "node '<maestro>/dist/maestro/adapters/agy/stop-hook.js'" }]
  }
}
```

The hook does nothing unless `MAESTRO_AGY_RUN` is set, which only a Maestro launch sets, so the user's own agy sessions are untouched.
It also ignores the Stop and session start of agy's own subagents (a payload whose `rootConversationId` differs from its `conversationId`), and the parent ignores any record that names a different root. Otherwise the newer of the session-start and stop records names the run's conversation, so a new root conversation (a model switch, `/fork`, a resume that lands on a new id) is followed to its answer. A closed pane or an agy exit always ends the run.
When agy stops fully idle (`fullyIdle: true`; `continuationActive` is ignored), it writes `<run file>.stop.json` with the conversation id and transcript path, then `<run file>.exit`, the completion sidecar Pi children also use, and reports the pane idle to Herdr.
A stop at a limit (`MAX_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED`, `MAX_FORCED_INVOCATIONS`, `TERMINAL_CUSTOM_HOOK`) or on `ERROR` is an error result: the task may be unfinished.
An Escape (`USER_CANCELED`) leaves the run open.
The parent reads the final message from agy's transcript: the last `PLANNER_RESPONSE` with content and no tool calls after the last user input.
Only when the transcript has no final message does it read the pane (`herdr pane read`), and there it takes a block only after the last text the parent typed (compared without whitespace, since the pane wraps lines) and never the brief's example blocks.
When agy exits non-zero before answering (login, model, cwd), the pane's last lines are relayed with the result.
A turn that ended before agy took a queued message from the parent is not the run's end: the parent waits up to a minute for that message's turn.

**Files.** The run file `<session dir>/artifacts/<parent session>/agy-runs/<name>-<id>.agy.json` is the child's session file in results and the path to resume.
The launch script goes to the usual `subagent-scripts/` folder.

**Limits.**
- At most two agy children run at once on the machine; a third launch is refused. The slots live in `<agent dir>/herdr-agents/agy-slots/` and are freed when a run ends, its pane closes, or the Pi that launched it exits.
- The child starts in the request's `cwd`, else the role's `cwd` (relative to the agent dir), else the parent's cwd, as a Pi child does.
- No managed worktrees (pass a checkout as `cwd`), persistent specialists, notices, conversation forks, supplied panes, environment overrides or Herdr Core native execution.
- No Pi tools, skills, role system prompt, child accept sidecar or `caller_ping`; an `accept` check runs in the parent after the run.
- A fallback list cannot mix `agy/` and Pi models.

## codex children

A `subagent` whose model is `codex/<model>` (for example `codex/gpt-6.3-astra`) runs the Codex CLI non-interactively in its own Herdr pane:

```
cd <cwd> && codex exec --json --skip-git-repo-check -m <model> -C <cwd> \
  -o <run file>.last.md - < <prompt file> > <run file>.events.jsonl
```

Every value in the line is shell-quoted.
Codex owns its model list, its login and its behaviour, so `codex/` refs skip Pi's model registry, authentication and model scope, and Maestro never reads Codex's credentials.
Maestro passes only the model: the sandbox, approvals, reasoning effort, tools and MCP servers all come from the user's Codex configuration (`~/.codex/config.toml`). Maestro launches the run and collects its result, as it does for agy.
The `codex` provider name is taken by this harness: a Pi provider of that name cannot be reached through `subagent`.
`codex exec -m` runs the named model or fails, so the requested model is reported as the model used.

**Prompt.** The prompt reaches `codex exec` on stdin (`-`), never as an argument, so no process listing shows the task.
It is the brief: the child's name and run id, that its final message is its result, the question block below, then the role's body (or the request's `systemPrompt`) under `Role instructions:`, then the task.
Codex's own system prompt and its `AGENTS.md` handling are unchanged.

**Role frontmatter.**
- `model: codex/<model>` selects the harness.
- `thinking:` is not passed on; Codex's configured reasoning effort applies.
- `tools:`, `deny-tools:`, `skills:`, `isolated:` and the other Pi settings do not apply: Codex has its own tools.
- A role that must not edit files says so in its body; Maestro sets no sandbox. Codex's configuration decides what a child may write: with an approval reviewer configured (`approvals_reviewer = "auto_review"`), even a `read-only` sandbox let a test child write a file.

**Result.** After `codex exec` exits, the launch line writes its exit code to `<run file>.code`, then the completion sidecar `<run file>.exit` that Pi children also use, then prints the usual sentinel.
On exit 0, the last message (`-o`) is the result. A question block at its end becomes a `subagent_ping`:

```
=== MAESTRO QUESTION BEGIN ===
<one question, the options, its recommendation>
=== MAESTRO QUESTION END ===
```

A report block, as agy children write, is unwrapped; any other message is delivered as it stands.
On a non-zero exit, the failed turn's message from the `--json` events (`turn.failed`, else the last top-level `error`) is the error. When the events carry none (a login, flag or cwd failure), the pane's last lines are relayed.
A pane that closes before codex exits ends the run with the host's error.

**Resume.** The run file keeps Codex's session id from the `thread.started` event.
`subagent_resume` with the run file and a `message` runs `codex exec resume <session id> -` with the message on stdin and the same model, in a new pane and a new run file. The run file records the launch's resolved thinking level and its source, which the resume reports unchanged; Codex is given neither.
A resume needs a message.

**Steering.** `codex exec` reads its whole prompt before it starts, so a running codex child takes no message: `send` and `subagent_send` refuse with the reason, and nothing is typed into the pane.
It has no turn to interrupt either: `subagent_interrupt` is refused. Cancel the run instead; its Codex session stays resumable.

**Files.** The run file `<session dir>/artifacts/<parent session>/codex-runs/<name>-<id>.codex.json` is the child's session file in results and the path to resume. The `.events.jsonl`, `.last.md` and `.code` files sit beside it; the prompt goes to `context/` and the launch script to `subagent-scripts/`.

**Limits.**
- The child starts in the request's `cwd`, else the role's `cwd` (relative to the agent dir), else the parent's cwd, as a Pi child does.
- No managed worktrees (pass a checkout as `cwd`), persistent specialists, notices, conversation forks, supplied panes, environment overrides or Herdr Core native execution.
- No Pi tools, skills, child accept sidecar or `caller_ping`; an `accept` check runs in the parent after the run.
- A fallback list cannot mix `codex/` with `agy/` or Pi models.
- `codexCommand` in the run-session options names the executable; the default is `codex` on `PATH`.

## Pane configuration

`panes.minSplitCols` sets the minimum number of usable columns the caller keeps after a right split. It defaults to 80 and accepts positive safe integers. If the legacy Herdr host cannot confirm that width, it uses grouped placement instead. Down splits leave the width unchanged, so they do not use this setting.

## Publishing

Releases publish to npm from GitHub Actions with npm trusted publishing (OIDC). No npm token is stored in this repository.

Releases come from `weihung-integration`, never from `main`, which only mirrors upstream. Do not publish from a laptop.

1. Bump `version` in `package.json` on `weihung-integration` and push it.
2. Tag that commit `vX.Y.Z` to match the version and push the tag.
3. `.github/workflows/publish.yml` on the tagged commit checks the tag against `package.json`, installs the lockfile, validates, builds and tests an installed tarball before publishing. Prerelease versions publish under `next`; stable versions keep `latest`. The `npm-publish` environment can require an approval.

The repository is public, so npm attaches a provenance statement to every release.
