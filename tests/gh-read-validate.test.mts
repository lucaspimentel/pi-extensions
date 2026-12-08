// Tests for gh-read argument validation (extensions/gh-read/validate.ts).
// Pure unit tests: argv construction for every native subcommand, value-flag
// bounds, the -R regex, --json field shape, --jq and filter token rules,
// positional rules, tool-authored token appending for auth status, and all
// rejections with error-message contents.
//
// Design: docs/gh-read-design.md ("Invocation contract", "Allowlists").
//
// Run: node --test tests/gh-read-validate.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	API_OPERATIONS,
	LIMIT_MAX,
	PR_CHECKS_JSON_FIELDS,
	SUBCOMMANDS,
	validateInvocation,
	validateToolParams,
} from "../extensions/gh-read/validate.ts";

function validateOk(subcommand: (typeof SUBCOMMANDS)[number], args: string[]): string[] {
	const checked = validateInvocation(subcommand, args);
	if (!checked.ok) assert.fail(`unexpected validation failure: ${checked.reason}`);
	return checked.argv;
}

function validateRejects(subcommand: (typeof SUBCOMMANDS)[number], args: string[], includes: string[]): void {
	const checked = validateInvocation(subcommand, args);
	assert.equal(checked.ok, false, `expected rejection for: ${args.join(" ")}`);
	if (!checked.ok) {
		for (const fragment of includes) {
			assert.ok(checked.reason.includes(fragment), `reason '${checked.reason}' must include '${fragment}'`);
		}
	}
}

// ── Subcommand union ─────────────────────────────────────────────────────────

test("subcommand union is the settled native set", () => {
	assert.deepEqual([...SUBCOMMANDS], [
		"pr view",
		"pr diff",
		"pr list",
		"pr checks",
		"issue view",
		"issue list",
		"auth status",
		"run list",
		"run view",
	]);
});

test("unknown subcommands are rejected, naming the allowed set", () => {
	const checked = validateInvocation("pr merge" as never, []);
	assert.equal(checked.ok, false);
	if (!checked.ok) {
		assert.ok(checked.reason.includes("unknown subcommand 'pr merge'"));
		assert.ok(
			checked.reason.includes(
				"pr view, pr diff, pr list, pr checks, issue view, issue list, auth status, run list, run view",
			),
		);
	}
});

// ── Argv construction ────────────────────────────────────────────────────────

test("argv layout: noun, verb, then validated args in input order", () => {
	assert.deepEqual(validateOk("pr list", ["--state", "open", "--limit", "20"]), [
		"pr",
		"list",
		"--state",
		"open",
		"--limit",
		"20",
	]);
	assert.deepEqual(validateOk("issue view", ["123", "--comments"]), ["issue", "view", "123", "--comments"]);
});

test("bare invocations with no args are valid (except issue view)", () => {
	assert.deepEqual(validateOk("pr view", []), ["pr", "view"]);
	assert.deepEqual(validateOk("pr diff", []), ["pr", "diff"]);
	assert.deepEqual(validateOk("pr list", []), ["pr", "list"]);
	assert.deepEqual(validateOk("issue list", []), ["issue", "list"]);
});

test("boolean flags pass through for each subcommand", () => {
	assert.deepEqual(validateOk("pr view", ["-c"]), ["pr", "view", "-c"]);
	assert.deepEqual(validateOk("pr view", ["--comments"]), ["pr", "view", "--comments"]);
	assert.deepEqual(validateOk("pr diff", ["--name-only", "--patch"]), ["pr", "diff", "--name-only", "--patch"]);
	assert.deepEqual(validateOk("pr list", ["--draft"]), ["pr", "list", "--draft"]);
});

test("boolean flags are rejected where not allowlisted", () => {
	validateRejects("pr list", ["--comments"], ["unknown flag '--comments'"]);
	validateRejects("issue list", ["--draft"], ["unknown flag '--draft'"]);
	validateRejects("pr diff", ["-c"], ["unknown flag '-c'"]);
});

// ── Positional rules ─────────────────────────────────────────────────────────

test("pr view/pr diff accept a PR number or branch name", () => {
	assert.deepEqual(validateOk("pr view", ["123"]), ["pr", "view", "123"]);
	assert.deepEqual(validateOk("pr diff", ["lpimentel/feature"]), ["pr", "diff", "lpimentel/feature"]);
});

test("pr view/pr diff reject a second positional and flag-like positionals", () => {
	validateRejects("pr view", ["123", "456"], ["at most 1 positional"]);
	validateRejects("pr diff", ["-x"], ["unknown flag '-x'"]);
	validateRejects("pr view", ["some branch"], ["expected a PR number or branch name"]);
});

test("issue view requires exactly one plain issue number", () => {
	assert.deepEqual(validateOk("issue view", ["42"]), ["issue", "view", "42"]);
	validateRejects("issue view", [], ["requires an issue number"]);
	validateRejects("issue view", ["main"], ["takes an issue number"]);
	validateRejects("issue view", ["https://github.com/o/r/issues/1"], ["takes an issue number"]);
	validateRejects("issue view", ["1", "2"], ["at most 1 positional"]);
});

test("list subcommands take no positional arguments", () => {
	validateRejects("pr list", ["123"], ["takes no positional arguments"]);
	validateRejects("issue list", ["bug"], ["takes no positional arguments"]);
});

// ── -R/--repo ────────────────────────────────────────────────────────────────

test("-R accepts [HOST/]OWNER/REPO on every subcommand", () => {
	assert.deepEqual(validateOk("pr view", ["-R", "owner/repo"]), ["pr", "view", "-R", "owner/repo"]);
	assert.deepEqual(validateOk("issue list", ["--repo", "github.com/owner/repo"]), [
		"issue",
		"list",
		"--repo",
		"github.com/owner/repo",
	]);
	assert.deepEqual(validateOk("pr list", ["-Rowner/repo"]), ["pr", "list", "-R", "owner/repo"]);
});

test("-R rejects flag-shaped, spaced, and malformed values", () => {
	validateRejects("pr view", ["-R", "-x"], ["requires [HOST/]OWNER/REPO"]);
	validateRejects("pr view", ["-R", "owner repo"], ["requires [HOST/]OWNER/REPO"]);
	validateRejects("pr view", ["-R", "owner"], ["requires [HOST/]OWNER/REPO"]);
	validateRejects("pr view", ["-R", "owner/repo/extra/deep"], ["requires [HOST/]OWNER/REPO"]);
});

test("missing -R value is rejected distinctly from an invalid value", () => {
	validateRejects("pr view", ["-R"], ["flag -R requires a value"]);
});

// ── --limit ──────────────────────────────────────────────────────────────────

test("--limit bounds are 1..1000, separate and attached forms", () => {
	assert.deepEqual(validateOk("pr list", ["--limit", "1"]), ["pr", "list", "--limit", "1"]);
	assert.deepEqual(validateOk("pr list", ["-L", "1000"]), ["pr", "list", "-L", "1000"]);
	assert.deepEqual(validateOk("issue list", ["-L50"]), ["issue", "list", "-L", "50"]);
	validateRejects("pr list", ["--limit", "0"], [`between 1 and ${LIMIT_MAX}`]);
	validateRejects("pr list", ["--limit", "1001"], [`between 1 and ${LIMIT_MAX}`]);
	validateRejects("pr list", ["--limit", "abc"], [`between 1 and ${LIMIT_MAX}`]);
	validateRejects("pr list", ["--limit"], ["flag --limit requires a value"]);
});

test("--limit is not a valid flag on view subcommands", () => {
	validateRejects("pr view", ["--limit", "5"], ["unknown flag '--limit'"]);
});

// ── --state and --color value validation ─────────────────────────────────────

test("--state accepts the per-subcommand value sets", () => {
	assert.deepEqual(validateOk("pr list", ["--state", "merged"]), ["pr", "list", "--state", "merged"]);
	assert.deepEqual(validateOk("issue list", ["--state", "closed"]), ["issue", "list", "--state", "closed"]);
});

test("--state rejects invalid and issue-list-only values", () => {
	validateRejects("pr list", ["--state", "bogus"], ["one of open|closed|merged|all"]);
	validateRejects("issue list", ["--state", "merged"], ["one of open|closed|all"]);
	validateRejects("pr list", ["--state"], ["flag --state requires a value"]);
});

test("--color accepts always/never/auto on pr diff only", () => {
	assert.deepEqual(validateOk("pr diff", ["--color", "never"]), ["pr", "diff", "--color", "never"]);
	validateRejects("pr diff", ["--color", "bogus"], ["one of always|never|auto"]);
	validateRejects("pr list", ["--color", "never"], ["unknown flag '--color'"]);
});

// ── --json and --jq ──────────────────────────────────────────────────────────

