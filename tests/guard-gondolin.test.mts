// Unit and lifecycle regression tests for the opt-in Darwin arm64 Gondolin
// backend (assets/pins, descriptor-relative snapshot staging, GuardRuntime
// preemption/teardown/PID verification, policy/mode-line/shell descriptions).
//
// Run: env -u PI_GUARD_INHERIT node --test tests/guard-gondolin.test.mts
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

import { mergeConfig } from "../extensions/guard/policy/config.ts";
import { bashWorkspaceMode, bashWorkspaceReadOnlyReason, decide, type PolicyState } from "../extensions/guard/policy/decision.ts";
import { renderGuardStateSection, type GuardStateSectionInput } from "../extensions/guard/policy/mode-line.ts";
import { ALL_PROFILES } from "../extensions/guard/policy/profiles.ts";
import { GuardRuntime } from "../extensions/guard/runtime.ts";
import { detectSandboxMode, resetSandboxDetection, type SandboxDetection } from "../extensions/guard/sandbox/detect.ts";
import {
	DEFAULT_PYTHON3_PATH,
	probePython3,
	resolveAndVerifyGondolinAssets,
	sha256File,
	type GondolinAssets,
} from "../extensions/guard/sandbox/gondolin-assets.ts";
import { buildGondolinVmOptions, createGondolinWorkspaceProvider, executeGondolinBash, type GondolinExecDeps, type GondolinProviderModule, type GondolinVmLike } from "../extensions/guard/sandbox/gondolin-run.ts";
import { compileExceptionRegexes, formatStagingNotice, stageWorkspaceSnapshot, type StageStats } from "../extensions/guard/sandbox/gondolin-stage.ts";
import { isMaskedName, type GondolinWorkspaceMode } from "../extensions/guard/sandbox/spec.ts";
import {
	SHELL_GONDOLIN_FAILURE_HINT,
	SHELL_GONDOLIN_READ_ONLY_FAILURE_HINT,
	bashToolDescription,
	sandboxFailureHint,
	workerToolDescription,
} from "../extensions/guard/tools/shell.ts";

function makeTempDir(t: TestContext, prefix = "guard-gondolin-unit-"): string {
	const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function findTestPython(): string | null {
	for (const candidate of [DEFAULT_PYTHON3_PATH, "/usr/local/bin/python3", "/opt/homebrew/bin/python3"]) {
		if (!existsSync(candidate)) continue;
		const probe = probePython3({ pythonPath: candidate, platform: process.platform === "darwin" ? "linux" : process.platform });
		if (probe.ok) return candidate;
	}
	const which = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8", timeout: 5_000 });
	if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
	return null;
}

const TEST_PYTHON = findTestPython();
const stageProbe = TEST_PYTHON ? spawnSync(TEST_PYTHON, ["-I", "-c", "import os; assert hasattr(os, 'O_DIRECTORY') and hasattr(os, 'O_NOFOLLOW') and os.open in os.supports_dir_fd"], { timeout: 5_000 }) : null;
if (stageProbe && (stageProbe.error || (stageProbe.status !== 0 && process.platform !== "win32"))) {
	throw new Error(`Python POSIX staging capability probe failed: ${stageProbe.error ?? stageProbe.stderr?.toString()}`);
}
const POSIX_STAGE_SKIP = !TEST_PYTHON ? "python3 unavailable" :
	stageProbe?.status === 0 ? false : "Python lacks POSIX descriptor-relative filesystem operations";
const POSIX_MODE_SKIP = !TEST_PYTHON ? "python3 unavailable" :
	process.platform === "win32" ? "POSIX ownership and permission modes unavailable" : false;

function sha256Text(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function makeFakeGondolinFixture(t: TestContext) {
	const root = makeTempDir(t, "guard-gondolin-assets-");
	const cacheRoot = path.join(root, "cache");
	const pkgRoot = path.join(root, "node_modules", "@earendil-works");
	const gondolinPkgDir = path.join(pkgRoot, "gondolin");
	const runnerPkgDir = path.join(pkgRoot, "gondolin-krun-runner-darwin-arm64");
	mkdirSync(gondolinPkgDir, { recursive: true, mode: 0o755 });
	mkdirSync(path.join(runnerPkgDir, "bin"), { recursive: true, mode: 0o755 });
	mkdirSync(path.join(runnerPkgDir, "lib"), { recursive: true, mode: 0o755 });
	const gondolinPkgJson = path.join(gondolinPkgDir, "package.json");
	const runnerPkgJson = path.join(runnerPkgDir, "package.json");
	writeFileSync(gondolinPkgJson, '{"name":"@earendil-works/gondolin","version":"0.14.0"}\n');
	writeFileSync(runnerPkgJson, '{"name":"@earendil-works/gondolin-krun-runner-darwin-arm64","version":"0.14.0"}\n');

	const runnerBin = path.join(runnerPkgDir, "bin", "gondolin-krun-runner");
	const libkrun = path.join(runnerPkgDir, "lib", "libkrun.1.17.4.dylib");
	writeFileSync(runnerBin, "fake-runner-binary");
	writeFileSync(libkrun, "fake-libkrun-dylib");
	chmodSync(runnerBin, 0o755);
	chmodSync(libkrun, 0o755);

	const imageSourceDir = path.join(root, "image-src");
	mkdirSync(imageSourceDir, { recursive: true, mode: 0o700 });
	const files: Record<string, string> = {
		"manifest.json": '{"version":1,"buildId":"test-build"}\n',
		"vmlinuz-virt": "kernel-bytes",
		"initramfs.cpio.lz4": "initramfs-bytes",
		"rootfs.ext4": "rootfs-bytes",
		"krun-kernel": "krun-kernel-bytes",
		"krun-empty-initrd": "krun-initrd-bytes",
	};
	const imageDigests: Record<string, string> = {};
	for (const [name, content] of Object.entries(files)) {
		const p = path.join(imageSourceDir, name);
		writeFileSync(p, content, { mode: 0o600 });
		imageDigests[name] = sha256Text(content);
	}

	const resolvePackage = (specifier: string) => {
		if (specifier === "@earendil-works/gondolin/package.json") return gondolinPkgJson;
		if (specifier === "@earendil-works/gondolin-krun-runner-darwin-arm64/package.json") return runnerPkgJson;
		throw new Error(`Cannot find module ${specifier}`);
	};
	const runnerDigests = {
		runner: sha256File(runnerBin),
		libkrun: sha256File(libkrun),
	};
	return { root, cacheRoot, runnerPkgDir, runnerBin, libkrun, imageSourceDir, imageDigests, runnerDigests, resolvePackage };
}

// ── Default isolation: never imports gondolin when opt-in is unset ────────────

test("default detectSandboxMode stays degraded on macOS and never imports @earendil-works/gondolin", () => {
	resetSandboxDetection();
	const res = detectSandboxMode({ platform: "darwin", arch: "arm64", env: {} });
	assert.equal(res.mode, "degraded");
	assert.equal(res.backend, undefined);
	// macOS arm64 has a backend available, so the diagnostic has to name the switch.
	assert.match(res.diagnostics.join(" "), /enable it with the user guard config \("gondolin": true\) or PI_GUARD_GONDOLIN=1/);

	// Subprocess check with a module resolve hook that throws if gondolin is loaded.
	const script = `
		import { registerHooks } from "node:module";
		registerHooks({
			resolve(specifier, context, nextResolve) {
				if (specifier.startsWith("@earendil-works/gondolin")) {
					throw new Error("unexpected gondolin import: " + specifier);
				}
				return nextResolve(specifier, context);
			},
		});
		const { detectSandboxMode, resetSandboxDetection } = await import("./extensions/guard/sandbox/detect.ts");
		resetSandboxDetection();
		const r = detectSandboxMode({ env: {} });
		if (r.backend === "gondolin") throw new Error("unexpected gondolin backend");
	`;
	const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
		cwd: process.cwd(),
		env: { ...process.env, PI_GUARD_GONDOLIN: "" },
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(run.status, 0, run.stderr || run.stdout);
});

test("package.json and package-lock.json pin exact Gondolin 0.14.0 versions matching asset checksums", () => {
	const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { optionalDependencies?: Record<string, string> };
	assert.equal(pkg.optionalDependencies?.["@earendil-works/gondolin"], "0.14.0");
	const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as {
		packages?: Record<string, { version?: string; optional?: boolean; os?: string[]; cpu?: string[] }>;
	};
	const gondolinLock = lock.packages?.["node_modules/@earendil-works/gondolin"];
	const runnerLock = lock.packages?.["node_modules/@earendil-works/gondolin-krun-runner-darwin-arm64"];
	assert.equal(gondolinLock?.version, "0.14.0");
	assert.equal(gondolinLock?.optional, true);
	assert.equal(runnerLock?.version, "0.14.0");
	assert.equal(runnerLock?.optional, true);
	assert.deepEqual(runnerLock?.os, ["darwin"]);
	assert.deepEqual(runnerLock?.cpu, ["arm64"]);
});

test("buildGondolinVmOptions locks in virtio-net + deny-all hooks + synthetic DNS (disabling libkrun TSI)", () => {
	const denyHooks = { isRequestAllowed: () => false, isIpAllowed: () => false };
	const opts = buildGondolinVmOptions({
		assets: { runnerPath: "/r", imageDir: "/img", buildId: "id", pythonPath: "/usr/bin/python3" },
		env: { PATH: "/bin" },
		provider: { marker: true },
		httpHooks: denyHooks,
	});
	assert.equal(opts.sandbox.vmm, "krun");
	assert.equal(opts.sandbox.netEnabled, true, "netEnabled must be true to attach virtio-net and disable libkrun TSI");
	assert.equal(opts.allowWebSockets, false);
	assert.deepEqual(opts.dns, { mode: "synthetic" });
	assert.deepEqual(opts.rootfs, { mode: "readonly" });
	assert.equal((opts.httpHooks as typeof denyHooks).isRequestAllowed(), false);
	assert.equal((opts.httpHooks as typeof denyHooks).isIpAllowed(), false);
});

// ── Asset resolution, permissions, and integrity pinning ──────────────────────

test("Python probe ignores hostile PYTHONPATH startup modules", { skip: TEST_PYTHON ? false : "python3 unavailable" }, (t) => {
	const base = makeTempDir(t, "guard-python-probe-isolation-");
	const imports = path.join(base, "imports");
	const marker = path.join(base, "executed");
	mkdirSync(imports);
	writeFileSync(path.join(imports, "sitecustomize.py"), `open(${JSON.stringify(marker)}, "w").write("executed")\n`);
	const previous = process.env.PYTHONPATH;
	process.env.PYTHONPATH = imports;
	try {
		const result = probePython3({ platform: "linux", pythonPath: TEST_PYTHON! });
		assert.equal(result.ok, true);
		assert.equal(existsSync(marker), false);
	} finally {
		if (previous === undefined) delete process.env.PYTHONPATH;
		else process.env.PYTHONPATH = previous;
	}
});

test("Python snapshot helper ignores hostile PYTHONPATH modules", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const base = makeTempDir(t, "guard-python-stage-isolation-");
	const ws = path.join(base, "ws");
	const rt = path.join(base, "rt");
	const marker = path.join(base, "executed");
	mkdirSync(ws);
	mkdirSync(rt);
	writeFileSync(path.join(ws, "json.py"), `open(${JSON.stringify(marker)}, "w").write("executed")\nraise RuntimeError("untrusted import")\n`);
	const previous = process.env.PYTHONPATH;
	process.env.PYTHONPATH = ws;
	try {
		const staged = await stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: TEST_PYTHON! });
		try { assert.equal(existsSync(marker), false); }
		finally { staged.cleanup(); }
	} finally {
		if (previous === undefined) delete process.env.PYTHONPATH;
		else process.env.PYTHONPATH = previous;
	}
});

