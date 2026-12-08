/**
 * git-read argument validation.
 *
 * Implements the "Argument validation", "Allowlists", and "Command
 * construction" sections of docs/git-read-design.md: per-subcommand flag
 * allowlists, `--` splitting into revs/paths, rev and path validators
 * (safe-union rule), and final argv construction.
 *
 * This module is pure (no pi imports) so the argv layout can be unit-tested
 * directly; spawn.ts consumes `ValidInvocation.argv` as a cross-step contract.
 *
 * Final argv layouts emitted here (spawn.ts is a pure exec layer):
 *   diff/log/show: [...GLOBAL_OPTIONS, <sub>, ...DIFF_LOG_SHOW_OPTIONS, ...args]
 *   status:        [...GLOBAL_OPTIONS, "status", "--porcelain", ...statusFlags]
 *   rev-list/etc:  [...GLOBAL_OPTIONS, <sub>, ...args]
 */

export const SUBCOMMANDS = [
	"diff",
	"log",
	"show",
	"status",
	"rev-parse",
	"ls-files",
	"remote",
	"config",
	"rev-list",
	"worktree",
	"branch",
	"merge-base",
	"tag",
] as const;

export type GitSubcommand = (typeof SUBCOMMANDS)[number];
type CoreSubcommand = "diff" | "log" | "show" | "status" | "rev-list";

export const REMOTE_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const CONFIG_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\.[^\s\u0000-\u001F]+)?$/;
const ALLOWED_SORT_KEYS = new Set([
	"refname",
	"committerdate",
	"creatordate",
	"authordate",
	"taggerdate",
	"version:refname",
	"objectname",
	"upstream",
]);

/**
 * Injected global options, prepended for every subcommand (never
 * user-suppliable). The `-c` overrides neutralize repository config that
 * would otherwise execute helpers (`core.fsmonitor`) or display signatures
 * (`log.showSignature`, `format.pretty`), which runs `gpg.program`.
 */
export const GLOBAL_OPTIONS = [
	"--no-pager",
	"--no-optional-locks",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.untrackedCache=false",
	"-c",
	"log.showSignature=false",
	"-c",
	"format.pretty=medium",
] as const;

/** Injected immediately after the subcommand for diff/log/show only. */
export const DIFF_LOG_SHOW_OPTIONS = ["--no-ext-diff", "--no-textconv"] as const;

/** Upper bound for `-U<n>` / `--unified=<n>` (range 0..UNIFIED_MAX). */
export const UNIFIED_MAX = 64;

/**
 * Upper bound for every count form: `-n <n>`, `-n<n>`, `-<n>`, and
 * `--max-count=<n>` (range 1..MAX_COUNT_MAX).
 */
export const MAX_COUNT_MAX = 10000;

/** Hardcoded flag appended to status; --porcelain is never user-suppliable. */
const STATUS_PORCELAIN = "--porcelain";

const BOOLEAN_FLAGS: Record<CoreSubcommand, ReadonlySet<string>> = {
	diff: new Set([
		"--stat",
		"--shortstat",
		"--numstat",
		"--name-only",
		"--name-status",
		"--cached",
		"--staged",
		"--check",
		"-w",
		"--ignore-all-space",
	]),
	log: new Set(["-p", "--oneline", "--stat", "--no-merges", "--first-parent", "--decorate"]),
	show: new Set(["--stat", "--no-patch", "-s", "--oneline", "-p", "--patch"]),
	status: new Set(["--short", "--branch"]),
	"rev-list": new Set([
		"--count",
		"--left-right",
		"--first-parent",
		"--no-merges",
		"--merges",
		"--reverse",
		"--all",
		"--branches",
		"--tags",
		"--remotes",
	]),
};

/** Human-readable value-flag forms, listed in unknown-flag rejections. */
const VALUE_FLAG_FORMS: Record<CoreSubcommand, string> = {
	diff: "-U<n>, --unified=<n>",
	log:
		"-n <n>, -n<n>, -<n>, --max-count=<n>, --format=<format>, --pretty=<format>, " +
		"--date=<date>, --author=<pattern>",
	show:
		"-U<n>, --unified=<n>, -n <n>, -n<n>, -<n>, --max-count=<n>, " +
		"--format=<format>, --pretty=<format>, --date=<date>",
	status: "none",
	"rev-list": "-n <n>, -n<n>, -<n>, --max-count=<n>",
};

/**
 * Preset names accepted for `--format=`/`--pretty=`; git resolves these
 * before it parses a custom format string.
 */
