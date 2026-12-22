// Tests for Guard v2 Phase 1: typed-effect policy engine, sandbox detection,
// footer labels, fs-only sibling worktree discovery, protected paths across
// worktrees, unconditional secret-read hard-deny, and config auto-reloader.
//
// Run: env -u PI_GUARD_INHERIT node --test tests/guard-effects.test.mts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	decideHostShellCommand,
} from "../extensions/guard/policy/bash-eval.ts";
import {
	addToConfigScope,
	createConfigReloader,
	loadProjectConfigRaw,
	loadUserConfigRaw,
	mergeConfig,
	projectConfigPath,
	statAndHashConfigFile,
	userConfigPath,
	type GuardConfig,
} from "../extensions/guard/policy/config.ts";
import {
	effectiveReadRoots,
	evaluateEffect,
	evaluateEffects,
	pathInsideReadRoots,
	type EffectEvalContext,
	type PolicyEffect,
} from "../extensions/guard/policy/effects.ts";
import {
	pathAliases,
	sensitiveHostPaths,
} from "../extensions/guard/policy/host-paths.ts";
import {
	isMaskedName,
	nameMatchesPattern,
} from "../extensions/guard/policy/names.ts";
import {
	clearWorkspaceRootsCache,
	discoverWorkspaceRoots,
	inGitRepo,
} from "../extensions/guard/policy/paths.ts";
import {
	discoverSkillReadRoots,
} from "../extensions/guard/policy/read-grants.ts";
import { analyzeSync } from "./shellast-sync.mts";
import {
	detectSandbox,
	nextProfile,
	profileFooterLabel,
	type Profile,
} from "../extensions/guard/policy/profiles.ts";
import { makeIsProtectedPath } from "../extensions/guard/policy/protected.ts";
import { readGrantSuggestion } from "../extensions/guard/policy/read-grants.ts";
import { mcpPrefillRule, parseTopLevelRule, webFetchAllowPrefill } from "../extensions/guard/policy/rules.ts";

function normSlash(p: string): string {
	return p.replace(/\\/g, "/");
}

