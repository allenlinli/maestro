import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { SpawnOptions, ResumeOptions } from "../core/harness-adapter.ts";
import type {
	AgentHandle,
	Task,
	Role,
	SubagentLifecycle,
	ActivityReadResult,
	CompletionEvidence,
} from "../core/types.ts";
import type { SurfaceProvider } from "../core/surface-provider.ts";
import { PiHarnessAdapter } from "../adapters/pi/pi-harness-adapter.ts";
import { AgyHarnessAdapter } from "../adapters/agy/agy-harness-adapter.ts";
import { isAgyRunFile } from "../adapters/agy/protocol.ts";
import { CodexHarnessAdapter } from "../adapters/codex/codex-harness-adapter.ts";
import { isCodexRunFile } from "../adapters/codex/protocol.ts";
import {
	launchOperationsFromSurface,
	type PiLaunchOperations,
} from "../adapters/pi/launch-operations.ts";
import { launchPiWorktreeHandoff } from "../adapters/pi/launch.ts";
import {
	createWorktreeOperations,
	createWorktreeCleanupOperations,
} from "./worktree-operations.ts";
import {
	worktreeResultState,
	type WorktreeOperations,
} from "../core/worktree.ts";
import {
	getNewEntries,
	findLastAssistantSummary,
	findObservedSessionRuntime,
	inspectNoProgressSessionTail,
	type AttributedSummary,
} from "../adapters/pi/session.ts";
import {
	assertManagedWorktreesSupported,
	managedWorktreeRefusal,
} from "../core/platform-support.ts";
import {
	assertSameHerdrBinding,
	type HerdrBinding,
} from "../core/config/herdr-config.ts";
import { createPiScriptShellResolver } from "../adapters/pi/script-shell.ts";
import { readSubagentActivityFile } from "../adapters/pi/activity-file.ts";
import { projectActivity } from "../core/activity.ts";
import {
	markCompletionDetected,
	markCompleted,
	markFailed,
	markDelivery,
	observeActivity,
	projectLifecycle,
} from "../core/lifecycle.ts";
import { FileWakeRegistry } from "../core/wake.ts";
import { SupervisionCoordinator } from "../core/supervision.ts";
import {
	AGY_PROVIDER,
	CODEX_PROVIDER,
	assertModelInScope,
	assertSingleHarness,
	fallbackPlan,
	isThinkingLevel,
	resolveRuntimePlan,
	resolveRuntimePlans,
	usedRuntimeModel,
	type ResolvedRuntimePlan,
} from "../core/routing.ts";
import { childModelScope } from "../adapters/pi/launch-command.ts";
import { loadPaneConfig } from "../core/config/pane-config.ts";
import { DelegatedMarkers, type DelegatedMarker } from "./delegated-marker.ts";
import {
	createRunSession,
	type RunSession,
	type RunObservation,
	type OwnedRunAttempt,
	type PreparedRun,
} from "./run-session.ts";
import { createPiPersistentIO } from "./pi-persistent-io.ts";
import {
	appendOutcomeLedger,
	ledgerOutcome,
	outcomeLedgerFile,
	runParentAcceptCheck,
} from "./accept-recheck.ts";
import { WORK_ITEM_PATTERN } from "../core/accept.ts";
import { isString } from "../core/config/type-guards.ts";
import { runAcceptCommand } from "../adapters/pi/accept-runner.ts";
import {
	terminateAcceptChecks,
	type AcceptCheckOwner,
} from "../adapters/pi/accept-groups.ts";
import type {
	DefaultRunSessionOptions,
	PiCompletedMetadata,
	PiLaunchInput,
	PiLaunchSnapshot,
	PiResumeInput,
	PiRunRecord,
	PiRunSession,
	PiRunSessionInfrastructure,
	PiSettlementIO,
	PiSpawnedAttempt,
	PiStartedMetadata,
	PiWorktreeHandoff,
} from "./pi-run-session-types.ts";

// pi-herdr-agents extension; no owning session required
export function observePiActivity(
	input: { id: string; activityFile?: string; lifecycle: SubagentLifecycle },
	observedAt: number,
): RunObservation & { activityRead: ActivityReadResult } {
	const read = input.activityFile
		? readSubagentActivityFile(input.activityFile, input.id)
		: projectActivity(undefined);
	const lifecycle = observeActivity(input.lifecycle, read, observedAt);
	return {
		kind: "refresh",
		observedAt,
		lifecycle,
		projection: projectLifecycle(lifecycle, observedAt),
		activity: read.ok ? read.activity : undefined,
		activityRead: read,
	};
}

// pi-herdr-agents extension
interface PiEntry {
	record: PiRunRecord;
	started: PiStartedMetadata;
	completed?: PiCompletedMetadata;
	readResumeResult?: PiSettlementIO["readResumeResult"];
	marker?: DelegatedMarker;
}
// The previous facade carries its live composition explicitly across module replacement.
// No module-local lookup can accidentally rediscover an owner.
const OWNER = Symbol.for("pi-herdr-agents/PiRunSession-owner");
// pi-herdr-agents extension
interface PiSessionOwner {
	binding: HerdrBinding;
	options: DefaultRunSessionOptions;
	roles: Role[];
	// Only acquisitions currently in flight; control reservation is kernel-owned.
	pending: Set<{ taskId: string; suppressed: boolean }>;
	resumePi(input: PiResumeInput): Promise<AgentHandle>;
	kernel: RunSession;
	entries: Map<string, PiEntry>;
	infrastructure: Pick<
		PiRunSessionInfrastructure,
		"surfaceProvider" | "supervision" | "processProbe" | "acceptRunner"
	>;
	worktreeOperations: WorktreeOperations;
	/** Absent outside Herdr: without a socket nothing can be marked. */
	markers?: DelegatedMarkers;
	/** Owns this composition's parent re-checks; a quit terminates them. */
	acceptChecks?: AcceptCheckOwner;
}

