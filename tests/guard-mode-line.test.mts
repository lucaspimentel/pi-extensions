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
		profile: "work",
		inheritedProfile: null,
		interactive: true,
		...overrides,
	};
}

function makePolicy(overrides: Partial<PolicyState> = {}): PolicyState {
	return {
		profile: "work",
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
		readonly: "guard: profile readonly; host shell read-only tier only; writes denied",
		work: "guard: profile work; host shell rules, then read-only tier, then prompt; writes in-root allowed, out-of-root prompt",
		yolo: "guard: profile yolo; host shell deny/ask rules, else allow; writes allowed",
	};
	assert.deepEqual(Object.keys(expected).sort(), [...ALL_PROFILES].sort(), "every profile is covered");
	for (const profile of ALL_PROFILES) {
		assert.ok(isProfile(profile));
		assert.equal(renderGuardStateSection(input({ profile })), expected[profile], profile);
	}
	assert.equal(
		renderGuardStateSection(input({ profile: "work", sandbox: true })),
		"guard: profile work [sandbox]; host shell deny/ask rules, else allow (sandbox); writes in-root allowed (sandbox), protected/out-of-root prompt",
	);
});

test("the inherited suffix is shown while a valid constraint exists", () => {
	assert.equal(
		renderGuardStateSection(input({ profile: "work", inheritedProfile: "work" })),
		"guard: profile work (inherited, cannot be loosened); host shell rules, then read-only tier, then prompt; writes in-root allowed, out-of-root prompt",
	);
	// Even after the child moved to readonly on its own: the restriction stands.
	assert.equal(
		renderGuardStateSection(input({ profile: "readonly", inheritedProfile: "work" })),
		"guard: profile readonly (inherited, cannot be loosened); host shell read-only tier only; writes denied",
	);
	assert.ok(!(renderGuardStateSection(input({ profile: "work" })) ?? "").includes("inherited"));
});

test("uninitialized, blocked, and unresolvable states", () => {
	assert.equal(renderGuardStateSection(input({ initialized: false })), null, "no session state, no section");
	assert.equal(
		renderGuardStateSection(input({ initialized: false, profile: "readonly" })),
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
	const keyword: Record<string, RegExp> = { deny: /denied/, prompt: /prompt/, allow: /allow/ };
	for (const profile of ALL_PROFILES) {
		if (profile === "readonly") continue;
		const action = decide(makePolicy({ profile }), writeish).action;
		const line = renderGuardStateSection(input({ profile }))!;
		const clause = line.split("; ").find((c) => c.startsWith("host shell "))!;
		assert.match(clause, keyword[action], `${profile}: decide ${action} vs ${clause}`);
	}
	// readonly takes the whole-command read-only tier: "read-only tier only".
	const readOnly: GuardCall = { kind: "host-shell", shell: "host-bash", command: "ls" };
	const touch: GuardCall = { kind: "host-shell", shell: "host-bash", command: "touch x" };
	assert.equal(decide(makePolicy({ profile: "readonly" }), readOnly).action, "allow");
	assert.equal(decide(makePolicy({ profile: "readonly" }), touch).action, "deny");
	assert.match(renderGuardStateSection(input({ profile: "readonly" }))!, /host shell read-only tier only/);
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
		renderGuardStateSection(input({ inheritedProfile: "work", interactive: false })),
		"guard: profile work (inherited, cannot be loosened); host shell rules, then read-only tier, then denied (no UI, so prompts collapse); writes in-root allowed, out-of-root denied (no UI, so prompts collapse)",
	);
	assert.equal(
		renderGuardStateSection(input({ interactive: false })),
		"guard: profile work; host shell rules, then read-only tier, then denied (no UI, so prompts collapse); writes in-root allowed, out-of-root denied (no UI, so prompts collapse)",
	);
});

test("childWriteDeniesWorkspace returns false when writeEditCell is roots or deny or allow", () => {
	assert.equal(childWriteDeniesWorkspace(makePolicy({ inherited: false, interactive: true })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ inherited: true, interactive: true })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ profile: "work", inherited: true, interactive: false })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ profile: "readonly", inherited: true, interactive: false })), false);
	assert.equal(childWriteDeniesWorkspace(makePolicy({ profile: "yolo", inherited: true, interactive: false })), false);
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
