// Transition-table tests for the authority-free prompt flows
// (prompt-flow.ts): every action and cancellation origin, empty submissions,
// invalid edits, preview re-edit, steering collection rules, and the
// option-eligibility boundary for hosts without owned stages. Persistence,
// transitions, and steering delivery are caller responsibilities (covered by
// tests/guard-dialogs.test.mts wiring); prompt flows must perform none.
// Run: node --test tests/guard-prompt-flow.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";

import { displayPath } from "../extensions/shared/display-path.ts";
import type { StructuredCall } from "../extensions/guard/policy/structured.ts";
import {
	COMMAND_TRUNCATE_BUDGET,
	STRUCTURED_ROW_CAP,
	allowAllQueuedLabel,
	collectSteering,
	executionPromptTitle,
	formatCommandBlock,
	remoteRulePromptTitle,
	runExecutionPrompt,
	runReadGrantPrompt,
	runRemoteRulePrompt,
	runStructuredPrompt,
	runWriteEditPrompt,
	sanitizeDisplayText,
	structuredPromptDisplay,
	structuredPromptTitle,
	structuredSavePreview,
	switchProfileLabel,
	truncateCommand,
	truncateWindow,
	writeEditPromptTitle,
	type ExecutionFlowOutcome,
	type PromptFlowIO,
	type ReadFlowOutcome,
} from "../extensions/guard/prompt-flow.ts";
import { parseWebFetchRuleLines, parseMcpRuleLines } from "../extensions/guard/policy/save.ts";
import type { AllowSavePlan } from "../extensions/guard/policy/save.ts";
import { mergeConfig, type GuardConfig } from "../extensions/guard/policy/config.ts";
import { explainHostShellCommand as explainHostShellCommandPolicy, type Decision, type HostShellExplanation } from "../extensions/guard/policy/bash-eval.ts";
import type { PolicyState } from "../extensions/guard/policy/effects.ts";
import type { GuardCall } from "../extensions/guard/policy/state.ts";
import { parseReadRootInput, parseShellRuleLines, parseStructuredRuleLines, planAllowSave as planAllowSavePolicy, planDenyRules as planDenyRulesPolicy, validateShellAllowSave as validateShellAllowSavePolicy, validateShellSave as validateShellSavePolicy } from "../extensions/guard/policy/save.ts";
import { promptRecordLines } from "../extensions/guard/prompt-record.ts";
import { analysisForSync } from "./shellast-sync.mts";

function makeConfig(overrides: Partial<GuardConfig> = {}, cwd = "/home/user/proj"): ReturnType<typeof mergeConfig> {
	return mergeConfig(overrides, {}, cwd);
}
function makePolicy(overrides: Partial<PolicyState> = {}): PolicyState {
	const cwd = overrides.config?.cwd ?? "/home/user/proj";
	return { profile: "work", sandbox: false, config: makeConfig({}, cwd), cwd, inherited: false, interactive: true, ...overrides };
}

/** Scripted IO: select answers and editor texts are consumed in order. */
function makeIO(script: { select?: (string | undefined)[]; editor?: (string | undefined)[]; input?: (string | undefined)[]; picker?: (number[] | undefined)[] } = {}) {
	const calls = { select: [] as string[], editor: [] as string[], input: [] as string[], picker: [] as string[], notify: [] as string[] };
	const io: PromptFlowIO = {
		select: async (title, options) => {
			calls.select.push(`${title}\n@@${options.join("|")}`);
			return script.select?.shift();
		},
		editor: async (title, prefill, _signal, noteFor) => {
			// The note parts come before @@prefill so existing endsWith/includes
			// assertions on the prefill keep working.
			calls.editor.push(`${title}\n@@noteFor:${noteFor ? "present" : "absent"}\n@@note:${noteFor?.(prefill) ?? "none"}\n@@prefill:${prefill}`);
			return script.editor?.shift();
		},
		picker: async (title, steps, _signal, options) => {
			calls.picker.push(`${title}\n@@${steps.map((s) => s.label).join("|")}\n@@options:${options ? JSON.stringify(options) : "none"}\n@@selectable:${steps.map((s) => s.selectable === false ? "no" : "yes").join("|")}`);
			return script.picker?.shift();
		},
		inputText: async (title) => {
			calls.input.push(title);
			return script.input?.shift();
		},
		notify: (message) => calls.notify.push(message),
	};
	return { io, calls };
}

const signal = () => new AbortController().signal;

/** An IO surface without the owned editor/picker stages (RPC/native hosts). */
function ioWithoutStages(script: { select?: (string | undefined)[]; input?: (string | undefined)[] } = {}) {
	const full = makeIO(script);
	const io: PromptFlowIO = {
		select: full.io.select,
		inputText: full.io.inputText,
		notify: full.io.notify,
	};
	return { io, calls: full.calls };
}

/** The title part of a recorded stage call (`<title>\n@@<details>`). */
function stageTitle(call: string | undefined): string {
	return call?.split("\n@@")[0] ?? "";
}

const shellCall = (command: string, shell: "host-bash" | "pwsh" = "host-bash"): Extract<GuardCall, { kind: "host-shell" }> => ({ kind: "host-shell", shell, command });

// Synchronous test façade over the async shell-ast analysis (see shellast-sync.mts).
function explainHostShellCommand(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState) {
	return explainHostShellCommandPolicy(call, policy, analysisForSync(call));
}
function planAllowSave(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState, explanation: Parameters<typeof planAllowSavePolicy>[2]) {
	return planAllowSavePolicy(call, policy, explanation, analysisForSync(call));
}
function planDenyRules(call: Extract<GuardCall, { kind: "host-shell" }>, explanation: Parameters<typeof planDenyRulesPolicy>[1], ids: readonly number[]) {
	return planDenyRulesPolicy(call, explanation, ids);
}
function validateShellSave(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState, intent: "allow" | "deny", rules: readonly string[]) {
	return validateShellSavePolicy(call, policy, intent, rules, analysisForSync(call));
}
function validateShellAllowSave(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState, rules: readonly string[], ids: readonly number[]) {
	return validateShellAllowSavePolicy(call, policy, rules, ids, analysisForSync(call));
}

function realDeps(command = "echo a && curl https://example.com", configOverrides: Partial<GuardConfig> = {}) {
	const policy = makePolicy({ config: makeConfig(configOverrides) });
	const call = shellCall(command);
	const explanation = explainHostShellCommand(call, policy);
	return {
		policy,
		call,
		explanation,
		allowPlan: planAllowSave(call, policy, explanation) as AllowSavePlan | null,
	};
}

/** The editor-facing rules of an allow plan (either kind). */
function planRules(plan: AllowSavePlan): string[] {
	return plan.kind === "whole-call" ? plan.rules : plan.perStep.map((entry) => entry.rule);
}

function baseExecutionDeps(overrides: Partial<Parameters<typeof runExecutionPrompt>[0]> = {}): Parameters<typeof runExecutionPrompt>[0] {
	// Validators bind to the overridden command so per-step and whole-call
	// validation matches the explanation under test.
	const real = realDeps(overrides.command ?? "echo a && curl https://example.com");
	return {
		io: makeIO().io,
		signal: signal(),
		toolName: "bash",
		command: real.call.command,
		decision: real.explanation.decision,
		explanation: real.explanation,
		allowPlan: real.allowPlan,
		denySaveSupported: true,
		shell: "host-bash",
		scopes: ["project", "user"],
		parseRules: (text) => parseShellRuleLines(text, "host-bash"),
		validateRules: (intent, rules) => validateShellSave(real.call, real.policy, intent, rules),
		validateAllowSave: (rules, ids) => validateShellAllowSave(real.call, real.policy, rules, ids),
		denyRulesFor: (ids) => planDenyRules(real.call, real.explanation, ids),
		destination: (scope) => scope === "project" ? "/home/user/proj/.pi/guard.local.json" : "~/.pi/agent/guard.json",
		...overrides,
	};
}

// ── Action menu and initial cancellation ────────────────────────────────────

test("a capable TUI offers the flat action menu with eligible saves", async () => {
	const { io, calls } = makeIO({ select: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: { kind: "per-step", perStep: [{ occurrenceId: 1, rule: "bash(/^curl https:\\/\\/example\\.com$/)" }] } }));
	const [_title, options] = calls.select[0].split("\n@@");
	assert.ok(options.includes("Allow once"));
	assert.ok(options.includes("Save allow (project)"));
	assert.ok(options.includes("Save allow (user)"));
	assert.ok(options.includes("Edit rule..."));
	assert.ok(options.includes("Deny (steer)"));
});

test("a host without owned stages offers 1-keypress actions without Edit rule...", async () => {
	const { io, calls } = ioWithoutStages({ select: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: { kind: "whole-call", rules: ["bash(x)"], patch: { allow: ["bash(x)"] } } }));
	const options = calls.select[0].split("\n@@")[1];
	assert.deepEqual(options.split("|"), ["Allow once", "Save allow (project)", "Save allow (user)", "Deny (steer)"]);
});

test("initial selector cancellation denies without saving or steering", async () => {
	const { io, calls } = makeIO({ select: [undefined] });
	const outcome: ExecutionFlowOutcome = await runExecutionPrompt(baseExecutionDeps({ io }));
	assert.deepEqual(outcome, { kind: "deny-once", explicit: false, steering: undefined });
	assert.equal(calls.input.length, 0, "no steering input was opened");
});