export const PRETTY_PRESETS = new Set(["oneline", "short", "medium", "full", "fuller", "email", "raw"]);

/**
 * The only `%` sequences a custom format string may contain, written as the
 * exact text of the sequence: two characters for the commit-field codes
 * (`%H`, `%%`), three for the author, committer, and reflog families (`%an`,
 * `%gd`). This set is the source of truth for the format allowlist: git
 * prints an unknown specifier literally instead of failing, so the tool has
 * to reject the unsupported ones itself. `%G?`/`%GG`/`%GS`/`%GK`/`%GF`/`%GP`/
 * `%GT` are absent because each of them runs signature verification, which
 * executes the repository-configurable `gpg.program`, the same path that
 * keeps `--show-signature` off the allowlist; `%x`, `%C`, `%w(`, `%<(` and
 * `%>(` are absent because they emit raw bytes, colors, or padding.
 */
export const FORMAT_SPECIFIERS = new Set([
	"%%",
	"%H",
	"%h",
	"%T",
	"%t",
	"%P",
	"%p",
	"%s",
	"%f",
	"%b",
	"%B",
	"%n",
	"%d",
	"%D",
	"%m",
	"%N",
	"%e",
	"%an",
	"%aN",
	"%ae",
	"%aE",
	"%al",
	"%aL",
	"%ad",
	"%aD",
	"%ar",
	"%at",
	"%ai",
	"%aI",
	"%as",
	"%cn",
	"%cN",
	"%ce",
	"%cE",
	"%cl",
	"%cL",
	"%cd",
	"%cD",
	"%cr",
	"%ct",
	"%ci",
	"%cI",
	"%cs",
	"%gd",
	"%gD",
	"%gs",
	"%gN",
	"%gE",
	"%gn",
	"%ge",
]);

/** `--date=` values git accepts; the free-form `format:` forms are excluded. */
export const DATE_FORMATS = new Set([
	"default",
	"relative",
	"local",
	"iso8601",
	"iso",
	"iso8601-strict",
	"iso-strict",
	"rfc2822",
	"rfc",
	"short",
	"raw",
	"unix",
	"human",
]);

/**
 * Untyped raw tool input, before schema-level narrowing. `subcommand` is
 * optional because some models bundle the subcommand into `args` instead of
 * using the dedicated property.
 */
export interface RawInvocation {
	subcommand?: string;
	args?: string[];
}

/**
 * Normalizes raw tool input into a typed subcommand plus the remaining args.
 * When `subcommand` is absent, args[0] is promoted if it names an allowlisted
 * subcommand (the observed fallback pattern: `{args: ["status", "--short"]}`).
 * Returns a rejection naming the allowed set otherwise; unknown explicit
 * subcommands are also rejected here, before per-flag validation.
 */
export function normalizeInvocation(raw: RawInvocation): { ok: true; subcommand: GitSubcommand; args: string[] } | InvalidInvocation {
	const args = [...(raw.args ?? [])];
	let subcommand = raw.subcommand;
	if (subcommand === undefined || subcommand === "") {
		const first = args[0];
		if (first !== undefined && (SUBCOMMANDS as readonly string[]).includes(first)) {
			subcommand = first;
			args.shift();
		} else {
			return {
				ok: false,
				reason: `missing 'subcommand'; pass subcommand ('${SUBCOMMANDS.join("' | '")}') and put revs, flags, and pathspecs in args`,
			};
		}
	}
	if (!(SUBCOMMANDS as readonly string[]).includes(subcommand)) {
		return { ok: false, reason: `unknown subcommand '${subcommand}'; allowed: ${SUBCOMMANDS.join(", ")}` };
	}
	return { ok: true, subcommand: subcommand as GitSubcommand, args };
}

function allowedFlagsText(subcommand: CoreSubcommand): string {
	return [...BOOLEAN_FLAGS[subcommand], VALUE_FLAG_FORMS[subcommand]].join(", ");
}

/** Whitespace and control characters are rejected in both revs and paths. */
const CONTROL_RE = /[\s\u0000-\u001F\u007F]/;

/**
 * Rev tokens: non-empty, not starting with `-`, no whitespace or control
 * characters. Everything else is allowed: `..`, `...`, `~`, `^`, `rev:path`
 * forms resolve inside the object database, which is repo-scoped.
 */
export function isValidRev(token: string): boolean {
	return token.length > 0 && !token.startsWith("-") && !CONTROL_RE.test(token);
}

