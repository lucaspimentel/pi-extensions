/**
 * Protected-path predicate, shared by the decision core, index.ts, and the
 * tests. A path is protected when either holds relative to any workspace root:
 *   - its first component relative to a workspace root is in PROTECTED_TOP_LEVEL
 *     (from policy/names.ts) or in guard.json `protectedPaths`, or
 *   - any deeper component is in PROTECTED_NESTED_NAMES (nested repos,
 *     submodules, instruction files, direnv scripts).
 * The whole .git tree is protected: ".git" is both a top-level name and a
 * nested name. Absolute and cwd-relative paths are both handled.
 *
 * Pure string logic; no filesystem access.
 */

import {
	PROTECTED_NESTED_NAMES,
	PROTECTED_TOP_LEVEL,
} from "./names.ts";
import { normalizeMatchPath } from "./paths.ts";
import type { ResolvedGuardConfig } from "./config.ts";

export interface ProtectedPathPredicate {
	(path: string): boolean;
	/** The top-level names the predicate checks (built-ins plus config extras). */
	topLevel: readonly string[];
	/** The nested names the predicate checks below the top level. */
	nested: readonly string[];
}

/**
 * Build the predicate for a resolved config and optional workspace roots
 * (defaults to `[config.cwd]`). Relative paths resolve against `config.cwd`;
 * absolute paths are checked against every workspace root.
 */
export function makeIsProtectedPath(
	config: ResolvedGuardConfig,
	workspaceRoots: readonly string[] = [config.cwd],
): ProtectedPathPredicate {
	const topLevel = new Set<string>([...PROTECTED_TOP_LEVEL, ...config.protectedPaths]);
	const nested = new Set<string>(PROTECTED_NESTED_NAMES);
	const normalizedRoots = workspaceRoots.map((r) => normalizeMatchPath(r, config.cwd));
	if (normalizedRoots.length === 0) normalizedRoots.push(normalizeMatchPath(config.cwd, config.cwd));

	const isRelProtected = (rel: string): boolean => {
		const trimmedRel = rel.replace(/\/+$/, "");
		if (!trimmedRel) return false;
		const parts = trimmedRel.split("/").filter((p) => p.length > 0);
		if (parts.length === 0) return false;
		if (topLevel.has(parts[0])) return true;
		for (let i = 1; i < parts.length; i++) {
			if (nested.has(parts[i])) return true;
		}
		return false;
	};

	const isWinPath = (p: string): boolean => /^[A-Za-z]:\//.test(p) || p.startsWith("//");

	const predicate = (path: string): boolean => {
		const raw = (path ?? "").trim();
		if (!raw) return false;
		const abs = normalizeMatchPath(raw, config.cwd);
		const caseInsensitive = isWinPath(abs);
		const absComp = caseInsensitive ? abs.toLowerCase() : abs;
		let matchedRoot = false;
		for (const rootNorm of normalizedRoots) {
			const rootComp = (caseInsensitive || isWinPath(rootNorm)) ? rootNorm.toLowerCase() : rootNorm;
			const prefix = rootComp.endsWith("/") ? rootComp : `${rootComp}/`;
			if (absComp === rootComp || absComp.startsWith(prefix)) {
				matchedRoot = true;
				const rel = absComp === rootComp ? "" : abs.slice(prefix.length);
				if (isRelProtected(rel)) return true;
			}
		}
		if (!matchedRoot) {
			return isRelProtected(abs.replace(/^[A-Za-z]:\/+/, "").replace(/^\/+/, ""));
		}
		return false;
	};
	predicate.topLevel = [...topLevel];
	predicate.nested = [...nested];
	return predicate;
}
