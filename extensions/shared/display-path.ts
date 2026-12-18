/**
 * Path shortening for human-readable text: an approval dialog prints the path
 * guard checks without spending its whole line budget on a workspace prefix.
 * Only one base ever applies, so a line never mixes forms.
 */
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

const WINDOWS = process.platform === "win32";
const TRAILING_SEPARATORS = WINDOWS ? /[\\/]+$/ : /\/+$/;
const SEPARATOR_AT = WINDOWS ? /^[\\/]/ : /^\//;
const DRIVE_ROOT = /^[A-Za-z]:$/;

/** Shorten `path` against one base, or undefined when the base does not apply. */
function shorten(path: string, base: string, prefix: "." | "~"): string | undefined {
	const root = base.replace(TRAILING_SEPARATORS, "");
	// A filesystem root (`/`, or a drive root such as `C:\` on Windows) has
	// nothing to strip: shortening against it would rewrite every path on it.
	if (!root || (WINDOWS && DRIVE_ROOT.test(root))) return undefined;
	if (path === root) return prefix;
	if (!path.startsWith(root)) return undefined;
	return SEPARATOR_AT.test(path.slice(root.length)) ? prefix + path.slice(root.length) : undefined;
}

/**
 * `./x` for a path inside the cwd (the cwd itself is `.`), else `~/x` for a
 * path inside the home directory (home itself is `~`), else the path as given.
 *
 * Plain prefix comparison, no realpath and no case folding: a path that does
 * not share the raw prefix (a resolved path against an unresolved cwd, or a
 * prefix differing only in case on a case-insensitive filesystem) stays
 * absolute by design.
 */
export function displayPath(path: string, cwd: string): string {
	return shorten(path, cwd, ".") ?? shorten(path, homedir(), "~") ?? path;
}

/**
 * Relative path from `base` to `target` when `target` is strictly inside
 * `base` (non-empty, non-escaping, non-absolute), or `undefined` otherwise.
 */
export function relativeInside(base: string, target: string): string | undefined {
	const rel = relative(base, target);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || (sep !== "/" && rel.startsWith("../")) || isAbsolute(rel)) {
		return undefined;
	}
	return rel;
}