/** True if any `/`-separated segment is exactly `..` (parent-directory escape). */
function hasDotDotSegment(token: string): boolean {
	return token.split("/").some((segment) => segment === "..");
}

/**
 * Path tokens: non-empty, not starting with `-`, no backslash separators, not
 * absolute, no `..` path segment, no whitespace or control characters (strict
 * allowlist; whitespace also makes rev/path classification ambiguous).
 * Glob characters (`*`, `?`) are unrestricted; matching is repo-scoped.
 */
export function isValidPath(token: string): boolean {
	if (token.length === 0 || token.startsWith("-") || token.startsWith("/")) return false;
	if (token.includes("\\")) return false;
	if (CONTROL_RE.test(token)) return false;
	return !hasDotDotSegment(token);
}

/**
 * True for a range token with an omitted endpoint: `..X`, `...X`, `X..`,
 * `X...`, and the bare `..` / `...` forms. `A..B` / `A...B` with both
 * endpoints spelled out are not dangling. `rev:path` tokens whose path part
 * contains a `..` segment are already rejected by `isSafeUnion`, so a
 * leading/trailing `..` here always means a range, never a path component.
 */
function isDanglingRange(token: string): boolean {
	return token.startsWith("..") || token.endsWith("..");
}

/**
 * Safe-union rule for tokens before `--`: a token is accepted if it passes
 * either validator. Tokens that pass the rev validator but carry
 * path-dangerous constructs (absolute, backslash, `..` segment) are rejected:
 * git would fall back to treating them as pathspecs, which could escape the
 * worktree. `main..next` has no `..` segment and stays accepted.
 */
function isSafeUnion(token: string): boolean {
	if (!isValidRev(token) && !isValidPath(token)) return false;
	if (token.includes("\\") || token.startsWith("/") || hasDotDotSegment(token)) return false;
	return true;
}

/**
 * Returns an error message when `raw` is not an integer within [min, max],
 * or null when the value is acceptable.
 */
function checkIntFlag(flag: string, raw: string, min: number, max: number): string | null {
	if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
		return `flag ${flag} requires an integer between ${min} and ${max}, got '${raw}'`;
	}
	return null;
}

/**
 * C0 control characters and DEL. Unlike CONTROL_RE this does not reject
 * whitespace: spaces are legitimate inside format strings and author patterns.
 */
export const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

/**
 * Returns the first `%` sequence in `value` that is not allowlisted, or null
 * when every one of them is. Scanning consumes each accepted code, longest
 * match first, so an escaped percent (`%%G?`) ends at the literal `G?`
 * instead of re-examining it as a specifier.
 */
function unsupportedFormatSpecifier(value: string): string | null {
	let index = 0;
	while (index < value.length) {
		if (value[index] !== "%") {
			index += 1;
			continue;
		}
		// Longest match first: the author/committer/reflog codes are three
		// characters (`%an`, `%gd`), the rest are two (`%H`, `%%`).
		const three = value.slice(index, index + 3);
		if (three.length === 3 && FORMAT_SPECIFIERS.has(three)) {
			index += 3;
			continue;
		}
		const two = value.slice(index, index + 2);
		if (FORMAT_SPECIFIERS.has(two)) {
			index += 2;
			continue;
		}
		return nameFormatSpecifier(value, index);
	}
	return null;
}

/**
 * Names a rejected sequence for an error message: the three-character
 * signature forms in full (`%G?`), otherwise the two-character code (a
 * trailing `%` stays a bare `%`).
 */
function nameFormatSpecifier(value: string, index: number): string {
	const signature = value.slice(index, index + 3);
	if (isSignatureSpecifier(signature)) return signature;
	return value.slice(index, index + 2);
}

/** True for the `%G` family, the specifiers that run signature verification. */
function isSignatureSpecifier(sequence: string): boolean {
	return /^%G[?GSKFPT]$/.test(sequence);
}

/**
 * Validates a `--format=`/`--pretty=` value: an exact preset name, or a
 * format string whose every `%` is allowlisted. A `%`-free value that is not
 * a preset is rejected here: git resolves such a value as a format name and
 * then as a `pretty.<name>` config alias, which is prefix-matched and may
 * itself contain any specifier, including the `%G` family.
 */