test("probePython3 avoids CLT shim when xcode-select fails", () => {
	const res = probePython3({ platform: "darwin", pythonPath: DEFAULT_PYTHON3_PATH, probeXcodeSelect: () => false });
	assert.equal(res.ok, false);
	if (!res.ok) assert.match(res.diagnostic, /Command Line Tools/);
});

test("resolveAndVerifyGondolinAssets clones to private 0700 dir, pins hashes, and ignores ambient GONDOLIN_*", { skip: POSIX_MODE_SKIP }, (t) => {
	const f = makeFakeGondolinFixture(t);
	const bogusDir = makeTempDir(t, "bogus-gondolin-");
	const ok = resolveAndVerifyGondolinAssets({
		platform: "darwin",
		arch: "arm64",
		env: {
			GONDOLIN_GUEST_DIR: bogusDir,
			GONDOLIN_DEFAULT_IMAGE: "bogus:latest",
			GONDOLIN_KRUN_RUNNER: path.join(bogusDir, "bogus-runner"),
		},
		pythonPath: TEST_PYTHON!,
		cacheRoot: f.cacheRoot,
		imageSourceDir: f.imageSourceDir,
		resolvePackage: f.resolvePackage,
		runnerDigests: f.runnerDigests,
		imageDigests: f.imageDigests,
		buildId: "test-build",
		probeXcodeSelect: () => true,
	});
	assert.equal(ok.ok, true, ok.ok ? "" : ok.diagnostic);
	if (ok.ok) {
		assert.equal(ok.assets.runnerPath, f.runnerBin);
		assert.notEqual(ok.assets.imageDir, f.imageSourceDir, "must clone to private cache dir");
		assert.equal(statSync(ok.assets.imageDir).mode & 0o077, 0);
	}

	// Tampering with runner fails closed.
	writeFileSync(f.runnerBin, "tampered");
	const badRunner = resolveAndVerifyGondolinAssets({
		platform: "darwin",
		arch: "arm64",
		pythonPath: TEST_PYTHON!,
		cacheRoot: f.cacheRoot,
		imageSourceDir: f.imageSourceDir,
		resolvePackage: f.resolvePackage,
		runnerDigests: f.runnerDigests,
		imageDigests: f.imageDigests,
		buildId: "test-build",
		probeXcodeSelect: () => true,
	});
	assert.equal(badRunner.ok, false);
	if (!badRunner.ok) assert.match(badRunner.diagnostic, /SHA-256/);

	// Restoring runner and tampering with cached clone triggers re-check failure when source also tampered.
	writeFileSync(f.runnerBin, "fake-runner-binary");
	writeFileSync(path.join(f.imageSourceDir, "rootfs.ext4"), "tampered-rootfs");
	if (ok.ok) writeFileSync(path.join(ok.assets.imageDir, "rootfs.ext4"), "tampered-clone");
	const badImage = resolveAndVerifyGondolinAssets({
		platform: "darwin",
		arch: "arm64",
		pythonPath: TEST_PYTHON!,
		cacheRoot: f.cacheRoot,
		imageSourceDir: f.imageSourceDir,
		resolvePackage: f.resolvePackage,
		runnerDigests: f.runnerDigests,
		imageDigests: f.imageDigests,
		buildId: "test-build",
		probeXcodeSelect: () => true,
	});
	assert.equal(badImage.ok, false);
	if (!badImage.ok) assert.match(badImage.diagnostic, /SHA-256/);
});