test("--json accepts comma-separated field names; shape only", () => {
	assert.deepEqual(validateOk("pr view", ["--json", "number,title,state"]), [
		"pr",
		"view",
		"--json",
		"number,title,state",
	]);
	validateRejects("pr view", ["--json", "not a field list"], ["comma-separated list of field names"]);
	validateRejects("pr view", ["--json", ""], ["comma-separated list of field names"]);
});

test("--jq accepts expressions with spaces but rejects control characters and empties", () => {
	assert.deepEqual(validateOk("pr list", ["--jq", ".[] | .title"]), ["pr", "list", "--jq", ".[] | .title"]);
	validateRejects("pr list", ["--jq", ""], ["non-empty jq expression"]);
	validateRejects("pr list", ["--jq", ".a\u0000b"], ["non-empty jq expression"]);
});

// ── Filter tokens ────────────────────────────────────────────────────────────

test("string filters reject leading dashes, whitespace, and empties", () => {
	assert.deepEqual(validateOk("pr list", ["--author", "@me", "--label", "bug"]), [
		"pr",
		"list",
		"--author",
		"@me",
		"--label",
		"bug",
	]);
	validateRejects("pr list", ["--author", "-x"], ["non-empty value without leading '-'"]);
	validateRejects("pr list", ["--author", "some author"], ["non-empty value without leading '-'"]);
	validateRejects("pr list", ["--search"], ["flag --search requires a value"]);
});

test("pr-list-only and issue-list-only value flags are rejected elsewhere", () => {
	validateRejects("issue list", ["--head", "main"], ["unknown flag '--head'"]);
	validateRejects("issue list", ["--base", "main"], ["unknown flag '--base'"]);
	validateRejects("pr list", ["--mention", "me"], ["unknown flag '--mention'"]);
	validateRejects("pr view", ["--label", "bug"], ["unknown flag '--label'"]);
});

// ── Excluded flags stay excluded ─────────────────────────────────────────────

test("--web, --template, and --allow-escape-sequences are never accepted", () => {
	validateRejects("pr view", ["--web"], ["unknown flag '--web'"]);
	validateRejects("pr view", ["-w"], ["unknown flag '-w'"]);
	validateRejects("pr diff", ["--allow-escape-sequences"], ["unknown flag '--allow-escape-sequences'"]);
	validateRejects("issue view", ["--template", "x"], ["unknown flag '--template'"]);
});

// ── Separator and unknown tokens ─────────────────────────────────────────────

test("a literal -- is rejected: gh has no separator concept", () => {
	validateRejects("pr list", ["--"], ["unexpected argument '--'"]);
});

// ── auth status ───────────────────────────────────────────────────────────────

test("auth status: boolean flags pass through and tool-authored --json hosts is appended last", () => {
	assert.deepEqual(validateOk("auth status", ["--active"]), ["auth", "status", "--active", "--json", "hosts"]);
	assert.deepEqual(validateOk("auth status", ["-a"]), ["auth", "status", "-a", "--json", "hosts"]);
});

test("auth status: bare invocation appends --json hosts", () => {
	assert.deepEqual(validateOk("auth status", []), ["auth", "status", "--json", "hosts"]);
});

test("auth status: --hostname and --jq values are validated and kept in input order", () => {
	assert.deepEqual(validateOk("auth status", ["--hostname", "github.com"]), [
		"auth",
		"status",
		"--hostname",
		"github.com",
		"--json",
		"hosts",
	]);
	assert.deepEqual(validateOk("auth status", ["--jq", ".host"]), ["auth", "status", "--jq", ".host", "--json", "hosts"]);
	assert.deepEqual(validateOk("auth status", ["--jq", ".hosts[0].host"]), [
		"auth",
		"status",
		"--jq",
		".hosts[0].host",
		"--json",
		"hosts",
	]);
	assert.deepEqual(validateOk("auth status", ["-a", "--jq", ".hosts | add"]), [
		"auth",
		"status",
		"-a",
		"--jq",
		".hosts | add",
		"--json",
		"hosts",
	]);
});

test("auth status: attached --hostname=value form is accepted", () => {
	assert.deepEqual(validateOk("auth status", ["--hostname=github.com"]), [
		"auth",
		"status",
		"--hostname",
		"github.com",
		"--json",
		"hosts",
	]);
});

test("auth status: user-supplied --json hosts is tolerated and dropped", () => {
	assert.deepEqual(validateOk("auth status", ["--json", "hosts"]), ["auth", "status", "--json", "hosts"]);
	assert.deepEqual(validateOk("auth status", ["--json=hosts"]), ["auth", "status", "--json", "hosts"]);
	assert.deepEqual(validateOk("auth status", ["-a", "--json", "hosts"]), [
		"auth",
		"status",
		"-a",
		"--json",
		"hosts",
	]);
});

test("auth status: user-supplied --json with other fields is rejected with the reason", () => {
	validateRejects("auth status", ["--json", "hostname"], ["only supports fields 'hosts'", "got 'hostname'"]);
	validateRejects("auth status", ["--json"], ["only supports fields 'hosts'", "pass nothing"]);
	validateRejects("auth status", ["--json="], ["only supports fields 'hosts'", "got ''"]);
	validateRejects("auth status", ["--json=hostname"], ["only supports fields 'hosts'", "got 'hostname'"]);
});

test("auth status: other tool-authored flags are rejected as user input", () => {
	validateRejects("auth status", ["--show-token"], ["unknown flag '--show-token'"]);
	validateRejects("auth status", ["--template", "x"], ["unknown flag '--template'"]);
	validateRejects("auth status", ["-R", "owner/repo"], ["unknown flag '-R'"]);
	validateRejects("auth status", ["--repo", "owner/repo"], ["unknown flag '--repo'"]);
});

test("auth status: takes no positional arguments", () => {
	validateRejects("auth status", ["github.com"], ["takes no positional arguments"]);
	validateRejects("auth status", ["--"], ["unexpected argument '--'"]);
});

test("auth status: --hostname follows the filter-token rule", () => {
	validateRejects("auth status", ["--hostname"], ["flag --hostname requires a value"]);
	validateRejects("auth status", ["--hostname", ""], ["non-empty value without leading '-'"]);
	validateRejects("auth status", ["--hostname", "-x"], ["non-empty value without leading '-'"]);
	validateRejects("auth status", ["--hostname", "github example"], ["non-empty value without leading '-'"]);
});

test("auth status: --jq follows the existing jq rule", () => {
	validateRejects("auth status", ["--jq", ""], ["non-empty jq expression"]);
	validateRejects("auth status", ["--jq", ".a\u0000b"], ["non-empty jq expression"]);
});

test("auth status: no attached short form for -a", () => {
	validateRejects("auth status", ["-afoo"], ["unknown flag '-afoo'"]);
});

// ── pr checks (native) ───────────────────────────────────────────────────────

test("pr checks: selector, --required, and --jq pass through and tool-authored --json is appended last", () => {
	assert.deepEqual(validateOk("pr checks", []), [
		"pr",
		"checks",
		"--json",
		PR_CHECKS_JSON_FIELDS,
	]);
	assert.deepEqual(validateOk("pr checks", ["123", "--required"]), [
		"pr",
		"checks",
		"123",
		"--required",
		"--json",
		PR_CHECKS_JSON_FIELDS,
	]);
	assert.deepEqual(validateOk("pr checks", ["-R", "owner/repo", "feature-branch"]), [
		"pr",
		"checks",
		"-R",
		"owner/repo",
		"feature-branch",
		"--json",
		PR_CHECKS_JSON_FIELDS,
	]);
	assert.deepEqual(validateOk("pr checks", ["--jq", ".state"]), [
		"pr",
		"checks",
		"--jq",
		".state",
		"--json",
		PR_CHECKS_JSON_FIELDS,
	]);
	assert.deepEqual(validateOk("pr checks", ["-Rowner/repo", "42"]), [
		"pr",
		"checks",
		"-R",
		"owner/repo",
		"42",
		"--json",
		PR_CHECKS_JSON_FIELDS,
	]);
});

test("pr checks: -R/--repo without a selector is rejected before spawn", () => {
	validateRejects("pr checks", ["-R", "owner/repo"], ["-R/--repo requires a PR number or branch selector"]);
	validateRejects("pr checks", ["--repo", "owner/repo"], ["-R/--repo requires a PR number or branch selector"]);
	validateRejects("pr checks", ["-Rowner/repo"], ["-R/--repo requires a PR number or branch selector"]);
});

test("pr checks: watch/web/interval/fail-fast/template flags and attached forms are unknown", () => {
	validateRejects("pr checks", ["--watch"], ["unknown flag '--watch'"]);
	validateRejects("pr checks", ["-w"], ["unknown flag '-w'"]);
	validateRejects("pr checks", ["--interval", "3"], ["unknown flag '--interval'"]);
	validateRejects("pr checks", ["--fail-fast"], ["unknown flag '--fail-fast'"]);
	validateRejects("pr checks", ["--web"], ["unknown flag '--web'"]);
	validateRejects("pr checks", ["--template", "x"], ["unknown flag '--template'"]);
	validateRejects("pr checks", ["--required=true"], ["unknown flag '--required=true'"]);
});