function checkFormatValue(flag: string, raw: string): string | null {
	const textError = checkTextValue(flag, raw);
	if (textError !== null) return textError;
	if (raw.startsWith("format:") || raw.startsWith("tformat:")) {
		const prefix = raw.startsWith("tformat:") ? "tformat:" : "format:";
		return `flag ${flag} does not accept a '${prefix}' prefix; pass the format string directly, e.g. ${flag}=%H`;
	}
	if (PRETTY_PRESETS.has(raw)) return null;
	if (!raw.includes("%")) {
		return (
			`flag ${flag} requires an exact preset name (${[...PRETTY_PRESETS].join(", ")}) or a format ` +
			`string containing %; '${raw}' is neither`
		);
	}
	const unsupported = unsupportedFormatSpecifier(raw);
	if (unsupported === null) return null;
	const reason = isSignatureSpecifier(unsupported)
		? "signature specifiers run an external program"
		: "it is not on the format allowlist";
	return (
		`unknown format specifier '${unsupported}' in ${flag}: ${reason}; ` +
		`use commit fields like %H %h %s %an %ad %aI`
	);
}

/**
 * Rejects an empty value and one carrying control characters, returning the
 * error or null.
 */
function checkTextValue(flag: string, raw: string): string | null {
	if (raw.length === 0) return `flag ${flag} requires a value`;
	if (CONTROL_CHARS_RE.test(raw)) return `flag ${flag} value contains control characters`;
	return null;
}

/** Validates a `--date=` value against the closed enum. */
function checkDateValue(flag: string, raw: string): string | null {
	if (raw.length === 0) return `flag ${flag} requires a value`;
	if (!DATE_FORMATS.has(raw)) {
		return `flag ${flag} requires one of ${[...DATE_FORMATS].join(", ")}, got '${raw}'`;
	}
	return null;
}

export interface ValidInvocation {
	ok: true;
	/**
	 * Full argv for the child: global options, subcommand, injected
	 * post-subcommand flags (--no-ext-diff/--no-textconv for diff/log/show,
	 * --porcelain for status), then validated user args in input order
	 * (including a literal `--` separator when the caller supplied one).
	 */
	argv: string[];
}

export interface InvalidInvocation {
	ok: false;
	reason: string;
}

export function validateInvocation(
	subcommand: GitSubcommand,
	args: readonly string[],
): ValidInvocation | InvalidInvocation {
	if (!(SUBCOMMANDS as readonly string[]).includes(subcommand)) {
		return {
			ok: false,
			reason: `unknown subcommand '${subcommand}'; allowed: ${SUBCOMMANDS.join(", ")}`,
		};
	}

	if (subcommand === "status") {
		// Flags only: status takes no revs or pathspecs here. --porcelain stays
		// hardcoded and is rejected if supplied (it is never user-suppliable).
		const flags: string[] = [];
		for (const token of args) {
			if (token === undefined) break;
			if (!BOOLEAN_FLAGS.status.has(token)) {
				return {
					ok: false,
					reason: `unknown argument '${token}' for git status; allowed flags: ${allowedFlagsText("status")}`,
				};
			}
			flags.push(token);
		}
		return { ok: true, argv: [...GLOBAL_OPTIONS, "status", STATUS_PORCELAIN, ...flags] };
	}

	if (subcommand === "config") return validateConfig(args);
	if (
		subcommand === "rev-parse" ||
		subcommand === "ls-files" ||
		subcommand === "merge-base" ||
		subcommand === "worktree" ||
		subcommand === "remote" ||
		subcommand === "branch" ||
		subcommand === "tag"
	) {
		return validateSimple(subcommand, args);
	}

	const validated: string[] = [];
	let pastSeparator = false;
	// diff-only guard state: git diff parses its pre-`--` arguments as range
	// endpoints and cannot accept a dangling range (`main...`, `..main`) next
	// to another rev or pathspec; it exits with a usage error (code 129). git
	// log and show accept the same combination, so the guard applies to diff
	// only.
	let danglingRange: string | null = null;
	let revCount = 0;

	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (token === undefined) break;

		if (!pastSeparator && token === "--") {
			pastSeparator = true;
			validated.push(token);
			continue;
		}

		if (!pastSeparator && token.startsWith("-")) {
			const handled = handleFlag(subcommand, token, args, i);
			if (handled.error !== null) return { ok: false, reason: handled.error };
			validated.push(...handled.tokens);
			i += handled.consumed;
			continue;
		}

		if (pastSeparator) {
			if (!isValidPath(token)) {
				return { ok: false, reason: `invalid argument '${token}': not a valid pathspec` };
			}
		} else if (!isSafeUnion(token)) {
			return { ok: false, reason: `invalid argument '${token}': not a valid rev or pathspec` };
		}

		if (!pastSeparator && subcommand === "diff") {
			if ((isDanglingRange(token) || danglingRange !== null) && revCount > 0) {
				const offender = isDanglingRange(token) ? token : (danglingRange ?? token);
				return {
					ok: false,
					reason:
						`invalid argument '${offender}': a diff range with an omitted endpoint ` +
						`(like 'main...' or '..main') cannot be combined with another rev or ` +
						`pathspec; spell out both endpoints, e.g. 'main...HEAD'`,
					};
			}
			if (isDanglingRange(token)) danglingRange = token;
			revCount += 1;
		}

		validated.push(token);
	}

	const prefix = subcommand === "rev-list" ? [] : DIFF_LOG_SHOW_OPTIONS;
	return {
		ok: true,
		argv: [...GLOBAL_OPTIONS, subcommand, ...prefix, ...validated],
	};
}

