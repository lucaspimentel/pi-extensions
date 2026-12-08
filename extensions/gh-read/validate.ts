/**
 * gh-read argument validation.
 *
 * Implements the "Invocation contract" and "Allowlists" sections of
 * docs/gh-read-design.md: a flat native subcommand union, per-subcommand
 * flag allowlists, value validators, and final argv construction, plus
 * structured validation for the narrowly scoped GitHub API operations
 * (repo contents, repo tree, commit checks, advisory view, check annotations,
 * repo metadata, pr comments, pr reviews, issue comments, issue timeline,
 * pr threads, org team, pr batch, job logs).
 *
 * This module is pure (no pi imports) so the argv layout can be unit-tested
 * directly; spawn.ts consumes `ValidInvocation.argv` as a cross-step contract.
 *
 * Unlike git-read there is no `--` separator concept: gh has no
 * rev-vs-path ambiguity and no pathspec notion, so every token is validated
 * against its flag's rule or the positional rule directly.
 *
 * Final argv layout emitted here (spawn.ts is a pure exec layer):
 *   [<noun>, <verb>, ...validatedArgs]
 * e.g. "pr list" with ["--state", "open"] -> ["pr", "list", "--state", "open"]
 *
 * "auth status" is the one exception: validate.ts appends tool-authored
 * ["--json", "hosts"] tokens after the validated args, bypassing the
 * validation loop, so user-supplied --json can never reach the child.
 * User-supplied `--json hosts` is tolerated and dropped as redundant; any
 * other field list is rejected with an explanation.
 */

export const SUBCOMMANDS = [
	"pr view",
	"pr diff",
	"pr list",
	"pr checks",
	"issue view",
	"issue list",
	"auth status",
	"run list",
	"run view",
] as const;

export type GhSubcommand = (typeof SUBCOMMANDS)[number];

/**
 * Tool-authored JSON field list appended to every validated `pr checks` argv,
 * bypassing the validation loop so caller field selection is impossible.
 * Verified against gh 2.102.1: JSON export happens before the failed/pending
 * exit logic, so JSON mode exits 0 even with failed or pending checks.
 */
export const PR_CHECKS_JSON_FIELDS =
	"bucket,completedAt,description,event,link,name,startedAt,state,workflow";

/** Upper bound for `--limit` / `-L <n>` (range 1..LIMIT_MAX). */
export const LIMIT_MAX = 1000;

/** Whitespace and control characters are rejected in filter tokens and jq. */
const CONTROL_RE = /[\s\u0000-\u001F\u007F]/;

/** Control characters only (whitespace allowed; jq expressions need spaces). */
const CONTROL_ONLY_RE = /[\u0000-\u001F\u007F]/;

