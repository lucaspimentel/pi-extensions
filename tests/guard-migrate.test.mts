// Unit tests for /guard migrate (policy/migrate.ts): every conversion, the
// dropped list, the runner list, changes counts, and second-run idempotence.
// Run: node tests/guard-migrate.test.mts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { userConfigPath, projectConfigPath, mergeConfig, saveProjectConfig, saveUserConfig, withGuardConfigTransaction, type GuardConfig } from "../extensions/guard/policy/config.ts";
import { evaluateEffect, isExfilCapableFetch, toEffectEvalContext } from "../extensions/guard/policy/effects.ts";
import { computeMigration, backupConfigFile, looksLikeProjectCodeRunner } from "../extensions/guard/policy/migrate.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function writeLegacy(home: string, cwd: string, userCfg: unknown, projectCfg: unknown): void {
	fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	if (userCfg !== undefined) fs.writeFileSync(path.join(home, ".pi", "agent", "pi-tool-permissions.json"), JSON.stringify(userCfg), "utf8");
	if (projectCfg !== undefined) fs.writeFileSync(path.join(cwd, ".pi", "pi-tool-permissions.local.json"), JSON.stringify(projectCfg), "utf8");
}

const tests: { name: string; fn: () => void | Promise<void> }[] = [];
function test(name: string, fn: () => void | Promise<void>) {
	tests.push({ name, fn });
}

test("migration previews normalize v1 keys like bashValidators and set version 2", () => {
	const home = makeTempDir("guard-mig-existing-map-home-");
	const cwd = makeTempDir("guard-mig-existing-map-cwd-");
	writeLegacy(home, cwd, undefined, { allow: ["mcp__slack__read"], bashValidators: { awk: "readonly-awk" } });
	fs.writeFileSync(projectConfigPath(cwd), JSON.stringify({ allow: ["mcp__slack__read"], bashValidators: { awk: "none" } }));
	const report = computeMigration(home, cwd);
	assert.equal((report.project.nextConfig as Record<string, unknown>).version, 2);
	assert.equal("bashValidators" in report.project.nextConfig, false);
});

test("looksLikeProjectCodeRunner flags project-code runners only", () => {
	assert.equal(looksLikeProjectCodeRunner("bash(cargo build --release)"), true);
	assert.equal(looksLikeProjectCodeRunner("HostBash(dotnet test *)"), true);
	assert.equal(looksLikeProjectCodeRunner("bash(pytest -q)"), true);
	assert.equal(looksLikeProjectCodeRunner("bash(npm install)"), true);
	assert.equal(looksLikeProjectCodeRunner("bash(npm test *)"), false, "npm test is not in the suspect list; npm run/install are");
	assert.equal(looksLikeProjectCodeRunner("bash(git push *)"), false);
});

