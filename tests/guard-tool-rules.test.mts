import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeConfig } from "../extensions/guard/policy/config.ts";
import { formatExactToolRule, parseToolRule, parseTopLevelRule, toolRuleMatches, parseRule, ruleMatches } from "../extensions/guard/policy/rules.ts";
import { adaptStructuredCall, decideStructuredCall, executionIdentity, STRUCTURED_ADAPTERS, structuredEffectSafety, type StructuredCall } from "../extensions/guard/policy/structured.ts";
import { decideHostShellCommand, type PolicyState } from "../extensions/guard/policy/decision.ts";
import type { Profile } from "../extensions/guard/policy/profiles.ts";

test("top-level allow/ask/deny merge in scope order, route HostBash/Pwsh, and fail closed on malformed or legacy entries", () => {
	const result = mergeConfig(
		{
			allow: ["read(a)", null as any, "HostBash(git status *)", "Bash(git push *)", "git_write()"],
			deny: "bad" as any,
		},
		{
			allow: ["read(a)", "Pwsh(Get-ChildItem)"],
			ask: ["write", "git_write(/[invalid/)"],
		},
		"/work",
	);
	assert.deepEqual(result.toolRules, {
		allow: [
			{ tool: "read", subject: "a", match: "exact" },
			{ tool: "read", subject: "a", match: "exact" },
		],
		deny: [],
		ask: [{ tool: "write" }],
	});
	assert.deepEqual(result.hostBash, {
		allow: ["HostBash(git status *)", "Pwsh(Get-ChildItem)"],
		deny: [],
		ask: [],
	});
	assert.equal(result.toolRulesInvalid, true);
	assert.ok(result.warnings.some((w) => w.includes("user allow[1]")));
	assert.ok(result.warnings.some((w) => w.includes('use "HostBash(...)" instead of "Bash(...)"')));
	assert.ok(result.warnings.some((w) => w.includes("empty pattern")));
	assert.ok(result.warnings.some((w) => w.includes("user deny must be a list")));
	assert.ok(result.warnings.some((w) => w.includes("project ask[1]") && w.includes("invalid regex")));

	assert.deepEqual(mergeConfig({}, {}, "/work").toolRules, { allow: [], deny: [], ask: [] });
	assert.equal(mergeConfig({}, {}, "/work").toolRulesInvalid, false);

	const legacy = mergeConfig({ toolRules: { deny: [{ tool: "git_write" }] } } as any, {}, "/work");
	assert.equal(legacy.toolRulesInvalid, true);
	assert.ok(legacy.warnings.some((w) => w.includes('"toolRules" was removed')));
});

test("malformed top-level shell deny/ask fail closed for host shells without tripping toolRulesInvalid, and malformed shell allow leaves structured tools unaffected", () => {
	const badShellDeny = mergeConfig({ deny: ["HostBash(/[/)", "HostBash("] }, {}, "/work");
	assert.equal(badShellDeny.hostShellRulesInvalid, true);
	assert.equal(badShellDeny.toolRulesInvalid, false);
	const shellDecision = decideHostShellCommand(
		{ kind: "host-shell", shell: "host-bash", command: "ls" },
		{ profile: "default", config: badShellDeny, cwd: "/work", interactive: true, inherited: false },
		null,
	);
	assert.equal(shellDecision.action, "deny");
	assert.match(shellDecision.reason, /invalid host-shell rule configuration/);

	const badShellAsk = mergeConfig({ ask: ["Pwsh(/[/)"] }, {}, "/work");
	assert.equal(badShellAsk.hostShellRulesInvalid, true);
	assert.equal(badShellAsk.toolRulesInvalid, false);

	const badShellAllow = mergeConfig({ allow: ["HostBash(/[/)"] }, {}, "/work");
	assert.equal(badShellAllow.hostShellRulesInvalid, false);
	assert.equal(badShellAllow.toolRulesInvalid, false);

	const badStructured = mergeConfig({ allow: ["git_write(/[/)"] }, {}, "/work");
	assert.equal(badStructured.hostShellRulesInvalid, false);
	assert.equal(badStructured.toolRulesInvalid, true);
});