test("failed image validation removes temporary image copies", { skip: POSIX_MODE_SKIP }, (t) => {
	for (const failure of ["missing", "non-regular", "digest"]) {
		const f = makeFakeGondolinFixture(t);
		const asset = path.join(f.imageSourceDir, "rootfs.ext4");
		if (failure === "digest") writeFileSync(asset, "tampered");
		else {
			rmSync(asset);
			if (failure === "non-regular") mkdirSync(asset);
		}
		const result = resolveAndVerifyGondolinAssets({
			platform: "darwin", arch: "arm64", pythonPath: TEST_PYTHON!,
			cacheRoot: f.cacheRoot, imageSourceDir: f.imageSourceDir,
			resolvePackage: f.resolvePackage, runnerDigests: f.runnerDigests,
			imageDigests: f.imageDigests, buildId: "test-build", probeXcodeSelect: () => true,
		});
		assert.equal(result.ok, false, failure);
		assert.deepEqual(readdirSync(f.cacheRoot), [], `${failure} left temporary image copies`);
	}
});

test("detectSandboxMode fails closed to degraded when opted-in Gondolin probe fails", () => {
	resetSandboxDetection();
	const res = detectSandboxMode({
		platform: "darwin",
		arch: "arm64",
		env: { PI_GUARD_GONDOLIN: "1" },
		gondolinProbe: () => ({ ok: false, diagnostic: "pinned asset missing" }),
	});
	assert.equal(res.mode, "degraded");
	assert.equal(res.backend, undefined);
	assert.match(res.diagnostics[0], /pinned asset missing/);
});

test("detectSandboxMode honours the config switch and still honours the env var", () => {
	const assets: GondolinAssets = { runnerPath: "/fake/runner", imageDir: "/fake/image", buildId: "test", pythonPath: "/usr/bin/python3" };
	const okProbe = () => ({ ok: true as const, assets });
	resetSandboxDetection();
	const viaConfig = detectSandboxMode({ platform: "darwin", arch: "arm64", env: {}, gondolinEnabled: true, gondolinProbe: okProbe });
	assert.equal(viaConfig.mode, "reduced");
	assert.equal(viaConfig.backend, "gondolin", "the user config switch enables the backend");
	const viaEnv = detectSandboxMode({ platform: "darwin", arch: "arm64", env: { PI_GUARD_GONDOLIN: "1" }, gondolinProbe: okProbe });
	assert.equal(viaEnv.backend, "gondolin", "the environment variable still enables it on its own");
	const neither = detectSandboxMode({ platform: "darwin", arch: "arm64", env: {}, gondolinProbe: okProbe });
	assert.equal(neither.mode, "degraded");
	assert.equal(neither.backend, undefined, "neither switch means degraded");
	resetSandboxDetection();
});

// ── Descriptor-relative snapshot staging ──────────────────────────────────────

test("stageWorkspaceSnapshot omits secrets (case + NFC), links, specials, and .git/pruned dirs", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const base = makeTempDir(t, "guard-stage-test-");
	const ws = path.join(base, "ws");
	const outside = path.join(base, "outside");
	const runtimeDir = path.join(base, "rt");
	mkdirSync(ws);
	mkdirSync(outside);
	mkdirSync(runtimeDir, { mode: 0o700 });

	writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE-SECRET");
	writeFileSync(path.join(ws, "hello.txt"), "hello\n");
	writeFileSync(path.join(ws, "run.sh"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
	writeFileSync(path.join(ws, ".env"), "SECRET=1");
	writeFileSync(path.join(ws, ".ENV.LOCAL"), "SECRET=2");
	writeFileSync(path.join(ws, ".env.example"), "EXAMPLE=1");
	writeFileSync(path.join(ws, "id_rsa"), "PRIVATE");
	mkdirSync(path.join(ws, "sub"));
	writeFileSync(path.join(ws, "sub", "nested.txt"), "nested\n");
	writeFileSync(path.join(ws, "sub", "cert.PEM"), "CERT");
	// Unicode NFD vs NFC mask test: cafe\u0301.pem vs pattern *caf\u00e9*.pem
	writeFileSync(path.join(ws, "cafe\u0301.pem"), "NFD-SECRET");

	// Pruned dirs & .git
	mkdirSync(path.join(ws, ".git"));
	writeFileSync(path.join(ws, ".git", "config"), "git-config");
	mkdirSync(path.join(ws, "node_modules", "pkg"), { recursive: true });
	writeFileSync(path.join(ws, "node_modules", "pkg", "index.js"), "x");

	// Symlink, hard link, and FIFO
	symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "sym.txt"));
	linkSync(path.join(outside, "secret.txt"), path.join(ws, "hardlink.txt"));
	const fifo = spawnSync("mkfifo", [path.join(ws, "pipe.fifo")], { timeout: 5_000 });
	assert.equal(fifo.status, 0);

	const staged = await stageWorkspaceSnapshot({
		workspace: ws,
		runtimeDir,
		pythonPath: TEST_PYTHON!,
		maskPatterns: ["*caf\u00e9*.pem"],
		caseInsensitive: true,
	});

	assert.equal(readFileSync(path.join(staged.stagedDir, "hello.txt"), "utf8"), "hello\n");
	assert.equal(readFileSync(path.join(staged.stagedDir, "sub", "nested.txt"), "utf8"), "nested\n");
	assert.equal(readFileSync(path.join(staged.stagedDir, ".env.example"), "utf8"), "EXAMPLE=1");
	assert.ok((statSync(path.join(staged.stagedDir, "run.sh")).mode & 0o100) !== 0, "executable bit preserved");

	for (const omitted of [".env", ".ENV.LOCAL", "id_rsa", "sub/cert.PEM", "cafe\u0301.pem", ".git", "node_modules", "sym.txt", "hardlink.txt", "pipe.fifo"]) {
		assert.equal(existsSync(path.join(staged.stagedDir, omitted)), false, `${omitted} must be omitted`);
	}
	assert.ok(staged.stats.omitted_masks >= 5);
	assert.ok(staged.stats.omitted_links >= 2);
	assert.equal(staged.stats.omitted_specials, 1);
	assert.equal(staged.stats.pruned_dirs, 2);

	staged.cleanup();
	assert.equal(existsSync(staged.stageRoot), false);
});

