// weihung fork: the subagent model scope follows `enabledModels` across /reload.
// Pi resolves the session's scope (ctx.scopedModels) only when it creates a
// session; /reload re-reads settings.json but keeps the old scope, so a model
// the boss added stayed out of the catalog until pi restarted.
import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import {
	refreshSessionModelScope,
	sessionModelRegistry,
} from "../../pi-extension/subagents/model-registry.ts";
import { createMockExtensionApi } from "../helpers/mock-extension-api.ts";

const model = (id: string) => ({ provider: "p", id, reasoning: true });
const models = ["old", "new", "other"].map(model);
const modelRegistry = {
	find: (provider: string, id: string) =>
		models.find((m) => m.provider === provider && m.id === id),
	getAvailable: () => models,
	hasConfiguredAuth: () => true,
};
const scoped = (...ids: string[]) => ids.map((id) => ({ model: model(id) }));
const settings = (enabledModels?: string[]) => ({
	getSettings: () => ({ enabledModels }),
});
type Ctx = Parameters<typeof sessionModelRegistry>[0];
const scopeOf = (ctx: Ctx) =>
	sessionModelRegistry(ctx, {}).scope?.slice().sort();

describe("subagent model scope refresh", () => {
	beforeEach(async () => {
		// Each case starts as a fresh process would: no load has recorded a scope.
		await refreshSessionModelScope(
			settings(undefined),
			{ modelRegistry, scopedModels: [] },
			{ reason: "startup" },
			[],
		);
	});

	it("re-resolves enabledModels on /reload when settings changed since pi resolved the scope", async () => {
		const ctx = { modelRegistry, scopedModels: scoped("old") };
		await refreshSessionModelScope(
			settings(["p/old"]),
			ctx,
			{ reason: "startup" },
			[],
		);
		assert.deepEqual(scopeOf(ctx), ["p/old"]);
		// The boss adds p/new to settings.json and runs /reload; pi keeps its scope.
		await refreshSessionModelScope(
			settings(["p/old", "p/new"]),
			ctx,
			{ reason: "reload" },
			[],
		);
		assert.deepEqual(scopeOf(ctx), ["p/new", "p/old"]);
		assert.ok(sessionModelRegistry(ctx, {}).find("p", "new"));
	});

	it("re-resolves on the first /reload this build sees (installed while pi ran)", async () => {
		const ctx = { modelRegistry, scopedModels: scoped("old") };
		await refreshSessionModelScope(
			settings(["p/*"]),
			ctx,
			{ reason: "reload" },
			[],
		);
		assert.deepEqual(scopeOf(ctx), ["p/new", "p/old", "p/other"]);
	});

	it("drops the scope on /reload when enabledModels was removed", async () => {
		const ctx = { modelRegistry, scopedModels: scoped("old") };
		await refreshSessionModelScope(
			settings(["p/old"]),
			ctx,
			{ reason: "startup" },
			[],
		);
		await refreshSessionModelScope(
			settings(undefined),
			ctx,
			{ reason: "reload" },
			[],
		);
		assert.equal(scopeOf(ctx), undefined);
	});

	it("keeps pi's scope when settings did not change, so a session-only /scoped-models pick survives /reload", async () => {
		const ctx = { modelRegistry, scopedModels: scoped("old") };
		await refreshSessionModelScope(
			settings(["p/old"]),
			ctx,
			{ reason: "startup" },
			[],
		);
		ctx.scopedModels = scoped("old", "other");
		await refreshSessionModelScope(
			settings(["p/old"]),
			ctx,
			{ reason: "reload" },
			[],
		);
		assert.deepEqual(scopeOf(ctx), ["p/old", "p/other"]);
	});

	it("follows pi again once the session changes its own scope after a refresh", async () => {
		const ctx = { modelRegistry, scopedModels: scoped("old") };
		await refreshSessionModelScope(
			settings(["p/old", "p/new"]),
			ctx,
			{ reason: "reload" },
			[],
		);
		assert.deepEqual(scopeOf(ctx), ["p/new", "p/old"]);
		ctx.scopedModels = scoped("other");
		assert.deepEqual(scopeOf(ctx), ["p/other"]);
	});

	it("keeps a session-only /scoped-models pick across a later /reload with the same settings", async () => {
		const ctx = { modelRegistry, scopedModels: scoped("old") };
		await refreshSessionModelScope(
			settings(["p/old"]),
			ctx,
			{ reason: "startup" },
			[],
		);
		const changed = settings(["p/old", "p/new"]);
		await refreshSessionModelScope(changed, ctx, { reason: "reload" }, []);
		assert.deepEqual(scopeOf(ctx), ["p/new", "p/old"]);
		// /scoped-models picks p/other for this session only; settings stay the same.
		ctx.scopedModels = scoped("other");
		await refreshSessionModelScope(changed, ctx, { reason: "reload" }, []);
		assert.deepEqual(scopeOf(ctx), ["p/other"]);
	});

	it("honours a session pick equal to the scope the override replaced, such as all models", async () => {
		// Started unscoped; the boss then scopes the settings and reloads.
		const ctx = { modelRegistry, scopedModels: scoped() };
		await refreshSessionModelScope(
			settings(undefined),
			ctx,
			{ reason: "startup" },
			[],
		);
		const changed = settings(["p/old"]);
		await refreshSessionModelScope(changed, ctx, { reason: "reload" }, []);
		assert.deepEqual(scopeOf(ctx), ["p/old"]);
		// /scoped-models "all models": pi sets a new empty scope.
		ctx.scopedModels = scoped();
		assert.equal(scopeOf(ctx), undefined);
		await refreshSessionModelScope(changed, ctx, { reason: "reload" }, []);
		assert.equal(scopeOf(ctx), undefined);
	});

	it("a /model default pi adds to its stale scope is no pick: the settings scope still applies", async () => {
		// Startup scope A = {old, other}; settings become B = {other, new}.
		const ctx = { modelRegistry, scopedModels: scoped("old", "other") };
		await refreshSessionModelScope(
			settings(["p/old", "p/other"]),
			ctx,
			{ reason: "startup" },
			[],
		);
		const changed = settings(["p/other", "p/new"]);
		await refreshSessionModelScope(changed, ctx, { reason: "reload" }, []);
		assert.deepEqual(scopeOf(ctx), ["p/new", "p/other"]);
		// "Set as default" p/new: pi appends it to its own (startup) scope.
		ctx.scopedModels = [...ctx.scopedModels, { model: model("new") }];
		assert.deepEqual(scopeOf(ctx), ["p/new", "p/other"]);
		await refreshSessionModelScope(changed, ctx, { reason: "reload" }, []);
		assert.deepEqual(scopeOf(ctx), ["p/new", "p/other"]);
	});

	it("a /model default appended after enabledModels was removed leaves the session unscoped", async () => {
		const ctx = { modelRegistry, scopedModels: scoped("old", "other") };
		await refreshSessionModelScope(
			settings(["p/old", "p/other"]),
			ctx,
			{ reason: "startup" },
			[],
		);
		const removed = settings(undefined);
		await refreshSessionModelScope(removed, ctx, { reason: "reload" }, []);
		assert.equal(scopeOf(ctx), undefined);
		// "Set as default" p/new: pi appends it to its own (startup) scope.
		ctx.scopedModels = [...ctx.scopedModels, { model: model("new") }];
		await refreshSessionModelScope(removed, ctx, { reason: "reload" }, []);
		assert.equal(scopeOf(ctx), undefined);
	});

	it("leaves a --models scope to pi", async () => {
		const ctx = { modelRegistry, scopedModels: scoped("old") };
		await refreshSessionModelScope(
			settings(["p/old", "p/new"]),
			ctx,
			{ reason: "reload" },
			["pi", "--models", "p/old"],
		);
		assert.deepEqual(scopeOf(ctx), ["p/old"]);
	});

	it("a /reload rebuilds the subagents catalog and task shortlists from the new enabledModels", async () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		mkdirSync(join(dir, "herdr-agents"), { recursive: true });
		writeFileSync(
			join(dir, "herdr-agents", "config.json"),
			JSON.stringify({
				status: { enabled: false },
				models: { tasks: { coding: ["p/new", "p/old"] } },
			}),
		);
		const { default: subagentsExtension } = await import(
			new URL("../helpers/pi-extension.ts?scope-refresh", import.meta.url).href
		);
		const mock = createMockExtensionApi();
		Object.assign(mock.api, settings(["p/old"]));
		subagentsExtension(mock.api);
		const ctx = { hasUI: false, modelRegistry, scopedModels: scoped("old") };
		const start = async (reason: string) => {
			for (const handler of mock.eventHandlers.get("session_start") ?? [])
				await handler({ type: "session_start", reason }, ctx);
			const tool = mock.registeredTools.find((t) => t.name === "subagent");
			return String(tool.promptGuidelines.at(-1));
		};
		const before = await start("startup");
		assert.doesNotMatch(before, /p\/new/);
		Object.assign(mock.api, settings(["p/old", "p/new"]));
		const after = await start("reload");
		assert.match(after, /- p\/new — /);
		assert.match(after, /coding: p\/new, p\/old/);
	});
});
