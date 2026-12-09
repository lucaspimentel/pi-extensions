import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeConfig } from "../extensions/guard/policy/config.ts";
import { parseToolRule, toolRuleMatches, parseRule, ruleMatches } from "../extensions/guard/policy/rules.ts";
import { adaptStructuredCall, decideStructuredCall, executionIdentity, STRUCTURED_ADAPTERS, type StructuredCall } from "../extensions/guard/policy/structured.ts";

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
	const effect = { kind: "local-write", path: "/work/a", subject: "write:a", label: "write" };
	const rejections: [unknown, RegExp][] = [
		[null, /invalid structured call$/],
		[{}, /invalid structured call$/],
		[{ identity: "x", effects: [] }, /invalid structured call$/],
		[{ identity: "x", effects: [effect] }, /summary/],
		[{ identity: "x", summary: "   ", effects: [effect] }, /summary/],
		[{ identity: "x", summary: "write a", summaryCoversEffects: "yes", effects: [effect] }, /summaryCoversEffects/],
		[{ identity: "x", summary: "write a", effects: [{ ...effect, label: "  " }] }, /label/],
		[{ identity: "x", summary: "write a", effects: [{ kind: "local-write", path: "/work/a", subject: "write:a" }] }, /label/],
		[{ identity: "x", summary: "write a", effects: [{ ...effect, path: " " }] }, /path or kind/],
	];
	for (const [call, pattern] of rejections) {
		assert.throws(() => adaptStructuredCall(() => structuredClone(call) as any, {}, "/work"), pattern);
	}
});

test("execution identity ignores display text and follows the execution arguments", () => {
	const base: StructuredCall = {
		identity: "move",
		summary: "move ./a to ./b",
		effects: [
			{ kind: "local-write", path: "/work/a", subject: "move:source:/work/a", label: "move from" },
			{ kind: "local-write", path: "/work/b", subject: "move:destination:/work/b", label: "move to" },
		],
	};
	const cosmetic: StructuredCall = { ...base, summary: "move things around", summaryCoversEffects: true, effects: base.effects.map((effect) => ({ ...effect, label: "renamed label" })) as any };
	assert.equal(executionIdentity(base), executionIdentity(cosmetic));
	const changedSubject: StructuredCall = { ...base, effects: [base.effects[0], { ...base.effects[1], subject: "move:destination:/work/c" }] as any };
	const changedPath: StructuredCall = { ...base, effects: [base.effects[0], { ...base.effects[1], path: "/work/c" }] as any };
	assert.notEqual(executionIdentity(base), executionIdentity(changedSubject));
	assert.notEqual(executionIdentity(base), executionIdentity(changedPath));
});

test("display fields are never read by authorization", () => {
	// Throwing getters: any read while deciding or comparing identities fails loudly.
	const boom = () => {
		throw new Error("display field read");
	};
	const effect = { kind: "local-write" as const, path: "/work/a", subject: "write:a" } as any;
	Object.defineProperty(effect, "label", { get: boom, enumerable: true });
	const call = { identity: "write", effects: [effect] } as any;
	Object.defineProperty(call, "summary", { get: boom, enumerable: true });
	const withRules = mergeConfig({ toolRules: { allow: [{ tool: "write", subject: "write:a" }] } }, {}, "/work");
	assert.doesNotThrow(() => executionIdentity(call));
	assert.equal(decideStructuredCall("write", call, withRules, () => ({ action: "allow", reason: "safe" })).action, "allow");
	assert.equal(decideStructuredCall("write", call, mergeConfig({}, {}, "/work"), () => ({ action: "prompt", reason: "gate" })).action, "prompt");
});

test("structured decisions keep the subject in the reason and drop it from the headline", () => {
	const call = adaptStructuredCall(() => ({ identity: "copy", summary: "copy a to b", effects: [
		{ kind: "local-read", path: "/work/a", subject: "read:a", label: "read" },
		{ kind: "local-write", path: "/work/b", subject: "write:b", label: "write" },
	] }), {}, "/work");
	const allowed = mergeConfig({ toolRules: { allow: [{ tool: "copy", subject: "read:a" }, { tool: "copy", subject: "write:b" }] } }, {}, "/work");
	const asked = mergeConfig({ toolRules: { allow: [{ tool: "copy", subject: "write:b" }], ask: [{ tool: "copy", subject: "read:a" }] } }, {}, "/work");
	const denied = mergeConfig({ toolRules: { deny: [{ tool: "copy", subject: "read:a" }, { tool: "copy", subject: "write:b" }] } }, {}, "/work");
	const safe = () => ({ action: "allow" as const, reason: "safe" });
	assert.deepEqual(decideStructuredCall("copy", call, allowed, safe), { action: "allow", reason: "all structured effects allowed", headline: "all structured effects allowed" });
	// The local read is auto-allowed, so the first prompting effect is the write.
	assert.deepEqual(decideStructuredCall("copy", call, mergeConfig({}, {}, "/work"), safe), { action: "prompt", reason: "structured tool requires approval: write:b", headline: "requires approval" });
	assert.deepEqual(decideStructuredCall("copy", call, asked, safe), { action: "prompt", reason: "tool rule asks for read:a", headline: "a tool rule asks for approval" });
	assert.deepEqual(decideStructuredCall("copy", call, denied, safe), { action: "deny", reason: "tool rule denies read:a", headline: "denied by a tool rule" });
	// A safety reason is the explanation, so it is the headline verbatim.
	const safety = decideStructuredCall("copy", call, allowed, () => ({ action: "prompt", reason: "protected path .git/config" }));
	assert.deepEqual(safety, { action: "prompt", reason: "protected path .git/config", headline: "protected path .git/config" });
	const invalid = mergeConfig({ toolRules: "bad" } as any, {}, "/work");
	assert.equal(invalid.toolRulesInvalid, true);
	assert.deepEqual(decideStructuredCall("copy", call, invalid, safe), { action: "deny", reason: "invalid toolRules configuration", headline: "invalid toolRules configuration" });
});

test("structured decisions aggregate safety and rule effects without bypassing gates", async () => {
	const call = adaptStructuredCall(() => ({ identity: "copy", summary: "copy a to b", effects: [
		{ kind: "local-read", path: "/work/a", subject: "read:a", label: "read" },
		{ kind: "local-write", path: "/work/b", subject: "write:b", label: "write" },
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
	const readCall = adaptStructuredCall(() => ({ identity: "read", summary: "list /work/a", summaryCoversEffects: true, effects: [{ kind: "local-read", path: "/work/a", subject: "ls:/work/a", label: "list" }] }), {}, "/work");
	const writeCall = adaptStructuredCall(() => ({ identity: "write", summary: "create directory /work/b", summaryCoversEffects: true, effects: [{ kind: "local-write", path: "/work/b", subject: "mkdir:/work/b", label: "create directory" }] }), {}, "/work");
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