test("the approval prompt renders the command, decision, and each reliable step", async () => {
	const { io, calls } = makeIO({ select: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({ io }));
	const title = stageTitle(calls.select[0]);
	assert.ok(title.includes("Allow Bash subcommand?"), title);
	assert.ok(title.includes("Full command:\n  echo a && curl https://example.com"), title);
	assert.ok(title.includes("   [✓] echo a"), title);
	assert.ok(title.includes(" » [?] curl https://example.com"), title);
	assert.ok(!title.includes("Why:"), title);
});

test("the breakdown cursor marks every prompting step, not one attributed step", async () => {
	const command = "curl https://example.com && echo ok && curl https://example.org";
	const real = realDeps(command);
	const { io, calls } = makeIO({ select: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({ io, command, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan }));
	const title = stageTitle(calls.select[0]);
	assert.ok(title.includes(" » [?] curl https://example.com"), title);
	assert.ok(title.includes(" » [?] curl https://example.org"), title);
	assert.ok(title.includes("   [✓] echo ok"), title);
	assert.equal((title.match(/» /g) ?? []).length, 2, "only prompting steps carry the cursor");
});

test("a multi-line failing subcommand with an unavailable breakdown keeps the labeled failing step", async () => {
	const command = "cat > wl-debug.mts <<'EOF'\nconsole.log(1)\nEOF\nrm wl-debug.mts";
	const real = realDeps(command);
	const { io, calls } = makeIO({ select: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({
		io,
		command,
		decision: real.explanation.decision,
		explanation: real.explanation,
		allowPlan: null,
	}));
	const title = stageTitle(calls.select[0]);
	assert.ok(title.includes("Breakdown unavailable: the command uses a heredoc or here-string"), title);
	assert.ok(!title.includes("Breakdown:\n"), title);
});

test("an unavailable breakdown is explicitly marked in the prompt", async () => {
	const real = realDeps("for x in a b; do curl https://example.com; done");
	const { io, calls } = makeIO({ select: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({
		io,
		command: real.call.command,
		decision: real.explanation.decision,
		explanation: real.explanation,
		allowPlan: null,
	}));
	const title = stageTitle(calls.select[0]);
	assert.ok(title.includes("Breakdown unavailable:"), title);
	assert.ok(title.includes("Breakdown unavailable: the command uses a grouping construct (loop, conditional, or block)"), title);
	assert.ok(!title.includes("Breakdown:\n"), title);
});

test("an unavailable breakdown renders the offending fragment for a hidden conditional", async () => {
	const command = 'cd bottlecap && cargo fmt --all -- --check && cargo clippy --locked --workspace --all-targets --features default,test-mode --jobs 2 -- -D warnings > /tmp/bottlecap-simplify-clippy.log 2>&1 && cargo nextest run --locked --workspace --features test-mode --build-jobs 2 --test-threads 2 > /tmp/bottlecap-simplify-after.log 2>&1 && cargo test --locked --workspace --doc --features test-mode --jobs 2 > /tmp/bottlecap-simplify-doctests.log 2>&1; result=$?; tail -n 12 /tmp/bottlecap-simplify-clippy.log; tail -n 5 /tmp/bottlecap-simplify-after.log; if test -f /tmp/bottlecap-simplify-doctests.log; then tail -n 14 /tmp/bottlecap-simplify-doctests.log; fi; exit "$result"';
	const real = realDeps(command);
	const { io, calls } = makeIO({ select: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({
		io,
		command: real.call.command,
		decision: real.explanation.decision,
		explanation: real.explanation,
		allowPlan: null,
	}));
	const title = stageTitle(calls.select[0]);
	assert.ok(title.includes("Breakdown unavailable: the command uses a grouping construct (loop, conditional, or block)"), title);
	assert.ok(!title.includes("Breakdown:\n"), title);
});

// ── Display window and the duplicate reason line ────────────────────────────

/** The approval title for one real command under the default profile. */
function titleFor(command: string, configOverrides: Partial<GuardConfig> = {}, shell: "host-bash" | "pwsh" = "host-bash"): string {
	const policy = makePolicy({ config: makeConfig(configOverrides) });
	const explanation = explainHostShellCommand(shellCall(command, shell), policy);
	return executionPromptTitle({ toolName: shell === "pwsh" ? "pwsh" : "bash", command, decision: explanation.decision, explanation, shell });
}

/** The approval title for a non-shell executor's code (no breakdown block). */
function codeTitleFor(command: string): string {
	return executionPromptTitle({ toolName: "bash", command, decision: { action: "prompt", reason: "unreliable parsing" }, explanation: null, shell: "host-bash" });
}

/** A compound command long enough to exceed the display budget. */
const longCompound = `curl https://example.com/${"a".repeat(200)} && curl https://example.org/${"b".repeat(100)}`;

/** A loop command over the budget, whose body and `done` sit past the cut. */
const longLoop = `cd /home/user/proj && for spec in ${["DataDog/dd-trace-dotnet 4281", "DataDog/dd-trace-py 12893", "DataDog/dd-trace-js 5102", "DataDog/serverless-e2e-tests 1358", "DataDog/dd-trace-go 3097", "DataDog/dd-trace-rb 3918", "DataDog/datadog-lambda-extension 812"].map((spec) => `"${spec}"`).join(" ")}; do set -- $spec; gh pr view $2 --repo $1 --json number,title,state,headRefName,mergeable; done`;

const GROUPING_REASON = "the command uses a grouping construct (loop, conditional, or block)";

/** The head, the hidden count, and the tail of a windowed string. */
function windowParts(text: string): { head: string; hidden: number; tail: string } {
	const match = /^([\s\S]*?)\.\.\. \(\+(\d+) more chars\) \.\.\.([\s\S]*)$/.exec(text);
	assert.ok(match, `no window marker in: ${text}`);
	return { head: match[1], hidden: Number(match[2]), tail: match[3] };
}

test("the command window keeps the head, the hidden count, and the tail", () => {
	assert.ok(longLoop.length > COMMAND_TRUNCATE_BUDGET);
	const window = truncateWindow(longLoop);
	assert.equal(window.truncated, true);
	assert.ok(window.text.length <= COMMAND_TRUNCATE_BUDGET, `${window.text.length} chars`);
	const { head, hidden, tail } = windowParts(window.text);
	// The marker reports exactly what is not shown, and the shown text is the
	// original text's own head and tail (never resynthesized).
	assert.equal(hidden, longLoop.length - head.length - tail.length);
	assert.ok(longLoop.startsWith(head), head);
	assert.ok(longLoop.endsWith(tail), tail);
	assert.ok(tail.includes("done"), `the loop body and its terminator stay visible: ${tail}`);
	// The window is stable: a windowed string is inside the budget, so a second
	// call returns it unchanged.
	assert.equal(truncateCommand(window.text), window.text);

	// Text at or under the budget is returned verbatim with no marker.
	for (const size of [COMMAND_TRUNCATE_BUDGET - 1, COMMAND_TRUNCATE_BUDGET]) {
		const exact = "echo ".repeat(size).slice(0, size);
		assert.deepEqual(truncateWindow(exact), { text: exact, truncated: false });
		assert.equal(truncateCommand(exact), exact);
	}

	// One very long token has no whitespace to snap to, so the arithmetic split
	// stands, the budget is exact, and both sides keep their text.
	const token = "x".repeat(600);
	const tokenWindow = truncateWindow(token);
	assert.equal(tokenWindow.text.length, COMMAND_TRUNCATE_BUDGET);
	const tokenParts = windowParts(tokenWindow.text);
	assert.equal(tokenParts.head, token.slice(0, tokenParts.head.length));
	assert.equal(tokenParts.hidden, 600 - tokenParts.head.length - tokenParts.tail.length);

	// Every length and shape stays inside the budget, including the digit-count
	// boundary where the hidden count gains a digit.
	for (const size of [301, 330, 376, 377, 500, 999, 1000]) {
		const inputs = [
			"echo abcdefgh ".repeat(Math.ceil(size / 13)).slice(0, size),
			"cmd-abcdef\n".repeat(Math.ceil(size / 11)).slice(0, size),
			"x".repeat(size),
		];
		for (const input of inputs) {
			assert.equal(input.length, size);
			const out = truncateWindow(input).text;
			assert.ok(out.length <= COMMAND_TRUNCATE_BUDGET, `${size} chars in, ${out.length} chars out`);
			assert.equal(truncateCommand(out), out, `not idempotent for a ${size}-char input`);
			assert.ok(out.startsWith(input.slice(0, 1)), `the head starts where the text does: ${out.slice(0, 20)}`);
		}
	}
});

test("an over-budget command gets the truncated label, its tail, and never an empty side", () => {
	const title = titleFor(longCompound);
	assert.ok(title.includes("Full command (truncated):"), title);
	assert.ok(!title.includes("Full command:\n"), title);
	const { tail } = windowParts(title);
	assert.ok(tail.trim().length > 0, `tail is blank: ${JSON.stringify(tail)}`);
	assert.ok(tail.includes("example.org"), tail);

	// A command inside the budget is untouched and keeps both the old label and
	// the whole-command claim it makes.
	const short = "echo a && curl https://example.com";
	const shortTitle = titleFor(short);
	assert.ok(shortTitle.includes(`Full command:\n  ${short}`), shortTitle);
	assert.ok(!shortTitle.includes("(truncated)"), shortTitle);

	// Non-shell executors use the same window under their own label, and the
	// "Why:" line stays whatever the reason is (there is no breakdown line to
	// duplicate when the explanation is absent).
	const longCode = codeTitleFor("print('x')\n".repeat(40));
	assert.ok(longCode.includes("Code (truncated):"), longCode);
	assert.ok(longCode.includes("Why: unreliable parsing"), longCode);
	assert.ok(codeTitleFor("print(1)").includes("Code:\n  print(1)"));
});

test("the window is built from one truncation, so label and text cannot disagree", () => {
	const long = formatCommandBlock(longCompound);
	assert.deepEqual(long, { label: "Full command (truncated):", text: truncateCommand(longCompound) });
	assert.deepEqual(formatCommandBlock("echo ok"), { label: "Full command:", text: "echo ok" });
	const code = formatCommandBlock(longCompound, "code");
	assert.equal(code.label, "Code (truncated):");
	assert.equal(code.text, long.text);
	assert.equal(formatCommandBlock("echo ok", "code").label, "Code:");
});

test("a long loop command keeps its tail and prints its reason exactly once", () => {
	assert.ok(longLoop.length > COMMAND_TRUNCATE_BUDGET);
	const title = titleFor(longLoop);
	assert.ok(title.includes("Full command (truncated):"), title);
	assert.ok(title.includes("done"), title);
	assert.equal(title.split(GROUPING_REASON).length - 1, 1, title);
	assert.ok(!title.includes("Why:"), title);
});

test("the Why line is dropped exactly when the breakdown line already printed it", () => {
	// Whole-command cause: the decision reason IS the breakdown reason.
	assert.ok(!titleFor("for x in a b; do curl https://example.com; done").includes("Why:"));
	// A single incomplete call: the step's own reason is the same sentence.
	const single = titleFor("echo $(date)");
	assert.ok(!single.includes("Why:"), single);
	assert.ok(single.includes("Breakdown unavailable: the command uses command substitution"), single);
	// A multi-step where the incomplete step lost: the subcommand prefix is
	// stripped before the comparison, and the failing step is still labeled.
	const multi = titleFor("echo a && echo $(date)");
	assert.ok(!multi.includes("Why:"), multi);
	assert.ok(multi.includes("Failing step:\n  echo $(date)"), multi);
	// A multi-step where a different step lost with a generic default reason: Why is omitted.
	assert.ok(!titleFor("curl https://example.com && echo $(date)").includes("Why:"));
	// Pwsh with a generic default reason: Why is omitted.
	assert.ok(!titleFor("Get-ChildItem -Path /tmp", {}, "pwsh").includes("Why:"));
	// Active expansion / file redirects carry specific reasons, so Why is shown.
	assert.ok(titleFor("echo hi > /tmp/out.txt").includes("Why: file redirect requires a redirect-aware allow rule"));
	// A matching ask rule is its own reason, not the parse cause.
	assert.ok(titleFor("for x in a b; do curl https://example.com; done", { ask: ["bash(for x in a b; do curl https://example.com; done)"] }).includes("Why: matched bash ask rule"));
	// A nested codemode call keeps its origin suffix, which the breakdown line
	// never carries, so its reason is neither a duplicate nor generic.
	const policy = makePolicy();
	const command = "for x in a b; do curl https://example.com; done";
	const explanation = explainHostShellCommand(shellCall(command), policy);
	const nested = executionPromptTitle({ toolName: "bash", command, decision: { action: "prompt", reason: `${explanation.decision.reason} (from codemode script)` }, explanation, shell: "host-bash" });
	assert.ok(nested.includes("(from codemode script)"), nested);
	const nestedGeneric = executionPromptTitle({
		toolName: "bash",
		command: "curl https://example.com",
		decision: { action: "prompt", reason: "bash requires approval (from codemode script)" },
		explanation: explainHostShellCommand(shellCall("curl https://example.com"), policy),
		shell: "host-bash",
	});
	assert.ok(nestedGeneric.includes("Why: bash requires approval (from codemode script)"), nestedGeneric);
});

test("a failing step over the budget shows both notes on one line", () => {
	// Synthetic explanation: a failing step whose first line alone exceeds the
	// budget and which spans further lines (a real one needs a heredoc body).
	const failing = `echo ${"a".repeat(320)}\nrm -f x\necho done`;
	const explanation = {
		decision: { action: "prompt", reason: `subcommand '${failing}': ${GROUPING_REASON}` },
		steps: [],
		failingSub: failing,
		breakdown: { available: false, reason: GROUPING_REASON },
	} as unknown as HostShellExplanation;
	const title = executionPromptTitle({ toolName: "bash", command: failing, decision: explanation.decision, explanation, shell: "host-bash" });
	const failingLine = title.split("Failing step:\n  ")[1]?.split("\n")[0] ?? "";
	assert.ok(failingLine.startsWith("echo a"), failingLine);
	assert.match(failingLine, /\(\+\d+ more chars\)/, failingLine);
	assert.ok(failingLine.endsWith("(+2 more lines)"), failingLine);
	// The stripped reason equals the breakdown reason, so no Why line.
	assert.ok(!title.includes("Why:"), title);
});

test("the picker and editor stages name the command with the same window and label", async () => {
	const allow = makeIO({ select: ["Edit rule...", "Save allow (project)", "Deny (steer)"], picker: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({ io: allow.io, command: longCompound }));
	const allowPicker = stageTitle(allow.calls.picker[0]);
	assert.ok(windowParts(allowPicker).tail.includes("example.org"), allowPicker);

	// An unreliable breakdown keeps the whole-call path, so the allow action
	// opens the rule editor instead of the picker. A grouping construct yields
	// no allow plan of its own, so this case supplies the plan the menu offers
	// (the editor is cancelled, so nothing validates it).
	const allowEditor = makeIO({ select: ["Edit rule...", "Save allow (project)"], editor: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({
		io: allowEditor.io,
		command: longLoop,
		allowPlan: { kind: "whole-call", rules: ["bash(for *)"], patch: { allow: ["bash(for *)"] } },
	}));
	const allowTitle = stageTitle(allowEditor.calls.editor[0]);
	assert.ok(allowTitle.includes("done"), allowTitle);

	const deny = makeIO({ select: ["Edit rule...", "Save deny (project)"], picker: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({ io: deny.io, command: longCompound }));
	const denyPicker = stageTitle(deny.calls.picker[0]);

	const denyEditor = makeIO({ select: ["Edit rule...", "Save deny (project)"], editor: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({ io: denyEditor.io, command: longLoop, allowPlan: null }));
	const denyTitle = stageTitle(denyEditor.calls.editor[0]);

	// All four stages name the command with the same label.
	for (const [stage, title] of [["allow picker", allowPicker], ["allow editor", allowTitle], ["deny picker", denyPicker], ["deny editor", denyTitle]]) {
		assert.ok(title.includes("Full command (truncated):"), `${stage}: ${title}`);
	}
});

// ── Once outcomes and steering ──────────────────────────────────────────────

test("Deny (steer) collects optional steering; empty input denies without steering", async () => {
	const { io, calls } = makeIO({ select: ["Deny (steer)"], input: ["   "] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
	assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: undefined });
	assert.equal(calls.input.length, 1);
});

test("Deny (steer) with a nonempty instruction carries the steering text", async () => {
	const { io } = makeIO({ select: ["Deny (steer)"], input: ["use the cache next time"] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
	assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: "use the cache next time" });
});

test("Allow once skips steering entirely", async () => {
	const { io, calls } = makeIO({ select: ["Allow once"] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
	assert.deepEqual(outcome, { kind: "allow-once" });
	assert.equal(calls.input.length, 0);
});

// ── Computed profile switch ───────────────────────────────────────────────

test("the computed profile switch is the last action and returns the chosen rung", async () => {
	const { io, calls } = makeIO({ select: ["Switch to work (this session only)"] });
	const outcome: ExecutionFlowOutcome = await runExecutionPrompt(baseExecutionDeps({ io, switchProfileRungs: ["work"] }));
	assert.deepEqual(outcome, { kind: "switch-profile", profile: "work" });
	const options = calls.select[0].split("\n@@")[1].split("|");
	assert.equal(options.at(-1), "Switch to work (this session only)", "the switch is appended last");
	for (const label of ["Allow once", "Save allow (project)", "Save allow (user)", "Edit rule...", "Deny (steer)"]) {
		assert.ok(options.includes(label), `${label} is still offered`);
	}
	assert.equal(switchProfileLabel("work"), "Switch to work (this session only)");
});

test("each qualifying rung gets its own action in list order", async () => {
	const { io, calls } = makeIO({ select: ["Switch to work (this session only)"] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, switchProfileRungs: ["work", "yolo"] }));
	assert.deepEqual(outcome, { kind: "switch-profile", profile: "work" });
	const options = calls.select[0].split("\n@@")[1];
	assert.ok(options.indexOf("Switch to work (this session only)") < options.indexOf("Switch to yolo (this session only)"), options);
});

test("an unoffered switch label is rejected", async () => {
	{
		const { io } = makeIO({ select: ["Switch to trusted (this session only)"] });
		await assert.rejects(runExecutionPrompt(baseExecutionDeps({ io })), /unexpected approval answer/);
	}
	{
		const { io } = makeIO({ select: ["Switch to trusted (this session only)"] });
		await assert.rejects(runExecutionPrompt(baseExecutionDeps({ io, switchProfileRungs: ["work"] })), /unexpected approval answer/);
	}
});

// ── Allow save flow ─────────────────────────────────────────────────────────

test("save allow: editor with the bundle prefill, preview, confirm", async () => {
	const real = realDeps();
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], editor: [undefined] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
	assert.equal(outcome.kind, "allow-once", "ordinary editor cancellation approves once without saving");
	// The editor opened with the glob bundle prefill and the cancellation consequence.
	assert.match(calls.editor[0], /@@prefill:bash\(curl https/);
	assert.match(calls.editor[0], /approves the current call once without saving/);
	// A faithful exact glob shows no advisory, and the callback is wired through.
	assert.match(calls.editor[0], /@@noteFor:present/);
	assert.match(calls.editor[0], /@@note:none/);
});

test("save allow: confirm returns the reviewed patch for the chosen scope", async () => {
	const real = realDeps();
	const rules = planRules(real.allowPlan!);
	const { io } = makeIO({ select: ["Edit rule...", "Save allow (user)", "Confirm"], editor: [rules.join("\n")] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
	assert.equal(outcome.kind, "save-allow");
	assert.equal(outcome.scope, "user");
	assert.deepEqual(outcome.rules, rules);
	assert.deepEqual(outcome.patch, { allow: rules });
});

test("save allow: an empty editor submission approves once without saving", async () => {
	const real = realDeps();
	const { io } = makeIO({ select: ["Edit rule...", "Save allow (project)"], editor: ["  "] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
	assert.deepEqual(outcome, { kind: "allow-once" });
});

test("save allow: invalid edits preserve text and loop without saving", async () => {
	const real = realDeps();
	const good = planRules(real.allowPlan!).join("\n");
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], editor: ["bash(broken", good] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
	assert.equal(outcome.kind, "save-allow");
	assert.equal(calls.notify.length, 1, "the parse error was surfaced");
	assert.ok(calls.editor[1].includes("@@prefill:bash(broken"), calls.editor[1]);
	assert.equal(calls.editor[2], undefined, "the valid edit went straight to preview");
});

test("save allow: an ineffective edit (partial bundle) loops with the validation error", async () => {
	const real = realDeps();
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], editor: ["bash(/^echo a$/)", planRules(real.allowPlan!).join("\n")] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
	assert.equal(outcome.kind, "save-allow");
	assert.equal(calls.notify.length, 1);
	assert.match(calls.notify[0], /is not allowed by the edited rules/);
});

test("save allow: preview cancel saves nothing and approves once; Edit returns to the editor", async () => {
	const real = realDeps();
	const rules = planRules(real.allowPlan!);
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Cancel save"], editor: [rules.join("\n")] });
		assert.deepEqual(await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan })), { kind: "allow-once" });
		assert.equal(calls.select[2].split("\n@@")[1], "Confirm|Edit|Cancel save", "a persistent allow save keeps the default cancelling label");
	}
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Edit", "Confirm"], editor: [rules.join("\n"), rules.join("\n")] });
		const outcome = await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
		assert.equal(outcome.kind, "save-allow");
		assert.equal(calls.editor.length, 2, "Edit re-opened the editor without mutating anything");
	}
});

test("the preview always renders the final entries, destination, and effect", async () => {
	const real = realDeps();
	const rules = planRules(real.allowPlan!);
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], editor: [rules.join("\n")] });
	await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
	const preview = stageTitle(calls.select[2]);
	assert.ok(preview.includes("Rules to save:"), preview);
	assert.ok(preview.includes(rules[0]));
	assert.ok(preview.includes("Destination: /home/user/proj/.pi/guard.local.json"));
	assert.ok(preview.includes("each rule permits its matching step independently, including outside this sequence"));
});

// ── Per-step allow picker flow ───────────────────────────────────────────────

const compoundCommand = "curl https://example.com && echo ok && curl https://example.org";

test("per-step plan with multiple prompting steps opens the picker with prompting steps preselected and allowed steps unselectable", async () => {
	const real = realDeps(compoundCommand);
	assert.ok(real.allowPlan && real.allowPlan.kind === "per-step");
	const rules = planRules(real.allowPlan);
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], picker: [[0, 1, 2]], editor: [rules.join("\n")] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan }));
	assert.equal(outcome.kind, "save-allow");
	assert.ok(outcome.kind === "save-allow");
	assert.equal(outcome.planKind, "per-step");
	assert.deepEqual(outcome.selectedOccurrenceIds, [0, 2], "the allowed context row is filtered from the confirmed selection");
	assert.deepEqual(outcome.rules, rules);
	const [pickerTitle, labels, options, selectable] = calls.picker[0].split("\n@@");
	assert.match(pickerTitle, /Select the steps to allow \(project\)/);
	assert.match(pickerTitle, /curl https:\/\/example\.com && echo ok/);
	assert.deepEqual(labels.replace("labels:", "").split("|"), ["curl https://example.com", "echo ok", "curl https://example.org"]);
	const parsed = JSON.parse(options.replace("options:", ""));
	assert.deepEqual(parsed, { preselectedOccurrenceIds: [0, 2], requireSelection: false });
	assert.deepEqual(selectable.replace("selectable:", "").split("|"), ["yes", "no", "yes"], "the tier-allowed step is unselectable context");
	// The editor prefill carries only the prompting steps' glob rules.
	assert.ok(calls.editor[0].includes("@@prefill:bash(curl https:"), calls.editor[0]);
	assert.ok(!calls.editor[0].includes("prefill:bash(echo ok)"), "no rule is prefilled for the already-allowed step");
});