function isBlockedConfigKey(key: string): boolean {
	const lower = key.toLowerCase();
	return lower.startsWith("credential.") || lower.endsWith(".extraheader");
}

const CONFIG_SCOPE_FLAGS = new Set(["--local", "--global", "--system"]);
const CONFIG_DISPLAY_FLAGS = new Set(["--show-origin", "--show-scope"]);

function validateConfig(args: readonly string[]): ValidInvocation | InvalidInvocation {
	const validated: string[] = [];
	let scope: string | undefined;
	const seenDisplay = new Set<string>();
	let index = 0;
	while (index < args.length) {
		const token = args[index]!;
		if (CONFIG_SCOPE_FLAGS.has(token)) {
			if (scope !== undefined) {
				return { ok: false, reason: `git config accepts at most one scope flag; got '${scope}' and '${token}'` };
			}
			scope = token;
			validated.push(token);
			index += 1;
			continue;
		}
		if (CONFIG_DISPLAY_FLAGS.has(token)) {
			if (seenDisplay.has(token)) {
				return { ok: false, reason: `duplicate git config flag '${token}'` };
			}
			seenDisplay.add(token);
			validated.push(token);
			index += 1;
			continue;
		}
		break;
	}
	const mode = args[index];
	if (mode === undefined) {
		return { ok: false, reason: "git config requires --list, --get <key>, --get-all <key>, or --get-regexp <pattern>" };
	}
	if (mode === "--list" || mode === "-l") {
		if (args.length > index + 1) {
			return { ok: false, reason: `unexpected argument '${args[index + 1]}' after git config ${mode}` };
		}
		return { ok: true, argv: [...GLOBAL_OPTIONS, "config", "--null", ...validated, mode] };
	}
	if (mode === "--get" || mode === "--get-all") {
		const key = args[index + 1];
		if (key === undefined || args.length > index + 2) {
			return { ok: false, reason: `git config ${mode} requires exactly one config key` };
		}
		if (!CONFIG_KEY_RE.test(key)) {
			return { ok: false, reason: `invalid config key '${key}'` };
		}
		if (isBlockedConfigKey(key)) {
			return { ok: false, reason: `config key '${key}' is blocked: credential keys are never returned` };
		}
		return { ok: true, argv: [...GLOBAL_OPTIONS, "config", ...validated, mode, key] };
	}
	if (mode === "--get-regexp") {
		const pattern = args[index + 1];
		if (pattern === undefined || args.length > index + 2) {
			return { ok: false, reason: "git config --get-regexp requires exactly one pattern" };
		}
		const err = checkTextValue("--get-regexp", pattern);
		if (err !== null) return { ok: false, reason: err };
		return { ok: true, argv: [...GLOBAL_OPTIONS, "config", "--null", ...validated, mode, pattern] };
	}
	return {
		ok: false,
		reason: `unsupported git config argument '${mode}'; allowed: [--local | --global | --system] [--show-origin] [--show-scope] (--list | -l | --get <key> | --get-all <key> | --get-regexp <pattern>)`,
	};
}

const REV_PARSE_FLAGS = new Set([
	"--show-toplevel",
	"--git-dir",
	"--git-common-dir",
	"--absolute-git-dir",
	"--is-inside-work-tree",
	"--is-bare-repository",
	"--show-prefix",
	"--show-cdup",
	"--abbrev-ref",
	"--symbolic-full-name",
	"--verify",
	"--quiet",
	"--short",
]);

const LS_FILES_FLAGS = new Set([
	"--cached",
	"--modified",
	"--others",
	"--deleted",
	"--exclude-standard",
	"--directory",
	"--stage",
	"--unmerged",
	"--full-name",
	"--error-unmatch",
]);