test("pr checks: caller JSON selection is rejected; exact tool field list tolerated and dropped", () => {
	validateRejects("pr checks", ["--json", "name,state"], ["tool-authored", "caller field selection is rejected"]);
	validateRejects("pr checks", ["--json"], ["tool-authored", "pass nothing"]);
	validateRejects("pr checks", ["--json=name,state"], ["got 'name,state'"]);
	assert.deepEqual(validateOk("pr checks", ["--json", PR_CHECKS_JSON_FIELDS]), [
		"pr",
		"checks",
		"--json",
		PR_CHECKS_JSON_FIELDS,
	]);
	assert.deepEqual(validateOk("pr checks", [`--json=${PR_CHECKS_JSON_FIELDS}`]), [
		"pr",
		"checks",
		"--json",
		PR_CHECKS_JSON_FIELDS,
	]);
});

test("pr checks: positionals follow the PR-number/branch rule", () => {
	validateRejects("pr checks", ["123", "456"], ["at most 1 positional"]);
	validateRejects("pr checks", ["some branch"], ["expected a PR number or branch name"]);
	validateRejects("pr checks", ["--limit", "5"], ["unknown flag '--limit'"]);
});

// ── validateToolParams: discrimination and mixed-shape rejection ─────────────

test("validateToolParams routes native subcommands through the legacy argv contract", () => {
	const checked = validateToolParams({ subcommand: "pr list", args: ["--state", "open"] });
	assert.equal(checked.ok, true);
	if (checked.ok && checked.kind === "native") {
		assert.deepEqual(checked.argv, ["pr", "list", "--state", "open"]);
	} else {
		assert.fail("expected native");
	}
});

test("validateToolParams rejects mixed shapes in both directions", () => {
	for (const bad of [
		{ subcommand: "pr view", repo: "owner/repo" },
		{ subcommand: "auth status", jq: ".x" },
	]) {
		const checked = validateToolParams(bad);
		assert.equal(checked.ok, false, JSON.stringify(bad));
		if (!checked.ok) assert.ok(checked.reason.includes("unknown field"));
	}
	const apiWithArgs = validateToolParams({ subcommand: "repo contents", repo: "o/r", path: "", args: ["-x"] });
	assert.equal(apiWithArgs.ok, false);
	if (!apiWithArgs.ok) assert.ok(apiWithArgs.reason.includes("structured parameters, not an args array"));
});

test("validateToolParams rejects non-object params and unknown subcommands for both families", () => {
	assert.equal(validateToolParams(null).ok, false);
	assert.equal(validateToolParams("pr view").ok, false);
	assert.equal(validateToolParams([]).ok, false);
	const unknown = validateToolParams({ subcommand: "pr merge" });
	assert.equal(unknown.ok, false);
	if (!unknown.ok) {
		assert.ok(
			unknown.reason.includes(
				"pr view, pr diff, pr list, pr checks, issue view, issue list, auth status, run list, run view",
			),
		);
		assert.ok(unknown.reason.includes("repo contents, repo tree, commit checks, advisory view, check annotations"));
	}
});

// ── validateApiInvocation: contract validation ───────────────────────────────

function apiOk(params: Record<string, unknown>): Record<string, unknown> {
	const checked = validateToolParams(params);
	if (!checked.ok) assert.fail(`unexpected rejection: ${checked.reason}`);
	if (checked.kind !== "api") assert.fail("expected api");
	return checked.api as unknown as Record<string, unknown>;
}

function apiRejects(params: Record<string, unknown>, includes: string[]): void {
	const checked = validateToolParams(params);
	assert.equal(checked.ok, false, `expected rejection for: ${JSON.stringify(params)}`);
	if (!checked.ok) {
		for (const fragment of includes) {
			assert.ok(checked.reason.includes(fragment), `reason '${checked.reason}' must include '${fragment}'`);
		}
	}
}

test("repo contents: required repo and path, optional ref/lines/jq accepted", () => {
	assert.deepEqual(apiOk({ subcommand: "repo contents", repo: "owner/repo", path: "" }), {
		ok: true,
		op: "repo contents",
		repo: "owner/repo",
		path: "",
	});
	const withExtras = apiOk({
		subcommand: "repo contents",
		repo: "owner/repo",
		path: "src/main.rs",
		ref: "v1.2.3",
		start_line: 2,
		end_line: 10,
		jq: ".[] | .name",
	});
	assert.deepEqual(withExtras, {
		ok: true,
		op: "repo contents",
		repo: "owner/repo",
		path: "src/main.rs",
		ref: "v1.2.3",
		startLine: 2,
		endLine: 10,
		jq: ".[] | .name",
	});
});

test("repo contents: missing repo/path, host-prefixed repo, and unsafe lines are rejected", () => {
	apiRejects({ subcommand: "repo contents", repo: "owner/repo" }, ["path is required"]);
	apiRejects({ subcommand: "repo contents", path: "a.txt" }, ["repo is required"]);
	apiRejects({ subcommand: "repo contents", repo: "github.com/owner/repo", path: "" }, ["exactly OWNER/REPO on github.com"]);
	apiRejects({ subcommand: "repo contents", repo: "owner", path: "" }, ["exactly OWNER/REPO"]);
	apiRejects({ subcommand: "repo contents", repo: "owner/repo", path: "", start_line: 0 }, ["safe integer >= 1"]);
	apiRejects({ subcommand: "repo contents", repo: "owner/repo", path: "", end_line: 1.5 }, ["safe integer >= 1"]);
	apiRejects({ subcommand: "repo contents", repo: "owner/repo", path: "", start_line: 10, end_line: 2 }, ["start_line (10) must be <= end_line (2)"]);
	apiRejects({ subcommand: "repo contents", repo: "owner/repo", path: "", start_line: Number.MAX_SAFE_INTEGER + 1 }, ["safe integer >= 1"]);
});

test("repo contents/tree: path injection-test inputs are validated", () => {
	// Transportable-literal inputs are accepted (each segment is encoded).
	assert.equal(apiOk({ subcommand: "repo contents", repo: "o/r", path: "a{b}/c%d/e?f/g#h/-i/@j" }).path, "a{b}/c%d/e?f/g#h/-i/@j");
	// Structural rejections.
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: "/abs" }, ["must not start or end with '/'"]);
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: "a/" }, ["must not start or end with '/'"]);
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: "a//b" }, ["empty segments"]);
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: "." }, ["'.' or '..' segments"]);
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: "a/../b" }, ["'.' or '..' segments"]);
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: "a\u0000b" }, ["control characters"]);
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: "a\nb" }, ["control characters"]);
	// Lone surrogates cannot be transported literally.
	const withLoneSurrogate = { subcommand: "repo contents", repo: "o/r", path: "a\uD800b" };
	apiRejects(withLoneSurrogate, ["cannot be transported literally"]);
	// No newline smuggling via percent escapes: '%2F' stays a literal segment
	// (it encodes to '%252F'), so it cannot escape the segment structure.
	assert.equal(apiOk({ subcommand: "repo contents", repo: "o/r", path: "a%2Fb" }).path, "a%2Fb");
});

test("repo tree: recursive must be boolean; ref optional; jq accepted", () => {
	assert.deepEqual(apiOk({ subcommand: "repo tree", repo: "o/r" }), { ok: true, op: "repo tree", repo: "o/r" });
	assert.deepEqual(apiOk({ subcommand: "repo tree", repo: "o/r", recursive: false, path: "src", ref: "main" }), {
		ok: true,
		op: "repo tree",
		repo: "o/r",
		recursive: false,
		path: "src",
		ref: "main",
	});
	apiRejects({ subcommand: "repo tree", repo: "o/r", recursive: "yes" }, ["recursive must be a boolean"]);
});

test("commit checks: ref required; continuation shape validated", () => {
	assert.deepEqual(apiOk({ subcommand: "commit checks", repo: "o/r", ref: "main" }), {
		ok: true,
		op: "commit checks",
		repo: "o/r",
		ref: "main",
	});
	apiRejects({ subcommand: "commit checks", repo: "o/r" }, ["ref"]);
	apiRejects({ subcommand: "commit checks", repo: "o/r", ref: "" }, ["non-empty"]);
	apiRejects({ subcommand: "commit checks", repo: "o/r", ref: "a\u0000b" }, ["control characters"]);
	apiRejects({ subcommand: "commit checks", repo: "o/r", ref: "main", continuation: "!!!" }, ["not base64url"]);
	apiRejects({ subcommand: "commit checks", repo: "o/r", ref: "main", continuation: Buffer.from('{"v":2}').toString("base64url") }, ["unsupported version"]);
	apiRejects({ subcommand: "commit checks", repo: "o/r", ref: "main", continuation: Buffer.from("not json").toString("base64url") }, ["not decodable JSON"]);
	// A structurally valid v1 token is accepted here; semantic matching is api.ts's job.
	const good = apiOk({
		subcommand: "commit checks",
		repo: "o/r",
		ref: "main",
		continuation: Buffer.from(JSON.stringify({ v: 1, op: "commit checks", repo: "o/r", ref: "main", sha: "a".repeat(40), checks: { page: 1, done: true }, statuses: { page: 2, done: false } })).toString("base64url"),
	});
	assert.ok(typeof good.continuation === "string");
});

