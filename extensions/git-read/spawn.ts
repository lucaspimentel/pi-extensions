/**
 * git-read child-process layer.
 *
 * Implements the "Worktree enforcement", "Trust model for config, env, and
 * helpers", and "Resource limits and failure contract" sections of
 * docs/git-read-design.md: sanitized environment, worktree toplevel check,
 * async spawn (argv-array, no shell) with continuous drain, byte-capped
 * retention, timeout SIGTERM->SIGKILL escalation, and reaping before return.
 *
 * The bounded-exec mechanics (drain, cap, timeout, reaping, test seam, and
 * the worktree path comparison) live in extensions/shared/bounded-spawn.ts
 * and are shared with gh-read. This module keeps git-specific pieces: the
 * sanitized git environment, the rev-parse gate, and the failure contract.
 *
 * This module never throws: every failure becomes a failed GitRunResult with
 * a `git_read: `-prefixed message (index.ts wraps result.text verbatim and
 * does not add its prefix to spawn errors) plus a prefix-free `failureReason`
 * for compact result rows, which state the reason without the tool name.
 * argv is consumed verbatim from validate.ts; nothing is appended here.
 */

import { GLOBAL_OPTIONS, redactUrlCredentials } from "./validate.ts";
import {
	boundedExec,
	cwdInsideToplevel,
	KILL_ESCALATION_MS,
	OUTPUT_CAP,
	setSpawnOverride,
	TIMEOUT_MS,
} from "../shared/bounded-spawn.ts";

// Re-exported so existing imports from this module (tests) keep resolving.
export { cwdInsideToplevel, KILL_ESCALATION_MS, OUTPUT_CAP, setSpawnOverride, TIMEOUT_MS };

/** Stripped from the inherited environment before spawn. */
export const STRIPPED_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_NAMESPACE",
	"GIT_CONFIG_COUNT",
	"GIT_EXTERNAL_DIFF",
] as const;

/**
 * Environment values injected after stripping, so they win over anything
 * inherited. Per the design's trust model: no pager, no prompts, no askpass
 * helpers, and system/global git configs nulled (repo config still applies;
 * the -c overrides from GLOBAL_OPTIONS win over it). For `config`,
 * `buildChildEnv({ userConfig: true })` omits the `/dev/null` config overrides
 * so `--global` and `--system` reads work while `worktreeCheckPassed` keeps
 * them nulled.
 */
export const INJECTED_ENV = {
	GIT_PAGER: "cat",
	GIT_TERMINAL_PROMPT: "0",
	GIT_ASKPASS: "echo",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_CONFIG_GLOBAL: "/dev/null",
} as const;

export interface GitRunResult {
	ok: boolean;
	text: string;
	/** The child's exit code, or null when no child exited (a failed gate, a spawn error, or a timeout). */
	exitCode: number | null;
	timedOut: boolean;
	/** True when the retained output hit the shared byte cap. Never a failure. */
	truncated: boolean;
	/**
	 * Prefix-free human reason, present only on a failed run, for compact result
	 * rows (extensions/compact-tool-view/gist.ts) that render `error: <reason>`
	 * when there is no exit code to report. A capped success carries no reason:
	 * the cap is reported through `truncated` instead.
	 */
	failureReason?: string;
}

/**
 * Inherited environment minus STRIPPED_ENV, plus INJECTED_ENV assigned last
 * so the injected values always win. Everything else (PATH, HOME, locale) is
 * inherited untouched.
 */
export function buildChildEnv(options: { userConfig?: boolean } = {}): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const key of STRIPPED_ENV) delete env[key];
	Object.assign(env, INJECTED_ENV);
	if (options.userConfig) {
		env.GIT_CONFIG_SYSTEM = process.env.GIT_CONFIG_SYSTEM;
		env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL;
	}
	return env;
}

/** Runs the worktree gate; returns the resolved toplevel or null on failure. */
async function worktreeToplevel(cwd: string): Promise<string | null> {
	const outcome = await boundedExec("git", [...GLOBAL_OPTIONS, "rev-parse", "--show-toplevel"], buildChildEnv(), cwd);
	if (outcome.spawnError !== undefined || outcome.timedOut || outcome.code !== 0) return null;
	const toplevel = outcome.stdout.trim();
	if (toplevel.length === 0) return null;
	return cwdInsideToplevel(cwd, toplevel) ? toplevel : null;
}

/**
 * Runs one validated git argv in `cwd` under the design's sanitized
 * environment and resource limits. Composes the worktree gate, the bounded
 * exec core, and the failure contract into a result that never throws.
 */