// A detached close can outlive settlement without capturing a child, metadata,
// adapter, current hook binding or the composition registry.
function temporarySurfaceRelease(
	provider: SurfaceProvider,
	surface: string,
): () => Promise<void> {
	return async () => {
		// Suppression may release before a watcher observes native exit. Like a
		// legacy pane close, stop the owned program, but remove its record only
		// after independent exit confirmation and delivery/suppression gating.
		await provider.nativeExecution?.terminate(surface);
		await provider.closeSurface(surface);
	};
}

// weihung fork: agy harness. Closing an agy pane also frees its parallelism slot.
function agySurfaceRelease(
	close: () => Promise<void>,
	owner: AgyHarnessAdapter,
	handle: AgentHandle,
): () => Promise<void> {
	const releaseSlot = owner.slotReleaser(handle);
	return async () => {
		try {
			await close();
		} finally {
			releaseSlot();
		}
	};
}

function createDelegatedMarkers(
	options: DefaultRunSessionOptions,
): DelegatedMarkers | undefined {
	const transport = options.infrastructure
		? {
				write: options.infrastructure.markerWriter,
				readSession: options.infrastructure.markerSessionReader,
			}
		: options.hostSurface!.markers?.();
	return transport?.write && transport.readSession
		? new DelegatedMarkers({
				write: transport.write,
				readSession: transport.readSession,
			})
		: undefined;
}

/** Host diagnostics stay host; only text the child wrote is child-error. */
function errorProvenance(
	source: CompletionEvidence["errorSource"],
): "child-error" | "host" {
	return source === "child" ? "child-error" : "host";
}

// weihung fork: agy harness, codex harness. A launch's owner is a Pi, an agy or
// a codex adapter.
type OwningAdapter = PiHarnessAdapter | AgyHarnessAdapter | CodexHarnessAdapter;

// weihung fork: agy harness, codex harness. A run file names its harness.
const isPaneRunFile = (path: string) =>
	path.endsWith(".agy.json") || path.endsWith(".codex.json");

// weihung fork: agy harness, codex harness. The child's final message (an
// agy report block, Codex's last message) is its result.
function agySummary(
	evidence: CompletionEvidence | undefined,
): AttributedSummary | undefined {
	if (evidence?.finalMessage?.text.trim())
		return { summary: evidence.finalMessage.text, summarySource: "child" };
	return undefined;
}

// Capture only resume presentation scalars, not the child or its owning registry.
function resumeResultReader(
	sessionFile: string,
	cursor: number,
	exitCode: number,
	errorMessage: string | undefined,
	errorSource: CompletionEvidence["errorSource"],
): NonNullable<PiSettlementIO["readResumeResult"]> {
	return () => ({
		...(findLastAssistantSummary(getNewEntries(sessionFile, cursor)) ?? {
			summary: errorMessage
				? `Subagent error: ${errorMessage}`
				: exitCode === 0
					? "Resumed session exited without new output"
					: `Resumed session exited with code ${exitCode}`,
			summarySource: errorProvenance(errorSource),
		}),
		sessionFile,
	});
}