test("top-level string rules validate strictly and distinguish bare, exact, glob, and regex forms", () => {
	for (const invalid of [null, [], {}, "", "   ", "a()", "a(", "a(x) trailing", "a b(x)", "Bash(ls)", "a(/[bad/)", "HostBash(/[bad/)"]) {
		assert.equal(parseTopLevelRule(invalid).ok, false, `expected invalid: ${JSON.stringify(invalid)}`);
	}
	assert.equal(parseToolRule("HostBash(ls)"), null);
	assert.equal(parseToolRule("Pwsh(dir)"), null);

	const all = parseToolRule("a")!;
	assert.equal(toolRuleMatches(all, "a"), true);
	assert.equal(toolRuleMatches(all, "a", "anything"), true);
	assert.equal(toolRuleMatches(all, "A", "x"), false);

	const exact = parseToolRule("git_write(commit:/work/repo)")!;
	assert.equal(exact.match, "exact");
	assert.equal(toolRuleMatches(exact, "git_write", "commit:/work/repo"), true);
	assert.equal(toolRuleMatches(exact, "git_write", "commit:/work/repo2"), false);
	assert.equal(toolRuleMatches(exact, "git_write"), false);

	const glob = parseToolRule("git_write(commit:*)")!;
	assert.equal(glob.match, "glob");
	assert.equal(toolRuleMatches(glob, "git_write", "commit:/work/repo"), true);
	assert.equal(toolRuleMatches(glob, "git_write", "commit-amend:/work/repo"), false);

	const regex = parseToolRule("a(/^x\\.y$/)")!;
	assert.equal(regex.match, "regex");
	assert.equal(toolRuleMatches(regex, "a", "x.y"), true);
	assert.equal(toolRuleMatches(regex, "a", "xzy"), false);
	assert.equal(toolRuleMatches(regex, "a", "X.Y"), false);

	// Cached regexes must not collide with glob or exact rules sharing a similar pattern.
	const globLike = parseToolRule("a(x*)")!;
	const regexLike = parseToolRule("a(/^x\\*$/)")!;
	assert.equal(toolRuleMatches(globLike, "a", "xyz"), true);
	assert.equal(toolRuleMatches(regexLike, "a", "xyz"), false);
	assert.equal(toolRuleMatches(regexLike, "a", "x*"), true);
});

test("glob rules match whole subjects case-sensitively including newlines", () => {
	const rule = parseToolRule("a(x*[?])")!;
	assert.equal(rule.match, "glob");
	assert.equal(toolRuleMatches(rule, "a", "x\n[z]"), true);
	assert.equal(toolRuleMatches(rule, "a", "X[z]"), false);
	assert.equal(toolRuleMatches(rule, "a", "x[z]\n"), false);
});

test("formatExactToolRule round-trips special characters without broadening", () => {
	const subjects = [
		"commit:/Users/lucas/repo",
		"mkdir:/work/dir (1)",
		"mkdir:C:\\Users\\lucas\\repo",
		"mkdir:C:\\repo\\*",
		"/tmp/work/literal*?",
		"/wrapped/slashes/",
		"/",
		"line1\nline2",
		"with\\backslash?and*star(parens)",
		"",
	];
	for (const subject of subjects) {
		const formatted = formatExactToolRule("test_tool", subject);
		assert.equal(/[\r\n]/.test(formatted), false, `formatted rule must be single-line: ${formatted}`);
		const parsed = parseToolRule(formatted);
		assert.ok(parsed, `formatted rule must parse: ${formatted}`);
		assert.equal(toolRuleMatches(parsed, "test_tool", subject), true, `must match ${JSON.stringify(subject)}`);
		assert.equal(toolRuleMatches(parsed, "test_tool", `${subject}X`), false, `must not match suffix for ${JSON.stringify(subject)}`);
		assert.equal(toolRuleMatches(parsed, "test_tool", `X${subject}`), false, `must not match prefix for ${JSON.stringify(subject)}`);
	}
	assert.equal(formatExactToolRule("git_write", "commit:/work/repo"), "git_write(commit:/work/repo)");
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
	const withRules = mergeConfig({ allow: ["write(write:a)"] }, {}, "/work");
	assert.doesNotThrow(() => executionIdentity(call));
	assert.equal(decideStructuredCall("write", call, withRules, () => ({ action: "allow", reason: "safe" })).action, "allow");
	assert.equal(decideStructuredCall("write", call, mergeConfig({}, {}, "/work"), () => ({ action: "prompt", reason: "gate" })).action, "prompt");
});