function makeTempDir(prefix: string): string {
	return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

function makeCtx(overrides: Partial<EffectEvalContext> = {}): EffectEvalContext {
	const cwd = overrides.cwd ?? "/tmp/repo";
	const config = overrides.config ?? mergeConfig({}, {}, cwd);
	return {
		profile: "work",
		sandbox: false,
		interactive: true,
		cwd,
		config,
		workspaceRoots: [cwd],
		inGitRepo: true,
		...overrides,
	};
}

test("detectSandbox checks explicit launcher env markers only", () => {
	assert.equal(detectSandbox({}), false);
	assert.equal(detectSandbox({ PI_GUARD_SANDBOX: "0", PI_YOLO: "0" }), false);
	assert.equal(detectSandbox({ PI_GUARD_SANDBOX: "1" }), true);
	assert.equal(detectSandbox({ PI_YOLO: "1" }), true);
	assert.equal(detectSandbox({ PI_GUARD_SANDBOX: "1", PI_YOLO: "1" }), true);
});

test("profileFooterLabel and nextProfile match Guard v2 ladder", () => {
	assert.equal(nextProfile("readonly"), "work");
	assert.equal(nextProfile("work"), "yolo");
	assert.equal(nextProfile("yolo"), "readonly");

	assert.equal(profileFooterLabel("readonly", false), "readonly");
	assert.equal(profileFooterLabel("readonly", true), "readonly");
	assert.equal(profileFooterLabel("work", false), "work");
	assert.equal(profileFooterLabel("work", true), "work [sandbox]");
	assert.equal(profileFooterLabel("yolo", false), "yolo");
	assert.equal(profileFooterLabel("yolo", true), "yolo [sandbox]");
});

test("effect matrix across profiles, sandbox, and git-reversibility", () => {
	const cwd = "/tmp/ws";
	const inRootFile = `${cwd}/src/app.ts`;
	const outRootFile = "/tmp/other/app.ts";
	const protectedFile = `${cwd}/.git/hooks/pre-commit`;
	const secretFile = `${cwd}/.env`;

	const cases: Array<{
		name: string;
		effect: PolicyEffect;
		inGitRepo?: boolean;
		expected: Record<"readonly" | "work-solo" | "work-sandbox" | "yolo", "allow" | "prompt" | "deny">;
	}> = [
		{
			name: "read in roots",
			effect: { kind: "read", path: inRootFile },
			expected: { readonly: "allow", "work-solo": "allow", "work-sandbox": "allow", yolo: "allow" },
		},
		{
			name: "read out of roots",
			effect: { kind: "read", path: outRootFile },
			expected: { readonly: "prompt", "work-solo": "prompt", "work-sandbox": "prompt", yolo: "allow" },
		},
		{
			name: "secret-read hard deny in all profiles including yolo",
			effect: { kind: "secret-read", path: secretFile },
			expected: { readonly: "deny", "work-solo": "deny", "work-sandbox": "deny", yolo: "deny" },
		},
		{
			name: "write-reversible in git repo, in roots",
			effect: { kind: "write-reversible", path: inRootFile },
			inGitRepo: true,
			expected: { readonly: "deny", "work-solo": "allow", "work-sandbox": "allow", yolo: "allow" },
		},
		{
			name: "write-reversible in non-git dir, in roots",
			effect: { kind: "write-reversible", path: inRootFile },
			inGitRepo: false,
			expected: { readonly: "deny", "work-solo": "prompt", "work-sandbox": "allow", yolo: "allow" },
		},
		{
			name: "write-destructive non-protected, in roots",
			effect: { kind: "write-destructive", path: inRootFile },
			expected: { readonly: "deny", "work-solo": "prompt", "work-sandbox": "allow", yolo: "allow" },
		},
		{
			name: "write-destructive protected path",
			effect: { kind: "write-destructive", path: protectedFile },
			expected: { readonly: "deny", "work-solo": "prompt", "work-sandbox": "prompt", yolo: "allow" },
		},
		{
			name: "write-destructive out of roots",
			effect: { kind: "write-destructive", path: outRootFile },
			expected: { readonly: "deny", "work-solo": "prompt", "work-sandbox": "prompt", yolo: "allow" },
		},
		{
			name: "remote-read",
			effect: { kind: "remote-read", tool: "gh_read" },
			expected: { readonly: "allow", "work-solo": "allow", "work-sandbox": "allow", yolo: "allow" },
		},
		{
			name: "unallowlisted web_fetch",
			effect: { kind: "remote-read", tool: "web_fetch", url: "https://example.com", unallowlistedWebFetch: true },
			expected: { readonly: "prompt", "work-solo": "prompt", "work-sandbox": "prompt", yolo: "allow" },
		},
		{
			name: "remote-write",
			effect: { kind: "remote-write", tool: "gh_write" },
			expected: { readonly: "deny", "work-solo": "prompt", "work-sandbox": "prompt", yolo: "allow" },
		},
		{
			name: "bash read-only tier",
			effect: { kind: "bash", readOnlyTier: true, command: "git status" },
			expected: { readonly: "allow", "work-solo": "allow", "work-sandbox": "allow", yolo: "allow" },
		},
		{
			name: "bash non-read-only without secret args",
			effect: { kind: "bash", readOnlyTier: false, command: "npm test" },
			expected: { readonly: "deny", "work-solo": "prompt", "work-sandbox": "allow", yolo: "allow" },
		},
		{
			name: "exec",
			effect: { kind: "exec", commandLine: "node --test" },
			expected: { readonly: "deny", "work-solo": "prompt", "work-sandbox": "allow", yolo: "allow" },
		},
		{
			name: "meta",
			effect: { kind: "meta", tool: "request_read_access" },
			expected: { readonly: "allow", "work-solo": "allow", "work-sandbox": "allow", yolo: "allow" },
		},
	];

	const modes: Array<{ key: "readonly" | "work-solo" | "work-sandbox" | "yolo"; profile: Profile; sandbox: boolean }> = [
		{ key: "readonly", profile: "readonly", sandbox: false },
		{ key: "work-solo", profile: "work", sandbox: false },
		{ key: "work-sandbox", profile: "work", sandbox: true },
		{ key: "yolo", profile: "yolo", sandbox: false },
	];

	for (const c of cases) {
		for (const m of modes) {
			const res = evaluateEffect(
				c.effect,
				makeCtx({
					cwd,
					profile: m.profile,
					sandbox: m.sandbox,
					inGitRepo: c.inGitRepo ?? true,
				}),
			);
			assert.equal(res.action, c.expected[m.key], `${c.name} in ${m.key}: got ${res.action} (${res.reason})`);
		}
	}
});

test("evaluateEffects aggregates deny > prompt > allow and collapses prompt to deny when non-interactive", () => {
	const cwd = "/tmp/ws";
	const agg = evaluateEffects(
		[
			{ kind: "read", path: `${cwd}/a.ts` },
			{ kind: "write-destructive", path: `${cwd}/b.ts` },
		],
		makeCtx({ cwd, profile: "work", interactive: true }),
	);
	assert.equal(agg.action, "prompt");

	const nonInteractive = evaluateEffects(
		[
			{ kind: "read", path: `${cwd}/a.ts` },
			{ kind: "write-destructive", path: `${cwd}/b.ts` },
		],
		makeCtx({ cwd, profile: "work", interactive: false }),
	);
	assert.equal(nonInteractive.action, "deny");
	assert.equal(nonInteractive.nonInteractive, true);

	const withSecret = evaluateEffects(
		[
			{ kind: "read", path: `${cwd}/a.ts` },
			{ kind: "secret-read", path: `${cwd}/.env` },
		],
		makeCtx({ cwd, profile: "yolo", interactive: true }),
	);
	assert.equal(withSecret.action, "deny");
});

test("secretMaskExceptions exempt matching files even in read/secret-read", () => {
	const cwd = "/tmp/ws";
	const cfg = mergeConfig({ secretMaskExceptions: [".env.custom"] }, {}, cwd);
	assert.equal(evaluateEffect({ kind: "secret-read", path: `${cwd}/.env` }, makeCtx({ cwd, profile: "yolo", config: cfg })).action, "deny");
	assert.equal(evaluateEffect({ kind: "secret-read", path: `${cwd}/.env.custom` }, makeCtx({ cwd, profile: "work", config: cfg })).action, "allow");
});

test("exec rules (deny > ask > allow) evaluate via evaluateEffect", () => {
	const cwd = "/tmp/ws";
	const cfg = mergeConfig({
		allow: ["exec(node --test *)"],
		ask: ["exec(node --test dangerous*)"],
		deny: ["exec(node --test forbidden*)"],
	}, {}, cwd);

	assert.equal(evaluateEffect({ kind: "exec", commandLine: "node --test a.test.mts" }, makeCtx({ cwd, config: cfg })).action, "allow");
	assert.equal(evaluateEffect({ kind: "exec", commandLine: "node --test dangerous.test.mts" }, makeCtx({ cwd, config: cfg })).action, "prompt");
	assert.equal(evaluateEffect({ kind: "exec", commandLine: "node --test forbidden.test.mts" }, makeCtx({ cwd, config: cfg })).action, "deny");
	// readonly still denies exec even with allow rule
	assert.equal(evaluateEffect({ kind: "exec", commandLine: "node --test a.test.mts" }, makeCtx({ cwd, profile: "readonly", config: cfg })).action, "deny");
});

test("evaluateEffect populates subject-free headline while keeping full subject in reason", () => {
	const cwd = "/tmp/ws";
	const cases: Array<{ name: string; effect: PolicyEffect; ctx?: Partial<EffectEvalContext>; expectedHeadline: string; subjectFragment: string }> = [
		{
			name: "secret-read mask deny",
			effect: { kind: "secret-read", path: `${cwd}/.env` },
			expectedHeadline: "secret-read blocked by secret mask",
			subjectFragment: `${cwd}/.env`,
		},
		{
			name: "read out of roots",
			effect: { kind: "read", path: "/tmp/other/a.ts" },
			expectedHeadline: "read outside workspace/read roots",
			subjectFragment: "/tmp/other/a.ts",
		},
		{
			name: "protected path write",
			effect: { kind: "write-destructive", path: `${cwd}/.git/config` },
			expectedHeadline: "protected path write",
			subjectFragment: `${cwd}/.git/config`,
		},
		{
			name: "write out of roots",
			effect: { kind: "write-reversible", path: "/tmp/other/a.ts" },
			expectedHeadline: "write outside workspace/write roots",
			subjectFragment: "/tmp/other/a.ts",
		},
		{
			name: "destructive write",
			effect: { kind: "write-destructive", path: `${cwd}/src/a.ts` },
			expectedHeadline: "destructive write",
			subjectFragment: `${cwd}/src/a.ts`,
		},
		{
			name: "write in non-git directory",
			effect: { kind: "write-reversible", path: `${cwd}/src/a.ts` },
			ctx: { inGitRepo: false },
			expectedHeadline: "write in non-git directory",
			subjectFragment: `${cwd}/src/a.ts`,
		},
		{
			name: "unallowlisted web_fetch",
			effect: { kind: "remote-read", tool: "web_fetch", url: "https://example.com/x", unallowlistedWebFetch: true },
			expectedHeadline: "unallowlisted web_fetch",
			subjectFragment: "https://example.com/x",
		},
		{
			name: "remote-write default prompt",
			effect: { kind: "remote-write", tool: "gh_write" },
			expectedHeadline: "remote-write requires approval",
			subjectFragment: "gh_write",
		},
		{
			name: "exec cwd out of roots",
			effect: { kind: "exec", commandLine: "node -v", cwd: "/tmp/other" },
			expectedHeadline: "exec cwd outside workspace/write roots",
			subjectFragment: "/tmp/other",
		},
		{
			name: "exec default prompt",
			effect: { kind: "exec", commandLine: "node --test" },
			expectedHeadline: "exec requires approval",
			subjectFragment: "node --test",
		},
	];
	for (const c of cases) {
		const res = evaluateEffect(c.effect, makeCtx({ cwd, ...c.ctx }));
		assert.equal(res.headline, c.expectedHeadline, c.name);
		assert.ok(res.reason.includes(c.subjectFragment), `${c.name}: reason should retain subject (${res.reason})`);
		assert.equal(res.headline.includes(c.subjectFragment), false, `${c.name}: headline must be subject-free (${res.headline})`);
	}
	// Non-interactive collapse preserves headline.
	const collapsed = evaluateEffect({ kind: "exec", commandLine: "node --test" }, makeCtx({ cwd, interactive: false }));
	assert.equal(collapsed.action, "deny");
	assert.equal(collapsed.headline, "exec requires approval");
	assert.equal(collapsed.nonInteractive, true);
});

test("parseTopLevelRule rejects legacy prefixes and accepts canonical lowercase + exec", () => {
	for (const legacy of ["HostBash(ls)", "Bash(ls)", "Pwsh(ls)", "WebFetch(https://a.com)", "Mcp(foo)"]) {
		const res = parseTopLevelRule(legacy);
		assert.equal(res.ok, false, `expected ${legacy} to be rejected`);
		if (!res.ok) assert.match(res.error, /\/guard migrate/);
	}
	assert.equal(parseTopLevelRule("bash(ls)")?.ok, true);
	assert.equal(parseTopLevelRule("powershell(ls)")?.ok, true);
	assert.equal(parseTopLevelRule("exec(node --test *)")?.ok, true);
	assert.equal(parseTopLevelRule("web_fetch(https://a.com/*)")?.ok, true);
	assert.equal(parseTopLevelRule("mcp__foo__bar")?.ok, true);
});

test("discoverWorkspaceRoots finds sibling git worktrees without spawning and protected paths cover them", () => {
	const base = makeTempDir("guard-effects-wt-");
	try {
		const mainRepo = join(base, "repo");
		const wt1 = join(base, "repo--feat");
		mkdirSync(mainRepo, { recursive: true });
		execFileSync("git", ["init"], { cwd: mainRepo, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo, stdio: "ignore" });
		execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: mainRepo, stdio: "ignore" });
		writeFileSync(join(mainRepo, "README.md"), "hello\n", "utf8");
		execFileSync("git", ["add", "README.md"], { cwd: mainRepo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo, stdio: "ignore" });
		execFileSync("git", ["worktree", "add", "-b", "feat", wt1], { cwd: mainRepo, stdio: "ignore" });

		clearWorkspaceRootsCache();
		assert.equal(inGitRepo(mainRepo), true);
		assert.equal(inGitRepo(wt1), true);
		assert.equal(inGitRepo(base), false);

		const rootsFromMain = discoverWorkspaceRoots(mainRepo);
		assert.ok(rootsFromMain.includes(normSlash(mainRepo)));
		assert.ok(rootsFromMain.includes(normSlash(wt1)));

		const rootsFromWt = discoverWorkspaceRoots(wt1);
		assert.ok(rootsFromWt.includes(normSlash(mainRepo)));
		assert.ok(rootsFromWt.includes(normSlash(wt1)));

		// Protected paths in sibling worktrees are caught.
		const cfg = mergeConfig({}, {}, mainRepo);
		const isProtected = makeIsProtectedPath(cfg, rootsFromMain);
		assert.equal(isProtected(join(wt1, ".git")), true);
		assert.equal(isProtected(join(wt1, "AGENTS.md")), true);
		assert.equal(isProtected(join(wt1, "src", "index.ts")), false);

		// Writing to a normal file in a sibling worktree is allowed in work solo.
		const siblingWrite = evaluateEffect(
			{ kind: "write-reversible", path: join(wt1, "src", "index.ts") },
			makeCtx({ cwd: mainRepo, workspaceRoots: rootsFromMain, profile: "work", sandbox: false, inGitRepo: true }),
		);
		assert.equal(siblingWrite.action, "allow");
	} finally {
		clearWorkspaceRootsCache();
		rmSync(base, { recursive: true, force: true });
	}
});