test("staging excludes sensitive host descendants and rejects sensitive roots", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const base = makeTempDir(t, "guard-stage-sensitive-");
	const home = path.join(base, "home");
	const rt = path.join(base, "rt");
	mkdirSync(path.join(home, ".AWS"), { recursive: true });
	mkdirSync(path.join(home, ".config", "gh"), { recursive: true });
	mkdirSync(path.join(home, ".aws-backup"));
	mkdirSync(path.join(home, "vault"));
	mkdirSync(rt);
	writeFileSync(path.join(home, ".AWS", "credentials"), "secret");
	writeFileSync(path.join(home, ".config", "gh", "hosts.yml"), "secret");
	writeFileSync(path.join(home, ".zshrc"), "secret");
	writeFileSync(path.join(home, ".aws-backup", "credentials"), "allowed");
	writeFileSync(path.join(home, "vault", "token"), "secret");
	symlinkSync(path.join(home, "vault"), path.join(home, ".azure"));

	const staged = await stageWorkspaceSnapshot({ workspace: home, homePath: home, runtimeDir: rt, pythonPath: TEST_PYTHON!, caseInsensitive: true });
	for (const name of [".AWS", ".config/gh", ".zshrc", ".azure", "vault"]) {
		assert.equal(existsSync(path.join(staged.stagedDir, name)), false, `${name} must be omitted`);
	}
	assert.equal(readFileSync(path.join(staged.stagedDir, ".aws-backup", "credentials"), "utf8"), "allowed");
	assert.ok(staged.stats.omitted_sensitive >= 4);
	staged.cleanup();

	const ancestorRuntime = makeTempDir(t, "guard-stage-sensitive-runtime-");
	const ancestor = await stageWorkspaceSnapshot({ workspace: base, homePath: home, runtimeDir: ancestorRuntime, pythonPath: TEST_PYTHON!, caseInsensitive: true });
	assert.equal(existsSync(path.join(ancestor.stagedDir, "home", ".AWS")), false);
	assert.equal(readFileSync(path.join(ancestor.stagedDir, "home", ".aws-backup", "credentials"), "utf8"), "allowed");
	ancestor.cleanup();

	await assert.rejects(stageWorkspaceSnapshot({ workspace: path.join(home, ".AWS"), homePath: home, runtimeDir: rt, pythonPath: TEST_PYTHON!, caseInsensitive: true }), /sensitive host location/);
});

test("staging omits a sensitive directory renamed after identity capture", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const base = makeTempDir(t, "guard-stage-sensitive-rename-");
	const home = path.join(base, "home");
	const rt = path.join(base, "rt");
	mkdirSync(path.join(home, ".aws"), { recursive: true });
	mkdirSync(rt);
	writeFileSync(path.join(home, ".aws", "credentials"), "secret");
	const wrapper = path.join(base, "wrapper.py");
	writeFileSync(wrapper, `
import os, runpy
original = os.scandir
moved = False
def scan(fd):
    global moved
    if not moved:
        moved = True
        os.rename(${JSON.stringify(path.join(home, ".aws"))}, ${JSON.stringify(path.join(home, "renamed"))})
    return original(fd)
os.scandir = scan
runpy.run_path(${JSON.stringify(path.resolve("extensions/guard/sandbox/gondolin-stage.py"))}, run_name="__main__")
`);
	const shim = path.join(base, "python-shim.sh");
	writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(TEST_PYTHON!)} ${JSON.stringify(wrapper)}\n`, { mode: 0o755 });
	const staged = await stageWorkspaceSnapshot({ workspace: home, homePath: home, runtimeDir: rt, pythonPath: shim });
	assert.equal(existsSync(path.join(staged.stagedDir, "renamed")), false);
	assert.equal(staged.stats.omitted_sensitive, 1);
	staged.cleanup();
});

test("TS spec mask semantics match staged snapshot omissions", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const base = makeTempDir(t, "guard-mask-parity-");
	const ws = path.join(base, "ws");
	const rt = path.join(base, "rt");
	mkdirSync(ws);
	mkdirSync(rt, { mode: 0o700 });
	const cases = [".env", ".env.prod", ".env.example", ".env.sample", ".env.template", "a+b.pem", "a+b.txt", "id_ed25519_work", "id_rsa.pub", "key.key", ".npmrc", "foo[1].key", "plain.txt"];
	for (const name of cases) writeFileSync(path.join(ws, name), name);
	const staged = await stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: TEST_PYTHON!, caseInsensitive: false });
	for (const name of cases) {
		assert.equal(existsSync(path.join(staged.stagedDir, name)), !isMaskedName(name), `mask parity for ${name}`);
	}
	staged.cleanup();

	// Case-insensitive + Unicode NFC/NFD parity against lowercase/NFC mask rules.
	const wsCase = path.join(base, "ws-case");
	mkdirSync(wsCase);
	const caseEntries = [
		{ name: ".ENV", masked: true },
		{ name: ".Env.Prod", masked: true },
		{ name: ".ENV.EXAMPLE", masked: false },
		{ name: "Server.PEM", masked: true },
		{ name: "note.txt", masked: false },
	];
	for (const entry of caseEntries) writeFileSync(path.join(wsCase, entry.name), entry.name);
	const stagedCase = await stageWorkspaceSnapshot({ workspace: wsCase, runtimeDir: rt, pythonPath: TEST_PYTHON!, caseInsensitive: true });
	for (const entry of caseEntries) {
		assert.equal(existsSync(path.join(stagedCase.stagedDir, entry.name)), !entry.masked, `case-insensitive parity for ${entry.name}`);
	}
	stagedCase.cleanup();
});

test("literal asterisks in mask exceptions do not expose .env", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const exception = new RegExp(compileExceptionRegexes([".env.*"])[0]);
	assert.equal(exception.test(".env.*"), true);
	assert.equal(exception.test(".env"), false);
	const base = makeTempDir(t, "guard-stage-literal-exception-");
	const ws = path.join(base, "ws");
	const rt = path.join(base, "rt");
	mkdirSync(ws);
	mkdirSync(rt);
	writeFileSync(path.join(ws, ".env"), "secret");
	if (process.platform !== "win32") {
		writeFileSync(path.join(ws, ".env.*"), "literal exception");
		writeFileSync(path.join(ws, ".env.example\n"), "secret");
	}
	const staged = await stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: TEST_PYTHON!, maskExceptions: [".env.*"] });
	assert.equal(existsSync(path.join(staged.stagedDir, ".env")), false);
	if (process.platform !== "win32") {
		assert.equal(readFileSync(path.join(staged.stagedDir, ".env.*"), "utf8"), "literal exception");
		assert.equal(existsSync(path.join(staged.stagedDir, ".env.example\n")), false);
	}
	staged.cleanup();
});

test("stageWorkspaceSnapshot enforces byte, file-count, depth, and timeout caps without publishing", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const base = makeTempDir(t, "guard-stage-bounds-");
	const ws = path.join(base, "ws");
	const rt = path.join(base, "rt");
	mkdirSync(ws);
	mkdirSync(rt, { mode: 0o700 });
	writeFileSync(path.join(ws, "a.txt"), "0123456789");
	writeFileSync(path.join(ws, "b.txt"), "0123456789");
	mkdirSync(path.join(ws, "d1", "d2", "d3"), { recursive: true });
	writeFileSync(path.join(ws, "d1", "d2", "d3", "deep.txt"), "x");

	await assert.rejects(
		stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: TEST_PYTHON!, maxBytes: 15 }),
		/byte cap/i,
	);
	await assert.rejects(
		stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: TEST_PYTHON!, maxFiles: 2 }),
		/file count/i,
	);
	await assert.rejects(
		stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: TEST_PYTHON!, maxDepth: 2 }),
		/depth/i,
	);

	const ac = new AbortController();
	ac.abort();
	await assert.rejects(
		stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: TEST_PYTHON!, signal: ac.signal }),
		/aborted/,
	);
});

test("stageWorkspaceSnapshot rejects workspace root swap and file-to-FIFO swap before publication", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const base = makeTempDir(t, "guard-stage-swap-");
	const ws = path.join(base, "ws");
	const rt = path.join(base, "rt");
	mkdirSync(ws);
	mkdirSync(rt, { mode: 0o700 });
	writeFileSync(path.join(ws, "target.txt"), "normal");

	// Use a small Python shim wrapper that swaps target.txt to a FIFO between
	// scandir/lstat and open() inside the helper by replacing os.open just for
	// that filename, exercising the real helper's fstat TOCTOU check deterministically.
	const wrapperPy = path.join(base, "swap-wrapper.py");
	const realStagePy = path.resolve("extensions/guard/sandbox/gondolin-stage.py");
	writeFileSync(wrapperPy, `
