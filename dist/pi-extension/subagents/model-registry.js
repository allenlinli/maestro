import { clampThinkingLevel, getSupportedThinkingLevels, } from "@earendil-works/pi-ai";
import { resolveModelScopeWithDiagnostics } from "@earendil-works/pi-coding-agent";
import { readGlobalSlot, writeGlobalSlot } from "./state.js";
import { createModelRegistryAdapter, MODEL_SCOPE_ENV, modelScopeOf, scopeModelRegistryAdapter, sessionModelScope, } from "../../maestro/core/routing.js";
export function wrapPiModelRegistry(registry) {
    return createModelRegistryAdapter(registry, {
        supportedThinkingLevels: (model) => getSupportedThinkingLevels(asPiModel(model)),
        clampThinkingLevel: (model, level) => clampThinkingLevel(asPiModel(model), level),
    });
}
// weihung fork: the scope follows `enabledModels` across /reload.
// Pi resolves a session's scope only when it creates the session (startup, new,
// resume, fork). /reload re-reads settings.json but keeps the old scope, so a
// model added to `enabledModels` stayed out of the subagent catalog and was
// refused until pi restarted. Each session_start re-resolves the settings this
// load sees and keeps the result in a process slot that outlives the reload.
const SETTINGS_SCOPE_KEY = Symbol.for("pi-herdr-agents/settings-model-scope");
const refsKey = (scoped) => JSON.stringify((scoped ?? []).map(({ model }) => `${model.provider}/${model.id}`));
/** Whether pi took its scope from `--models`, which settings never change. */
function cliModelScope(argv) {
    return argv.some((arg) => arg === "--models" || arg.startsWith("--models="));
}
function overrideApplies(override, ctx) {
    if (!override)
        return false;
    const live = ctx.scopedModels;
    if (override.base === refsKey(live))
        return override.baseRef === undefined || override.baseRef === live;
    return derivedFromBase(override, live);
}
/**
 * Pi's scope grown only by models the override already allows: `/model` "set
 * as default" appends the chosen model to pi's own (stale) scope. That is no
 * session pick, so the settings scope still applies. A pick of the base itself
 * (such as all models) adds nothing and is a pick.
 */
function derivedFromBase(override, live) {
    const refs = (live ?? []).map(({ model }) => `${model.provider}/${model.id}`);
    const base = new Set(JSON.parse(override.base));
    const allowed = new Set(override.models.map((model) => `${model.provider}/${model.id}`));
    const added = refs.filter((ref) => !base.has(ref));
    return (added.length > 0 &&
        [...base].every((ref) => refs.includes(ref)) &&
        // An override with no models is unscoped: every model is allowed.
        (override.models.length === 0 || added.every((ref) => allowed.has(ref))));
}
function newOverride(ctx, patterns, models) {
    const live = ctx.scopedModels;
    // A getter that returns a fresh copy each read cannot tell picks apart.
    const stable = live !== undefined && ctx.scopedModels === live;
    return {
        patterns,
        base: refsKey(live),
        ...(stable && { baseRef: live }),
        models,
    };
}
/**
 * Re-resolve this session's scope from the `enabledModels` pi's settings hold
 * now. On a session pi just created, its own scope is fresh: record the
 * settings it came from. On /reload, when those settings changed (or this
 * build never saw them), resolve them with pi's own pattern rules and use that
 * scope until the session changes its scope itself (/scoped-models); such a
 * pick then stands through later reloads until the settings change again.
 * Returns a promise only when it resolves patterns, so other session starts
 * stay synchronous.
 */
export function refreshSessionModelScope(pi, ctx, event, argv = process.argv) {
    const previous = readGlobalSlot(SETTINGS_SCOPE_KEY);
    let patterns;
    try {
        if (!pi.getSettings || cliModelScope(argv))
            throw new Error("no settings");
        patterns = pi.getSettings().enabledModels?.filter(Boolean);
    }
    catch {
        // A pi without getSettings, or a --models scope: pi's scope stands.
        writeGlobalSlot(SETTINGS_SCOPE_KEY, undefined);
        return undefined;
    }
    const key = JSON.stringify(patterns?.length ? patterns : []);
    if (event?.reason !== "reload") {
        writeGlobalSlot(SETTINGS_SCOPE_KEY, { piPatterns: key });
        return undefined;
    }
    const piPatterns = previous?.piPatterns;
    if (piPatterns === key) {
        writeGlobalSlot(SETTINGS_SCOPE_KEY, { piPatterns });
        return undefined;
    }
    const prior = previous?.override;
    // Same settings as the last refresh, but the session picked its own scope
    // since: the pick stands, and the record stays for the next reload.
    if (prior && prior.patterns === key && !overrideApplies(prior, ctx))
        return undefined;
    if (!patterns?.length) {
        applyOverride(ctx, key, [], piPatterns);
        return undefined;
    }
    return overrideFromPatterns(patterns, key, ctx, piPatterns);
}
/**
 * Record the settings scope. When pi's own scope already is that scope, pi
 * resolved from settings equal to these: record them as pi's, with no override.
 */
