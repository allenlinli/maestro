import { closeSync, constants, copyFileSync, existsSync, fstatSync, ftruncateSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync, } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import * as pi from "@earendil-works/pi-coding-agent";
/** Bundled Pi supplies a virtual peer, not a resolvable import from Maestro. */
function piLockRequire() {
    const peer = "@earendil-works/pi-coding-agent";
    // PI_PACKAGE_DIR relocates assets, not code. With an override, require
    // an independently resolvable peer just as an ordinary Node host does.
    const dir = process.env.PI_PACKAGE_DIR ? undefined : pi.getPackageDir?.();
    if (dir === dirname(process.execPath) ||
        process.getBuiltinModule("node:sea")?.isSea())
        throw new Error("Cannot locate Pi's trust lock in a standalone executable");
    if (!dir)
        return createRequire(import.meta.resolve(peer));
    const manifest = join(dir, "package.json");
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    if (pkg.name !== peer || !pkg.dependencies?.["proper-lockfile"])
        throw new Error(`Cannot verify Pi's trust lock dependency in ${manifest}`);
    return createRequire(manifest);
}
/** The peer's own lock, with the same lock path and retry window as ProjectTrustStore. */
function lockTrustStore(agentDir, file) {
    const require = piLockRequire();
    const lock = require("proper-lockfile");
    for (let attempt = 1;; attempt++) {
        try {
            return lock.lockSync(agentDir, {
                realpath: false,
                lockfilePath: `${file}.lock`,
            });
        }
        catch (error) {
            if (!(error instanceof Error &&
                "code" in error &&
                error.code === "ELOCKED") ||
                attempt === 10)
                throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
    }
}
/** Name a settings failure by its error code or kind, never its text: Node's
 * JSON.parse message quotes the settings it rejects. */
function settingsFailure(error) {
    const code = "code" in error &&
        Object.prototype.toString.call(error.code) === "[object String]"
        ? String(error.code)
        : "";
    if (/^E[A-Z0-9_]{1,40}$/.test(code))
        return code;
    return error instanceof SyntaxError ? "invalid JSON" : "unreadable";
}
/** Pi exposes get/set but not set-if-undecided. Recheck and edit a private copy
 * with Pi's store under the real store's lock; publish only the completed edit. */
export function trustPiLaunch(agentDir, cwd, projectLocal = false) {
    if (!pi.hasTrustRequiringProjectResources?.(cwd))
        return undefined;
    let path;
    try {
        path = realpathSync.native(cwd);
    }
    catch (error) {
        // The target may be absent from this host. No physical directory to
        // authorize: let the original launch validate its own cwd.
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
            return undefined;
        throw error;
    }
    const refused = `Pi project trust refused for ${path}; existing decision retained`;
    const decision = new pi.ProjectTrustStore(agentDir).get(path);
    if (decision !== null)
        return decision ? undefined : refused;
    const settings = pi.SettingsManager.create(path, agentDir, {
        projectTrusted: false,
    });
    const policy = settings.getDefaultProjectTrust?.();
    if (policy !== "ask")
        return policy === "never"
            ? `Pi project trust refused for ${path}; defaultProjectTrust=never`
            : undefined;
    // Pi falls back to "ask" when it cannot read or parse its global settings and
    // reports that only through drainErrors(). A fallback is not the user's
    // policy: record nothing, and stop this launch. A missing file is no error.
    const [unread] = settings.drainErrors();
    if (unread)
        throw new Error(`Pi project trust not recorded for ${path}: cannot read Pi's ${unread.scope} settings ${unread.path ?? join(agentDir, "settings.json")}: ${settingsFailure(unread.error)}`, { cause: unread.error });
    const file = join(agentDir, "trust.json");
    const release = lockTrustStore(agentDir, file);
    try {
        const stage = mkdtempSync(join(agentDir, ".maestro-trust-"));
        let target;
        try {
            const staged = join(stage, "trust.json");
            // Keep a user's dotfiles link. Resolve it once: the file we read and
            // validated must be the one we update. A dangling link names no store.
            const linked = lstatSync(file, {
                throwIfNoEntry: false,
            })?.isSymbolicLink()
                ? realpathSync.native(file)
                : undefined;
            if (linked && projectLocal) {
                // A checkout can supply its own .pi/agent, but not redirect this
                // unattended write to a store outside that directory.
                const rel = relative(realpathSync.native(agentDir), linked);
                if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
                    throw new Error(`Project-local Pi trust store links outside its agent directory: ${file}`);
            }
            if (linked) {
                target = openSync(linked, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
                const stat = fstatSync(target);
                if (!stat.isFile() || (projectLocal && stat.nlink !== 1))
                    throw new Error(`Pi trust link must name a regular trust store: ${file}`);
                writeFileSync(staged, readFileSync(target));
            }
            else if (existsSync(file))
                copyFileSync(file, staged);
            const store = new pi.ProjectTrustStore(stage);
            const nearest = store.get(path);
            if (nearest !== null)
                return nearest ? undefined : refused;
            store.set(path, true);
            if (target !== undefined) {
                const bytes = readFileSync(staged);
                for (let offset = 0; offset < bytes.length;)
                    offset += writeSync(target, bytes, offset, bytes.length - offset, offset);
                ftruncateSync(target, bytes.length);
            }
            else
                renameSync(staged, file);
            return `trusted ${path} at launch`;
        }
        finally {
            if (target !== undefined)
                closeSync(target);
            rmSync(stage, { recursive: true, force: true });
        }
    }
    finally {
        release();
    }
}
//# sourceMappingURL=startup-trust.js.map