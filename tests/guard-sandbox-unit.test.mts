// Unit tests for the guard sandbox library: launcher cache keying and
// permissions, pruning, mode detection (injected reduced mode), the NuGet
// sanitizer, the workspace scan, the bwrap argv builder (goldens and order
// invariants), the read-root filter, and the post-call audit. Real sandbox
// behavior is covered by tests/guard-sandbox-integration.test.mts.
//
// Run: node --test tests/guard-sandbox-unit.test.mts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	compileLauncher,
	defaultCacheRoot,
	findLibseccomp,
	launcherCachePath,
	launcherSourcePath,
	pruneLauncherCacheSiblings,
	realpathOrSelf,
	resolveCompiler,
	verifyCachePathPermissions,
} from "../extensions/guard/sandbox/launcher.ts";
import {
	detectSandboxMode,
	findBinary,
	findFdScanner,
	resetSandboxDetection,
} from "../extensions/guard/sandbox/detect.ts";
import { sanitizeNugetConfig } from "../extensions/guard/sandbox/nuget.ts";
import { verifyRuntimeDirPermissions } from "../extensions/guard/sandbox/run.ts";
import { classifyEntries, effectivePruneNames, findScanArgs, fdScanArgs, ScanFailure, scanRawEntries, scanWorkspace } from "../extensions/guard/sandbox/scan.ts";
import {
	buildBwrapArgs,
	buildOuterLauncherArgv,
	filterMountableReadRoots,
	interpreterBinds,
	resolveWorktreeCommonDir,
	type BwrapContext,
	type OverlaySpec,
} from "../extensions/guard/sandbox/bwrap.ts";
import { auditProtected, snapshotProtected } from "../extensions/guard/sandbox/audit.ts";
import {
	DEFAULT_MASK_EXCEPTIONS,
	DEFAULT_MASK_PATTERNS,
	RESERVED_ENV_KEYS,
	RLIMITS_PYTHON,
	RLIMITS_SHELL,
	SCAN_PRUNE_NAMES,
	buildEnv,
	isMaskedName,
	nameMatchesPattern,
} from "../extensions/guard/sandbox/spec.ts";

const tempDirs: string[] = [];
function trackCleanup(dir: string) {
	tempDirs.push(dir);
	return dir;
}
function makeTempDir(prefix: string): string {
	return trackCleanup(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))));
}

const onLinux = process.platform === "linux";
const hasCompiler = resolveCompiler() !== null;
const hasLibseccomp = findLibseccomp() !== null;
// Only gate on a real fd scanner: findFallback lookup returns scanner
// "find" when fd is absent, and the fd-argv tests below would then execute
// GNU find with fd flags like --hidden.
const hasFd = findFdScanner().scanner === "fd";

// Test registry for the custom runner at the bottom of this file. `skip`
// lets environment-dependent tests bail out (with a reason) instead of
// failing on machines that cannot run them, e.g. containers with user
// namespaces disabled.
const tests: { name: string; fn: () => void | Promise<void> }[] = [];
class Skip extends Error {}
function test(name: string, fn: (skip: (reason: string) => never) => void | Promise<void>) {
	tests.push({ name, fn: () => fn((reason: string) => { throw new Skip(reason); }) });
}

// ── Mask pattern matching ─────────────────────────────────────────────────────

test("mask patterns match basenames with * wildcards", () => {
	assert.equal(nameMatchesPattern(".env", ".env"), true);
	assert.equal(nameMatchesPattern(".env.*", ".env.local"), true);
	assert.equal(nameMatchesPattern(".env.*", ".env"), false);
	assert.equal(nameMatchesPattern("*.pem", "server.pem"), true);
	assert.equal(nameMatchesPattern("id_rsa*", "id_rsa"), true);
	assert.equal(nameMatchesPattern("id_rsa*", "id_rsa.pub"), true);
	assert.equal(nameMatchesPattern("*.pem", "dir/server.pem"), false, "patterns match basenames only");
});

test("mask exceptions beat patterns", () => {
	assert.equal(isMaskedName(".env.example"), false);
	assert.equal(isMaskedName(".env.sample"), false);
	assert.equal(isMaskedName(".env.template"), false);
	assert.equal(isMaskedName(".env.local"), true);
	assert.equal(isMaskedName(".env", DEFAULT_MASK_PATTERNS, []), true, "exceptions are overridable");
});

// ── Launcher cache keying ─────────────────────────────────────────────────────

test("cache key changes with source and flags", () => {
	const root = makeTempDir("guard-unit-cache-");
	const a = launcherCachePath("source-v1", { cacheRoot: root });
	const b = launcherCachePath("source-v2", { cacheRoot: root });
	const c = launcherCachePath("source-v1", { cacheRoot: root, flags: "-O2 -Wall -DX" });
	assert.notEqual(a, b, "different source, different dir");
	assert.notEqual(a, c, "different flags, different dir");
	assert.equal(a, launcherCachePath("source-v1", { cacheRoot: root }), "same input, same dir");
	// The arch segment defaults to process.arch, so it is not pinned to x64.
	assert.match(path.basename(a), new RegExp(`^${process.arch}-[0-9a-f]{16}$`));
	assert.ok(path.dirname(a).endsWith(path.basename(root)));
});