test("picker esc returns to the action menu with nothing granted or edited", async () => {
	const real = realDeps(compoundCommand);
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Allow once"], picker: [undefined] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan }));
	assert.deepEqual(outcome, { kind: "allow-once" });
	assert.equal(calls.select.length, 3, "the action menu was reopened after picker esc");
	assert.equal(calls.editor.length, 0, "no editor was opened");
	assert.equal(calls.input.length, 0, "no steering was collected");
});

test("picker confirmed with zero selections returns to the action menu", async () => {
	const real = realDeps(compoundCommand);
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Deny (steer)"], picker: [[]], input: [undefined] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan }));
	assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: undefined });
	assert.equal(calls.select.length, 3, "the action menu was reopened");
	assert.equal(calls.editor.length, 0, "no editor was opened");
});

test("a picker result containing only unselectable rows is narrowed to nothing and returns to the menu", async () => {
	const real = realDeps(compoundCommand);
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Allow once"], picker: [[1]] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan }));
	assert.deepEqual(outcome, { kind: "allow-once" }, "selection hygiene drops unselectable rows; empty falls through to the menu");
	assert.equal(calls.select.length, 3, "the action menu was reopened");
	assert.equal(calls.editor.length, 0, "no editor was opened");
});

test("a single prompting step skips the picker and validates the single selection", async () => {
	const real = realDeps();
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], editor: [planRules(real.allowPlan!).join("\n")] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
	assert.ok(outcome.kind === "save-allow");
	assert.equal(calls.picker.length, 0, "no picker for a single prompting step");
	assert.deepEqual(outcome.selectedOccurrenceIds, [1]);
	assert.equal(outcome.planKind, "per-step");
});