test("advisory view: exact identifiers only; GHSA rejects type and continuation; CVE types validated", () => {
	assert.deepEqual(apiOk({ subcommand: "advisory view", id: "CVE-2026-111943" }), {
		ok: true,
		op: "advisory view",
		id: "CVE-2026-111943",
	});
	assert.deepEqual(apiOk({ subcommand: "advisory view", id: "GHSA-2345-6789-cfgh" }), {
		ok: true,
		op: "advisory view",
		id: "GHSA-2345-6789-cfgh",
	});
	apiRejects({ subcommand: "advisory view", id: "cve-2026-111943" }, ["exact advisory identifier"]);
	apiRejects({ subcommand: "advisory view", id: "CVE-2026-abc" }, ["exact advisory identifier"]);
	apiRejects({ subcommand: "advisory view", id: "GHSA-0111-2222-3333" }, ["exact advisory identifier"]); // 0/1 not in GHSA alphabet
	apiRejects({ subcommand: "advisory view", id: "GHSA-2345-6789-cfgh", type: "reviewed" }, ["only valid for CVE lookups"]);
	apiRejects({ subcommand: "advisory view", id: "GHSA-2345-6789-cfgh", continuation: "abc" }, ["only valid for CVE searches"]);
	apiRejects({ subcommand: "advisory view", id: "CVE-2026-111943", type: "everything" }, ["reviewed|unreviewed|malware"]);
	assert.equal(apiOk({ subcommand: "advisory view", id: "CVE-2026-111943", type: "malware" }).type, "malware");
});

test("API operations: jq follows the legacy jq rule; unknown fields rejected per operation", () => {
	apiRejects({ subcommand: "repo tree", repo: "o/r", jq: "" }, ["non-empty expression"]);
	apiRejects({ subcommand: "repo tree", repo: "o/r", jq: ".a\u0000b" }, ["control characters"]);
	assert.equal(apiOk({ subcommand: "repo tree", repo: "o/r", jq: '.["include"]' }).jq, '.["include"]');
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: "", recursive: true }, ["unknown field 'recursive'"]);
	apiRejects({ subcommand: "commit checks", repo: "o/r", ref: "main", path: "x" }, ["unknown field 'path'"]);
	apiRejects({ subcommand: "advisory view", id: "CVE-2026-1", repo: "o/r" }, ["unknown field 'repo'"]);
});

test("API operations: full runtime validation applies to schema-bypassing calls", () => {
	// Numbers as strings, nulls, arrays in structured fields all reject.
	apiRejects({ subcommand: "repo contents", repo: 42, path: "" }, ["repo"]);
	apiRejects({ subcommand: "repo contents", repo: "o/r", path: null }, ["must be a string"]);
	apiRejects({ subcommand: "repo tree", repo: "o/r", ref: ["main"] }, ["must be a string"]);
	apiRejects({ subcommand: "advisory view", id: ["CVE-2026-1"] }, ["exact advisory identifier"]);
});

// ── run list ─────────────────────────────────────────────────────────────────

test("run list: flags pass through verbatim in input order", () => {
	assert.deepEqual(
		validateOk("run list", ["-b", "feature", "--workflow", "ci.yml", "--limit", "5", "--json", "name,conclusion"]),
		["run", "list", "-b", "feature", "--workflow", "ci.yml", "--limit", "5", "--json", "name,conclusion"],
	);
	assert.deepEqual(validateOk("run list", ["-a"]), ["run", "list", "-a"]);
	assert.deepEqual(validateOk("run list", ["--all", "-s", "completed"]), ["run", "list", "--all", "-s", "completed"]);
});

test("run list: --limit bounds are 1..1000, separate and attached forms", () => {
	assert.deepEqual(validateOk("run list", ["--limit", "1000"]), ["run", "list", "--limit", "1000"]);
	assert.deepEqual(validateOk("run list", ["-L", "50"]), ["run", "list", "-L", "50"]);
	assert.deepEqual(validateOk("run list", ["-L50"]), ["run", "list", "-L", "50"]);
	validateRejects("run list", ["--limit", "0"], ["between 1 and 1000"]);
	validateRejects("run list", ["--limit", "1001"], ["between 1 and 1000"]);
	validateRejects("run list", ["--limit", "abc"], ["between 1 and 1000"]);
	validateRejects("run list", ["--limit"], ["flag --limit requires a value"]);
});

test("run list: -R accepts the repo shape and rejects malformed values", () => {
	assert.deepEqual(validateOk("run list", ["-R", "owner/repo"]), ["run", "list", "-R", "owner/repo"]);
	assert.deepEqual(validateOk("run list", ["--repo", "github.com/owner/repo"]), [
		"run",
		"list",
		"--repo",
		"github.com/owner/repo",
	]);
	validateRejects("run list", ["-R", "owner"], ["requires [HOST/]OWNER/REPO"]);
	validateRejects("run list", ["-R", "owner repo"], ["requires [HOST/]OWNER/REPO"]);
});

test("run list: --json shape and --jq rules", () => {
	assert.deepEqual(validateOk("run list", ["--json", "databaseId,status"]), [
		"run",
		"list",
		"--json",
		"databaseId,status",
	]);
	validateRejects("run list", ["--json", "not a field list"], ["comma-separated list of field names"]);
	assert.deepEqual(validateOk("run list", ["--jq", ".[] | .name"]), ["run", "list", "--jq", ".[] | .name"]);
	validateRejects("run list", ["--jq", ""], ["non-empty jq expression"]);
	validateRejects("run list", ["--jq", ".a\u0000b"], ["non-empty jq expression"]);
});

test("run list: filter values follow the filter-token rule", () => {
	assert.deepEqual(validateOk("run list", ["--created", ">2026-01-01"]), ["run", "list", "--created", ">2026-01-01"]);
	validateRejects("run list", ["--branch", "-x"], ["non-empty value without leading '-'"]);
	validateRejects("run list", ["--created", "some date"], ["non-empty value without leading '-'"]);
	validateRejects("run list", ["--workflow", "a\tb"], ["non-empty value without leading '-'"]);
	validateRejects("run list", ["-c", ""], ["non-empty value without leading '-'"]);
	validateRejects("run list", ["-s"], ["flag -s requires a value"]);
});

test("run list: takes no positional arguments; -- and unknown flags are rejected", () => {
	validateRejects("run list", ["123"], ["takes no positional arguments"]);
	validateRejects("run list", ["--"], ["unexpected argument '--'"]);
	validateRejects("run list", ["--draft"], ["unknown flag '--draft'"]);
	validateRejects("run list", ["--exit-status"], ["unknown flag '--exit-status'"]);
});

// ── run view ─────────────────────────────────────────────────────────────────

test("run view: requires exactly one numeric run id; interactive selection is named as unsupported", () => {
	assert.deepEqual(validateOk("run view", ["12345"]), ["run", "view", "12345"]);
	validateRejects("run view", [], ["requires a numeric run id", "interactive selection is not supported"]);
	validateRejects("run view", ["main"], ["numeric run id", "interactive selection is not supported"]);
	validateRejects("run view", ["123", "456"], ["at most 1 positional"]);
	validateRejects("run view", ["12345678901x"], ["numeric run id"]);
});

test("run view: --attempt is bounded 1..1000", () => {
	assert.deepEqual(validateOk("run view", ["123", "--attempt", "1"]), ["run", "view", "123", "--attempt", "1"]);
	assert.deepEqual(validateOk("run view", ["123", "-a", "1000"]), ["run", "view", "123", "-a", "1000"]);
	validateRejects("run view", ["123", "--attempt", "0"], ["between 1 and 1000"]);
	validateRejects("run view", ["123", "--attempt", "1001"], ["between 1 and 1000"]);
	validateRejects("run view", ["123", "--attempt"], ["flag --attempt requires a value"]);
});

test("run view: --job accepts digits only, kept as a verbatim string beyond 2^53", () => {
	assert.deepEqual(validateOk("run view", ["123", "-j", "456789"]), ["run", "view", "123", "-j", "456789"]);
	const huge = "97354534680000000000";
	assert.deepEqual(validateOk("run view", ["123", "--job", huge]), ["run", "view", "123", "--job", huge]);
	validateRejects("run view", ["123", "--job", "abc"], ["flag --job requires a numeric job id, got 'abc'"]);
	validateRejects("run view", ["123", "--job", "12abc"], ["numeric job id"]);
	validateRejects("run view", ["123", "-j"], ["flag -j requires a value"]);
});

