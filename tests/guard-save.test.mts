// Unit tests for the save helpers (save/deny/compound prompt UX, phase 2):
// shell-rule parsing, complete-call hypothetical validation, allow plans
// (whole-call vs reliable bundle), deny plans, and read-root input parsing.
// Root save filesystem validation is covered in tests/guard-runtime.test.mts.
//
// Run: node --test tests/guard-save.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeConfig, type GuardConfig } from "../extensions/guard/policy/config.ts";
import {
	explainHostShellCommand as explainHostShellCommandPolicy,
	type GuardCall,
	type PolicyState,
} from "../extensions/guard/policy/decision.ts";
import {
	globAllowRule,
	exactDenyRule,
	notExactShellRules,
	parseMcpRuleLines,
	parseReadRootInput,
	parseShellRuleLine,
	parseShellRuleLines,
	parseWebFetchRuleLines,
	planAllowSave as planAllowSavePolicy,
	planDenyRules,
	validateMcpSave,
	validateShellAllowSave as validateShellAllowSavePolicy,
	validateShellSave as validateShellSavePolicy,
	validateWebFetchSave,
} from "../extensions/guard/policy/save.ts";
import { analysisForSync } from "./shellast-sync.mts";
import { compilePattern, parseRule } from "../extensions/guard/policy/rules.ts";
import { suggestRule } from "../extensions/guard/policy/suggest.ts";

function makeConfig(overrides: Partial<GuardConfig> = {}, cwd = "/home/user/proj"): ReturnType<typeof mergeConfig> {
	return mergeConfig(overrides, {}, cwd);
}

function makePolicy(overrides: Partial<PolicyState> = {}): PolicyState {
	const cwd = overrides.config?.cwd ?? "/home/user/proj";
	return {
		profile: "default",
		config: makeConfig({}, cwd),
		cwd,
		interactive: true,
		inherited: false,
		...overrides,
	};
}

const shellCall = (command: string, shell: "host-bash" | "pwsh" = "host-bash"): Extract<GuardCall, { kind: "host-shell" }> => ({ kind: "host-shell", shell, command });

// Synchronous test façade over the async shell-ast analysis (see shellast-sync.mts).
function explainHostShellCommand(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState) {
	return explainHostShellCommandPolicy(call, policy, analysisForSync(call));
}
function validateShellSave(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState, intent: "allow" | "deny", rules: readonly string[]) {
	return validateShellSavePolicy(call, policy, intent, rules, analysisForSync(call));
}
function validateShellAllowSave(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState, rules: readonly string[], ids: readonly number[]) {
	return validateShellAllowSavePolicy(call, policy, rules, ids, analysisForSync(call));
}
function planAllowSave(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState, explanation: Parameters<typeof planAllowSavePolicy>[2]) {
	return planAllowSavePolicy(call, policy, explanation, analysisForSync(call));
}

// ── Rule line parsing ───────────────────────────────────────────────────────

test("rule lines parse with the canonical grammar and dedupe", () => {
	const parsed = parseShellRuleLines("bash(/^echo hi$/)\n  bash(/^echo hi$/)  \nbash(git *)", "host-bash");
	assert.ok(parsed.ok);
	assert.deepEqual(parsed.rules, ["bash(/^echo hi$/)", "bash(git *)"]);
});

test("empty editor text is a validation error, not a cancellation", () => {
	const parsed = parseShellRuleLines("  \n\t\n", "host-bash");
	assert.equal(parsed.ok, false);
	assert.match(parsed.error, /no rules entered/);
});

test("wrong shell namespace and legacy prefixes are rejected in save editor", () => {
	const pwsh = parseShellRuleLine("powershell(/^Get-ChildItem$/)", "host-bash");
	assert.equal(pwsh.ok, false);
	assert.match(pwsh.error, /must be bash/);
	const bash = parseShellRuleLine("bash(/^ls$/)", "pwsh");
	assert.equal(bash.ok, false);
	assert.match(bash.error, /must be powershell/);
	const legacy = parseShellRuleLine("HostBash(git *)", "host-bash");
	assert.equal(legacy.ok, false);
	assert.match(legacy.error, /must be bash/);
});

test("uncompilable regex and non-rule text are rejected with line numbers", () => {
	const bad = parseShellRuleLines("bash(/([)/)\nnot a rule\nHostBash(/^ls$/)", "host-bash");
	assert.equal(bad.ok, false);
	assert.match(bad.error, /line 1/);
	assert.match(bad.error, /line 2/);
	assert.match(bad.error, /line 3/);
});