test("structured decisions keep the subject in the reason and drop it from the headline", () => {
	const call = adaptStructuredCall(() => ({ identity: "copy", summary: "copy a to b", effects: [
		{ kind: "local-read", path: "/work/a", subject: "read:a", label: "read" },
		{ kind: "local-write", path: "/work/b", subject: "write:b", label: "write" },
	] }), {}, "/work");
	const allowed = mergeConfig({ allow: ["copy(read:a)", "copy(write:b)"] }, {}, "/work");
	const asked = mergeConfig({ allow: ["copy(write:b)"], ask: ["copy(read:a)"] }, {}, "/work");
	const denied = mergeConfig({ deny: ["copy(read:a)", "copy(write:b)"] }, {}, "/work");
	const safe = () => ({ action: "allow" as const, reason: "safe" });
	assert.deepEqual(decideStructuredCall("copy", call, allowed, safe), { action: "allow", reason: "all structured effects allowed", headline: "all structured effects allowed" });
	// The local read is auto-allowed, so the first prompting effect is the write.
	assert.deepEqual(decideStructuredCall("copy", call, mergeConfig({}, {}, "/work"), safe), { action: "prompt", reason: "structured tool requires approval: write:b", headline: "requires approval" });
	assert.deepEqual(decideStructuredCall("copy", call, asked, safe), { action: "prompt", reason: "tool rule asks for read:a", headline: "a tool rule asks for approval" });
	assert.deepEqual(decideStructuredCall("copy", call, denied, safe), { action: "deny", reason: "tool rule denies read:a", headline: "denied by a tool rule" });
	// A safety reason is the explanation, so it is the headline verbatim.
	const safety = decideStructuredCall("copy", call, allowed, () => ({ action: "prompt", reason: "protected path .git/config" }));
	assert.deepEqual(safety, { action: "prompt", reason: "protected path .git/config", headline: "protected path .git/config" });
	const invalid = mergeConfig({ allow: "bad" } as any, {}, "/work");
	assert.equal(invalid.toolRulesInvalid, true);
	assert.deepEqual(decideStructuredCall("copy", call, invalid, safe), { action: "deny", reason: "invalid rule configuration", headline: "invalid rule configuration" });
});