/** `-R`/`--repo` value: optional `[HOST/]` prefix, then OWNER/REPO. */
const REPO_RE = /^([A-Za-z0-9.-]+\/)?[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

/** `--json` value: field names are validated for shape; gh validates membership. */
const FIELDS_RE = /^[A-Za-z0-9_,]+$/;

const PR_STATES = ["open", "closed", "merged", "all"] as const;
const ISSUE_STATES = ["open", "closed", "all"] as const;
const DIFF_COLORS = ["always", "never", "auto"] as const;

const BOOLEAN_FLAGS: Record<GhSubcommand, ReadonlySet<string>> = {
	"pr view": new Set(["--comments", "-c"]),
	"pr diff": new Set(["--name-only", "--patch"]),
	"pr list": new Set(["--draft"]),
	"pr checks": new Set(["--required"]),
	"issue view": new Set(["--comments", "-c"]),
	"issue list": new Set([]),
	"auth status": new Set(["--active", "-a"]),
	"run list": new Set(["-a", "--all"]),
	"run view": new Set(["--log", "--log-failed", "-v", "--verbose"]),
};

/**
 * Human-readable value-flag forms, appended to unknown-flag rejections.
 * `-R`/`--repo` is valid for the five repo subcommands; `auth status` rejects
 * it (no repo context exists there).
 */
const VALUE_FLAG_FORMS: Record<GhSubcommand, string> = {
	"pr view": "--json <fields>, --jq <expr>, -R <[HOST/]OWNER/REPO>",
	"pr diff": "--color <always|never|auto>, --exclude <glob>, -R <[HOST/]OWNER/REPO>",
	"pr checks": "--jq <expr>, -R <[HOST/]OWNER/REPO>",
	"pr list":
		"--limit <n>, --state <open|closed|merged|all>, --author <v>, --assignee <v>, --label <v>, --head <v>, --base <v>, --search <q>, --json <fields>, --jq <expr>, -R <[HOST/]OWNER/REPO>",
	"issue view": "--json <fields>, --jq <expr>, -R <[HOST/]OWNER/REPO>",
	"issue list":
		"--limit <n>, --state <open|closed|all>, --author <v>, --assignee <v>, --label <v>, --mention <v>, --milestone <v>, --search <q>, --json <fields>, --jq <expr>, -R <[HOST/]OWNER/REPO>",
	"auth status": "--hostname <host>, --jq <expr>",
	"run list":
		"--branch <v>, --commit <v>, --created <v>, --event <v>, --limit <n>, --status <v>, --user <v>, --workflow <v>, --json <fields>, --jq <expr>, -R <[HOST/]OWNER/REPO>",
	"run view": "--attempt <n>, --job <id>, --json <fields>, --jq <expr>, -R <[HOST/]OWNER/REPO>",
};

/** Positional-argument expectations per subcommand. */
const POSITIONAL: Record<GhSubcommand, { min: number; max: number; describe: string }> = {
	"pr view": { min: 0, max: 1, describe: "a PR number or branch name" },
	"pr diff": { min: 0, max: 1, describe: "a PR number or branch name" },
	"pr checks": { min: 0, max: 1, describe: "a PR number or branch name" },
	"pr list": { min: 0, max: 0, describe: "no positional arguments" },
	"issue view": { min: 1, max: 1, describe: "an issue number" },
	"issue list": { min: 0, max: 0, describe: "no positional arguments" },
	"auth status": { min: 0, max: 0, describe: "no positional arguments" },
	"run list": { min: 0, max: 0, describe: "no positional arguments" },
	"run view": { min: 1, max: 1, describe: "a numeric run id (interactive selection is not supported)" },
};

function allowedFlagsText(subcommand: GhSubcommand): string {
	return [...BOOLEAN_FLAGS[subcommand], VALUE_FLAG_FORMS[subcommand]].join(", ");
}

/** Non-empty, not starting with `-`, no whitespace or control characters. */
function isValidFilterToken(value: string): boolean {
	return value.length > 0 && !value.startsWith("-") && !CONTROL_RE.test(value);
}

/** Non-empty, no control characters (spaces allowed: jq expressions need them). */
function isValidJq(value: string): boolean {
	return value.length > 0 && !CONTROL_ONLY_RE.test(value);
}

/**
 * PR number or branch name: a plain integer, or a branch-shaped token
 * (non-empty, no leading `-`, no whitespace/control). Branch tokens go to
 * the GitHub API, never to a filesystem, so `/` and `.` are fine.
 */
function isValidPrArg(value: string): boolean {
	return /^\d+$/.test(value) || isValidFilterToken(value);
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

/** Validates a value-flag's value; returns an error message or null. */
function checkValueFlag(
	subcommand: GhSubcommand,
	flag: string,
	raw: string,
): string | null {
	if (flag === "-R" || flag === "--repo") {
		if (!REPO_RE.test(raw)) {
			return `flag ${flag} requires [HOST/]OWNER/REPO, got '${raw}'`;
		}
		return null;
	}
	if (flag === "--json") {
		if (!FIELDS_RE.test(raw)) {
			return `flag ${flag} requires a comma-separated list of field names, got '${raw}'`;
		}
		return null;
	}
	if (flag === "--jq") {
		if (!isValidJq(raw)) {
			return `flag ${flag} requires a non-empty jq expression without control characters`;
		}
		return null;
	}
	if (flag === "--limit" || flag === "-L") {
		return checkIntFlag("--limit", raw, 1, LIMIT_MAX);
	}
	if (flag === "--state") {
		const allowed = subcommand === "pr list" ? PR_STATES : ISSUE_STATES;
		if (!(allowed as readonly string[]).includes(raw)) {
			return `flag ${flag} requires one of ${allowed.join("|")}, got '${raw}'`;
		}
		return null;
	}
	if (flag === "--color") {
		if (!(DIFF_COLORS as readonly string[]).includes(raw)) {
			return `flag --color requires one of ${DIFF_COLORS.join("|")}, got '${raw}'`;
		}
		return null;
	}
	// "run view" scoped value flags. --attempt is bounded like --limit; --job
	// accepts any digits-only value kept as a STRING in argv (no Number()
	// conversion), so job ids beyond 2^53 pass through verbatim.
	if (subcommand === "run view" && (flag === "-a" || flag === "--attempt")) {
		return checkIntFlag(flag, raw, 1, 1000);
	}
	if (subcommand === "run view" && (flag === "-j" || flag === "--job")) {
		if (!/^\d+$/.test(raw)) {
			return `flag --job requires a numeric job id, got '${raw}'`;
		}
		return null;
	}
	// Remaining value flags (--author, --assignee, --label, --head, --base,
	// --search, --mention, --milestone, and the "run list" filters --branch,
	// --commit, --created, --event, --status, --user, --workflow) share the
	// filter-token rule.
	if (!isValidFilterToken(raw)) {
		return `flag ${flag} requires a non-empty value without leading '-' or control characters`;
	}
	return null;
}

/** True when `flag` takes a value on this subcommand. */
function isValueFlag(subcommand: GhSubcommand, flag: string): boolean {
	// "auth status" is deliberately scoped out of the universal cases:
	// --json is handled specially in validateInvocation (tolerated only as
	// `--json hosts`) and -R/--repo is not allowlisted, so both must fall
	// through to rejection instead of consuming values.
	if (subcommand === "auth status") return flag === "--hostname" || flag === "--jq";
	// "pr checks" mirrors auth status for --json: field selection is
	// tool-authored (appended as PR_CHECKS_JSON_FIELDS), so user-supplied
	// --json must fall through to the special-case rejection below.
	if (subcommand === "pr checks") return flag === "-R" || flag === "--repo" || flag === "--jq";
	switch (flag) {
		case "-R":
		case "--repo":
		case "--json":
		case "--jq":
			return true;
		case "--limit":
		case "-L":
			return subcommand === "pr list" || subcommand === "issue list" || subcommand === "run list";
		case "--state":
			return subcommand === "pr list" || subcommand === "issue list";
		case "--color":
		case "--exclude":
			return subcommand === "pr diff";
		case "--author":
		case "--assignee":
		case "--label":
		case "--search":
			return subcommand === "pr list" || subcommand === "issue list";
		case "--head":
		case "--base":
			return subcommand === "pr list";
		case "--mention":
		case "--milestone":
			return subcommand === "issue list";
		case "--branch":
		case "-b":
		case "--commit":
		case "-c":
		case "--created":
		case "--event":
		case "-e":
		case "--status":
		case "-s":
		case "--user":
		case "-u":
		case "--workflow":
		case "-w":
			// "run list" only: -c stays boolean on pr view/issue view and -w
			// stays an unknown flag on pr view/pr checks; per-subcommand scoping
			// resolves every collision.
			return subcommand === "run list";
		case "--attempt":
		case "-a":
		case "--job":
		case "-j":
			// "run view" only: -a stays boolean on auth status and run list.
			return subcommand === "run view";
		default:
			return false;
	}
}

export interface ValidInvocation {
	ok: true;
	/**
	 * Full argv for the child: the two command words, then validated user
	 * args in input order (flag and value tokens verbatim).
	 */
	argv: string[];
	/**
	 * True only when a validated boolean `--log`/`--log-failed` token was
	 * accepted for "run view": the sole signal that selects the dual-window
	 * log runner (log-spawn.ts). Structured state, never argv matching: a
	 * `--jq` VALUE equal to "--log" is consumed as a value token and never
	 * enters the boolean branch, so it cannot select the runner.
	 */
	logMode: boolean;
}

export interface InvalidInvocation {
	ok: false;
	reason: string;
}

export function validateInvocation(
	subcommand: GhSubcommand,
	args: readonly string[],
): ValidInvocation | InvalidInvocation {
	if (!(SUBCOMMANDS as readonly string[]).includes(subcommand)) {
		return {
			ok: false,
			reason: `unknown subcommand '${subcommand}'; allowed: ${SUBCOMMANDS.join(", ")}`,
		};
	}

	const [noun, verb] = subcommand.split(" ") as [string, string];
	const validated: string[] = [];
	let positionals = 0;
	let repoUsed = false;
	let logMode = false;

	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (token === undefined) break;

		if (token.startsWith("-")) {
			if (token === "--") {
				return { ok: false, reason: `unexpected argument '--': gh ${subcommand} has no separator concept; ${POSITIONAL[subcommand].describe}` };
			}

			if (BOOLEAN_FLAGS[subcommand].has(token)) {
				validated.push(token);
				// Structured runner-selection state (see ValidInvocation.logMode):
				// only a boolean token accepted HERE can set it.
				if (subcommand === "run view" && (token === "--log" || token === "--log-failed")) {
					logMode = true;
				}
				continue;
			}

			// Exact value-flag match consumes the next token as the value, even
			// when that value is invalid or flag-shaped, so the error names the
			// rejected value instead of misparsing it as the next flag.
			if (isValueFlag(subcommand, token)) {
				const value = args[i + 1];
				if (value === undefined) {
					return { ok: false, reason: `flag ${token} requires a value` };
				}
				const error = checkValueFlag(subcommand, token, value);
				if (error !== null) return { ok: false, reason: error };
				if (subcommand === "pr checks" && (token === "-R" || token === "--repo")) repoUsed = true;
				validated.push(token, value);
				i += 1;
				continue;
			}

			// Attached value form: --flag=value.
			const eq = token.indexOf("=");
			if (eq > 1) {
				const flag = token.slice(0, eq);
				const value = token.slice(eq + 1);
				if (isValueFlag(subcommand, flag) && flag !== "-L" && flag !== "-R") {
					const error = checkValueFlag(subcommand, flag, value);
					if (error !== null) return { ok: false, reason: error };
					validated.push(flag, value);
					continue;
				}
			}

			// auth status: user-supplied `--json hosts` is tolerated and dropped
			// because the tool appends the identical tokens itself (callers that
			// pass what the docs describe should not get a rejection). Any other
			// field list is rejected with the reason. "pr checks" mirrors this for
			// its tool-authored PR_CHECKS_JSON_FIELDS list: caller JSON selection
			// is rejected (watch/web/interval/fail-fast/template modes are unknown
			// flags and fail the same way).
			if ((subcommand === "auth status" || subcommand === "pr checks") && (token === "--json" || token.startsWith("--json="))) {
				const fields = token === "--json" ? args[i + 1] : token.slice("--json=".length);
				const toolFields = subcommand === "auth status" ? "hosts" : PR_CHECKS_JSON_FIELDS;
				if (fields !== toolFields) {
					const why =
						subcommand === "auth status"
							? "flag '--json' for gh auth status only supports fields 'hosts', which the tool appends automatically; pass nothing"
							: `flag '--json' for gh pr checks is tool-authored (fields '${toolFields}' are appended automatically); caller field selection is rejected; pass nothing`;
					return {
						ok: false,
						reason: `${why}${fields === undefined ? "" : ` (got '${fields}')`}`,
					};
				}
				if (token === "--json") i += 1;
				continue;
			}

			// Attached short forms: -L50, -Rowner/repo.
			const short = /^(-L|-R)(.+)$/.exec(token);
			if (short !== null) {
				const flag = short[1]!;
				const value = short[2]!;
				const error = checkValueFlag(subcommand, flag, value);
				if (error !== null) return { ok: false, reason: error };
				if (subcommand === "pr checks") repoUsed = true;
				validated.push(flag, value);
				continue;
			}

			return {
				ok: false,
				reason: `unknown flag '${token}' for gh ${subcommand}; allowed flags: ${allowedFlagsText(subcommand)}`,
			};
		}

		// Positional argument.
		if (subcommand === "issue view") {
			if (!/^\d+$/.test(token)) {
				return { ok: false, reason: `invalid argument '${token}': gh issue view takes an issue number` };
			}
		} else if (subcommand === "run view") {
			if (!/^\d+$/.test(token)) {
				return {
					ok: false,
					reason: `invalid argument '${token}': gh run view takes a numeric run id; interactive selection is not supported`,
				};
			}
		} else if (subcommand === "pr view" || subcommand === "pr diff" || subcommand === "pr checks") {
			if (!isValidPrArg(token)) {
				return { ok: false, reason: `invalid argument '${token}': expected ${POSITIONAL[subcommand].describe}` };
			}
		} else {
			return { ok: false, reason: `unexpected argument '${token}': gh ${subcommand} takes no positional arguments` };
		}
		positionals += 1;
		if (positionals > POSITIONAL[subcommand].max) {
			return {
				ok: false,
				reason: `unexpected argument '${token}': gh ${subcommand} takes at most ${POSITIONAL[subcommand].max} positional argument(s)`,
			};
		}
		validated.push(token);
	}

	if (positionals < POSITIONAL[subcommand].min) {
		return {
			ok: false,
			reason: `missing argument: gh ${subcommand} requires ${POSITIONAL[subcommand].describe}`,
		};
	}

	// gh pr checks with an explicit repository has no current-branch context
	// to infer a PR from, so gh itself requires a selector; reject here with
	// a clear message before spawn.
	if (subcommand === "pr checks" && repoUsed && positionals === 0) {
		return {
			ok: false,
			reason: "gh pr checks with -R/--repo requires a PR number or branch selector",
		};
	}

	return { ok: true, argv: appendToolAuthoredTokens(subcommand, [noun, verb, ...validated]), logMode };
}

/**
 * Appends tool-authored tokens after validation, bypassing the validation
 * loop so they can never be rejected or influenced by user input.
 */
function appendToolAuthoredTokens(subcommand: GhSubcommand, argv: string[]): string[] {
	if (subcommand === "auth status") return [...argv, "--json", "hosts"];
	if (subcommand === "pr checks") return [...argv, "--json", PR_CHECKS_JSON_FIELDS];
	return argv;
}

// ── Structured GitHub API operations ────────────────────────────────────────
//
// The API operations use structured parameters (never the legacy args
// array, never gh api with caller flags). They target github.com only and
// are exempt from the worktree gate; api-spawn.ts owns the transport.

export const API_OPERATIONS = ["repo contents", "repo tree", "commit checks", "advisory view", "check annotations", "repo metadata", "pr comments", "pr reviews", "issue comments", "issue timeline", "pr threads", "org team", "pr batch", "job logs"] as const;

export type ApiOperation = (typeof API_OPERATIONS)[number];

/** Exact OWNER/REPO on github.com: no host prefix (that is the legacy -R form). */
export const API_REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

/** Bare GitHub organization login; the permissive API_REPO_RE owner precedent. */
const API_ORG_RE = /^[A-Za-z0-9-]+$/;
const ORG_MAX_CHARS = 39;

/**
 * Bare GitHub account login (`account`): a login plus the EMU form
 * `{login}_{enterprise shortcode}`, which is why the organization rule above
 * cannot be reused (organization names never contain an underscore). The
 * separators are ordinary inside the value and forbidden at either end. This
 * shape is only a cheap filter: whether the login exists on github.com is
 * decided by `gh auth status --json hosts` at request time (api.ts).
 */
export const API_ACCOUNT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/;

/** GitHub logins cap at 39 characters before an EMU shortcode suffix lengthens them. */
export const ACCOUNT_MAX_CHARS = 64;

/** Bare team slug: letters, digits, underscore, dot, hyphen. No '@' or '/'. */
const API_TEAM_SLUG_RE = /^[A-Za-z0-9_.-]+$/;
const TEAM_SLUG_MAX_CHARS = 100;

/**
 * A '.' or '..' slug matches the regex above but would emit a dot endpoint
 * segment, which a server may normalize away; rejected outright like the
 * dot segments checkApiPath refuses for repo contents. Deeper dot runs
 * ('...') are ordinary slug characters and stay accepted.
 */
const DOT_SEGMENT_RE = /^\.{1,2}$/;

/** Exact CVE/GHSA advisory identifiers. GHSA alphabet: 23456789cfghjmpqrvwx. */
const CVE_ID_RE = /^CVE-\d{4}-\d{4,19}$/;
const GHSA_ID_RE = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;

const ADVISORY_TYPES = ["reviewed", "unreviewed", "malware"] as const;
export type AdvisoryType = (typeof ADVISORY_TYPES)[number];

/** Continuation tokens are base64url JSON; bounded so they can never dominate a result. */
export const CONTINUATION_MAX_CHARS = 4096;

/** Ref values: branch, tag, or SHA. Whitespace/control chars are rejected. */
export const REF_MAX_CHARS = 512;

/** Repository-relative paths: segments encoded individually by api.ts. */
const PATH_MAX_CHARS = 4096;

/** ``pr batch``: flat cap on targets per call (measured latency, see the design doc). */
export const PR_BATCH_MAX_TARGETS = 15;

/** ``pr batch``: the field set used when the caller omits `fields`. */
export const PR_BATCH_DEFAULT_FIELDS = ["number", "title", "state", "isDraft", "url", "updatedAt", "headRefName", "reviewDecision", "mergeStateStatus", "mergeable"] as const;

/**
 * ``pr batch``: gh exposes these, but the tool excludes them as a product
 * decision (project-board and reaction fields). Every other name is passed
 * to gh, which validates membership itself.
 */
export const PR_BATCH_REJECTED_FIELDS: ReadonlySet<string> = new Set(["projectCards", "projectItems", "reactionGroups"]);

/** ``pr batch`` field names are checked for shape only; gh rejects unknown ones. */
const PR_BATCH_FIELD_RE = /^[A-Za-z0-9_]+$/;

/** ``pr batch`` targets: exactly OWNER/REPO#N, no host prefix, no URL, no bare number. */
const PR_BATCH_TARGET_RE = /^([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/;

/** Positive int64 job ids as a digits string (1..19 digits, no leading zero). */
export const JOB_ID_RE = /^[1-9][0-9]{0,18}$/;

export function checkRepoValue(repo: unknown): { ok: true; repo: string } | { ok: false; reason: string } {
	if (typeof repo !== "string" || repo.length === 0) {
		return { ok: false, reason: "repo is required and must be OWNER/REPO" };
	}
	if (!API_REPO_RE.test(repo)) {
		return { ok: false, reason: `repo must be exactly OWNER/REPO on github.com, got '${repo}'` };
	}
	const [, name] = repo.split("/");
	if (name === "." || name === "..") {
		return { ok: false, reason: `repo has invalid repository name '${name}'` };
	}
	return { ok: true, repo };
}

export function checkAccountValue(account: unknown): { ok: true; account: string } | { ok: false; reason: string } {
	const accountError = checkPlainString(account, "account", ACCOUNT_MAX_CHARS);
	if (accountError !== null) return { ok: false, reason: accountError };
	const login = account as string;
	if (!API_ACCOUNT_RE.test(login)) {
		return { ok: false, reason: `account must be a bare GitHub login matching ${API_ACCOUNT_RE.source}, got '${login}'` };
	}
	return { ok: true, account: login };
}

export function checkDigitsId(raw: unknown, field: string): { ok: true; id: string } | { ok: false; reason: string } {
	if (raw === undefined) return { ok: false, reason: `${field} is required and must be a digits string` };
	if (typeof raw === "number") {
		if (Number.isSafeInteger(raw) && raw >= 1) return { ok: true, id: String(raw) };
		if (Number.isInteger(raw) && raw > 0) {
			return { ok: false, reason: `${field} ${raw} exceeds 2^53 as a JSON number; pass it as a digits string` };
		}
		return { ok: false, reason: `${field} must be a digits string or a safe integer >= 1` };
	}
	if (typeof raw === "string") {
		const strError = checkPlainString(raw, field, 64);
		if (strError !== null) return { ok: false, reason: strError };
		if (!JOB_ID_RE.test(raw)) {
			return { ok: false, reason: `${field} must be a digits string (no URL, branch, or sign), got '${raw}'` };
		}
		return { ok: true, id: raw };
	}
	return { ok: false, reason: `${field} must be a digits string or a safe integer >= 1` };
}

/**
 * The fields each operation accepts. `account` is on every operation: it
 * selects which authenticated gh account issues the reads (see api.ts
 * `resolveAccountToken`), so a secondary account never forces a host shell.
 */
const OPERATION_FIELDS: Record<ApiOperation, ReadonlySet<string>> = {
	"repo contents": new Set(["repo", "path", "ref", "start_line", "end_line", "jq", "account"]),
	"repo tree": new Set(["repo", "ref", "path", "recursive", "jq", "account"]),
	"commit checks": new Set(["repo", "ref", "jq", "continuation", "account"]),
	"advisory view": new Set(["id", "type", "jq", "continuation", "account"]),
	"check annotations": new Set(["repo", "check_run_id", "jq", "account"]),
	"repo metadata": new Set(["repo", "jq", "account"]),
	"pr comments": new Set(["repo", "pr", "continuation", "jq", "account"]),
	"pr reviews": new Set(["repo", "pr", "continuation", "jq", "account"]),
	"issue comments": new Set(["repo", "issue", "continuation", "jq", "account"]),
	"issue timeline": new Set(["repo", "issue", "continuation", "jq", "account"]),
	"pr threads": new Set(["repo", "pr", "jq", "continuation", "account"]),
	"org team": new Set(["org", "slug", "jq", "account"]),
	"pr batch": new Set(["targets", "fields", "account", "jq"]),
	"job logs": new Set(["repo", "job_id", "account"]),
};

export interface ValidApiInvocation {
	ok: true;
	op: ApiOperation;
	/** Exact OWNER/REPO on github.com for repository-scoped operations. */
	repo?: string;
	/** Repository-relative path; empty string is the repository root. */
	path?: string;
	/** Branch, tag, or SHA; omitted means the repository default branch. */
	ref?: string;
	/** Tree recursion; defaults to true. */
	recursive?: boolean;
	/** Positive 1-based inclusive line range for text file contents. */
	startLine?: number;
	endLine?: number;
	/** External jq filter applied to JSON data (never to file text or metadata). */
	jq?: string;
	/** CVE or GHSA identifier (advisory view). */
	id?: string;
	/** Advisory classification filter; defaults to reviewed for CVE searches. */
	type?: AdvisoryType;
	/** Opaque versioned continuation token from a previous incomplete result. */
	continuation?: string;
	/** Check annotations: the check run id whose annotations are fetched. */
	checkRunId?: number;
	/** Job logs: positive int64 job id normalized to a digits string. */
	jobId?: string;
	/** PR comments/reviews/threads: positive safe integer pull request number. */
	pr?: number;
	/** Issue comments/issue timeline: positive safe integer issue number. */
	issue?: number;
	/** Organization team: bare organization login. */
	org?: string;
	/** Organization team: bare team slug (no leading '@', no embedded '/'). */
	slug?: string;
	/** pr batch: 1..PR_BATCH_MAX_TARGETS targets, each exactly OWNER/REPO#N. */
	targets?: string[];
	/** pr batch: gh --json field names applied to every target. */
	fields?: string[];
	/**
	 * Optional gh account login selecting which authenticated account issues
	 * the reads; omitted means the ambient active account. Every API operation
	 * accepts it; native subcommands reject it.
	 */
	account?: string;
}

function apiInvalid(reason: string): { ok: false; reason: string } {
	return { ok: false, reason: `gh_read: ${reason}` };
}

/**
 * Non-empty string without control characters; returns null when valid,
 * else a rejection reason fragment.
 */
function checkPlainString(value: unknown, field: string, maxChars: number): string | null {
	if (typeof value !== "string") return `${field} must be a string`;
	if (value.length === 0) return `${field} must be non-empty`;
	if (value.length > maxChars) return `${field} must be at most ${maxChars} characters`;
	if (CONTROL_ONLY_RE.test(value)) return `${field} must not contain control characters`;
	return null;
}

/**
 * Validates a repository-relative path for literal transport. Segments are
 * percent-encoded individually by api.ts, so any character except a lone
 * surrogate survives literally; dots-only segments, empty inner segments,
 * and leading/trailing slashes are rejected outright.
 */
function checkApiPath(value: unknown): string | null {
	if (typeof value !== "string") return "path must be a string";
	if (value.length > PATH_MAX_CHARS) return `path must be at most ${PATH_MAX_CHARS} characters`;
	if (CONTROL_ONLY_RE.test(value)) return "path must not contain control characters";
	if (value.length === 0) return null; // repository root
	if (value.startsWith("/") || value.endsWith("/")) return "path must not start or end with '/'";
	const segments = value.split("/");
	for (const segment of segments) {
		if (segment.length === 0) return "path must not contain empty segments ('//')";
		if (segment === "." || segment === "..") return "path must not contain '.' or '..' segments";
		try {
			// Rejects lone surrogates: the string cannot be transported as a
			// well-formed URL path segment, so it is not transportable literally.
			encodeURIComponent(segment);
		} catch {
			return `path segment '${segment}' cannot be transported literally`;
		}
	}
	return null;
}

/** Positive safe integers for the 1-based line range. */
function checkLineNumber(value: unknown, field: string): string | null {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		return `${field} must be a safe integer >= 1`;
	}
	return null;
}

/**
 * Validates a continuation token's transport shape: base64url JSON object
 * with version 1. Semantic matching against the invocation happens in
 * api.ts (which owns the payload fields).
 */
function checkContinuationShape(value: unknown): string | null {
	if (typeof value !== "string") return "continuation must be a string";
	if (value.length === 0) return "continuation must be non-empty";
	if (value.length > CONTINUATION_MAX_CHARS) {
		return `continuation must be at most ${CONTINUATION_MAX_CHARS} characters`;
	}
	if (!/^[A-Za-z0-9_-]+$/.test(value)) return "continuation is malformed (not base64url)";
	let decoded: unknown;
	try {
		const json = Buffer.from(value, "base64url").toString("utf8");
		decoded = JSON.parse(json);
	} catch {
		return "continuation is malformed (not decodable JSON)";
	}
	if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
		return "continuation is malformed (not a JSON object)";
	}
	const record = decoded as Record<string, unknown>;
	if (record["v"] !== 1) return "continuation is malformed (unsupported version)";
	return null;
}

/**
 * Validates a full API operation parameter object. Takes unknown so calls
 * that bypass schema validation still get complete runtime validation:
 * unknown or mixed fields, wrong types, missing required fields, unsafe
 * integers, and malformed continuations are all rejected here, before any
 * child process runs.
 */
export function validateApiInvocation(params: unknown): ValidApiInvocation | { ok: false; reason: string } {
	if (typeof params !== "object" || params === null || Array.isArray(params)) {
		return apiInvalid("parameters must be an object");
	}
	const record = params as Record<string, unknown>;
	const subcommand = record["subcommand"];
	if (typeof subcommand !== "string" || !(API_OPERATIONS as readonly string[]).includes(subcommand)) {
		return apiInvalid(`unknown API operation '${String(subcommand)}'; allowed: ${API_OPERATIONS.join(", ")}`);
	}
	const op = subcommand as ApiOperation;

	for (const key of Object.keys(record)) {
		if (key !== "subcommand" && !OPERATION_FIELDS[op].has(key)) {
			return apiInvalid(`unknown field '${key}' for operation '${op}'; allowed: ${[...OPERATION_FIELDS[op]].join(", ")}`);
		}
	}

	const result: ValidApiInvocation = { ok: true, op };

	if (OPERATION_FIELDS[op].has("repo")) {
		const checkedRepo = checkRepoValue(record["repo"]);
		if (!checkedRepo.ok) return apiInvalid(checkedRepo.reason);
		result.repo = checkedRepo.repo;
	}

	if (OPERATION_FIELDS[op].has("path")) {
		const rawPath = record["path"];
		if (rawPath === undefined) {
			if (op === "repo contents") return apiInvalid("path is required (empty string selects the repository root)");
		} else {
			const pathError = checkApiPath(rawPath);
			if (pathError !== null) return apiInvalid(pathError);
			result.path = rawPath as string;
		}
	}

	if (OPERATION_FIELDS[op].has("ref") || op === "commit checks") {
		const rawRef = record["ref"];
		if (op === "commit checks") {
			const refError = checkPlainString(rawRef, "ref", REF_MAX_CHARS);
			if (refError !== null) return apiInvalid(refError);
			result.ref = rawRef as string;
		} else if (rawRef !== undefined) {
			const refError = checkPlainString(rawRef, "ref", REF_MAX_CHARS);
			if (refError !== null) return apiInvalid(refError);
			result.ref = rawRef as string;
		}
	}

	if (record["recursive"] !== undefined) {
		if (typeof record["recursive"] !== "boolean") {
			return apiInvalid("recursive must be a boolean");
		}
		result.recursive = record["recursive"];
	}

	if (record["start_line"] !== undefined) {
		const lineError = checkLineNumber(record["start_line"], "start_line");
		if (lineError !== null) return apiInvalid(lineError);
		result.startLine = record["start_line"] as number;
	}
	if (record["end_line"] !== undefined) {
		const lineError = checkLineNumber(record["end_line"], "end_line");
		if (lineError !== null) return apiInvalid(lineError);
		result.endLine = record["end_line"] as number;
	}
	if (result.startLine !== undefined && result.endLine !== undefined && result.startLine > result.endLine) {
		return apiInvalid(`start_line (${result.startLine}) must be <= end_line (${result.endLine})`);
	}

	if (record["jq"] !== undefined) {
		if (typeof record["jq"] !== "string" || !isValidJq(record["jq"])) {
			return apiInvalid("jq must be a non-empty expression without control characters");
		}
		result.jq = record["jq"];
	}

	if (op === "advisory view") {
		const id = record["id"];
		if (typeof id !== "string" || !(CVE_ID_RE.test(id) || GHSA_ID_RE.test(id))) {
			return apiInvalid(
				"id must be an exact advisory identifier: CVE-YYYY-NNNN or GHSA-xxxx-xxxx-xxxx",
			);
		}
		result.id = id;
		const isCve = CVE_ID_RE.test(id);
		if (record["type"] !== undefined) {
			if (!isCve) {
				return apiInvalid("type is only valid for CVE lookups; a GHSA identifier is fetched directly as one object");
			}
			const type = record["type"];
			if (typeof type !== "string" || !(ADVISORY_TYPES as readonly string[]).includes(type)) {
				return apiInvalid(`type must be one of ${ADVISORY_TYPES.join("|")}, got '${String(type)}'`);
			}
			result.type = type as AdvisoryType;
		}
		if (record["continuation"] !== undefined && !isCve) {
			return apiInvalid("continuation is only valid for CVE searches; a GHSA identifier is fetched directly as one object");
		}
	}

	if (op === "pr comments" || op === "pr reviews" || op === "pr threads") {
		const rawPr = record["pr"];
		if (rawPr === undefined) return apiInvalid("pr is required");
		const prError = checkLineNumber(rawPr, "pr");
		if (prError !== null) return apiInvalid(prError);
		result.pr = rawPr as number;
	}

	if (op === "issue comments" || op === "issue timeline") {
		const rawIssue = record["issue"];
		if (rawIssue === undefined) return apiInvalid("issue is required");
		const issueError = checkLineNumber(rawIssue, "issue");
		if (issueError !== null) return apiInvalid(issueError);
		result.issue = rawIssue as number;
	}

	if (op === "check annotations") {
		const rawId = record["check_run_id"];
		if (rawId === undefined) return apiInvalid("check_run_id is required");
		const idError = checkLineNumber(rawId, "check_run_id");
		if (idError !== null) return apiInvalid(idError);
		result.checkRunId = rawId as number;
	}

	if (op === "job logs") {
		const checkedJobId = checkDigitsId(record["job_id"], "job_id");
		if (!checkedJobId.ok) return apiInvalid(checkedJobId.reason);
		result.jobId = checkedJobId.id;
	}

	if (op === "org team") {
		if (record["org"] === undefined) return apiInvalid("org is required and must be a bare organization login");
		const orgError = checkPlainString(record["org"], "org", ORG_MAX_CHARS);
		if (orgError !== null) return apiInvalid(orgError);
		const org = record["org"] as string;
		if (!API_ORG_RE.test(org)) {
			return apiInvalid(`org must be a bare organization login matching ${API_ORG_RE.source}, got '${org}'`);
		}
		result.org = org;

		const slug = record["slug"];
		if (typeof slug !== "string" || slug.length === 0) {
			return apiInvalid("slug is required and must be a bare team slug");
		}
		if (slug.length > TEAM_SLUG_MAX_CHARS) {
			return apiInvalid(`slug must be at most ${TEAM_SLUG_MAX_CHARS} characters`);
		}
		if (slug.startsWith("@") || slug.includes("/")) {
			return apiInvalid(`slug must be a bare team slug with no leading '@' and no embedded '/', got '${slug}'`);
		}
		if (DOT_SEGMENT_RE.test(slug)) {
			return apiInvalid(`slug must not be a '.' or '..' segment, got '${slug}'`);
		}
		if (!API_TEAM_SLUG_RE.test(slug)) {
			return apiInvalid(`slug must be a bare team slug matching ${API_TEAM_SLUG_RE.source}, got '${slug}'`);
		}
		result.slug = slug;
	}

	if (op === "pr batch") {
		const rawTargets = record["targets"];
		if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
			return apiInvalid("targets is required and must be a non-empty array of OWNER/REPO#N");
		}
		if (rawTargets.length > PR_BATCH_MAX_TARGETS) {
			return apiInvalid(`targets must have at most ${PR_BATCH_MAX_TARGETS} entries, got ${rawTargets.length}`);
		}
		const seen = new Set<string>();
		const targets: string[] = [];
		for (const entry of rawTargets) {
			if (typeof entry !== "string") {
				return apiInvalid("every target must be a string of the form OWNER/REPO#N");
			}
			const match = PR_BATCH_TARGET_RE.exec(entry);
			if (match === null || !Number.isSafeInteger(Number(match[2]))) {
				return apiInvalid(`target must be exactly OWNER/REPO#N with an integer N, got '${entry}'`);
			}
			if (seen.has(entry)) return apiInvalid(`duplicate target '${entry}'`);
			seen.add(entry);
			targets.push(entry);
		}
		result.targets = targets;

		const rawFields = record["fields"];
		if (rawFields === undefined) {
			result.fields = [...PR_BATCH_DEFAULT_FIELDS];
		} else {
			if (!Array.isArray(rawFields) || rawFields.length === 0) {
				return apiInvalid("fields must be a non-empty array of gh --json field names");
			}
			const fields: string[] = [];
			for (const entry of rawFields) {
				if (typeof entry !== "string" || !PR_BATCH_FIELD_RE.test(entry)) {
					return apiInvalid(`field must be a gh --json field name, got '${String(entry)}'`);
				}
				if (PR_BATCH_REJECTED_FIELDS.has(entry)) {
					return apiInvalid(`field '${entry}' is not supported by pr batch`);
				}
				fields.push(entry);
			}
			result.fields = fields;
		}
	}

	if (record["account"] !== undefined) {
		const checkedAccount = checkAccountValue(record["account"]);
		if (!checkedAccount.ok) return apiInvalid(checkedAccount.reason);
		result.account = checkedAccount.account;
	}

	if (record["continuation"] !== undefined) {
		const contError = checkContinuationShape(record["continuation"]);
		if (contError !== null) return apiInvalid(contError);
		result.continuation = record["continuation"] as string;
	}

	return result;
}

