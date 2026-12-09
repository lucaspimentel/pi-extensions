import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isWithin, pathAliases, sensitiveHostPaths } from "./host-paths.ts";
import { normalizeMatchPath } from "./paths.ts";

// The reserved-location list is kept from the retired sandbox so that grant validation does not loosen.
/** Sandbox mountpoints read-root binds must never shadow. */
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

interface FilteredReadRoots {
	/** Host paths safe to ro-bind 1:1. */
	mountable: string[];
	/** Roots rejected, with the reason (surfaced in the effective launch). */
	skipped: Array<{ root: string; reason: string }>;
}

/**
 * Filter candidate read roots down to what can safely be mounted read-only
 * 1:1. Skips reserved sandbox mountpoints, roots inside the workspace (already
 * covered by the workspace bind), and roots nested under a shallower kept
 * root. Resolves existing aliases before checking reserved and sensitive
 * locations. A root CONTAINING the workspace is kept: the workspace bind
 * that follows stays writable on top of it.
 */
function filterMountableReadRoots(
	roots: readonly unknown[],
	workspace: string,
	homePath: string = homedir(),
): FilteredReadRoots {
	const excluded = sensitiveHostPaths(homePath);
	const mountable: string[] = [];
	const skipped: Array<{ root: string; reason: string }> = [];
	const seen = new Set<string>();
	const candidates: string[] = [];
	for (const raw of roots) {
		if (typeof raw !== "string") continue;
		const root = raw.trim();
		if (!root.startsWith("/")) {
			if (raw.length > 0) skipped.push({ root: raw, reason: "not an absolute path" });
			continue;
		}
		const aliases = pathAliases(root);
		const normalized = aliases[aliases.length - 1];
		if (aliases.some((alias) => excluded.some((p) => isWithin(alias, p)))) {
			skipped.push({ root: raw, reason: "sensitive host location is never mounted" });
			continue;
		}
		if (normalized === "/") {
			skipped.push({ root: raw, reason: "a bare / would shadow everything" });
			continue;
		}
		candidates.push(normalized);
	}
	candidates.sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
	for (const root of candidates) {
		if (seen.has(root)) continue;
		seen.add(root);
		const reserved = RESERVED_MOUNTPOINTS.find((m) => root === m || root.startsWith(`${m}/`));
		if (reserved !== undefined) {
			skipped.push({ root, reason: `reserved sandbox mount (${reserved})` });
			continue;
		}
		if (root === workspace || root.startsWith(`${workspace}/`)) {
			skipped.push({ root, reason: "covered by the workspace" });
			continue;
		}
		const covering = mountable.find((kept) => root.startsWith(`${kept}/`));
		// Note: a root containing the workspace is KEPT; the covering check
		// only skips roots nested under an already-kept root.
		if (covering !== undefined) {
			skipped.push({ root, reason: `covered by ${covering}` });
			continue;
		}
		mountable.push(root);
	}
	return { mountable, skipped };
}

/** Validate real directory mounts, including ancestors of hard exclusions. */
export function validateReadGrant(candidate: string, workspace: string, home = homedir()): string {
	const root = realpathSync(candidate);
	if (!statSync(root).isDirectory()) throw new Error("Read grants must be directories");
	const overlaps = sensitiveHostPaths(home).some((p) => isWithin(root, p) || isWithin(p, root));
	if (overlaps) throw new Error("Read grant overlaps a hard-excluded credential/runtime path");
	const result = filterMountableReadRoots([root], workspace, home);
	if (!result.mountable.includes(root)) throw new Error(result.skipped[0]?.reason ?? "Read grant cannot be mounted");
	return root;
}

/**
 * Validate an EDITED persistent read-root save: the canonicalized root must
 * pass the existing grant validation and cover the request path that caused
 * the prompt (an unrelated root is invalid). Returns the canonical root.
 * Mount/exclusion policy is unchanged; this adds request coverage around
 * validateReadGrant, not a new scanning subsystem.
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
