/**
 * Pinned asset resolution and integrity verification for the opt-in Darwin arm64
 * Gondolin VM backend (`@earendil-works/gondolin@0.14.0`, `krun` VMM).
 *
 * Ignores ambient `GONDOLIN_GUEST_DIR`, `GONDOLIN_DEFAULT_IMAGE`, and
 * `GONDOLIN_KRUN_RUNNER` overrides, verifies directory ownership/permissions,
 * clones image assets into a private 0700 cache directory (APFS CoW when
 * available), and checks SHA-256 digests against pinned constants before use.
 * Any failure fails closed to degraded mode with an actionable diagnostic.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	type Stats,
} from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { defaultCacheRoot, verifyCachePathPermissions } from "./launcher.ts";

export const GONDOLIN_OPT_IN_ENV = "PI_GUARD_GONDOLIN";

/**
 * The two ways to enable the backend, named together wherever a diagnostic has
 * to say how, so the two texts cannot drift apart.
 */
export const GONDOLIN_ENABLE_SWITCHES = `the user guard config ("gondolin": true) or ${GONDOLIN_OPT_IN_ENV}=1`;
export const GONDOLIN_PINNED_BUILD_ID = "54dcf475-f250-58af-9aec-79b62dab0ad1";

export const GONDOLIN_RUNNER_SHA256 = "f78ac1fc1178b8cd999c2f6fe16907111d5540fcfaa5521ff9953f790a872e85";
export const GONDOLIN_LIBKRUN_SHA256 = "bd4845b318596a821a4beabf630192533d35e794b8e66c7708a0e12419113bf2";

export const GONDOLIN_IMAGE_ASSET_SHA256: Readonly<Record<string, string>> = {
	"manifest.json": "901db3a97d4d23b117a18a1f34d0e276d581dc2bfcf2594da17d1bd251dd4c73",
	"vmlinuz-virt": "00ec8b664e80a764fc9a67a720338e3014eda6e1f50a405cf024f2414ec14908",
	"initramfs.cpio.lz4": "e381b28a42ccaaa6a15c4e71ddccab0b3b6619cb1f5e47ab6c7ec4cda7808e0c",
	"rootfs.ext4": "4f2a92bc76085fc8ca260d3a5890e742d36c7855f2247ff2f2bd48e8c08afb19",
	"krun-kernel": "2bfc6989476acc7f772ef05053e56613668daa507a5fe64244b9cc4adcb66ee0",
	"krun-empty-initrd": "d994915f6fa1020492aaf3e154e89c3fac9c32eed94c28aaf20f9e1c9a5d5650",
};

export const DEFAULT_PYTHON3_PATH = "/usr/bin/python3";

export interface GondolinAssets {
	runnerPath: string;
	imageDir: string;
	buildId: string;
	pythonPath: string;
}

export interface GondolinProbeOptions {
	platform?: NodeJS.Platform;
	arch?: NodeJS.Architecture;
	env?: NodeJS.ProcessEnv;
	pythonPath?: string;
	cacheRoot?: string;
	imageSourceDir?: string;
	resolvePackage?: (specifier: string) => string;
	runnerDigests?: { runner: string; libkrun: string };
	imageDigests?: Readonly<Record<string, string>>;
	buildId?: string;
	stat?: (p: string) => Stats;
	uid?: number;
	probeXcodeSelect?: () => boolean;
}

const require = createRequire(import.meta.url);