test("the per-step preview discloses partial saves and full coverage distinctly", async () => {
	const real = realDeps(compoundCommand);
	const rules = planRules(real.allowPlan!);
	// Partial selection: only the first prompting step.
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], picker: [[0]], editor: [rules[0]] });
		await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan }));
		const preview = stageTitle(calls.select[2]);
		assert.match(preview, /still prompts for the unselected steps/);
		assert.match(preview, /fresh approval dialog follows the commit/);
	}
	// Full selection: every prompting step.
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], picker: [[0, 2]], editor: [rules.join("\n")] });
		await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan }));
		const preview = stageTitle(calls.select[2]);
		assert.match(preview, /executes without a further prompt/);
		assert.doesNotMatch(preview, /still prompts/);
	}
});

test("a host-bash command with an incomplete analysis offers no allow-save option", async () => {
	const real = realDeps("echo $(compute)");
	assert.equal(real.allowPlan, null, "an incomplete analysis cannot prove an allow save");
	const { io, calls } = makeIO({ select: ["Deny (steer)"], input: ["   "] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: real.call.command, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan }));
	assert.equal(outcome.kind, "deny-once");
	assert.ok(!calls.select[0].includes("Save allow ("), calls.select[0]);
	assert.equal(calls.picker.length, 0, "no picker without a plan");
	assert.equal(calls.editor.length, 0, "no allow editor without a plan");
});

test("save allow: a whole-call pwsh suggestion keeps the powershell namespace", async () => {
	const command = "Get-Thing *.txt";
	const policy = makePolicy();
	const call = shellCall(command, "pwsh");
	const explanation = explainHostShellCommand(call, policy);
	const allowPlan = planAllowSave(call, policy, explanation);
	assert.ok(allowPlan);
	assert.equal(allowPlan.kind, "whole-call", "pwsh breakdowns are unavailable, so the whole-call path is used");
	assert.deepEqual(planRules(allowPlan), ["powershell(Get-Thing *.txt)"]);
	const rules = planRules(allowPlan);
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], editor: [rules.join("\n")] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({
		io,
		command,
		shell: "pwsh",
		decision: explanation.decision,
		explanation,
		allowPlan,
		parseRules: (text) => parseShellRuleLines(text, "pwsh"),
		validateRules: (intent, list) => validateShellSave(call, policy, intent, list),
		validateAllowSave: (list, ids) => validateShellAllowSave(call, policy, list, ids),
		denyRulesFor: (ids) => planDenyRules(call, explanation, ids),
	}));
	assert.equal(outcome.kind, "save-allow");
	assert.ok(calls.editor[0].includes("@@prefill:powershell(Get-Thing *.txt)"), calls.editor[0]);
	assert.ok(!calls.editor[0].includes("bash("), calls.editor[0]);
	// The wildcard makes the prefilled rule wider than the command, so the
	// advisory appears (it never blocks the save).
	assert.match(calls.editor[0], /@@note:Note: this rule is not limited to the exact command shown/);
});

test("save allow: a deliberately broadened glob shows the advisory in the preview", async () => {
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], editor: ["bash(curl *)"] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: "curl 'https://example.com/*'" }));
	assert.equal(outcome.kind, "save-allow");
	assert.match(calls.editor[0], /@@noteFor:present/);
	assert.match(calls.editor[0], /@@note:none/, "the prefill is exact");
	const preview = stageTitle(calls.select[2]);
	assert.match(preview, /Note: this rule is not limited to the exact command shown/);
	assert.ok(preview.includes("Rules to save:"), preview);
	assert.equal(calls.notify.length, 0, "the advisory never notifies and never blocks");
});

test("save allow: the preview advisory follows the final edited rules, not the prefill", async () => {
	const real = realDeps();
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], editor: ["bash(curl *)"] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
	assert.equal(outcome.kind, "save-allow");
	assert.deepEqual(outcome.rules, ["bash(curl *)"]);
	assert.match(calls.editor[0], /@@note:none/, "the exact prefill itself is not flagged");
	const preview = stageTitle(calls.select[2]);
	assert.match(preview, /Note: this rule is not limited to the exact command shown/);
	assert.ok(!preview.includes("bash(curl https"), "the preview shows the edited rule, not the prefill");
});

test("the preview advisory is order-independent and counts every non-exact rule", async () => {
	for (const order of [["bash(curl *)", "bash(echo *)"], ["bash(echo *)", "bash(curl *)"]]) {
		const { io, calls } = makeIO({ select: ["Edit rule...", "Save allow (project)", "Confirm"], picker: [[0, 1, 2]], editor: [order.join("\n")] });
		const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand }));
		assert.equal(outcome.kind, "save-allow");
		const preview = stageTitle(calls.select[2]);
		assert.match(preview, /Note: 2 of these rules are not limited to the exact command shown/);
	}
});

// ── Session allow flow ──────────────────────────────────────────────────────

test("quoted wildcard commands keep exact prefills; expansion-bearing ones offer session-allow-exact when supported", async () => {
	{
		const command = "curl 'https://example.com/*'";
		const real = realDeps(command);
		assert.ok(real.allowPlan && real.allowPlan.kind === "per-step");
		const [rule] = planRules(real.allowPlan);
		assert.match(rule, /^bash\(\/\^/);
		for (const [action, kind] of [["Save allow (project)", "save-allow"], ["Allow for this session", "session-allow"]] as const) {
			const { io, calls } = makeIO({ select: ["Edit rule...", action, "Confirm"], editor: [rule] });
			const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command, sessionAllowSupported: true }));
			assert.equal(outcome.kind, kind);
			assert.match(calls.editor[0], /@@note:none/);
			assert.ok(calls.editor[0].includes(`@@prefill:${rule}`));
			assert.doesNotMatch(calls.select[2], /Note: this rule is not limited/);
		}
	}
	{
		// The unquoted wildcard carries active shell expansion: no allow plan,
		// so 1-keypress "Allow for this session" returns session-allow-exact.
		const command = "curl https://example.com/*";
		const real = realDeps(command);
		assert.equal(real.allowPlan, null);
		const { io } = makeIO({ select: ["Allow for this session"] });
		const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command, sessionAllowSupported: true }));
		assert.deepEqual(outcome, { kind: "session-allow-exact" });
	}
});

test("a multiline source offers no persistent allow save and uses exact grant for session allow", async () => {
	const command = "curl https://example.com\ncurl https://example.org";
	const real = realDeps(command);
	assert.equal(real.allowPlan, null);
	const { io, calls } = makeIO({ select: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({ io, command, sessionAllowSupported: true }));
	const options = calls.select[0].split("\n@@")[1];
	assert.doesNotMatch(options, /Save allow \(/);
	assert.match(options, /Allow once/);
});

test("the session allow action follows Allow once when supported and is hidden otherwise", async () => {
	const real = realDeps();
	{
		const { io, calls } = makeIO({ select: [undefined] });
		await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan, sessionAllowSupported: true, sessionScopeLabel: "/home/user/proj" }));
		const options = calls.select[0].split("\n@@")[1].split("|");
		assert.deepEqual(options, ["Allow once", "Allow for this session", "Save allow (project)", "Save allow (user)", "Edit rule...", "Deny (steer)"]);
	}
	{
		// Unsupported (no resolvable workspace scope): hidden.
		const { io, calls } = makeIO({ select: [undefined] });
		await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan }));
		assert.doesNotMatch(calls.select[0], /Allow for this session/);
	}
	{
		// Capability-limited host without editor still offers 1-keypress options without Edit rule...
		const { io, calls } = ioWithoutStages({ select: [undefined] });
		await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan, sessionAllowSupported: true }));
		assert.deepEqual(calls.select[0].split("\n@@")[1].split("|"), ["Allow once", "Allow for this session", "Save allow (project)", "Save allow (user)", "Deny (steer)"]);
	}
});

test("session allow reuses the per-step picker/editor/preview via Edit rule... and returns reviewed rules without a scope", async () => {
	const real = realDeps(compoundCommand);
	const rules = planRules(real.allowPlan!);
	const { io, calls } = makeIO({ select: ["Edit rule...", "Allow for this session", "Confirm"], picker: [[0, 2]], editor: [rules.join("\n")] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({
		io,
		command: compoundCommand,
		decision: real.explanation.decision,
		explanation: real.explanation,
		allowPlan: real.allowPlan,
		sessionAllowSupported: true,
		sessionScopeLabel: "/home/user/proj",
	}));
	assert.equal(outcome.kind, "session-allow");
	assert.ok(outcome.kind === "session-allow");
	assert.equal(outcome.planKind, "per-step");
	assert.deepEqual(outcome.selectedOccurrenceIds, [0, 2]);
	assert.deepEqual(outcome.rules, rules);
	assert.ok(!("scope" in outcome), "a session outcome never carries a config scope");
	assert.ok(!("patch" in outcome), "a session outcome never carries a config patch");
	assert.match(calls.picker[0], /Select the steps to allow \(this session\)/);
	assert.match(calls.editor[0], /Edit the allow rules to grant \(this session\)/);
	assert.match(calls.editor[0], /approves the current call once without granting/);
	const preview = stageTitle(calls.select[2]);
	assert.match(preview, /Confirm allow for this session\?/);
	assert.match(preview, /Destination: this session only/);
	assert.match(preview, /Lifetime: this session only/);
	assert.match(preview, /\/home\/user\/proj and its subdirectories/);
	assert.match(preview, /each rule permits its matching step independently/);
	assert.match(preview, /Cancelling here approves the current call once without granting/);
	assert.doesNotMatch(preview, /guard\.local\.json/, "no config destination is ever named");
	assert.equal(calls.select[2].split("\n@@")[1], "Confirm|Edit|Cancel grant", "the session preview never offers Cancel save");
});

test("session allow cancels like a persistent save: picker esc returns to the menu, editor/preview cancellation approves once", async () => {
	const real = realDeps(compoundCommand);
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Allow for this session", "Allow once"], picker: [undefined] });
		const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan, sessionAllowSupported: true }));
		assert.deepEqual(outcome, { kind: "allow-once" });
		assert.equal(calls.select.length, 3, "the menu was reopened after the picker esc");
	}
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Allow for this session", "Allow once"], picker: [[]] });
		const outcome = await runExecutionPrompt(baseExecutionDeps({ io, command: compoundCommand, decision: real.explanation.decision, explanation: real.explanation, allowPlan: real.allowPlan, sessionAllowSupported: true }));
		assert.deepEqual(outcome, { kind: "allow-once" });
		assert.equal(calls.select.length, 3, "an empty selection returns to the menu");
		assert.equal(calls.editor.length, 0, "an empty selection opens no editor");
	}
	{
		const { io } = makeIO({ select: ["Edit rule...", "Allow for this session"], editor: [undefined] });
		assert.deepEqual(await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan, sessionAllowSupported: true })), { kind: "allow-once" });
	}
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Allow for this session", "Cancel grant"], editor: [planRules(real.allowPlan!).join("\n")] });
		assert.deepEqual(await runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan, sessionAllowSupported: true })), { kind: "allow-once" });
		assert.equal(calls.select[2].split("\n@@")[1], "Confirm|Edit|Cancel grant", "the session preview's cancelling action is named for what it does");
	}
});

