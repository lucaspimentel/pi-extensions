import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeConfig } from "../extensions/guard/policy/config.ts";
import { parseToolRule, toolRuleMatches, parseRule, ruleMatches } from "../extensions/guard/policy/rules.ts";
import { adaptStructuredCall, decideStructuredCall, STRUCTURED_ADAPTERS } from "../extensions/guard/policy/structured.ts";

test("general rules merge in scope order, preserving valid siblings and reporting malformed entries", () => {
	const result = mergeConfig({ toolRules: { allow: [{ tool: "read", subject: "a" }, null, { tool: "read", match: "glob" }], deny: "bad" } } as any,
		{ toolRules: { allow: [{ tool: "read", subject: "a" }], ask: [{ tool: "write" }], unknown: [] } } as any, "/work");
	assert.deepEqual(result.toolRules, { allow: [{ tool: "read", subject: "a" }, { tool: "read", subject: "a" }], deny: [], ask: [{ tool: "write" }] });
	assert.equal(result.warnings.length, 4);
	assert.equal(result.toolRulesInvalid, true);
	assert.ok(result.warnings.some((w) => w.includes("user toolRules.allow[1]")));
	assert.ok(result.warnings.some((w) => w.includes("project toolRules.unknown")));
	assert.deepEqual(mergeConfig({}, {}, "/work").toolRules, { allow: [], deny: [], ask: [] });
	assert.equal(mergeConfig({}, {}, "/work").toolRulesInvalid, false);
	assert.equal(mergeConfig({ toolRules: [] } as any, {}, "/work").warnings.length, 1);
});

test("general rules validate strictly and distinguish absent, empty, and exact subjects", () => {
	for (const invalid of [null, [], {}, { tool: "" }, { tool: " a " }, { tool: "a", subject: null }, { tool: "a", match: "exact" }, { tool: "a", subject: "x", match: "regex" }, { tool: "a", extra: true }]) {
		assert.equal(parseToolRule(invalid), null);
	}
	const all = parseToolRule({ tool: "a" })!;
	assert.equal(toolRuleMatches(all, "a"), true);
	assert.equal(toolRuleMatches(all, "A", "x"), false);
	const exact = parseToolRule({ tool: "a", subject: "*?" })!;
	assert.equal(toolRuleMatches(exact, "a", "*?"), true);
	assert.equal(toolRuleMatches(exact, "a", "xx"), false);
	const empty = parseToolRule({ tool: "a", subject: "" })!;
	assert.equal(toolRuleMatches(empty, "a", ""), true);
	assert.equal(toolRuleMatches(empty, "a"), false);
});

test("general glob rules match whole subjects case-sensitively including newlines", () => {
	const rule = parseToolRule({ tool: "a", subject: "x*[?]", match: "glob" })!;
	assert.equal(toolRuleMatches(rule, "a", "x\n[z]"), true);
	assert.equal(toolRuleMatches(rule, "a", "X[z]"), false);
	assert.equal(toolRuleMatches(rule, "a", "x[z]\n"), false);
});

test("structured adapters reject malformed output and production enrolls the fs, git, and gh tools", () => {
	assert.deepEqual([...STRUCTURED_ADAPTERS.keys()].sort(), ["fs_list", "fs_manage", "gh_write", "git_read", "git_write"]);
	for (const call of [null, {}, { identity: "x", effects: [] }, { identity: "x", effects: [{ kind: "local-write", path: "", subject: "x" }] }]) {
		assert.throws(() => adaptStructuredCall(() => call as any, {}, "/work"));
	}
});

test("structured decisions aggregate safety and rule effects without bypassing gates", async () => {
	const call = adaptStructuredCall(() => ({ identity: "copy", effects: [
		{ kind: "local-read", path: "/work/a", subject: "read:a" },
		{ kind: "local-write", path: "/work/b", subject: "write:b" },
	] }), {}, "/work");
	const config = mergeConfig({ toolRules: { allow: [{ tool: "copy", subject: "read:a" }, { tool: "copy", subject: "write:b" }] } }, {}, "/work");
	assert.equal((await decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" }))).action, "allow");
	assert.equal((await decideStructuredCall("copy", call, config, (effect) => ({ action: effect.kind === "local-write" ? "prompt" : "allow", reason: "gate" }))).action, "prompt");
	config.toolRules.ask.push({ tool: "copy", subject: "read:a" });
	config.toolRules.deny.push({ tool: "copy", subject: "write:b" });
	assert.equal((await decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" }))).action, "deny");
	config.toolRules.ask.length = 0;
	config.toolRules.deny.length = 0;
	config.toolRulesInvalid = true;
	assert.equal((await decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" }))).action, "deny");
});

test("decideStructuredCall auto-allows safe local-read effects without an allow rule", async () => {
	const readCall = adaptStructuredCall(() => ({ identity: "read", effects: [{ kind: "local-read", path: "/work/a", subject: "ls:/work/a" }] }), {}, "/work");
	const writeCall = adaptStructuredCall(() => ({ identity: "write", effects: [{ kind: "local-write", path: "/work/b", subject: "mkdir:/work/b" }] }), {}, "/work");
	const empty = mergeConfig({}, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, empty, () => ({ action: "allow", reason: "safe" })).action, "allow");
	assert.equal(decideStructuredCall("fs_manage", writeCall, empty, () => ({ action: "allow", reason: "safe" })).action, "prompt");

	const withAsk = mergeConfig({ toolRules: { ask: [{ tool: "fs_list", subject: "ls:/work/a" }] } }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withAsk, () => ({ action: "allow", reason: "safe" })).action, "prompt");

	const withDeny = mergeConfig({ toolRules: { deny: [{ tool: "fs_list", subject: "ls:/work/a" }] } }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withDeny, () => ({ action: "allow", reason: "safe" })).action, "deny");

	const withAllow = mergeConfig({ toolRules: { allow: [{ tool: "fs_list", subject: "ls:/work/a" }, { tool: "fs_manage", subject: "mkdir:/work/b" }] } }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withAllow, () => ({ action: "prompt", reason: "outside read roots" })).action, "prompt");
	assert.equal(decideStructuredCall("fs_manage", writeCall, withAllow, () => ({ action: "allow", reason: "safe" })).action, "allow");
});

test("shell rule matching retains optional space-star and case-insensitivity", () => {
	const rule = parseRule("HostBash(git status *)")!;
	assert.equal(ruleMatches(rule, "host_bash", { command: "GIT STATUS" }), true);
	assert.equal(ruleMatches(rule, "hostbash", { command: "git status -s" }), true);
});