test("tool-wide broadening (bare tool rule) parses and is reviewed via preview", () => {
	const parsed = parseShellRuleLines("bash", "host-bash");
	assert.ok(parsed.ok);
	assert.deepEqual(parsed.rules, ["bash"]);
});

// ── Complete-call hypothetical validation ───────────────────────────────────

test("allow validation requires the whole call to become deterministically allowed", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com");
	const bundle = [globAllowRule("host-bash", "curl https://example.com")];
	assert.deepEqual(validateShellSave(call, policy, "allow", bundle), { ok: true });
	// A partial bundle (missing the curl step) must fail.
	assert.equal(validateShellSave(call, policy, "allow", []).ok, false);
	// A rule that matches only part of the step text fails.
	const tooNarrow = validateShellSave(call, policy, "allow", ["HostBash(/^curl https$/)"]);
	assert.equal(tooNarrow.ok, false);
});

test("explicit ask rules still prohibit allow-saving through validation", () => {
	const policy = makePolicy({ config: makeConfig({ hostBash: { ask: ["HostBash(curl*)"] } }) });
	const call = shellCall("echo a && curl https://example.com");
	const result = validateShellSave(call, policy, "allow", [globAllowRule("host-bash", "curl https://example.com")]);
	assert.equal(result.ok, false, "the ask rule still matches first, so the merge does not allow");
});

test("deny validation requires an effective deny and deny-over-ask precedence applies", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com");
	assert.deepEqual(validateShellSave(call, policy, "deny", [exactDenyRule("host-bash", "curl https://example.com")]), { ok: true });
	assert.equal(validateShellSave(call, policy, "deny", []).ok, false);
	// Deny over ask: an ask rule plus a deny rule denies.
	const asked = makePolicy({ config: makeConfig({ hostBash: { ask: ["HostBash(curl*)"] } }) });
	assert.deepEqual(validateShellSave(call, asked, "deny", [exactDenyRule("host-bash", "curl https://example.com")]), { ok: true });
});

test("existing entries are preserved: validation merges additively", () => {
	const policy = makePolicy({ config: makeConfig({ hostBash: { allow: ["HostBash(echo a)"] } }) });
	const call = shellCall("echo a && curl https://example.com");
	// With the pre-existing allow rule, only the curl step needs a rule.
	assert.deepEqual(validateShellSave(call, policy, "allow", [globAllowRule("host-bash", "curl https://example.com")]), { ok: true });
});

// ── Allow plans ─────────────────────────────────────────────────────────────

test("a reliable breakdown plans per-step rules, even for a single-command prompt", () => {
	const policy = makePolicy();
	const call = shellCall("curl https://example.com");
	const explanation = explainHostShellCommand(call, policy);
	const plan = planAllowSave(call, policy, explanation);
	assert.ok(plan);
	assert.equal(plan.kind, "per-step");
	assert.ok(plan.kind === "per-step");
	assert.deepEqual(plan.perStep, [{ occurrenceId: 0, rule: "bash(curl https://example.com)" }]);
});

test("an unavailable breakdown (pwsh) keeps the whole-call suggestion when it provably works", () => {
	const policy = makePolicy();
	const call = shellCall("Get-ChildItem", "pwsh");
	const explanation = explainHostShellCommand(call, policy);
	assert.equal(explanation.breakdown.available, false, "pwsh never has a per-step breakdown");
	const plan = planAllowSave(call, policy, explanation);
	assert.ok(plan);
	assert.equal(plan.kind, "whole-call");
	assert.ok(plan.kind === "whole-call");
	assert.deepEqual(plan.rules, ["powershell(Get-ChildItem)"]);
});

test("a host-bash command with an incomplete analysis cannot be allow-saved", () => {
	const policy = makePolicy();
	const call = shellCall("echo $(compute)");
	const explanation = explainHostShellCommand(call, policy);
	assert.equal(explanation.breakdown.available, false, "command substitution makes the breakdown unavailable");
	// The incomplete call prompts regardless of the saved rule, so no allow
	// suggestion can prove the whole call: nothing is offered.
	assert.equal(planAllowSave(call, policy, explanation), null);
});