test("run view: log and verbose booleans; -R and --jq combine", () => {
	assert.deepEqual(validateOk("run view", ["123", "--log"]), ["run", "view", "123", "--log"]);
	assert.deepEqual(validateOk("run view", ["123", "--log-failed"]), ["run", "view", "123", "--log-failed"]);
	assert.deepEqual(validateOk("run view", ["123", "-v", "--verbose"]), ["run", "view", "123", "-v", "--verbose"]);
	assert.deepEqual(validateOk("run view", ["123", "-R", "owner/repo", "--jq", ".jobs"]), [
		"run",
		"view",
		"123",
		"-R",
		"owner/repo",
		"--jq",
		".jobs",
	]);
});

test("run view: excluded flags are unknown-flag rejections", () => {
	validateRejects("run view", ["123", "--web"], ["unknown flag '--web'"]);
	validateRejects("run view", ["123", "-w"], ["unknown flag '-w'"]);
	validateRejects("run view", ["123", "--template", "x"], ["unknown flag '--template'"]);
	validateRejects("run view", ["123", "-t", "x"], ["unknown flag '-t'"]);
	validateRejects("run view", ["123", "--exit-status"], ["unknown flag '--exit-status'"]);
});

// ── Flag collisions resolve per subcommand ─────────────────────────────────

test("collisions: -w is a value flag on run list only", () => {
	assert.deepEqual(validateOk("run list", ["-w", "ci.yml"]), ["run", "list", "-w", "ci.yml"]);
	validateRejects("run view", ["123", "-w", "ci.yml"], ["unknown flag '-w'"]);
	validateRejects("pr checks", ["-w"], ["unknown flag '-w'"]);
});

test("collisions: -c is a value on run list but stays boolean on pr view", () => {
	assert.deepEqual(validateOk("run list", ["-c", "abc123"]), ["run", "list", "-c", "abc123"]);
	assert.deepEqual(validateOk("pr view", ["-c"]), ["pr", "view", "-c"]);
});

test("collisions: -a is a value on run view but boolean on auth status and run list", () => {
	assert.deepEqual(validateOk("run view", ["123", "-a", "2"]), ["run", "view", "123", "-a", "2"]);
	assert.deepEqual(validateOk("auth status", ["-a"]), ["auth", "status", "-a", "--json", "hosts"]);
	assert.deepEqual(validateOk("run list", ["-a"]), ["run", "list", "-a"]);
});

test("run ls is not allowlisted (gh alias rejected as an unknown subcommand)", () => {
	const checked = validateToolParams({ subcommand: "run ls", args: [] });
	assert.equal(checked.ok, false);
	if (!checked.ok) assert.ok(checked.reason.includes("unknown subcommand 'run ls'"));
});

// ── logMode structured state ─────────────────────────────────────────────────

function logModeFor(args: string[]): boolean {
	const checked = validateToolParams({ subcommand: "run view", args });
	assert.equal(checked.ok, true);
	if (!checked.ok || checked.kind !== "native") assert.fail("expected native");
	return checked.logMode;
}

test("logMode is true only for validated --log/--log-failed boolean tokens", () => {
	assert.equal(logModeFor(["123", "--log"]), true);
	assert.equal(logModeFor(["123", "--log-failed"]), true);
	assert.equal(logModeFor(["123"]), false);
	assert.equal(logModeFor(["123", "-v"]), false);
	assert.equal(logModeFor(["123", "--jq", "--log"]), false);
	// The --jq VALUE "--log" stays intact in the emitted argv.
	assert.deepEqual(validateOk("run view", ["123", "--jq", "--log"]), ["run", "view", "123", "--jq", "--log"]);
});

// ── check annotations (API operation) validation ─────────────────────────────

test("check annotations: required repo and check_run_id, optional jq", () => {
	assert.deepEqual(apiOk({ subcommand: "check annotations", repo: "owner/repo", check_run_id: 42 }), {
		ok: true,
		op: "check annotations",
		repo: "owner/repo",
		checkRunId: 42,
	});
	assert.equal(apiOk({ subcommand: "check annotations", repo: "o/r", check_run_id: 7, jq: ".[].message" }).jq, ".[].message");
});

test("check annotations: missing or invalid check_run_id values are rejected", () => {
	apiRejects({ subcommand: "check annotations", repo: "o/r" }, ["check_run_id is required"]);
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: 0 }, ["safe integer >= 1"]);
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: -1 }, ["safe integer >= 1"]);
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: 1.5 }, ["safe integer >= 1"]);
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: Number.MAX_SAFE_INTEGER + 1 }, ["safe integer >= 1"]);
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: "5" }, ["check_run_id"]);
	apiRejects({ subcommand: "check annotations", check_run_id: 5 }, ["repo is required"]);
});

test("check annotations: unknown fields and continuation are rejected; jq rules apply", () => {
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: 5, ref: "main" }, ["unknown field 'ref'"]);
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: 5, continuation: "abc" }, ["unknown field 'continuation'"]);
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: 5, jq: "" }, ["non-empty expression"]);
	apiRejects({ subcommand: "check annotations", repo: "o/r", check_run_id: 5, jq: ".a\u0000b" }, ["control characters"]);
});

test("mixed shapes: check annotations rejects args arrays; native rejects structured fields", () => {
	const apiWithArgs = validateToolParams({ subcommand: "check annotations", repo: "o/r", check_run_id: 5, args: ["-x"] });
	assert.equal(apiWithArgs.ok, false);
	if (!apiWithArgs.ok) assert.ok(apiWithArgs.reason.includes("structured parameters, not an args array"));
	const nativeWithFields = validateToolParams({ subcommand: "run list", check_run_id: 5 });
	assert.equal(nativeWithFields.ok, false);
	if (!nativeWithFields.ok) assert.ok(nativeWithFields.reason.includes("unknown field 'check_run_id'"));
});

for (const subcommand of ["pr comments", "pr reviews"] as const) {
	test(`${subcommand}: required exact repo and positive safe integer pr`, () => {
		for (const pr of [1, Number.MAX_SAFE_INTEGER]) {
			assert.deepEqual(apiOk({ subcommand, repo: "OWNER/REPO", pr }), { ok: true, op: subcommand, repo: "OWNER/REPO", pr });
		}
		for (const repo of [undefined, "", "owner", "o/r/x", "https://github.com/o/r", "github.com/o/r", 42, null]) {
			apiRejects({ subcommand, repo, pr: 1 }, ["repo"]);
		}
		apiRejects({ subcommand, repo: "o/r" }, ["pr is required"]);
		for (const pr of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", null, true]) {
			apiRejects({ subcommand, repo: "o/r", pr }, ["safe integer >= 1"]);
		}
	});
	test(`${subcommand}: continuation and jq transport validation`, () => {
		const base = { subcommand, repo: "o/r", pr: 1 };
		const token = Buffer.from('{"v":1}').toString("base64url");
		assert.equal(apiOk({ ...base, continuation: token, jq: "length" }).continuation, token);
		for (const continuation of ["", "!", 1, null, "a".repeat(4097), Buffer.from('[]').toString("base64url"), Buffer.from('{"v":2}').toString("base64url"), Buffer.from('no json').toString("base64url")]) {
			apiRejects({ ...base, continuation }, ["continuation"]);
		}
		for (const jq of ["", ".a\u0000b", ".\nb", 1, null, false]) apiRejects({ ...base, jq }, ["jq"]);
	});
	test(`${subcommand}: unknown and mixed fields rejected before target validation`, () => {
		for (const field of ["args", "ref", "path", "check_run_id", "id", "type", "recursive", "start_line", "end_line", "page", "per_page", "endpoint", "host", "unknown"]) {
			apiRejects({ subcommand, repo: "o/r", pr: 1, [field]: field === "args" ? [] : "x" }, [field]);
		}
		for (const unrelated of [
			{ subcommand: "repo metadata", repo: "o/r" },
			{ subcommand: "repo contents", repo: "o/r", path: "" },
			{ subcommand: "repo tree", repo: "o/r" },
			{ subcommand: "commit checks", repo: "o/r", ref: "main" },
			{ subcommand: "advisory view", id: "CVE-2026-1234" },
			{ subcommand: "check annotations", repo: "o/r", check_run_id: 1 },
		]) apiRejects({ ...unrelated, pr: 1 }, ["unknown field 'pr'"]);
		const native = validateToolParams({ subcommand: "pr view", args: [], pr: 1 });
		assert.equal(native.ok, false);
		if (!native.ok) assert.ok(native.reason.includes("unknown field 'pr'"));
	});
}