test("a whole-call session allow keeps the whole-call rule and preview", async () => {
	const policy = makePolicy();
	const command = "Get-Thing *.txt";
	const call = shellCall(command, "pwsh");
	const explanation = explainHostShellCommand(call, policy);
	const allowPlan = planAllowSave(call, policy, explanation);
	assert.ok(allowPlan && allowPlan.kind === "whole-call");
	const rules = allowPlan.rules;
	const { io, calls } = makeIO({ select: ["Edit rule...", "Allow for this session", "Confirm"], editor: [rules.join("\n")] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({
		io, command, shell: "pwsh", decision: explanation.decision, explanation, allowPlan, sessionAllowSupported: true,
		parseRules: (text) => parseShellRuleLines(text, "pwsh"),
		validateRules: (intent, list) => validateShellSave(call, policy, intent, list),
		validateAllowSave: (list, ids) => validateShellAllowSave(call, policy, list, ids),
		denyRulesFor: (ids) => planDenyRules(call, explanation, ids),
	}));
	assert.ok(outcome.kind === "session-allow");
	assert.equal(outcome.planKind, "whole-call");
	assert.deepEqual(outcome.selectedOccurrenceIds, []);
	assert.equal(calls.picker.length, 0);
	const preview = stageTitle(calls.select[2]);
	assert.match(preview, /Effect: the rule permits the exact current command/);
	assert.match(preview, /Destination: this session only/);
});

test("a forged session allow answer without support is rejected, never approved", async () => {
	const real = realDeps();
	const { io } = makeIO({ select: ["Allow for this session"] });
	await assert.rejects(
		runExecutionPrompt(baseExecutionDeps({ io, allowPlan: real.allowPlan, sessionAllowSupported: false })),
		/session allow was not offered/,
	);
});

// ── Deny save flow ──────────────────────────────────────────────────────────

test("save deny: the reliable breakdown opens a picker with nothing preselected", async () => {
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save deny (project)"], picker: [undefined] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
	assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: undefined }, "picker cancellation denies once and still offers steering");
	assert.equal(calls.input.length, 1, "steering input was offered after the save cancellation");
	assert.ok(calls.picker[0].includes("curl https://example.com"));
});

test("save deny: a faithful deny prefill is silent; a hand-edited broad deny gets the advisory", async () => {
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Save deny (project)", "Confirm"], picker: [[1]], editor: [undefined] });
		const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
		assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: undefined });
		assert.match(calls.editor[0], /@@note:none/, "the anchored exact deny prefill is never flagged");
	}
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Save deny (project)", "Confirm"], picker: [[1]], editor: ["bash(curl*)"] });
		const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
		assert.equal(outcome.kind, "save-deny");
		const preview = stageTitle(calls.select[2]);
		assert.match(preview, /Note: this rule is not limited to the exact command shown/);
	}
});

test("save deny: picker selection prefills exact deny rules for the selected steps", async () => {
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save deny (project)", "Confirm"], picker: [[1]], editor: [undefined] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
	// The editor opened with the exact rule for step 1, then was cancelled.
	assert.match(calls.editor[0], /@@prefill:bash\(\/\^curl https/);
	assert.ok(calls.editor[0].includes("example"), calls.editor[0]);
	assert.match(calls.editor[0], /denies the current call once without saving/);
	assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: undefined });
});

test("save deny: confirm returns the reviewed patch with steering collected before it", async () => {
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save deny (user)", "Confirm"], picker: [[0, 1]], editor: ["bash(/^echo a$/)\nbash(/^curl https:\\/\\/example\\.com$/)"], input: ["stop using curl"] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
	assert.equal(outcome.kind, "save-deny");
	assert.equal(outcome.scope, "user");
	assert.deepEqual(outcome.rules, ["bash(/^echo a$/)", "bash(/^curl https:\\/\\/example\\.com$/)"]);
	assert.deepEqual(outcome.patch, { deny: outcome.rules });
	assert.equal(outcome.steering, "stop using curl");
	assert.ok(calls.input.length >= 1);
});

test("save deny: an unreliable breakdown opens a blank manual editor", async () => {
	const real = realDeps("for x in a b; do curl https://example.com; done");
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save deny (project)"], editor: [undefined] });
	await runExecutionPrompt(baseExecutionDeps({
		io,
		command: real.call.command,
		decision: real.explanation.decision,
		explanation: real.explanation,
		allowPlan: null,
	}));
	assert.equal(calls.picker.length, 0, "no picker for an unreliable breakdown");
	assert.ok(calls.editor[0].endsWith("@@prefill:"), calls.editor[0]);
});

test("save deny: manually entered whole-call rules must deny the complete call", async () => {
	const real = realDeps("echo a && curl https://example.com");
	const both = "bash(/^echo a$/)\nbash(/^curl https:\\/\\/example\\.com$/)";
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save deny (project)", "Confirm"], picker: [[1]], editor: ["bash(/^does-not-match$/)", both] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({
		io,
		command: real.call.command,
		decision: real.explanation.decision,
		explanation: real.explanation,
		allowPlan: null,
	}));
	assert.equal(outcome.kind, "save-deny");
	assert.equal(calls.notify.length, 1, "the ineffective first edit was rejected with an error");
});

test("save deny: preview cancel denies once with steering offered", async () => {
	const { io, calls } = makeIO({ select: ["Edit rule...", "Save deny (project)", "Cancel save"], picker: [[0]], editor: ["bash(/^echo a$/)"], input: [undefined] });
	const outcome = await runExecutionPrompt(baseExecutionDeps({ io }));
	assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: undefined });
	assert.equal(calls.select[2].split("\n@@")[1], "Confirm|Edit|Cancel save", "a deny save keeps the default cancelling label");
});

// ── Read grant flow ─────────────────────────────────────────────────────────

function readDeps(overrides: Partial<Parameters<typeof runReadGrantPrompt>[0]> = {}): Parameters<typeof runReadGrantPrompt>[0] {
	return {
		io: makeIO().io,
		signal: signal(),
		requestPath: "/home/user/shared/data.csv",
		suggestedRoot: "/home/user/shared",
		scopes: ["project", "user"],
		parseReadRoot: (text) => parseReadRootInput(text, "/home/user/proj"),
		validateRoot: (root) => root === "/home/user/shared" || root === "/home/user/shared/sub" ? { ok: true } : { ok: false, error: "The edited read root does not cover the requested path" },
		destination: (scope) => scope === "project" ? "/home/user/proj/.pi/guard.local.json" : "~/.pi/agent/guard.json",
		...overrides,
	};
}

test("read grant: session grant, explicit denial with steering, selector cancellation", async () => {
	{
		const { io } = makeIO({ select: ["Grant for session"] });
		assert.deepEqual(await runReadGrantPrompt(readDeps({ io })), { kind: "grant-session" });
	}
	{
		const { io, calls } = makeIO({ select: ["Deny"], input: ["use the dataset loader"] });
		assert.deepEqual(await runReadGrantPrompt(readDeps({ io })), { kind: "deny", steering: "use the dataset loader" });
		assert.equal(calls.input.length, 1);
	}
	{
		const { io, calls } = makeIO({ select: [undefined] });
		assert.deepEqual(await runReadGrantPrompt(readDeps({ io })), { kind: "no-grant" });
		assert.equal(calls.input.length, 0, "selector cancellation skips steering");
	}
});

test("read grant: a host without owned stages offers session grant and deny only", async () => {
	const { io, calls } = ioWithoutStages({ select: [undefined] });
	await runReadGrantPrompt(readDeps({ io }));
	const options = calls.select[0].split("\n@@")[1];
	assert.deepEqual(options.split("|"), ["Grant for session", "Deny"]);
});

test("read grant: root save confirm, unrelated-root loop, empty submission, and cancel", async () => {
	{
		const { io, calls } = makeIO({ select: ["Save for project", "Confirm"], editor: ["/home/user/shared"] });
		const outcome: ReadFlowOutcome = await runReadGrantPrompt(readDeps({ io }));
		assert.equal(outcome.kind, "save-root");
		assert.equal(outcome.root, "/home/user/shared");
		const preview = stageTitle(calls.select[1]);
		assert.ok(preview.includes("Root: /home/user/shared"));
		assert.ok(preview.includes("Destination: /home/user/proj/.pi/guard.local.json"));
		assert.ok(preview.includes("nothing is re-run after the save"));
		assert.match(calls.editor[0], /@@noteFor:absent/, "read-root saves never carry the shell advisory");
	}
	{
		const { io, calls } = makeIO({ select: ["Save for user", "Confirm"], editor: ["/somewhere/else", "/home/user/shared/sub"] });
		const outcome = await runReadGrantPrompt(readDeps({ io }));
		assert.equal(outcome.kind, "save-root");
		assert.equal(calls.notify.length, 1, "the unrelated root was rejected with an error");
		assert.ok(calls.editor[1].includes("@@prefill:/somewhere/else"), "invalid input preserved the submitted text");
		assert.equal(outcome.root, "/home/user/shared/sub");
	}
	{
		const { io } = makeIO({ select: ["Save for project"], editor: [""] });
		assert.deepEqual(await runReadGrantPrompt(readDeps({ io })), { kind: "no-grant" }, "an empty root submission grants nothing");
	}
	{
		const { io, calls } = makeIO({ select: ["Save for project", "Cancel save"], editor: ["/home/user/shared"] });
		assert.deepEqual(await runReadGrantPrompt(readDeps({ io })), { kind: "no-grant" }, "cancelling the root save grants nothing and is not an explicit denial");
		assert.equal(calls.select[1].split("\n@@")[1], "Confirm|Edit|Cancel save", "the read-root preview is untouched by the session label");
	}
});

// ── Pure helpers ────────────────────────────────────────────────────────────

test("collectSteering trims and drops empty instructions", async () => {
	const { io } = makeIO({ input: ["  " ] });
	assert.equal(await collectSteering(io, signal(), "ctx"), undefined);
	const { io: io2 } = makeIO({ input: ["  do x  "] });
	assert.equal(await collectSteering(io2, signal(), "ctx"), "do x");
});

test("validation helpers never call the classifier and stay deterministic", () => {
	const real = realDeps();
	// Running validation twice produces the identical result.
	const rules = planRules(real.allowPlan!);
	const once = validateShellAllowSave(real.call, real.policy, rules, [1]);
	const twice = validateShellAllowSave(real.call, real.policy, rules, [1]);
	assert.deepEqual(once, twice);
	assert.ok(once.ok);
});

// ── Write/edit approval flow ──────────────────────────────────────────────────

function writeEditDeps(overrides: Partial<Parameters<typeof runWriteEditPrompt>[0]> = {}): Parameters<typeof runWriteEditPrompt>[0] {
	return {
		io: makeIO().io,
		signal: signal(),
		toolName: "edit",
		path: "/home/user/proj/src/a.ts",
		decision: { action: "prompt" as const, reason: "write/edit requires approval in the default profile" },
		...overrides,
	};
}

