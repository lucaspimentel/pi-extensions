import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeConfig, saveToolRulesInTransaction, withGuardConfigTransaction } from "../extensions/guard/policy/config.ts";
import { canonicalizeRuleString, formatExactToolRule, mcpRuleMatches, parseToolRule, parseTopLevelRule, toolRuleMatches, parseRule, ruleMatches, webFetchRuleMatches } from "../extensions/guard/policy/rules.ts";
import { adaptStructuredCall, decideStructuredCall, executionIdentity, STRUCTURED_ADAPTERS, structuredEffectSafety, type StructuredCall } from "../extensions/guard/policy/structured.ts";
import { decideHostShellCommand } from "../extensions/guard/policy/bash-eval.ts";
import type { PolicyState } from "../extensions/guard/policy/effects.ts";
import type { Profile } from "../extensions/guard/policy/profiles.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

test("top-level allow/ask/deny merge in scope order, route canonical and legacy rules, and fail closed on malformed or retired entries", () => {
	const result = mergeConfig(
		{
			allow: ["read(a)", null as any, "bash(git status *)", "HostBash(git diff *)", "web_fetch(https://github.com/*)", "mcp__slack__*", "git_write()"],
			deny: "bad" as any,
		},
		{
			allow: ["read(a)", "powershell(Get-ChildItem)", "mcp(read_*)"],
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
		allow: ["bash(git status *)", "powershell(Get-ChildItem)"],
		deny: [],
		ask: [],
	});
	assert.equal(result.webFetchRules.allow.length, 1);
	assert.equal(result.webFetchRules.allow[0].pattern, "https://github.com/*");
	assert.equal(result.mcpRules.allow.length, 2);
	assert.equal(result.toolRulesInvalid, true);
	assert.ok(result.warnings.some((w) => w.includes("user allow[1]")));
	assert.ok(result.warnings.some((w) => w.includes('legacy rule prefix "HostBash" is no longer supported')));
	assert.ok(result.warnings.some((w) => w.includes("empty pattern")));
	assert.ok(result.warnings.some((w) => w.includes("user deny must be a list")));
	assert.ok(result.warnings.some((w) => w.includes("project ask[1]") && w.includes("invalid regex")));

	assert.deepEqual(mergeConfig({}, {}, "/work").toolRules, { allow: [], deny: [], ask: [] });
	assert.equal(mergeConfig({}, {}, "/work").toolRulesInvalid, false);

	const legacy = mergeConfig({ toolRules: { deny: [{ tool: "git_write" }] } } as any, {}, "/work");
	assert.ok(legacy.warnings.some((w) => w.includes('"toolRules" is a legacy v1 key and is ignored')));
});