// ── repo metadata (API operation) validation ─────────────────────────────────

test("repo metadata: required repo, optional jq, no other fields", () => {
	assert.deepEqual(apiOk({ subcommand: "repo metadata", repo: "owner/repo" }), {
		ok: true,
		op: "repo metadata",
		repo: "owner/repo",
	});
	assert.equal(apiOk({ subcommand: "repo metadata", repo: "o/r", jq: ".default_branch" }).jq, ".default_branch");
	apiRejects({ subcommand: "repo metadata" }, ["repo is required"]);
	apiRejects({ subcommand: "repo metadata", repo: "github.com/o/r" }, ["exactly OWNER/REPO on github.com"]);
	apiRejects({ subcommand: "repo metadata", repo: "o/r", ref: "main" }, ["unknown field 'ref'"]);
	apiRejects({ subcommand: "repo metadata", repo: "o/r", path: "" }, ["unknown field 'path'"]);
	apiRejects({ subcommand: "repo metadata", repo: "o/r", continuation: "abc" }, ["unknown field 'continuation'"]);
	apiRejects({ subcommand: "repo metadata", repo: "o/r", jq: "" }, ["non-empty expression"]);
	apiRejects({ subcommand: "repo metadata", repo: "o/r", jq: ".a\u0000b" }, ["control characters"]);
});

// ── issue comments (API operation) validation ────────────────────────────────

test("issue comments: required exact repo and positive safe integer issue", () => {
	for (const issue of [1, Number.MAX_SAFE_INTEGER]) {
		assert.deepEqual(apiOk({ subcommand: "issue comments", repo: "OWNER/REPO", issue }), {
			ok: true,
			op: "issue comments",
			repo: "OWNER/REPO",
			issue,
		});
	}
	for (const repo of [undefined, "", "owner", "o/r/x", "https://github.com/o/r", "github.com/o/r", 42, null]) {
		apiRejects({ subcommand: "issue comments", repo, issue: 1 }, ["repo"]);
	}
	apiRejects({ subcommand: "issue comments", repo: "o/r" }, ["issue is required"]);
	for (const issue of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", "https://github.com/o/r/issues/1", "main", null, true, false, [1], { number: 1 }]) {
		apiRejects({ subcommand: "issue comments", repo: "o/r", issue }, ["issue"]);
	}
});

test("issue comments: continuation and jq transport validation", () => {
	const base = { subcommand: "issue comments", repo: "o/r", issue: 1 };
	const token = Buffer.from('{"v":1}').toString("base64url");
	assert.equal(apiOk({ ...base, continuation: token, jq: "length" }).continuation, token);
	for (const continuation of ["", "!", 1, null, "a".repeat(4097), Buffer.from('[]').toString("base64url"), Buffer.from('{"v":2}').toString("base64url"), Buffer.from('no json').toString("base64url")]) {
		apiRejects({ ...base, continuation }, ["continuation"]);
	}
	for (const jq of ["", ".a\u0000b", ".\nb", 1, null, false]) apiRejects({ ...base, jq }, ["jq"]);
});

test("issue comments: unknown, mixed, and redirection-shaped fields rejected before target validation", () => {
	for (const field of ["pr", "args", "path", "ref", "start_line", "end_line", "recursive", "id", "type", "check_run_id", "page", "per_page", "endpoint", "host", "2>&1", "redirect", "unknown"]) {
		apiRejects({ subcommand: "issue comments", repo: "o/r", issue: 1, [field]: field === "args" ? [] : "x" }, [field]);
	}
	// issue is exclusive to this operation in both directions.
	for (const unrelated of [
		{ subcommand: "repo metadata", repo: "o/r" },
		{ subcommand: "repo contents", repo: "o/r", path: "" },
		{ subcommand: "repo tree", repo: "o/r" },
		{ subcommand: "commit checks", repo: "o/r", ref: "main" },
		{ subcommand: "advisory view", id: "CVE-2026-1234" },
		{ subcommand: "check annotations", repo: "o/r", check_run_id: 1 },
		{ subcommand: "pr comments", repo: "o/r", pr: 1 },
		{ subcommand: "pr reviews", repo: "o/r", pr: 1 },
	]) apiRejects({ ...unrelated, issue: 1 }, ["unknown field 'issue'"]);
	for (const native of ["pr view", "issue view", "run list"]) {
		const checked = validateToolParams({ subcommand: native, args: [], issue: 1 });
		assert.equal(checked.ok, false);
		if (!checked.ok) assert.ok(checked.reason.includes("unknown field 'issue'"));
	}
	// issue comments rejects a pr target rather than coercing it.
	apiRejects({ subcommand: "issue comments", repo: "o/r", issue: 1, pr: 1 }, ["unknown field 'pr'"]);
	// Bypassing the schema (direct structured params) still fails closed.
	apiRejects({ subcommand: "issue comments", repo: "o/r", issue: "1" }, ["issue"]);
	apiRejects({ subcommand: "issue comments", repo: "o/r", issue: 1, args: ["--json"] }, ["structured parameters, not an args array"]);
});

// ── issue timeline (API operation) validation ───────────────────────────────

test("issue timeline: required exact repo and positive safe integer issue", () => {
	for (const issue of [1, Number.MAX_SAFE_INTEGER]) {
		assert.deepEqual(apiOk({ subcommand: "issue timeline", repo: "OWNER/REPO", issue }), {
			ok: true,
			op: "issue timeline",
			repo: "OWNER/REPO",
			issue,
		});
	}
	for (const repo of [undefined, "", "owner", "o/r/x", "https://github.com/o/r", "github.com/o/r", 42, null]) {
		apiRejects({ subcommand: "issue timeline", repo, issue: 1 }, ["repo"]);
	}
	apiRejects({ subcommand: "issue timeline", repo: "o/r" }, ["issue is required"]);
	for (const issue of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", "https://github.com/o/r/issues/1", "main", null, true, false, [1], { number: 1 }]) {
		apiRejects({ subcommand: "issue timeline", repo: "o/r", issue }, ["issue"]);
	}
});

test("issue timeline: continuation and jq transport validation", () => {
	const base = { subcommand: "issue timeline", repo: "o/r", issue: 1 };
	const token = Buffer.from('{"v":1}').toString("base64url");
	assert.equal(apiOk({ ...base, continuation: token, jq: "length" }).continuation, token);
	for (const continuation of ["", "!", 1, null, "a".repeat(4097), Buffer.from('[]').toString("base64url"), Buffer.from('{"v":2}').toString("base64url"), Buffer.from('no json').toString("base64url")]) {
		apiRejects({ ...base, continuation }, ["continuation"]);
	}
	for (const jq of ["", ".a\u0000b", ".\nb", 1, null, false]) apiRejects({ ...base, jq }, ["jq"]);
});

test("issue timeline: unknown, mixed, and redirection-shaped fields rejected before target validation", () => {
	for (const field of ["pr", "args", "path", "ref", "start_line", "end_line", "recursive", "id", "type", "check_run_id", "page", "per_page", "endpoint", "host", "2>&1", "redirect", "unknown"]) {
		apiRejects({ subcommand: "issue timeline", repo: "o/r", issue: 1, [field]: field === "args" ? [] : "x" }, [field]);
	}
	// issue is accepted only by the issue-target operations; every other
	// operation rejects it, and issue timeline rejects a pr target.
	for (const unrelated of [
		{ subcommand: "repo metadata", repo: "o/r" },
		{ subcommand: "repo contents", repo: "o/r", path: "" },
		{ subcommand: "repo tree", repo: "o/r" },
		{ subcommand: "commit checks", repo: "o/r", ref: "main" },
		{ subcommand: "advisory view", id: "CVE-2026-1234" },
		{ subcommand: "check annotations", repo: "o/r", check_run_id: 1 },
		{ subcommand: "pr comments", repo: "o/r", pr: 1 },
		{ subcommand: "pr reviews", repo: "o/r", pr: 1 },
	]) apiRejects({ ...unrelated, issue: 1 }, ["unknown field 'issue'"]);
	for (const native of ["pr view", "issue view", "run list"]) {
		const checked = validateToolParams({ subcommand: native, args: [], issue: 1 });
		assert.equal(checked.ok, false);
		if (!checked.ok) assert.ok(checked.reason.includes("unknown field 'issue'"));
	}
	apiRejects({ subcommand: "issue timeline", repo: "o/r", issue: 1, pr: 1 }, ["unknown field 'pr'"]);
	assert.equal(apiOk({ subcommand: "issue comments", repo: "o/r", issue: 1 }).op, "issue comments");
	// Bypassing the schema (direct structured params) still fails closed.
	apiRejects({ subcommand: "issue timeline", repo: "o/r", issue: "1" }, ["issue"]);
	apiRejects({ subcommand: "issue timeline", repo: "o/r", issue: 1, args: ["--json"] }, ["structured parameters, not an args array"]);
});

