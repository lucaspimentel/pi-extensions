import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { isWithin, sensitiveHostPaths } from "./host-paths.ts";
import { normalizeMatchPath } from "./paths.ts";

/** System roots that read-grant validation never allows. */
const RESERVED_MOUNTPOINTS = [
	"/usr",
	"/bin",
	"/lib",
	"/lib64",
	"/sbin",
	"/proc",
	"/dev",
	"/tmp",
	"/etc",
	"/run",
	"/.guard",
];

/** Validate a read-grant directory against sensitive paths, reserved roots, and the workspace. */
export function validateReadGrant(candidate: string, workspace: string, home = homedir()): string {
	const root = realpathSync(candidate);
	if (!statSync(root).isDirectory()) throw new Error("Read grants must be directories");
	if (root === "/") throw new Error("a bare / would shadow everything");
	const overlaps = sensitiveHostPaths(home).some((p) => isWithin(root, p) || isWithin(p, root));
	if (overlaps) throw new Error("Read grant overlaps a hard-excluded credential/runtime path");
	const reserved = RESERVED_MOUNTPOINTS.find((m) => root === m || root.startsWith(`${m}/`));
	if (reserved !== undefined) throw new Error(`reserved sandbox mount (${reserved})`);
	if (root === workspace || root.startsWith(`${workspace}/`)) throw new Error("covered by the workspace");
	return root;
}

/**
 * Validate an edited persistent read-root save: the canonicalized root must
 * pass grant validation and cover the request path that caused the prompt.
 */
export function validateReadRootSave(rootInput: string, requestPath: string, workspace: string, home = homedir()): string {
	const root = validateReadGrant(rootInput, workspace, home);
	const target = normalizeMatchPath(requestPath, workspace, { home });
	let resolvedTarget = target;
	try { resolvedTarget = realpathSync(target); } catch { /* missing targets are contained by spelling */ }
	if (!isWithin(target, root) && !isWithin(resolvedTarget, root)) {
		throw new Error(`The edited read root does not cover the requested path (${target})`);
	}
	return root;
}

/**
 * Suggest the covering directory for an outside-root read target: the
 * nearest existing directory of the target (walk up until a real directory
 * is found). Purely path + fs probing; no writes.
 */
export function readGrantSuggestion(path: string, cwd: string): string {
	const resolved = normalizeMatchPath(path, cwd);
	try { if (statSync(resolved).isDirectory()) return resolved; } catch { /* missing targets use a covering parent */ }
	let dir = dirname(resolved);
	for (let i = 0; i < 32; i++) {
		try {
			if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
		} catch {
			// Unreadable entry: keep walking up.
		}
		const parent = dirname(dir);
		if (parent === dir) return dir;
		dir = parent;
	}
	return dir;
}

export interface SkillCommandLike {
	source?: unknown;
	sourceInfo?: { path?: unknown } | null;
}

function isSafeSkillRoot(dir: string, sensitive: readonly string[], home: string): boolean {
	if (dir === "/" || /^[A-Za-z]:\/?$/.test(dir) || dir === home) return false;
	// One-direction check: skills live under ~/.pi/agent (a sensitive path), so only roots that enclose a sensitive path are rejected.
	return !sensitive.some((p) => isWithin(p, dir));
}

/**
 * Derive read roots from loaded Pi skill commands. Returns deduplicated
 * resolved directory paths (plus realpath targets when resolvable) for
 * entries with `source === "skill"` and an absolute file path, rejecting
 * broad roots that would expose home or sensitive host paths.
 */
export function discoverSkillReadRoots(commands: readonly SkillCommandLike[] | undefined): string[] {
	if (!Array.isArray(commands)) return [];
	let home: string | null = null;
	let sensitive: readonly string[] | null = null;
	const roots = new Set<string>();
	for (const cmd of commands) {
		if (cmd?.source !== "skill") continue;
		const info = cmd.sourceInfo;
		if (!info || typeof info.path !== "string") continue;
		const pathStr = info.path.trim();
		if (!pathStr || !isAbsolute(pathStr)) continue;
		const lexical = resolve(dirname(pathStr));
		if (roots.has(lexical)) continue;
		if (sensitive === null) {
			home = resolve(homedir());
			sensitive = sensitiveHostPaths(home);
		}
		if (!isSafeSkillRoot(lexical, sensitive, home!)) continue;
		roots.add(lexical);
		try {
			const real = realpathSync(lexical);
			if (!roots.has(real) && isSafeSkillRoot(real, sensitive, home!)) roots.add(real);
		} catch {
			// Ignore missing or unreadable targets so startup never breaks.
		}
	}
	return [...roots];
}
