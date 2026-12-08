/**
 * Shared GitHub account resolution and secret-redaction helpers for `gh_read`
 * and `gh_write`.
 */

import { isPlainObject } from "../shared/input.ts";
import type { ApiRequester } from "./api-spawn.ts";

/** Bound on a gh diagnostic folded into a failure reason, so it cannot dominate the head. */
const ACCOUNT_DIAGNOSTIC_MAX_CHARS = 512;

/** Token shapes gh prints in its own output, redacted here by shape. */
const TOKEN_SHAPE_RE = /(?:gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;

/** Environment variables this process may hold a token in. */
const TOKEN_ENV_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

/**
 * Removes a resolved account token from externally sourced text before it is
 * rendered. The token is injected only into the child environment; this is
 * the last guard against a child echoing it into stderr.
 */
export function scrubSecret(text: string, secret: string | undefined): string {
	if (secret === undefined || secret.length === 0) return text;
	return text.split(secret).join("[redacted]");
}

/**
 * Scrubs token shapes, process environment tokens, and an optional resolved
 * token from externally sourced text before it enters tool results.
 */
export function redactTokens(text: string, secret?: string): string {
	let out = scrubSecret(text, secret);
	out = out.replace(TOKEN_SHAPE_RE, "[redacted]");
	for (const name of TOKEN_ENV_VARS) out = scrubSecret(out, process.env[name]);
	return out;
}

/**
 * gh's stderr for one resolution child, trimmed, scrubbed, and bounded; a
 * placeholder when empty. Redaction runs before the trim and the bound, so a
 * token cannot survive as a truncated remnant that no longer matches.
 */
export function accountDiagnostic(stderr: string, secret?: string): string {
	const text = redactTokens(stderr, secret).trim();
	if (text.length === 0) return "no diagnostic";
	if (text.length <= ACCOUNT_DIAGNOSTIC_MAX_CHARS) return text;
	return `${text.slice(0, ACCOUNT_DIAGNOSTIC_MAX_CHARS)}... (diagnostic truncated)`;
}

/** One github.com host entry from `gh auth status --json hosts`. */
export interface GithubHostEntry {
	login: string;
	/** gh's per-entry state; "error" marks an unusable credential. */
	state: string | undefined;
}

/**
 * The github.com host entries `gh auth status --json hosts` reports, in gh's
 * own order, each carrying its login and gh's per-entry state.
 */
export function parseGithubLogins(stdout: string): GithubHostEntry[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return [];
	}
	if (!isPlainObject(parsed)) return [];
	const hosts = parsed["hosts"];
	if (!isPlainObject(hosts)) return [];
	const entries = hosts["github.com"];
	if (!Array.isArray(entries)) return [];
	const found: GithubHostEntry[] = [];
	for (const entry of entries) {
		if (!isPlainObject(entry)) continue;
		const login = entry["login"];
		if (typeof login !== "string" || login.length === 0) continue;
		const state = entry["state"];
		found.push({ login, state: typeof state === "string" ? state : undefined });
	}
	return found;
}

/**
 * The configured github.com login matching a caller-supplied `account`, or
 * null. Comparison is case-insensitive because GitHub logins are, while the
 * lookup the value feeds (`gh auth token --user`) is case-sensitive on gh
 * 2.104.0; gh's own canonical spelling is what gets returned and used.
 */
export function canonicalAccountLogin(stdout: string, account: string): string | null {
	const wanted = account.toLowerCase();
	return parseGithubLogins(stdout).find((entry) => entry.login.toLowerCase() === wanted)?.login ?? null;
}

/**
 * Resolves the `account` parameter to that account's token through gh's own
 * credential store: membership is decided by gh's host list, then gh resolves
 * the token for the canonical login it reported. Both children run with the
 * requester's unmodified environment: verified on gh 2.104.0 that
 * `gh auth token --user` reads hosts.yml even when GH_TOKEN or GITHUB_TOKEN is
 * set, so no environment stripping is needed. The token is returned to the
 * caller only and never rendered.
 */
export async function resolveAccountToken(
	requester: ApiRequester,
	account: string,
): Promise<{ ok: true; login: string; token: string } | { ok: false; reason: string }> {
	const status = await requester.plain(["auth", "status", "--json", "hosts"]);
	if (status.exitCode !== 0) {
		return { ok: false, reason: `gh auth status failed for account '${account}': ${accountDiagnostic(status.stderr)}` };
	}
	const login = canonicalAccountLogin(status.stdout, account);
	if (login === null) {
		const known = parseGithubLogins(status.stdout).filter((entry) => entry.state !== "error").map((entry) => entry.login);
		return { ok: false, reason: `account '${account}' is not an authenticated github.com login (authenticated: ${known.length > 0 ? known.join(", ") : "none"})` };
	}
	const attempt = await requester.plain(["auth", "token", "--user", login]);
	if (attempt.exitCode !== 0 || attempt.stdout.trim().length === 0) {
		return { ok: false, reason: `could not resolve a token for account '${login}': ${accountDiagnostic(attempt.stderr)}` };
	}
	return { ok: true, login, token: attempt.stdout.trim() };
}

export interface TextAndDetailsResult {
	content: [{ type: "text"; text: string }];
	details: Record<string, unknown>;
}

/**
 * The last guard before rendering: no externally sourced text may echo the
 * token the tool injected into the child environment, and the result reports
 * the canonical login it actually used.
 */
export function hideAccountToken<T extends TextAndDetailsResult>(result: T, token: string, login: string): T {
	const details: Record<string, unknown> = { ...result.details };
	for (const [key, value] of Object.entries(details)) {
		if (typeof value === "string") details[key] = scrubSecret(value, token);
	}
	details["account"] = login;
	return {
		...result,
		content: [{ type: "text", text: scrubSecret(result.content[0].text, token) }],
		details,
	};
}

/**
 * Shared account wrapper for `gh_read` API operations and `gh_write`: when
 * `account` is omitted, invokes `run` with the unmodified requester and
 * `accountLogin = undefined`; when supplied, resolves the token once, injects
 * `GH_TOKEN`, runs the operation, and scrubs the token before returning.
 */
export async function withAccount<T extends ApiRequester, R extends TextAndDetailsResult>(
	requester: T,
	account: string | undefined,
	run: (scopedRequester: T, accountLogin: string | undefined) => Promise<R>,
	onAuthFailed: (reason: string) => R,
): Promise<R> {
	if (account === undefined) return await run(requester, undefined);
	const resolved = await resolveAccountToken(requester, account);
	if (!resolved.ok) return onAuthFailed(resolved.reason);
	const result = await run(requester.useEnv({ GH_TOKEN: resolved.token }) as T, resolved.login);
	return hideAccountToken(result, resolved.token, resolved.login);
}