test("write/edit flow: allow once, deny once with steering, esc denies non-explicitly", async () => {
	{
		const { io, calls } = makeIO({ select: ["Allow once"] });
		const outcome = await runWriteEditPrompt(writeEditDeps({ io }));
		assert.deepEqual(outcome, { kind: "allow-once" });
		assert.equal(calls.input.length, 0, "allow never collects steering");
	}
	{
		const { io, calls } = makeIO({ select: ["Deny (steer)"], input: ["try the test-first approach instead"] });
		const outcome = await runWriteEditPrompt(writeEditDeps({ io }));
		assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: "try the test-first approach instead" });
		assert.equal(calls.input.length, 1, "explicit denial collects steering");
	}
	{
		// Empty steering input is dropped; the call is denied either way.
		const { io } = makeIO({ select: ["Deny (steer)"], input: ["   "] });
		const outcome = await runWriteEditPrompt(writeEditDeps({ io }));
		assert.deepEqual(outcome, { kind: "deny-once", explicit: true, steering: undefined });
	}
	{
		// esc / selector cancellation: non-explicit deny, no steering.
		const { io, calls } = makeIO({ select: [undefined] });
		const outcome = await runWriteEditPrompt(writeEditDeps({ io }));
		assert.deepEqual(outcome, { kind: "deny-once", explicit: false, steering: undefined });
		assert.equal(calls.input.length, 0, "selector cancellation skips steering");
	}
});

test("write/edit flow: session dir grant and burst coalescing appear only when offered", async () => {
	{
		const { io, calls } = makeIO({ select: ["Allow for this session"] });
		const outcome = await runWriteEditPrompt(writeEditDeps({ io, canSessionDirGrant: true }));
		assert.deepEqual(outcome, { kind: "session-dir-allow" });
		assert.match(calls.select[0], /Allow for this session/);
	}
	{
		const { io, calls } = makeIO({ select: [allowAllQueuedLabel(3)] });
		const outcome = await runWriteEditPrompt(writeEditDeps({ io, queuedCount: 3 }));
		assert.deepEqual(outcome, { kind: "allow-burst" });
		assert.match(calls.select[0], /Allow all 3 queued/);
	}
	{
		const { io } = makeIO({ select: ["Allow for this session"] });
		await assert.rejects(runWriteEditPrompt(writeEditDeps({ io, canSessionDirGrant: false })), /unexpected write\/edit approval answer/);
	}
});

test("write/edit flow: the title names the tool, the path, and the subject-free headline", async () => {
	const title = writeEditPromptTitle({
		toolName: "write",
		path: "/home/user/proj/src/new.ts",
		decision: {
			action: "prompt",
			reason: "write outside workspace/write roots (/home/user/proj/src/new.ts)",
			headline: "write outside workspace/write roots",
		},
	});
	assert.equal(
		title,
		[
			"Allow Write?",
			"",
			"Path:",
			"  /home/user/proj/src/new.ts",
			"",
			"Why: write outside workspace/write roots",
		].join("\n"),
	);
	const generic = writeEditPromptTitle({
		toolName: "edit",
		path: "/home/user/proj/src/a.ts",
		decision: { action: "prompt", reason: "requires approval" },
	});
	assert.ok(!generic.includes("Why:"), generic);
	const nested = writeEditPromptTitle({
		toolName: "edit",
		path: "/home/user/proj/src/a.ts",
		decision: { action: "prompt", reason: "requires approval (from codemode script)", headline: "requires approval (from codemode script)" },
	});
	assert.ok(nested.includes("Why: requires approval (from codemode script)"), nested);
	const unresolved = writeEditPromptTitle({
		toolName: "write",
		path: "/home/user/proj/broken-link",
		decision: {
			action: "prompt",
			reason: "local write: could not resolve target path (/home/user/proj/broken-link)",
			headline: "local write: could not resolve target path",
		},
	});
	assert.equal(
		unresolved,
		[
			"Allow Write?",
			"",
			"Path:",
			"  /home/user/proj/broken-link",
			"",
			"Why: local write: could not resolve target path",
		].join("\n"),
	);
	const sanitized = writeEditPromptTitle({
		toolName: "write",
		path: "/home/user/proj/.e\u200Bnv\nAllow once",
		decision: { action: "prompt", reason: "protected\nwrite", headline: "protected\nwrite" },
	});
	assert.equal(
		sanitized,
		[
			"Allow Write?",
			"",
			"Path:",
			"  /home/user/proj/.e\\u{200b}nv\\u{a}Allow once",
			"",
			"Why: protected\\u{a}write",
		].join("\n"),
	);
});

test("remoteRulePromptTitle omits generic reasons and shows ask rules and codemode origin", () => {
	const unallowlisted = remoteRulePromptTitle({
		toolLabel: "web_fetch",
		targetLabel: "URL",
		targetValue: "https://example.com/a",
		decision: { action: "prompt", reason: "unallowlisted web_fetch (https://example.com/a)", headline: "unallowlisted web_fetch" },
	});
	assert.equal(
		unallowlisted,
		[
			"Allow web_fetch?",
			"",
			"URL:",
			"  https://example.com/a",
		].join("\n"),
	);
	const remoteWrite = remoteRulePromptTitle({
		toolLabel: "mcp__slack__post",
		targetLabel: "Tool",
		targetValue: "mcp__slack__post",
		decision: { action: "prompt", reason: "remote-write requires approval (mcp__slack__post)", headline: "remote-write requires approval" },
	});
	assert.ok(!remoteWrite.includes("Why:"), remoteWrite);
	const asked = remoteRulePromptTitle({
		toolLabel: "web_fetch",
		targetLabel: "URL",
		targetValue: "https://example.com/a",
		decision: { action: "prompt", reason: "matched web_fetch ask rule 'web_fetch(https://example.com/*)'", headline: "matched web_fetch ask rule 'web_fetch(https://example.com/*)'" },
	});
	assert.ok(asked.includes("Why: matched web_fetch ask rule 'web_fetch(https://example.com/*)'"), asked);
	const nested = remoteRulePromptTitle({
		toolLabel: "web_fetch",
		targetLabel: "URL",
		targetValue: "https://example.com/a",
		decision: { action: "prompt", reason: "unallowlisted web_fetch (https://example.com/a) (from codemode script)", headline: "unallowlisted web_fetch (from codemode script)" },
	});
	assert.ok(nested.includes("Why: unallowlisted web_fetch (from codemode script)"), nested);
});

// ── Structured approval title, save preview, and path display ──────────────

const STRUCTURED_CWD = "/home/user/proj";

function structuredCall(call: Partial<StructuredCall> & Pick<StructuredCall, "effects">): StructuredCall {
	return { identity: "test", summary: "do the thing", ...call } as StructuredCall;
}

test("a structured title renders Allow <tool>?, Action:, effect rows, and conditional Why:", () => {
	const call = structuredCall({
		summary: "copy ./a.txt to ./b.txt and push main to origin",
		effects: [
			{ kind: "local-read", path: `${STRUCTURED_CWD}/a.txt`, subject: `copy:read:${STRUCTURED_CWD}/a.txt`, label: "read" },
			{ kind: "local-write-reversible", path: `${STRUCTURED_CWD}/b.txt`, subject: `copy:write:${STRUCTURED_CWD}/b.txt`, label: "write" },
			{ kind: "remote-write", subject: "push:main:origin:main", label: "push main to origin" },
		],
	});
	assert.equal(
		structuredPromptTitle({ tool: "test_tool", headline: "requires approval", call, cwd: STRUCTURED_CWD }),
		[
			"Allow test_tool?",
			"",
			"Action:",
			"  copy ./a.txt to ./b.txt and push main to origin",
			"  local-read              read ./a.txt",
			"  local-write-reversible  write ./b.txt",
			"  remote-write            push main to origin",
			"                          (push:main:origin:main)",
		].join("\n"),
	);
	assert.equal(
		structuredPromptTitle({ tool: "test_tool", headline: "destructive write", call, cwd: STRUCTURED_CWD }),
		[
			"Allow test_tool?",
			"",
			"Action:",
			"  copy ./a.txt to ./b.txt and push main to origin",
			"  local-read              read ./a.txt",
			"  local-write-reversible  write ./b.txt",
			"  remote-write            push main to origin",
			"                          (push:main:origin:main)",
			"",
			"Why: destructive write",
		].join("\n"),
	);
});

test("single local-exec renders Command:, conditional Directory:, and conditional Why:", () => {
	const execCall = (path: string, subject = "node --test") => structuredCall({
		summary: `run ${subject} in ${displayPath(path, STRUCTURED_CWD)}`,
		summaryCoversEffects: true,
		effects: [{ kind: "local-exec", path, subject, label: "run" }],
	});
	assert.equal(
		structuredPromptTitle({ tool: "exec", headline: "exec requires approval", call: execCall(STRUCTURED_CWD), cwd: STRUCTURED_CWD }),
		[
			"Allow exec?",
			"",
			"Command:",
			"  node --test",
		].join("\n"),
	);
	assert.equal(
		structuredPromptTitle({ tool: "exec", headline: "exec cwd outside workspace/write roots", call: execCall("/tmp/other"), cwd: STRUCTURED_CWD }),
		[
			"Allow exec?",
			"",
			"Command:",
			"  node --test",
			"Directory: /tmp/other",
			"",
			"Why: exec cwd outside workspace/write roots",
		].join("\n"),
	);
	assert.equal(
		structuredPromptTitle({ tool: "exec", headline: "asked by rule: exec(node *)", call: execCall(`${STRUCTURED_CWD}/sub`), cwd: STRUCTURED_CWD }),
		[
			"Allow exec?",
			"",
			"Command:",
			"  node --test",
			"Directory: ./sub",
			"",
			"Why: asked by rule: exec(node *)",
		].join("\n"),
	);
	assert.equal(
		structuredPromptTitle({ tool: "exec", headline: "exec requires approval (from codemode script)", call: execCall(STRUCTURED_CWD), cwd: STRUCTURED_CWD }),
		[
			"Allow exec?",
			"",
			"Command:",
			"  node --test",
			"",
			"Why: exec requires approval (from codemode script)",
		].join("\n"),
	);
	assert.equal(
		structuredPromptTitle({
			tool: "exec",
			headline: "exec requires approval",
			call: execCall("/tmp/dir\nfake", "node --test\nAllow once\u001b[31m"),
			cwd: STRUCTURED_CWD,
		}),
		[
			"Allow exec?",
			"",
			"Command:",
			"  node --test\\u{a}Allow once\\u{1b}[31m",
			"Directory: /tmp/dir\\u{a}fake",
		].join("\n"),
	);
});