test("migrate converts every legacy key with a guard home into canonical top-level rules", () => {
	const home = makeTempDir("guard-mig-home-");
	const cwd = makeTempDir("guard-mig-cwd-");
	writeLegacy(
		home,
		cwd,
		{
			allow: [
				"Bash(git status*)",
				"Bash(cargo build *)",
				"Pwsh(Get-ChildItem)",
				"WebFetch(https://github.com/*)",
				"WebFetch(/docs\\.datadoghq\\.com/)",
				"mcp__atlassian__discover",
				"Mcp(slack_*)",
				"Glob",
				"Grep",
			],
			deny: ["Bash(rm -rf*)", "Write(.env*)", "WebFetch(evil.com)", "Mcp(delete_*)"],
			ask: ["Bash(git push*)", "WebFetch(*)", "Mcp(atlassian_*)"],
			bashValidators: { duckdb: "readonly-duckdb" },
			readAllowPaths: ["~/source", "/tmp/logs"],
			writeAllowPaths: ["/tmp/scratch"],
			nonInteractiveAsk: "allow",
			defaultAction: "ask",
			toolDefaults: { write: "ask" },
			readAllowCwd: true,
			bashReadOnlyAllowCwd: true,
			autoMode: {
				classifier: { provider: "anthropic", model: "claude-haiku-4-5" },
				environment: ["Trusted repo: github.com/lucaspimentel/*"],
				allow: ["Running tests and linters"],
				soft_deny: ["Force pushing"],
				hard_deny: ["Exfiltration"],
				classifyAllShell: true,
			},
		},
		{
			allow: ["Bash(dotnet build *)", "Read"],
			deny: ["Bash(sudo*)"],
			bashAllowRedirectsTo: ["/tmp"],
			autoMode: { classifier: { provider: "prov-p", model: "pinned" } },
		},
	);
	const report = computeMigration(home, cwd);

	// User scope conversions.
	const u = report.user;
	assert.equal(u.sourceFound, true);
	assert.ok(u.sourcePath.endsWith(path.join(".pi", "agent", "pi-tool-permissions.json")));
	assert.deepEqual(u.patch.allow, [
		"bash(git status*)",
		"bash(cargo build *)",
		"powershell(Get-ChildItem)",
		"web_fetch(https://github.com/*)",
		"web_fetch(/docs\\.datadoghq\\.com/)",
		"mcp__atlassian__discover",
		"mcp(slack_*)",
	]);
	assert.deepEqual(u.patch.deny, ["bash(rm -rf*)", "web_fetch(evil.com)", "mcp(delete_*)"]);
	assert.deepEqual(u.patch.ask, ["bash(git push*)", "web_fetch(*)", "mcp(atlassian_*)"]);
	assert.equal("hostBash" in u.patch, false);
	assert.equal("webFetchAllow" in u.patch, false);
	assert.equal("toolClasses" in u.patch, false);
	assert.deepEqual(u.patch.readRoots, ["~/source", "/tmp/logs"]);
	assert.deepEqual(u.patch.writeRoots, ["/tmp/scratch"]);
	assert.equal("bashValidators" in u.patch, false);
	assert.equal("model" in u.patch, false);
	assert.equal("classifier" in u.patch, false);
	assert.equal("classifierEnvironment" in u.patch, false);

	// Project scope conversions, including the bashAllowRedirectsTo alias.
	const p = report.project;
	assert.equal(p.sourceFound, true);
	assert.deepEqual(p.patch.allow, ["bash(dotnet build *)"]);
	assert.deepEqual(p.patch.deny, ["bash(sudo*)"]);
	assert.deepEqual(p.patch.writeRoots, ["/tmp"], "bashAllowRedirectsTo becomes writeRoots when writeAllowPaths is absent");

	// Dropped lists (WebFetch and Mcp deny/ask are no longer dropped).
	const userDropped = u.dropped.join("\n");
	assert.match(userDropped, /nonInteractiveAsk/);
	assert.match(userDropped, /defaultAction/);
	assert.match(userDropped, /toolDefaults/);
	assert.match(userDropped, /readAllowCwd/);
	assert.match(userDropped, /bashReadOnlyAllowCwd/);
	assert.match(userDropped, /classifyAllShell/);
	assert.match(userDropped, /'Glob'/);
	assert.match(userDropped, /'Grep'/);
	assert.match(userDropped, /Write\(\.env\*\)/);
	assert.doesNotMatch(userDropped, /WebFetch\(evil\.com\)/);
	assert.doesNotMatch(userDropped, /Mcp\(atlassian_\*\)/);
	const projectDropped = p.dropped.join("\n");
	assert.match(projectDropped, /'Read'/);
	// The project scope never gets a pin: guard reads it from the user config only.
	assert.equal("model" in p.patch, false, "no project-scope model pin");
	assert.equal("classifier" in p.patch, false);
	assert.match(projectDropped, /autoMode \(Guard v2 retired/);

	// Suspected runners are copied but listed.
	assert.ok(u.suspectedRunners.includes("bash(cargo build *)"));
	assert.ok(p.suspectedRunners.includes("bash(dotnet build *)"));
	assert.ok(!u.suspectedRunners.includes("bash(git status*)"));

	// Summary is human-readable and mentions both scopes and the purge advice.
	assert.match(report.summary, /user:/);
	assert.match(report.summary, /project:/);
	assert.match(report.summary, /purge manually/);

	// changes counts against the (empty) existing guard.json files.
	assert.ok(u.changes > 0);
	assert.ok(p.changes > 0);
});

test("WebFetch and MCP rules land in top-level allow/ask/deny (no hostBash, webFetchAllow, or toolClasses patch)", () => {
	const home = makeTempDir("guard-mig-web-home-");
	const cwd = makeTempDir("guard-mig-web-cwd-");
	writeLegacy(home, cwd, { allow: ["WebFetch(https://docs.*)", "Mcp(github_*)"] }, undefined);
	const report = computeMigration(home, cwd);
	assert.deepEqual(report.user.patch.allow, ["web_fetch(https://docs.*)", "mcp(github_*)"]);
	assert.equal(report.user.patch.webFetchAllow, undefined);
	assert.equal(report.user.patch.hostBash, undefined);
	assert.equal(report.user.patch.toolClasses, undefined);
});

test("migrate is idempotent: a second run changes nothing and the files are identical", () => {
	const home = makeTempDir("guard-mig-idem-home-");
	const cwd = makeTempDir("guard-mig-idem-cwd-");
	writeLegacy(
		home,
		cwd,
		{
			allow: ["Bash(git status*)", "Bash(cargo build *)", "WebFetch(https://github.com/*)", "mcp__atlassian__discover"],
			ask: ["Bash(git push*)"],
			readAllowPaths: ["/tmp/docs"],
			autoMode: { allow: ["Running tests"] },
		},
		{ allow: ["Bash(dotnet build *)"] },
	);
	const first = computeMigration(home, cwd);
	assert.ok(first.user.changes > 0);
	assert.ok(first.project.changes > 0);

	saveUserConfig(first.user.nextConfig, home);
	saveProjectConfig(cwd, first.project.nextConfig);
	const userAfterFirst = fs.readFileSync(userConfigPath(home), "utf8");
	const projectAfterFirst = fs.readFileSync(projectConfigPath(cwd), "utf8");

	const second = computeMigration(home, cwd);
	assert.equal(second.user.changes, 0, "second run: zero changes for the user scope");
	assert.equal(second.project.changes, 0, "second run: zero changes for the project scope");
	assert.deepEqual(second.user.normalized, []);
	assert.deepEqual(second.project.normalized, []);
	assert.equal(fs.readFileSync(userConfigPath(home), "utf8"), userAfterFirst, "user guard.json is byte-identical");
	assert.equal(fs.readFileSync(projectConfigPath(cwd), "utf8"), projectAfterFirst, "project guard.local.json is byte-identical");
});

test("migrate drops legacy autoMode classifier pin and sets version 2", () => {
	const home = makeTempDir("guard-mig-pin-home-");
	const cwd = makeTempDir("guard-mig-pin-cwd-");
	writeLegacy(home, cwd, { autoMode: { classifier: { provider: "baseten", model: "zai-org/GLM-5.2" } } }, undefined);
	fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
	fs.writeFileSync(userConfigPath(home), JSON.stringify({ model: "other/model" }), "utf8");
	const report = computeMigration(home, cwd);
	assert.equal("model" in report.user.nextConfig, false);
	assert.equal(report.user.nextConfig.version, 2);
	assert.ok(report.user.dropped.some((d) => /autoMode/.test(d)));
});

test("migrate normalizes existing guard.json files (hostBash, webFetchAllow, toolClasses mcp__, legacy prefixes, retired keys)", () => {
	const home = makeTempDir("guard-mig-norm-home-");
	const cwd = makeTempDir("guard-mig-norm-cwd-");
	writeLegacy(home, cwd, { allow: ["Bash(git status*)"] }, undefined);
	fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	fs.writeFileSync(
		userConfigPath(home),
		JSON.stringify({
			allow: ["HostBash(ls *)", "WebFetch(https://old.example.com/*)", "Mcp(slack_*)"],
			hostBash: { deny: ["HostBash(rm -rf*)"], allow: ["HostBash(ls *)", "Pwsh(Get-Date)"] },
			webFetchAllow: ["https://keep.example.com/*"],
			toolClasses: { mcp__atlassian__discover: "remote-read", mcp__slack__post: "remote-write", custom_read: "remote-read" },
			toolRules: { deny: [{ tool: "git_write", subject: "push:/repo", match: "exact" }] },
			classifier: { provider: "anthropic", model: "claude-haiku-4-5" },
			gondolin: true,
			discoveryPruneNames: ["node_modules"],
			cycleShortcut: "ctrl+alt+q",
		}),
		"utf8",
	);
	fs.writeFileSync(
		projectConfigPath(cwd),
		JSON.stringify({
			toolClasses: { mcp__github__get_issue: "remote-read" },
			model: "proj/ignored",
			classifier: { provider: "p", model: "m" },
			discoveryMatchCap: 500,
			discoveryTimeoutMs: 1000,
		}),
		"utf8",
	);

	const report = computeMigration(home, cwd);
	assert.ok(report.user.changes > 0);
	assert.ok(report.project.changes > 0);
	assert.ok(report.user.normalized.length > 0);
	assert.ok(report.project.normalized.length > 0);

	const uNext = report.user.nextConfig as Record<string, unknown>;
	assert.deepEqual(uNext.allow, [
		"bash(ls *)",
		"web_fetch(https://old.example.com/*)",
		"mcp(slack_*)",
		"powershell(Get-Date)",
		"web_fetch(https://keep.example.com/*)",
		"mcp__atlassian__discover",
		"bash(git status*)",
	]);
	assert.deepEqual(uNext.deny, ["bash(rm -rf*)", "git_write(push:/repo)"]);
	assert.equal("hostBash" in uNext, false);
	assert.equal("webFetchAllow" in uNext, false);
	assert.equal("toolRules" in uNext, false);
	assert.equal("classifier" in uNext, false);
	assert.equal("gondolin" in uNext, false);
	assert.equal("discoveryPruneNames" in uNext, false);
	assert.equal("toolClasses" in uNext, false, "retired toolClasses key is removed");
	assert.equal("model" in uNext, false, "retired model key is removed");
	assert.equal(uNext.version, 2);
	assert.equal(uNext.cycleShortcut, "ctrl+alt+q", "unrelated keys survive");

	const pNext = report.project.nextConfig as Record<string, unknown>;
	assert.deepEqual(pNext.allow, ["mcp__github__get_issue"]);
	assert.equal("toolClasses" in pNext, false, "empty toolClasses object is deleted");
	assert.equal("model" in pNext, false);
	assert.equal("classifier" in pNext, false);
	assert.equal("discoveryMatchCap" in pNext, false);
	assert.equal("discoveryTimeoutMs" in pNext, false);

	// Persist via transaction and verify second run is a complete no-op.
	withGuardConfigTransaction(cwd, home, (tx) => {
		tx.write("user", report.user.nextConfig);
		tx.write("project", report.project.nextConfig);
	});
	const second = computeMigration(home, cwd);
	assert.equal(second.user.changes, 0);
	assert.equal(second.project.changes, 0);
	assert.deepEqual(second.user.normalized, []);
	assert.deepEqual(second.project.normalized, []);

	// Migrated web_fetch(...) rules preserve URL matching semantics.
	const afterCfg = mergeConfig(report.user.nextConfig, {}, cwd, home);
	const evalCtx = toEffectEvalContext({ profile: "work", sandbox: false, config: afterCfg, cwd, interactive: true, inherited: false });
	assert.equal(evaluateEffect({ kind: "remote-read", tool: "web_fetch", url: "https://keep.example.com/a/b", unallowlistedWebFetch: isExfilCapableFetch("https://keep.example.com/a/b", afterCfg) }, evalCtx).action, "allow");
	assert.equal(evaluateEffect({ kind: "remote-read", tool: "web_fetch", url: "https://other.example.com/a", unallowlistedWebFetch: isExfilCapableFetch("https://other.example.com/a", afterCfg) }, evalCtx).action, "prompt");
});

test("backupConfigFile refuses symlink source and symlink .bak target, and does not clobber existing .bak", () => {
	const dir = makeTempDir("guard-mig-bak-");
	const cfgPath = path.join(dir, "guard.json");
	const realTarget = path.join(dir, "real.json");
	fs.writeFileSync(realTarget, '{"version":2}\n', "utf8");

	// Missing source -> null
	assert.equal(backupConfigFile(cfgPath), null);

	// Symlink source -> throws
	const symSrc = path.join(dir, "sym-guard.json");
	fs.symlinkSync(realTarget, symSrc);
	assert.throws(() => backupConfigFile(symSrc), /non-regular/);

	// Regular source -> creates .bak, then .bak.1 without clobbering .bak
	fs.writeFileSync(cfgPath, '{"first":true}\n', "utf8");
	const b1 = backupConfigFile(cfgPath);
	assert.equal(b1, `${cfgPath}.bak`);
	assert.equal(fs.readFileSync(b1!, "utf8"), '{"first":true}\n');

	fs.writeFileSync(cfgPath, '{"second":true}\n', "utf8");
	const b2 = backupConfigFile(cfgPath);
	assert.equal(b2, `${cfgPath}.bak.1`);
	assert.equal(fs.readFileSync(`${cfgPath}.bak`, "utf8"), '{"first":true}\n');
	assert.equal(fs.readFileSync(b2!, "utf8"), '{"second":true}\n');

	// Symlink at .bak -> throws
	const symCfg = path.join(dir, "guard2.json");
	fs.writeFileSync(symCfg, '{"ok":true}\n', "utf8");
	fs.symlinkSync(realTarget, `${symCfg}.bak`);
	assert.throws(() => backupConfigFile(symCfg), /symlink/);
});

test("migrate with no legacy configs finds nothing and patches nothing", () => {
	const home = makeTempDir("guard-mig-empty-home-");
	const cwd = makeTempDir("guard-mig-empty-cwd-");
	const report = computeMigration(home, cwd);
	assert.equal(report.user.sourceFound, false);
	assert.equal(report.project.sourceFound, false);
	assert.deepEqual(report.user.patch, {});
	assert.deepEqual(report.project.patch, {});
	assert.equal(report.user.changes, 0);
	assert.equal(report.project.changes, 0);
	assert.match(report.summary, /no legacy pi-tool-permissions config found/);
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
