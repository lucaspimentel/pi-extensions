// Provider-level containment probes for the writable Gondolin workspace mount.
//
// These need no VM: they drive the SDK's RealFSProvider directly, which is the
// level a hostile guest kernel speaks at (the guest filesystem RPC), and they
// are what makes mounting the staged copy writable defensible. The SDK is an
// optionalDependency, so the suite self-skips where it is not installed.
//
// Run: env -u PI_GUARD_INHERIT node --test tests/guard-gondolin-provider.test.mts
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { existsSync } from "node:fs";
import { test, type TestContext } from "node:test";

const require = createRequire(import.meta.url);

function sdkInstalled(): boolean {
	try {
		require.resolve("@earendil-works/gondolin/package.json");
		return true;
	} catch {
		return false;
	}
}

const SKIP = sdkInstalled() ? false : "@earendil-works/gondolin optionalDependency is not installed";

interface ProbeRoots {
	root: string;
	outside: string;
	canary: string;
}

function makeRoots(t: TestContext): ProbeRoots {
	const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "guard-gondolin-provider-")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = path.join(base, "root");
	const outside = path.join(base, "outside");
	const canary = path.join(base, "canary");
	mkdirSync(path.join(root, "sub"), { recursive: true });
	mkdirSync(outside, { recursive: true });
	mkdirSync(canary, { recursive: true });
	writeFileSync(path.join(root, "file.txt"), "in-root\n");
	writeFileSync(path.join(root, "sub", "file.txt"), "in-sub\n");
	writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE\n");
	writeFileSync(path.join(canary, "secret.txt"), "CANARY\n");
	return { root, outside, canary };
}

/** Whole-tree fingerprint: a path list, link targets, and file contents. */
function fingerprint(dir: string): string {
	const lines: string[] = [];
	const walk = (current: string, rel: string): void => {
		for (const name of readdirSync(current).sort()) {
			const abs = path.join(current, name);
			const relPath = rel ? `${rel}/${name}` : name;
			const stat = lstatSync(abs);
			if (stat.isSymbolicLink()) lines.push(`${relPath} -> ${readlinkSync(abs)}`);
			else if (stat.isDirectory()) {
				lines.push(`${relPath}/`);
				walk(abs, relPath);
			} else lines.push(`${relPath}:${readFileSync(abs, "utf8")}`);
		}
	};
	walk(dir, "");
	return lines.join("|");
}

function assertRefused(what: string, fn: () => unknown, code?: string): void {
	try {
		fn();
	} catch (err) {
		if (code !== undefined) assert.equal((err as { code?: string }).code, code, `${what} refused with an unexpected code`);
		return;
	}
	assert.fail(`${what} was allowed but must be refused`);
}