// ── pr threads (API operation) validation ───────────────────────────────────

test("pr threads: required exact repo and positive safe integer pr", () => {
	for (const pr of [1, Number.MAX_SAFE_INTEGER]) {
		assert.deepEqual(apiOk({ subcommand: "pr threads", repo: "OWNER/REPO", pr }), {
			ok: true,
			op: "pr threads",
			repo: "OWNER/REPO",
			pr,
		});
	}
	for (const repo of [undefined, "", "owner", "o/r/x", "https://github.com/o/r", "github.com/o/r", 42, null]) {
		apiRejects({ subcommand: "pr threads", repo, pr: 1 }, ["repo"]);
	}
	apiRejects({ subcommand: "pr threads", repo: "o/r" }, ["pr is required"]);
	for (const pr of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", "https://github.com/o/r/pull/1", "main", null, true, false, [1]]) {
		apiRejects({ subcommand: "pr threads", repo: "o/r", pr }, ["pr"]);
	}
});

test("pr threads: continuation and jq transport validation", () => {
	const base = { subcommand: "pr threads", repo: "o/r", pr: 1 };
	const token = Buffer.from('{"v":1}').toString("base64url");
	assert.equal(apiOk({ ...base, continuation: token, jq: "length" }).continuation, token);
	for (const continuation of ["", "!", 1, null, "a".repeat(4097), Buffer.from('[]').toString("base64url"), Buffer.from('{"v":2}').toString("base64url"), Buffer.from('no json').toString("base64url")]) {
		apiRejects({ ...base, continuation }, ["continuation"]);
	}
	for (const jq of ["", ".a\u0000b", ".\nb", 1, null, false]) apiRejects({ ...base, jq }, ["jq"]);
});

test("pr threads: unknown, mixed, and redirection-shaped fields rejected before target validation", () => {
	for (const field of ["args", "ref", "first", "cursor", "resolved", "depth", "issue", "page", "per_page", "endpoint", "host", "2>&1", "unknown"]) {
		apiRejects({ subcommand: "pr threads", repo: "o/r", pr: 1, [field]: field === "args" ? [] : "x" }, [field]);
	}
	// pr is exclusive to the PR-target operations in both directions.
	for (const unrelated of [
		{ subcommand: "repo metadata", repo: "o/r" },
		{ subcommand: "repo contents", repo: "o/r", path: "" },
		{ subcommand: "repo tree", repo: "o/r" },
		{ subcommand: "commit checks", repo: "o/r", ref: "main" },
		{ subcommand: "advisory view", id: "CVE-2026-1234" },
		{ subcommand: "check annotations", repo: "o/r", check_run_id: 1 },
		{ subcommand: "issue comments", repo: "o/r", issue: 1 },
	]) apiRejects({ ...unrelated, pr: 1 }, ["unknown field 'pr'"]);
	for (const native of ["pr view", "issue view", "run list"]) {
		const checked = validateToolParams({ subcommand: native, args: [], pr: 1 });
		assert.equal(checked.ok, false);
		if (!checked.ok) assert.ok(checked.reason.includes("unknown field 'pr'"));
	}
	// Bypassing the schema (direct structured params) still fails closed.
	apiRejects({ subcommand: "pr threads", repo: "o/r", pr: "1" }, ["pr"]);
	apiRejects({ subcommand: "pr threads", repo: "o/r", pr: 1, args: ["--json"] }, ["structured parameters, not an args array"]);
});

// ── org team (API operation) validation ─────────────────────────────────────

test("org team: required org and slug, optional jq, no other fields", () => {
	assert.deepEqual(apiOk({ subcommand: "org team", org: "DataDog", slug: "serverless-azure-and-gcp" }), {
		ok: true,
		op: "org team",
		org: "DataDog",
		slug: "serverless-azure-and-gcp",
	});
	assert.equal(apiOk({ subcommand: "org team", org: "DataDog", slug: "s", jq: ".name" }).jq, ".name");
	// The regexes are permissive like API_REPO_RE: hyphens, dots, and
	// underscores round-trip literally.
	assert.equal(apiOk({ subcommand: "org team", org: "a-b", slug: "a.b_c-d" }).slug, "a.b_c-d");
	apiRejects({ subcommand: "org team", slug: "s" }, ["org is required"]);
	apiRejects({ subcommand: "org team", org: "DataDog" }, ["slug is required"]);
	for (const org of ["", 42, null, undefined, true, ["DataDog"]]) {
		apiRejects({ subcommand: "org team", org, slug: "s" }, ["org"]);
	}
	for (const slug of ["", 42, null, undefined, true, ["s"]]) {
		apiRejects({ subcommand: "org team", org: "DataDog", slug }, ["slug"]);
	}
	apiRejects({ subcommand: "org team", org: "Data.Dog", slug: "s" }, ["org"]);
});

test("org team: leading '@' and embedded '/' in slug are rejected with the bare-slug message", () => {
	for (const slug of ["@x", "@DataDog/team", "a/b", "DataDog/team", "@/team"]) {
		const checked = validateToolParams({ subcommand: "org team", org: "DataDog", slug });
		assert.equal(checked.ok, false, `expected rejection for slug '${slug}'`);
		if (!checked.ok) {
			assert.ok(checked.reason.includes("slug"), checked.reason);
			assert.ok(checked.reason.includes("bare team slug"), checked.reason);
		}
	}
	// Neither value is silently normalized: a leading '@' stays an error.
	apiRejects({ subcommand: "org team", org: "@DataDog", slug: "s" }, ["org"]);
});

test("org team: a '.' or '..' slug is rejected so no dot segment reaches the endpoint", () => {
	for (const slug of [".", ".."]) {
		apiRejects({ subcommand: "org team", org: "DataDog", slug }, ["slug must not be a '.' or '..' segment"]);
	}
	// A leading or embedded dot with other characters stays valid, and a longer
	// dot run is not a special segment: only a slug that IS a dot segment would
	// be normalized away by the server.
	assert.equal(apiOk({ subcommand: "org team", org: "DataDog", slug: ".team-1" }).slug, ".team-1");
	assert.equal(apiOk({ subcommand: "org team", org: "DataDog", slug: "a..b" }).slug, "a..b");
	assert.equal(apiOk({ subcommand: "org team", org: "DataDog", slug: "..." }).slug, "...");
});

test("org team: length caps at 39 for org and 100 for slug", () => {
	assert.equal(apiOk({ subcommand: "org team", org: "a".repeat(39), slug: "b".repeat(100) }).org, "a".repeat(39));
	apiRejects({ subcommand: "org team", org: "a".repeat(40), slug: "s" }, ["org must be at most 39 characters"]);
	apiRejects({ subcommand: "org team", org: "DataDog", slug: "b".repeat(101) }, ["slug must be at most 100 characters"]);
});

test("org team: jq follows the legacy jq rule; every sibling field is rejected", () => {
	const base = { subcommand: "org team", org: "DataDog", slug: "s" };
	for (const jq of ["", ".a\u0000b", ".\nb", 1, null, false]) apiRejects({ ...base, jq }, ["jq"]);
	for (const field of ["repo", "pr", "issue", "check_run_id", "id", "type", "ref", "path", "start_line", "end_line", "recursive", "continuation", "page", "per_page", "endpoint", "host", "2>&1", "redirect", "unknown"]) {
		apiRejects({ ...base, [field]: "x" }, [`unknown field '${field}'`]);
	}
	// An args array is rejected by the shape discriminator before per-field
	// validation, so its message is the structured-parameters one.
	apiRejects({ ...base, args: ["--json"] }, ["structured parameters, not an args array"]);
});

test("org team: org and slug are rejected on every other API operation", () => {
	const others: Array<Record<string, unknown>> = [
		{ subcommand: "repo metadata", repo: "o/r" },
		{ subcommand: "repo contents", repo: "o/r", path: "" },
		{ subcommand: "repo tree", repo: "o/r" },
		{ subcommand: "commit checks", repo: "o/r", ref: "main" },
		{ subcommand: "advisory view", id: "CVE-2026-1234" },
		{ subcommand: "check annotations", repo: "o/r", check_run_id: 1 },
		{ subcommand: "pr comments", repo: "o/r", pr: 1 },
		{ subcommand: "pr reviews", repo: "o/r", pr: 1 },
		{ subcommand: "pr threads", repo: "o/r", pr: 1 },
		{ subcommand: "issue comments", repo: "o/r", issue: 1 },
	];
	for (const unrelated of others) {
		apiRejects({ ...unrelated, org: "DataDog" }, ["unknown field 'org'"]);
		apiRejects({ ...unrelated, slug: "s" }, ["unknown field 'slug'"]);
	}
});

// ── pr batch (API operation) validation ─────────────────────────────────────