import os, runpy, subprocess, sys
orig_open = os.open
target_ws = ${JSON.stringify(ws)}
swapped = False
def hooked_open(path_or_fd, flags, *args, **kwargs):
    global swapped
    if not swapped and isinstance(path_or_fd, str) and path_or_fd == "target.txt" and "dir_fd" in kwargs:
        swapped = True
        p = os.path.join(target_ws, "target.txt")
        os.unlink(p)
        subprocess.check_call(["mkfifo", p])
    return orig_open(path_or_fd, flags, *args, **kwargs)
os.open = hooked_open
runpy.run_path(${JSON.stringify(realStagePy)}, run_name="__main__")
`);

	const shimBin = path.join(base, "py-shim.sh");
	writeFileSync(shimBin, `#!/bin/sh\nexec ${JSON.stringify(TEST_PYTHON!)} ${JSON.stringify(wrapperPy)}\n`, { mode: 0o755 });
	await assert.rejects(
		stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: shimBin }),
		/non-regular file|replaced/,
	);

	// Parent directory / root swap before open:
	const rootSwapWrapper = path.join(base, "root-swap-wrapper.py");
	const altWs = path.join(base, "alt-ws");
	mkdirSync(altWs);
	writeFileSync(rootSwapWrapper, `
import os, runpy, shutil, sys
ws = ${JSON.stringify(ws)}
alt = ${JSON.stringify(altWs)}
os.rename(ws, ws + ".old")
os.rename(alt, ws)
runpy.run_path(${JSON.stringify(realStagePy)}, run_name="__main__")
`);
	const rootShim = path.join(base, "py-root-shim.sh");
	writeFileSync(rootShim, `#!/bin/sh\nexec ${JSON.stringify(TEST_PYTHON!)} ${JSON.stringify(rootSwapWrapper)}\n`, { mode: 0o755 });
	await assert.rejects(
		stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: rootShim }),
		/inode changed|device changed/,
	);
});

// ── Policy, mode-line, and tool description alignment ─────────────────────────

test("policy, mode-line, and descriptions follow the Gondolin per-call workspace copy", () => {
	const cwd = "/Users/dev/proj";
	const config = mergeConfig({}, {}, cwd);
	const policyFor = (profile: PolicyState["profile"], over: Partial<PolicyState> = {}): PolicyState => ({
		profile,
		config,
		sandboxMode: "reduced",
		sandboxBackend: "gondolin",
		cwd,
		workspaceLocked: false,
		interactive: true,
		inherited: false,
		...over,
	});
	const lineFor = (over: Partial<GuardStateSectionInput>): string => renderGuardStateSection({
		initialized: true,
		inheritanceError: null,
		teardownFailure: null,
		profile: "default",
		sandboxMode: "reduced",
		sandboxBackend: "gondolin",
		workspaceLocked: false,
		inheritedProfile: null,
		interactive: true,
		bashWorkspaceReadOnly: false,
		...over,
	})!;

	for (const profile of ALL_PROFILES) {
		const policy = policyFor(profile);
		const raw = profile === "yolo" || profile === "unrestricted";
		assert.equal(decide(policy, { kind: "sandboxed-exec", tool: "python", command: "1+1" }, null).action, "deny");
		assert.equal(decide(policy, { kind: "sandboxed-exec", tool: "node", command: "1+1" }, null).action, "deny");
		const bashAction = decide(policy, { kind: "sandboxed-exec", tool: "bash", command: "ls" }, null).action;
		assert.equal(bashAction, raw ? "deny" : "allow");
		// The copy is per-call, so a writable mount cannot reach the checkout: every
		// non-raw profile gets overlay, and the raw profiles keep no mount at all.
		assert.equal(bashWorkspaceMode(policy), raw ? "none" : "overlay");
		if (!raw) assert.match(lineFor({ profile }), /gondolin writable workspace copy/);
	}
	assert.match(lineFor({}), /sandboxed bash writes a disposable copy and cannot write the checkout/);
	assert.match(lineFor({ interactive: false }), /still writes a disposable copy, never the checkout/);

	// A lock and a write-denied child stay on the read-only snapshot, and the prose
	// follows the mount rather than the backend.
	assert.equal(bashWorkspaceMode(policyFor("default", { workspaceLocked: true })), "ro");
	// The prose layers get the same answer through one predicate.
	assert.equal(bashWorkspaceReadOnlyReason(policyFor("default", { workspaceLocked: true })), "locked");
	assert.equal(bashWorkspaceReadOnlyReason(policyFor("default", { inherited: true, interactive: false })), "child-write-denied");
	assert.equal(bashWorkspaceReadOnlyReason(policyFor("default")), null);
	assert.equal(bashWorkspaceReadOnlyReason(policyFor("default", { workspaceLocked: true, inherited: true, interactive: false })), "locked", "the lock outranks the child rule");
	assert.match(lineFor({ workspaceLocked: true }), /workspace locked: gondolin read-only snapshot/);
	assert.equal(bashWorkspaceMode(policyFor("default", { inherited: true, interactive: false })), "ro");
	assert.match(lineFor({ bashWorkspaceReadOnly: true }), /gondolin read-only snapshot: writes denied without a UI/);
	assert.match(lineFor({ bashWorkspaceReadOnly: true }), /mounts a read-only snapshot and cannot write to the checkout/);
	assert.match(lineFor({ bashWorkspaceReadOnly: true, interactive: false }), /cannot write the read-only snapshot/);

	const writableDesc = bashToolDescription("NATIVE", { workspace: cwd, scratch: "/tmp/s", home: "/Users/dev", sandboxBackend: "gondolin" });
	assert.match(writableDesc, /\/tmp\/workspace/);
	assert.match(writableDesc, /writable copy/);
	assert.match(writableDesc, /never reach the checkout/);
	assert.match(writableDesc, /git_read/);

	const readOnlyDesc = bashToolDescription("NATIVE", { workspace: cwd, scratch: "/tmp/s", home: "/Users/dev", sandboxBackend: "gondolin", bashReadOnlyReason: "child-write-denied" });
	assert.match(readOnlyDesc, /read-only snapshot/);
	assert.match(readOnlyDesc, /ask the parent session to switch to allow-edits or auto/);

	// A lock is read-only too, and its text must not claim the child rule.
	const lockedDesc = bashToolDescription("NATIVE", { workspace: cwd, scratch: "/tmp/s", home: "/Users/dev", sandboxBackend: "gondolin", bashReadOnlyReason: "locked" });
	assert.match(lockedDesc, /read-only snapshot/);
	assert.match(lockedDesc, /run \/guard ack to unlock it/);
	assert.doesNotMatch(lockedDesc, /ask the parent session to switch/);

	const pyDesc = workerToolDescription("python", { workspace: cwd, scratch: "/tmp/s", home: "/Users/dev", sandboxBackend: "gondolin" });
	assert.match(pyDesc, /unavailable with the opt-in Gondolin macOS backend/);

	assert.equal(sandboxFailureHint(null, undefined, false, "gondolin"), SHELL_GONDOLIN_FAILURE_HINT);
	assert.equal(sandboxFailureHint(null, undefined, true, "gondolin"), SHELL_GONDOLIN_READ_ONLY_FAILURE_HINT);
	assert.match(SHELL_GONDOLIN_FAILURE_HINT, /discarded with the copy/);
});