function applyOverride(ctx, key, models, piPatterns) {
    const override = newOverride(ctx, key, models);
    const same = (a, b) => a.length === b.length && a.every((ref) => b.includes(ref));
    const refs = (list) => list.map((model) => `${model.provider}/${model.id}`);
    const live = refs((ctx.scopedModels ?? []).map(({ model }) => model));
    writeGlobalSlot(SETTINGS_SCOPE_KEY, same(live, refs(models)) ? { piPatterns: key } : { piPatterns, override });
}
async function overrideFromPatterns(patterns, key, ctx, piPatterns) {
    let models;
    try {
        // Pi resolves against its authenticated models; so does this.
        const runtime = {
            getAvailable: async () => ctx.modelRegistry.getAvailable?.() ?? [],
        };
        // SAFETY: resolveModelScopeWithDiagnostics reads only getAvailable.
        const resolved = await resolveModelScopeWithDiagnostics(patterns, runtime);
        models = resolved.scopedModels.map(({ model }) => model);
    }
    catch {
        // An unreadable catalog leaves pi's scope; the next session_start retries.
        writeGlobalSlot(SETTINGS_SCOPE_KEY, { piPatterns });
        return;
    }
    applyOverride(ctx, key, models, piPatterns);
}
/** The session's own scope: pi's, or the one re-resolved from changed settings. */
function ownScopedModels(ctx) {
    const override = readGlobalSlot(SETTINGS_SCOPE_KEY)?.override;
    return overrideApplies(override, ctx)
        ? override.models.map((model) => ({ model }))
        : (ctx.scopedModels ?? []);
}
// Scoped sessions (--models / enabledModels) resolve every model selection —
// task shortlists, exact refs, fallback alternatives — against the session's
// scoped set: out-of-scope models are invisible to spawn-time resolution. A
// child also narrows its scope to the exact allowlist its parent exported, and
// stays scoped to it when its own --models resolved to nothing.
export function sessionModelRegistry(ctx, env = process.env) {
    const registry = wrapPiModelRegistry(ctx.modelRegistry);
    const ownScope = ownScopedModels(ctx).map(({ model }) => `${model.provider}/${model.id}`);
    const scope = sessionModelScope(ownScope, env[MODEL_SCOPE_ENV]);
    return scope ? scopeModelRegistryAdapter(registry, new Set(scope)) : registry;
}
/** The models a scoped session's catalog lists, or undefined when unscoped. */
export function sessionScopedModels(ctx, registry) {
    const scope = modelScopeOf(registry);
    if (!scope)
        return undefined;
    const inScope = new Set(scope);
    const own = ownScopedModels(ctx)
        .map(({ model }) => model)
        .filter((model) => inScope.has(`${model.provider}/${model.id}`));
    // Only an inherited allowlist applies: list what the registry resolves.
    return own.length > 0 ? own : registry.available();
}
function asPiModel(model) {
    return {
        provider: model.provider,
        id: model.id,
        name: model.id,
        api: "openai-completions",
        baseUrl: "",
        reasoning: model.reasoning,
        thinkingLevelMap: model.thinkingLevelMap,
        input: model.input?.filter((entry) => entry === "text" || entry === "image") ?? ["text"],
        contextWindow: model.contextWindow ?? 0,
        maxTokens: model.maxTokens ?? 0,
        cost: {
            input: model.cost?.input ?? 0,
            output: model.cost?.output ?? 0,
            cacheRead: model.cost?.cacheRead ?? 0,
            cacheWrite: model.cost?.cacheWrite ?? 0,
        },
    };
}
//# sourceMappingURL=model-registry.js.map