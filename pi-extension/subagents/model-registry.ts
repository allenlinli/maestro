import {
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
} from "@earendil-works/pi-ai";
import { resolveModelScopeWithDiagnostics } from "@earendil-works/pi-coding-agent";
import { readGlobalSlot, writeGlobalSlot } from "./state.ts";
import {
	createModelRegistryAdapter,
	MODEL_SCOPE_ENV,
	modelScopeOf,
	scopeModelRegistryAdapter,
	sessionModelScope,
	type ModelRegistryAdapter,
	type RoutingModel,
	type RoutingRegistrySource,
} from "../../maestro/core/routing.ts";

export function wrapPiModelRegistry(
	registry: RoutingRegistrySource,
): ModelRegistryAdapter {
	return createModelRegistryAdapter(registry, {
		supportedThinkingLevels: (model) =>
			getSupportedThinkingLevels(asPiModel(model)),
		clampThinkingLevel: (model, level) =>
			clampThinkingLevel(asPiModel(model), level),
	});
}

interface SessionModelContext {
	modelRegistry: RoutingRegistrySource;
	scopedModels?: readonly { model: RoutingModel }[];
}

// weihung fork: the scope follows `enabledModels` across /reload.
// Pi resolves a session's scope only when it creates the session (startup, new,
// resume, fork). /reload re-reads settings.json but keeps the old scope, so a
// model added to `enabledModels` stayed out of the subagent catalog and was
// refused until pi restarted. Each session_start re-resolves the settings this
// load sees and keeps the result in a process slot that outlives the reload.
const SETTINGS_SCOPE_KEY = Symbol.for("pi-herdr-agents/settings-model-scope");

interface SettingsScope {
	/** The `enabledModels` pi resolved its own scope from, when this process saw it. */
	piPatterns?: string;
	/** The scope re-resolved from changed settings. */
	override?: Override;
}

interface Override {
	/** The settings patterns it was resolved from. */
	patterns: string;
	/** Pi's scope it replaces: it applies only while pi still holds that scope. */
	base: string;
	/** Pi's scope array itself, when pi hands out a stable one: a new pick
	 * (even of the same models, or of all models) is a new array. */
	baseRef?: unknown;
	models: readonly RoutingModel[];
}

const refsKey = (scoped: readonly { model: RoutingModel }[] | undefined) =>
	JSON.stringify(
		(scoped ?? []).map(({ model }) => `${model.provider}/${model.id}`),
	);

/** Whether pi took its scope from `--models`, which settings never change. */
function cliModelScope(argv: readonly string[]): boolean {
	return argv.some((arg) => arg === "--models" || arg.startsWith("--models="));
}