const MERGE_BASE_FLAGS = new Set(["--is-ancestor", "--fork-point", "--all", "--octopus", "--independent"]);

const BRANCH_LIST_FLAGS = new Set(["--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current"]);
const REV_ATTACHED_FLAGS = ["--merged", "--no-merged", "--contains", "--no-contains", "--points-at"];

function checkRevAttachedFlag(token: string): string | null | undefined {
	for (const flag of REV_ATTACHED_FLAGS) {
		if (token === flag) return null;
		if (token.startsWith(`${flag}=`)) {
			const rev = token.slice(flag.length + 1);
			return isValidRev(rev) ? null : `flag ${flag} requires a valid rev, got '${rev}'`;
		}
	}
	if (token.startsWith("--sort=")) {
		const raw = token.slice("--sort=".length);
		const key = raw.startsWith("-") ? raw.slice(1) : raw;
		return ALLOWED_SORT_KEYS.has(key) ? null : `flag --sort requires an allowlisted sort key, got '${raw}'`;
	}
	return undefined;
}

function validateSimple(
	subcommand: "rev-parse" | "ls-files" | "merge-base" | "worktree" | "remote" | "branch" | "tag",
	args: readonly string[],
): ValidInvocation | InvalidInvocation {
	if (subcommand === "worktree") {
		if (args[0] !== "list") {
			return { ok: false, reason: "git worktree only allows the 'list' sub-action" };
		}
		for (let i = 1; i < args.length; i++) {
			const token = args[i]!;
			if (token !== "--porcelain" && token !== "-v" && token !== "--verbose") {
				return { ok: false, reason: `unknown argument '${token}' for git worktree list` };
			}
		}
		return { ok: true, argv: [...GLOBAL_OPTIONS, "worktree", ...args] };
	}

	if (subcommand === "remote") {
		if (args.length === 0 || (args.length === 1 && (args[0] === "-v" || args[0] === "--verbose"))) {
			return { ok: true, argv: [...GLOBAL_OPTIONS, "remote", ...args] };
		}
		if (args[0] === "get-url") {
			let i = 1;
			while (i < args.length && (args[i] === "--push" || args[i] === "--all")) i += 1;
			const name = args[i];
			if (name !== undefined && i === args.length - 1 && REMOTE_NAME_RE.test(name)) {
				return { ok: true, argv: [...GLOBAL_OPTIONS, "remote", ...args] };
			}
		}
		return { ok: false, reason: "git remote only allows [], ['-v'|'--verbose'], or ['get-url', (--push|--all)*, <name>]" };
	}

	if (subcommand === "rev-parse") {
		for (const token of args) {
			if (token === "--") return { ok: false, reason: "git rev-parse does not allow '--'" };
			if (token.startsWith("-")) {
				if (REV_PARSE_FLAGS.has(token)) continue;
				if (token.startsWith("--short=")) {
					const err = checkIntFlag("--short", token.slice("--short=".length), 4, 40);
					if (err !== null) return { ok: false, reason: err };
					continue;
				}
				return { ok: false, reason: `unknown flag '${token}' for git rev-parse` };
			}
			if (!isValidRev(token)) return { ok: false, reason: `invalid argument '${token}' for git rev-parse` };
		}
		return { ok: true, argv: [...GLOBAL_OPTIONS, "rev-parse", ...args] };
	}

	if (subcommand === "ls-files") {
		let pastSeparator = false;
		for (const token of args) {
			if (!pastSeparator && token === "--") {
				pastSeparator = true;
				continue;
			}
			if (!pastSeparator && token.startsWith("-")) {
				if (!LS_FILES_FLAGS.has(token)) {
					return { ok: false, reason: `unknown flag '${token}' for git ls-files` };
				}
				continue;
			}
			if (!isValidPath(token)) {
				return { ok: false, reason: `invalid pathspec '${token}' for git ls-files` };
			}
		}
		return { ok: true, argv: [...GLOBAL_OPTIONS, "ls-files", ...args] };
	}

	if (subcommand === "merge-base") {
		let revCount = 0;
		for (const token of args) {
			if (token === "--") return { ok: false, reason: "git merge-base does not allow '--'" };
			if (token.startsWith("-")) {
				if (!MERGE_BASE_FLAGS.has(token)) {
					return { ok: false, reason: `unknown flag '${token}' for git merge-base` };
				}
				continue;
			}
			if (!isValidRev(token)) return { ok: false, reason: `invalid rev '${token}' for git merge-base` };
			revCount += 1;
		}
		if (revCount === 0) return { ok: false, reason: "git merge-base requires at least one rev" };
		return { ok: true, argv: [...GLOBAL_OPTIONS, "merge-base", ...args] };
	}

	// branch or tag (read-only forms only)
	const hasListFlag = args.includes("--list") || args.includes("-l");
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token.startsWith("-")) {
			const isAllowed = subcommand === "branch" ? BRANCH_LIST_FLAGS.has(token) : token === "-l" || token === "--list";
			if (isAllowed) continue;
			const attachedErr = checkRevAttachedFlag(token);
			if (attachedErr !== undefined) {
				if (attachedErr !== null) return { ok: false, reason: attachedErr };
				if (REV_ATTACHED_FLAGS.includes(token)) {
					const next = args[i + 1];
					if (next !== undefined && !next.startsWith("-")) {
						if (!isValidRev(next)) return { ok: false, reason: `flag ${token} requires a valid rev, got '${next}'` };
						i += 1;
					}
				}
				continue;
			}
			return { ok: false, reason: `unknown or mutating flag '${token}' for git ${subcommand}` };
		}
		if (!hasListFlag) {
			return { ok: false, reason: `git ${subcommand} pattern '${token}' requires --list or -l` };
		}
		if (!isValidRev(token)) {
			return { ok: false, reason: `invalid pattern '${token}' for git ${subcommand}` };
		}
	}
	return { ok: true, argv: [...GLOBAL_OPTIONS, subcommand, ...args] };
}

