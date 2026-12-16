/** Secret-mask and protected-name defaults and matchers. */

/** Secret-mask filename patterns (basename globs, `*` wildcard only). */
export const DEFAULT_MASK_PATTERNS: readonly string[] = [
	".env",
	".env.*",
	"*.pem",
	"*.key",
	"*.pfx",
	"*.p12",
	"*.keystore",
	"id_rsa*",
	"id_ecdsa*",
	"id_ed25519*",
	".netrc",
	".npmrc",
	".pypirc",
];

/** Filenames that never match the mask even when a pattern would hit. */
export const DEFAULT_MASK_EXCEPTIONS: readonly string[] = [
	".env.example",
	".env.sample",
	".env.template",
];

/**
 * Top-level workspace entries protected from direct file writes (when they
 * exist). The entire .git directory is protected: git writes go through
 * bash or git_write.
 */
export const PROTECTED_TOP_LEVEL: readonly string[] = [
	".git",
	".pi",
	".claude",
	".agents",
	".vscode",
	".idea",
	".envrc",
	"AGENTS.md",
	"CLAUDE.md",
	"skills",
];

/**
 * Protected names anywhere below the workspace top level
 * (nested repos, submodules, instruction files, direnv scripts).
 */
export const PROTECTED_NESTED_NAMES: readonly string[] = [
	"AGENTS.md",
	"CLAUDE.md",
	".envrc",
	".git",
];

const CASE_INSENSITIVE_PLATFORM = process.platform === "win32" || process.platform === "darwin";
const patternRegexCache = new Map<string, RegExp>();

/** Match a filename against a mask pattern: `*` is a wildcard, everything else literal. */
export function nameMatchesPattern(pattern: string, name: string, caseInsensitive: boolean = CASE_INSENSITIVE_PLATFORM): boolean {
	const key = `${caseInsensitive ? "i" : "s"}:${pattern}`;
	let re = patternRegexCache.get(key);
	if (!re) {
		const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		re = new RegExp(`^${pattern.split("*").map(escape).join("[^/]*")}$`, caseInsensitive ? "i" : "");
		patternRegexCache.set(key, re);
	}
	return re.test(name);
}

/** True when the filename matches the secret mask. */
export function isMaskedName(
	name: string,
	patterns: readonly string[] = DEFAULT_MASK_PATTERNS,
	exceptions: readonly string[] = DEFAULT_MASK_EXCEPTIONS,
	caseInsensitive: boolean = CASE_INSENSITIVE_PLATFORM,
): boolean {
	if (caseInsensitive) {
		const lower = name.toLowerCase();
		if (exceptions.some((e) => e.toLowerCase() === lower)) return false;
	} else if (exceptions.includes(name)) {
		return false;
	}
	return patterns.some((p) => nameMatchesPattern(p, name, caseInsensitive));
}