test("a whole-call suggestion for a compound command is retired on a reliable breakdown", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com");
	const explanation = explainHostShellCommand(call, policy);
	const plan = planAllowSave(call, policy, explanation);
	assert.ok(plan);
	assert.equal(plan.kind, "per-step");
	if (plan.kind !== "per-step") return;
	// Only the step lacking effective permission gets a rule; echo a is tier-allowed.
	assert.deepEqual(plan.perStep, [{ occurrenceId: 1, rule: "bash(curl https://example.com)" }]);
	// The full prefill validates per-step over all prompting occurrence IDs.
	assert.deepEqual(validateShellAllowSave(call, policy, plan.perStep.map((entry) => entry.rule), plan.perStep.map((entry) => entry.occurrenceId)), { ok: true });
});

test("an unreliable breakdown plans no guessed allow bundle", () => {
	const policy = makePolicy();
	const call = shellCall("for x in a b; do curl https://example.com; done");
	const explanation = explainHostShellCommand(call, policy);
	assert.equal(explanation.breakdown.available, false);
	assert.equal(planAllowSave(call, policy, explanation), null);
});

test("explicit ask plans no allow save", () => {
	const policy = makePolicy({ config: makeConfig({ hostBash: { ask: ["HostBash(curl*)"] } }) });
	const call = shellCall("curl https://example.com");
	assert.equal(planAllowSave(call, policy, explainHostShellCommand(call, policy)), null);
});

test("already-allowed steps are omitted and duplicate prompting subjects keep per-occurrence entries", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com && curl https://example.com");
	const plan = planAllowSave(call, policy, explainHostShellCommand(call, policy));
	assert.ok(plan);
	assert.equal(plan.kind, "per-step");
	if (plan.kind !== "per-step") return;
	assert.deepEqual(plan.perStep.map((entry) => entry.occurrenceId), [1, 2], "only the prompting steps get entries");
	assert.equal(plan.perStep[0].rule, plan.perStep[1].rule, "identical command text yields the identical rule; editor parsing dedupes");
});

test("redirect steps produce redirect-aware (verbatim) per-step rules that validate", () => {
	const policy = makePolicy();
	const call = shellCall("echo hi > /tmp/out.txt && echo done");
	const plan = planAllowSave(call, policy, explainHostShellCommand(call, policy));
	assert.ok(plan);
	assert.equal(plan.kind, "per-step");
	if (plan.kind !== "per-step") return;
	assert.deepEqual(plan.perStep, [{ occurrenceId: 0, rule: "bash(echo hi > /tmp/out.txt)" }]);
	assert.ok(plan.perStep[0].rule.includes(">"), "the pattern contains '>' so it is redirect-aware");
	assert.deepEqual(validateShellAllowSave(call, policy, plan.perStep.map((entry) => entry.rule), plan.perStep.map((entry) => entry.occurrenceId)), { ok: true });
});

// ── Per-step allow-save validation ─────────────────────────────────────────────

test("per-step validation accepts the exact prefill for all prompting steps", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com");
	assert.deepEqual(validateShellAllowSave(call, policy, [globAllowRule("host-bash", "curl https://example.com")], [1]), { ok: true });
});

test("a selection missing a prompting step still validates; the whole call need not allow", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com");
	// Only the tier-allowed echo step is selected; the curl step still prompts.
	assert.deepEqual(validateShellAllowSave(call, policy, [globAllowRule("host-bash", "echo a")], [0]), { ok: true });
});

test("a rule that does not match its selected step fails with the step name", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com");
	const result = validateShellAllowSave(call, policy, ["HostBash(/^curl https$/)"], [1]);
	assert.equal(result.ok, false);
	assert.ok(!result.ok);
	assert.match(result.error, /step 'curl https:\/\/example\.com' is not allowed/);
});

test("a redirect-requiring step validates only with the verbatim (redirect-aware) subject", () => {
	const policy = makePolicy();
	const call = shellCall("echo x > out.txt");
	const explanation = explainHostShellCommand(call, policy);
	const step = explanation.steps[0];
	assert.equal(step.requiresRedirectAwareAllow, true);
	assert.deepEqual(validateShellAllowSave(call, policy, [globAllowRule("host-bash", step.allowSubject)], [0]), { ok: true });
	const stripped = validateShellAllowSave(call, policy, [globAllowRule("host-bash", "echo x")], [0]);
	assert.equal(stripped.ok, false, "the redirect-stripped subject cannot authorize a file redirect");
});