test("a single effect collapses into the summary only when the summary really names it", () => {
	const title = (call: StructuredCall) => structuredPromptTitle({ tool: "test_tool", headline: "requires approval", call, cwd: STRUCTURED_CWD });
	const local = (path: string, summary: string, covers?: boolean) => structuredCall({
		summary,
		...(covers !== undefined ? { summaryCoversEffects: covers } : {}),
		effects: [{ kind: "local-write-destructive", path, subject: `remove:${path}`, label: "remove" }],
	});
	// Flag set and the shortened target is a whole token of the summary.
	assert.equal(title(local(`${STRUCTURED_CWD}/x`, "remove ./x", true)).split("\n").length, 4);
	// No flag: the row is shown.
	assert.equal(title(local(`${STRUCTURED_CWD}/x`, "remove ./x")).split("\n").length, 5);
	// Flag set but the summary names something else.
	assert.equal(title(local(`${STRUCTURED_CWD}/x`, "remove a file", true)).split("\n").length, 5);
	// Flag set but the summary only mentions a longer path ending in the same text.
	assert.equal(title(local(`${STRUCTURED_CWD}/x`, "remove /elsewhere/x", true)).split("\n").length, 5);
	// Two effects never collapse.
	const twoEffects = structuredCall({
		summary: "move ./a to ./b",
		summaryCoversEffects: true,
		effects: [
			{ kind: "local-write-destructive", path: `${STRUCTURED_CWD}/a`, subject: "move:source:a", label: "move from" },
			{ kind: "local-write-destructive", path: `${STRUCTURED_CWD}/b`, subject: "move:destination:b", label: "move to" },
		],
	});
	assert.equal(title(twoEffects).split("\n").length, 6);
	// A remote effect collapses only when the summary carries its exact subject.
	const remote = (summary: string) => structuredCall({
		summary,
		summaryCoversEffects: true,
		effects: [{ kind: "remote-write", subject: "comment:datadog/x#1", label: "comment" }],
	});
	// A gh summary never carries the normalized subject, so no git or gh remote
	// effect collapses in practice; the mechanism still requires the exact text.
	assert.equal(title(remote("comment on comment:datadog/x#1")).split("\n").length, 4);
	assert.equal(title(remote("comment on comment:datadog/x#10")).split("\n").length, 6);
	assert.equal(title(remote("comment on datadog/x#1")).split("\n").length, 6);
	// A raw target never matches inside a longer path.
	assert.equal(title(local("/elsewhere/a", "remove /elsewhere/a.bak", true)).split("\n").length, 5);
	assert.equal(title(local("/elsewhere/a", "remove /elsewhere/ab", true)).split("\n").length, 5);
	assert.equal(title(local("/elsewhere/a", "remove /elsewhere/a", true)).split("\n").length, 4);
	// A path with spaces still collapses, raw or shortened.
	assert.equal(title(local("/elsewhere/my dir", "remove /elsewhere/my dir", true)).split("\n").length, 4);
	assert.equal(title(local(`${STRUCTURED_CWD}/my dir`, "remove ./my dir", true)).split("\n").length, 4);
	// A target holding a control character never collapses: the summary would
	// have to show the escaped text, which is not the target.
	const escaped = local(`${STRUCTURED_CWD}/a\u001bb`, `remove ./a\u001bb`, true);
	assert.equal(title(escaped).split("\n").length, 5);
});

test("the row cap counts rendered rows and reports an honest effect count", () => {
	const title = (call: StructuredCall, headline = "requires approval") => structuredPromptTitle({ tool: "test_tool", headline, call, cwd: STRUCTURED_CWD });
	const locals = (count: number) => structuredCall({
		effects: Array.from({ length: count }, (_, i) => ({ kind: "local-write-destructive" as const, path: `${STRUCTURED_CWD}/f${i}`, subject: `stage:${i}`, label: "stage" })),
	});
	const eight = title(locals(8)).split("\n");
	assert.equal(eight.length, 10, "header, blank, Action:, summary, five rows, overflow");
	assert.deepEqual(eight.slice(4, 9).map((line) => line.trim().split(/\s+/)[0]), ["local-write-destructive", "local-write-destructive", "local-write-destructive", "local-write-destructive", "local-write-destructive"]);
	assert.equal(eight.at(-1), "  ... 3 more effects");
	assert.equal(title(locals(6)).split("\n").at(-1), "  ... 1 more effects", "always plural");
	assert.equal(title(locals(STRUCTURED_ROW_CAP)).split("\n").length, STRUCTURED_ROW_CAP + 4, "no overflow line at the cap");
	// A remote effect costs two rows: [local, remote, remote, local] shows three.
	const mixed = structuredCall({
		effects: [
			{ kind: "local-write-destructive", path: `${STRUCTURED_CWD}/a`, subject: "a", label: "stage" },
			{ kind: "remote-write", subject: "r1", label: "push" },
			{ kind: "remote-write", subject: "r2", label: "push" },
			{ kind: "local-write-destructive", path: `${STRUCTURED_CWD}/b`, subject: "b", label: "stage" },
		],
	});
	assert.equal(title(mixed).split("\n").at(-1), "  ... 1 more effects");
	const remotes = structuredCall({
		effects: [
			{ kind: "remote-write", subject: "r1", label: "push" },
			{ kind: "remote-write", subject: "r2", label: "push" },
			{ kind: "remote-write", subject: "r3", label: "push" },
		],
	});
	assert.equal(title(remotes).split("\n").at(-1), "  ... 1 more effects");
	// Every title stays inside the documented line bound (12 max with Why:), and promptRecordLines caps to 8.
	for (const count of [1, 5, 6, 12]) {
		assert.ok(title(locals(count), "destructive write").split("\n").length <= 12);
		const display = structuredPromptDisplay({ tool: "test_tool", headline: "destructive write", call: locals(count), cwd: STRUCTURED_CWD });
		assert.ok(promptRecordLines(display).split("\n").length <= 8);
	}
});

test("each structured line is windowed to the shared budget", () => {
	const long = `${STRUCTURED_CWD}/${"d/".repeat(500)}f.txt`;
	const call = structuredCall({
		summary: "remove a very long path",
		effects: [{ kind: "local-write-destructive", path: long, subject: `remove:${long}`, label: "remove" }],
	});
	const lines = structuredPromptTitle({ tool: "test_tool", headline: "requires approval", call, cwd: STRUCTURED_CWD }).split("\n");
	assert.equal(lines.length, 5);
	assert.ok(lines[4].length <= COMMAND_TRUNCATE_BUDGET, `row is ${lines[4].length} chars`);
	assert.match(lines[4], /more chars/);
	assert.match(lines[4], /f\.txt$/);
	assert.equal(lines[0], "Allow test_tool?");
	assert.equal(lines[2], "Action:");
	assert.equal(lines[3], "  remove a very long path");
});

test("control, zero-width, newline, and bidi characters are escaped instead of forging dialog lines", () => {
	const hostile = `${STRUCTURED_CWD}/a\n  ... 0 more effects\n\u001b[2J\r\u202e\u2028\t\u200b\ufeff\u061c\u00ad\ud800b`;
	const call = structuredCall({
		summary: `remove ${hostile}`,
		effects: [{ kind: "local-write-destructive", path: hostile, subject: `remove:${hostile}`, label: "remove\tnow" }],
	});
	const title = structuredPromptTitle({ tool: "test_tool", headline: "requires approval", call, cwd: STRUCTURED_CWD });
	// Line separators are the dialog's own; nothing inside a line may be a control or format char.
	const lines = title.split("\n");
	assert.equal(lines.length, 5);
	for (const line of lines) assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uD800-\uDFFF]/u);
	assert.match(title, /\\u\{a\}/);
	assert.match(title, /\\u\{1b\}\[2J/);
	assert.match(title, /\\u\{202e\}/);
	assert.match(title, /\\u\{2028\}/);
	assert.match(title, /\\u\{9\}/);
	assert.match(title, /\\u\{200b\}/);
	assert.match(title, /\\u\{feff\}/);
	assert.match(title, /\\u\{61c\}/);
	assert.match(title, /\\u\{ad\}/);
	assert.match(title, /\\u\{d800\}/);
});

test("the display escape is injective and leaves ordinary backslashes and emoji alone", () => {
	assert.equal(sanitizeDisplayText("a\nb"), "a\\u{a}b");
	assert.equal(sanitizeDisplayText("\u001b[31m"), "\\u{1b}[31m");
	assert.equal(sanitizeDisplayText("\\u{1b}"), "\\\\u{1b}");
	assert.equal(sanitizeDisplayText("\\\u001b"), "\\\\\\u{1b}");
	assert.equal(sanitizeDisplayText("C:\\Users\\x"), "C:\\Users\\x");
	assert.equal(sanitizeDisplayText("dir/\u{1f600}.txt"), "dir/\u{1f600}.txt");
	assert.equal(sanitizeDisplayText("plain"), "plain");
});

test("the prompt record keeps the structured title unescaped but shortened", () => {
	const path = `${STRUCTURED_CWD}/a\u001bb`;
	const call = structuredCall({
		summary: "remove a file",
		effects: [{ kind: "local-write-destructive", path, subject: `remove:${path}`, label: "remove" }],
	});
	const input = { tool: "test_tool", headline: "requires approval", call, cwd: STRUCTURED_CWD };
	assert.match(structuredPromptTitle(input), /\.\/a\\u\{1b\}b/);
	assert.match(structuredPromptDisplay(input), /\.\/a\u001bb/);
	assert.equal(structuredPromptDisplay(input).split("\n").length, 5);
});

test("the save preview lists the rule strings and keeps the independence sentence", () => {
	const preview = structuredSavePreview("Save allow (project) to /home/user/proj/.pi/guard.local.json", [
		`fs_manage(mkdir:${STRUCTURED_CWD}/x)`,
		`fs_manage(remove:${STRUCTURED_CWD}/y)`,
	]);
	assert.equal(
		preview,
		[
			"Save allow (project) to /home/user/proj/.pi/guard.local.json",
			"These rules match each effect independently, including in future calls with other effects.",
			`  fs_manage(mkdir:${STRUCTURED_CWD}/x)`,
			`  fs_manage(remove:${STRUCTURED_CWD}/y)`,
		].join("\n"),
	);
	const many = structuredSavePreview("Save allow (user) to /home/user/.pi/guard.json", Array.from({ length: 7 }, (_, i) => `t(s:${i})`));
	assert.equal(many.split("\n").length, 2 + STRUCTURED_ROW_CAP + 1);
	assert.equal(many.split("\n").at(-1), "  ... 2 more rules");
	assert.equal(structuredSavePreview("h", Array.from({ length: 6 }, (_, i) => `t(s:${i})`)).split("\n").at(-1), "  ... 1 more rules");
	for (const text of [preview, many]) {
		assert.doesNotMatch(text, /Effects:/);
		assert.doesNotMatch(text, /Exact rules:/);
	}
});

test("runStructuredPrompt opens the editor via Edit rule... so users can save glob shorthand", async () => {
	const notices: string[] = [];
	const previews: string[] = [];
	const prefills: string[] = [];
	const selects = ["Edit rule...", "Save allow (user)", "Edit", "Confirm"];
	const edits = ["bash(*)", "git_write(stage:*)", "git_write(commit:*)", "git_write(commit:*)"];
	const io = {
		select: async (title: string) => {
			previews.push(title);
			return selects.shift();
		},
		editor: async (_title: string, prefill: string, _signal: AbortSignal, noteFor?: (text: string) => string | undefined) => {
			prefills.push(prefill);
			const next = edits.shift();
			if (next !== undefined && noteFor) noteFor(next);
			return next;
		},
		inputText: async () => undefined,
		notify: (message: string) => { notices.push(message); },
	};
	const outcome = await runStructuredPrompt({
		io,
		signal: new AbortController().signal,
		tool: "git_write",
		summary: "commit staged changes in .",
		title: "guard: git_write: requires approval",
		canSaveAllow: true,
		canSaveDeny: true,
		defaultRules: [`git_write(commit:${STRUCTURED_CWD})`],
		defaultParsed: [{ tool: "git_write", subject: `commit:${STRUCTURED_CWD}`, match: "exact" }],
		references: [`commit:${STRUCTURED_CWD}`],
		destination: (scope) => scope === "user" ? "/home/user/.pi/agent/guard.json" : `${STRUCTURED_CWD}/.pi/guard.local.json`,
		parseRules: (text) => parseStructuredRuleLines(text, "git_write"),
		validateRules: (_intent, parsed) => parsed.some((rule) => rule.tool === "git_write" && rule.subject === "commit:*")
			? { ok: true }
			: { ok: false, error: "does not match commit" },
	});
	assert.deepEqual(outcome, {
		kind: "save",
		intent: "allow",
		scope: "user",
		rules: ["git_write(commit:*)"],
		parsed: [{ tool: "git_write", subject: "commit:*", match: "glob" }],
	});
	assert.equal(prefills[0], `git_write(commit:${STRUCTURED_CWD})`);
	assert.equal(prefills[1], "bash(*)");
	assert.equal(prefills[2], "git_write(stage:*)");
	assert.equal(prefills[3], "git_write(commit:*)");
	assert.ok(notices.some((n) => n.includes("rule tool must be git_write")));
	assert.ok(notices.some((n) => n.includes("does not match commit")));
	assert.match(previews[2], /git_write\(commit:\*\)/);
	assert.match(previews[2], /not limited to the exact effect shown/);
});

