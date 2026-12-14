import assert from "node:assert/strict";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(mkdtempSync(join(tmpdir(), "maestro trust ")));
try {
	process.env.HOME = root;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	const peer = "@earendil-works/pi-coding-agent";
	const pi = await import(peer);
	const host = createRequire(import.meta.resolve(peer));
	const { createJiti } = host("jiti");
	const source = new URL(
		"../dist/maestro/adapters/pi/startup-trust.js",
		import.meta.url,
	);
	const isolated = join(root, "startup-trust.js");
	cpSync(source, isolated);
	const lock = new URL("../node_modules/proper-lockfile", import.meta.url);
	if (existsSync(lock)) {
		mkdirSync(join(root, "node_modules"));
		symlinkSync(
			fileURLToPath(lock),
			join(root, "node_modules/proper-lockfile"),
			"dir",
		);
	}
	const loader = createJiti(isolated, {
		virtualModules: { [peer]: pi },
		tryNative: false,
		fsCache: false,
	});
	for (const [name, adapter] of [
		["ordinary", await import(source)],
		["virtual", await loader.import(isolated)],
	]) {
		const dir = join(root, name),
			cwd = join(dir, "project"),
			file = join(dir, "trust.json");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
		const launch = () => adapter.trustPiLaunch(dir, cwd);
		const policy = (value) =>
			writeFileSync(
				join(dir, "settings.json"),
				JSON.stringify({ defaultProjectTrust: value }),
			);
		policy("never");
		assert.match(launch(), /refused/);
		assert(!existsSync(file));
		policy("ask");
		const release = host("proper-lockfile").lockSync(dir, {
			realpath: false,
			lockfilePath: file + ".lock",
		});
		try {
			assert.throws(launch, { code: "ELOCKED" });
			assert(!existsSync(file));
		} finally {
			release();
		}
		assert.match(launch(), /trusted/);
		assert.equal(launch(), undefined);
		const refusal = JSON.stringify({ [cwd]: false });
		writeFileSync(file, refusal);
		assert.match(launch(), /refused/);
		assert.equal(readFileSync(file, "utf8"), refusal);
		console.log(name, "passed");
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}
