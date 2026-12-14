import "./clean-host-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Pi 1.5.2's SettingsManager.create never throws for an unreadable or malformed
// global settings file: it falls back to defaultProjectTrust "ask" and reports
// the failure only through drainErrors(). The shipped adapter and its source
// run against a disposable package outside the checkout: a fake public Pi whose
// getPackageDir() names a package carrying a lock shim. Each launch runs in a
// child with a whitelisted environment and a scratch HOME and agent directory,
// so no daily Pi, trust store or installed module is read or written.
const checkout = fileURLToPath(new URL("..", import.meta.url));
const adapters = {
	shipped: fileURLToPath(
		new URL("../dist/maestro/adapters/pi/startup-trust.js", import.meta.url),
	),
	source: fileURLToPath(
		new URL("../maestro/adapters/pi/startup-trust.ts", import.meta.url),
	),
};
const root = realpathSync(mkdtempSync(join(tmpdir(), "maestro-settings-")));
after(() => rmSync(root, { recursive: true, force: true }));
const inside = (base, path) => {
	const rel = relative(base, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
assert(!inside(checkout, root), "the fixture must not see checkout modules");

const peerName = "@earendil-works/pi-coding-agent";
const pkg = join(root, "package");
const peer = join(pkg, "node_modules", peerName);
// Reachable only through Pi's own package, as the adapter loads it.
const lockShim = join(peer, "node_modules/proper-lockfile");
mkdirSync(join(pkg, "adapter"), { recursive: true });
mkdirSync(lockShim, { recursive: true });
writeFileSync(
	join(pkg, "package.json"),
	JSON.stringify({ private: true, type: "module" }),
);
copyFileSync(adapters.shipped, join(pkg, "adapter/startup-trust.js"));
copyFileSync(adapters.source, join(pkg, "adapter/startup-trust.ts"));
writeFileSync(
	join(peer, "package.json"),
	JSON.stringify({
		name: peerName,
		type: "module",
		main: "index.js",
		dependencies: { "proper-lockfile": "^4.1.2" },
	}),
);
// Pi's public surface as the adapter uses it. A missing settings file is no
// error; a read or parse failure leaves the defaults and is only drained.
writeFileSync(
	join(peer, "index.js"),
	`import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
export const control = { calls: [], options: [], drained: [], settingsReadError: undefined };
export function getPackageDir() {
	control.calls.push(["packageDir"]);
	return dirname(fileURLToPath(import.meta.url));
}
export function hasTrustRequiringProjectResources(cwd) {
	control.calls.push(["resources", cwd]);
	return true;
}
export class ProjectTrustStore {
	constructor(agentDir) {
		this.dir = agentDir;
		this.file = join(agentDir, "trust.json");
	}
	read() {
		return existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
	}
	get(cwd) {
		control.calls.push(["get", this.dir]);
		const data = this.read();
		for (let dir = cwd; ; dir = dirname(dir)) {
			if (data[dir] === true || data[dir] === false) return data[dir];
			if (dirname(dir) === dir) return null;
		}
	}
	set(cwd, decision) {
		control.calls.push(["set", this.dir]);
		writeFileSync(this.file, JSON.stringify({ ...this.read(), [cwd]: decision }, null, 2) + "\\n");
	}
}
export class SettingsManager {
	global = {};
	errors = [];
	static create(cwd, agentDir, options) {
		control.calls.push(["settings", cwd, agentDir]);
		control.options.push(options);
		const manager = new SettingsManager();
		const path = join(agentDir, "settings.json");
		try {
			if (existsSync(path)) {
				if (control.settingsReadError) throw control.settingsReadError;
				manager.global = JSON.parse(readFileSync(path, "utf8"));
			}
		} catch (error) {
			manager.errors.push({ scope: "global", path, error });
		}
		return manager;
	}
	getDefaultProjectTrust() {
		const value = this.global.defaultProjectTrust;
		return value === "always" || value === "never" ? value : "ask";
	}
	drainErrors() {
		const drained = this.errors;
		this.errors = [];
		control.drained.push(...drained.map(({ error }) => error));
		return drained;
	}
}
`,
);
writeFileSync(
	join(lockShim, "package.json"),
	JSON.stringify({ name: "proper-lockfile", main: "index.js" }),
);
writeFileSync(
	join(lockShim, "index.js"),
	`const control = { attempts: [], releases: 0 };
exports.control = control;
exports.lockSync = (dir, options) => {
	control.attempts.push({ dir, options: { ...options } });
	return () => {
		control.releases++;
	};
};
`,
);
writeFileSync(
	join(pkg, "driver.mjs"),
	`import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
const [adapter, agentDir, cwd, json] = process.argv.slice(2);
const scenario = JSON.parse(json);
const peer = "${peerName}";
const { control: pi } = await import(peer);
const host = createRequire(import.meta.resolve(peer));
const { control: lock } = host("proper-lockfile");
if (scenario.settingsReadError) {
	const { message, code } = scenario.settingsReadError;
	pi.settingsReadError = new Error(message);
	if (code !== undefined) pi.settingsReadError.code = code;
}
let adapterLock = "resolved";
try {
	createRequire(adapter).resolve("proper-lockfile");
} catch (error) {
	adapterLock = error.code;
}
const { trustPiLaunch } = await import(pathToFileURL(adapter).href);
let outcome;
try {
	outcome = { result: trustPiLaunch(agentDir, cwd) ?? null };
} catch (error) {
	const { cause } = error;
	outcome = { error: { message: error.message, cause: cause === undefined ? null : {
		drained: pi.drained.includes(cause),
		name: cause.name,
		message: cause.message,
	} } };
}
process.stdout.write(JSON.stringify({
	...outcome,
	calls: pi.calls,
	options: pi.options,
	attempts: lock.attempts,
	releases: lock.releases,
	resolved: {
		pi: fileURLToPath(import.meta.resolve(peer)),
		lock: host.resolve("proper-lockfile"),
		adapterLock,
	},
	agentEntries: readdirSync(agentDir).sort(),
}));
`,
);

let cases = 0;
/** A scoped agent directory and project; nothing outside `root` is touched. */
function scope(settings, trust) {
	const dir = join(root, `case-${++cases}`);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	mkdirSync(join(dir, "home"));
	if (settings !== undefined)
		writeFileSync(join(agentDir, "settings.json"), settings);
	const file = join(agentDir, "trust.json");
	if (trust !== undefined) writeFileSync(file, trust(cwd));
	return { dir, agentDir, cwd, file };
}

function launch(variant, where, scenario = {}) {
	const adapter = join(
		pkg,
		"adapter",
		`startup-trust.${variant === "shipped" ? "js" : "ts"}`,
	);
	const child = spawnSync(
		process.execPath,
		[
			join(pkg, "driver.mjs"),
			adapter,
			where.agentDir,
			where.cwd,
			JSON.stringify(scenario),
		],
		{
			cwd: pkg,
			env: {
				PATH: process.env.PATH,
				HOME: join(where.dir, "home"),
				TMPDIR: where.dir,
				PI_CODING_AGENT_DIR: where.agentDir,
			},
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.equal(child.status, 0, child.stderr || String(child.error));
	const run = JSON.parse(child.stdout);
	assert.equal(run.resolved.pi, join(peer, "index.js"));
	assert.equal(run.resolved.lock, join(lockShim, "index.js"));
	assert.equal(run.resolved.adapterLock, "MODULE_NOT_FOUND");
	for (const [, ...paths] of run.calls)
		for (const path of paths) assert(inside(where.dir, path), path);
	assert.deepEqual(
		run.agentEntries.filter((name) => name.startsWith(".maestro-trust-")),
		[],
		"staging must not outlive the launch",
	);
	return run;
}

const snapshot = (file) =>
	existsSync(file)
		? {
				bytes: readFileSync(file, "utf8"),
				ino: statSync(file).ino,
				mtimeMs: statSync(file).mtimeMs,
			}
		: null;
const lockAttempt = (agentDir) => ({
	dir: agentDir,
	options: { realpath: false, lockfilePath: join(agentDir, "trust.json.lock") },
});
const lockLookups = (run) =>
	run.calls.filter(([name]) => name === "packageDir").length;

for (const variant of ["shipped", "source"]) {
	test(`${variant}: an absent, empty or ask global settings file records trust once, under Pi's lock`, () => {
		for (const settings of [
			undefined,
			"{}",
			JSON.stringify({ defaultProjectTrust: "ask" }),
		]) {
			const where = scope(settings);
			const first = launch(variant, where);
			assert.equal(first.result, `trusted ${where.cwd} at launch`, settings);
			assert.deepEqual(JSON.parse(readFileSync(where.file, "utf8")), {
				[where.cwd]: true,
			});
			assert.equal(lockLookups(first), 1);
			assert.deepEqual(first.attempts, [lockAttempt(where.agentDir)]);
			assert.equal(first.releases, 1);
			assert.deepEqual(first.options, [{ projectTrusted: false }]);
			const persisted = snapshot(where.file);
			const second = launch(variant, where);
			assert.equal(second.result, null);
			assert.deepEqual(second.attempts, []);
			assert.deepEqual(snapshot(where.file), persisted);
		}
	});

	test(`${variant}: unreadable global settings stop the launch before the lock or any write, naming only the path and a bounded failure`, () => {
		// Each failure's own text quotes the marker, as Node's JSON.parse quotes
		// the settings it rejects; the launch error must not.
		const marker = "Q7xNC199";
		const never = JSON.stringify({ defaultProjectTrust: "never" });
		for (const [settings, settingsReadError, failure, cause] of [
			[
				`{"defaultProjectTrust": "never", "apiKey": ${marker}}`,
				undefined,
				"invalid JSON",
				"SyntaxError",
			],
			[
				never,
				{
					code: "EACCES",
					message: `EACCES: permission denied, open '${marker}'`,
				},
				"EACCES",
				"Error",
			],
			[
				never,
				{ code: `${marker} text`, message: marker },
				"unreadable",
				"Error",
			],
			[never, { message: marker }, "unreadable", "Error"],
		]) {
			const where = scope(settings, () =>
				JSON.stringify({ "/elsewhere": false }),
			);
			const before = snapshot(where.file);
			const run = launch(variant, where, { settingsReadError });
			assert.equal(
				run.result,
				undefined,
				"a fallback is not the user's policy",
			);
			assert(
				!run.error.message.includes(marker),
				`the settings failure text is not echoed: ${run.error.message}`,
			);
			assert.equal(
				run.error.message,
				`Pi project trust not recorded for ${where.cwd}: cannot read Pi's global settings ${join(where.agentDir, "settings.json")}: ${failure}`,
			);
			assert(run.error.cause?.drained, "the cause is the error Pi drained");
			assert.equal(run.error.cause.name, cause);
			assert(
				run.error.cause.message.includes(marker),
				"fixture: the original failure quotes the settings",
			);
			assert.equal(lockLookups(run), 0);
			assert.deepEqual(run.attempts, []);
			assert(!run.calls.some(([name]) => name === "set"));
			assert.deepEqual(snapshot(where.file), before);
			assert.deepEqual(run.agentEntries, ["settings.json", "trust.json"]);
		}
	});

	test(`${variant}: explicit policies and saved decisions keep their outcomes without locking or writing`, () => {
		for (const [settings, trust, expected] of [
			[
				JSON.stringify({ defaultProjectTrust: "never" }),
				undefined,
				/refused.*defaultProjectTrust=never$/,
			],
			[JSON.stringify({ defaultProjectTrust: "always" }), undefined, null],
			[
				undefined,
				(cwd) => JSON.stringify({ [cwd]: false }),
				/refused.*existing decision retained$/,
			],
			[undefined, (cwd) => JSON.stringify({ [cwd]: true }), null],
		]) {
			const where = scope(settings, trust);
			const before = snapshot(where.file);
			const run = launch(variant, where);
			if (expected === null) assert.equal(run.result, null);
			else assert.match(run.result, expected);
			assert.equal(lockLookups(run), 0);
			assert.deepEqual(run.attempts, []);
			assert.deepEqual(snapshot(where.file), before);
		}
	});
}