/** Redacts embedded credentials (https://user:token@host) in git output. */
export function redactUrlCredentials(text: string): string {
	return text.replace(/(https?:\/\/)[^\/\s@]+@/gi, "$1<redacted>@");
}

/**
 * Parses `git config --null` stdout, drops `credential.*` and `*.extraheader`
 * entries before rendering `key=value` lines, and redacts URL credentials.
 */
export function filterConfigNull(stdout: string, prefixFields = 0): string {
	const tokens = stdout.split("\0");
	const out: string[] = [];
	for (let i = 0; i + prefixFields < tokens.length; i += prefixFields + 1) {
		const entry = tokens[i + prefixFields]!;
		if (entry === "") continue;
		const nl = entry.indexOf("\n");
		const key = nl === -1 ? entry : entry.slice(0, nl);
		if (isBlockedConfigKey(key)) continue;
		const rendered = nl === -1 ? key : `${key}=${entry.slice(nl + 1)}`;
		const prefix = prefixFields > 0 ? tokens.slice(i, i + prefixFields) : [];
		out.push([...prefix, rendered].join("\t"));
	}
	return redactUrlCredentials(out.join("\n") + (out.length > 0 ? "\n" : ""));
}

export function gitReadStdoutTransform(
	subcommand: GitSubcommand,
	argv: readonly string[],
): ((stdout: string) => string) | undefined {
	if (subcommand === "config") {
		if (!argv.includes("--null")) return redactUrlCredentials;
		const prefixFields = Number(argv.includes("--show-scope")) + Number(argv.includes("--show-origin"));
		return (stdout: string) => filterConfigNull(stdout, prefixFields);
	}
	if (subcommand === "remote") return redactUrlCredentials;
	return undefined;
}

/**
 * Result of handling one flag token: the tokens to copy into the validated
 * argv (flag plus value token, verbatim), how many extra input tokens were
 * consumed, and a rejection reason or null.
 */
interface FlagHandling {
	tokens: string[];
	consumed: number;
	error: string | null;
}

/**
 * Handles one flag token at `index`. Exact separate-form matches (`-U`, `-n`,
 * `--date`, `--author`) are checked before attached-form matching so the exact
 * forms do not mis-parse, and each subcommand group is applied independently: diff
 * and show share the unified-context forms, log and show share the count,
 * format, and date forms, and author is log-only.
 */