/**
 * Top-level parameter validation used by index.ts: discriminates native
 * subcommands (flat args array, legacy contract unchanged) from structured
 * API operations, and rejects mixed parameter shapes in both directions.
 */
export type ValidToolInvocation =
	| { ok: true; kind: "native"; subcommand: GhSubcommand; argv: string[]; logMode: boolean }
	| { ok: true; kind: "api"; api: ValidApiInvocation }
	| { ok: false; reason: string };

export function validateToolParams(params: unknown): ValidToolInvocation {
	if (typeof params !== "object" || params === null || Array.isArray(params)) {
		return { ok: false, reason: "gh_read: parameters must be an object" };
	}
	const record = params as Record<string, unknown>;
	const subcommand = record["subcommand"];
	if (typeof subcommand !== "string") {
		return { ok: false, reason: "gh_read: subcommand must be a string" };
	}
	if ((API_OPERATIONS as readonly string[]).includes(subcommand)) {
		if (record["args"] !== undefined) {
			return {
				ok: false,
				reason: `gh_read: API operation '${subcommand}' takes structured parameters, not an args array`,
			};
		}
		const checked = validateApiInvocation(params);
		if (!checked.ok) return { ok: false, reason: checked.reason };
		return { ok: true, kind: "api", api: checked };
	}
	if (!(SUBCOMMANDS as readonly string[]).includes(subcommand)) {
		return {
			ok: false,
			reason: `gh_read: unknown subcommand '${subcommand}'; allowed: ${SUBCOMMANDS.join(", ")}, ${API_OPERATIONS.join(", ")}`,
		};
	}
	for (const key of Object.keys(record)) {
		if (key !== "subcommand" && key !== "args") {
			return {
				ok: false,
				reason: `gh_read: unknown field '${key}' for native subcommand '${subcommand}'; pass flags via the args array`,
			};
		}
	}
	const checked = validateInvocation(subcommand as GhSubcommand, (record["args"] as string[] | undefined) ?? []);
	if (!checked.ok) return { ok: false, reason: `gh_read: ${checked.reason}` };
	return { ok: true, kind: "native", subcommand: subcommand as GhSubcommand, argv: checked.argv, logMode: checked.logMode };
}