test("the mount provider is writable only for an explicit overlay mode", () => {
	const calls: string[] = [];
	class FakeReal {
		readonly root: string;
		constructor(root: string) { this.root = root; calls.push(`real:${root}`); }
	}
	class FakeReadonly {
		readonly backend: unknown;
		constructor(backend: unknown) { this.backend = backend; calls.push("readonly"); }
	}
	const mod = { RealFSProvider: FakeReal, ReadonlyProvider: FakeReadonly } as unknown as GondolinProviderModule;

	const writable = createGondolinWorkspaceProvider(mod, "/staged", "overlay");
	assert.ok(writable instanceof FakeReal);
	assert.deepEqual(calls, ["real:/staged"]);

	calls.length = 0;
	const readOnly = createGondolinWorkspaceProvider(mod, "/staged", "ro");
	assert.ok(readOnly instanceof FakeReadonly);
	assert.deepEqual(calls, ["real:/staged", "readonly"]);
});

test("the staging notice follows the mount mode", () => {
	const stats: StageStats = { files_copied: 1, bytes_copied: 10, omitted_masks: 2, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 1, duration_ms: 1 };
	assert.match(formatStagingNotice(stats, "overlay")!, /writable copy, writes discarded when the call ends/);
	assert.match(formatStagingNotice(stats)!, /read-only snapshot/);
	assert.match(formatStagingNotice(stats)!, /2 secret-masked/);
	assert.equal(formatStagingNotice({ ...stats, omitted_masks: 0, pruned_dirs: 0 }), null);
});

test("executeGondolinBash mounts the copy writable only when asked and read-only by default", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const stagedDir = makeTempDir(t, "fake-staged-mode-");
	const seen: GondolinWorkspaceMode[] = [];
	let pidAlive = true;
	const vm: GondolinVmLike = {
		async start() {},
		async close() { pidAlive = false; },
		getHostPid() { return 51515; },
		exec() { return Promise.resolve({ exitCode: 0 }); },
	};
	const run = (workspaceMode?: GondolinWorkspaceMode) => runtime.run(async () => true, (ctx) => executeGondolinBash({
		command: "true",
		cwd,
		onData: () => {},
		ctx,
		assets: det.gondolin!,
		workspaceMode,
		deps: {
			stage: fakeStage(stagedDir, { files_copied: 1, bytes_copied: 5 }),
			createVm: async (options) => { seen.push(options.workspaceMode); pidAlive = true; return vm; },
			isPidAlive: () => pidAlive,
			killPid: () => { throw new Error("unexpected kill"); },
		},
	}));

	await run("overlay");
	await run("ro");
	await run();
	assert.deepEqual(seen, ["overlay", "ro", "ro"]);
});

test("disposing a writable copy never follows a guest-planted symlink", { skip: POSIX_STAGE_SKIP }, async (t) => {
	const ws = makeTempDir(t, "ws-planted-link-");
	writeFileSync(path.join(ws, "hello.txt"), "hello\n");
	const rt = makeTempDir(t, "rt-planted-link-");
	const canary = makeTempDir(t, "canary-planted-link-");
	writeFileSync(path.join(canary, "secret.txt"), "CANARY\n");

	const staged = await stageWorkspaceSnapshot({ workspace: ws, runtimeDir: rt, pythonPath: TEST_PYTHON! });
	// A writable mount lets the guest create a symlink with any target, so the
	// disposal path is where a following walk would turn one into a host read.
	symlinkSync(canary, path.join(staged.stagedDir, "esc-host"));
	symlinkSync("..", path.join(staged.stagedDir, "up"));
	staged.cleanup();

	assert.equal(existsSync(staged.stageRoot), false);
	assert.deepEqual(readdirSync(canary), ["secret.txt"]);
	assert.equal(readFileSync(path.join(canary, "secret.txt"), "utf8"), "CANARY\n");
});

// ── GuardRuntime lifecycle, cancellation, preemption, and teardown ────────────

function gondolinDetection(pythonPath: string): SandboxDetection {
	return {
		mode: "reduced",
		backend: "gondolin",
		gondolin: { runnerPath: "/fake/runner", imageDir: "/fake/image", buildId: "test", pythonPath },
		diagnostics: ["Gondolin test"],
		bwrapPath: null,
		launcherPath: null,
		prlimitPath: null,
		fdPath: null,
		scanner: null,
	};
}

const ZERO_STATS: StageStats = { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 1 };

/** A staged-snapshot stub with the stager's shape, but no Python and no copy. */
function fakeStage(stagedDir: string, over: Partial<StageStats> = {}): GondolinExecDeps["stage"] {
	return async () => ({ stageRoot: stagedDir, stagedDir, workspaceReal: stagedDir, stats: { ...ZERO_STATS, ...over }, cleanup: () => {} });
}

function makeRuntime(t: TestContext, detection: SandboxDetection) {
	const cwd = makeTempDir(t, "guard-gondolin-rt-");
	const policy: PolicyState = {
		profile: "default",
		config: mergeConfig({}, {}, cwd),
		sandboxMode: detection.mode,
		sandboxBackend: detection.backend,
		cwd,
		workspaceLocked: false,
		interactive: true,
		inherited: false,
	};
	const runtime = new GuardRuntime({ policy, detection, runtimeRoot: path.join(cwd, "rt") });
	t.after(async () => { await runtime.dispose().catch(() => {}); });
	return { cwd, policy, runtime };
}

test("GuardRuntime: successful Gondolin command closes VM and verifies PID exit before returning", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	let closed = false;
	let pidAlive = true;
	let pidCheckedAfterClose = false;
	const stagedDir = makeTempDir(t, "fake-staged-");
	let cleaned = false;

	const vm: GondolinVmLike = {
		async start() {},
		async close() {
			closed = true;
			pidAlive = false;
		},
		getHostPid() { return 42424; },
		exec(_cmd, opts) {
			const stdout = opts?.stdout as { write: (d: Buffer) => boolean } | undefined;
			stdout?.write(Buffer.from("hello-vm\n"));
			return Promise.resolve({ exitCode: 0 });
		},
	};

	const chunks: string[] = [];
	const res = await runtime.run(async () => true, (ctx) => runtime.sandboxBoundary(() => executeGondolinBash({
		command: "sleep 30 & echo hello-vm",
		cwd,
		onData: (d) => chunks.push(d.toString()),
		ctx,
		assets: det.gondolin!,
		deps: {
			stage: async () => ({
				stageRoot: stagedDir,
				stagedDir,
				workspaceReal: cwd,
				stats: { files_copied: 1, bytes_copied: 5, omitted_masks: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 1 },
				cleanup: () => { cleaned = true; },
			}),
			createVm: async () => vm,
			isPidAlive: (pid) => {
				assert.equal(pid, 42424);
				pidCheckedAfterClose = closed;
				return pidAlive;
			},
			killPid: () => { throw new Error("unexpected kill"); },
		},
	}), ctx.warnings));

	assert.equal(res.result.exitCode, 0);
	assert.equal(chunks.join(""), "hello-vm\n");
	assert.equal(closed, true);
	assert.equal(pidCheckedAfterClose, true);
	assert.equal(cleaned, true);
	assert.equal(runtime.teardownFailure, null);
});

