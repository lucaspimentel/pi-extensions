/**
 * Synchronous execution-time filesystem safeguards for fs_list and fs_manage.
 * Residual limit: a symlink swap between these checks and the operation by
 * another process is not prevented because Node lacks openat/O_NOFOLLOW for
 * these operations.
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { pathInsideAllowedRoots } from "../guard/policy/bashtier.ts";
import { effectiveReadRoots, maskedReadPathReason, pathInsideReadRoots, pathInsideWriteRoots, type PolicyState } from "../guard/policy/effects.ts";
import { discoverWorkspaceRoots, normalizeRootList } from "../guard/policy/paths.ts";
import { makeIsProtectedPath } from "../guard/policy/protected.ts";

export function tryRealpath(p: string): string | null {
	try {
		return realpathSync(p);
	} catch (err: any) {
		if (err?.code === "ENOENT") return null;
		throw err;
	}
}

/**
 * Resolve the nearest existing ancestor of `p` through `realpathSync`, then
 * re-append the remaining segments. For an existing leaf, do not follow the
 * leaf itself (rename, rm, and symlink act on the link, not its target).
 */
export function realExistingPrefix(p: string): string {
	const abs = resolve(p);
	const parent = dirname(abs);
	if (parent !== abs) {
		const realParent = tryRealpath(parent);
		if (realParent !== null) return join(realParent, basename(abs));
	}
	const missing: string[] = [];
	let cur = abs;
	for (;;) {
		const real = tryRealpath(cur);
		if (real !== null) return missing.length === 0 ? real : join(real, ...missing.reverse());
		const next = dirname(cur);
		if (next === cur) return abs;
		missing.push(basename(cur));
		cur = next;
	}
}

export function rootSet(cwd: string, roots: readonly string[]): string[] {
	const entries = [...discoverWorkspaceRoots(cwd), ...normalizeRootList(roots, cwd, homedir())];
	return [...new Set(entries.flatMap((entry) => [entry, tryRealpath(entry)]).filter((v): v is string => v !== null))];
}

export function insideSet(p: string, set: readonly string[]): boolean {
	return set.length > 0 && pathInsideAllowedRoots(p, set[0], set);
}

export function readRefusal(lexical: string, policy: PolicyState | null, options?: { allowDangling?: boolean }): string | null {
	if (policy === null) return null;
	const real = options?.allowDangling ? (tryRealpath(lexical) ?? realExistingPrefix(lexical)) : realpathSync(lexical);
	if (maskedReadPathReason(real, policy.config) !== null) {
		return `${lexical} resolves to a secret-masked path (${real})`;
	}
	if (pathInsideReadRoots(lexical, policy.config) && !insideSet(real, rootSet(policy.cwd, effectiveReadRoots(policy.config)))) {
		return `${lexical} resolves outside cwd and every read root (${real})`;
	}
	return null;
}

type ProtectedMatcher = ReturnType<typeof makeIsProtectedPath>;
const protectedMatchersCache = new WeakMap<PolicyState["config"], { lexical: ProtectedMatcher; real: ProtectedMatcher }>();

function getProtectedMatchers(config: PolicyState["config"]): { lexical: ProtectedMatcher; real: ProtectedMatcher } {
	let cached = protectedMatchersCache.get(config);
	if (!cached) {
		const realCwd = tryRealpath(config.cwd) ?? config.cwd;
		const workspaceRoots = discoverWorkspaceRoots(config.cwd);
		cached = {
			lexical: makeIsProtectedPath(config, workspaceRoots),
			real: realCwd === config.cwd
				? makeIsProtectedPath(config, workspaceRoots)
				: makeIsProtectedPath({ ...config, cwd: realCwd }, discoverWorkspaceRoots(realCwd)),
		};
		protectedMatchersCache.set(config, cached);
	}
	return cached;
}

export function isProtectedLexicalOrReal(target: string, policy: PolicyState | null): boolean {
	if (policy === null) return false;
	const { lexical, real } = getProtectedMatchers(policy.config);
	return lexical(target) || real(target);
}

export function writeRefusal(lexical: string, policy: PolicyState | null): string | null {
	if (policy === null) return null;
	const realTarget = realExistingPrefix(lexical);
	if (isProtectedLexicalOrReal(realTarget, policy)) {
		return `${lexical} resolves to a protected path (${realTarget})`;
	}
	if (pathInsideWriteRoots(lexical, policy.config) && !insideSet(realTarget, rootSet(policy.cwd, policy.config.writeRoots))) {
		return `${lexical} resolves outside cwd and every write root (${realTarget})`;
	}
	return null;
}

export function isCwdOrAncestorOrRoot(p: string, cwd: string): boolean {
	const candidates = [resolve(p), tryRealpath(p)].filter((v): v is string => v !== null);
	const cwds = [resolve(cwd), tryRealpath(cwd)].filter((v): v is string => v !== null);
	for (const target of candidates) {
		if (target === parse(target).root) return true;
		for (const c of cwds) {
			if (target === c) return true;
			const prefix = target.endsWith("/") || target.endsWith("\\") ? target : `${target}/`;
			const cNorm = c.replace(/\\/g, "/");
			const pNorm = prefix.replace(/\\/g, "/");
			if (cNorm.startsWith(pNorm)) return true;
		}
	}
	return false;
}

export function pathExistsLstat(p: string): boolean {
	try {
		lstatSync(p);
		return true;
	} catch (err: any) {
		if (err?.code === "ENOENT") return false;
		throw err;
	}
}

/**
 * Walk a directory tree without following symlinks and return the first
 * protected nested entry name/path found at any depth, or null if clean.
 */
export function containsProtectedDescendant(root: string, policy: PolicyState | null): string | null {
	if (policy === null) return null;
	const nested = new Set<string>(makeIsProtectedPath(policy.config).nested);
	const stack: Array<{ dir: string; rel: string }> = [{ dir: root, rel: "" }];
	while (stack.length > 0) {
		const current = stack.pop()!;
		for (const entry of readdirSync(current.dir, { withFileTypes: true })) {
			const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
			if (nested.has(entry.name)) return rel;
			if (entry.isDirectory()) {
				stack.push({ dir: join(current.dir, entry.name), rel });
			}
		}
	}
	return null;
}