test("defensive preconditions: empty, unknown, and duplicated selections fail closed", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com");
	const rule = globAllowRule("host-bash", "curl https://example.com");
	const empty = validateShellAllowSave(call, policy, [rule], []);
	assert.equal(empty.ok, false);
	assert.ok(!empty.ok);
	assert.match(empty.error, /no steps selected/);
	const unknown = validateShellAllowSave(call, policy, [rule], [7]);
	assert.equal(unknown.ok, false);
	assert.ok(!unknown.ok);
	assert.match(unknown.error, /changed the step breakdown/);
	const duplicated = validateShellAllowSave(call, policy, [rule], [1, 1]);
	assert.equal(duplicated.ok, false);
	assert.ok(!duplicated.ok);
	assert.match(duplicated.error, /duplicate/);
});

test("a preexisting deny rule matched by the merged evaluation fails the aggregate check", () => {
	const policy = makePolicy({ config: makeConfig({ hostBash: { deny: ["HostBash(curl*)"] } }) });
	const call = shellCall("echo a && curl https://example.com");
	const result = validateShellAllowSave(call, policy, [globAllowRule("host-bash", "curl https://example.com")], [1]);
	assert.equal(result.ok, false, "deny rules take precedence over the merged allow rule");
});

test("occurrence IDs are identical across the original and merged evaluations", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com && curl https://example.com");
	const original = explainHostShellCommand(call, policy);
	const merged = explainHostShellCommand(call, {
		...policy,
		config: { ...policy.config, hostBash: { ...policy.config.hostBash, allow: [globAllowRule("host-bash", "curl https://example.com")] } },
	});
	assert.deepEqual(merged.steps.map((step) => step.occurrenceId), original.steps.map((step) => step.occurrenceId));
	assert.deepEqual(original.steps.map((step) => step.occurrenceId), [0, 1, 2], "duplicate command text keeps distinct sequential IDs");
	// A policy change that alters step outcomes without altering syntax keeps IDs stable.
	assert.deepEqual(merged.steps.map((step) => step.decision.action), ["allow", "allow", "allow"]);
	assert.deepEqual(merged.steps.map((step) => step.display), original.steps.map((step) => step.display));
});

// ── Deny plans ──────────────────────────────────────────────────────────────

test("deny plans anchor to the deny subject of the selected occurrence IDs", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com && curl https://example.com");
	const explanation = explainHostShellCommand(call, policy);
	const rules = planDenyRules(call, explanation, [1, 2]);
	assert.deepEqual(rules, [exactDenyRule("host-bash", "curl https://example.com")], "identical steps dedupe");
	const one = planDenyRules(call, explanation, [0]);
	assert.deepEqual(one, [exactDenyRule("host-bash", "echo a")]);
});

test("selected deny rules make the whole call effectively deny", () => {
	const policy = makePolicy();
	const call = shellCall("echo a && curl https://example.com");
	const rules = planDenyRules(call, explainHostShellCommand(call, policy), [1]);
	assert.deepEqual(validateShellSave(call, policy, "deny", rules), { ok: true });
});

test("deny plan mapping stays pure: gating by reliability happens at the flow level", () => {
	const policy = makePolicy();
	const call = shellCall("echo $(compute) && curl https://example.com", "pwsh");
	const explanation = explainHostShellCommand(call, policy);
	assert.equal(explanation.breakdown.available, false, "the flow opens a blank manual editor for this case");
	// planDenyRules itself is a pure mapper over existing steps; the flow must
	// only call it when the breakdown picker is offered (reliable parsing).
	// Pwsh is one whole-command step, so occurrence 0 is the whole command.
	assert.deepEqual(planDenyRules(call, explanation, [0]), [exactDenyRule("pwsh", "echo $(compute) && curl https://example.com")]);
});

// ── Read-root input parsing ─────────────────────────────────────────────────

test("read-root input accepts exactly one plain path", () => {
	const relative = parseReadRootInput("  docs  ", "/home/user/proj");
	assert.deepEqual(relative, { ok: true, root: "/home/user/proj/docs" });
	const home = parseReadRootInput("~/docs", "/home/user/proj");
	assert.ok(home.ok);
	assert.match(home.root, /docs$/);
});

test("read-root input rejects multiple lines and multiple tokens", () => {
	const multiline = parseReadRootInput("/a\n/b", "/home/user/proj");
	assert.equal(multiline.ok, false);
	assert.match(multiline.error, /exactly one/);
	const spaced = parseReadRootInput("/a /b", "/home/user/proj");
	assert.equal(spaced.ok, false);
	assert.match(spaced.error, /single path/);
	const empty = parseReadRootInput("", "/home/user/proj");
	assert.equal(empty.ok, false);
});