test("structured decisions aggregate safety and rule effects without bypassing gates", async () => {
	const call = adaptStructuredCall(() => ({ identity: "copy", summary: "copy a to b", effects: [
		{ kind: "local-read", path: "/work/a", subject: "read:a", label: "read" },
		{ kind: "local-write", path: "/work/b", subject: "write:b", label: "write" },
	] }), {}, "/work");
	const config = mergeConfig({ allow: ["copy(read:a)", "copy(write:b)"] }, {}, "/work");
	assert.equal(decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" })).action, "allow");
	assert.equal(decideStructuredCall("copy", call, config, (effect) => ({ action: effect.kind === "local-write" ? "prompt" : "allow", reason: "gate" })).action, "prompt");
	config.toolRules.ask.push({ tool: "copy", subject: "read:a", match: "exact" });
	config.toolRules.deny.push({ tool: "copy", subject: "write:b", match: "exact" });
	assert.equal(decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" })).action, "deny");
	config.toolRules.ask.length = 0;
	config.toolRules.deny.length = 0;
	config.toolRulesInvalid = true;
	assert.equal(decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" })).action, "deny");
});

test("cross-scope precedence: deny > ask > allow across user and project scopes", () => {
	const call = adaptStructuredCall(() => ({ identity: "c", summary: "commit", summaryCoversEffects: true, effects: [
		{ kind: "local-write", path: "/work", subject: "commit:/work", label: "commit" },
	] }), {}, "/work");
	const safe = () => ({ action: "allow" as const, reason: "safe" });
	const userDenyProjectAllow = mergeConfig({ deny: ["git_write(commit:*)"] }, { allow: ["git_write(commit:/work)"] }, "/work");
	assert.equal(decideStructuredCall("git_write", call, userDenyProjectAllow, safe).action, "deny");
	const userAllowProjectDeny = mergeConfig({ allow: ["git_write"] }, { deny: ["git_write(commit:/work)"] }, "/work");
	assert.equal(decideStructuredCall("git_write", call, userAllowProjectDeny, safe).action, "deny");
	const userAskProjectAllow = mergeConfig({ ask: ["git_write(commit:*)"] }, { allow: ["git_write"] }, "/work");
	assert.equal(decideStructuredCall("git_write", call, userAskProjectAllow, safe).action, "prompt");
	const userAllowProjectAsk = mergeConfig({ allow: ["git_write"] }, { ask: ["git_write(commit:/work)"] }, "/work");
	assert.equal(decideStructuredCall("git_write", call, userAllowProjectAsk, safe).action, "prompt");
});

test("decideStructuredCall auto-allows safe local-read effects without an allow rule", () => {
	const readCall = adaptStructuredCall(() => ({ identity: "read", summary: "list /work/a", summaryCoversEffects: true, effects: [{ kind: "local-read", path: "/work/a", subject: "ls:/work/a", label: "list" }] }), {}, "/work");
	const writeCall = adaptStructuredCall(() => ({ identity: "write", summary: "create directory /work/b", summaryCoversEffects: true, effects: [{ kind: "local-write", path: "/work/b", subject: "mkdir:/work/b", label: "create directory" }] }), {}, "/work");
	const empty = mergeConfig({}, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, empty, () => ({ action: "allow", reason: "safe" })).action, "allow");
	assert.equal(decideStructuredCall("fs_manage", writeCall, empty, () => ({ action: "allow", reason: "safe" })).action, "prompt");

	const withAsk = mergeConfig({ ask: ["fs_list(ls:/work/a)"] }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withAsk, () => ({ action: "allow", reason: "safe" })).action, "prompt");

	const withDeny = mergeConfig({ deny: ["fs_list(ls:/work/a)"] }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withDeny, () => ({ action: "allow", reason: "safe" })).action, "deny");

	const withAllow = mergeConfig({ allow: ["fs_list(ls:/work/a)", "fs_manage(mkdir:/work/b)"] }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withAllow, () => ({ action: "prompt", reason: "outside read roots" })).action, "prompt");
	assert.equal(decideStructuredCall("fs_manage", writeCall, withAllow, () => ({ action: "allow", reason: "safe" })).action, "allow");
});

