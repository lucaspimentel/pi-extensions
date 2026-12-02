/**
 * TypeScript wrapper around `gondolin-stage.py` for descriptor-relative,
 * bounded, filtered workspace copies. The mount mode decides whether the copy
 * is mounted writable; staging itself never writes the live checkout.
 */

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PYTHON3_PATH } from "./gondolin-assets.ts";
import type { GondolinWorkspaceMode } from "./gondolin-run.ts";
import { effectivePruneNames } from "./scan.ts";
import { DEFAULT_MASK_EXCEPTIONS, DEFAULT_MASK_PATTERNS, patternToRegexSource } from "./spec.ts";
import { isWithin, sensitiveHostPaths } from "./host-paths.ts";

export const DEFAULT_STAGE_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_STAGE_MAX_FILES = 20_000;
export const DEFAULT_STAGE_MAX_DEPTH = 64;
export const DEFAULT_STAGE_TIMEOUT_MS = 10_000;

export interface StageOptions {
	workspace: string;
	runtimeDir: string;
	pythonPath?: string;
	maskPatterns?: readonly string[];
	maskExceptions?: readonly string[];
	pruneNames?: readonly string[];
	maxBytes?: number;
	maxFiles?: number;
	maxDepth?: number;
	timeoutMs?: number;
	caseInsensitive?: boolean;
	signal?: AbortSignal;
	homePath?: string;
}

export interface StageStats {
	files_copied: number;
	bytes_copied: number;
	omitted_masks: number;
	omitted_sensitive: number;
	omitted_links: number;
	omitted_specials: number;
	omitted_cross_dev: number;
	pruned_dirs: number;
	duration_ms: number;
}

export interface StagedSnapshot {
	stageRoot: string;
	stagedDir: string;
	workspaceReal: string;
	stats: StageStats;
	cleanup: () => void;
}

function moduleDir(): string {
	return path.dirname(fileURLToPath(import.meta.url));
}

export function stageHelperPath(): string {
	return path.join(moduleDir(), "gondolin-stage.py");
}

/**
 * Compile guard mask patterns (`*` wildcard) and exact exceptions into anchored
 * Python-compatible regex strings with NFC normalization so Python and spec.ts
 * share identical matching semantics.
 */
export function compileMaskRegexes(patterns: readonly string[]): string[] {
	return patterns.map((p) => patternToRegexSource(p.normalize("NFC"), true));
}

export function compileExceptionRegexes(exceptions: readonly string[]): string[] {
	return exceptions.map((e) => patternToRegexSource(e.normalize("NFC"), false));
}

export function formatStagingNotice(stats: StageStats, workspaceMode: GondolinWorkspaceMode = "ro"): string | null {
	const parts: string[] = [];
	if (stats.pruned_dirs > 0) parts.push(`${stats.pruned_dirs} pruned/.git`);
	if (stats.omitted_masks > 0) parts.push(`${stats.omitted_masks} secret-masked`);
	if (stats.omitted_sensitive > 0) parts.push(`${stats.omitted_sensitive} sensitive host path`);
	if (stats.omitted_links > 0) parts.push(`${stats.omitted_links} symlink/multi-link`);
	if (stats.omitted_specials > 0) parts.push(`${stats.omitted_specials} special`);
	if (stats.omitted_cross_dev > 0) parts.push(`${stats.omitted_cross_dev} cross-filesystem`);
	if (parts.length === 0) return null;
	const mount = workspaceMode === "overlay" ? "writable copy, writes discarded when the call ends" : "read-only snapshot";
	return `Guard Gondolin workspace copy omitted ${parts.join(", ")} entry/entries (${mount}; use git_read for git state).`;
}

