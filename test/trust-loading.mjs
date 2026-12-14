import "./clean-host-env.ts";
import assert from "node:assert/strict";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const root = realpathSync(mkdtempSync(join(tmpdir(), "maestro trust ")));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.HOME = root;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const peer = "@earendil-works/pi-coding-agent";
const pi = await import(peer);
const host = createRequire(import.meta.resolve(peer));
const { createJiti } = host("jiti");
const lock = host("proper-lockfile");
const source = new URL(
	"../maestro/adapters/pi/startup-trust.ts",
	import.meta.url,
);

async function virtual(name, api = pi) {
	const isolated = join(root, `${name}.ts`);
	cpSync(source, isolated);
	for (const id of [peer, "proper-lockfile"])
		assert.throws(() => createRequire(isolated).resolve(id), {
			code: "MODULE_NOT_FOUND",
		});
	const loader = createJiti(isolated, {
		virtualModules: { [peer]: api },
		tryNative: false,
		fsCache: false,
	});
	return loader.import(isolated);
}

function project(name) {
	const dir = join(root, name);
	const cwd = join(dir, "project");
	const file = join(dir, "trust.json");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	const policy = (value) =>
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({ defaultProjectTrust: value }),
		);
	policy("ask");
	return { dir, cwd, file, policy };
}

function holdLock(dir, file) {
	return lock.lockSync(dir, {
		realpath: false,
		lockfilePath: `${file}.lock`,
	});
}

for (const [name, adapter] of [
	["ordinary", await import(source)],
	["virtual", await virtual("virtual")],
]) {
	test(`${name} Pi honors policy and saved decisions`, () => {
		const { dir, cwd, file, policy } = project(name);
		const launch = () => adapter.trustPiLaunch(dir, cwd);
		policy("never");
		assert.match(launch(), /refused/);
		assert(!existsSync(file));
		policy("ask");
		const release = holdLock(dir, file);
		try {
			assert.throws(launch, { code: "ELOCKED" });
			assert(!existsSync(file));
		} finally {
			release();
		}
		assert.match(launch(), /trusted/);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { [cwd]: true });
		assert.equal(launch(), undefined);
		const refusal = JSON.stringify({ [cwd]: false });
		writeFileSync(file, refusal);
		assert.match(launch(), /refused/);
		assert.equal(readFileSync(file, "utf8"), refusal);
	});

	test(`${name} Pi records no trust when it cannot read its settings`, () => {
		const { dir, cwd, file } = project(`${name} unreadable`);
		const settings = join(dir, "settings.json");
		writeFileSync(settings, '{"defaultProjectTrust": "never",');
		assert.throws(() => adapter.trustPiLaunch(dir, cwd), {
			message: `Pi project trust not recorded for ${cwd}: cannot read Pi's global settings ${settings}: invalid JSON`,
		});
		assert(!existsSync(file));
	});
}

// Open the race only after Pi has released its initial read lock. The staged
// store is a different instance and performs its real read under Maestro's lock.
async function afterRead(name, dir, action) {
	class TrustStore extends pi.ProjectTrustStore {
		constructor(path) {
			super(path);
			this.initial = path === dir;
		}
		get(path) {
			const value = super.get(path);
			if (this.initial) action();
			else assert(existsSync(join(dir, "trust.json.lock")));
			return value;
		}
	}
	return virtual(name, { ...pi, ProjectTrustStore: TrustStore });
}

test("Maestro cannot write through a competing outer trust lock", async () => {
	const { dir, cwd, file } = project("contention");
	let release;
	const adapter = await afterRead("locked", dir, () => {
		release = holdLock(dir, file);
	});
	try {
		assert.throws(() => adapter.trustPiLaunch(dir, cwd), { code: "ELOCKED" });
		assert(release && existsSync(`${file}.lock`));
		assert(!existsSync(file));
	} finally {
		release?.();
	}
});

test("Maestro rechecks a refusal made after Pi's initial read", async () => {
	const { dir, cwd, file } = project("race");
	const adapter = await afterRead("refusal", dir, () => {
		new pi.ProjectTrustStore(dir).set(dir, false);
	});
	assert.match(adapter.trustPiLaunch(dir, cwd), /refused/);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { [dir]: false });
	assert(!existsSync(`${file}.lock`));
});

test("an asset override does not choose the trust lock", async () => {
	const { dir, cwd, file } = project("override");
	const adapter = await virtual("override");
	process.env.PI_PACKAGE_DIR = pi.getPackageDir();
	try {
		assert.throws(() => adapter.trustPiLaunch(dir, cwd), /pi-coding-agent/);
		assert(!existsSync(file));
		process.env.PI_PACKAGE_DIR = dirname(process.execPath);
		const ordinary = await import(source);
		assert.match(ordinary.trustPiLaunch(dir, cwd), /trusted/);
	} finally {
		delete process.env.PI_PACKAGE_DIR;
	}
});

test("a missing host lock prevents an unattended write", async () => {
	const { dir, cwd, file } = project("incomplete");
	cpSync(join(pi.getPackageDir(), "package.json"), join(dir, "package.json"));
	const adapter = await virtual("missing", { ...pi, getPackageDir: () => dir });
	assert.throws(() => adapter.trustPiLaunch(dir, cwd), /proper-lockfile/);
	assert(!existsSync(file));
});

test("a non-Pi package directory is not a lock source", async () => {
	const { dir, cwd, file } = project("asset");
	const adapter = await virtual("asset", {
		...pi,
		getPackageDir: () => dirname(host.resolve("proper-lockfile")),
	});
	assert.throws(() => adapter.trustPiLaunch(dir, cwd), /trust lock/);
	assert(!existsSync(file));
});

test("a standalone executable directory is not a lock source", async () => {
	const { dir, cwd, file } = project("executable");
	const adapter = await virtual("executable", {
		...pi,
		getPackageDir: () => dirname(process.execPath),
	});
	assert.throws(() => adapter.trustPiLaunch(dir, cwd), /trust lock/);
	assert(!existsSync(file));
});