test("GuardRuntime: cancellation or policy revocation during staging prevents VM creation", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, policy, runtime } = makeRuntime(t, det);
	const stageStarted = deferred();
	const releaseStage = deferred();
	let vmCreated = false;
	let stageCleaned = false;
	const stagedDir = makeTempDir(t, "fake-staged-cancel-");

	const execPromise = runtime.run(async () => true, (ctx) => runtime.sandboxBoundary(() => executeGondolinBash({
		command: "echo should-not-run",
		cwd,
		onData: () => {},
		ctx,
		assets: det.gondolin!,
		deps: {
			stage: async (opts) => {
				stageStarted.resolve();
				opts.signal?.addEventListener("abort", () => releaseStage.resolve(), { once: true });
				await releaseStage.promise;
				if (opts.signal?.aborted) throw new Error("aborted");
				return {
					stageRoot: stagedDir,
					stagedDir,
					workspaceReal: cwd,
					stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 1 },
					cleanup: () => { stageCleaned = true; },
				};
			},
			createVm: async () => {
				vmCreated = true;
				throw new Error("should not create VM");
			},
		},
	}), ctx.warnings));

	await stageStarted.promise;
	// Preempt via policy transition (profile change + preempt).
	await runtime.transition({ ...policy, profile: "research" }, det, undefined, undefined, { preempt: true });
	await assert.rejects(execPromise, /aborted|expired/);
	assert.equal(vmCreated, false, "no stale VM start after revocation");
	assert.equal(stageCleaned, false); // stage threw before returning StagedSnapshot
});

test("GuardRuntime: cancellation while vm.start() is pending closes VM and verifies PID exit", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const startEntered = deferred();
	const finishStart = deferred();
	let closed = false;
	let pidAlive = true;
	const stagedDir = makeTempDir(t, "fake-staged-start-");
	const ac = new AbortController();

	const vm: GondolinVmLike = {
		async start() {
			startEntered.resolve();
			await finishStart.promise;
		},
		async close() {
			closed = true;
			pidAlive = false;
			finishStart.resolve();
		},
		getHostPid() { return 51515; },
		exec() { return Promise.resolve({ exitCode: 0 }); },
	};

	const execPromise = runtime.run(async () => true, (ctx) => runtime.sandboxBoundary(() => executeGondolinBash({
		command: "echo hi",
		cwd,
		onData: () => {},
		ctx,
		assets: det.gondolin!,
		deps: {
			stage: async () => ({
				stageRoot: stagedDir,
				stagedDir,
				workspaceReal: cwd,
				stats: { files_copied: 1, bytes_copied: 1, omitted_masks: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 1 },
				cleanup: () => {},
			}),
			createVm: async () => vm,
			isPidAlive: () => pidAlive,
			killPid: () => { throw new Error("unexpected kill"); },
		},
	}), ctx.warnings), ac.signal);

	await startEntered.promise;
	ac.abort();
	await assert.rejects(execPromise, /aborted/);
	assert.equal(closed, true);
	assert.equal(runtime.teardownFailure, null);
});

test("GuardRuntime: unresolved runner PID after vm.close() locks runtime via teardownFailure", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const stagedDir = makeTempDir(t, "fake-staged-hung-");

	const vm: GondolinVmLike = {
		async start() {},
		async close() {},
		getHostPid() { return 99991; },
		exec() { return Promise.resolve({ exitCode: 0 }); },
	};

	await assert.rejects(
		runtime.run(async () => true, (ctx) => runtime.sandboxBoundary(() => executeGondolinBash({
			command: "echo hi",
			cwd,
			onData: () => {},
			ctx,
			assets: det.gondolin!,
			deps: {
				stage: async () => ({
					stageRoot: stagedDir,
					stagedDir,
					workspaceReal: cwd,
					stats: { files_copied: 1, bytes_copied: 1, omitted_masks: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 1 },
					cleanup: () => {},
				}),
				createVm: async () => vm,
				isPidAlive: () => true,
				killPid: () => {},
				pidWaitMs: 60,
				teardownTimeoutMs: 500,
			},
		}), ctx.warnings)),
		/did not exit|unresolved teardown/,
	);
	assert.match(runtime.teardownFailure ?? "", /99991/);
	assert.throws(() => runtime.assertAvailable(), /unresolved teardown/);
});

test("GuardRuntime: a hanging VM close kills the runner and keeps teardown failure sticky", async (t) => {
	for (const runnerExits of [true, false]) {
		const det = gondolinDetection("/fake/py");
		const { cwd, runtime } = makeRuntime(t, det);
		const stagedDir = makeTempDir(t, "fake-staged-close-timeout-");
		const close = deferred();
		let closing = false;
		let pidAlive = true;
		let kills = 0;
		let cleaned = false;
		const vm: GondolinVmLike = {
			async start() {},
			close() { closing = true; return close.promise; },
			getHostPid() { return closing ? null : 81818; },
			exec() { return Promise.resolve({ exitCode: 0 }); },
		};

		await assert.rejects(runtime.run(async () => true, (ctx) => executeGondolinBash({
			command: "echo hi", cwd, onData: () => {}, ctx, assets: det.gondolin!,
			deps: {
				stage: async () => ({
					stageRoot: stagedDir, stagedDir, workspaceReal: cwd,
					stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 0 },
					cleanup: () => { cleaned = true; },
				}),
				createVm: async () => vm,
				isPidAlive: () => pidAlive,
				killPid: (pid, signal) => {
					assert.equal(pid, 81818);
					assert.equal(signal, "SIGKILL");
					kills++;
					if (runnerExits) pidAlive = false;
				},
				teardownTimeoutMs: 30,
				pidWaitMs: 60,
			},
		})), /unresolved teardown/);
		assert.match(runtime.teardownFailure ?? "", /teardown did not finish/);
		assert.equal(kills, 1);
		assert.equal(cleaned, false);
		if (!runnerExits) assert.match(runtime.teardownFailure ?? "", /did not exit/);
		close.reject(new Error("late close failure"));
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(kills, 1, "late close must not retry termination");
		assert.equal(cleaned, false);
	}
});

test("GuardRuntime: hanging close kills only the captured runner child", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const stagedDir = makeTempDir(t, "fake-staged-child-");
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
	const vm = {
		server: { controller: { child } },
		async start() {},
		close() { return new Promise<void>(() => {}); },
		getHostPid() { return child.pid ?? null; },
		exec() { return Promise.resolve({ exitCode: 0 }); },
	};
	await assert.rejects(runtime.run(async () => true, (ctx) => executeGondolinBash({
		command: "echo hi", cwd, onData: () => {}, ctx, assets: det.gondolin!,
		deps: {
			stage: async () => ({
				stageRoot: stagedDir, stagedDir, workspaceReal: cwd,
				stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 0 },
				cleanup: () => {},
			}),
			createVm: async () => vm,
			teardownTimeoutMs: 100,
			pidWaitMs: 500,
		},
	})), /unresolved teardown/);
	assert.equal(child.signalCode, "SIGKILL");
});