test("ordinary Bash and PowerShell prefills stay unchanged; deny prefills are exact", () => {
	assert.equal(globAllowRule("host-bash", "echo a.b(c)"), "bash(echo a.b(c))");
	assert.equal(globAllowRule("pwsh", "Get-Child*"), "powershell(Get-Child*)");
	assert.equal(globAllowRule("pwsh", "/tmp/"), "powershell(/tmp/)");
	assert.equal(globAllowRule("pwsh", "@guard:exp:2a"), "powershell(@guard:exp:2a)");
	assert.equal(exactDenyRule("pwsh", "Get-Child*"), "powershell(/^Get-Child\\*$/)");
});

test("Bash allow prefills are anchored exact for wildcard, regex-shaped, and expansion-marker subjects", () => {
	const cases = [
		["curl https://example.com/*", "curl https://example.com/anything"],
		["curl https://example.com/a?b", "curl https://example.com/acb"],
		["/tmp/", "rm /tmp/anything"],
		["/(/", "other"], // invalid as a regex if emitted verbatim
		["ls @guard:exp:2a", "ls @guard:exp:2b"],
		["ls '@guard:exp:2a'", "ls '@guard:exp:2b'"],
	];
	for (const [subject, different] of cases) {
		const rule = globAllowRule("host-bash", subject);
		assert.equal(rule, exactDenyRule("host-bash", subject), subject);
		const parsed = parseRule(rule);
		assert.ok(parsed?.regex, rule);
		assert.equal(parsed.regex.test(subject), true, rule);
		assert.equal(parsed.regex.test(different), false, rule);
		assert.deepEqual(notExactShellRules(rule, [subject]), [], rule);
	}
});

test("multiline original shell sources produce no allow plan or suggestion even when steps are single-line", () => {
	const policy = makePolicy();
	for (const command of ["curl https://example.com\ncurl https://example.org", "curl https://example.com\r\ncurl https://example.org", "curl https://example.com\r", "curl https://example.com \\\n--head"]) {
		const call = shellCall(command);
		const analysis = analysisForSync(call);
		const explanation = explainHostShellCommandPolicy(call, policy, analysis);
		assert.equal(explanation.breakdown.available, true, JSON.stringify(command));
		assert.ok(explanation.steps.every((step) => step.allowSubject !== null && !/[\r\n]/.test(step.allowSubject)), JSON.stringify(command));
		assert.equal(planAllowSavePolicy(call, policy, explanation, analysis), null, JSON.stringify(command));
		assert.equal(suggestRule(call, policy, analysis), null, JSON.stringify(command));
	}
	const pwsh = shellCall("Get-ChildItem\nGet-Location", "pwsh");
	assert.equal(suggestRule(pwsh, policy, analysisForSync(pwsh)), null);
	assert.equal(planAllowSave(pwsh, policy, explainHostShellCommand(pwsh, policy)), null);
});

test("tilde commands save a readable rule that round-trips through compile and match", () => {
	const policy = makePolicy();
	const allowed = (rule: string) => ({ ...policy, config: mergeConfig({ hostBash: { allow: [rule] } }, {}, policy.cwd) });
	for (const command of ["cd ~/x", "source ~/.nvm/nvm.sh", "mkdir -p ~/'a b'", "cd ~user/x", "cd ~/", 'cd ~/"literal*"', String.raw`cd ~/literal\*`, "cd ~", "cd ~+/x", '"cd" ~/x']) {
		const call = shellCall(command);
		const analysis = analysisForSync(call);
		const explanation = explainHostShellCommandPolicy(call, policy, analysis);
		assert.ok(analysis.calls.every((step) => step.hasActiveExpansion === false), command);
		const plan = planAllowSavePolicy(call, policy, explanation, analysis);
		const suggestion = suggestRule(call, policy, analysis);
		assert.ok(plan !== null, `plan for ${command}`);
		const rule = suggestion?.allow?.[0];
		assert.ok(rule, `suggestion for ${command}`);
		// The saved rule compiles and matches the subject that produced it...
		const subject = explanation.steps[0].allowSubject!;
		assert.equal(parseRule(rule!)?.regex?.test(subject), true, `${rule} !~ ${subject}`);
		// ...and the merged config lets the original command through.
		assert.equal(explainHostShellCommandPolicy(call, allowed(rule!), analysis).decision.action, "allow", `${command} via ${rule}`);
	}
	// A readable tilde rule never reaches the quoted/escaped literal spelling.
	const tilde = shellCall("cd ~/x");
	const tildeRule = suggestRule(tilde, policy, analysisForSync(tilde))!.allow![0];
	assert.equal(tildeRule, "bash(cd ~/x)");
	for (const literal of ["cd '~/x'", String.raw`cd \~/x`]) {
		const literalCall = shellCall(literal);
		assert.equal(explainHostShellCommandPolicy(literalCall, allowed(tildeRule), analysisForSync(literalCall)).decision.action, "prompt", literal);
		const literalRule = suggestRule(literalCall, policy, analysisForSync(literalCall))!.allow![0];
		assert.equal(explainHostShellCommandPolicy(tilde, allowed(literalRule), analysisForSync(tilde)).decision.action, "prompt", literalRule);
	}
	// Mixed expansion (glob or dynamic anywhere in the word) keeps refusing saves.
	for (const command of ["cd ~/x*", "cd ~/$HOME/x", "cd $HOME/x", 'echo "$HOME"', "ls *.ts", "cd ~/{a,b}"]) {
		const call = shellCall(command);
		const analysis = analysisForSync(call);
		const explanation = explainHostShellCommandPolicy(call, policy, analysis);
		assert.equal(planAllowSavePolicy(call, policy, explanation, analysis), null, command);
		assert.equal(suggestRule(call, policy, analysis), null, command);
	}
});