export async function stageWorkspaceSnapshot(options: StageOptions): Promise<StagedSnapshot> {
	if (options.signal?.aborted) throw new Error("aborted");

	const workspaceReal = realpathSync(options.workspace);
	const homePath = realpathSync(options.homePath ?? os.homedir());
	const sensitivePaths = sensitiveHostPaths(homePath);
	if (sensitivePaths.some((p) => isWithin(workspaceReal, p))) {
		throw new Error("The workspace resolves to a sensitive host location that must never be mounted");
	}
	const rootStat = statSync(workspaceReal);
	if (!rootStat.isDirectory()) {
		throw new Error(`Workspace is not a directory: ${workspaceReal}`);
	}

	mkdirSync(options.runtimeDir, { recursive: true, mode: 0o700 });
	chmodSync(options.runtimeDir, 0o700);
	const stageRoot = mkdtempSync(path.join(options.runtimeDir, "gondolin-stage-"));
	chmodSync(stageRoot, 0o700);
	const cleanup = () => {
		try { rmSync(stageRoot, { recursive: true, force: true }); } catch { /* best effort */ }
	};

	const tmpDest = path.join(stageRoot, "tmp");
	const stagedDir = path.join(stageRoot, "ws");
	const pythonPath = options.pythonPath ?? DEFAULT_PYTHON3_PATH;
	const timeoutMs = options.timeoutMs ?? DEFAULT_STAGE_TIMEOUT_MS;
	const caseInsensitive = options.caseInsensitive ?? (process.platform === "darwin");

	const payload = JSON.stringify({
		workspace: workspaceReal,
		dest: stagedDir,
		tmp_dest: tmpDest,
		expected_dev: rootStat.dev,
		expected_ino: rootStat.ino,
		case_insensitive: caseInsensitive,
		sensitive_paths: sensitivePaths,
		prune_names: [...new Set([...effectivePruneNames(options.pruneNames), ".git"])],
		mask_regexes: compileMaskRegexes([...DEFAULT_MASK_PATTERNS, ...(options.maskPatterns ?? [])]),
		exception_regexes: compileExceptionRegexes([...DEFAULT_MASK_EXCEPTIONS, ...(options.maskExceptions ?? [])]),
		max_bytes: options.maxBytes ?? DEFAULT_STAGE_MAX_BYTES,
		max_files: options.maxFiles ?? DEFAULT_STAGE_MAX_FILES,
		max_depth: options.maxDepth ?? DEFAULT_STAGE_MAX_DEPTH,
	});

	try {
		const stats = await new Promise<StageStats>((resolve, reject) => {
			const child = spawn(pythonPath, ["-I", stageHelperPath()], {
				stdio: ["pipe", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});

			let stdout = "";
			let stderr = "";
			let settled = false;
			let timedOut = false;

			const killChild = () => {
				if (!child.pid) return;
				try {
					if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
					else child.kill("SIGKILL");
				} catch { /* ESRCH */ }
			};

			const finishReject = (err: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				reject(err);
			};

			const onAbort = () => {
				killChild();
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });

			const timer = setTimeout(() => {
				timedOut = true;
				killChild();
			}, timeoutMs);

			child.stdout.on("data", (d: Buffer | string) => { stdout += d.toString(); });
			child.stderr.on("data", (d: Buffer | string) => { stderr += d.toString(); });
			child.once("error", (err) => finishReject(err));
			child.once("close", (code, sig) => {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				if (settled) return;
				settled = true;
				if (options.signal?.aborted) {
					reject(new Error("aborted"));
					return;
				}
				if (timedOut) {
					reject(new Error(`Gondolin snapshot staging timed out after ${timeoutMs} ms`));
					return;
				}
				let parsed: { ok?: boolean; stats?: StageStats; error?: string } | null = null;
				try {
					parsed = JSON.parse(stdout);
				} catch {
					parsed = null;
				}
				if (code === 0 && parsed?.ok && parsed.stats) {
					resolve(parsed.stats);
					return;
				}
				const detail = parsed?.error || stderr.trim() || `exit ${code ?? sig}`;
				reject(new Error(`Gondolin snapshot staging failed: ${detail}`));
			});

			child.stdin.on("error", () => {});
			child.stdin.end(payload);
		});

		return { stageRoot, stagedDir, workspaceReal, stats, cleanup };
	} catch (err) {
		cleanup();
		throw err;
	}
}