test("GuardRuntime: missing runner handle fails closed without signaling a PID", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const stagedDir = makeTempDir(t, "fake-staged-no-child-");
	let execCalls = 0;
	const vm: GondolinVmLike = {
		async start() {},
		close() { return new Promise<void>(() => {}); },
		getHostPid() { return 81818; },
		exec() { execCalls++; return Promise.resolve({ exitCode: 0 }); },
	};
	await assert.rejects(runtime.run(async () => true, (ctx) => executeGondolinBash({
		command: "echo hi", cwd, onData: () => {}, ctx, assets: det.gondolin!,
		deps: {
			stage: async () => ({
				stageRoot: stagedDir, stagedDir, workspaceReal: cwd,
				stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 0 },
				cleanup: () => {},
			}),
			createVm: async () => vm,
			teardownTimeoutMs: 30,
		},
	})), /no verifiable child handle/);
	assert.match(runtime.teardownFailure ?? "", /no verifiable child handle/);
	assert.equal(execCalls, 0);
});

test("GuardRuntime: mismatched runner handle is never signaled", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const stagedDir = makeTempDir(t, "fake-staged-mismatch-");
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	const kill = child.kill.bind(child);
	let signals = 0;
	let execCalls = 0;
	child.kill = (...args) => { signals++; return kill(...args); };
	t.after(() => { if (child.exitCode === null && child.signalCode === null) kill("SIGKILL"); });
	const vm = {
		server: { controller: { child } },
		async start() {},
		close() { return new Promise<void>(() => {}); },
		getHostPid() { return child.pid! + 1; },
		exec() { execCalls++; return Promise.resolve({ exitCode: 0 }); },
	};
	await assert.rejects(runtime.run(async () => true, (ctx) => executeGondolinBash({
		command: "echo hi", cwd, onData: () => {}, ctx, assets: det.gondolin!,
		deps: {
			stage: async () => ({
				stageRoot: stagedDir, stagedDir, workspaceReal: cwd,
				stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 0 },
				cleanup: () => {},
			}),
			createVm: async () => vm,
			teardownTimeoutMs: 50,
		},
	})), /no verifiable child handle/);
	assert.equal(signals, 0);
	assert.equal(execCalls, 0);
});

test("GuardRuntime: runner child kill errors remain sticky without crashing", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const stagedDir = makeTempDir(t, "fake-staged-kill-error-");
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	const kill = child.kill.bind(child);
	child.kill = () => { child.emit("error", new Error("kill denied")); return false; };
	t.after(() => { if (child.exitCode === null && child.signalCode === null) kill("SIGKILL"); });
	const vm = {
		server: { controller: { child } },
		async start() {},
		close() { return new Promise<void>(() => {}); },
		getHostPid() { return child.pid ?? null; },
		exec() { return Promise.resolve({ exitCode: 0 }); },
	};
	await assert.rejects(runtime.run(async () => true, (ctx) => executeGondolinBash({
		command: "echo hi", cwd, onData: () => {}, ctx, assets: det.gondolin!,
		deps: {
			stage: async () => ({
				stageRoot: stagedDir, stagedDir, workspaceReal: cwd,
				stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 0 },
				cleanup: () => {},
			}),
			createVm: async () => vm,
			teardownTimeoutMs: 50,
			pidWaitMs: 60,
		},
	})), /kill denied/);
	assert.match(runtime.teardownFailure ?? "", /kill denied/);
});

test("GuardRuntime: VM created after teardown deadline is closed", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const stagedDir = makeTempDir(t, "fake-staged-late-vm-");
	const creating = deferred();
	const created = deferred<GondolinVmLike>();
	const closed = deferred();
	let startCalls = 0;
	let execCalls = 0;
	const ac = new AbortController();
	const execution = runtime.run(async () => true, (ctx) => executeGondolinBash({
		command: "echo hi", cwd, onData: () => {}, ctx, assets: det.gondolin!,
		deps: {
			stage: async () => ({
				stageRoot: stagedDir, stagedDir, workspaceReal: cwd,
				stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 0 },
				cleanup: () => {},
			}),
			createVm: () => { creating.resolve(); return created.promise; },
			teardownTimeoutMs: 50,
		},
	}), ac.signal);
	await creating.promise;
	ac.abort();
	await assert.rejects(execution, /unresolved teardown|aborted/);
	assert.match(runtime.teardownFailure ?? "", /teardown did not finish/);
	created.resolve({
		async start() { startCalls++; },
		async close() { closed.resolve(); },
		getHostPid() { return 81818; },
		exec() { execCalls++; return Promise.resolve({ exitCode: 0 }); },
	});
	await closed.promise;
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(startCalls, 0);
	assert.equal(execCalls, 0);
});

test("GuardRuntime: VM creation completing during cancellation closes before start", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const stagedDir = makeTempDir(t, "fake-staged-cancel-creation-");
	const creating = deferred();
	const created = deferred<GondolinVmLike>();
	const ac = new AbortController();
	let starts = 0;
	let closes = 0;
	const execution = runtime.run(async () => true, (ctx) => executeGondolinBash({
		command: "echo hi", cwd, onData: () => {}, ctx, assets: det.gondolin!,
		deps: {
			stage: async () => ({
				stageRoot: stagedDir, stagedDir, workspaceReal: cwd,
				stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_sensitive: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 0, duration_ms: 0 },
				cleanup: () => {},
			}),
			createVm: () => { creating.resolve(); return created.promise; },
			teardownTimeoutMs: 1000,
		},
	}), ac.signal);
	await creating.promise;
	ac.abort();
	created.resolve({
		async start() { starts++; },
		async close() { closes++; },
		getHostPid() { return null; },
		exec() { throw new Error("unexpected exec"); },
	});
	await assert.rejects(execution, /aborted/);
	assert.equal(starts, 0);
	assert.equal(closes, 1);
	assert.equal(runtime.teardownFailure, null);
});

test("executeGondolinBash rejects cwd outside workspace or inside pruned dir", async (t) => {
	const det = gondolinDetection("/fake/py");
	const { cwd, runtime } = makeRuntime(t, det);
	const outside = makeTempDir(t, "outside-cwd-");

	await assert.rejects(
		runtime.run(async () => true, (ctx) => executeGondolinBash({
			command: "pwd",
			cwd: outside,
			onData: () => {},
			ctx,
			assets: det.gondolin!,
		})),
		/outside the workspace/,
	);

	const prunedDir = path.join(cwd, "node_modules");
	mkdirSync(prunedDir);
	const stagedDir = makeTempDir(t, "fake-staged-pruned-");
	let cleaned = false;
	await assert.rejects(
		runtime.run(async () => true, (ctx) => executeGondolinBash({
			command: "pwd",
			cwd: prunedDir,
			onData: () => {},
			ctx,
			assets: det.gondolin!,
			deps: {
				stage: async () => ({
					stageRoot: stagedDir,
					stagedDir,
					workspaceReal: cwd,
					stats: { files_copied: 0, bytes_copied: 0, omitted_masks: 0, omitted_links: 0, omitted_specials: 0, omitted_cross_dev: 0, pruned_dirs: 1, duration_ms: 1 },
					cleanup: () => { cleaned = true; },
				}),
			},
		})),
		/omitted from the Gondolin workspace copy/,
	);
	assert.equal(cleaned, true);
});