test("runStructuredPrompt denies without saving when the editor is cancelled or submitted empty", async () => {
	for (const submitted of [undefined, "   \n  "]) {
		const selects = ["Edit rule...", "Save allow (project)"];
		const outcome = await runStructuredPrompt({
			io: {
				select: async () => selects.shift(),
				editor: async () => submitted,
				inputText: async () => undefined,
				notify: () => {},
			},
			signal: new AbortController().signal,
			tool: "git_write",
			summary: "commit",
			title: "guard: git_write: requires approval",
			canSaveAllow: true,
			canSaveDeny: true,
			defaultRules: [`git_write(commit:${STRUCTURED_CWD})`],
			defaultParsed: [{ tool: "git_write", subject: `commit:${STRUCTURED_CWD}`, match: "exact" }],
			references: [`commit:${STRUCTURED_CWD}`],
			destination: () => `${STRUCTURED_CWD}/.pi/guard.local.json`,
			parseRules: (text) => parseStructuredRuleLines(text, "git_write"),
			validateRules: () => ({ ok: true }),
		});
		assert.deepEqual(outcome, { kind: "deny", explicit: false });
	}
});

test("runStructuredPrompt omits persistent saves and Edit rule... when isRemoteWrite is true", async () => {
	const seenOptions: string[][] = [];
	const outcome = await runStructuredPrompt({
		io: {
			select: async (_title, options) => { seenOptions.push(options); return "Allow for this session"; },
			editor: async () => undefined,
			inputText: async () => undefined,
			notify: () => {},
		},
		signal: new AbortController().signal,
		tool: "gh_write",
		summary: "comment on PR",
		title: "guard: gh_write: requires approval",
		queuedCount: 2,
		isRemoteWrite: true,
		canSessionAllow: true,
		canSaveAllow: true,
		canSaveDeny: true,
		defaultRules: ["gh_write(pr_comment:1)"],
		defaultParsed: [{ tool: "gh_write", subject: "pr_comment:1", match: "exact" }],
		references: ["pr_comment:1"],
		destination: () => `${STRUCTURED_CWD}/.pi/guard.local.json`,
		parseRules: (text) => parseStructuredRuleLines(text, "gh_write"),
		validateRules: () => ({ ok: true }),
	});
	assert.deepEqual(seenOptions[0], ["Allow once", "Allow all 2 queued", "Allow for this session", "Deny (steer)"]);
	assert.equal(outcome.kind, "session-allow");
});

test("paths shorten to the cwd first, then to home, then stay absolute", () => {
	assert.equal(displayPath(`${STRUCTURED_CWD}/src/a.ts`, STRUCTURED_CWD), "./src/a.ts");
	assert.equal(displayPath(STRUCTURED_CWD, STRUCTURED_CWD), ".");
	assert.equal(displayPath(`${STRUCTURED_CWD}/x`, `${STRUCTURED_CWD}/`), "./x", "a trailing separator in the base");
	assert.equal(displayPath(`${homedir()}/scratch/x`, STRUCTURED_CWD), `~/scratch/x`);
	assert.equal(displayPath(homedir(), STRUCTURED_CWD), "~");
	assert.equal(displayPath("/elsewhere/x", STRUCTURED_CWD), "/elsewhere/x");
	assert.equal(displayPath("/work/repo2/x", "/work/repo"), "/work/repo2/x", "a sibling sharing the prefix string");
	assert.equal(displayPath("/Work/Repo/x", "/work/repo"), "/Work/Repo/x", "case is not folded");
	// The cwd base wins over the home base when inside or equal to home.
	assert.equal(displayPath(`${homedir()}/proj/x`, `${homedir()}/proj`), "./x");
	assert.equal(displayPath(homedir(), homedir()), ".");
	assert.equal(displayPath(`${homedir()}/x`, homedir()), "./x");
	assert.equal(displayPath("C:\\foo", "C:\\"), "C:\\foo", "a drive root base is never stripped");
});

test("runRemoteRulePrompt supports editor-backed allow/deny saves and direct-confirm fallback", async () => {
	const wfDeps = (io: PromptFlowIO): Parameters<typeof runRemoteRulePrompt>[0] => ({
		io,
		signal: signal(),
		toolLabel: "web_fetch",
		targetLabel: "URL",
		targetValue: "https://docs.example.com/a",
		decision: { action: "prompt", reason: "web_fetch outside the allowlist (exfil-capable)" },
		scopes: ["project", "user"],
		canSaveAllow: true,
		canSaveDeny: true,
		allowPrefill: "web_fetch(https://docs.example.com/*)",
		denyPrefill: "web_fetch(https://docs.example.com/a)",
		parseRules: parseWebFetchRuleLines,
		validateRules: () => ({ ok: true }),
		destination: (scope) => scope === "project" ? "/home/user/proj/.pi/guard.local.json" : "~/.pi/agent/guard.json",
	});

	// 1-keypress allow save.
	{
		const { io } = makeIO({ select: ["Save allow (project)"] });
		const outcome = await runRemoteRulePrompt(wfDeps(io));
		assert.equal(outcome.kind, "save");
		if (outcome.kind === "save") {
			assert.equal(outcome.intent, "allow");
			assert.equal(outcome.scope, "project");
			assert.deepEqual(outcome.rules, ["web_fetch(https://docs.example.com/*)"]);
		}
	}

	// Editor-backed allow save with edit loop via Edit rule...
	{
		const { io, calls } = makeIO({
			select: ["Edit rule...", "Save allow (project)", "Confirm"],
			editor: ["WebFetch(https://docs.example.com/*)", "web_fetch(https://docs.example.com/*)"],
		});
		const outcome = await runRemoteRulePrompt(wfDeps(io));
		assert.deepEqual(outcome.kind, "save");
		if (outcome.kind === "save") {
			assert.equal(outcome.intent, "allow");
			assert.equal(outcome.scope, "project");
			assert.deepEqual(outcome.rules, ["web_fetch(https://docs.example.com/*)"]);
		}
		assert.equal(calls.notify.length, 1);
	}

	// isRemoteWrite omits persistent saves and Edit rule..., keeps burst and session allow.
	{
		const { io, calls } = makeIO({ select: ["Allow for this session"] });
		const outcome = await runRemoteRulePrompt({
			...wfDeps(io),
			queuedCount: 2,
			isRemoteWrite: true,
			canSessionAllow: true,
		});
		assert.deepEqual(outcome, { kind: "session-allow", rules: ["web_fetch(https://docs.example.com/*)"] });
		assert.deepEqual(calls.select[0].split("\n@@")[1].split("|"), ["Allow once", "Allow all 2 queued", "Allow for this session", "Deny (steer)"]);
	}

	// Editor cancellation on allow save approves once without saving.
	{
		const { io } = makeIO({ select: ["Edit rule...", "Save allow (user)"], editor: [undefined] });
		assert.deepEqual(await runRemoteRulePrompt(wfDeps(io)), { kind: "allow-once" });
	}
});

test("runReadGrantPrompt offers Allow all N queued only when allowOnce && queuedCount > 0", async () => {
	{
		const { io, calls } = makeIO({ select: [allowAllQueuedLabel(1)] });
		const outcome = await runReadGrantPrompt(readDeps({ io, allowOnce: true, queuedCount: 1 }));
		assert.deepEqual(outcome, { kind: "allow-burst" });
		assert.ok(calls.select[0].includes("Allow all 1 queued"));
	}
	{
		const { io, calls } = makeIO({ select: ["Allow once"] });
		await runReadGrantPrompt(readDeps({ io, allowOnce: true, queuedCount: 0 }));
		assert.ok(!calls.select[0].includes("Allow all"));
	}
	{
		const { io, calls } = makeIO({ select: ["Grant for session"] });
		await runReadGrantPrompt(readDeps({ io, allowOnce: false, queuedCount: 2 }));
		assert.ok(!calls.select[0].includes("Allow all"));
	}
});

test("Back navigation out of Edit rule... returns to the top menu", async () => {
	// runExecutionPrompt
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Back", "Allow once"] });
		const command = "npm test";
		const policy = makePolicy();
		const call = shellCall(command);
		const analysis = analysisForSync(command);
		const explanation = explainHostShellCommandPolicy(call, policy, analysis);
		const outcome = await runExecutionPrompt({
			io,
			signal: signal(),
			toolName: "bash",
			command,
			decision: { action: "prompt", reason: "prompts" },
			explanation,
			allowPlan: planAllowSavePolicy(call, policy, explanation, analysis),
			denySaveSupported: true,
			shell: "host-bash",
			scopes: ["project", "user"],
			parseRules: (text) => parseShellRuleLines(text, "host-bash"),
			validateRules: (intent, rules) => validateShellSavePolicy(call, policy, intent, rules, analysis),
			validateAllowSave: (rules, ids) => validateShellAllowSavePolicy(call, policy, rules, ids, analysis),
			denyRulesFor: (ids) => planDenyRulesPolicy(call, explanation, ids),
			destination: (scope) => scope === "project" ? "/home/user/proj/.pi/guard.local.json" : "~/.pi/agent/guard.json",
		});
		assert.deepEqual(outcome, { kind: "allow-once" });
		assert.equal(calls.select.length, 3);
	}

	// runStructuredPrompt
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Back", "Allow once"] });
		const outcome = await runStructuredPrompt({
			io,
			signal: signal(),
			tool: "git_write",
			summary: "git_write stage",
			title: "Allow git_write?",
			canSaveAllow: true,
			canSaveDeny: true,
			defaultRules: ["git_write(stage:a.ts)"],
			defaultParsed: [{ tool: "git_write", subject: "stage:a.ts" }],
			references: ["stage:a.ts"],
			destination: (scope) => scope === "project" ? "/home/user/proj/.pi/guard.local.json" : "~/.pi/agent/guard.json",
			parseRules: (text) => parseStructuredRuleLines(text, "git_write"),
			validateRules: () => ({ ok: true }),
		});
		assert.deepEqual(outcome, { kind: "allow-once" });
		assert.equal(calls.select.length, 3);
	}

	// runRemoteRulePrompt
	{
		const { io, calls } = makeIO({ select: ["Edit rule...", "Back", "Allow once"] });
		const outcome = await runRemoteRulePrompt({
			io,
			signal: signal(),
			toolLabel: "web_fetch",
			targetLabel: "URL",
			targetValue: "https://docs.example.com/a",
			decision: { action: "prompt", reason: "unallowlisted web fetch" },
			scopes: ["project", "user"],
			canSaveAllow: true,
			canSaveDeny: true,
			allowPrefill: "web_fetch(https://docs.example.com/*)",
			denyPrefill: "web_fetch(https://docs.example.com/a)",
			parseRules: parseWebFetchRuleLines,
			validateRules: () => ({ ok: true }),
			destination: (scope) => scope === "project" ? "/home/user/proj/.pi/guard.local.json" : "~/.pi/agent/guard.json",
		});
		assert.deepEqual(outcome, { kind: "allow-once" });
		assert.equal(calls.select.length, 3);
	}
});