// pi-herdr-agents extension
export function createDefaultRunSession(
	options: DefaultRunSessionOptions,
	previous?: PiRunSession,
): PiRunSession {
	// SAFETY: this factory alone attaches its private symbol owner to Pi facades.
	const adopted =
		previous &&
		(previous as PiRunSession & { [OWNER]?: PiSessionOwner })[OWNER];
	if (previous && !adopted)
		throw new Error(
			"Previous PiRunSession does not carry its owning composition.",
		);
	if (
		options.infrastructure &&
		options.infrastructure.launchOperations.nativeExecution !==
			options.infrastructure.surfaceProvider.nativeExecution
	)
		throw new Error(
			"Pi owning provider and launch operations must use the same native execution binding",
		);
	if (!options.infrastructure && !options.hostSurface)
		throw new Error("Pi run session requires a host surface binding");
	// Injected infrastructure is a closed world: never inspect ambient Core sockets.
	const binding: HerdrBinding = options.infrastructure
		? { backend: "legacy" }
		: options.hostSurface!.resolve(
				options.configDir,
				options.configExamplePath,
				options.platform,
			);
	if (adopted) {
		assertSameHerdrBinding(adopted.binding, binding);
		const previousNative =
			adopted.infrastructure.surfaceProvider.nativeExecution;
		const nextNative = options.infrastructure?.surfaceProvider.nativeExecution;
		if (options.infrastructure && previousNative !== nextNative)
			throw new Error("Injected native execution binding changed; restart Pi");
	}
	let state: PiSessionOwner;
	let resumePi: (input: PiResumeInput) => Promise<AgentHandle>;
	if (adopted) {
		state = adopted;
		const supervision = state.infrastructure.supervision;
		if (supervision.setForcePolling) {
			supervision.setForcePolling(options.forcePolling);
		} else if (
			(supervision.diagnostics().mode === "polling(forced)") !==
			options.forcePolling
		) {
			// An owner created before live reconfiguration cannot transfer its
			// registrations safely. Never silently replace it or ignore config.
			throw new Error(
				"Cannot change supervision.forcePolling on a pre-upgrade coordinator. Let active children finish, then restart Pi to apply it.",
			);
		}
		state.options = options;
		state.roles.splice(0, state.roles.length, ...options.roles);
	} else {
		// Configured placement belongs to each new launch; the coordinator alone owns
		// this explicitly injected registry. Injected infrastructure already owns one.
		const provider =
			options.infrastructure?.surfaceProvider ??
			options.hostSurface!.createProvider(
				binding,
				loadPaneConfig(
					join(options.configDir, "herdr-agents"),
					options.configExamplePath,
				),
				// No launch context here, so project settings are untrusted.
				createPiScriptShellResolver({
					cwd: process.cwd(),
					projectTrusted: false,
				}),
			);
		const wake = options.infrastructure ? undefined : new FileWakeRegistry();
		const supervision =
			options.infrastructure?.supervision ??
			new SupervisionCoordinator(
				async () => {
					try {
						return {
							complete: true,
							panes: (await provider.listSurfaces()).map((s) => ({
								paneId: s.id,
								workspaceId: s.workspaceId ?? "",
							})),
						};
					} catch {
						return { complete: false, panes: [] };
					}
				},
				(id) => provider.inspectSurface(id),
				options.forcePolling,
				wake,
			);
		const infrastructure = options.infrastructure ?? {
			surfaceProvider: provider,
			supervision,
		};
		const entries = new Map<string, PiEntry>();
		const roles = [...options.roles];
		const pending = new Set<{ taskId: string; suppressed: boolean }>();
		// The operations always supply an actual owning adapter. The lazy default is
		// an actual Pi adapter too, only constructed if the generic default is used.
		const kernel = createRunSession({
			get adapter() {
				return adapter(state.options.getLaunchSnapshot());
			},
			roles,
			cwd: process.cwd(),
			terminationRecheckMs: options.infrastructure?.terminationRecheckMs,
			operations: {
				async prepare(task, role) {
					if (task.worktree)
						assertManagedWorktreesSupported(state.options.platform);
					const snapshot = state.options.getLaunchSnapshot();
					if (!snapshot.parentRuntime)
						throw new Error("Pi launch requires the active parent runtime");
					const plans = resolveRuntimePlans(
						task.runtime ?? {},
						role.defaults ?? {},
						snapshot.parentRuntime,
						snapshot.modelRegistry,
					);
					for (const candidate of task.runtime?.fallbacks ?? [])
						plans.push(
							resolveRuntimePlan(
								candidate,
								role.defaults ?? {},
								snapshot.parentRuntime,
								snapshot.modelRegistry,
							),
						);
					const [first, ...rest] = plans;
					if (!first) throw new Error("No resolved runtime plans");
					const id = randomUUID();
					return prepare(
						{
							task,
							role,
							plans: [first, ...rest],
							resolved: {
								agent: role.name || undefined,
								cwd: task.cwd,
								tools: task.tools?.join(","),
							},
							identity: {
								id,
								logicalId: id,
								generationId: randomUUID(),
								taskId: randomUUID(),
							},
						},
						snapshot,
					);
				},
				resume: acquireResume,
			},
			hooks: {
				async onSpawned(_handle, task) {
					const entry = entries.get(task.id)!;
					await state.options.hooks.onSpawned?.(
						entry.record,
						entry.started,
						task,
					);
				},
				onCancelState(handle, task, cancelState) {
					// The kernel owns the intent; project it onto whichever owner is
					// current, including one transferred after the cancel call.
					const entry = entries.get(task.id);
					if (
						entry &&
						entry.record.id === handle.id &&
						entry.record.sessionFile === handle.sessionId
					)
						entry.record.cancelState = cancelState;
				},
				onObserved(_handle, _projection, observation) {
					const entry = [...entries.values()].find(
						(e) =>
							e.record.id === _handle.id &&
							e.record.sessionFile === _handle.sessionId,
					);
					if (entry) observed(entry.record, observation);
				},
				async onSettled(result, task) {
					const entry = entries.get(task.id)!;
					// Exhausted acquisition failures are attached by the generic kernel after
					// the last real attempt was finalized; preserve its original raw text.
					const completed = { ...entry.completed!, run: result };
					if (result.evidence?.errorMessage !== undefined)
						completed.errorMessage = result.evidence.errorMessage;
					if (result.cancellation) {
						// A cancel can settle after a retryable attempt was finalized with
						// its natural error; present the run's actual cancelled outcome.
						completed.summary = "Subagent cancelled.";
						completed.summarySource = "host";
						completed.error = "cancelled";
						completed.exitCode = 1;
						completed.sessionFile = entry.record.sessionFile;
						completed.errorMessage = undefined;
						completed.ping = undefined;
					}
					entry.completed = completed;
					try {
						const decision = await state.options.hooks.onSettled(
							entry.record,
							completed,
							task,
							entry.readResumeResult
								? { ...io, readResumeResult: entry.readResumeResult }
								: io,
						);
						entry.record.lifecycle = markDelivery(
							entry.record.lifecycle,
							decision === "suppressed" ? "suppressed" : "delivered",
						);
						return decision;
					} finally {
						entries.delete(task.id);
					}
				},
			},
		});
		// Reserve through kernel.resume before any transcript read or adapter creation.
		resumePi = async (input) => {
			const task: Task = {
				id: input.taskId,
				name: input.name,
				prompt: input.message ?? "resumed session",
				role: "",
				cwd: process.cwd(),
			};
			try {
				return await kernel.resume({
					task,
					name: input.name,
					sessionId: input.sessionPath,
					message: input.message,
					autoExit: input.autoExit,
				});
			} finally {
				prune(task.id);
			}
		};
		state = {
			binding,
			options,
			kernel,
			entries,
			infrastructure,
			roles,
			pending,
			resumePi,
			worktreeOperations:
				options.infrastructure?.worktreeOperations ??
				options.infrastructure?.launchOperations.worktree ??
				createWorktreeOperations(),
		};
	}
	// Replacements must invoke the original kernel's invocation closure, which
	// reads this shared current binding, not the old facade's options.
	if (adopted)
		resumePi = (input) => {
			if (!isPaneRunFile(input.sessionPath)) return state.resumePi(input);
			return resumeAfterReload({
				task: {
					id: input.taskId,
					name: input.name,
					prompt: input.message ?? "resumed session",
					role: "",
					cwd: process.cwd(),
				},
				name: input.name,
				sessionId: input.sessionPath,
				message: input.message,
				autoExit: input.autoExit,
			});
		};
	// Live markers and their sequence survive a reload with their runs.
	if (
		state.binding.backend === "legacy" &&
		!state.infrastructure.surfaceProvider.nativeExecution
	)
		state.markers ??= createDelegatedMarkers(options);
	const acceptChecks = (state.acceptChecks ??= {
		label: "parent run session",
	});

	function prune(id: string) {
		if (!state.kernel.getTask(id)) state.entries.delete(id);
	}
	function live(id: string): PiEntry | undefined {
		prune(id);
		return state.entries.get(id);
	}
	function record(id: string): PiRunRecord {
		const value = live(id)?.record;
		if (!value) throw new Error(`Task "${id}" has no active Pi owner.`);
		return value;
	}
	function hydrate(
		child: PiRunRecord,
		at: number,
		kind: RunObservation["kind"],
	): RunObservation {
		const read = readSubagentActivityFile(child.activityFile, child.id);
		child.lifecycle = observeActivity(child.lifecycle, read, at);
		return {
			kind,
			observedAt: at,
			lifecycle: child.lifecycle,
			projection: projectLifecycle(child.lifecycle, at),
			activity: read.ok ? read.activity : undefined,
			activityRead: read,
		};
	}
	function observed(child: PiRunRecord, observation: RunObservation) {
		const entry = [...state.entries.values()].find(
			(candidate) => candidate.record === child,
		);
		if (child.lifecycle.delivery === "suppressed" || !entry) return;
		entry.marker?.renew();
		if (observation.kind === "local-evidence" && child.persistent) {
			try {
				state.options.persistent.drain(child, io);
			} catch {
				/* unread event retries on a later wake */
			}
		}
		state.options.hooks.onObserved?.(child, observation);
	}
	function launchOperations(snapshot: PiLaunchSnapshot): PiLaunchOperations {
		return {
			...(state.options.infrastructure?.launchOperations ??
				launchOperationsFromSurface(
					state.binding.backend === "core"
						? state.infrastructure.surfaceProvider
						: state.options.hostSurface!.createLaunchProvider(snapshot),
					snapshot.paneConfig,
				)),
			worktree: state.worktreeOperations,
		};
	}
	function adapter(snapshot: PiLaunchSnapshot): PiHarnessAdapter {
		return new PiHarnessAdapter({
			onRolePackDiscovered: state.options.onRolePackDiscovered,
			childEntryPath: state.options.childEntryPath,
			surface: state.infrastructure.surfaceProvider,
			paneConfig: snapshot.paneConfig,
			modelRegistry: snapshot.modelRegistry,
			parent: snapshot.parent,
			parentRuntime: snapshot.parentRuntime,
			supervision: state.infrastructure.supervision,
			processProbe: state.infrastructure.processProbe,
			operations: launchOperations(snapshot),
			onObservation(child, kind) {
				const at = Date.now();
				// Local evidence only drains events. Tick/refresh still hydrate fresh
				// activity; preserve the callback without another activity-file parse.
				observed(
					child,
					kind === "local-evidence"
						? {
								kind,
								observedAt: at,
								lifecycle: child.lifecycle,
								projection: projectLifecycle(child.lifecycle, at),
							}
						: hydrate(child, at, kind),
				);
			},
		});
	}
	// weihung fork: agy harness
	function agyAdapter(snapshot: PiLaunchSnapshot): AgyHarnessAdapter {
		return new AgyHarnessAdapter({
			surface: state.infrastructure.surfaceProvider,
			operations: launchOperations(snapshot),
			parent: snapshot.parent,
			supervision: state.infrastructure.supervision,
			slotDirectory: join(state.options.configDir, "herdr-agents", "agy-slots"),
			command: state.options.agyCommand,
			onObservation(child, kind) {
				const at = Date.now();
				observed(child, hydrate(child, at, kind));
			},
		});
	}
	// weihung fork: codex harness
	function codexAdapter(snapshot: PiLaunchSnapshot): CodexHarnessAdapter {
		return new CodexHarnessAdapter({
			surface: state.infrastructure.surfaceProvider,
			operations: launchOperations(snapshot),
			parent: snapshot.parent,
			supervision: state.infrastructure.supervision,
			command: state.options.codexCommand,
			onObservation(child, kind) {
				const at = Date.now();
				observed(child, hydrate(child, at, kind));
			},
		});
	}
	async function acquireResume(
		resumeOptions: ResumeOptions,
		task: Task,
	): Promise<OwnedRunAttempt> {
		const acquisition = { taskId: task.id, suppressed: false };
		state.pending.add(acquisition);
		try {
			const snapshot = state.options.getLaunchSnapshot();
			const agy = isAgyRunFile(resumeOptions.sessionId);
			// weihung fork: codex harness
			const codex = !agy && isCodexRunFile(resumeOptions.sessionId);
			const cursor =
				agy || codex ? 0 : getNewEntries(resumeOptions.sessionId, 0).length;
			const owner = agy
				? agyAdapter(snapshot)
				: codex
					? codexAdapter(snapshot)
					: adapter(snapshot);
			const handle = await owner.resume(resumeOptions);
			task.cwd = handle.cwd;
			return acquired(
				task,
				snapshot.parent.sessionId,
				owner,
				handle,
				[],
				[],
				[],
				undefined,
				cursor,
				acquisition.suppressed,
			);
		} finally {
			state.pending.delete(acquisition);
		}
	}

	// Old kernels cannot replace their closed-over resume operation. Their
	// prepared-attempt port still reserves and supervises this real resume on
	// the same kernel, without passing a run file to the old Pi adapter.
	async function resumeAfterReload({
		task,
		...opts
	}: ResumeOptions & { task: Task }) {
		let attemptFailure: { cause: unknown } | undefined;
		try {
			return await state.kernel.spawn(task, {
				role: {
					name: "",
					version: "1",
					description: "",
					systemPrompt: "",
					allowedTools: [],
				},
				persistent: false,
				candidates: [],
				async spawnAttempt(_spawn, _index, acquisitionSignal) {
					try {
						return await acquireResume({ ...opts, acquisitionSignal }, task);
					} catch (cause) {
						attemptFailure = { cause };
						throw cause;
					}
				},
			});
		} catch (error) {
			// A legacy kernel wraps a failed prepared attempt as exhausted model
			// fallbacks. This was a single resume. Keep other kernel failures
			// (cancellation, suppression, reservation, dispatch uncertainty) intact.
			if (
				attemptFailure &&
				error instanceof Error &&
				error.message.startsWith(
					"Subagent could not launch with any configured model.",
				)
			)
				throw attemptFailure.cause;
			throw error;
		} finally {
			prune(task.id);
		}
	}

	function acquired(
		task: Task,
		parent: string,
		owner: OwningAdapter,
		handle: AgentHandle,
		attempts: string[],
		failures: { model: string; error: string }[],
		spawned: PiSpawnedAttempt[],
		warning?: string,
		cursor?: number,
		suppressed = false,
	): OwnedRunAttempt {
		const child: PiRunRecord & { ownsSurface: boolean } =
			owner.getRunningChild(handle);
		const agy = owner instanceof AgyHarnessAdapter;
		// weihung fork: codex harness. A codex run file is no Pi transcript either.
		const paneHarness = agy || owner instanceof CodexHarnessAdapter;
		const entry: PiEntry = {
			record: child,
			started: {
				id: child.id,
				name: child.name,
				...(task.item !== undefined && { item: task.item }),
				task: child.task,
				agent: child.agent,
				sessionFile: child.sessionFile,
				launchScriptFile: child.launchScriptFile,
				model: child.runtimePlan?.model,
				thinking: child.runtimePlan?.thinking,
				runtimePlan: child.runtimePlan,
				worktree: child.worktree,
				warning,
				status: child.launchFailure ? "uncertain" : "started",
				launchFailure: child.launchFailure,
			},
		};
		if (suppressed)
			child.lifecycle = markDelivery(child.lifecycle, "suppressed");
		else {
			entry.marker = state.markers?.attach(child);
			state.entries.set(task.id, entry);
		}
		return {
			handle,
			adapter: owner,
			persistent: child.persistent ?? false,
			closeTemporarySurface: child.ownsSurface
				? agy
					? agySurfaceRelease(
							temporarySurfaceRelease(
								state.infrastructure.surfaceProvider,
								child.surface,
							),
							owner,
							handle,
						)
					: temporarySurfaceRelease(
							state.infrastructure.surfaceProvider,
							child.surface,
						)
				: undefined,
			observe: (at) => hydrate(child, at, "refresh"),
			finalize: async (result, _task, control) => {
				// Clear before delivery; a retained worktree root keeps its pane.
				entry.marker?.retire();
				const at = Date.now();
				let evidence = result.evidence;
				if (evidence)
					child.lifecycle = markCompletionDetected(
						child.lifecycle,
						evidence,
						at,
					);
				// A rejected adapter wait follows the shipped watch error result:
				// transcript I/O is not retried as part of presenting that failure.
				let all: ReturnType<typeof getNewEntries> = [];
				try {
					// An agy run file is not a Pi transcript; its evidence carries the result.
					if (evidence && !paneHarness && existsSync(child.sessionFile))
						all = getNewEntries(child.sessionFile, 0);
				} catch (error) {
					// This is Pi processing failure AFTER real adapter evidence, not a
					// provider error or a failed parent send. Normalize to the shipped
					// watch error result and settle once; no synthetic evidence/retry.
					result = {
						handle: result.handle,
						outcome: "failed",
						error: error instanceof Error ? error.message : String(error),
						durationMs: result.durationMs,
					};
					evidence = undefined;
				}
				const exitCode = evidence?.exitCode ?? 1;
				const observedRuntime = findObservedSessionRuntime(all);
				if (
					child.runtimePlan &&
					observedRuntime.provider &&
					observedRuntime.modelId
				) {
					const model = `${observedRuntime.provider}/${observedRuntime.modelId}`;
					const thinking =
						observedRuntime.thinking !== undefined &&
						isThinkingLevel(observedRuntime.thinking)
							? observedRuntime.thinking
							: undefined;
					const plan: ResolvedRuntimePlan = {
						...child.runtimePlan,
						observed: { model },
					};
					if (thinking) {
						plan.thinking = thinking;
						plan.observed!.thinking = thinking;
					}
					if (model !== plan.model)
						plan.runtimeMismatch = `Resolved model ${plan.model} but child reported ${model}`;
					child.runtimePlan = plan;
				}
				const { summary, summarySource }: AttributedSummary =
					(paneHarness && agySummary(evidence)) ||
					(evidence
						? (findLastAssistantSummary(
								cursor === undefined ? all : all.slice(cursor),
							) ?? {
								summary: evidence.errorMessage
									? `Subagent error: ${evidence.errorMessage}`
									: exitCode === 0
										? cursor === undefined
											? "Sub-agent exited without output"
											: "Resumed session exited without new output"
										: `${cursor === undefined ? "Sub-agent" : "Resumed session"} exited with code ${exitCode}${evidence.exitOutput ? ` before its session started. Last output:\n${evidence.exitOutput}` : ""}`,
								// Only a child-written sidecar error is child provenance.
								summarySource: evidence.errorMessage
									? errorProvenance(evidence.errorSource)
									: "host",
							})
						: {
								summary:
									result.outcome === "killed"
										? "Subagent cancelled."
										: `Subagent error: ${result.error}`,
								summarySource: "host",
							});
				let worktree: PiWorktreeHandoff | undefined = child.worktree
					? await state.worktreeOperations.captureWorktreeHandoff(
							child.worktree,
						)
					: undefined;
				// After the handoff capture, before the lifecycle and manifest marks:
				// the parent re-check decides the verdict (ADR-0017).
				const accept = child.accept
					? await runParentAcceptCheck({
							spec: child.accept,
							result,
							evidence,
							exitCode,
							cwd: child.cwd,
							worktree,
							control,
							runner: state.infrastructure.acceptRunner ?? runAcceptCommand,
							owner: acceptChecks,
						})
					: undefined;
				// A cancel that won during the re-check, with termination confirmed,
				// delivers the cancelled result: the kernel says so, not the check.
				const cancelledInCheck =
					!result.cancellation && control.interruption() === "cancelled";
				if (child.worktree && worktree) {
					try {
						// Only confirmed termination is a cancellation. Shutdown suppression
						// of an unconfirmed cancel records what a plain shutdown would. A
						// rejected verdict leaves the manifest state unchanged.
						state.worktreeOperations.persistWorktreeResult(
							child.worktree,
							result.cancellation?.termination === "confirmed" ||
								cancelledInCheck
								? "cancelled"
								: worktreeResultState(exitCode, !!evidence?.ping),
							worktree,
						);
					} catch (error) {
						worktree = {
							...worktree,
							gitError: [
								worktree.gitError,
								`Manifest update failed: ${error instanceof Error ? error.message : String(error)}`,
							]
								.filter(Boolean)
								.join("; "),
						};
					}
				}
				child.lifecycle =
					exitCode === 0 && !cancelledInCheck
						? markCompleted(child.lifecycle, at)
						: markFailed(
								child.lifecycle,
								cancelledInCheck ? "Subagent cancelled." : summary,
								at,
								cancelledInCheck ? 1 : exitCode,
							);
				if (evidence?.errorMessage)
					failures.push({
						model: child.runtimePlan?.model ?? attempts.at(-1)!,
						error: evidence.errorMessage,
					});
				entry.completed = {
					run: result,
					name: child.name,
					task: child.task,
					agent: child.agent,
					summary,
					summarySource,
					sessionFile:
						evidence || result.outcome === "killed"
							? child.sessionFile
							: undefined,
					exitCode,
					elapsed: Math.floor((at - child.startTime) / 1000),
					error: evidence
						? undefined
						: result.outcome === "killed"
							? "cancelled"
							: result.error,
					errorMessage: evidence?.errorMessage,
					ping: evidence?.ping,
					// The watch catch omits its result plan; the host still reports the
					// live child's plan in structured details, not in the error summary.
					runtimePlan: evidence ? child.runtimePlan : undefined,
					worktree,
					accept,
					logicalId: child.logicalId,
					generationId: child.generationId,
					policyHash: child.policyHash,
				};
				// Every spawned attempt, a failed fallback's too: a host that books a
				// run's spend reads each attempt's file, not only the last one's.
				const attemptModel =
					usedRuntimeModel(child.runtimePlan) ??
					(observedRuntime.provider && observedRuntime.modelId
						? `${observedRuntime.provider}/${observedRuntime.modelId}`
						: agy
							? undefined
							: attempts.at(-1));
				spawned.push({
					...(attemptModel !== undefined && { model: attemptModel }),
					sessionFile: child.sessionFile,
					elapsed: entry.completed.elapsed,
				});
				entry.completed.attempts = [...spawned];
				if (state.options.outcomeLedger !== false)
					appendOutcomeLedger(outcomeLedgerFile(state.options.configDir), {
						at,
						runId: child.id,
						name: task.name,
						parent,
						item: task.item,
						attempt: Math.max(1, attempts.length),
						role: child.agent,
						requestedModel:
							task.requestedModel ?? child.runtimePlan?.requestedModel,
						model: usedRuntimeModel(child.runtimePlan),
						thinking: child.runtimePlan?.thinking,
						elapsedSec: entry.completed.elapsed,
						outcome: ledgerOutcome(
							result,
							evidence,
							exitCode,
							cancelledInCheck,
						),
						accept,
					});
				if (cursor !== undefined && paneHarness) {
					const sessionFile = child.sessionFile;
					entry.readResumeResult = () => ({
						summary,
						summarySource,
						sessionFile,
					});
				} else if (cursor !== undefined)
					entry.readResumeResult = resumeResultReader(
						child.sessionFile,
						cursor,
						exitCode,
						evidence?.errorMessage,
						evidence?.errorSource,
					);
				if (cursor === undefined) {
					entry.completed.fallbackAttempts = attempts;
					entry.completed.fallbackFailures = failures;
				}
				return worktree && evidence
					? { ...result, evidence: { ...evidence, worktree } }
					: result;
			},
		};
	}
	function prepare(
		input: PiLaunchInput,
		snapshot?: PiLaunchSnapshot,
	): PreparedRun {
		// weihung fork: agy harness. Refused before the kernel reserves the run.
		assertSingleHarness(input.plans);
		const item = input.task.item;
		if (
			item !== undefined &&
			(!isString(item) || !WORK_ITEM_PATTERN.test(item))
		)
			throw new Error(
				"Invalid work item: expected a todo uid or <session8>#<id>.",
			);
		// A fallback may prepare from a replacement session; the launch still belongs to its caller.
		let parent =
			input.task.session?.parentSessionId ?? snapshot?.parent.sessionId;
		const attempts: string[] = [];
		const failures: { model: string; error: string }[] = [];
		const spawned: PiSpawnedAttempt[] = [];
		let publicId: string | undefined;
		let logicalId: string | undefined;
		let capturedSnapshot = snapshot;
		return {
			role: input.role,
			persistent:
				input.task.behavior?.persistent ??
				input.role.defaults?.persistent ??
				false,
			candidates: input.plans,
			async spawnAttempt(_spawn: SpawnOptions, index, signal) {
				// A kernel adopted across /reload from before d027daa passes no signal;
				// it cannot cancel an acquisition, so a never-aborted one stands in.
				const cancelled: AbortSignal = signal ?? new AbortController().signal;
				// weihung fork: a fallback says which routed model it replaces and why.
				const plan = fallbackPlan(input.plans, index, failures);
				attempts.push(plan.model);
				const acquisition = { taskId: input.task.id, suppressed: false };
				state.pending.add(acquisition);
				let spawning = false;
				try {
					const current = (await input.prepareAttempt?.(index, cancelled)) ?? {
						...input,
						snapshot: (capturedSnapshot ??= state.options.getLaunchSnapshot()),
					};
					if (
						current.task.id !== input.task.id ||
						current.task.prompt !== input.task.prompt ||
						JSON.stringify(current.task.worktree) !==
							JSON.stringify(input.task.worktree)
					)
						throw new Error(
							"Pi attempt preparation changed the invocation identity, prompt or worktree.",
						);
					// A candidate was authorized at planning time; the scope may have
					// changed since. Re-check it against this attempt's snapshot, which
					// prepareAttempt rebuilds from the live parent for every attempt.
					// weihung fork: agy harness. agy models are outside Pi's model scope.
					// weihung fork: codex harness. So are codex models.
					const agy = plan.provider === AGY_PROVIDER;
					const codex = plan.provider === CODEX_PROVIDER;
					if (!agy && !codex)
						assertModelInScope(plan.model, current.snapshot.modelRegistry);
					parent ??= current.snapshot.parent.sessionId;
					const owner = agy
						? agyAdapter(current.snapshot)
						: codex
							? codexAdapter(current.snapshot)
							: adapter(current.snapshot);
					spawning = true;
					const handle = await owner.spawn({
						acquisitionSignal: cancelled,
						name: input.task.name,
						task: input.task.prompt,
						cwd: current.task.cwd,
						sessionId: current.snapshot.parent.sessionId,
						role: current.role,
						env: current.task.env,
						session: current.task.session,
						behavior: current.task.behavior,
						tools: current.task.tools,
						systemPrompt: current.resolved.agent
							? current.role.systemPrompt
							: current.task.systemPrompt,
						surface: input.surface,
						worktreeRequest: input.task.worktree,
						accept: input.task.accept,
						runtime: { model: plan.model, thinking: plan.thinking },
						resolvedLaunch: { ...current.resolved, runtimePlan: plan },
						launchIdentity: {
							...current.identity,
							id: publicId ?? current.identity.id,
							logicalId: logicalId ?? current.identity.logicalId,
						},
					});
					publicId = handle.id;
					logicalId ??= current.identity.logicalId;
					return acquired(
						input.task,
						parent,
						owner,
						handle,
						attempts,
						failures,
						spawned,
						input.warning,
						undefined,
						acquisition.suppressed,
					);
				} catch (error) {
					if (cancelled.aborted && !spawning) {
						// Cancelled while preparing: the candidate neither launched nor failed.
						attempts.pop();
						throw error;
					}
					failures.push({
						model: plan.model,
						error: error instanceof Error ? error.message : String(error),
					});
					throw error;
				} finally {
					state.pending.delete(acquisition);
				}
			},
		};
	}
	const io = createPiPersistentIO(state);
	const facade: PiRunSession = {
		...state.kernel,
		async handoffWorktree(input) {
			assertManagedWorktreesSupported(state.options.platform);
			// This is a long-lived interactive handoff, deliberately outside the
			// watched kernel: no task reservation, acquire, producer or watcher.
			const snapshot = input.snapshot;
			const result = await launchPiWorktreeHandoff(
				{
					kind: "fresh",
					name: input.name,
					task: input.task,
					cwd: snapshot.parent.cwd,
					worktree: { branch: input.branch },
					handoff: { leafId: input.leafId },
					parent: { ...snapshot.parent },
					runtimePlan: input.runtimePlan,
					modelScope: childModelScope(snapshot.modelRegistry),
					behavior: {
						deniedTools: [],
						autoExit: false,
						interactive: true,
						sessionMode: "standalone",
					},
				},
				launchOperations(snapshot),
			);
			return { record: result.running, focusError: result.focusError };
		},
		createWorktreeCleanupOperations: (input) => {
			assertManagedWorktreesSupported(state.options.platform);
			if (state.infrastructure.surfaceProvider.nativeExecution)
				throw new Error(
					"Managed worktree cleanup is not supported by Herdr Core",
				);
			return createWorktreeCleanupOperations(
				state.infrastructure.surfaceProvider,
				input,
			);
		},
		managedWorktreeRefusal: () =>
			managedWorktreeRefusal(state.options.platform),
		async spawnPi(input) {
			// Refuse before the kernel reserves the task or any attempt starts.
			if (input.task.worktree)
				assertManagedWorktreesSupported(state.options.platform);
			try {
				return await state.kernel.spawn(input.task, prepare(input));
			} finally {
				prune(input.task.id);
			}
		},
		resume: (input) =>
			adopted && isPaneRunFile(input.sessionId)
				? resumeAfterReload(input)
				: state.kernel.resume(input),
		resumePi: (input) => resumePi(input),
		async supervise(handle, task, signal) {
			try {
				return await state.kernel.supervise(handle, task, signal);
			} finally {
				prune(task.id);
			}
		},
		getRecord: (id) => live(id)?.record,
		getStarted: (id) => live(id)?.started,
		getCompleted: (id) => live(id)?.completed,
		getControlTaskId(publicId) {
			for (const [id, entry] of state.entries)
				if (live(id) && entry.record.id === publicId) return id;
			return undefined;
		},
		suppress(id) {
			for (const acquisition of state.pending)
				if (acquisition.taskId === id) acquisition.suppressed = true;
			const suppressed = live(id);
			const r = suppressed?.record;
			if (r) r.lifecycle = markDelivery(r.lifecycle, "suppressed");
			// Nothing renews an unsupervised run's marker; clear it now.
			suppressed?.marker?.retire();
			state.kernel.suppress(id);
			state.entries.delete(id);
		},
		async cancel(id) {
			// The kernel records the intent and projects every owner's cancel state
			// through onCancelState; a natural result taken first keeps its own.
			try {
				return await state.kernel.cancel(id);
			} finally {
				prune(id);
			}
		},
		async sendPersistent(id, text) {
			return state.options.persistent.send(record(id), text, io);
		},
		async stopPersistent(id, timeoutMs = 15_000) {
			return state.options.persistent.stop(record(id), timeoutMs, io);
		},
		async send(id, text) {
			// weihung fork: agy harness. A message to an agy child goes through
			// Herdr into its pane, whichever tool the parent used.
			// A codex child's adapter refuses it with the reason.
			const harness = record(id).harness;
			if (harness === "agy" || harness === "codex")
				return state.kernel.send(id, text);
			const ack = await facade.sendPersistent(id, text);
			if ("error" in ack) throw new Error(ack.error);
		},
		availability: () => ({
			available: state.infrastructure.surfaceProvider.isAvailable(),
			setupHint: state.infrastructure.surfaceProvider.setupHint(),
		}),
		listWorktreeSurfaces: (opts) =>
			state.infrastructure.surfaceProvider.listWorktreeSurfaces(opts),
		inspectProgress(id) {
			const r = record(id);
			let updatedAt: number | undefined;
			try {
				updatedAt = statSync(r.sessionFile).mtimeMs;
			} catch {
				/* unavailable */
			}
			// weihung fork: agy harness. Its run file is no Pi transcript to classify.
			if (r.harness === "agy" || r.harness === "codex")
				return {
					classification: "generic-no-progress",
					lastEntryKind: "other",
					updatedAt,
				};
			return { ...inspectNoProgressSessionTail(r.sessionFile), updatedAt };
		},
		diagnostics: () => state.infrastructure.supervision.diagnostics(),
		async shutdown(reason) {
			if (!["reload", "new", "resume", "fork"].includes(reason ?? "")) {
				for (const id of new Set([
					...state.entries.keys(),
					...[...state.pending].map((a) => a.taskId),
				]))
					facade.suppress(id);
				state.infrastructure.supervision.close();
				// Suppression aborted their re-checks; finish what ignores SIGTERM.
				await terminateAcceptChecks(acceptChecks);
			}
		},
	};
	Object.defineProperty(facade, OWNER, { value: state });
	return facade;
}
