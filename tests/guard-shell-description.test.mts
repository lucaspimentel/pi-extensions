// Unit tests for guard's bash tool description and the read-tool routing
// clause. The clause names a read tool only when the request's loadout can
// reach it; the expansion note renders only where the host shell prompts.
//
// Run: node --test tests/guard-shell-description.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";

import { HOST_SHELL_EXPANSION_NOTE, SHELL_TOOL_GUIDELINES, bashToolDescription, readToolRoutingClause } from "../extensions/guard/tools/shell.ts";

test("bashToolDescription describes the host shell and the research restriction", () => {
	const text = bashToolDescription("NATIVE");
	assert.match(text, /^Host shell: runs on the host/);
	assert.ok(text.includes("NATIVE"), "the native text is kept");
	assert.match(text, /the research profile runs only read-only-tier commands/);
	assert.ok(text.endsWith("Subject to HostBash rules and guard profile (the research profile runs only read-only-tier commands)."));
});

test("the read-tool clause sits before the HostBash rules sentence", () => {
	const clause = "GitHub reads are gh_read, not a shell.";
	const text = bashToolDescription("NATIVE", false, clause);
	assert.ok(text.indexOf(clause) > text.indexOf("NATIVE"));
	assert.ok(text.indexOf(clause) < text.indexOf("Subject to HostBash rules"));
	assert.equal(bashToolDescription("NATIVE", false, "  "), bashToolDescription("NATIVE"), "a blank clause changes nothing");
	assert.equal(bashToolDescription("NATIVE", false, ` ${clause} `), bashToolDescription("NATIVE", false, clause), "a padded clause is normalized");
});

test("the expansion note appears only where the host shell prompts", () => {
	const gated = bashToolDescription("NATIVE", true);
	assert.ok(gated.endsWith(` ${HOST_SHELL_EXPANSION_NOTE}`));
	assert.doesNotMatch(bashToolDescription("NATIVE"), /expands \$VAR/);
	const withClause = bashToolDescription("NATIVE", true, "GitHub reads are gh_read, not a shell.");
	assert.ok(withClause.includes(`GitHub reads are gh_read, not a shell. Subject to HostBash rules`));
	assert.ok(withClause.endsWith(HOST_SHELL_EXPANSION_NOTE));
});

test("readToolRoutingClause names only the read tools this request can reach", () => {
	const tools = (...names: string[]) => names.map((name) => ({ name }));
	const declared = (names: string[]) => ({ declared: tools(...names), callable: [] });
	const callable = (names: string[]) => ({ declared: [], callable: tools(...names) });
	const fanOut = "GitHub reads are gh_read, not a shell: fan several reads out from one codemode script.";
	assert.equal(readToolRoutingClause(declared(["gh_read", "codemode"])), fanOut, "gh_read declared with codemode: the fan-out sentence");
	assert.equal(readToolRoutingClause(declared(["gh_read"])), "GitHub reads are gh_read, not a shell.", "gh_read declared without codemode: no invitation to a codemode call");
	assert.equal(
		readToolRoutingClause(callable(["gh_read"])),
		"GitHub reads (including auth status) are gh_read from one codemode script, not a shell.",
		"gh_read reachable only from codemode",
	);
	assert.equal(readToolRoutingClause(declared(["git_read"])), "Local git reads are git_read.", "git_read declared");
	assert.equal(readToolRoutingClause(callable(["git_read"])), "Local git reads are git_read from one codemode script.", "git_read reachable only from codemode");
	assert.equal(
		readToolRoutingClause(declared(["gh_read", "git_read"])),
		"GitHub reads are gh_read, not a shell. Local git reads are git_read.",
		"both declared: GitHub first, then git",
	);
	// Membership only: the loadout order cannot change the clause, so an
	// unchanged loadout yields identical text and cannot churn the payload.
	assert.equal(
		readToolRoutingClause(declared(["codemode", "git_read", "gh_read"])),
		readToolRoutingClause(declared(["gh_read", "git_read", "codemode"])),
		"the clause depends on the reachable set, not its order",
	);
	assert.equal(
		readToolRoutingClause(callable(["git_read", "gh_read"])),
		readToolRoutingClause(callable(["gh_read", "git_read"])),
		"callable order does not change the clause either",
	);
	assert.equal(readToolRoutingClause(declared(["read", "bash"])), "", "neither read tool: no clause");
	assert.equal(readToolRoutingClause(undefined), "", "an absent loadout yields the empty string");
	assert.equal(readToolRoutingClause(null), "", "a null loadout yields the empty string");
	assert.equal(readToolRoutingClause({} as never), "", "a malformed loadout yields the empty string rather than throwing");
	assert.equal(readToolRoutingClause({ declared: "gh_read", callable: [] } as never), "", "a non-array declared field is skipped, not thrown on");
	assert.equal(readToolRoutingClause({ declared: [], callable: null } as never), "", "a null callable field is skipped, not thrown on");
	assert.equal(readToolRoutingClause({ declared: [undefined as never], callable: [] } as never), "", "an undefined entry is skipped, not thrown on");
});

test("SHELL_TOOL_GUIDELINES steers active-login checks away from gh api user without naming read tools", () => {
	assert.equal(SHELL_TOOL_GUIDELINES.length, 1);
	const bullet = SHELL_TOOL_GUIDELINES[0];
	assert.doesNotMatch(bullet, /\bgh_read\b|\bgit_read\b/, "remains tool-name-free");
	assert.match(bullet, /dedicated read tools, not the shell/);
	assert.ok(bullet.includes("auth status"), "mentions auth status");
	assert.ok(bullet.includes("['--hostname', 'github.com', '--active']"), "names explicit auth status args");
	assert.ok(bullet.includes("gh auth status --hostname github.com --active"), "names shell fallback when no GitHub read tool is loaded");
	assert.ok(bullet.includes("gh api user --jq .login"), "explicitly steers away from gh api user --jq .login");
});