function handleFlag(
	subcommand: CoreSubcommand,
	token: string,
	args: readonly string[],
	index: number,
): FlagHandling {
	const flags = BOOLEAN_FLAGS[subcommand];

	if (flags.has(token)) {
		return { tokens: [token], consumed: 0, error: null };
	}

	if (subcommand === "diff" || subcommand === "show") {
		if (token === "-U") {
			return consumeIntValue("-U", args, index, 0, UNIFIED_MAX);
		}
		const attached = /^-U(\d+)$/.exec(token);
		if (attached !== null) {
			return { tokens: [token], consumed: 0, error: checkIntFlag("-U", attached[1] ?? "", 0, UNIFIED_MAX) };
		}
		if (token.startsWith("--unified=")) {
			const raw = token.slice("--unified=".length);
			return { tokens: [token], consumed: 0, error: checkIntFlag("--unified", raw, 0, UNIFIED_MAX) };
		}
	}

	if (subcommand === "log" || subcommand === "show" || subcommand === "rev-list") {
		if (token === "-n") {
			return consumeIntValue("-n", args, index, 1, MAX_COUNT_MAX);
		}
		const attachedCount = /^-n(\d+)$/.exec(token);
		if (attachedCount !== null) {
			return { tokens: [token], consumed: 0, error: checkIntFlag("-n", attachedCount[1] ?? "", 1, MAX_COUNT_MAX) };
		}
		const shorthand = /^-(\d+)$/.exec(token);
		if (shorthand !== null) {
			return { tokens: [token], consumed: 0, error: checkIntFlag("-<n>", shorthand[1] ?? "", 1, MAX_COUNT_MAX) };
		}
		if (token.startsWith("--max-count=")) {
			const raw = token.slice("--max-count=".length);
			return { tokens: [token], consumed: 0, error: checkIntFlag("--max-count", raw, 1, MAX_COUNT_MAX) };
		}
	}

	if (subcommand === "log" || subcommand === "show") {
		if (token === "--format" || token === "--pretty") {
			// git rejects a bare --format outright and treats a bare --pretty as
			// --pretty=medium, which would reinterpret the next token as a rev.
			return { tokens: [], consumed: 0, error: `flag ${token} requires the attached form, e.g. ${token}=%H` };
		}
		const attachedFormat = handleAttachedValue(token, "--format", checkFormatValue);
		if (attachedFormat !== null) return attachedFormat;
		const attachedPretty = handleAttachedValue(token, "--pretty", checkFormatValue);
		if (attachedPretty !== null) return attachedPretty;
		if (token === "--date") {
			return consumeValue("--date", args, index, checkDateValue);
		}
		const attachedDate = handleAttachedValue(token, "--date", checkDateValue);
		if (attachedDate !== null) return attachedDate;
	}

	if (subcommand === "log") {
		// --author is free text that git matches as a regular expression, so only
		// emptiness and control characters are rejected.
		if (token === "--author") {
			return consumeValue("--author", args, index, checkTextValue);
		}
		const attachedAuthor = handleAttachedValue(token, "--author", checkTextValue);
		if (attachedAuthor !== null) return attachedAuthor;
	}

	return {
		tokens: [],
		consumed: 0,
		error: `unknown flag '${token}' for git ${subcommand}; allowed flags: ${allowedFlagsText(subcommand)}`,
	};
}

/**
 * Consumes the token after a separate-form value flag (`--date iso`,
 * `--author Jane`) and validates it with `check`. The next token is consumed
 * even when it is not a valid value (e.g. `--date --stat`), so the error names
 * the rejected value instead of misparsing it as the next flag.
 */
function consumeValue(
	flag: string,
	args: readonly string[],
	index: number,
	check: (flag: string, raw: string) => string | null,
): FlagHandling {
	const value = args[index + 1];
	if (value === undefined) {
		return { tokens: [], consumed: 0, error: `flag ${flag} requires a value` };
	}
	return { tokens: [flag, value], consumed: 1, error: check(flag, value) };
}

/**
 * Handles an attached `--<flag>=<value>` token, returning null when the token
 * is not that flag. `check` validates the value and reports the flag spelling
 * it is given, so a rejection of `--pretty` says `--pretty`.
 */
function handleAttachedValue(
	token: string,
	flag: string,
	check: (flag: string, raw: string) => string | null,
): FlagHandling | null {
	if (!token.startsWith(`${flag}=`)) return null;
	return { tokens: [token], consumed: 0, error: check(flag, token.slice(flag.length + 1)) };
}

/**
 * Consumes the token after a separate-form value flag (`-U 5`, `-n 10`) and
 * validates it. The next token is consumed even when it is not a plain
 * integer (e.g. `-U -1`), so the error names the rejected value instead of
 * misparsing it as the next flag.
 */
function consumeIntValue(
	flag: string,
	args: readonly string[],
	index: number,
	min: number,
	max: number,
): FlagHandling {
	const value = args[index + 1];
	if (value === undefined) {
		return { tokens: [], consumed: 0, error: `flag ${flag} requires an integer value` };
	}
	return { tokens: [flag, value], consumed: 1, error: checkIntFlag(flag, value, min, max) };
}
