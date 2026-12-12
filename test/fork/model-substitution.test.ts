// weihung fork: a routed model that is dropped (not in the session's scope, not
// registered, not authenticated, or failed to start) and replaced by another is
// said in one loud line, in the launch result and in the child's pane title.
import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { it } from "node:test";
import {
	formatModelSubstitution,
	resolveRuntimePlans,
	scopeModelRegistryAdapter,
	type ModelRegistryAdapter,
} from "../../maestro/core/routing.ts";
import { createLaunchPlanner } from "../../pi-extension/subagents/launch.ts";
import { registerSubagentTool } from "../../pi-extension/subagents/launch-tools.ts";
import { createMockExtensionApi } from "../helpers/mock-extension-api.ts";
import { fixture } from "./pi-run-session-fixture.ts";

const registry: ModelRegistryAdapter = {
	find: (provider, id) =>
		id === "unknown" ? undefined : { provider, id, reasoning: true },
	available: () => [],
	hasConfiguredAuth: ({ id }) => id !== "noauth",
	supportedThinkingLevels: () => ["off", "low", "medium", "high"],
	clampThinkingLevel: (_model, level) => level,
};
const parent = {
	provider: "p",
	modelId: "parent",
	thinking: "medium",
} as const;
const plan = (model: string, tasks: string[], reg = registry) =>
	resolveRuntimePlans({ model }, {}, parent, reg, { coding: tasks })[0];

it("a task: shortlist names the dropped first choice, the model used and why", () => {
	const scoped = scopeModelRegistryAdapter(registry, new Set(["p/in"]));
	const used = plan("task:coding", ["p/out", "p/in"], scoped);
	assert.equal(used.model, "p/in");
	assert.deepEqual(used.substitution, {
		requested: "p/out",
		reason: "p/out is not in this session's enabledModels / --models",
	});
	assert.equal(
		formatModelSubstitution(used),
		"⚠ MODEL SUBSTITUTED: requested p/out, using p/in (p/out is not in this session's enabledModels / --models)",
	);
	assert.match(
		plan("task:coding", ["p/unknown", "p/in"]).substitution!.reason,
		/p\/unknown is not in the model registry/,
	);
	assert.match(
		plan("task:coding", ["p/noauth", "p/in"]).substitution!.reason,
		/p\/noauth has no configured authentication/,
	);
});

it("a task: shortlist whose first choice is usable carries no substitution", () => {
	const used = plan("task:coding", ["p/in", "p/unknown"]);
	assert.equal(used.substitution, undefined);
	assert.equal(formatModelSubstitution(used), undefined);
});

it("the launch result and the child's pane title say a task: pick was substituted", () =>
	fixture(async (f) => {
		const { api, registeredTools } = createMockExtensionApi();
		api.getThinkingLevel = () => "high";
		const runtime = {
			pi: api,
			runningSubagents: new Map(),
			session: f.session,
		};
		const snapshot = f.options.getLaunchSnapshot();
		const planner = createLaunchPlanner({
			runtime,
			modelConfig: { agents: {}, tasks: { coding: ["test/out", "test/one"] } },
			paneConfig: snapshot.paneConfig,
		});
		registerSubagentTool(api, {
			...planner,
			runtime,
			shouldRegister: () => true,
			updateWidget() {},
			subagentRoutingGuidelines: [],
			persistentCapacityError: () => undefined,
			spawningConfig: { maxDepth: 2 },
		});
		const one = { provider: "test", id: "one", reasoning: true };
		const tool = registeredTools.find((t) => t.name === "subagent");
		const result = await tool.execute(
			"launch",
			{ name: "builder", task: "bounded", model: "task:coding" },
			undefined,
			undefined,
			{
				cwd: f.dir,
				model: one,
				scopedModels: [{ model: one }],
				modelRegistry: {
					find: (provider: string, id: string) => ({
						provider,
						id,
						reasoning: true,
					}),
					getAvailable: () => [one],
					hasConfiguredAuth: () => true,
				},
				sessionManager: {
					getSessionId: () => "parent",
					getSessionFile: () => snapshot.parent.sessionFile,
					getSessionDir: () => snapshot.parent.sessionDir,
				},
			},
		);
		const line =
			"⚠ MODEL SUBSTITUTED: requested test/out, using test/one (test/out is not in this session's enabledModels / --models)";
		const text = String(result.content[0].text);
		assert.ok(text.includes(line), text);
		assert.equal(text.split("\n").filter((l) => l.includes("⚠")).length, 1);
		assert.deepEqual(result.details.runtimePlan.substitution, {
			requested: "test/out",
			reason: "test/out is not in this session's enabledModels / --models",
		});
		const [pane] = f.provider.listSurfaces();
		assert.equal(pane.name, `builder ${line}`);
		f.complete(f.session.getRecord(result.details.id)!);
	}));

it("a fallback that replaces a refused first candidate says so in the pane title and the started details", () =>
	fixture(async (f) => {
		const input = f.input();
		const first = input.plans[0];
		input.plans = [first, { ...first, model: "test/two", modelId: "two" }];
		input.prepareAttempt = () => {
			const snapshot = f.options.getLaunchSnapshot();
			snapshot.modelRegistry = scopeModelRegistryAdapter(
				snapshot.modelRegistry,
				new Set(["test/two"]),
			);
			return { ...input, snapshot };
		};
		await f.session.spawnPi(input);
		const record = f.latest()!;
		assert.equal(record.runtimePlan?.model, "test/two");
		assert.equal(record.runtimePlan?.substitution?.requested, "test/one");
		assert.match(
			record.runtimePlan!.substitution!.reason,
			/^test\/one failed: model "test\/one" is outside this session's model scope/,
		);
		assert.equal(
			f.session.getStarted(input.task.id)?.runtimePlan?.substitution?.requested,
			"test/one",
		);
		const [pane] = f.provider.listSurfaces();
		assert.match(
			pane.name!,
			/^child ⚠ MODEL SUBSTITUTED: requested test\/one, using test\/two \(test\/one failed: /,
		);
		f.complete(record);
	}));