function overrideApplies(
	override: Override | undefined,
	ctx: SessionModelContext,
): override is Override {
	if (!override) return false;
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
function derivedFromBase(
	override: Override,
	live: readonly { model: RoutingModel }[] | undefined,
): boolean {
	const refs = (live ?? []).map(({ model }) => `${model.provider}/${model.id}`);
	const base = new Set<string>(JSON.parse(override.base));
	const allowed = new Set(
		override.models.map((model) => `${model.provider}/${model.id}`),
	);
	const added = refs.filter((ref) => !base.has(ref));
	return (
		added.length > 0 &&
		[...base].every((ref) => refs.includes(ref)) &&
		// An override with no models is unscoped: every model is allowed.
		(override.models.length === 0 || added.every((ref) => allowed.has(ref)))
	);
}

function newOverride(
	ctx: SessionModelContext,
	patterns: string,
	models: readonly RoutingModel[],
): Override {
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
export function refreshSessionModelScope(
	pi: { getSettings?: () => { enabledModels?: string[] } },
	ctx: SessionModelContext,
	event: { reason?: string } | undefined,
	argv: readonly string[] = process.argv,
): Promise<void> | undefined {
	const previous = readGlobalSlot<SettingsScope>(SETTINGS_SCOPE_KEY);
	let patterns: string[] | undefined;
	try {
		if (!pi.getSettings || cliModelScope(argv)) throw new Error("no settings");
		patterns = pi.getSettings().enabledModels?.filter(Boolean);
	} catch {
		// A pi without getSettings, or a --models scope: pi's scope stands.
		writeGlobalSlot<SettingsScope | undefined>(SETTINGS_SCOPE_KEY, undefined);
		return undefined;
	}
	const key = JSON.stringify(patterns?.length ? patterns : []);
	if (event?.reason !== "reload") {
		writeGlobalSlot<SettingsScope>(SETTINGS_SCOPE_KEY, { piPatterns: key });
		return undefined;
	}
	const piPatterns = previous?.piPatterns;
	if (piPatterns === key) {
		writeGlobalSlot<SettingsScope>(SETTINGS_SCOPE_KEY, { piPatterns });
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
function applyOverride(
	ctx: SessionModelContext,
	key: string,
	models: readonly RoutingModel[],
	piPatterns: string | undefined,
): void {
	const override = newOverride(ctx, key, models);
	const same = (a: string[], b: string[]) =>
		a.length === b.length && a.every((ref) => b.includes(ref));
	const refs = (list: readonly RoutingModel[]) =>
		list.map((model) => `${model.provider}/${model.id}`);
	const live = refs((ctx.scopedModels ?? []).map(({ model }) => model));
	writeGlobalSlot<SettingsScope>(
		SETTINGS_SCOPE_KEY,
		same(live, refs(models)) ? { piPatterns: key } : { piPatterns, override },
	);
}

async function overrideFromPatterns(
	patterns: string[],
	key: string,
	ctx: SessionModelContext,
	piPatterns: string | undefined,
): Promise<void> {
	let models: RoutingModel[];
	try {
		// Pi resolves against its authenticated models; so does this.
		const runtime = {
			getAvailable: async () => ctx.modelRegistry.getAvailable?.() ?? [],
		};
		// SAFETY: resolveModelScopeWithDiagnostics reads only getAvailable.
		const resolved = await resolveModelScopeWithDiagnostics(
			patterns,
			runtime as never,
		);
		models = resolved.scopedModels.map(({ model }) => model);
	} catch {
		// An unreadable catalog leaves pi's scope; the next session_start retries.
		writeGlobalSlot<SettingsScope>(SETTINGS_SCOPE_KEY, { piPatterns });
		return;
	}
	applyOverride(ctx, key, models, piPatterns);
}

/** The session's own scope: pi's, or the one re-resolved from changed settings. */
function ownScopedModels(
	ctx: SessionModelContext,
): readonly { model: RoutingModel }[] {
	const override = readGlobalSlot<SettingsScope>(SETTINGS_SCOPE_KEY)?.override;
	return overrideApplies(override, ctx)
		? override.models.map((model) => ({ model }))
		: (ctx.scopedModels ?? []);
}

// Scoped sessions (--models / enabledModels) resolve every model selection —
// task shortlists, exact refs, fallback alternatives — against the session's
// scoped set: out-of-scope models are invisible to spawn-time resolution. A
// child also narrows its scope to the exact allowlist its parent exported, and
// stays scoped to it when its own --models resolved to nothing.
export function sessionModelRegistry(
	ctx: SessionModelContext,
	env: NodeJS.ProcessEnv = process.env,
): ModelRegistryAdapter {
	const registry = wrapPiModelRegistry(ctx.modelRegistry);
	const ownScope = ownScopedModels(ctx).map(
		({ model }) => `${model.provider}/${model.id}`,
	);
	const scope = sessionModelScope(ownScope, env[MODEL_SCOPE_ENV]);
	return scope ? scopeModelRegistryAdapter(registry, new Set(scope)) : registry;
}

/** The models a scoped session's catalog lists, or undefined when unscoped. */
export function sessionScopedModels(
	ctx: SessionModelContext,
	registry: ModelRegistryAdapter,
): RoutingModel[] | undefined {
	const scope = modelScopeOf(registry);
	if (!scope) return undefined;
	const inScope = new Set(scope);
	const own = ownScopedModels(ctx)
		.map(({ model }) => model)
		.filter((model) => inScope.has(`${model.provider}/${model.id}`));
	// Only an inherited allowlist applies: list what the registry resolves.
	return own.length > 0 ? own : registry.available();
}

function asPiModel(model: RoutingModel): Model<any> {
	return {
		provider: model.provider,
		id: model.id,
		name: model.id,
		api: "openai-completions",
		baseUrl: "",
		reasoning: model.reasoning,
		thinkingLevelMap: model.thinkingLevelMap,
		input: model.input?.filter(
			(entry): entry is "text" | "image" =>
				entry === "text" || entry === "image",
		) ?? ["text"],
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
