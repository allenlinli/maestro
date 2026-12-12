// weihung fork: a routed model that is dropped (not in the session's scope, not
// registered, not authenticated, or failed to start) and replaced by another is
// said in one loud line, in the launch result and in the child's pane title.
import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import {
	formatModelSubstitution,
	resolveRuntimePlans,
	scopeModelRegistryAdapter,
	type ModelRegistryAdapter,
} from "../../maestro/core/routing.ts";
import { createLaunchPlanner } from "../../pi-extension/subagents/launch.ts";
import {
	announceFallbackSubstitution,
	registerSubagentTool,
} from "../../pi-extension/subagents/launch-tools.ts";
import {
	renderParentMessage,
	resolveResultPresentation,
} from "../../pi-extension/subagents/presentation.ts";
import { createDefaultRunSession } from "../../maestro/runtime/index.ts";
import { createWorktreeOperations } from "../../maestro/runtime/worktree-operations.ts";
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

it(
	"a worktree child's pane label carries the substitution line",
	{ skip: process.platform === "win32" },
	() =>
		fixture(async (f) => {
			const git = (args: string[]) =>
				execFileSync("git", args, { cwd: f.dir, stdio: "pipe" });
			git(["init", "-q", "-b", "main"]);
			git([
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"base",
			]);
			const worktreeOps = createWorktreeOperations();
			worktreeOps.seedProjectPackages = async () => [];
			f.options.infrastructure!.worktreeOperations = worktreeOps;
			const session = createDefaultRunSession(f.options);
			try {
				const labels: string[] = [];
				const pane = f.provider.createSurface({ name: "seed", cwd: f.dir });
				f.operations.createWorktree = (label, _cwd, branch) => {
					labels.push(label);
					return { path: f.dir, branch, workspaceId: "w", paneId: pane };
				};
				const input = f.input("wt");
				input.task.worktree = { branch: "wt" };
				input.plans = [
					{
						...input.plans[0],
						substitution: {
							requested: "test/out",
							reason: "test/out is not in the model registry",
						},
					},
				];
				await session.spawnPi(input);
				assert.deepEqual(labels, [
					"child ⚠ MODEL SUBSTITUTED: requested test/out, using test/one (test/out is not in the model registry)",
				]);
			} finally {
				await session.shutdown("quit");
			}
		}),
);

it("the completion names the model routing asked for, not its substitute, as requested", () => {
	const message = resolveResultPresentation(
		{
			exitCode: 0,
			elapsed: 3,
			summary: "done",
			summarySource: "host",
			fallbackAttempts: ["test/one"],
			runtimePlan: {
				provider: "test",
				modelId: "one",
				model: "test/one",
				thinking: "high",
				modelSource: "request",
				thinkingSource: "parent",
				substitution: {
					requested: "test/out",
					reason: "test/out is not in the model registry",
				},
			},
		},
		"builder",
	);
	const text = renderParentMessage(message);
	assert.match(text, /Requested model: test\/out/);
	assert.match(text, /Model used: test\/one/);
});

it("a fallback that starts after the launch returned tells the parent in one line", () => {
	const sent: {
		message: {
			customType: string;
			content: string;
			details: { lines: string[] };
		};
		options: { triggerTurn?: boolean };
	}[] = [];
	const api = {
		sendMessage: (message: never, options: { triggerTurn?: boolean }) =>
			sent.push({ message, options }),
	};
	const plan = {
		provider: "test",
		modelId: "one",
		model: "test/one",
		thinking: "high",
		modelSource: "request",
		thinkingSource: "parent",
	} as const;
	const next = {
		...plan,
		modelId: "two",
		model: "test/two",
		substitution: {
			requested: "test/one",
			reason: "test/one failed: account rejected",
		},
	};
	assert.equal(
		announceFallbackSubstitution(api, undefined, {
			name: "builder",
			runtimePlan: next,
		}),
		false,
		"a first attempt is announced by the launch result",
	);
	assert.equal(
		announceFallbackSubstitution(
			api,
			{ runtimePlan: next },
			{ name: "builder", runtimePlan: next },
		),
		false,
		"the same model is no fallback",
	);
	assert.equal(
		announceFallbackSubstitution(
			api,
			{ runtimePlan: plan },
			{ name: "builder", runtimePlan: next },
		),
		true,
	);
	assert.equal(sent.length, 1);
	const line =
		"⚠ MODEL SUBSTITUTED: requested test/one, using test/two (test/one failed: account rejected)";
	assert.equal(sent[0].message.customType, "subagent_status");
	assert.ok(sent[0].message.content.includes(line), sent[0].message.content);
	assert.deepEqual(sent[0].message.details.lines, [`builder: ${line}`]);
	assert.deepEqual(sent[0].options, { triggerTurn: false });
});