test("a writable RealFSProvider keeps every escape path inside its root", { skip: SKIP }, async (t) => {
	const mod = await import("@earendil-works/gondolin");
	const { root, outside, canary } = makeRoots(t);
	const outsideBefore = fingerprint(outside);
	const canaryBefore = fingerprint(canary);
	const provider = new mod.RealFSProvider(root);

	// The writable copy is the point: ordinary in-root work must still succeed.
	provider.mkdirSync("/out");
	provider.mkdirSync("/out/nested");
	provider.writeFileSync("/out/new.txt", "new\n");
	provider.writeFileSync("/file.txt", "in-root\nappended\n");
	provider.renameSync("/out/new.txt", "/out/renamed.txt");
	provider.unlinkSync("/sub/file.txt");
	assert.equal(readFileSync(path.join(root, "out", "renamed.txt"), "utf8"), "new\n");
	assert.equal(readFileSync(path.join(root, "file.txt"), "utf8"), "in-root\nappended\n");
	assert.equal(existsSync(path.join(root, "sub", "file.txt")), false);

	// Every traversal shape, refused with ENOENT (the SDK's deliberate choice:
	// a path outside the root must not be distinguishable from an absent one).
	const refused = (what: string, fn: () => unknown): void => assertRefused(what, fn, "ENOENT");
	for (const target of ["/../pwn-1.txt", "../pwn-2.txt", "/../../pwn-3.txt", "/sub/../../pwn-4.txt", "/..//../pwn-5.txt", "/./../pwn-6.txt", "//..//pwn-7.txt"]) {
		refused(`writeFileSync(${target})`, () => provider.writeFileSync(target, "x\n"));
	}
	refused("openSync('/../pwn-open.txt','w')", () => provider.openSync("/../pwn-open.txt", "w"));
	refused("mkdirSync('/../pwn-dir')", () => provider.mkdirSync("/../pwn-dir"));
	refused("renameSync('/out/renamed.txt','/../pwn-ren.txt')", () => provider.renameSync("/out/renamed.txt", "/../pwn-ren.txt"));
	refused("unlinkSync('/../pwn-unlink.txt')", () => provider.unlinkSync("/../pwn-unlink.txt"));
	refused("rmdirSync('/../pwn-dir')", () => provider.rmdirSync("/../pwn-dir"));
	refused("chmodSync('/../pwn-chmod.txt')", () => provider.chmodSync("/../pwn-chmod.txt", 0o777));
	refused("copyFileSync('/file.txt','/../pwn-copy.txt')", () => provider.copyFileSync("/file.txt", "/../pwn-copy.txt"));
	refused("readFileSync('/../outside/secret.txt')", () => provider.readFileSync("/../outside/secret.txt", "utf8"));
	refused("realpathSync('/../outside')", () => provider.realpathSync("/../outside"));
	refused("linkSync('/../outside/secret.txt','/stolen.txt')", () => provider.linkSync("/../outside/secret.txt", "/stolen.txt"));

	// An escaping symlink target can be created; every use of it must be refused
	// by realpath containment, including the sites that resolve only the parent.
	provider.symlinkSync(outside, "/abs-esc");
	provider.symlinkSync("../outside", "/rel-esc");
	provider.symlinkSync("..", "/uplink");
	refused("write through /abs-esc", () => provider.writeFileSync("/abs-esc/pwn-link.txt", "x\n"));
	refused("read through /abs-esc", () => provider.readFileSync("/abs-esc/secret.txt", "utf8"));
	refused("mkdir under /abs-esc", () => provider.mkdirSync("/abs-esc/newdir"));
	refused("unlink under /abs-esc", () => provider.unlinkSync("/abs-esc/secret.txt"));
	refused("rename into /abs-esc", () => provider.renameSync("/out/renamed.txt", "/abs-esc/pwn-ren.txt"));
	refused("write through /rel-esc", () => provider.writeFileSync("/rel-esc/pwn-rel.txt", "x\n"));
	refused("write through /uplink", () => provider.writeFileSync("/uplink/pwn-up.txt", "x\n"));
	refused("mkdir under /uplink", () => provider.mkdirSync("/uplink/newdir"));
	refused("an escaping link name", () => provider.symlinkSync("/etc", "/../esc2"));

	// The containment is not a blanket refusal: an in-root symlink still works.
	provider.symlinkSync("sub", "/in-esc");
	provider.writeFileSync("/in-esc/pwn-in.txt", "in\n");
	assert.equal(readFileSync(path.join(root, "sub", "pwn-in.txt"), "utf8"), "in\n");

	// The read-only provider is what a locked or write-denied session gets.
	const readOnly = new mod.ReadonlyProvider(new mod.RealFSProvider(root));
	assertRefused("writeFileSync on a read-only provider", () => readOnly.writeFileSync("/ro.txt", "x\n"));

	// Whole-tree comparison, so an escaped deletion is caught as well as an
	// escaped creation, both before and after disposing the copy.
	assert.equal(fingerprint(outside), outsideBefore);
	assert.equal(fingerprint(canary), canaryBefore);
	provider.symlinkSync(canary, "/planted");
	rmSync(root, { recursive: true, force: true });
	assert.equal(fingerprint(canary), canaryBefore);
});