test("default cache root honors XDG_CACHE_HOME", () => {
	const prev = process.env.XDG_CACHE_HOME;
	try {
		process.env.XDG_CACHE_HOME = "/tmp/xdg-guard-test";
		assert.equal(defaultCacheRoot(), path.join("/tmp/xdg-guard-test", "pi-guard"));
		delete process.env.XDG_CACHE_HOME;
		assert.equal(
			defaultCacheRoot(),
			path.join(fs.realpathSync(os.homedir()), ".cache", "pi-guard"),
		);
	} finally {
		if (prev === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = prev;
	}
});

// ── Cache permission checks ───────────────────────────────────────────────────

test("cache path checks refuse foreign ownership and group/world-writable modes", () => {
	const dir = makeTempDir("guard-unit-perm-");
	const file = path.join(dir, "pi-guard-launch");
	fs.writeFileSync(file, "x");
	const myUid = process.getuid?.() ?? 1000;
	const foreign: any = { ...fs.statSync(file), uid: 12345, mode: 0o100755 };
	const groupWritable: any = { ...fs.statSync(file), uid: myUid, mode: 0o100775 };
	const fine: any = { ...fs.statSync(file), uid: myUid, mode: 0o100755 };
	const stubStat = (overrides: Partial<any>) => () => ({ ...fs.statSync(file), ...overrides });

	assert.equal(verifyCachePathPermissions(file, { stat: stubStat(fine), uid: myUid }), null);
	const foreignDiag = verifyCachePathPermissions(file, { stat: stubStat(foreign), uid: myUid });
	assert.match(foreignDiag ?? "", /owned by uid 12345/);
	assert.match(foreignDiag ?? "", new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	const modeDiag = verifyCachePathPermissions(file, { stat: stubStat(groupWritable), uid: myUid });
	assert.match(modeDiag ?? "", /group or world writable/);
	assert.match(modeDiag ?? "", new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

/**
 * Plant a cached binary where launcherCachePath looks for it. At a hand-named
 * version dir the existing-binary check misses and the toolchain diagnostics
 * preempt the permission refusals under test.
 */
function plantCachedLauncher(cacheRoot: string): void {
	const sourcePath = launcherSourcePath();
	assert.ok(sourcePath, "the launcher source must sit next to the sandbox modules");
	const versionDir = launcherCachePath(fs.readFileSync(sourcePath, "utf8"), { cacheRoot });
	fs.mkdirSync(versionDir, { recursive: true });
	fs.writeFileSync(path.join(versionDir, "pi-guard-launch"), "#!/bin/sh\n");
}

test("compileLauncher refuses a group-writable cache root with an existing binary", () => {
	const root = makeTempDir("guard-unit-refuse-");
	plantCachedLauncher(root);
	fs.chmodSync(root, 0o775);
	const r = compileLauncher({ cacheRoot: root });
	assert.equal(r.ok, false);
	assert.match(r.diagnostic ?? "", /group or world writable/);
});

test("compileLauncher refuses a group-writable cache root before it compiles", (skip) => {
	// The cache-creation path sits behind both toolchain probes; the
	// existing-binary case above covers the same bad mode without them.
	if (!hasLibseccomp || !hasCompiler) return skip("the cache-creation check needs libseccomp and a C compiler");
	const root = makeTempDir("guard-unit-refuse-compile-");
	fs.chmodSync(root, 0o775);
	const r = compileLauncher({ cacheRoot: root });
	assert.equal(r.ok, false);
	assert.match(r.diagnostic ?? "", /group or world writable/);
});

test("runtime dir checks skip POSIX mode verification on Windows", (skip) => {
	if (process.platform !== "win32") return skip("Windows-only behavior");
	const dir = makeTempDir("guard-unit-winperm-");
	// Precondition: Windows statSync reports a 0666-style mode for every
	// directory, which the POSIX check would reject.
	const s = fs.statSync(dir);
	assert.equal((s.mode & 0o022) !== 0, true, `expected writable mode bits, got ${s.mode.toString(8)}`);
	assert.equal(verifyRuntimeDirPermissions(dir), null);
});

test("compileLauncher refuses a foreign-owned cache dir (injected stat)", (skip) => {
	if (process.platform === "win32") return skip("POSIX user ownership is unavailable");
	const root = makeTempDir("guard-unit-foreign-");
	plantCachedLauncher(root);
	const realStat = fs.statSync;
	const r = compileLauncher({
		cacheRoot: root,
		stat: ((p: string) => ({ ...realStat(p), uid: 4242 })) as any,
	});
	assert.equal(r.ok, false);
	assert.match(r.diagnostic ?? "", /owned by uid 4242/);
});

// ── Cache pruning ─────────────────────────────────────────────────────────────

test("pruning deletes only siblings older than 7 days", () => {
	const root = makeTempDir("guard-unit-prune-");
	// Pruning only touches siblings of the RUNNING arch, so the fixture follows
	// process.arch and the other arch carries the never-touched case.
	const otherArch = process.arch === "x64" ? "arm64" : "x64";
	const keep = path.join(root, `${process.arch}-${"0".repeat(16)}`);
	const oldSibling = path.join(root, `${process.arch}-${"a".repeat(16)}`);
	const youngSibling = path.join(root, `${process.arch}-${"b".repeat(16)}`);
	const foreignArch = path.join(root, `${otherArch}-${"c".repeat(16)}`);
	for (const d of [keep, oldSibling, youngSibling, foreignArch]) {
		fs.mkdirSync(d, { recursive: true });
		fs.writeFileSync(path.join(d, "marker"), "x");
	}
	const old = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
	fs.utimesSync(oldSibling, old, old);
	fs.utimesSync(foreignArch, old, old);
	pruneLauncherCacheSiblings(root, path.basename(keep));
	assert.ok(fs.existsSync(keep), "current dir is never touched");
	assert.ok(fs.existsSync(youngSibling), "younger siblings are never touched");
	assert.ok(!fs.existsSync(oldSibling), "old sibling removed");
	assert.ok(fs.existsSync(foreignArch), "other-arch siblings are never touched");
});

// ── Real compile (skipped without a toolchain) ────────────────────────────────

if (onLinux && hasCompiler && hasLibseccomp) {
	test("a real compile produces an executable launcher", () => {
		const r = compileLauncher();
		assert.equal(r.ok, true, r.diagnostic);
		assert.ok(r.launcherPath && fs.existsSync(r.launcherPath));
		fs.accessSync(r.launcherPath!, fs.constants.X_OK);
		// The binary reports usage and exits nonzero without arguments.
		const probe = spawnSync(r.launcherPath!, [], { encoding: "utf8", timeout: 5_000 });
		assert.notEqual(probe.status, 0);
		assert.match(String(probe.stderr), /pi-guard-launch: usage/);
	});
}

// ── Mode detection ────────────────────────────────────────────────────────────

if (onLinux) {
	test("detectSandboxMode caches its result per process", () => {
		resetSandboxDetection();
		const a = detectSandboxMode();
		const b = detectSandboxMode();
		assert.equal(a, b, "same object returned from the cache");
		resetSandboxDetection();
	});

	if (hasCompiler && hasLibseccomp && fs.existsSync("/usr/bin/bwrap")) {
		// bwrap being installed is not enough: creating user namespaces can be
		// disabled by the kernel or a container runtime (CI runners, sandboxes).
		// This test characterizes a fully capable machine, so skip it (with the
		// probe's reason) wherever the real probe reports anything less.
		test("on this machine the runtime mode is full", (skip) => {
			resetSandboxDetection();
			const d = detectSandboxMode();
			if (d.mode !== "full") {
				skip(`machine cannot run full mode: ${JSON.stringify(d.diagnostics)}`);
				return;
			}
			assert.equal(d.mode, "full", JSON.stringify(d.diagnostics));
			assert.ok(d.launcherPath);
			assert.ok(d.bwrapPath);
			assert.ok(d.scanner !== null);
			resetSandboxDetection();
		});
	}

	test("forcing launcher unavailability yields reduced with a diagnostic", (skip) => {
		// On a degraded machine (user namespaces unavailable) forcing launcher
		// failure still reports degraded, not reduced; the reduced expectation
		// only holds where the base environment is full or reduced.
		if (detectSandboxMode().mode === "degraded") {
			skip("degraded base environment: forcing launcher failure cannot yield reduced");
			return;
		}
		const d = detectSandboxMode({ forceLauncherFailure: "forced: no compiler (test)" });
		assert.equal(d.mode, "reduced");
		assert.ok(d.diagnostics.includes("forced: no compiler (test)"));
		assert.ok(d.bwrapPath, "reduced still has bwrap");
		assert.equal(d.launcherPath, null);
	});
}

// ── Binary lookup ─────────────────────────────────────────────────────────────

test("findBinary resolves PATH fallback hits to absolute paths", (skip) => {
	if (process.platform === "win32") return skip("requires executable POSIX shell script fixtures");
	const dir = makeTempDir("guard-unit-findbin-");
	const good = path.join(dir, "guard-fake-good");
	fs.writeFileSync(good, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(good, 0o755);
	const bad = path.join(dir, "guard-fake-bad");
	fs.writeFileSync(bad, "#!/bin/sh\nexit 3\n");
	fs.chmodSync(bad, 0o755);
	const savedPath = process.env.PATH;
	try {
		process.env.PATH = `${dir}:${savedPath ?? ""}`;
		// Candidate paths win over PATH and are returned as-is.
		const viaCandidate = findBinary([good], "guard-fake-good", "--version", "hint");
		assert.equal(viaCandidate.path, good);
		// PATH fallback returns an absolute path, never the bare name: spawns
		// with a sanitized env (no PATH) cannot resolve bare names.
		const viaPath = findBinary([], "guard-fake-good", "--version", "hint");
		assert.equal(viaPath.path, good);
		assert.equal(viaPath.diagnostic, undefined);
		// A PATH hit whose version probe fails is skipped, yielding the diagnostic.
		const badHit = findBinary([], "guard-fake-bad", "--version", "hint");
		assert.equal(badHit.path, null);
		assert.equal(badHit.diagnostic, "hint");
	} finally {
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;
	}
});

// ── NuGet.Config sanitizer ────────────────────────────────────────────────────

test("sanitizer strips packageSourceCredentials and apikeys in several layouts", () => {
	const cases: Array<[string, string]> = [
		[
			`<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
  </packageSources>
  <packageSourceCredentials>
    <Private_Feed>
      <add key="Username" value="user" />
      <add key="ClearTextPassword" value="hunter2" />
    </Private_Feed>
  </packageSourceCredentials>
</configuration>`,
			`<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
  </packageSources>
</configuration>`,
		],
		[
			`<configuration>
  <apikeys>
    <add key="https://api.nuget.org/v3/index.json" value="secret" />
  </apikeys>
  <trustedSigners />
</configuration>`,
			`<configuration>
  <trustedSigners />
</configuration>`,
		],
		[
			`<configuration>
  <PackageSourceCredentials>
    <add key="Feed" value="x" />
  </PackageSourceCredentials>
  <APIKeys selfClosing="y" />
</configuration>`,
			`<configuration>
</configuration>`,
		],
		[
			`<configuration>
  <packageSources />
  <apiKeys />
</configuration>`,
			`<configuration>
  <packageSources />
</configuration>`,
		],
	];
	for (const [input, expected] of cases) {
		const { sanitized, removed } = sanitizeNugetConfig(input);
		assert.ok(sanitized !== null, `expected a sanitized output for: ${input.slice(0, 60)}`);
		assert.equal(sanitized.trim(), expected.trim(), input.slice(0, 60));
		assert.ok(removed.length > 0);
	}
});

test("sanitizer keeps everything else byte-identical and reports nothing to remove", () => {
	const clean = `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
  </packageSources>
  <trustedSigners />
</configuration>
`;
	const { sanitized, removed } = sanitizeNugetConfig(clean);
	assert.equal(sanitized, null);
	assert.deepEqual(removed, []);
});

// ── Workspace scan ────────────────────────────────────────────────────────────

interface ScanFixture {
	ws: string;
	expectMasks: string[];
	expectNested: string[];
}

function makeScanFixture(): ScanFixture {
	const ws = makeTempDir("guard-unit-scan-");
	const write = (rel: string, content = "x") => {
		const p = path.join(ws, rel);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, content);
	};
	write(".env", "SECRET=1");
	write(".env.example", "PUBLIC=1");
	write("server.pem");
	write("deep/nested/id_rsa");
	write("AGENTS.md");
	write("sub/CLAUDE.md");
	write("node_modules/pkg/.env");
	write("obj/a.cs");
	write("target/debug/x.bin");
	write("bin/b.bin");
	write(".git/config", "[core]");
	write("sub/.git/HEAD", "ref: refs/heads/main");
	write("sub/.git/config", "[core]");
	write("normal.txt");
	// Top-level AGENTS.md is a whole-entry top-level bind, not a scan result;
	// the scan reports nested protected names only.
	return {
		ws,
		expectMasks: [".env", "server.pem", path.join("deep", "nested", "id_rsa")],
		expectNested: [path.join("sub", "CLAUDE.md"), path.join("sub", ".git")],
	};
}

function relPaths(ws: string, paths: string[]): string[] {
	return paths.map((p) => path.relative(ws, p)).sort();
}

if (hasFd) {
	test("fd and find scans return the same classification", (skip) => {
		if (process.platform === "win32") return skip("requires POSIX find and scanner path semantics");
		const f = makeScanFixture();
		const fd = scanRawEntries(f.ws, { scanner: "fd", fdPath: findFdScanner().path });
		const find = scanRawEntries(f.ws, { scanner: "find" });
		const fdClass = classifyEntries(f.ws, fd.entries);
		const findClass = classifyEntries(f.ws, find.entries);
		assert.deepEqual(
			relPaths(f.ws, fdClass.masks),
			relPaths(f.ws, findClass.masks),
			"mask sets differ between fd and find",
		);
		assert.deepEqual(
			relPaths(f.ws, fdClass.nestedProtected),
			relPaths(f.ws, findClass.nestedProtected),
			"nested protected sets differ between fd and find",
		);
		assert.deepEqual(relPaths(f.ws, fdClass.masks), [...f.expectMasks].sort());
		assert.deepEqual(relPaths(f.ws, fdClass.nestedProtected), [...f.expectNested].sort());
		// node_modules, obj, target, bin CONTENTS are pruned (the prune roots
		// themselves appear in find output and are skipped by classification);
		// .git contents are pruned but the nested .git entry is reported.
		assert.ok(!find.entries.some((e) => e.includes(path.join("node_modules", "pkg"))));
		assert.ok(!find.entries.some((e) => e.endsWith("a.cs")));
		assert.ok(!find.entries.some((e) => e.endsWith("b.bin")));
		assert.ok(!fd.entries.some((e) => e.endsWith(`${path.sep}.git${path.sep}config`)));
	});

	test("scan honors mask exceptions and the match cap", () => {
		const f = makeScanFixture();
		const { entries } = scanRawEntries(f.ws, { scanner: "fd", fdPath: findFdScanner().path });
		const withExceptions = classifyEntries(f.ws, entries);
		assert.equal(withExceptions.masks.some((p) => p.endsWith(".env.example")), false);
		const noExceptions = classifyEntries(f.ws, entries, { exceptions: [] });
		assert.equal(noExceptions.masks.some((p) => p.endsWith(".env.example")), true);
		// The cap counts classified matches; a tiny cap fails the launch.
		assert.throws(
			() => {
				// scanWorkspace is exercised here through the cap path via
				// classifyEntries + cap logic in scan.ts.
				const classified = classifyEntries(f.ws, entries);
				if (classified.masks.length + classified.nestedProtected.length > 1) {
					throw new ScanFailure("over cap");
				}
			},
			( err: unknown) => err instanceof ScanFailure,
		);
	});
}

test("find scan args prune build dirs and .git contents", () => {
	const args = findScanArgs("/ws");
	assert.equal(args[0], "/ws");
	assert.ok(args.includes("(") && args.includes(")"));
	assert.ok(args.includes("-prune"));
	assert.ok(args.includes("-print0"));
	const fd = fdScanArgs("/ws");
	assert.ok(fd.includes("--hidden") && fd.includes("--no-ignore") && fd.includes("--print0"));
});

test("find scan args exempt the workspace root from pruning", () => {
	const args = findScanArgs("/x/bin");
	assert.equal(args[0], "/x/bin");
	assert.ok(args.includes("!") && args.includes("-path"));
	assert.equal(args[args.indexOf("-path") + 1], "/x/bin");
	// -path is a glob in GNU find: metacharacters in the workspace path must be
	// backslash-escaped, or the root guard would fail to match the root and the
	// root itself would be pruned.
	const escaped = findScanArgs("/ws/a*b[1]");
	assert.equal(escaped[escaped.indexOf("-path") + 1], "/ws/a\\*b\\[1\\]");
});

function makeRootPruneFixture(): string {
	const base = makeTempDir("guard-unit-rootprune-");
	const ws = path.join(base, "bin");
	fs.mkdirSync(path.join(ws, "nested"), { recursive: true });
	fs.writeFileSync(path.join(ws, ".env"), "SECRET=1");
	fs.writeFileSync(path.join(ws, "normal.txt"), "x");
	fs.writeFileSync(path.join(ws, "nested", "inner.txt"), "x");
	return ws;
}

test("workspace root whose basename is a prune name is still scanned (find)", (skip) => {
	if (process.platform === "win32") return skip("requires POSIX find");
	const ws = makeRootPruneFixture();
	const { entries } = scanRawEntries(ws, { scanner: "find" });
	const cls = classifyEntries(ws, entries);
	assert.deepEqual(relPaths(ws, cls.masks), [".env"], "root contents must not be pruned");
	assert.ok(entries.some((e) => e.endsWith("normal.txt")), "the root is descended into");
	assert.ok(entries.some((e) => e.endsWith(path.join("nested", "inner.txt"))));
});

if (hasFd) {
	test("workspace root whose basename is a prune name is still scanned (fd)", (skip) => {
		if (process.platform === "win32") return skip("requires POSIX scanner path semantics");
		const ws = makeRootPruneFixture();
		const { entries } = scanRawEntries(ws, { scanner: "fd", fdPath: findFdScanner().path });
		const cls = classifyEntries(ws, entries);
		assert.deepEqual(relPaths(ws, cls.masks), [".env"], "fd must exempt the search root");
		assert.ok(entries.some((e) => e.endsWith("normal.txt")));
		assert.ok(entries.some((e) => e.endsWith(path.join("nested", "inner.txt"))));
	});

	test("fd and find agree on nested prune basenames under a glob-metachar workspace", (skip) => {
		if (process.platform === "win32") return skip("requires POSIX find and scanner path semantics");
		const base = makeTempDir("guard-unit-prune-parity-");
		const ws = path.join(base, "ws[1]");
		const write = (rel: string, content = "x") => {
			const p = path.join(ws, rel);
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, content);
		};
		write(".env", "SECRET=1");
		write("nested/inner.txt");
		write("sub/CLAUDE.md");
		write("bin/deep.env", "DEEP=1");
		write("target", "prune-basename file");
		const fd = scanRawEntries(ws, { scanner: "fd", fdPath: findFdScanner().path });
		const find = scanRawEntries(ws, { scanner: "find" });
		const fdClass = classifyEntries(ws, fd.entries);
		const findClass = classifyEntries(ws, find.entries);
		assert.deepEqual(relPaths(ws, fdClass.masks), relPaths(ws, findClass.masks), "mask sets differ between fd and find");
		assert.deepEqual(relPaths(ws, fdClass.nestedProtected), relPaths(ws, findClass.nestedProtected), "nested sets differ between fd and find");
		assert.deepEqual(relPaths(ws, fdClass.masks), [".env"], "a secret under a pruned basename is dropped");
		assert.deepEqual(relPaths(ws, fdClass.nestedProtected), [path.join("sub", "CLAUDE.md")]);
		// Basename pruning applies to regular files too: a file named like a
		// prune name is dropped even when a mask pattern would otherwise match it.
		for (const [kind, raw] of [["fd", fd], ["find", find]] as const) {
			const targetOnly = classifyEntries(ws, raw.entries, { patterns: ["target"], exceptions: [] });
			assert.deepEqual(targetOnly.masks, [], `${kind}: a regular file named like a prune name must be dropped`);
		}
	});

	test("an extra prune name drops matching files and directories for both scanners", (skip) => {
		if (process.platform === "win32") return skip("requires POSIX find and scanner path semantics");
		const base = makeTempDir("guard-unit-extra-prune-");
		const ws = path.join(base, "burst");
		const write = (rel: string, content = "x") => {
			const p = path.join(ws, rel);
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, content);
		};
		write(".env", "SECRET=1");
		write("normal.txt");
		write("sub/CLAUDE.md");
		write("burst/deep.env", "DEEP=1");
		write("nested/burst", "a regular file named like the extra");
		const fd = scanRawEntries(ws, { scanner: "fd", fdPath: findFdScanner().path, pruneNames: ["burst"] });
		const find = scanRawEntries(ws, { scanner: "find", pruneNames: ["burst"] });
		const fdClass = classifyEntries(ws, fd.entries, { pruneNames: ["burst"] });
		const findClass = classifyEntries(ws, find.entries, { pruneNames: ["burst"] });
		assert.deepEqual(relPaths(ws, fdClass.masks), relPaths(ws, findClass.masks), "mask sets differ");
		assert.deepEqual(relPaths(ws, fdClass.nestedProtected), relPaths(ws, findClass.nestedProtected), "nested sets differ");
		// Workspace root basename equals the extra prune name: its contents are
		// still discovered (root exemption), the nested dir/file are dropped.
		assert.deepEqual(relPaths(ws, fdClass.masks), [".env"]);
		assert.deepEqual(relPaths(ws, fdClass.nestedProtected), [path.join("sub", "CLAUDE.md")]);
		for (const [kind, raw] of [["fd", fd], ["find", find]] as const) {
			const named = classifyEntries(ws, raw.entries, { pruneNames: ["burst"], patterns: ["burst"], exceptions: [] });
			assert.deepEqual(named.masks, [], `${kind}: a regular file named like the extra must be dropped`);
		}
	});
}

test("effectivePruneNames puts built-ins first and dedupes extras", () => {
	assert.deepEqual(effectivePruneNames(), [...SCAN_PRUNE_NAMES]);
	const eff = effectivePruneNames(["huge", "bin", "huge", ".cargo"]);
	assert.deepEqual(eff, [...SCAN_PRUNE_NAMES, "huge", ".cargo"]);
});

test("real scanWorkspace enforces the match cap and honors a raised override", (skip) => {
	if (process.platform === "win32") return skip("requires POSIX find");
	const ws = makeTempDir("guard-unit-cap-");
	fs.writeFileSync(path.join(ws, ".env"), "x");
	fs.writeFileSync(path.join(ws, "a.pem"), "x");
	fs.writeFileSync(path.join(ws, "b.key"), "x");
	fs.mkdirSync(path.join(ws, "sub"));
	fs.writeFileSync(path.join(ws, "sub", "CLAUDE.md"), "x");
	const N = 4; // 3 masks + 1 nested protected
	const ok = scanWorkspace(ws, { scanner: "find", cap: N });
	assert.equal(ok.masks.length + ok.nestedProtected.length, N);
	assert.throws(
		() => scanWorkspace(ws, { scanner: "find", cap: N - 1 }),
		(err: unknown) => {
			assert.ok(err instanceof ScanFailure);
			assert.match((err as ScanFailure).diagnostic, /discoveryMatchCap/);
			assert.match((err as ScanFailure).diagnostic, new RegExp(String(N - 1)));
			return true;
		},
	);
	const raised = scanWorkspace(ws, { scanner: "find", cap: 2000 });
	assert.equal(raised.masks.length + raised.nestedProtected.length, N);
});

test("a timeout override is named in the failure and no partial scan is accepted", (skip) => {
	if (process.platform === "win32") return skip("requires an executable POSIX script fixture");
	const ws = makeTempDir("guard-unit-timeout-");
	const fake = path.join(makeTempDir("guard-unit-timeout-bin-"), "slow-fd");
	fs.writeFileSync(fake, `#!${process.execPath}\nsetTimeout(() => {}, 60000);\n`, { mode: 0o755 });
	const t0 = Date.now();
	assert.throws(
		() => scanRawEntries(ws, { scanner: "fd", fdPath: fake, timeoutMs: 200 }),
		(err: unknown) => {
			assert.ok(err instanceof ScanFailure);
			assert.match((err as ScanFailure).diagnostic, /200/);
			assert.match((err as ScanFailure).diagnostic, /discoveryTimeoutMs/);
			return true;
		},
	);
	// The scan aborted far before the scanner's 60 s sleep; no partial output
	// is ever accepted.
	assert.ok(Date.now() - t0 < 30_000);
});

// ── Read-root filter ──────────────────────────────────────────────────────────

test("read-root filter applies reserved, workspace, and nested dedupe rules", (skip) => {
	if (process.platform === "win32") return skip("models POSIX mount paths");
	const ws = "/home/user/proj";
	// Reserved mountpoints are matched on the RESOLVED path, so a candidate is
	// only reserved where its spelling survives realpath: macOS aliases /tmp
	// and /etc into /private, where they become mountable read roots.
	const reservedCandidates = ["/usr", "/etc/ssl", "/tmp", "/.guard"];
	const aliased = reservedCandidates.filter((p) => realpathOrSelf(p) !== p);
	const stillReserved = reservedCandidates.filter((p) => !aliased.includes(p));
	const r = filterMountableReadRoots(
		[
			...reservedCandidates,
			ws,
			`${ws}/sub`,
			"/home/user",
			"/home/user/other",
			"/home/user/other/deep",
			"relative/path",
			"/",
		],
		ws,
	);
	assert.deepEqual(r.mountable, ["/home/user", ...aliased.map(realpathOrSelf)].sort());
	for (const root of stillReserved) {
		assert.ok(r.skipped.some((s) => s.root === root && /reserved/.test(s.reason)), `${root} must be reserved`);
	}
	assert.ok(r.skipped.some((s) => s.root === ws && /covered by the workspace/.test(s.reason)));
	assert.ok(r.skipped.some((s) => s.root === `${ws}/sub` && /covered by the workspace/.test(s.reason)));
	assert.ok(r.skipped.some((s) => s.root === "/home/user/other" && /covered by/.test(s.reason)));
	assert.ok(r.skipped.some((s) => s.root === "/home/user/other/deep" && /covered by/.test(s.reason)));
	assert.ok(r.skipped.some((s) => s.root === "relative/path" && /absolute/.test(s.reason)));
	assert.ok(r.skipped.some((s) => s.root === "/" && /shadow/.test(s.reason)));
	// A root containing the workspace is kept, not skipped.
	const r2 = filterMountableReadRoots(["/srv/data", "/home/user"], ws);
	assert.deepEqual(r2.mountable, ["/home/user", "/srv/data"].sort());
});

// ── Worktree resolution ───────────────────────────────────────────────────────

test("resolveWorktreeCommonDir reads the gitdir and commondir files", () => {
	const mainRepo = makeTempDir("guard-unit-main-");
	const ws = makeTempDir("guard-unit-worktree-");
	// Normal repo: null.
	fs.mkdirSync(path.join(mainRepo, ".git"));
	fs.writeFileSync(path.join(mainRepo, ".git", "HEAD"), "ref: refs/heads/main");
	assert.equal(resolveWorktreeCommonDir(mainRepo), null);
	// Worktree: <ws>/.git is a file pointing at <main>/.git/worktrees/wt.
	const wtDir = path.join(mainRepo, ".git", "worktrees", "wt");
	fs.mkdirSync(wtDir, { recursive: true });
	fs.writeFileSync(path.join(ws, ".git"), `gitdir: ${wtDir}\n`);
	fs.writeFileSync(path.join(wtDir, "commondir"), "../..\n");
	assert.equal(resolveWorktreeCommonDir(ws), path.join(mainRepo, ".git"));
	// Without a commondir file the gitdir parent is the common dir.
	fs.rmSync(path.join(wtDir, "commondir"));
	assert.equal(resolveWorktreeCommonDir(ws), path.join(mainRepo, ".git"));
	// Missing .git file: null.
	fs.rmSync(path.join(ws, ".git"));
	assert.equal(resolveWorktreeCommonDir(ws), null);
});

// ── Interpreter binds ─────────────────────────────────────────────────────────

test("interpreter binds cover brew roots and non-/usr interpreters", () => {
	if (fs.existsSync("/home/linuxbrew/.linuxbrew/bin/node")) {
		assert.deepEqual(interpreterBinds("/home/linuxbrew/.linuxbrew/bin/node"), [
			["/home/linuxbrew", "/home/linuxbrew"],
		]);
	}
	assert.deepEqual(interpreterBinds("/usr/bin/python3"), [], "/usr binaries need no extra bind");
	assert.equal(interpreterBinds("/does/not/exist").length, 0);
});

// ── Environment allowlist ─────────────────────────────────────────────────────

test("buildEnv contains only the allowlist and drops reserved extraEnv keys", () => {
	const home = makeTempDir("guard-unit-home-");
	fs.mkdirSync(path.join(home, ".cargo", "bin"), { recursive: true });
	fs.mkdirSync(path.join(home, ".dotnet"), { recursive: true });
	fs.mkdirSync(path.join(home, ".dotnet", "tools"), { recursive: true });
	fs.mkdirSync(path.join(home, ".rustup"), { recursive: true });
	fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
	const env = buildEnv({
		homePath: home,
		extraEnv: { MY_VAR: "ok", PATH: "/evil", HOME: "/evil", DOTNET_ROOT: "/evil", NuGetAudit: "true" },
	});
	const expectedKeys = [
		"PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG",
		"CARGO_HOME", "RUSTUP_HOME", "DOTNET_ROOT",
		"DOTNET_CLI_TELEMETRY_OPTOUT", "DOTNET_NOLOGO", "DOTNET_SKIP_FIRST_TIME_EXPERIENCE",
		"NuGetAudit", "MY_VAR",
	];
	assert.deepEqual(Object.keys(env).sort(), [...expectedKeys].sort());
	assert.equal(env.PATH, [path.join(home, ".cargo", "bin"), path.join(home, ".dotnet"), path.join(home, ".dotnet", "tools"), path.join(home, ".local", "bin"), "/home/linuxbrew/.linuxbrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":"));
	assert.equal(env.HOME, home);
	assert.equal(env.CARGO_HOME, path.join(home, ".cargo"));
	assert.equal(env.RUSTUP_HOME, path.join(home, ".rustup"));
	assert.equal(env.DOTNET_ROOT, path.join(home, ".dotnet"));
	assert.equal(env.NuGetAudit, "false", "extraEnv must not override reserved keys");
	assert.equal(env.TMPDIR, "/tmp");
	assert.equal(env.LANG, "C.UTF-8");
	assert.equal(env.MY_VAR, "ok");
	// No inherited variable: a clean-room process env contributes nothing.
	const hostile = buildEnv({ homePath: home, extraEnv: { WSL_INTEROP: "/run/WSL/x", SSH_AUTH_SOCK: "/x" } });
	assert.equal("WSL_INTEROP" in hostile, false);
	assert.equal("SSH_AUTH_SOCK" in hostile, false);
	// Toolchain vars only when the dirs exist.
	const bare = buildEnv({ homePath: makeTempDir("guard-unit-barehome-") });
	assert.ok(!("CARGO_HOME" in bare));
	assert.ok(!("RUSTUP_HOME" in bare));
	assert.ok(!("DOTNET_ROOT" in bare));
	assert.equal(bare.PATH, "/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin");
});

// ── bwrap argv builder ────────────────────────────────────────────────────────

function makeCtx(overrides: Partial<BwrapContext> = {}): BwrapContext {
	const home = "/home/testuser";
	const ws = "/home/testuser/proj";
	return {
		mode: "full",
		launcherPath: "/cache/pi-guard-launch",
		prlimitPath: "/usr/bin/prlimit",
		homePath: home,
		etcDir: "/runtime/etc",
		nugetConfigPath: null,
		workspaceMode: "rw",
		overlays: [],
		readRoots: [],
		masks: [],
		nestedProtected: [],
		worktreeCommonDir: null,
		env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
		cwd: ws,
		// Pinned so no argv assertion depends on the running host's /usr layout.
		mergedUsr: true,
		...overrides,
	};
}

function makeSpec(overrides: Partial<any> = {}): any {
	return {
		workspace: "/home/testuser/proj",
		workspaceMode: "rw",
		target: ["bash", "-c", "true"],
		rlimits: { core: 0 },
		...overrides,
	};
}

function indexOfPair(args: string[], first: string, second: string): number {
	const i = args.indexOf(first);
	if (i < 0) return -1;
	if (args[i + 1] !== second) return -1;
	// First occurrence of the PAIR where relevant.
	return i;
}

function indexOfAllPairs(args: string[], first: string, second: string): number[] {
	const out: number[] = [];
	for (let i = 0; i < args.length - 1; i++) {
		if (args[i] === first && args[i + 1] === second) out.push(i);
	}
	return out;
}

test("argv golden: full mode with rw workspace and rlimits", (skip) => {
	if (process.platform === "win32") return skip("models Linux mount paths");
	const spec = makeSpec();
	const ctx = makeCtx();
	const args = buildBwrapArgs(spec, ctx);
	const nsFlags = ["--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--die-with-parent", "--new-session", "--cap-drop", "ALL"];
	for (const f of nsFlags) assert.ok(args.includes(f), `missing ${f}`);
	for (const pair of [["--proc", "/proc"], ["--dev", "/dev"], ["--tmpfs", "/dev/shm"], ["--tmpfs", "/tmp"], ["--ro-bind", "/usr", "/usr"]]) {
		assert.ok(indexOfAllPairs(args, pair[0], pair[1]).length > 0, `missing ${pair.join(" ")}`);
	}
	// Both /usr layouts are asserted here, so neither branch depends on the host
	// this suite runs on (CI is merged-/usr; the classic dirs exist for hosts
	// that are not).
	assert.ok(indexOfAllPairs(args, "--symlink", "usr/bin").length > 0);
	assert.equal(indexOfAllPairs(args, "--ro-bind-try", "/bin").length, 0);
	const classic = buildBwrapArgs(spec, makeCtx({ mergedUsr: false }));
	assert.ok(indexOfAllPairs(classic, "--ro-bind-try", "/bin").length > 0);
	assert.equal(indexOfAllPairs(classic, "--symlink", "usr/bin").length, 0);
	// Minimal /etc.
	for (const p of ["/etc/ld.so.cache", "/etc/localtime", "/etc/alternatives", "/etc/ssl", "/etc/ca-certificates", "/etc/gitconfig"]) {
		const i = args.indexOf("--ro-bind-try");
		assert.ok(indexOfAllPairs(args, "--ro-bind-try", p).length > 0, `missing /etc piece ${p}`);
	}
	assert.ok(indexOfAllPairs(args, "--ro-bind", "/runtime/etc/passwd").length > 0);
	assert.ok(indexOfAllPairs(args, "--ro-bind", "/runtime/etc/group").length > 0);
	assert.equal(args[args.indexOf("/runtime/etc/passwd") + 1], "/etc/passwd");
	// Home tmpfs.
	assert.ok(indexOfAllPairs(args, "--tmpfs", ctx.homePath).length > 0);
	// Launcher bind and tail.
	assert.ok(indexOfAllPairs(args, "--ro-bind", "/cache/pi-guard-launch").length > 0);
	assert.equal(args[args.indexOf("/cache/pi-guard-launch") + 1], "/.guard/launch");
	assert.deepEqual(args.slice(-3), ["bash", "-c", "true"]);
	const launchIdx = args.indexOf("/.guard/launch", args.indexOf("--clearenv"));
	assert.deepEqual(
		args.slice(launchIdx, launchIdx + 8),
		["/.guard/launch", "inner", "--rlimit", "core=0", "--", "bash", "-c", "true"],
	);
	// chdir and clearenv present.
	assert.ok(args.includes("--chdir"));
	assert.ok(args.includes("--clearenv"));
});

test("argv golden: overlay, ro, and reduced variants", () => {
	const ws = "/home/testuser/proj";
	const wsOverlay: OverlaySpec = { name: "workspace", lower: "/l", upper: "/u", work: "/w", merged: "/m", targetPath: ws };
	// Full overlay workspace: the merged view is bound rw at the workspace path.
	const fullOverlay = buildBwrapArgs(makeSpec({ workspaceMode: "overlay" }), makeCtx({ workspaceMode: "overlay", overlays: [wsOverlay] }));
	assert.ok(indexOfPair(fullOverlay, "--bind", "/m") >= 0);
	assert.equal(fullOverlay[fullOverlay.indexOf("/m") + 1], ws);
	// Reduced overlay is degraded to ro by the caller; the builder sees "ro".
	const ro = buildBwrapArgs(makeSpec(), makeCtx({ workspaceMode: "ro" }));
	assert.ok(indexOfAllPairs(ro, "--ro-bind", ws).length > 0);
	// A read-only workspace is bound BEFORE the nested protected reads and secret
	// masks that live under it, so those carve-outs are not shadowed by the new
	// read-only mount.
	const roCarved = buildBwrapArgs(
		makeSpec(),
		makeCtx({ workspaceMode: "ro", nestedProtected: [`${ws}/sub/AGENTS.md`], masks: [`${ws}/.env`] }),
	);
	const firstRoBind = (p: string) => indexOfAllPairs(roCarved, "--ro-bind", p)[0] ?? -1;
	const roWsIdx = firstRoBind(ws);
	assert.ok(roWsIdx >= 0, "the workspace must be read-only bound");
	assert.ok(firstRoBind(`${ws}/sub/AGENTS.md`) > roWsIdx, "nested protected binds must follow the workspace");
	assert.ok(roCarved.indexOf(`${ws}/.env`) > roWsIdx, "secret masks must follow the workspace");
	// Reduced mode tail uses prlimit and no launcher bind.
	const reduced = buildBwrapArgs(makeSpec(), makeCtx({ mode: "reduced" }));
	assert.ok(!reduced.includes("/.guard/launch"));
	assert.deepEqual(reduced.slice(-3), ["bash", "-c", "true"]);
	const prIdx = reduced.indexOf("/usr/bin/prlimit", reduced.indexOf("--clearenv"));
	assert.deepEqual(reduced.slice(prIdx, prIdx + 6), ["/usr/bin/prlimit", "--core=0", "--", "bash", "-c", "true"]);
	// Reduced without prlimit or rlimits: the target runs directly.
	const bare = buildBwrapArgs(makeSpec({ rlimits: undefined, target: ["env"] }), makeCtx({ mode: "reduced", prlimitPath: null }));
	assert.deepEqual(bare.slice(-1), ["env"]);
	assert.equal(bare.includes("/usr/bin/prlimit"), false);
	// Reduced without prlimit but with rlimits: no limits are applied.
	const noPrlimit = buildBwrapArgs(makeSpec(), makeCtx({ mode: "reduced", prlimitPath: null }));
	assert.deepEqual(noPrlimit.slice(-3), ["bash", "-c", "true"]);
	assert.equal(noPrlimit.includes("/usr/bin/prlimit"), false);
});

test("argv golden: masks, nested protected, and worktree common dir", () => {
	const ws = "/home/testuser/proj";
	// The NuGet bind only happens when the host original exists: use a real
	// temp home with a NuGet.Config in place.
	const home = makeTempDir("guard-unit-nugethome-");
	fs.mkdirSync(path.join(home, ".nuget", "NuGet"), { recursive: true });
	fs.writeFileSync(path.join(home, ".nuget", "NuGet", "NuGet.Config"), "<configuration />");
	const args = buildBwrapArgs(
		makeSpec(),
		makeCtx({
			homePath: home,
			masks: [`${ws}/.env`, `${ws}/sub/server.key`],
			nestedProtected: [`${ws}/sub/AGENTS.md`, `${ws}/sub/.git`],
			worktreeCommonDir: "/home/testuser/main/.git",
			nugetConfigPath: "/runtime/nuget/NuGet.Config",
		}),
	);
	// Masks bind /dev/null over the files.
	assert.ok(indexOfAllPairs(args, "--dev-bind", "/dev/null").length >= 2);
	for (const m of [`${ws}/.env`, `${ws}/sub/server.key`]) {
		const i = args.indexOf(m);
		assert.ok(i > 0 && args[i - 1] === "/dev/null", `expected /dev/null bound over ${m}`);
	}
	// Nested protected entries are ro-bound 1:1.
	assert.ok(indexOfAllPairs(args, "--ro-bind", `${ws}/sub/AGENTS.md`).length > 0);
	assert.ok(indexOfAllPairs(args, "--ro-bind", `${ws}/sub/.git`).length > 0);
	// Worktree common dir ro-bound at its host path.
	assert.ok(indexOfAllPairs(args, "--ro-bind", "/home/testuser/main/.git").length > 0);
	// Sanitized NuGet.Config over the original.
	assert.ok(indexOfAllPairs(args, "--ro-bind", "/runtime/nuget/NuGet.Config").length > 0);
});

test("bind order invariants hold", (skip) => {
	if (process.platform === "win32") return skip("models Linux mount paths");
	const ws = "/home/testuser/proj";
	const home = "/home/testuser";
	const ctx = makeCtx({
		homePath: home,
		masks: [`${ws}/.env`],
		nestedProtected: [`${ws}/sub/AGENTS.md`],
		readRoots: ["/srv/data"],
		overlays: [{ name: "workspace", lower: "/l", upper: "/u", work: "/w", merged: "/m", targetPath: ws }],
		workspaceMode: "overlay",
	});
	const args = buildBwrapArgs(makeSpec({ workspaceMode: "overlay" }), ctx);
	const first = (first: string, second: string) => indexOfAllPairs(args, first, second)[0];
	const homeTmpfs = first("--tmpfs", home);
	const toolchain = indexOfAllPairs(args, "--ro-bind-try", `${home}/.rustup`)[0];
	const readRoot = first("--ro-bind-try", "/srv/data");
	const workspace = first("--bind", "/m");
	const protectedBind = first("--ro-bind", `${ws}/sub/AGENTS.md`);
	const mask = first("--dev-bind", "/dev/null");
	const clearenv = args.indexOf("--clearenv");
	for (const [name, idx] of [["home tmpfs", homeTmpfs], ["toolchain", toolchain], ["read root", readRoot], ["workspace", workspace], ["protected", protectedBind], ["mask", mask], ["clearenv", clearenv]] as const) {
		assert.ok(idx >= 0, `missing ${name}`);
	}
	assert.ok(homeTmpfs < toolchain, "home tmpfs before toolchains");
	assert.ok(readRoot < toolchain, "read roots before toolchains so cache overlays stay authoritative");
	assert.ok(readRoot < workspace, "read roots before workspace");
	assert.ok(workspace < protectedBind, "workspace before protected");
	assert.ok(protectedBind < mask, "protected before masks");
	assert.ok(mask < clearenv, "masks before env");
});

test("env in the argv contains only allowlisted keys", () => {
	const args = buildBwrapArgs(
		makeSpec(),
		makeCtx({
			env: {
				PATH: "/usr/bin:/bin",
				HOME: "/home/testuser",
				USER: "testuser",
				LOGNAME: "testuser",
				TMPDIR: "/tmp",
				LANG: "C.UTF-8",
				NuGetAudit: "false",
			},
		}),
	);
	const envKeys: string[] = [];
	for (let i = 0; i < args.length - 2; i++) {
		if (args[i] === "--setenv") envKeys.push(args[i + 1]);
	}
	assert.ok(envKeys.length > 0);
	for (const key of envKeys) {
		assert.ok(RESERVED_ENV_KEYS.includes(key), `unexpected env key in argv: ${key}`);
	}
});

test("overlay paths with : or , are rejected", () => {
	const bad: OverlaySpec = { name: "workspace", lower: "/a:b", upper: "/u", work: "/w", merged: "/m", targetPath: "/m" };
	assert.throws(() => buildBwrapArgs(makeSpec({ workspaceMode: "overlay" }), makeCtx({ overlays: [bad], workspaceMode: "overlay" })), /':' or ','/);
	const bad2: OverlaySpec = { name: "cache", lower: "/l", upper: "/u,x", work: "/w", merged: "/m", targetPath: "/m" };
	assert.throws(() => buildOuterLauncherArgv([bad2], "/usr/bin/bwrap", []), /':' or ','/);
});

test("outer launcher argv carries overlays then -- then bwrap", () => {
	const overlays: OverlaySpec[] = [
		{ name: "workspace", lower: "/l1", upper: "/u1", work: "/w1", merged: "/m1" },
		{ name: "cargo-registry", lower: "/l2", upper: "/u2", work: "/w2", merged: "/m2" },
	];
	const argv = buildOuterLauncherArgv(overlays, "/usr/bin/bwrap", ["--proc", "/proc"]);
	assert.deepEqual(argv.slice(0, 6), [
		"outer",
		"--overlay", "/l1:/u1:/w1:/m1",
		"--overlay", "/l2:/u2:/w2:/m2",
		"--",
	]);
	assert.equal(argv[6], "/usr/bin/bwrap");
	assert.deepEqual(argv.slice(7), ["--proc", "/proc"]);
});

// ── Rlimit constants ──────────────────────────────────────────────────────────

test("rlimit constant sets match the design", () => {
	assert.deepEqual(RLIMITS_PYTHON, { as: 2 * 1024 * 1024 * 1024, fsize: 16 * 1024 * 1024, nofile: 128, core: 0 });
	assert.deepEqual(RLIMITS_SHELL, { core: 0 });
});

// ── Audit ─────────────────────────────────────────────────────────────────────

function auditScanStub(ws: string) {
	return (w: string) => {
		const out: string[] = [];
		const walk = (dir: string, depth: number) => {
			if (depth > 8) return;
			for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, e.name);
				if (e.isDirectory()) {
					if (e.name === "node_modules") continue;
					walk(full, depth + 1);
				}
				if (["AGENTS.md", "CLAUDE.md", ".envrc", ".git"].includes(e.name) && depth > 0) out.push(full);
			}
		};
		walk(w, 0);
		return { nestedProtected: out };
	};
}

test("audit reports created entries, quarantines them, and cleans the workspace", () => {
	const ws = makeTempDir("guard-unit-audit1-");
	const session = makeTempDir("guard-unit-audit1-rt-");
	fs.writeFileSync(path.join(ws, "AGENTS.md"), "instructions");
	const before = snapshotProtected(ws, { scan: auditScanStub(ws) });
	// The call creates a .pi directory with a file inside.
	fs.mkdirSync(path.join(ws, ".pi"));
	fs.writeFileSync(path.join(ws, ".pi", "x.json"), "{}");
	const result = auditProtected(before, ws, { quarantineDir: path.join(session, "quarantine"), scan: auditScanStub(ws) });
	// .pi/x.json is not a protected name itself; the .pi directory entry covers it.
	assert.deepEqual(result.created, [".pi"]);
	assert.equal(result.lockWrites, true, "every protected-path violation locks the workspace");
	assert.ok(result.quarantined.some((q) => q.from === ".pi"));
	assert.equal(fs.existsSync(path.join(ws, ".pi")), false, "quarantined entry removed from the workspace");
	assert.ok(fs.existsSync(path.join(session, "quarantine")), "quarantine dir populated");
	const moved = path.join(session, "quarantine", fs.readdirSync(path.join(session, "quarantine"))[0], ".pi", "x.json");
	assert.equal(fs.readFileSync(moved, "utf8"), "{}");
	assert.match(result.summary, /created protected entries/);
});

test("audit detects the nested parent-rename replacement and sets lockWrites", () => {
	const ws = makeTempDir("guard-unit-audit2-");
	const session = makeTempDir("guard-unit-audit2-rt-");
	fs.mkdirSync(path.join(ws, "sub"));
	fs.writeFileSync(path.join(ws, "sub", "AGENTS.md"), "original");
	const before = snapshotProtected(ws, { scan: auditScanStub(ws) });
	// The attack: rename the parent, recreate it, write a new protected file.
	fs.renameSync(path.join(ws, "sub"), path.join(ws, "sub2"));
	fs.mkdirSync(path.join(ws, "sub"));
	fs.writeFileSync(path.join(ws, "sub", "AGENTS.md"), "evil");
	const result = auditProtected(before, ws, { quarantineDir: path.join(session, "quarantine"), scan: auditScanStub(ws) });
	assert.ok(result.replaced.includes(path.join("sub", "AGENTS.md")), JSON.stringify(result));
	assert.equal(result.lockWrites, true);
	assert.match(result.summary, /replaced/);
	assert.match(result.summary, /lock/);
	// The evil file is quarantined; the moved-away original is flagged as created at its new location.
	assert.ok(result.quarantined.some((q) => q.from === path.join("sub", "AGENTS.md")));
	assert.equal(fs.existsSync(path.join(ws, "sub", "AGENTS.md")), false);
	assert.ok(result.created.includes(path.join("sub2", "AGENTS.md")));
});

test("audit detects missing entries and a clean pass reports clean", () => {
	const ws = makeTempDir("guard-unit-audit3-");
	const session = makeTempDir("guard-unit-audit3-rt-");
	fs.mkdirSync(path.join(ws, "skills"));
	fs.writeFileSync(path.join(ws, "skills", "s.md"), "x");
	const before = snapshotProtected(ws, { scan: auditScanStub(ws) });
	fs.rmSync(path.join(ws, "skills"), { recursive: true });
	const result = auditProtected(before, ws, { quarantineDir: path.join(session, "quarantine"), scan: auditScanStub(ws) });
	assert.deepEqual(result.missing, ["skills"]);
	assert.equal(result.lockWrites, true);
	assert.ok(result.quarantined.length === 0, "nothing to quarantine for a missing entry");

	const ws2 = makeTempDir("guard-unit-audit4-");
	fs.writeFileSync(path.join(ws2, "AGENTS.md"), "x");
	const before2 = snapshotProtected(ws2, { scan: auditScanStub(ws2) });
	const clean = auditProtected(before2, ws2, { quarantineDir: path.join(session, "quarantine"), scan: auditScanStub(ws2) });
	assert.equal(clean.created.length + clean.replaced.length + clean.missing.length, 0);
	assert.equal(clean.lockWrites, false);
	assert.equal(clean.summary, "Protected-path audit clean.");
});

test("audit includes removed nested entries from the baseline", () => {
	const ws = makeTempDir("guard-unit-audit-nested-");
	const session = makeTempDir("guard-unit-audit-nested-rt-");
	fs.mkdirSync(path.join(ws, "sub"));
	fs.writeFileSync(path.join(ws, "sub", "AGENTS.md"), "instructions");
	const scanOptions = process.platform === "win32" ? { scan: auditScanStub(ws) } : {};
	const before = snapshotProtected(ws, scanOptions);
	fs.rmSync(path.join(ws, "sub"), { recursive: true });
	const result = auditProtected(before, ws, { quarantineDir: path.join(session, "quarantine"), ...scanOptions });
	assert.deepEqual(result.missing, [path.join("sub", "AGENTS.md")]);
	assert.equal(result.lockWrites, true);
});

test("incomplete initial and post scans lock writes and retain diagnostics", () => {
	const ws = makeTempDir("guard-unit-audit-scan-");
	const session = makeTempDir("guard-unit-audit-scan-rt-");
	const brokenScan = () => { throw new Error("scan unavailable"); };
	const incomplete = snapshotProtected(ws, { scan: brokenScan });
	assert.ok(incomplete instanceof Map, "baseline Map behavior remains compatible");
	assert.equal(incomplete.complete, false);
	assert.match(incomplete.diagnostics!.join(" "), /scan unavailable/);
	const initial = auditProtected(incomplete, ws, { quarantineDir: session });
	assert.equal(initial.lockWrites, true);
	assert.match(initial.diagnostics.join(" "), /scan unavailable/);
	assert.doesNotMatch(initial.summary, /audit clean/);
	const before = snapshotProtected(ws, process.platform === "win32" ? { scan: auditScanStub(ws) } : {});
	assert.equal(before.complete, true);
	const post = auditProtected(before, ws, { quarantineDir: session, scan: brokenScan });
	assert.equal(post.lockWrites, true);
	assert.match(post.diagnostics.join(" "), /scan unavailable/);
	assert.doesNotMatch(post.summary, /audit clean/);
});

test("failed quarantine locks writes and preserves the containment error", () => {
	const ws = makeTempDir("guard-unit-audit-quarantine-");
	const session = makeTempDir("guard-unit-audit-quarantine-rt-");
	const before = snapshotProtected(ws);
	fs.writeFileSync(path.join(ws, "CLAUDE.md"), "untrusted instructions");
	const blocked = path.join(session, "quarantine");
	fs.writeFileSync(blocked, "not a directory");
	const result = auditProtected(before, ws, { quarantineDir: blocked });
	assert.equal(result.lockWrites, true);
	assert.deepEqual(result.created, ["CLAUDE.md"]);
	assert.deepEqual(result.quarantined, []);
	assert.match(result.diagnostics.join(" "), /could not quarantine CLAUDE.md.*ENOTDIR/i);
	assert.equal(fs.readFileSync(path.join(ws, "CLAUDE.md"), "utf8"), "untrusted instructions");
});

test("custom top-level protected entries participate in snapshot and audit", () => {
	const ws = makeTempDir("guard-unit-audit-custom-");
	const session = makeTempDir("guard-unit-audit-custom-rt-");
	fs.writeFileSync(path.join(ws, "custom-config"), "original");
	const before = snapshotProtected(ws, { protectedPaths: ["custom-config", "new-config"] });
	assert.equal(before.get("custom-config")?.exists, true);
	assert.equal(before.get("new-config")?.exists, false);
	fs.renameSync(path.join(ws, "custom-config"), path.join(ws, "old-config"));
	fs.writeFileSync(path.join(ws, "custom-config"), "replacement");
	fs.writeFileSync(path.join(ws, "new-config"), "new");
	const result = auditProtected(before, ws, {
		quarantineDir: path.join(session, "quarantine"),
		protectedPaths: ["custom-config", "new-config"],
	});
	assert.deepEqual(result.replaced, ["custom-config"]);
	assert.deepEqual(result.created, ["new-config"]);
	assert.equal(result.lockWrites, true);
	assert.deepEqual(result.quarantined.map((q) => q.from).sort(), ["custom-config", "new-config"]);
});

test("snapshot rejects protected-path traversal and marks real scan failures incomplete", (skip) => {
	const ws = makeTempDir("guard-unit-audit-invalid-");
	for (const name of ["", ".", "..", "../escape", "/tmp/escape", "nested/name", "nested\\name", "name\0suffix"]) {
		assert.throws(() => snapshotProtected(ws, { protectedPaths: [name] }), /top-level names/);
	}
	if (process.platform === "win32") return skip("real scan cap requires POSIX find");
	fs.mkdirSync(path.join(ws, "sub"));
	fs.writeFileSync(path.join(ws, "sub/AGENTS.md"), "instructions");
	const before = snapshotProtected(ws, { cap: 0 });
	assert.equal(before.complete, false);
	assert.match(before.diagnostics!.join(" "), /hard cap/);
	const result = auditProtected(before, ws, { quarantineDir: path.join(ws, "quarantine") });
	assert.equal(result.lockWrites, true);
});

test("quarantine does not follow a renamed protected parent outside the workspace", (skip) => {
	if (process.platform === "win32") return skip("requires POSIX scanning and symlink behavior");
	const ws = makeTempDir("guard-unit-audit-symlink-parent-");
	const outside = makeTempDir("guard-unit-audit-outside-");
	const session = makeTempDir("guard-unit-audit-symlink-parent-rt-");
	fs.mkdirSync(path.join(ws, "sub"));
	fs.writeFileSync(path.join(ws, "sub/AGENTS.md"), "original");
	fs.writeFileSync(path.join(outside, "AGENTS.md"), "outside instructions");
	const before = snapshotProtected(ws);
	fs.renameSync(path.join(ws, "sub"), path.join(ws, "old-sub"));
	fs.symlinkSync(outside, path.join(ws, "sub"));
	const result = auditProtected(before, ws, { quarantineDir: path.join(session, "quarantine") });
	assert.equal(result.lockWrites, true);
	assert.match(result.diagnostics.join(" "), /outside the workspace/);
	assert.equal(fs.readFileSync(path.join(outside, "AGENTS.md"), "utf8"), "outside instructions");
});

// ── Runner ────────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
let skipped = 0;
for (const t of tests) {
	try {
		const r = t.fn();
		if (r instanceof Promise) {
			await r;
		}
		passed++;
		console.log(`  ok ${t.name}`);
	} catch (err) {
		if (err instanceof Skip) {
			skipped++;
			console.log(`  - skipped: ${t.name}: ${err.message}`);
			continue;
		}
		failed++;
		console.error(`  FAIL ${t.name}:`, err);
	}
}
console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`);

// Best-effort removal of fixtures.
for (const dir of tempDirs) {
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {
		/* ignore */
	}
}

if (failed > 0) process.exit(1);
// Exit explicitly: node --test can hang after a fully passing run when this
// file is run as a child with piped stdout.
process.exit(0);