// ── The not-exact advisory predicate ───────────────────────────────────────

test("notExactShellRules stays silent for faithful globs, faithful deny prefills, and slash-bearing references", () => {
	assert.deepEqual(notExactShellRules("HostBash(curl https://example.com)", ["curl https://example.com"]), []);
	assert.deepEqual(notExactShellRules("HostBash(echo a.b(c))", ["echo a.b(c)"]), []);
	assert.deepEqual(notExactShellRules(exactDenyRule("host-bash", "curl https://example.com"), ["curl https://example.com"]), []);
	assert.deepEqual(notExactShellRules(exactDenyRule("pwsh", "Get-Content x"), ["Get-Content x"]), []);
	// The anchored exact form escapes '/' and compilePattern does not: compare
	// the body text, never RegExp.source.
	assert.deepEqual(notExactShellRules("HostBash(/^cd \\/tmp\\/$/)", ["cd /tmp/"]), []);
	assert.deepEqual(notExactShellRules("", ["echo a"]), []);
	assert.deepEqual(notExactShellRules("  \n\t\n", ["echo a"]), []);
	// A reference list that rules never have to match still never flags a
	// metacharacter-free glob.
	assert.deepEqual(notExactShellRules("HostBash(echo a)", ["echo b"]), []);
});

test("notExactShellRules flags wildcards, bare tool rules, and deviating or malformed regex lines", () => {
	assert.deepEqual(notExactShellRules("HostBash(Get-Child*)", ["Get-Child"]), ["HostBash(Get-Child*)"]);
	assert.deepEqual(notExactShellRules("HostBash(find . -name \"*.ts\")", ["find . -name \"*.ts\""]), ["HostBash(find . -name \"*.ts\")"]);
	assert.deepEqual(notExactShellRules("HostBash(rm foo?.txt)", ["rm foo?.txt"]), ["HostBash(rm foo?.txt)"]);
	assert.deepEqual(notExactShellRules("HostBash", ["echo a"]), ["HostBash"]);
	assert.deepEqual(notExactShellRules("HostBash(/^curl https:/)", ["curl https://example.com"]), ["HostBash(/^curl https:/)"]);
	assert.deepEqual(notExactShellRules("not a rule", ["echo a"]), ["not a rule"]);
	// An uncompilable regex body must not throw.
	assert.deepEqual(notExactShellRules("HostBash(/(/)", ["/(/"]), ["HostBash(/(/)"]);
	// Reordering a mixed bundle never changes which lines are flagged.
	const faithful = "HostBash(echo a)";
	const broader = "HostBash(git *)";
	assert.deepEqual(notExactShellRules(`${faithful}\n${broader}`, ["echo a", "git status"]), [broader]);
	assert.deepEqual(notExactShellRules(`${broader}\n${faithful}`, ["echo a", "git status"]), [broader]);
});

test("an intentional broad regex is still accepted and flagged as advisory", () => {
	const policy = makePolicy();
	const call = shellCall("/tmp/");
	// User-edited broad regexes retain their existing semantics and warning.
	assert.equal(compilePattern("/tmp/").test("rm -rf /var/tmp"), true);
	assert.deepEqual(validateShellAllowSave(call, policy, ["bash(/tmp/)"], [0]), { ok: true });
	assert.deepEqual(notExactShellRules("bash(/tmp/)", ["/tmp/"]), ["bash(/tmp/)"]);
	const bad = parseShellRuleLines("bash(/(/)", "host-bash");
	assert.equal(bad.ok, false);
	if (!bad.ok) assert.match(bad.error, /invalid regex/);
});

