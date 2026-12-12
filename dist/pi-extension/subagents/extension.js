import { ROLE_PACK_DISCOVERY_EVENT } from "../../maestro/core/roles/discovery.js";
import { withEncodedToolErrors } from "./tool-boundary.js";
import { trackDeferredTools } from "./deferred-tools.js";
import { join } from "node:path";
import { createDefaultRunSession, } from "../../maestro/runtime/index.js";
import { loadSupervisionConfig } from "../../maestro/core/config/supervision-config.js";
import { buildAuthenticatedModelCatalog, buildScopedModelCatalog, getAuthenticatedTaskPreferences, isThinkingLevel, } from "../../maestro/core/routing.js";
import { refreshSessionModelScope, sessionModelRegistry, sessionScopedModels, } from "./model-registry.js";
import { loadModelConfig } from "../../maestro/core/config/model-config.js";
import { getAgentConfigDir, getSubagentsConfigDir, getSubagentsConfigExamplePath, getSubagentsConfigPath, } from "./config-path.js";
import { loadRoleConfig } from "../../maestro/core/config/role-config.js";
import { loadPersistentConfig } from "../../maestro/core/config/persistent-config.js";
import { loadSpawningConfig } from "../../maestro/core/config/spawning-config.js";
import { loadOutcomeLedgerConfig } from "../../maestro/core/config/outcome-ledger-config.js";
import { loadPaneConfig } from "../../maestro/core/config/pane-config.js";
import { loadGuidelinesConfig } from "../../maestro/core/config/guidelines-config.js";
import { loadStatusConfig } from "../../maestro/core/status.js";
import { markDelivery } from "../../maestro/core/lifecycle.js";
import { CHILD_BUSY_CHANNEL, } from "../../maestro/core/child-busy.js";
import { TRACKED_RUNS_CHANNEL, projectTrackedRuns, } from "../../maestro/core/tracked-runs.js";
import { WIDGET_INTERVAL_KEY, STATUS_INTERVAL_KEY, RUNTIME_KEY, readGlobalSlot, writeGlobalSlot, hasWorkingSubagents, shouldDeliverSubagentCompletion, selectCompletionApi, bindLiveApi, releaseHeldDeliveries, } from "./state.js";
import { buildSubagentRoutingGuidelines, resolveDenyTools, discoverAgentCatalog, resolveEffectiveSessionMode, resolveLaunchBehavior, resolveEffectiveAutoExit, resolveEffectiveInteractive, loadAgentDefaults, } from "./catalog.js";
import { sendSubagentResult, resolveResultPresentation, } from "./presentation.js";
import { createObservation, formatNoProgressAdvisoryLine, normalizeAdoptedRows, } from "./observation.js";
import { createControls } from "./controls.js";
import { persistentSpecialistState, createPersistentControls, } from "./persistent.js";
import { createDelivery } from "./delivery.js";
import { createLaunchPlanner } from "./launch.js";
import { registerWorktreeTools, registerWorktreeCommand, } from "./worktree-tools.js";
import { registerTaskModelTool, registerTaskModelInit } from "./task-models.js";
import { registerControlTools } from "./control-tools.js";
import { announceFallbackSubstitution, registerSubagentTool, registerResumeTool, registerSubagentCommand, } from "./launch-tools.js";
export { hasWorkingSubagents, shouldDeliverSubagentCompletion, selectCompletionApi, };
export function shouldPreserveSubagentsOnShutdown(reason) {
    return (reason === "reload" ||
        reason === "new" ||
        reason === "resume" ||
        reason === "fork");
}
export function cleanupSubagentsForShutdown(reason, agents) {
    if (shouldPreserveSubagentsOnShutdown(reason))
        return;
    for (const agent of agents.values()) {
        agent.lifecycle = markDelivery(agent.lifecycle, "suppressed");
        agent.abortController?.abort();
    }
    agents.clear();
}
export function shouldAdvanceToFallback(result, remainingPlans, persistent = false) {
    return !persistent && result.errorMessage !== undefined && remainingPlans > 0;
}
function shouldRetainSubagentSurface(running) {
    return !!running.worktree;
}
/** Invoked once by the terminal entry on every Pi load, including /reload. */
export function createPiExtension(hostOptions) {
    const { presentation } = hostOptions;
    const configExamplePath = hostOptions.configExamplePath ??
        getSubagentsConfigExamplePath(hostOptions.configAssetRoot);
    // Replace presentation timers left by a previous load (see state.ts).
    {
        const prevInterval = readGlobalSlot(WIDGET_INTERVAL_KEY);
        if (prevInterval) {
            clearInterval(prevInterval);
            writeGlobalSlot(WIDGET_INTERVAL_KEY, null);
        }
        const prevStatusInterval = readGlobalSlot(STATUS_INTERVAL_KEY);
        if (prevStatusInterval) {
            clearInterval(prevStatusInterval);
            writeGlobalSlot(STATUS_INTERVAL_KEY, null);
        }
    }
    const statusConfig = loadStatusConfig(getSubagentsConfigPath(), configExamplePath);
    const modelConfig = loadModelConfig(getSubagentsConfigDir());
    const roleConfig = loadRoleConfig(getSubagentsConfigDir(), configExamplePath);
    const persistentConfig = loadPersistentConfig(getSubagentsConfigDir(), configExamplePath);
    const spawningConfig = loadSpawningConfig(getSubagentsConfigDir(), configExamplePath);
    const outcomeLedgerConfig = loadOutcomeLedgerConfig(getSubagentsConfigDir(), configExamplePath);
    const supervisionConfig = loadSupervisionConfig(getSubagentsConfigDir(), configExamplePath);
    const paneConfig = loadPaneConfig(getSubagentsConfigDir(), configExamplePath);
    const guidelinesConfig = loadGuidelinesConfig(getSubagentsConfigDir(), configExamplePath);
    const subagentRoutingGuidelines = buildSubagentRoutingGuidelines(undefined, undefined, guidelinesConfig);
    /** Presentation rows share the adapter's records; only RunSession owns runs. */
    const runtime = readGlobalSlot(RUNTIME_KEY) ?? {
        runningSubagents: new Map(),
    };
    // A slot from a version before lifecycle rows may hold rows without one.
    normalizeAdoptedRows(runtime.runningSubagents.values());
    writeGlobalSlot(RUNTIME_KEY, runtime);
    const runningSubagents = runtime.runningSubagents;
    const { observeRunningSubagent, evaluateNoProgressAdvisory } = createObservation(runtime);
    const { renderSubagentWidgetLines, updateWidget, startStatusRefresh, startWidgetRefresh, stopRefresh, } = presentation.createWidgets({
        runtime,
        statusConfig,
        supervisionConfig,
        observeRunningSubagent,
        evaluateNoProgressAdvisory,
    });
    const { resolveInterruptTarget, requestSubagentInterrupt, handleSubagentInterrupt, handleSubagentCancel, } = createControls({ runtime, updateWidget, observeRunningSubagent });
    const { formatLivePersistentSpecialists, resolvePersistentTarget, persistentCapacityError, startPersistentStopTimeout, handleSubagentStop, handleSubagentSend, } = createPersistentControls({
        runtime,
        persistentConfig,
        resolveInterruptTarget,
    });
    const { deliverPersistentTaskEvent, drainPersistentTaskEvents, notifyPersistentCrash, deliverPiCompletion, } = createDelivery({ runtime, updateWidget, startPersistentStopTimeout });
    const { normalizePiAttempt, resolveSubagentRuntimePlans, launchSnapshot } = createLaunchPlanner({ runtime, modelConfig, paneConfig });
    const __test__ = {
        borderLine: presentation.borderLine,
        renderSubagentWidgetLines,
        updateWidget,
        loadAgentDefaults,
        discoverAgentCatalog,
        resolveEffectiveSessionMode,
        resolveLaunchBehavior,
        resolveEffectiveAutoExit,
        resolveEffectiveInteractive,
        observeRunningSubagent,
        evaluateNoProgressAdvisory,
        formatNoProgressAdvisoryLine,
        resolveDenyTools,
        buildSubagentRoutingGuidelines,
        sessionModelRegistry,
        resolveInterruptTarget,
        requestSubagentInterrupt,
        handleSubagentInterrupt,
        handleSubagentSend,
        handleSubagentStop,
        persistentSpecialistState,
        persistentCapacityError,
        resolveResultPresentation,
        shouldAdvanceToFallback,
        deliverPersistentTaskEvent,
        drainPersistentTaskEvents,
        notifyPersistentCrash,
        sendSubagentResult,
        shouldRetainSubagentSurface,
        formatLivePersistentSpecialists,
        runningSubagents,
    };
    function subagentsExtension(pi, options = {}) {
        runtime.session = createDefaultRunSession({
            configDir: getAgentConfigDir(),
            configExamplePath,
            hostSurface: hostOptions.hostSurface,
            childEntryPath: hostOptions.childEntryPath,
            onRolePackDiscovered: (event) => pi.events.emit(ROLE_PACK_DISCOVERY_EVENT, event),
            roles: [],
            forcePolling: supervisionConfig.forcePolling,
            outcomeLedger: outcomeLedgerConfig.enabled,
            infrastructure: options.infrastructure,
            platform: options.platform,
            getLaunchSnapshot() {
                const ctx = runtime.latestCtx;
                if (!ctx)
                    throw new Error("No parent launch context");
                const thinking = runtime.pi.getThinkingLevel();
                if (!isThinkingLevel(thinking))
                    throw new Error(`Unsupported parent thinking level: ${thinking}`);
                return launchSnapshot(ctx, thinking);
            },
            hooks: {
                onSpawned(record) {
                    // weihung fork: a replacement attempt that runs another model is
                    // said to the parent (the launch result said a first attempt's).
                    announceFallbackSubstitution(runtime.liveApi, runningSubagents.get(record.id), record);
                    runningSubagents.set(record.id, record);
                    runtime.persistentReservations?.delete(record.id);
                    startWidgetRefresh();
                    startStatusRefresh(runtime.pi);
                },
                onObserved(record, observation) {
                    const running = record;
                    if (observation.activityRead) {
                        const read = observation.activityRead;
                        running.activityRead = read.ok
                            ? { ok: true }
                            : { ok: false, reason: read.reason, error: read.error };
                    }
                    if (observation.activity)
                        running.activity = observation.activity;
                    if (observation.kind !== "local-evidence" &&
                        observation.kind !== "tick" &&
                        observation.kind !== "refresh")
                        updateWidget();
                },
                onSettled: deliverPiCompletion,
            },
            persistent: {
                send(record, text, io) {
                    const details = handleSubagentSend({ id: record.id, message: text }, io).details;
                    if (details.error)
                        return {
                            error: details.error,
                            task: details.task,
                            outcome: details.outcome === "rejected-busy"
                                ? details.outcome
                                : undefined,
                        };
                    return {
                        id: record.id,
                        task: details.task,
                        inbox: details.inbox,
                        outcome: "dispatched",
                    };
                },
                stop(record, timeout, io) {
                    const details = handleSubagentStop({ id: record.id }, runtime.pi, timeout, io).details;
                    return details.error
                        ? { error: details.error, id: details.id, name: details.name }
                        : { id: record.id, name: record.name, status: details.status };
                },
                drain(record, io) {
                    // An unread event retries on a later wake once an API is live again.
                    if (runtime.liveApi)
                        drainPersistentTaskEvents(record, runtime.liveApi, io);
                },
            },
        }, runtime.session);
        runtime.pi = pi;
        const parentSession = !process.env.PI_SUBAGENT_ID;
        // Report accepted no-op role settings once per parent extension load, not on
        // every session transition, listing, or child launch.
        let roleConfigDeprecationsReported = !parentSession;
        const cleanupInput = (ctx) => {
            // Refuse before injected or default cleanup operations can run.
            const refusal = runtime.session.managedWorktreeRefusal();
            if (refusal)
                throw new Error(refusal);
            return {
                cwd: ctx.cwd,
                operations: options.cleanupOperations?.(ctx) ??
                    runtime.session.createWorktreeCleanupOperations({
                        manifestDir: join(ctx.sessionManager.getSessionDir(), "artifacts", ctx.sessionManager.getSessionId(), "worktree-runs"),
                        liveHolders: () => [...runningSubagents.values()].flatMap((child) => child.worktree
                            ? [
                                {
                                    path: child.worktree.path,
                                    persistent: child.persistent,
                                },
                            ]
                            : []),
                    }),
            };
        };
        // Routine tools are deferred: their schemas and guidelines reach the model
        // only after Pi's tool_search loads them.
        const deferredTools = trackDeferredTools(pi);
        // Capture the UI context for widget updates and restore presentation for
        // subagents whose watchers survived a reload.
        pi.on("session_start", async (event, ctx) => {
            runtime.latestCtx = ctx;
            // Every extension has registered by now, so Pi's tool_search is known.
            deferredTools.ensureReachable();
            // This load's API is bound now: deliver results held across the gap.
            bindLiveApi(runtime, pi);
            if (!roleConfigDeprecationsReported) {
                roleConfigDeprecationsReported = true;
                for (const message of roleConfig.deprecations)
                    ctx.ui.notify(message, "warning");
            }
            // Scoped sessions (--models / enabledModels) advertise only the scoped
            // set: sessionModelRegistry hides out-of-scope models from the catalog
            // and its task shortlists alike. weihung fork: on /reload the scope is
            // re-resolved from the settings pi just re-read (model-registry.ts).
            const refreshed = refreshSessionModelScope(pi, ctx, event);
            if (refreshed)
                await refreshed;
            const registry = sessionModelRegistry(ctx);
            const scopedModels = sessionScopedModels(ctx, registry);
            const authenticatedTaskPreferences = getAuthenticatedTaskPreferences(registry, modelConfig.tasks);
            runtime.modelCatalog = scopedModels
                ? buildScopedModelCatalog(registry, scopedModels, modelConfig.tasks, 24, modelConfig.tasksThinking)
                : buildAuthenticatedModelCatalog(registry, 24, modelConfig.tasks, modelConfig.tasksThinking);
            const refreshedGuidelines = buildSubagentRoutingGuidelines(runtime.modelCatalog, authenticatedTaskPreferences, guidelinesConfig);
            subagentRoutingGuidelines.splice(0, subagentRoutingGuidelines.length, ...refreshedGuidelines);
            // Pi copies guidelines at registration. Refresh its copy now that the
            // current session's model catalog and task preferences are known.
            registerLaunchTool();
            if (runningSubagents.size > 0) {
                startWidgetRefresh();
                startStatusRefresh(pi);
                updateWidget();
            }
        });
        // A child that is itself waiting on subagents is not asked whether it is done.
        const stopChildBusy = pi.events.on(CHILD_BUSY_CHANNEL, (raw) => {
            // SAFETY: the channel's only emitter, isChildBusy, sends a ChildBusyProbe.
            const probe = raw;
            if (probe && hasWorkingSubagents(runningSubagents.values()))
                probe.busy = true;
        });
        // Other in-process extensions read the runs this owner tracks now.
        const stopTrackedRuns = pi.events.on(TRACKED_RUNS_CHANNEL, (raw) => {
            // SAFETY: the channel's contract is a TrackedRunsProbe (readTrackedRuns).
            const probe = raw;
            if (probe)
                probe.snapshot = projectTrackedRuns(runningSubagents);
        });
        // Clean up on session shutdown
        pi.on("session_shutdown", async (event, _ctx) => {
            stopChildBusy();
            stopTrackedRuns();
            stopRefresh();
            // Pi invalidates this context and API once shutdown returns. Watchers that
            // survive a reload must neither read the context nor send through the API;
            // completions that settle, and fallbacks that prepare, before the next
            // session_start are held. A quit ends the gap: nothing will bind again.
            runtime.latestCtx = undefined;
            runtime.liveApi = undefined;
            runtime.reloadGap = shouldPreserveSubagentsOnShutdown(event.reason);
            const session = runtime.session;
            const shutdown = session?.shutdown(event.reason);
            if (!shouldPreserveSubagentsOnShutdown(event.reason)) {
                runtime.persistentReservations?.clear();
                for (const running of runningSubagents.values())
                    if (running.stopTimeout)
                        clearTimeout(running.stopTimeout);
                // Also gate/abort legacy rows retained from a pre-composition reload.
                // Do not infer ownership or reconstruct their watchers.
                cleanupSubagentsForShutdown(event.reason, runningSubagents);
                // No replacement session will start: held completions are suppressed and
                // waiting fallback preparations end without launching.
                releaseHeldDeliveries(runtime, undefined);
                // The coordinator is already closed synchronously. Clear only this owner
                // before the shutdown await so another in-process host cannot adopt it.
                if (runtime.session === session)
                    runtime.session = undefined;
            }
            await shutdown;
        });
        // Tools denied via PI_DENY_TOOLS env var (set by parent agent based on frontmatter)
        const deniedTools = new Set((process.env.PI_SUBAGENT_ID ? (process.env.PI_DENY_TOOLS ?? "") : "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean));
        const shouldRegister = (name) => !deniedTools.has(name);
        // Every tool and command registers through one boundary that encodes
        // thrown errors before they reach the parent.
        const host = withEncodedToolErrors(deferredTools.api);
        registerWorktreeTools(host, { parentSession, cleanupInput });
        registerTaskModelTool(host, { shouldRegister, configExamplePath });
        function registerLaunchTool() {
            registerSubagentTool(host, {
                renderers: presentation.toolRenderers,
                shouldRegister,
                runtime,
                updateWidget,
                subagentRoutingGuidelines,
                persistentCapacityError,
                resolveSubagentRuntimePlans,
                normalizePiAttempt,
                spawningConfig,
            });
        }
        registerLaunchTool();
        registerControlTools(host, {
            renderers: presentation.toolRenderers,
            shouldRegister,
            runtime,
            supervisionConfig,
            resolvePersistentTarget,
            handleSubagentInterrupt,
            handleSubagentCancel,
            formatLivePersistentSpecialists,
        });
        registerResumeTool(host, {
            renderers: presentation.toolRenderers,
            shouldRegister,
            runtime,
            updateWidget,
            spawningConfig,
        });
        registerTaskModelInit(host);
        registerWorktreeCommand(host, {
            runtime,
            parentSession,
            cleanupInput,
            paneConfig,
        });
        registerSubagentCommand(host);
        presentation.registerMessageRenderers(pi);
    }
    return Object.assign(subagentsExtension, { __test__ });
}
//# sourceMappingURL=extension.js.map