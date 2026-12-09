// Unit and policy-consistency tests for the model-visible guard state line
// (extensions/guard/policy/mode-line.ts): the exact section body for every
// profile, the inherited variants, the blocked and fallback states, and drift
// guards that pin the rendered clauses to the decision core
// (childWriteDeniesWorkspace, decide, decideLocalWrite).
//
// Run: node --test tests/guard-mode-line.test.mts
import assert from "node:assert/strict";

import { mergeConfig } from "../extensions/guard/policy/config.ts";
import {
	childWriteDeniesWorkspace,
	decide as decidePolicy,
	decideLocalWrite,
	type Decision,
	type GuardCall,
	type PolicyState,
} from "../extensions/guard/policy/decision.ts";
import { analysisForSync } from "./shellast-sync.mts";

// Synchronous test façade over the async shell-ast analysis (see shellast-sync.mts).
function decide(policy: PolicyState, call: GuardCall): Decision {
	return decidePolicy(policy, call, analysisForSync(call));
}
import {
	GUARD_STATE_BLOCKED_INHERITANCE,
	GUARD_STATE_BLOCKED_TEARDOWN,
	GUARD_STATE_FALLBACK,
	GUARD_STATE_SECTION,
	renderGuardStateSection,
	type GuardStateSectionInput,
} from "../extensions/guard/policy/mode-line.ts";
import { ALL_PROFILES, isProfile, type Profile } from "../extensions/guard/policy/profiles.ts";

const CWD = "/home/user/proj";

function input(overrides: Partial<GuardStateSectionInput> = {}): GuardStateSectionInput {
	return {
		initialized: true,
		inheritanceError: null,
		teardownFailure: null,
		profile: "default",
		inheritedProfile: null,
		interactive: true,
		...overrides,
	};
}

function makePolicy(overrides: Partial<PolicyState> = {}): PolicyState {
	return {
		profile: "default",
		config: mergeConfig({}, {}, CWD),
		cwd: CWD,
		interactive: true,
		inherited: false,
		...overrides,
	};
}

const tests: { name: string; fn: () => void | Promise<void> }[] = [];
function test(name: string, fn: () => void | Promise<void>) {
	tests.push({ name, fn });
}

test("the state line is exact for every profile", () => {
	assert.equal(GUARD_STATE_SECTION, "guard_state");
	const expected: Record<Profile, string> = {
		research: "guard: profile research; host shell read-only tier only; writes denied",
		default: "guard: profile default; host shell rules, then read-only tier, then prompt; writes prompted (in-root or not)",
		"allow-edits": "guard: profile allow-edits; host shell rules, then read-only tier, then prompt; writes in-root allowed, out-of-root prompt",
		auto: "guard: profile auto; host shell rules, then read-only tier, then classifier; writes in-root classified, out-of-root prompt",
		trusted: "guard: profile trusted; host shell rules, then read-only tier, then allow; writes allowed",
		yolo: "guard: profile yolo; host shell deny/ask rules, else allow; writes allowed",
		unrestricted: "guard: profile unrestricted; host shell allow; writes allowed",
	};
	assert.deepEqual(Object.keys(expected).sort(), [...ALL_PROFILES].sort(), "every profile is covered");
	for (const profile of ALL_PROFILES) {
		assert.ok(isProfile(profile));
		assert.equal(renderGuardStateSection(input({ profile })), expected[profile], profile);
	}
});

test("the inherited suffix is shown while a valid constraint exists", () => {
	assert.equal(
		renderGuardStateSection(input({ profile: "default", inheritedProfile: "default" })),
		"guard: profile default (inherited, cannot be loosened); host shell rules, then read-only tier, then prompt; writes prompted (in-root or not)",
	);
	// Even after the child moved to research on its own: the restriction stands.
	assert.equal(
		renderGuardStateSection(input({ profile: "research", inheritedProfile: "default" })),
		"guard: profile research (inherited, cannot be loosened); host shell read-only tier only; writes denied",
	);
	assert.ok(!(renderGuardStateSection(input({ profile: "default" })) ?? "").includes("inherited"));
});

test("uninitialized, blocked, and unresolvable states", () => {
	assert.equal(renderGuardStateSection(input({ initialized: false })), null, "no session state, no section");
	assert.equal(
		renderGuardStateSection(input({ initialized: false, profile: "research" })),
		null,
		"nothing is claimed before initialization",
	);
	assert.equal(renderGuardStateSection(input({ inheritanceError: "payload exceeds 1024 characters" })), GUARD_STATE_BLOCKED_INHERITANCE);
	assert.equal(renderGuardStateSection(input({ teardownFailure: "session replacement" })), GUARD_STATE_BLOCKED_TEARDOWN);
	// A blocked state wins over an unrenderable one: the reason is what matters.
	assert.equal(renderGuardStateSection(input({ profile: "made-up" as Profile, inheritanceError: "x" })), GUARD_STATE_BLOCKED_INHERITANCE);
	// A cast-invalid profile (a stale caller) yields the fallback, never a
	// half-written line.
	assert.equal(renderGuardStateSection(input({ profile: "made-up" as Profile })), GUARD_STATE_FALLBACK);
});