test("pr batch: required non-empty targets, a default field set, optional account and jq", () => {
	assert.deepEqual(apiOk({ subcommand: "pr batch", targets: ["owner/repo#123"] }), {
		ok: true,
		op: "pr batch",
		targets: ["owner/repo#123"],
		fields: ["number", "title", "state", "isDraft", "url", "updatedAt", "headRefName", "reviewDecision", "mergeStateStatus", "mergeable"],
	});
	const withExtras = apiOk({ subcommand: "pr batch", targets: ["o/r#1", "o/r#2"], fields: ["number", "files"], account: "lucaspimentel", jq: ".[]" });
	assert.deepEqual(withExtras["fields"], ["number", "files"]);
	assert.equal(withExtras["account"], "lucaspimentel");
	assert.equal(withExtras["jq"], ".[]");
});

test("pr batch: target grammar rejects bare numbers, URLs, host prefixes, and duplicates", () => {
	apiRejects({ subcommand: "pr batch", targets: [] }, ["targets is required"]);
	apiRejects({ subcommand: "pr batch" }, ["targets is required"]);
	apiRejects({ subcommand: "pr batch", targets: "o/r#1" }, ["targets is required"]);
	apiRejects({ subcommand: "pr batch", targets: [123] }, ["every target must be a string"]);
	for (const bad of ["123", "https://github.com/o/r/pull/1", "o/r", "github.com/o/r#1", "o/r#0", "o/r#-1", "o/r#1x", "o/r#", "#1"]) {
		apiRejects({ subcommand: "pr batch", targets: [bad] }, ["OWNER/REPO#N"]);
	}
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1", "o/r#1"] }, ["duplicate target"]);
});

test("pr batch: the target cap is enforced", () => {
	const fifteen = Array.from({ length: 15 }, (_, i) => `o/r#${i + 1}`);
	assert.equal((apiOk({ subcommand: "pr batch", targets: fifteen })["targets"] as string[]).length, 15);
	apiRejects({ subcommand: "pr batch", targets: [...fifteen, "o/r#16"] }, ["at most 15 entries"]);
});

test("pr batch: field shape, the rejected names, and empty lists", () => {
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], fields: [] }, ["non-empty array"]);
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], fields: [42] }, ["gh --json field name"]);
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], fields: ["num ber"] }, ["gh --json field name"]);
	for (const rejected of ["projectCards", "projectItems", "reactionGroups"]) {
		apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], fields: [rejected] }, [`field '${rejected}' is not supported`]);
	}
});

test("pr batch: account shape and unknown fields", () => {
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], account: "" }, ["account must be non-empty"]);
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], account: "a/b" }, ["bare GitHub login"]);
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], continuation: "x" }, ["unknown field 'continuation'"]);
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], repo: "o/r" }, ["unknown field 'repo'"]);
});

// ── account shape (shared by every API operation that accepts one) ──────────

test("account shape accepts an EMU login, which is a login plus an underscore shortcode", () => {
	// `lucas-pimentel_ddog` is a real github.com login: an EMU username is
	// `{login}_{enterprise shortcode}`, so an underscore is ordinary. The
	// organization rule (letters, digits, hyphens only) must not be reused.
	const emu = apiOk({ subcommand: "pr batch", targets: ["o/r#1"], account: "lucas-pimentel_ddog" });
	assert.equal(emu["account"], "lucas-pimentel_ddog");
	assert.equal(apiOk({ subcommand: "pr batch", targets: ["o/r#1"], account: "a-b_c" })["account"], "a-b_c");
});

test("account shape rejects a separator at either end and any other character", () => {
	for (const bad of ["-lead", "trail-", "_lead", "trail_", "a/b", "a b", "a.b", "@a", "a@b"]) {
		apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], account: bad }, ["account must be a bare GitHub login"]);
	}
});

test("account length is capped on its own bound, not the organization bound", () => {
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], account: "a".repeat(65) }, ["at most 64 characters"]);
	assert.equal(apiOk({ subcommand: "pr batch", targets: ["o/r#1"], account: "a".repeat(64) })["account"], "a".repeat(64));
});

test("account: accepted by every API operation, rejected by every native subcommand", () => {
	for (const op of API_OPERATIONS) {
		// Ops with required parameters fail on those instead; the point here is
		// that `account` itself is never the unknown field.
		const checked = validateToolParams({ subcommand: op, account: "lucaspimentel" });
		if (!checked.ok) {
			assert.ok(
				!checked.reason.includes("unknown field 'account'"),
				`${op} must accept account, got: ${checked.reason}`,
			);
		}
	}
	// Every native subcommand rejects every structured field, not just the ones
	// this change added.
	for (const native of [...SUBCOMMANDS]) {
		for (const [field, value] of [["account", "lucaspimentel"], ["org", "DataDog"], ["slug", "s"]] as const) {
			const checked = validateToolParams({ subcommand: native, args: [], [field]: value });
			assert.equal(checked.ok, false, `native '${native}' must reject ${field}`);
			if (!checked.ok) assert.ok(checked.reason.includes(`unknown field '${field}'`), checked.reason);
		}
	}
});

test("pr batch: structured shape rejects args, and its fields are rejected elsewhere", () => {
	apiRejects({ subcommand: "pr batch", targets: ["o/r#1"], args: [] }, ["takes structured parameters, not an args array"]);
	apiRejects({ subcommand: "org team", org: "o", slug: "s", targets: ["o/r#1"] }, ["unknown field 'targets'"]);
	apiRejects({ subcommand: "pr view", args: [], targets: ["o/r#1"] }, ["unknown field 'targets'"]);
});

test("job logs: required repo and digits job_id (or safe integer), optional account", () => {
	assert.deepEqual(apiOk({ subcommand: "job logs", repo: "DataDog/datadog-lambda-extension", job_id: "121616708699" }), {
		ok: true,
		op: "job logs",
		repo: "DataDog/datadog-lambda-extension",
		jobId: "121616708699",
	});
	assert.deepEqual(apiOk({ subcommand: "job logs", repo: "DataDog/datadog-lambda-extension", job_id: 121616708699 }), {
		ok: true,
		op: "job logs",
		repo: "DataDog/datadog-lambda-extension",
		jobId: "121616708699",
	});
	assert.equal(apiOk({ subcommand: "job logs", repo: "o/r", job_id: "9223372036854775807" })["jobId"], "9223372036854775807");
	assert.equal(apiOk({ subcommand: "job logs", repo: "o/r", job_id: "121616708699", account: "lucaspimentel" })["account"], "lucaspimentel");

	apiRejects({ subcommand: "job logs", repo: "o/r", job_id: 2 ** 53 }, ["exceeds 2^53", "pass it as a digits string"]);
	apiRejects({ subcommand: "job logs", repo: "o/r", job_id: 2 ** 53 + 2 }, ["exceeds 2^53", "pass it as a digits string"]);
	apiRejects({ subcommand: "job logs", repo: "o/r" }, ["job_id is required"]);
	for (const bad of ["", "0", "-1", "+1", "1.5", "12a", " 1", "1".repeat(20), "https://github.com/o/r/actions/runs/1/job/2", "main", "a/b"]) {
		apiRejects({ subcommand: "job logs", repo: "o/r", job_id: bad }, ["job_id"]);
	}
	for (const bad of [0, -1, 1.5, Number.NaN, true, null, [], {}]) {
		apiRejects({ subcommand: "job logs", repo: "o/r", job_id: bad }, ["job_id"]);
	}
	apiRejects({ subcommand: "job logs", job_id: "121616708699" }, ["repo is required"]);
	apiRejects({ subcommand: "job logs", repo: "github.com/o/r", job_id: "121616708699" }, ["OWNER/REPO"]);
	for (const f of ["jq", "continuation", "ref", "path", "start_line", "end_line", "pr", "issue", "check_run_id", "id", "run_id", "step", "page", "unknown"]) {
		apiRejects({ subcommand: "job logs", repo: "o/r", job_id: "121616708699", [f]: "x" }, [`unknown field '${f}'`]);
	}
	apiRejects({ subcommand: "job logs", repo: "o/r", job_id: "121616708699", args: [] }, ["takes structured parameters"]);
	for (const op of API_OPERATIONS) {
		if (op === "job logs") continue;
		const checked = validateToolParams({ subcommand: op, job_id: "121616708699" });
		assert.equal(checked.ok, false, `${op} must reject job_id`);
		if (!checked.ok) assert.ok(checked.reason.includes("unknown field 'job_id'"), `${op}: ${checked.reason}`);
	}
	for (const native of [...SUBCOMMANDS]) {
		const checked = validateToolParams({ subcommand: native, args: [], job_id: "121616708699" });
		assert.equal(checked.ok, false, `${native} must reject job_id`);
		if (!checked.ok) assert.ok(checked.reason.includes("unknown field 'job_id'"), `${native}: ${checked.reason}`);
	}
});