export function sha256File(filePath: string): string {
	const hash = createHash("sha256");
	const buf = Buffer.allocUnsafe(1024 * 1024);
	const fd = openSync(filePath, "r");
	try {
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			hash.update(buf.subarray(0, n));
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest("hex");
}

function defaultProbeXcodeSelect(): boolean {
	if (process.platform !== "darwin") return true;
	const r = spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore", timeout: 5_000 });
	return r.status === 0;
}

/**
 * Verify a usable Python 3 binary without triggering the macOS CLT install GUI
 * when Command Line Tools are absent.
 */
export function probePython3(options: Pick<GondolinProbeOptions, "pythonPath" | "platform" | "probeXcodeSelect"> = {}): { ok: true; pythonPath: string } | { ok: false; diagnostic: string } {
	const platform = options.platform ?? process.platform;
	const pythonPath = options.pythonPath ?? DEFAULT_PYTHON3_PATH;
	if (platform === "darwin" && pythonPath === DEFAULT_PYTHON3_PATH) {
		const hasClt = (options.probeXcodeSelect ?? defaultProbeXcodeSelect)();
		if (!hasClt) {
			return {
				ok: false,
				diagnostic: "macOS Command Line Tools are not installed (`xcode-select -p` failed); /usr/bin/python3 is unavailable for Gondolin snapshot staging.",
			};
		}
	}
	if (!existsSync(pythonPath)) {
		return { ok: false, diagnostic: `Python 3 interpreter not found at ${pythonPath}.` };
	}
	const r = spawnSync(pythonPath, ["-I", "-c", "import os, sys; assert sys.version_info >= (3, 8)"], {
		stdio: ["ignore", "ignore", "pipe"],
		timeout: 5_000,
		encoding: "utf8",
	});
	if (r.error || r.status !== 0) {
		return {
			ok: false,
			diagnostic: `Python 3 probe failed for ${pythonPath}: ${String(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`,
		};
	}
	return { ok: true, pythonPath };
}

function defaultGondolinImageSourceDir(buildId: string, env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_CACHE_HOME;
	const cacheBase = xdg && xdg.trim() !== "" ? xdg : path.join(os.homedir(), ".cache");
	return path.join(cacheBase, "gondolin", "images", "objects", buildId);
}

function verifyRegularFileAndDigest(filePath: string, expectedSha256: string, label: string, verifyOpts: { stat?: (p: string) => Stats; uid?: number }): string | null {
	let lst: Stats;
	try {
		lst = lstatSync(filePath);
	} catch {
		return `missing Gondolin asset ${label} at ${filePath}`;
	}
	if (!lst.isFile()) {
		return `Gondolin asset ${label} at ${filePath} is not a regular file`;
	}
	const permDiag = verifyCachePathPermissions(filePath, verifyOpts);
	if (permDiag) return permDiag;
	const actual = sha256File(filePath);
	if (actual !== expectedSha256) {
		return `Gondolin asset ${label} at ${filePath} failed SHA-256 verification (expected ${expectedSha256}, got ${actual})`;
	}
	return null;
}

function cloneFile(src: string, dst: string, platform: NodeJS.Platform): void {
	if (platform === "darwin") {
		const r = spawnSync("/bin/cp", ["-c", src, dst], { stdio: "ignore", timeout: 30_000 });
		if (r.status === 0) return;
	}
	copyFileSync(src, dst);
}

function verifyImageDir(dir: string, digests: Readonly<Record<string, string>>, verifyOpts: { stat?: (p: string) => Stats; uid?: number }): string | null {
	const dirDiag = verifyCachePathPermissions(dir, verifyOpts);
	if (dirDiag) return dirDiag;
	for (const [name, expected] of Object.entries(digests)) {
		const diag = verifyRegularFileAndDigest(path.join(dir, name), expected, name, verifyOpts);
		if (diag) return diag;
	}
	return null;
}

/**
 * Resolve, clone into a private 0700 directory, and SHA-256 verify all pinned
 * Gondolin packages and guest assets. Never falls back to ambient overrides.
 */
export function resolveAndVerifyGondolinAssets(options: GondolinProbeOptions = {}): { ok: true; assets: GondolinAssets } | { ok: false; diagnostic: string } {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const env = options.env ?? process.env;
	if (platform !== "darwin" || arch !== "arm64") {
		return { ok: false, diagnostic: `Gondolin backend requires darwin arm64 (got ${platform} ${arch}).` };
	}

	const py = probePython3({ pythonPath: options.pythonPath, platform, probeXcodeSelect: options.probeXcodeSelect });
	if (!py.ok) return py;

	const resolvePkg = options.resolvePackage ?? ((specifier: string) => require.resolve(specifier));
	let runnerPkgJson: string;
	try {
		resolvePkg("@earendil-works/gondolin/package.json");
		runnerPkgJson = resolvePkg("@earendil-works/gondolin-krun-runner-darwin-arm64/package.json");
	} catch (err) {
		return {
			ok: false,
			diagnostic: `Gondolin optional dependencies are not installed (${err instanceof Error ? err.message : String(err)}). Run npm install on macOS arm64.`,
		};
	}

	const verifyOpts = { stat: options.stat, uid: options.uid };
	const runnerPkgDir = path.dirname(runnerPkgJson);
	for (const d of [runnerPkgDir, path.join(runnerPkgDir, "bin"), path.join(runnerPkgDir, "lib")]) {
		const diag = verifyCachePathPermissions(d, verifyOpts);
		if (diag) return { ok: false, diagnostic: diag };
	}
	const runnerPath = path.join(runnerPkgDir, "bin", "gondolin-krun-runner");
	const libkrunPath = path.join(runnerPkgDir, "lib", "libkrun.1.17.4.dylib");
	const runnerDigests = options.runnerDigests ?? { runner: GONDOLIN_RUNNER_SHA256, libkrun: GONDOLIN_LIBKRUN_SHA256 };
	const runnerDiag = verifyRegularFileAndDigest(runnerPath, runnerDigests.runner, "gondolin-krun-runner", verifyOpts);
	if (runnerDiag) return { ok: false, diagnostic: runnerDiag };
	const libkrunDiag = verifyRegularFileAndDigest(libkrunPath, runnerDigests.libkrun, "libkrun.1.17.4.dylib", verifyOpts);
	if (libkrunDiag) return { ok: false, diagnostic: libkrunDiag };

	const buildId = options.buildId ?? GONDOLIN_PINNED_BUILD_ID;
	const imageDigests = options.imageDigests ?? GONDOLIN_IMAGE_ASSET_SHA256;
	const cacheRoot = options.cacheRoot ?? defaultCacheRoot();
	mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
	chmodSync(cacheRoot, 0o700);
	const rootDiag = verifyCachePathPermissions(cacheRoot, verifyOpts);
	if (rootDiag) return { ok: false, diagnostic: rootDiag };

	const privateImageDir = path.join(cacheRoot, `gondolin-image-${buildId}`);
	if (existsSync(privateImageDir) && verifyImageDir(privateImageDir, imageDigests, verifyOpts) === null) {
		return { ok: true, assets: { runnerPath, imageDir: privateImageDir, buildId, pythonPath: py.pythonPath } };
	}

	const sourceDir = options.imageSourceDir ?? defaultGondolinImageSourceDir(buildId, env);
	if (!existsSync(sourceDir)) {
		return {
			ok: false,
			diagnostic: `Pinned Gondolin guest image ${buildId} was not found at ${sourceDir}. Populate the Gondolin image cache (for example via \`npx --yes @earendil-works/gondolin@0.14.0 exec -- echo ok\`) before enabling the backend with ${GONDOLIN_ENABLE_SWITCHES}.`,
		};
	}
	const sourceDiag = verifyCachePathPermissions(sourceDir, verifyOpts);
	if (sourceDiag) return { ok: false, diagnostic: sourceDiag };

	// Clone into a private 0700 temp directory first, verify SHA-256 on the
	// cloned files (closing cache-source TOCTOU), then atomically publish.
	const tmpDir = path.join(cacheRoot, `.tmp-gondolin-image-${buildId}-${process.pid}-${Date.now().toString(36)}`);
	let published = false;
	try {
		mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
		chmodSync(tmpDir, 0o700);
		for (const [name, expected] of Object.entries(imageDigests)) {
			const srcFile = path.join(sourceDir, name);
			const dstFile = path.join(tmpDir, name);
			let lst: Stats;
			try {
				lst = lstatSync(srcFile);
			} catch {
				return { ok: false, diagnostic: `missing Gondolin guest asset ${name} at ${srcFile}` };
			}
			if (!lst.isFile()) {
				return { ok: false, diagnostic: `Gondolin guest asset ${name} at ${srcFile} is not a regular file` };
			}
			cloneFile(srcFile, dstFile, platform);
			chmodSync(dstFile, name === "vmlinuz-virt" ? 0o755 : 0o600);
			const diag = verifyRegularFileAndDigest(dstFile, expected, name, verifyOpts);
			if (diag) return { ok: false, diagnostic: diag };
		}
		rmSync(privateImageDir, { recursive: true, force: true });
		renameSync(tmpDir, privateImageDir);
		published = true;
	} catch (err) {
		return { ok: false, diagnostic: `Failed to stage pinned Gondolin image: ${err instanceof Error ? err.message : String(err)}` };
	} finally {
		if (!published) {
			try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* preserve the probe diagnostic */ }
		}
	}

	return { ok: true, assets: { runnerPath, imageDir: privateImageDir, buildId, pythonPath: py.pythonPath } };
}