test("legacy v1 keys and legacy prefixes emit warnings and do not block saveToolRulesInTransaction", () => {
	const merged = mergeConfig(
		{
			hostBash: { allow: ["HostBash(ls *)"] },
			webFetchAllow: ["https://docs.example.com/*"],
			allow: ["HostBash(git status)", "Pwsh(dir)", "WebFetch(https://a.example/*)", "Mcp(slack_*)"],
		} as any,
		{},
		"/work",
	);
	assert.ok(merged.warnings.some((w) => w.includes('"hostBash" is a legacy v1 key and is ignored')));
	assert.ok(merged.warnings.some((w) => w.includes('"webFetchAllow" is a legacy v1 key and is ignored')));
	assert.ok(merged.warnings.some((w) => w.includes('legacy rule prefix "HostBash" is no longer supported')));
	assert.ok(merged.warnings.some((w) => w.includes('legacy rule prefix "Pwsh" is no longer supported')));
	assert.ok(merged.warnings.some((w) => w.includes('legacy rule prefix "WebFetch" is no longer supported')));
	assert.ok(merged.warnings.some((w) => w.includes('legacy rule prefix "Mcp" is no longer supported')));

	const home = fs.mkdtempSync(path.join(os.tmpdir(), "guard-tx-dep-home-"));
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "guard-tx-dep-cwd-"));
	try {
		fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".pi", "guard.local.json"), JSON.stringify({ allow: ["bash(ls *)"], hostBash: { allow: ["HostBash(pwd)"] } }), "utf8");
		withGuardConfigTransaction(cwd, home, (tx) => {
			saveToolRulesInTransaction(tx, "project", "allow", ["git_write(commit:/work)"], "git_write");
		});
		const saved = JSON.parse(fs.readFileSync(path.join(cwd, ".pi", "guard.local.json"), "utf8")) as { allow: string[] };
		assert.deepEqual(saved.allow, ["bash(ls *)", "git_write(commit:/work)"]);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("malformed top-level shell, web_fetch, and MCP deny/ask fail closed per domain without tripping unrelated domains", () => {
	const badShellDeny = mergeConfig({ deny: ["bash(/[/)", "HostBash("] }, {}, "/work");
	assert.equal(badShellDeny.hostShellRulesInvalid, true);
	assert.equal(badShellDeny.webFetchRulesInvalid, false);
	assert.equal(badShellDeny.mcpRulesInvalid, false);
	assert.equal(badShellDeny.toolRulesInvalid, false);
	const shellDecision = decideHostShellCommand(
		{ kind: "host-shell", shell: "host-bash", command: "ls" },
		{ profile: "default", config: badShellDeny, cwd: "/work", interactive: true, inherited: false },
		null,
	);
	assert.equal(shellDecision.action, "deny");
	assert.match(shellDecision.reason, /invalid host-shell rule configuration/);

	const badShellAsk = mergeConfig({ ask: ["powershell(/[/)"] }, {}, "/work");
	assert.equal(badShellAsk.hostShellRulesInvalid, true);
	assert.equal(badShellAsk.toolRulesInvalid, false);

	const badShellAllow = mergeConfig({ allow: ["bash(/[/)"] }, {}, "/work");
	assert.equal(badShellAllow.hostShellRulesInvalid, false);
	assert.equal(badShellAllow.toolRulesInvalid, false);

	const badWebDeny = mergeConfig({ deny: ["web_fetch(/[/)"] }, {}, "/work");
	assert.equal(badWebDeny.webFetchRulesInvalid, true);
	assert.equal(badWebDeny.hostShellRulesInvalid, false);
	assert.equal(badWebDeny.mcpRulesInvalid, false);
	assert.equal(badWebDeny.toolRulesInvalid, false);

	const badMcpAsk = mergeConfig({ ask: ["mcp(/[/)"] }, {}, "/work");
	assert.equal(badMcpAsk.mcpRulesInvalid, true);
	assert.equal(badMcpAsk.hostShellRulesInvalid, false);
	assert.equal(badMcpAsk.webFetchRulesInvalid, false);
	assert.equal(badMcpAsk.toolRulesInvalid, false);

	const badStructured = mergeConfig({ allow: ["git_write(/[/)"] }, {}, "/work");
	assert.equal(badStructured.hostShellRulesInvalid, false);
	assert.equal(badStructured.webFetchRulesInvalid, false);
	assert.equal(badStructured.mcpRulesInvalid, false);
	assert.equal(badStructured.toolRulesInvalid, true);
});