test("the host-shell clause agrees with decide", () => {
	// A command that never reaches the tightened read-only tier, so the action
	// is exactly the profile cell.
	const writeish: GuardCall = { kind: "host-shell", shell: "host-bash", command: "command touch probe" };
	const keyword: Record<string, RegExp> = { deny: /denied/, prompt: /prompt/, classify: /classifier/, allow: /allow/ };
	for (const profile of ALL_PROFILES) {
		if (profile === "research") continue;
		const action = decide(makePolicy({ profile }), writeish).action;
		const line = renderGuardStateSection(input({ profile }))!;
		const clause = line.split("; ").find((c) => c.startsWith("host shell "))!;
		assert.match(clause, keyword[action], `${profile}: decide ${action} vs ${clause}`);
	}
	// Research takes the whole-command read-only tier: "read-only tier only".
	const readOnly: GuardCall = { kind: "host-shell", shell: "host-bash", command: "ls" };
	const touch: GuardCall = { kind: "host-shell", shell: "host-bash", command: "touch x" };
	assert.equal(decide(makePolicy({ profile: "research" }), readOnly).action, "allow");
	assert.equal(decide(makePolicy({ profile: "research" }), touch).action, "deny");
	assert.match(renderGuardStateSection(input({ profile: "research" }))!, /host shell read-only tier only/);
});

test("the writes clause agrees with decideLocalWrite", () => {
	const inRoot = `${CWD}/a.ts`;
	const outRoot = "/tmp/guard-elsewhere/a.ts";
	const actionsFromClause = (clause: string): { inRoot: string; outRoot: string } => {
		switch (clause) {
			case "writes denied":
			case "writes denied (no UI, so prompts collapse)": return { inRoot: "deny", outRoot: "deny" };
			case "writes prompted (in-root or not)": return { inRoot: "prompt", outRoot: "prompt" };
			case "writes in-root allowed, out-of-root prompt": return { inRoot: "allow", outRoot: "prompt" };
			case "writes in-root classified, out-of-root prompt": return { inRoot: "classify", outRoot: "prompt" };
			case "writes allowed": return { inRoot: "allow", outRoot: "allow" };
			default: throw new Error(`unmapped writes clause: ${clause}`);
		}
	};
	for (const profile of ALL_PROFILES) {
		const policy = makePolicy({ profile });
		const clause = renderGuardStateSection(input({ profile }))!.split("; ").find((c) => c.startsWith("writes "))!;
		const actual = {
			inRoot: decideLocalWrite({ kind: "local-write", tool: "edit", path: inRoot }, policy).action,
			outRoot: decideLocalWrite({ kind: "local-write", tool: "edit", path: outRoot }, policy).action,
		};
		assert.deepEqual(actual, actionsFromClause(clause), `${profile} (${clause})`);
	}
});

test("a non-interactive prompt cell renders the collapsed writes clause", () => {
	assert.equal(
		renderGuardStateSection(input({ inheritedProfile: "default", interactive: false })),
		"guard: profile default (inherited, cannot be loosened); host shell rules, then read-only tier, then denied (no UI, so prompts collapse); writes denied (no UI, so prompts collapse)",
	);
	assert.equal(
		renderGuardStateSection(input({ interactive: false })),
		"guard: profile default; host shell rules, then read-only tier, then denied (no UI, so prompts collapse); writes denied (no UI, so prompts collapse)",
	);
});

test("childWriteDeniesWorkspace pins the child rule", () => {
	// A default child with no UI: the denied write gate.
	assert.equal(childWriteDeniesWorkspace(makePolicy({ inherited: true, interactive: false })), true);
	// Everything else is not the child rule's case: interactive parents (their
	// prompt is answerable), allow-edits and auto children (their gate can still
	// allow headless), research, and the raw profiles.
	assert.equal(childWriteDeniesWorkspace(makePolicy({ inherited: false, interactive: true })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ inherited: true, interactive: true })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ profile: "allow-edits", inherited: true, interactive: false })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ profile: "auto", inherited: true, interactive: false })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ profile: "research", inherited: true, interactive: false })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ profile: "yolo", inherited: true, interactive: false })), false);
	// decideLocalWrite keeps returning the raw prompt; resolveDecision collapses it.
	const childPolicy = makePolicy({ inherited: true, interactive: false });
	assert.equal(decideLocalWrite({ kind: "local-write", tool: "edit", path: `${CWD}/a.ts` }, childPolicy).action, "prompt");
	assert.match(decideLocalWrite({ kind: "local-write", tool: "edit", path: `${CWD}/a.ts` }, childPolicy).reason, /do not route the write through bash/);
	// The interactive parent's reason carries no child guidance.
	assert.doesNotMatch(decideLocalWrite({ kind: "local-write", tool: "edit", path: `${CWD}/a.ts` }, makePolicy()).reason, /do not route the write through bash/);
});

// ── Runner ────────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const t of tests) {
	try {
		const r = t.fn();
		if (r instanceof Promise) await r;
		passed++;
		console.log(`  ok ${t.name}`);
	} catch (err) {
		failed++;
		console.error(`  FAIL ${t.name}:`, err);
	}
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
process.exit(0);