test("createConfigReloader handles unchanged, edit, delete, symlink, corrupt JSON/rules, and recovery", () => {
	const home = makeTempDir("guard-reloader-home-");
	const cwd = makeTempDir("guard-reloader-cwd-");
	try {
		const uPath = userConfigPath(home);
		const pPath = projectConfigPath(cwd);
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });

		const initialUser: GuardConfig = {
			version: 2,
			allow: ["exec(node --test *)"],
			deny: ["bash(rm -rf *)"],
			ask: ["bash(git push *)"],
		};
		writeFileSync(uPath, JSON.stringify(initialUser), "utf8");

		const reloader = createConfigReloader(cwd, home);
		assert.equal(reloader.get().execRules.allow.length, 1);
		assert.equal(reloader.get().hostBash.deny.length, 1);

		// Unchanged
		const r1 = reloader.check();
		assert.equal(r1.changed, false);
		assert.equal(r1.corrupt, false);

		// Edited project config
		writeFileSync(pPath, JSON.stringify({ version: 2, allow: ["bash(npm test)"] }), "utf8");
		const r2 = reloader.check();
		assert.equal(r2.changed, true);
		assert.equal(r2.corrupt, false);
		assert.equal(r2.config.hostBash.allow.length, 1);

		// Corrupt JSON in project config -> fail-closed: drops ALL allow rules, keeps previous deny/ask
		writeFileSync(pPath, "{not valid json", "utf8");
		const r3 = reloader.check();
		assert.equal(r3.changed, true);
		assert.equal(r3.corrupt, true);
		assert.ok(r3.warnings.length > 0);
		assert.equal(r3.config.execRules.allow.length, 0);
		assert.equal(r3.config.hostBash.allow.length, 0);
		assert.equal(r3.config.hostBash.deny.length, 1);
		assert.equal(r3.config.hostBash.ask.length, 1);

		// Recovery when project config is fixed
		writeFileSync(pPath, JSON.stringify({ version: 2, allow: ["bash(npm test)"] }), "utf8");
		const r4 = reloader.check();
		assert.equal(r4.changed, true);
		assert.equal(r4.corrupt, false);
		assert.equal(r4.config.execRules.allow.length, 1);
		assert.equal(r4.config.hostBash.allow.length, 1);

		// Malformed rule in project config -> fail-closed
		writeFileSync(pPath, JSON.stringify({ version: 2, allow: ["HostBash(ls)"] }), "utf8");
		const r5 = reloader.check();
		assert.equal(r5.changed, true);
		assert.equal(r5.corrupt, true);
		assert.equal(r5.config.execRules.allow.length, 0);
		assert.equal(r5.config.hostBash.deny.length, 1);

		// Deletion of project config -> reverts project scope to defaults & recovers
		rmSync(pPath);
		const r6 = reloader.check();
		assert.equal(r6.changed, true);
		assert.equal(r6.corrupt, false);
		assert.equal(r6.config.execRules.allow.length, 1);
		assert.equal(r6.config.hostBash.allow.length, 0);

		// Symlink rejected -> fail-closed
		const target = join(cwd, "target.json");
		writeFileSync(target, JSON.stringify({ version: 2, allow: ["bash(ls)"] }), "utf8");
		symlinkSync(target, pPath);
		assert.ok(statAndHashConfigFile(pPath).rejected);
		const r7 = reloader.check();
		assert.equal(r7.changed, true);
		assert.equal(r7.corrupt, true);
		assert.equal(r7.config.execRules.allow.length, 0);
		assert.equal(r7.config.hostBash.deny.length, 1);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("bash and exec secret-masked arguments hard-deny in yolo, sandbox, and with allow rules", () => {
	const cwd = "/tmp/ws";
	const cfg = mergeConfig({ allow: ["exec(cat *)"] }, {}, cwd);

	for (const ctx of [
		makeCtx({ cwd, profile: "yolo", config: cfg }),
		makeCtx({ cwd, profile: "work", sandbox: true, config: cfg }),
		makeCtx({ cwd, profile: "work", config: cfg, ruleAction: "allow" }),
	]) {
		assert.equal(
			evaluateEffect({ kind: "bash", readOnlyTier: false, hasSecretArg: true, command: "cat .env" }, ctx).action,
			"deny",
		);
		assert.equal(
			evaluateEffect({ kind: "exec", commandLine: "cat .env", args: ["cat", ".env"] }, ctx).action,
			"deny",
		);
		assert.equal(
			evaluateEffect({ kind: "exec", commandLine: "cat /tmp/ws/.env/.", args: ["cat", "/tmp/ws/.env/."] }, ctx).action,
			"deny",
		);
		assert.equal(
			evaluateEffect({ kind: "exec", commandLine: "node app.js", hasSecretArg: true }, ctx).action,
			"deny",
		);
	}
});

test("readonly rejects ruleAction allow on writes, remote-write, and non-read-only bash", () => {
	const cwd = "/tmp/ws";
	const ctx = makeCtx({ cwd, profile: "readonly", ruleAction: "allow" });
	assert.equal(evaluateEffect({ kind: "write-reversible", path: `${cwd}/a.ts` }, ctx).action, "deny");
	assert.equal(evaluateEffect({ kind: "write-destructive", path: `${cwd}/a.ts` }, ctx).action, "deny");
	assert.equal(evaluateEffect({ kind: "remote-write", tool: "gh_write" }, ctx).action, "deny");
	assert.equal(evaluateEffect({ kind: "bash", readOnlyTier: false, command: "npm test" }, ctx).action, "deny");
});

test("evalExecRules evaluates deny before execRulesInvalid and fails closed to deny", () => {
	const cwd = "/tmp/ws";
	const cfg = {
		...mergeConfig({ deny: ["exec(rm *)"], allow: ["exec(node *)"] }, {}, cwd),
		execRulesInvalid: true,
	};

	const denied = evaluateEffect({ kind: "exec", commandLine: "rm -rf /tmp/x" }, makeCtx({ cwd, profile: "yolo", config: cfg }));
	assert.equal(denied.action, "deny");
	assert.match(denied.reason, /denied by rule/);

	const invalidDeny = evaluateEffect(
		{ kind: "exec", commandLine: "node --version" },
		makeCtx({ cwd, profile: "yolo", config: cfg, ruleAction: "allow" }),
	);
	assert.equal(invalidDeny.action, "deny");
	assert.match(invalidDeny.reason, /invalid/);
});

test("read hitting secret-masked path including /ws/.env/. denies in yolo and with ruleAction allow", () => {
	const cwd = "/tmp/ws";
	for (const path of [`${cwd}/.env`, `${cwd}/.env/.`, "/tmp/ws/.env/."]) {
		assert.equal(evaluateEffect({ kind: "read", path }, makeCtx({ cwd, profile: "yolo" })).action, "deny");
		assert.equal(evaluateEffect({ kind: "read", path }, makeCtx({ cwd, profile: "work", ruleAction: "allow" })).action, "deny");
	}
});

test("write-reversible to .env prompts in work solo and work [sandbox]", () => {
	const cwd = "/tmp/ws";
	for (const sandbox of [false, true]) {
		const res = evaluateEffect(
			{ kind: "write-reversible", path: `${cwd}/.env` },
			makeCtx({ cwd, profile: "work", sandbox, inGitRepo: true }),
		);
		assert.equal(res.action, "prompt");
		assert.match(res.reason, /protected path/);
	}
});

test("evaluateEffects does not apply ctx.ruleAction blindly across multiple effects", () => {
	const cwd = "/tmp/ws";
	const res = evaluateEffects(
		[
			{ kind: "read", path: `${cwd}/a.ts` },
			{ kind: "write-destructive", path: `${cwd}/b.ts` },
		],
		makeCtx({ cwd, profile: "work", ruleAction: "allow" }),
	);
	assert.equal(res.action, "prompt");
});

test("makeIsProtectedPath catches relative dot-segment and sibling worktree paths", () => {
	const cwd = "/tmp/base/repo";
	const wt = "/tmp/base/repo--feat";
	const cfg = mergeConfig({}, {}, cwd);
	const isProtected = makeIsProtectedPath(cfg, [cwd, wt]);

	assert.equal(isProtected("./.pi/guard.local.json"), true);
	assert.equal(isProtected("src/../.pi/guard.local.json"), true);
	assert.equal(isProtected("../repo--feat/.pi/guard.local.json"), true);
	assert.equal(isProtected("../repo--feat/src/app.ts"), false);
});

test("discoverWorkspaceRoots rejects malicious gitdir (/.git) and non-existent worktree targets", () => {
	const base = makeTempDir("guard-wt-malicious-");
	try {
		const mainRepo = join(base, "repo");
		mkdirSync(join(mainRepo, ".git", "worktrees", "root-escape"), { recursive: true });
		mkdirSync(join(mainRepo, ".git", "worktrees", "missing"), { recursive: true });
		mkdirSync(join(mainRepo, ".git", "worktrees", "bad-name"), { recursive: true });
		writeFileSync(join(mainRepo, ".git", "worktrees", "root-escape", "gitdir"), "/.git\n", "utf8");
		writeFileSync(join(mainRepo, ".git", "worktrees", "missing", "gitdir"), join(base, "does-not-exist", ".git"), "utf8");
		writeFileSync(join(mainRepo, ".git", "worktrees", "bad-name", "gitdir"), join(base, "not-dot-git"), "utf8");

		clearWorkspaceRootsCache();
		const roots = discoverWorkspaceRoots(mainRepo);
		assert.equal(roots.includes("/"), false);
		assert.equal(roots.includes(normSlash(join(base, "does-not-exist"))), false);
		assert.equal(roots.includes(normSlash(base)), false);
		assert.ok(roots.includes(normSlash(mainRepo)));
	} finally {
		clearWorkspaceRootsCache();
		rmSync(base, { recursive: true, force: true });
	}
});

test("createConfigReloader handles initially corrupt/symlinked files, malformed restriction fields, and user-scope corruption/deletion", () => {
	const home = makeTempDir("guard-reloader-edge-home-");
	const cwd = makeTempDir("guard-reloader-edge-cwd-");
	try {
		const uPath = userConfigPath(home);
		const pPath = projectConfigPath(cwd);
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });

		// Initially corrupt user file -> warnings surfaced on initial config and allow rules dropped
		writeFileSync(uPath, "{bad json", "utf8");
		writeFileSync(pPath, JSON.stringify({ version: 2, allow: ["bash(ls)"] }), "utf8");
		const rInitCorrupt = createConfigReloader(cwd, home);
		const initCfg = rInitCorrupt.get() as ReturnType<typeof rInitCorrupt.get> & { warnings?: string[] };
		assert.ok((initCfg.warnings?.length ?? 0) > 0);
		assert.equal(initCfg.hostBash.allow.length, 0);

		// Initially symlinked project file -> warnings surfaced and allow rules dropped
		rmSync(pPath);
		const symTarget = join(cwd, "real.json");
		writeFileSync(symTarget, JSON.stringify({ version: 2, allow: ["bash(ls)"] }), "utf8");
		symlinkSync(symTarget, pPath);
		writeFileSync(uPath, JSON.stringify({ version: 2, allow: ["exec(node *)"] }), "utf8");
		const rInitSym = createConfigReloader(cwd, home);
		const symCfg = rInitSym.get() as ReturnType<typeof rInitSym.get> & { warnings?: string[] };
		assert.ok((symCfg.warnings?.length ?? 0) > 0);
		assert.equal(symCfg.execRules.allow.length, 0);
		rmSync(pPath);

		// Valid initial config with restrictions and relaxations
		writeFileSync(uPath, JSON.stringify({
			version: 2,
			allow: ["exec(node --test *)"],
			deny: ["bash(rm -rf *)"],
			protectedPaths: ["secrets"],
			secretMasks: ["*.secret"],
			secretMaskExceptions: [".env.custom"],
			readRoots: ["/tmp/extra-read"],
			writeRoots: ["/tmp/extra-write"],
		}), "utf8");
		const reloader = createConfigReloader(cwd, home);
		assert.equal(reloader.get().execRules.allow.length, 1);
		assert.deepEqual(reloader.get().protectedPaths, ["secrets"]);
		assert.deepEqual(reloader.get().readRoots, ["/tmp/extra-read"]);

		// Malformed non-rule field in project scope -> corrupt: true, allow dropped
		writeFileSync(pPath, JSON.stringify({ version: 2, protectedPaths: "bad" }), "utf8");
		const rBadField = reloader.check();
		assert.equal(rBadField.changed, true);
		assert.equal(rBadField.corrupt, true);
		assert.equal(rBadField.config.execRules.allow.length, 0);
		assert.equal(rBadField.config.hostBash.deny.length, 1);
		rmSync(pPath);
		reloader.check();

		// User-scope corruption -> deny/ask & restrictions preserved, relaxations NOT carried forward, allow dropped
		writeFileSync(uPath, "{broken", "utf8");
		const rUserCorrupt = reloader.check();
		assert.equal(rUserCorrupt.changed, true);
		assert.equal(rUserCorrupt.corrupt, true);
		assert.equal(rUserCorrupt.config.execRules.allow.length, 0);
		assert.equal(rUserCorrupt.config.hostBash.deny.length, 1);
		assert.deepEqual(rUserCorrupt.config.protectedPaths, ["secrets"]);
		assert.deepEqual(rUserCorrupt.config.secretMasks, ["*.secret"]);
		assert.deepEqual(rUserCorrupt.config.secretMaskExceptions, []);
		assert.deepEqual(rUserCorrupt.config.readRoots, []);
		assert.deepEqual(rUserCorrupt.config.writeRoots, []);

		// User-scope deletion -> reverts to defaults & clears corrupt state
		rmSync(uPath);
		const rUserDeleted = reloader.check();
		assert.equal(rUserDeleted.changed, true);
		assert.equal(rUserDeleted.corrupt, false);
		assert.equal(rUserDeleted.config.hostBash.deny.length, 0);
		assert.deepEqual(rUserDeleted.config.protectedPaths, []);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("readGrantSuggestion selects existing directories and walks up for missing targets", () => {
	const cwd = makeTempDir("guard-grant-dir-");
	try {
		mkdirSync(join(cwd, "dir"), { recursive: true });
		assert.equal(readGrantSuggestion(join(cwd, "dir"), cwd), join(cwd, "dir").replaceAll("\\", "/"));
		mkdirSync(join(cwd, "exists"), { recursive: true });
		writeFileSync(join(cwd, "exists", "file.txt"), "x");
		const normalizedCwd = cwd.replaceAll("\\", "/");
		assert.equal(readGrantSuggestion(`${cwd}/exists/file.txt`, cwd), `${normalizedCwd}/exists`);
		assert.equal(readGrantSuggestion(`${cwd}/no/such/file.txt`, cwd), normalizedCwd);
		assert.equal(readGrantSuggestion("relative/file.txt", cwd), normalizedCwd);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("addToConfigScope unions with dedupe, never removes, and is idempotent", () => {
	const home = makeTempDir("guard-scope-home-");
	const cwd = makeTempDir("guard-scope-cwd-");
	try {
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(
			join(home, ".pi", "agent", "guard.json"),
			JSON.stringify({ deny: ["bash(rm -rf*)"], allow: ["web_fetch(https://a.example.com/*)"], cycleShortcut: "ctrl+alt+q" }, null, 2),
			"utf8",
		);
		const patch: Partial<GuardConfig> = {
			readRoots: ["/tmp/docs", "/tmp/docs"],
			allow: ["web_fetch(https://b.example.com/*)", "web_fetch(https://a.example.com/*)", "bash(git status*)"],
		};
		const r1 = addToConfigScope("user", patch, { home, cwd });
		assert.ok(r1.path.endsWith(join(".pi", "agent", "guard.json")));
		assert.ok(r1.added > 0);
		const cfg = loadUserConfigRaw(home);
		assert.deepEqual(cfg.readRoots, ["/tmp/docs"]);
		assert.deepEqual(cfg.allow, ["web_fetch(https://a.example.com/*)", "web_fetch(https://b.example.com/*)", "bash(git status*)"]);
		assert.deepEqual(cfg.deny, ["bash(rm -rf*)"]);
		assert.equal(cfg.cycleShortcut, "ctrl+alt+q");
		const r2 = addToConfigScope("user", patch, { home, cwd });
		assert.equal(r2.added, 0);

		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ allow: ["bash(ls *)", "bash(ls *)"], readRoots: ["/r", "/r"] }));
		const dedupeRes = addToConfigScope("project", { allow: ["bash(ls *)"], readRoots: ["/r"] }, { cwd, home });
		assert.equal(dedupeRes.added, 0);
		assert.deepEqual(loadProjectConfigRaw(cwd).allow, ["bash(ls *)"]);
		assert.deepEqual(loadProjectConfigRaw(cwd).readRoots, ["/r"]);

		const rp = addToConfigScope("project", { readRoots: ["/tmp/p"] }, { home, cwd });
		assert.ok(rp.path.endsWith(join(".pi", "guard.local.json")));
		assert.deepEqual(loadProjectConfigRaw(cwd).readRoots, ["/r", "/tmp/p"]);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("webFetchAllowPrefill and mcpPrefillRule format canonical allow prefills", () => {
	assert.equal(webFetchAllowPrefill("https://docs.datadoghq.com/api/?q=1"), "web_fetch(https://docs.datadoghq.com/*)");
	assert.equal(webFetchAllowPrefill("http://internal.example:8080/x"), "web_fetch(http://internal.example:8080/*)");
	assert.equal(webFetchAllowPrefill("not a url"), null);

	assert.equal(mcpPrefillRule("mcp__atlassian__getIssue", {}), "mcp__atlassian__getIssue");
	assert.equal(mcpPrefillRule("mcp", { server: "slack", tool: "read_channel" }), "mcp__slack__read_channel");
	assert.equal(mcpPrefillRule("mcp", { tool: "search" }), "mcp(search)");
	assert.equal(mcpPrefillRule("mcp", {}), "mcp");
});

test("dirWriteAllowed only applies at the solo non-git-directory fallback for write-reversible", () => {
	const cwd = makeTempDir("guard-dir-write-");
	try {
		const target = join(cwd, "note.txt");
		const cfg = mergeConfig({}, {}, cwd);
		// Allowed when dirWriteAllowed returns true on non-git reversible write.
		const allowed = evaluateEffect(
			{ kind: "write-reversible", path: target },
			makeCtx({ cwd, config: cfg, profile: "work", sandbox: false, inGitRepo: false, dirWriteAllowed: () => true }),
		);
		assert.equal(allowed.action, "allow");
		assert.match(allowed.reason, /session directory grant/);

		// Never bypasses write-destructive, protected paths, out-of-root, readonly, deny, or ask.
		assert.equal(
			evaluateEffect(
				{ kind: "write-destructive", path: target },
				makeCtx({ cwd, config: cfg, profile: "work", sandbox: false, inGitRepo: false, dirWriteAllowed: () => true }),
			).action,
			"prompt",
		);
		assert.equal(
			evaluateEffect(
				{ kind: "write-reversible", path: join(cwd, "AGENTS.md") },
				makeCtx({ cwd, config: cfg, profile: "work", sandbox: false, inGitRepo: false, dirWriteAllowed: () => true }),
			).action,
			"prompt",
		);
		assert.equal(
			evaluateEffect(
				{ kind: "write-reversible", path: "/outside/other/file.txt" },
				makeCtx({ cwd, config: cfg, profile: "work", sandbox: false, inGitRepo: false, dirWriteAllowed: () => true }),
			).action,
			"prompt",
		);
		assert.equal(
			evaluateEffect(
				{ kind: "write-reversible", path: target },
				makeCtx({ cwd, config: cfg, profile: "readonly", sandbox: false, inGitRepo: false, dirWriteAllowed: () => true }),
			).action,
			"deny",
		);
		assert.equal(
			evaluateEffect(
				{ kind: "write-reversible", path: target, ruleAction: "ask" },
				makeCtx({ cwd, config: cfg, profile: "work", sandbox: false, inGitRepo: false, dirWriteAllowed: () => true }),
			).action,
			"prompt",
		);
		assert.equal(
			evaluateEffect(
				{ kind: "write-reversible", path: target, ruleAction: "deny" },
				makeCtx({ cwd, config: cfg, profile: "work", sandbox: false, inGitRepo: false, dirWriteAllowed: () => true }),
			).action,
			"deny",
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("secret masks and protected paths match case-insensitively on macOS/Windows", () => {
	assert.equal(nameMatchesPattern(".env", ".ENV", true), true);
	assert.equal(nameMatchesPattern("*.pem", "Server.PEM", true), true);
	assert.equal(isMaskedName(".ENV", undefined, undefined, true), true);
	assert.equal(isMaskedName("ID_RSA", undefined, undefined, true), true);
	assert.equal(isMaskedName("Server.PEM", undefined, undefined, true), true);
	assert.equal(isMaskedName(".ENV.EXAMPLE", undefined, undefined, true), false);

	if (process.platform === "darwin" || process.platform === "win32") {
		const cwd = "/tmp/ws-case";
		const cfg = mergeConfig({}, {}, cwd);
		assert.equal(evaluateEffect({ kind: "secret-read", path: `${cwd}/.ENV` }, makeCtx({ cwd, profile: "yolo", config: cfg })).action, "deny");
		assert.equal(evaluateEffect({ kind: "secret-read", path: `${cwd}/Server.PEM` }, makeCtx({ cwd, profile: "yolo", config: cfg })).action, "deny");
		const isProtected = makeIsProtectedPath(cfg, [cwd]);
		assert.equal(isProtected(`${cwd}/.GIT/hooks/pre-commit`), true);
		assert.equal(isProtected(`${cwd}/.PI/guard.local.json`), true);
		assert.equal(isProtected(`${cwd}/agents.md`), true);
	} else {
		const winRoot = "C:/ws-case";
		const cfg = mergeConfig({}, {}, winRoot);
		const isProtected = makeIsProtectedPath(cfg, [winRoot]);
		assert.equal(isProtected("C:/ws-case/.GIT/hooks/pre-commit"), true);
		assert.equal(isProtected("C:/ws-case/.PI/guard.local.json"), true);
		assert.equal(isProtected("C:/ws-case/agents.md"), true);
	}
});

test("discoverWorkspaceRoots invalidates cache automatically when linked worktrees are added or removed", () => {
	const base = makeTempDir("guard-wt-cache-");
	try {
		const mainDir = join(base, "main");
		const wtDir = join(base, "wt-1");
		mkdirSync(mainDir, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: mainDir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainDir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: mainDir });
		writeFileSync(join(mainDir, "README.md"), "hi\n", "utf8");
		execFileSync("git", ["add", "README.md"], { cwd: mainDir });
		execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: mainDir });

		clearWorkspaceRootsCache();
		const before = discoverWorkspaceRoots(mainDir);
		assert.equal(before.includes(wtDir.replace(/\\/g, "/")), false);

		execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtDir], { cwd: mainDir });
		const realWt = normSlash(realpathSync.native(wtDir));
		const afterAdd = discoverWorkspaceRoots(mainDir);
		assert.ok(afterAdd.includes(realWt), `expected newly added worktree ${realWt} in ${JSON.stringify(afterAdd)} without clearing cache`);

		execFileSync("git", ["worktree", "remove", "-f", wtDir], { cwd: mainDir });
		const afterRemove = discoverWorkspaceRoots(mainDir);
		assert.equal(afterRemove.includes(realWt), false, "removed worktree should drop from cache without calling clearWorkspaceRootsCache()");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("discoverSkillReadRoots extracts, resolves, deduplicates, and filters skill directories", () => {
	const base = makeTempDir("guard-skill-roots-");
	try {
		const skillDir = join(base, "skills", "my-skill");
		const targetDir = join(base, "real-skill-target");
		const symlinkDir = join(base, "skills", "linked-skill");
		const flatSkillsDir = join(base, "flat-skills");
		mkdirSync(skillDir, { recursive: true });
		mkdirSync(targetDir, { recursive: true });
		mkdirSync(flatSkillsDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "# Skill\n", "utf8");
		writeFileSync(join(targetDir, "SKILL.md"), "# Linked Skill\n", "utf8");
		writeFileSync(join(flatSkillsDir, "flat.md"), "# Flat Skill\n", "utf8");
		if (process.platform !== "win32") {
			symlinkSync(targetDir, symlinkDir);
		}

		assert.deepEqual(discoverSkillReadRoots(undefined), []);

		const roots = discoverSkillReadRoots([
			// Non-skill commands ignored
			{ source: "prompt", sourceInfo: { path: join(base, "prompts", "foo.md"), baseDir: join(base, "prompts") } },
			{ source: "extension", sourceInfo: { path: join(base, "ext", "index.ts") } },
			// Minimal or malformed entries ignored
			{ source: "skill", sourceInfo: null },
			{ source: "skill", sourceInfo: {} },
			{ source: "skill", sourceInfo: { path: "" } },
			{ source: "skill", sourceInfo: { path: "<inline:skill>" } },
			// Relative path ignored
			{ source: "skill", sourceInfo: { path: "relative/SKILL.md", baseDir: "relative" } },
			// Broad/sensitive parent dirs rejected (even if a flat skill or baseDir points there)
			{ source: "skill", sourceInfo: { path: "/SKILL.md" } },
			{ source: "skill", sourceInfo: { path: join(homedir(), "flat.md") } },
			{ source: "skill", sourceInfo: { path: join(homedir(), ".pi", "agent", "flat.md") } },
			{ source: "skill", sourceInfo: { path: join(skillDir, "SKILL.md"), baseDir: base } },
			{},
			// Regular skill directory derived from dirname(path)
			{ source: "skill", sourceInfo: { path: join(skillDir, "SKILL.md") } },
			// Duplicate entry (unnormalized path segment)
			{ source: "skill", sourceInfo: { path: join(skillDir, ".", "SKILL.md") } },
			// Flat single-file skill uses dirname(path)
			{ source: "skill", sourceInfo: { path: join(flatSkillsDir, "flat.md") } },
			// Symlinked skill directory includes both lexical and realpath
			...(process.platform !== "win32"
				? [{ source: "skill", sourceInfo: { path: join(symlinkDir, "SKILL.md") } }]
				: []),
		]);

		assert.ok(roots.includes(skillDir));
		assert.ok(roots.includes(flatSkillsDir));
		if (process.platform !== "win32") {
			assert.ok(roots.includes(symlinkDir));
			assert.ok(roots.includes(targetDir));
		}
		// Deduplicated
		assert.equal(new Set(roots).size, roots.length);
		// Ignored non-skill and overly broad paths must not appear
		assert.equal(roots.includes(join(base, "prompts")), false);
		assert.equal(roots.includes(join(base, "ext")), false);
		assert.equal(roots.includes("/"), false);
		assert.equal(roots.includes(homedir()), false);
		assert.equal(roots.includes(join(homedir(), ".pi", "agent")), false);
		assert.equal(roots.includes(base), false);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("skillReadRoots allow reads and read-only bash on skill files while keeping secret masks and sibling paths protected", () => {
	const base = makeTempDir("guard-skill-effects-");
	try {
		const cwd = join(base, "workspace");
		const agentDir = join(base, ".pi", "agent");
		const skillDir = join(agentDir, "skills", "dd-pup");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(skillDir, "references"), { recursive: true });
		mkdirSync(join(skillDir, "scripts"), { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "# dd-pup\n", "utf8");
		writeFileSync(join(skillDir, "references", "guide.md"), "guide\n", "utf8");
		writeFileSync(join(skillDir, "scripts", "run.sh"), "echo ok\n", "utf8");
		writeFileSync(join(skillDir, ".env"), "TOKEN=secret\n", "utf8");
		writeFileSync(join(skillDir, "server.pem"), "KEY\n", "utf8");
		writeFileSync(join(agentDir, "auth.json"), "{}\n", "utf8");
		writeFileSync(join(agentDir, "guard.json"), "{}\n", "utf8");

		const cfg = {
			...mergeConfig({}, {}, cwd),
			skillReadRoots: [skillDir],
		};

		// effectiveReadRoots merges without mutating readRoots
		assert.deepEqual(cfg.readRoots, []);
		assert.deepEqual(effectiveReadRoots(cfg), [skillDir]);
		assert.equal(pathInsideReadRoots(join(skillDir, "SKILL.md"), cfg), true);
		assert.equal(pathInsideReadRoots(join(skillDir, "references", "guide.md"), cfg), true);
		assert.equal(pathInsideReadRoots(join(agentDir, "auth.json"), cfg), false);

		for (const profile of ["work", "readonly"] as const) {
			const ctx = makeCtx({ cwd, config: cfg, profile });
			const policy = { profile, config: cfg, cwd, interactive: true, inherited: false, sandbox: false };

			// Skill files auto-allow
			assert.equal(evaluateEffect({ kind: "read", path: join(skillDir, "SKILL.md") }, ctx).action, "allow");
			assert.equal(evaluateEffect({ kind: "read", path: join(skillDir, "references", "guide.md") }, ctx).action, "allow");
			assert.equal(evaluateEffect({ kind: "read", path: join(skillDir, "scripts", "run.sh") }, ctx).action, "allow");

			// Read-only bash against skill files auto-allows
			const catSkill = decideHostShellCommand(
				{ kind: "host-shell", shell: "host-bash", command: `cat "${join(skillDir, "SKILL.md")}"` },
				policy,
				analyzeSync(`cat "${join(skillDir, "SKILL.md")}"`),
			);
			assert.equal(catSkill.action, "allow");
			const lsRefs = decideHostShellCommand(
				{ kind: "host-shell", shell: "host-bash", command: `ls "${join(skillDir, "references")}"` },
				policy,
				analyzeSync(`ls "${join(skillDir, "references")}"`),
			);
			assert.equal(lsRefs.action, "allow");

			// Secret-masked files inside a skill dir remain hard-denied
			assert.equal(evaluateEffect({ kind: "read", path: join(skillDir, ".env") }, ctx).action, "deny");
			assert.equal(evaluateEffect({ kind: "read", path: join(skillDir, "server.pem") }, ctx).action, "deny");
			const catEnv = decideHostShellCommand(
				{ kind: "host-shell", shell: "host-bash", command: `cat "${join(skillDir, ".env")}"` },
				policy,
				analyzeSync(`cat "${join(skillDir, ".env")}"`),
			);
			assert.equal(catEnv.action, "deny");

			// Sibling non-skill files in .pi/agent still prompt (and bash outside roots denies in readonly)
			assert.equal(evaluateEffect({ kind: "read", path: join(agentDir, "auth.json") }, ctx).action, "prompt");
			assert.equal(evaluateEffect({ kind: "read", path: join(agentDir, "guard.json") }, ctx).action, "prompt");
			const catAuth = decideHostShellCommand(
				{ kind: "host-shell", shell: "host-bash", command: `cat "${join(agentDir, "auth.json")}"` },
				policy,
				analyzeSync(`cat "${join(agentDir, "auth.json")}"`),
			);
			assert.equal(catAuth.action, profile === "readonly" ? "deny" : "prompt");
		}
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("pathAliases keeps lexical path on EPERM/EACCES/ENOENT/ENOTDIR, rethrows unexpected errors, and sensitiveHostPaths avoids flatMap index bug", () => {
	const input = join(tmpdir(), "guard-host-paths-alias-test");
	for (const code of ["EPERM", "EACCES", "ENOENT", "ENOTDIR"]) {
		const aliases = pathAliases(input, () => {
			throw Object.assign(new Error(`mock ${code}`), { code });
		});
		assert.deepEqual(aliases, [resolve(input)]);
	}

	assert.throws(
		() => pathAliases(input, () => {
			throw Object.assign(new Error("io failed"), { code: "EIO" });
		}),
		(err: NodeJS.ErrnoException) => err.code === "EIO",
	);

	const home = mkdtempSync(join(tmpdir(), "guard-sensitive-home-"));
	try {
		const sensitive = sensitiveHostPaths(home);
		assert.ok(sensitive.includes(resolve(join(home, ".ssh"))));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