test("redirect steps keep the allow-subject versus deny-subject distinction", () => {
	const policy = makePolicy();
	const call = shellCall("curl https://example.com 2>&1 && touch b");
	const explanation = explainHostShellCommand(call, policy);
	const plan = planAllowSave(call, policy, explanation);
	assert.ok(plan);
	assert.equal(plan.kind, "per-step");
	if (plan.kind !== "per-step") return;
	const curlStep = explanation.steps.find((step) => step.subject?.startsWith("curl "))!;
	// A harmless trailing redirect is stripped from the allow subject but kept
	// in the deny subject.
	assert.equal(plan.perStep[0].rule, "bash(curl https://example.com)");
	assert.equal(globAllowRule("host-bash", curlStep.allowSubject), plan.perStep[0].rule);
	assert.deepEqual(planDenyRules(call, explanation, [curlStep.occurrenceId]), [exactDenyRule("host-bash", "curl https://example.com 2>& 1")]);
	assert.deepEqual(validateShellAllowSave(call, policy, plan.perStep.map((entry) => entry.rule), plan.perStep.map((entry) => entry.occurrenceId)), { ok: true });
});

test("an expansion-bearing step receives no allow plan or suggestion", () => {
	const policy = makePolicy();
	const call = shellCall("curl https://example.com/*");
	const analysis = analysisForSync(call);
	const explanation = explainHostShellCommandPolicy(call, policy, analysis);
	const subject = explanation.steps[0].allowSubject;
	assert.ok(subject);
	assert.match(subject, /@guard:exp:/, "unquoted wildcard is represented by the expansion marker");
	// Active expansion is never allow-authorizable, so nothing is planned.
	assert.equal(planAllowSavePolicy(call, policy, explanation, analysis), null);
	assert.equal(suggestRule(call, policy, analysis), null);
	// Even a hand-built anchored marker rule cannot pass validation: the
	// merged policy still prompts on the expansion-bearing step.
	assert.notEqual(validateShellAllowSavePolicy(call, policy, [exactDenyRule("host-bash", subject)], [0], analysis).ok, true);
});

test("web_fetch and MCP save parsers/validators enforce canonical syntax and strict research", () => {
	const wfOk = parseWebFetchRuleLines("web_fetch(https://docs.example.com/*)\nweb_fetch(https://docs.example.com/*)");
	assert.ok(wfOk.ok);
	assert.deepEqual(wfOk.rules, ["web_fetch(https://docs.example.com/*)"]);
	assert.equal(parseWebFetchRuleLines("WebFetch(https://docs.example.com/*)").ok, false);
	assert.equal(parseWebFetchRuleLines("bash(ls)").ok, false);

	const mcpOk = parseMcpRuleLines("mcp__slack__*\nmcp(read_*)");
	assert.ok(mcpOk.ok);
	assert.deepEqual(mcpOk.rules, ["mcp__slack__*", "mcp(read_*)"]);
	assert.equal(parseMcpRuleLines("Mcp(slack_*)").ok, false);
	assert.equal(parseMcpRuleLines("web_fetch(https://a.com/*)").ok, false);

	const wfCall: GuardCall = { kind: "web-fetch", url: "https://docs.example.com/a" };
	assert.deepEqual(validateWebFetchSave(wfCall, makePolicy(), "allow", ["web_fetch(https://docs.example.com/*)"]), { ok: true });
	assert.equal(validateWebFetchSave(wfCall, makePolicy(), "allow", ["web_fetch(https://other.example.com/*)"]).ok, false);
	assert.equal(validateWebFetchSave(wfCall, makePolicy({ profile: "research" }), "allow", ["web_fetch(https://docs.example.com/*)"]).ok, false);
	assert.deepEqual(validateWebFetchSave(wfCall, makePolicy({ profile: "research" }), "deny", ["web_fetch(https://docs.example.com/*)"]), { ok: true });

	const mcpCall: GuardCall = { kind: "remote-write", tool: "mcp__slack__post_message", input: { channel: "C1" } };
	assert.deepEqual(validateMcpSave(mcpCall, makePolicy(), "allow", ["mcp__slack__*"]), { ok: true });
	assert.equal(validateMcpSave(mcpCall, makePolicy(), "allow", ["mcp__github__*"]).ok, false);
	assert.equal(validateMcpSave(mcpCall, makePolicy({ profile: "research" }), "allow", ["mcp__slack__*"]).ok, false);
	assert.deepEqual(validateMcpSave(mcpCall, makePolicy({ profile: "research" }), "deny", ["mcp__slack__post_message"]), { ok: true });
});