export async function runGit(
	argv: readonly string[],
	cwd: string,
	transformStdout?: (stdout: string) => string,
	options?: { userConfig?: boolean; checkToplevel?: (toplevel: string) => string | null },
): Promise<GitRunResult> {
	const toplevel = await worktreeToplevel(cwd);
	if (toplevel === null) {
		return {
			ok: false,
			text: "git_read: not inside a git worktree",
			exitCode: null,
			timedOut: false,
			truncated: false,
			failureReason: "not inside a git worktree",
		};
	}
	const toplevelRefusal = options?.checkToplevel?.(toplevel) ?? null;
	if (toplevelRefusal !== null) {
		return {
			ok: false,
			text: `git_read: ${toplevelRefusal}`,
			exitCode: null,
			timedOut: false,
			truncated: false,
			failureReason: toplevelRefusal,
		};
	}

	const outcome = await boundedExec("git", argv, buildChildEnv(options), cwd);
	const stdout = transformStdout ? transformStdout(outcome.stdout) : outcome.stdout;

	let text: string;
	let failureReason: string;
	if (outcome.spawnError !== undefined) {
		failureReason = `failed to run git: ${outcome.spawnError}`;
		text = `git_read: ${failureReason}`;
	} else if (outcome.timedOut) {
		failureReason = `git timed out after ${TIMEOUT_MS} ms`;
		const collected = [outcome.stderr, stdout].filter((part) => part.length > 0).join("\n");
		text = `git_read: ${failureReason}${collected.length > 0 ? `\n${collected}` : ""}`;
	} else if (outcome.code !== 0) {
		failureReason = `git exited with code ${outcome.code}`;
		text = `git_read: ${failureReason}\n${outcome.stderr}${stdout}`;
	} else {
		failureReason = "";
		text = stdout;
	}
	if (outcome.truncated) {
		text += `\n[git_read: output truncated, showing ${outcome.retainedBytes} of ${outcome.totalBytes} bytes]`;
	}

	const ok = outcome.code === 0 && outcome.spawnError === undefined && !outcome.timedOut;
	return {
		ok,
		text,
		exitCode: outcome.code,
		timedOut: outcome.timedOut,
		truncated: outcome.truncated,
		...(ok ? {} : { failureReason }),
	};
}

export const WRITE_STRIPPED_ENV = [...STRIPPED_ENV, "GIT_CONFIG_PARAMETERS", "GIT_EXEC_PATH"] as const;

export const WRITE_INJECTED_ENV = {
	GIT_PAGER: "cat",
	GIT_TERMINAL_PROMPT: "0",
	GIT_EDITOR: "true",
	GIT_SEQUENCE_EDITOR: "true",
	GIT_MERGE_AUTOEDIT: "no",
	SSH_ASKPASS_REQUIRE: "never",
} as const;

export const WRITE_TIMEOUT_MS = 120_000;

export function buildWriteEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const key of WRITE_STRIPPED_ENV) delete env[key];
	Object.assign(env, WRITE_INJECTED_ENV);
	return env;
}

export async function runGitWrite(
	argv: readonly string[],
	cwd: string,
	options?: { signal?: AbortSignal; checkToplevel?: (toplevel: string) => string | null },
): Promise<GitRunResult> {
	const toplevel = await worktreeToplevel(cwd);
	if (toplevel === null) {
		return {
			ok: false,
			text: "git_write: not inside a git worktree",
			exitCode: null,
			timedOut: false,
			truncated: false,
			failureReason: "not inside a git worktree",
		};
	}
	const toplevelRefusal = options?.checkToplevel?.(toplevel) ?? null;
	if (toplevelRefusal !== null) {
		return {
			ok: false,
			text: `git_write: ${toplevelRefusal}`,
			exitCode: null,
			timedOut: false,
			truncated: false,
			failureReason: toplevelRefusal,
		};
	}

	const outcome = await boundedExec("git", argv, buildWriteEnv(), cwd, {
		timeoutMs: WRITE_TIMEOUT_MS,
		signal: options?.signal,
		detached: process.platform !== "win32",
	});
	const stdout = redactUrlCredentials(outcome.stdout);
	const stderr = redactUrlCredentials(outcome.stderr);

	let text: string;
	let failureReason: string;
	if (outcome.spawnError !== undefined) {
		failureReason = `failed to run git: ${outcome.spawnError}`;
		text = `git_write: ${failureReason}`;
	} else if (outcome.timedOut) {
		failureReason = `git timed out after ${WRITE_TIMEOUT_MS} ms`;
		const collected = [stderr, stdout].filter((part) => part.length > 0).join("\n");
		text = `git_write: ${failureReason}${collected.length > 0 ? `\n${collected}` : ""}`;
	} else if (outcome.code !== 0) {
		failureReason = `git exited with code ${outcome.code}`;
		text = `git_write: ${failureReason}\n${stderr}${stdout}`;
	} else {
		failureReason = "";
		const combined = [stdout, stderr].filter((part) => part.length > 0).join("\n");
		text = combined.length > 0 ? combined : "git_write: completed";
	}
	if (outcome.truncated) {
		text += `\n[git_write: output truncated, showing ${outcome.retainedBytes} of ${outcome.totalBytes} bytes]`;
	}

	const ok = outcome.code === 0 && outcome.spawnError === undefined && !outcome.timedOut;
	return {
		ok,
		text,
		exitCode: outcome.code,
		timedOut: outcome.timedOut,
		truncated: outcome.truncated,
		...(ok ? {} : { failureReason }),
	};
}