test("structuredEffectSafety lets allow rules work in default/auto while keeping hard gates intact", () => {
	const policyFor = (profile: Profile, cfg = mergeConfig({ allow: ["fs_manage", "fs_list", "git_write", "gh_write"] }, {}, "/work")): PolicyState => ({
		profile,
		config: cfg,
		cwd: "/work",
		interactive: true,
		inherited: false,
	});
	const evalCall = (tool: string, call: StructuredCall, policy: PolicyState) =>
		decideStructuredCall(tool, call, policy.config, (effect) => structuredEffectSafety(tool, effect, policy));

	const inRootWrite = adaptStructuredCall(() => ({ identity: "w", summary: "mkdir", summaryCoversEffects: true, effects: [{ kind: "local-write", path: "/work/dir", subject: "mkdir:/work/dir", label: "mkdir" }] }), {}, "/work");
	const remoteWrite = adaptStructuredCall(() => ({ identity: "r", summary: "comment", effects: [{ kind: "remote-write", subject: "pr_comment:o/r#1", label: "comment" }] }), {}, "/work");

	// With allow rule: default/auto/allow-edits allow in-root writes and remote writes; research still denies.
	for (const profile of ["default", "allow-edits", "auto", "trusted", "yolo", "unrestricted"] as Profile[]) {
		assert.equal(evalCall("fs_manage", inRootWrite, policyFor(profile)).action, "allow", `allowed write in ${profile}`);
		assert.equal(evalCall("gh_write", remoteWrite, policyFor(profile)).action, "allow", `allowed remote in ${profile}`);
	}
	assert.equal(evalCall("fs_manage", inRootWrite, policyFor("research")).action, "deny");
	assert.equal(evalCall("gh_write", remoteWrite, policyFor("research")).action, "deny");

	// Without allow rule: unruled writes still prompt in default/allow-edits/auto!
	const empty = mergeConfig({}, {}, "/work");
	for (const profile of ["default", "allow-edits", "auto"] as Profile[]) {
		assert.equal(evalCall("fs_manage", inRootWrite, policyFor(profile, empty)).action, "prompt", `unruled write in ${profile}`);
		assert.equal(evalCall("gh_write", remoteWrite, policyFor(profile, empty)).action, "prompt", `unruled remote in ${profile}`);
	}

	// Hard gates still hold even with tool-wide allow rules:
	const protectedWrite = adaptStructuredCall(() => ({ identity: "p", summary: "edit .git", summaryCoversEffects: true, effects: [{ kind: "local-write", path: "/work/.git/config", subject: "remove:/work/.git/config", label: "remove" }] }), {}, "/work");
	assert.equal(evalCall("fs_manage", protectedWrite, policyFor("default")).action, "prompt");
	assert.equal(evalCall("fs_manage", protectedWrite, policyFor("trusted")).action, "prompt");

	const outOfRootWrite = adaptStructuredCall(() => ({ identity: "o", summary: "mkdir outside", summaryCoversEffects: true, effects: [{ kind: "local-write", path: "/outside/dir", subject: "mkdir:/outside/dir", label: "mkdir" }] }), {}, "/work");
	assert.equal(evalCall("fs_manage", outOfRootWrite, policyFor("default")).action, "prompt");
	assert.equal(evalCall("fs_manage", outOfRootWrite, policyFor("allow-edits")).action, "prompt");
	assert.equal(evalCall("fs_manage", outOfRootWrite, policyFor("auto")).action, "prompt");

	const maskedRead = adaptStructuredCall(() => ({ identity: "m", summary: "stat .env", summaryCoversEffects: true, effects: [{ kind: "local-read", path: "/work/.env", subject: "stat:/work/.env", label: "stat" }] }), {}, "/work");
	assert.equal(evalCall("fs_list", maskedRead, policyFor("default")).action, "deny");
	assert.equal(evalCall("fs_list", maskedRead, policyFor("trusted")).action, "deny");

	const outOfRootRead = adaptStructuredCall(() => ({ identity: "or", summary: "ls outside", summaryCoversEffects: true, effects: [{ kind: "local-read", path: "/outside", subject: "ls:/outside", label: "list" }] }), {}, "/work");
	assert.equal(evalCall("fs_list", outOfRootRead, policyFor("default")).action, "prompt");
});

test("shell rule matching retains optional space-star and case-insensitivity", () => {
	const rule = parseRule("HostBash(git status *)")!;
	assert.equal(ruleMatches(rule, "host_bash", { command: "GIT STATUS" }), true);
	assert.equal(ruleMatches(rule, "hostbash", { command: "git status -s" }), true);
});