// ── Edited read-root validation (runtime.ts, real filesystem) ────────────────

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after } from "node:test";
import { validateReadRootSave } from "../extensions/guard/policy/read-grants.ts";

// Roots must live outside the workspace and outside guard's reserved
// mountpoints (/tmp included), so fixtures live under the real home directory
// and are removed after the suite.
const fixtureBase = fs.mkdtempSync(path.join(os.homedir(), ".pi-guard-root-fixtures-"));
after(() => { fs.rmSync(fixtureBase, { recursive: true, force: true }); });

function makeFixtureDir(...parts: string[]): string {
	const dir = path.join(fixtureBase, ...parts);
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

test("an edited root that covers the request path validates and canonicalizes", { skip: process.platform === "win32" ? "read grants require POSIX mount paths" : false }, () => {
	const base = makeFixtureDir("cover");
	const workspace = makeFixtureDir("cover", "ws");
	const rootDir = makeFixtureDir("cover", "root");
	const request = path.join(rootDir, "sub", "file.txt");
	fs.mkdirSync(path.join(rootDir, "sub"), { recursive: true });
	assert.equal(validateReadRootSave(rootDir, request, workspace), rootDir, "the canonical (realpath) root is returned");
	// A symlinked spelling canonicalizes to the same root.
	const link = path.join(base, "alias");
	fs.symlinkSync(rootDir, link);
	assert.equal(validateReadRootSave(link, request, workspace), rootDir);
});

test("an unrelated root is rejected even when it is a valid directory", { skip: process.platform === "win32" ? "read grants require POSIX mount paths" : false }, () => {
	const workspace = makeFixtureDir("unrelated", "ws");
	const rootDir = makeFixtureDir("unrelated", "root");
	const other = makeFixtureDir("unrelated", "other");
	assert.throws(() => validateReadRootSave(other, path.join(rootDir, "file.txt"), workspace), /does not cover/);
	void rootDir; void workspace;
});

test("prefix traps respect path boundaries: a sibling prefix root does not cover", { skip: process.platform === "win32" ? "read grants require POSIX mount paths" : false }, () => {
	const parent = makeFixtureDir("prefix");
	const workspace = makeFixtureDir("prefix", "ws");
	const covered = makeFixtureDir("prefix", "data");
	const sibling = makeFixtureDir("prefix", "data-two");
	assert.throws(() => validateReadRootSave(sibling, path.join(covered, "file.txt"), workspace), /does not cover/);
	assert.equal(validateReadRootSave(covered, path.join(covered, "file.txt"), workspace), covered);
});

test("a root inside the workspace is rejected by the existing mountability rule", { skip: process.platform === "win32" ? "read grants require POSIX mount paths" : false }, () => {
	const workspace = makeFixtureDir("inside", "ws");
	assert.throws(() => validateReadRootSave(workspace, path.join(workspace, "file.txt"), workspace), /covered by the workspace/);
});

test("missing and non-directory roots fail with the existing grant errors", () => {
	const workspace = makeFixtureDir("missing", "ws");
	const rootDir = makeFixtureDir("missing", "root");
	assert.throws(() => validateReadRootSave(path.join(rootDir, "nope"), path.join(rootDir, "file.txt"), workspace));
	const filePath = path.join(rootDir, "plain.txt");
	fs.writeFileSync(filePath, "x");
	assert.throws(() => validateReadRootSave(filePath, filePath, workspace), /directories/);
});

test("hard-excluded roots keep failing with the existing reason", () => {
	const workspace = makeFixtureDir("hard", "ws");
	const home = makeFixtureDir("hard", "home");
	const sshDir = path.join(home, ".ssh");
	const oldHome = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	try {
		process.env.HOME = home;
		if (process.platform === "win32") process.env.USERPROFILE = home;
		fs.mkdirSync(sshDir, { recursive: true });
		assert.throws(() => validateReadRootSave(sshDir, path.join(sshDir, "known_hosts"), workspace), /hard-excluded|sensitive|never mounted/);
	} finally {
		if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
		if (oldUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldUserProfile;
	}
});