test("top-level string rules validate strictly and distinguish canonical, legacy, bare, exact, glob, and regex forms", () => {
	for (const invalid of [null, [], {}, "", "   ", "a()", "bash()", "powershell()", "web_fetch()", "mcp()", "mcp__foo()", "mcp__foo bar", "a(", "a(x) trailing", "a b(x)", "a(/[bad/)", "bash(/[bad/)", "web_fetch(/[bad/)", "mcp(/[bad/)"]) {
		assert.equal(parseTopLevelRule(invalid).ok, false, `expected invalid: ${JSON.stringify(invalid)}`);
	}
	assert.equal(parseToolRule("bash(ls)"), null);
	assert.equal(parseToolRule("HostBash(ls)"), null);
	assert.equal(parseToolRule("powershell(dir)"), null);
	assert.equal(parseToolRule("web_fetch(https://example.com/*)"), null);
	assert.equal(parseToolRule("mcp__slack__*"), null);
	assert.equal(parseToolRule("mcp(read_*)"), null);

	const wf = parseTopLevelRule("web_fetch(https://docs.example.com/*)");
	assert.ok(wf.ok && wf.kind === "web-fetch" && !wf.deprecated);
	assert.equal(webFetchRuleMatches(wf.rule, "https://docs.example.com/a/b"), true);
	assert.equal(webFetchRuleMatches(wf.rule, "https://evil.example.com/"), false);

	const mcpBare = parseTopLevelRule("mcp__slack__*");
	assert.ok(mcpBare.ok && mcpBare.kind === "mcp" && !mcpBare.deprecated);
	assert.equal(mcpRuleMatches(mcpBare.rule, "mcp__slack__read_channel", {}), true);
	assert.equal(mcpRuleMatches(mcpBare.rule, "mcp", { server: "slack", tool: "read_channel" }), true);
	assert.equal(mcpRuleMatches(mcpBare.rule, "mcp__github__get_issue", {}), false);

	const mcpProxy = parseTopLevelRule("mcp(read_*)");
	assert.ok(mcpProxy.ok && mcpProxy.kind === "mcp" && !mcpProxy.deprecated);
	assert.equal(mcpRuleMatches(mcpProxy.rule, "mcp", { tool: "read_file" }), true);
	assert.equal(mcpRuleMatches(mcpProxy.rule, "mcp", { tool: "write_file" }), false);

	assert.equal(canonicalizeRuleString("HostBash(git *)").canonical, "bash(git *)");
	assert.equal(canonicalizeRuleString("Bash(git *)").canonical, "bash(git *)");
	assert.equal(canonicalizeRuleString("Pwsh(dir)").canonical, "powershell(dir)");
	assert.equal(canonicalizeRuleString("WebFetch(https://x/*)").canonical, "web_fetch(https://x/*)");
	assert.equal(canonicalizeRuleString("Mcp(slack_*)").canonical, "mcp(slack_*)");
	assert.equal(canonicalizeRuleString("bash(git *)").changed, false);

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

test("structured adapters reject malformed output and production enrolls exec, fs, git, and gh tools", () => {
	assert.deepEqual([...STRUCTURED_ADAPTERS.keys()].sort(), ["exec", "fs_list", "fs_manage", "gh_write", "git_read", "git_write"]);
	const effect = { kind: "local-write", path: "/work/a", subject: "write:a", label: "write" };
	const rejections: [unknown, RegExp][] = [
		[null, /invalid structured call$/],
		[{}, /invalid structured call$/],
		[{ identity: "x", effects: [] }, /invalid structured call$/],
		[{ identity: "x", effects: [effect] }, /summary/],
		[{ identity: "x", summary: "   ", effects: [effect] }, /summary/],
		[{ identity: "x", summary: "write a", showEffectRows: "yes", effects: [effect] }, /showEffectRows/],
		[{ identity: "x", summary: "write a", effects: [{ kind: "remote-write", subject: "s", label: "l", targets: [] as any }] }, /targets/],
		[{ identity: "x", summary: "write a", effects: [{ kind: "remote-write", subject: "s", label: "l", targets: [""] }] }, /targets/],
		[{ identity: "x", summary: "write a", directory: "", effects: [effect] }, /directory/],
		[{ identity: "x", summary: "write a", directory: "   ", effects: [effect] }, /directory/],
		[{ identity: "x", summary: "write a", directory: 123, effects: [effect] }, /directory/],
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
	const cosmetic: StructuredCall = { ...base, directory: "/work/other", summary: "move things around", showEffectRows: true, effects: base.effects.map((effect) => ({ ...effect, label: "renamed label" })) as any };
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
	Object.defineProperty(call, "directory", { get: boom, enumerable: true });
	const withRules = mergeConfig({ allow: ["write(write:a)"] }, {}, "/work");
	assert.doesNotThrow(() => executionIdentity(call));
	assert.equal(decideStructuredCall("write", call, withRules, () => ({ action: "allow", reason: "safe" })).action, "allow");
	assert.equal(decideStructuredCall("write", call, mergeConfig({}, {}, "/work"), () => ({ action: "prompt", reason: "gate" })).action, "prompt");
});

test("structured decisions keep the subject in the reason and drop it from the headline", () => {
	const call = adaptStructuredCall(() => ({ identity: "copy", summary: "copy a to b", effects: [
		{ kind: "local-read", path: "/work/a", subject: "read:a", label: "read" },
		{ kind: "local-write-destructive", path: "/work/b", subject: "write:b", label: "write" },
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
	// A safety reason is the explanation, so it is the headline verbatim when headline is omitted.
	const safety = decideStructuredCall("copy", call, allowed, () => ({ action: "prompt", reason: "protected path .git/config" }));
	assert.deepEqual(safety, { action: "prompt", reason: "protected path .git/config", headline: "protected path .git/config" });
	// When safety supplies a subject-free headline, decideStructuredCall forwards it.
	const safetyWithHeadline = decideStructuredCall("copy", call, allowed, () => ({ action: "prompt", reason: "protected path write (/work/.git/config)", headline: "protected path write" }));
	assert.deepEqual(safetyWithHeadline, { action: "prompt", reason: "protected path write (/work/.git/config)", headline: "protected path write" });
	const invalid = mergeConfig({ allow: "bad" } as any, {}, "/work");
	assert.equal(invalid.toolRulesInvalid, true);
	assert.deepEqual(decideStructuredCall("copy", call, invalid, safe), { action: "deny", reason: "invalid rule configuration", headline: "invalid rule configuration" });
});

test("structured decisions aggregate safety and rule effects without bypassing gates", async () => {
	const call = adaptStructuredCall(() => ({ identity: "copy", summary: "copy a to b", effects: [
		{ kind: "local-read", path: "/work/a", subject: "read:a", label: "read" },
		{ kind: "local-write-destructive", path: "/work/b", subject: "write:b", label: "write" },
	] }), {}, "/work");
	const config = mergeConfig({ allow: ["copy(read:a)", "copy(write:b)"] }, {}, "/work");
	assert.equal(decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" })).action, "allow");
	assert.equal(decideStructuredCall("copy", call, config, (effect) => ({ action: effect.kind === "local-write-destructive" ? "prompt" : "allow", reason: "gate" })).action, "prompt");
	config.toolRules.ask.push({ tool: "copy", subject: "read:a", match: "exact" });
	config.toolRules.deny.push({ tool: "copy", subject: "write:b", match: "exact" });
	assert.equal(decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" })).action, "deny");
	config.toolRules.ask.length = 0;
	config.toolRules.deny.length = 0;
	config.toolRulesInvalid = true;
	assert.equal(decideStructuredCall("copy", call, config, () => ({ action: "allow", reason: "safe" })).action, "deny");
});

test("cross-scope precedence: deny > ask > allow across user and project scopes", () => {
	const call = adaptStructuredCall(() => ({ identity: "c", summary: "commit", effects: [
		{ kind: "local-write-destructive", path: "/work", subject: "commit:/work", label: "commit" },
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
	const readCall = adaptStructuredCall(() => ({ identity: "read", summary: "list /work/a", effects: [{ kind: "local-read", path: "/work/a", subject: "ls:/work/a", label: "list" }] }), {}, "/work");
	const writeCall = adaptStructuredCall(() => ({ identity: "write", summary: "remove /work/b", effects: [{ kind: "local-write-destructive", path: "/work/b", subject: "remove:/work/b", label: "remove" }] }), {}, "/work");
	const empty = mergeConfig({}, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, empty, () => ({ action: "allow", reason: "safe" })).action, "allow");
	assert.equal(decideStructuredCall("fs_manage", writeCall, empty, () => ({ action: "allow", reason: "safe" })).action, "prompt");

	const withAsk = mergeConfig({ ask: ["fs_list(ls:/work/a)"] }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withAsk, () => ({ action: "allow", reason: "safe" })).action, "prompt");

	const withDeny = mergeConfig({ deny: ["fs_list(ls:/work/a)"] }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withDeny, () => ({ action: "allow", reason: "safe" })).action, "deny");

	const withAllow = mergeConfig({ allow: ["fs_list(ls:/work/a)", "fs_manage(remove:/work/b)"] }, {}, "/work");
	assert.equal(decideStructuredCall("fs_list", readCall, withAllow, () => ({ action: "prompt", reason: "outside read roots" })).action, "prompt");
	assert.equal(decideStructuredCall("fs_manage", writeCall, withAllow, () => ({ action: "allow", reason: "safe" })).action, "allow");
});

test("structuredEffectSafety lets allow rules work in default/auto while keeping hard gates intact", () => {
	const policyFor = (profile: Profile, cfg = mergeConfig({ allow: ["fs_manage", "fs_list", "git_write", "gh_write"] }, {}, "/work")): PolicyState => ({
		profile,
		sandbox: false,
		config: cfg,
		cwd: "/work",
		interactive: true,
		inherited: false,
	});
	const evalCall = (tool: string, call: StructuredCall, policy: PolicyState) =>
		decideStructuredCall(tool, call, policy.config, (effect, ruleOverride) => structuredEffectSafety(tool, effect, policy, ruleOverride));

	const inRootWrite = adaptStructuredCall(() => ({ identity: "w", summary: "mkdir", effects: [{ kind: "local-write-reversible", path: "/work/dir", subject: "mkdir:/work/dir", label: "mkdir" }] }), {}, "/work");
	const remoteWrite = adaptStructuredCall(() => ({ identity: "r", summary: "comment", effects: [{ kind: "remote-write", subject: "pr_comment:o/r#1", label: "comment" }] }), {}, "/work");

	// With allow rule: work/yolo allow in-root writes and remote writes; readonly still denies.
	for (const profile of ["work", "yolo"] as Profile[]) {
		assert.equal(evalCall("fs_manage", inRootWrite, policyFor(profile)).action, "allow", `allowed write in ${profile}`);
		assert.equal(evalCall("gh_write", remoteWrite, policyFor(profile)).action, "allow", `allowed remote in ${profile}`);
	}
	assert.equal(evalCall("fs_manage", inRootWrite, policyFor("readonly")).action, "deny");
	assert.equal(evalCall("gh_write", remoteWrite, policyFor("readonly")).action, "deny");

	// Without allow rule: unruled destructive writes and remote writes still prompt in work!
	const empty = mergeConfig({}, {}, "/work");
	assert.equal(evalCall("fs_manage", inRootWrite, policyFor("work", empty)).action, "prompt", "unruled write in work");
	assert.equal(evalCall("gh_write", remoteWrite, policyFor("work", empty)).action, "prompt", "unruled remote in work");

	// Hard gates still hold even with tool-wide allow rules:
	const protectedWrite = adaptStructuredCall(() => ({ identity: "p", summary: "edit .git", effects: [{ kind: "local-write-destructive", path: "/work/.git/config", subject: "remove:/work/.git/config", label: "remove" }] }), {}, "/work");
	assert.equal(evalCall("fs_manage", protectedWrite, policyFor("work")).action, "prompt");

	const outOfRootWrite = adaptStructuredCall(() => ({ identity: "o", summary: "mkdir outside", effects: [{ kind: "local-write-reversible", path: "/outside/dir", subject: "mkdir:/outside/dir", label: "mkdir" }] }), {}, "/work");
	assert.equal(evalCall("fs_manage", outOfRootWrite, policyFor("work")).action, "prompt");

	const maskedRead = adaptStructuredCall(() => ({ identity: "m", summary: "stat .env", effects: [{ kind: "local-read", path: "/work/.env", subject: "stat:/work/.env", label: "stat" }] }), {}, "/work");
	assert.equal(evalCall("fs_list", maskedRead, policyFor("work")).action, "deny");

	const outOfRootRead = adaptStructuredCall(() => ({ identity: "or", summary: "ls outside", effects: [{ kind: "local-read", path: "/outside", subject: "ls:/outside", label: "list" }] }), {}, "/work");
	assert.equal(evalCall("fs_list", outOfRootRead, policyFor("work", empty)).action, "prompt");
	assert.equal(evalCall("fs_list", outOfRootRead, policyFor("work")).action, "allow");
});

test("shell rule matching retains optional space-star and case-insensitivity", () => {
	const rule = parseRule("HostBash(git status *)")!;
	assert.equal(ruleMatches(rule, "host_bash", { command: "GIT STATUS" }), true);
	assert.equal(ruleMatches(rule, "hostbash", { command: "git status -s" }), true);
});
