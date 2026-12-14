// Copied next to the installed package for both the ordinary Node consumer and
// the bundled Pi CLI. Only the terminal surface is a fixture; no child runs.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CHILD_ENTRY_PATH } from "@weihung1017/maestro/adapters/pi/launch-command";
import { createDefaultRunSession } from "@weihung1017/maestro/runtime";
import { FakeSurfaceProvider } from "@weihung1017/maestro/testing";

export async function launch() {
	const dir = join(process.cwd(), "run dir");
	mkdirSync(join(dir, "sessions"), { recursive: true });
	mkdirSync(join(dir, ".pi", "skills"), { recursive: true });
	const parent = join(dir, "parent.jsonl");
	writeFileSync(
		parent,
		JSON.stringify({ type: "session", version: 3, id: "parent", cwd: dir }) +
			"\n",
	);
	const paneConfig = { mode: "tab", direction: "right", maxPerTab: 4 };
	const snapshot = {
		parent: {
			cwd: dir,
			invocationCwd: dir,
			sessionFile: parent,
			sessionId: "parent",
			sessionDir: join(dir, "sessions"),
			agentDir: dir,
		},
		parentRuntime: { provider: "test", modelId: "one", thinking: "high" },
		paneConfig,
		modelRegistry: {
			find: (p, id) => ({ provider: p, id, reasoning: true }),
			available: () => [],
			hasConfiguredAuth: () => true,
			supportedThinkingLevels: () => ["off", "high"],
			clampThinkingLevel: (_m, level) => level,
		},
	};
	const base = {
		configDir: dir,
		configExamplePath: join(process.cwd(), "config.json.example"),
		forcePolling: false,
		roles: [],
		getLaunchSnapshot: () => snapshot,
		hooks: { onSettled() {} },
		persistent: {
			send: () => ({ error: "fixture" }),
			stop: () => ({ error: "fixture" }),
			drain() {},
		},
	};
	assert.throws(
		() => createDefaultRunSession(base),
		/^Error: Pi run session requires a host surface binding$/,
	);
	const launches = [];
	let owners = 0;
	const hostSurface = {
		resolve: () => ({ backend: "legacy" }),
		createProvider: () => {
			owners++;
			return new FakeSurfaceProvider();
		},
		createLaunchProvider: () => {
			const provider = new FakeSurfaceProvider();
			launches.push(provider);
			return provider;
		},
	};
	const session = createDefaultRunSession({
		...base,
		hostSurface,
		platform: "linux",
	});
	const plan = {
		provider: "test",
		modelId: "one",
		model: "test/one",
		thinking: "high",
		modelSource: "request",
		thinkingSource: "parent",
	};
	const handle = await session.spawnPi({
		task: {
			id: "smoke",
			name: "child",
			prompt: "bounded",
			role: "",
			cwd: dir,
			behavior: { autoExit: true, persistent: false },
		},
		role: {
			name: "",
			version: "1",
			description: "fixture",
			systemPrompt: "",
			allowedTools: [],
		},
		plans: [plan],
		resolved: {},
		identity: {
			id: "public-smoke",
			logicalId: "logical-smoke",
			generationId: "generation-smoke",
			taskId: "inbox-smoke",
		},
	});
	assert.equal(owners, 1);
	assert.equal(launches.length, 1);
	const [command] = launches[0].commands(handle.surfaceId);
	assert(command.includes(" -e '" + DEFAULT_CHILD_ENTRY_PATH + "' "), command);
	assert.equal((await session.cancel("smoke")).status, "confirmed");
	await session.shutdown("quit");
}
