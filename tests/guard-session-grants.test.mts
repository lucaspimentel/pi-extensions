// Focused tests for the memory-only session grant store
// (extensions/guard/session-grants.ts): workspace scope resolution,
// lexical+physical containment, pathWithinScope for non-git dir writes,
// dormant reactivation, deduplication, and all grant categories.
// Run: node --test tests/guard-session-grants.test.mts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	SessionGrantStore,
	pathWithinScope,
	resolveWorkspaceScope,
	scopeContains,
} from "../extensions/guard/session-grants.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

/** Try to create a symlink; symlink creation can fail on unprivileged hosts. */
function trySymlink(target: string, linkPath: string): boolean {
	try {
		fs.symlinkSync(target, linkPath, "dir");
		return true;
	} catch {
		return false;
	}
}

test("resolveWorkspaceScope canonicalizes an existing workspace", () => {
	const dir = makeTempDir("guard-session-scope-");
	const scope = resolveWorkspaceScope(dir);
	assert.ok(scope);
	assert.equal(scope.workspace, dir);
	assert.deepEqual(scope.lexical, [path.resolve(dir)]);
	assert.deepEqual(scope.real, [fs.realpathSync(dir)]);
});

test("resolveWorkspaceScope fails closed for a missing workspace", () => {
	assert.equal(resolveWorkspaceScope(path.join(os.tmpdir(), "guard-session-missing-does-not-exist")), null);
});

test("scopeContains covers the origin and descendants but not parents, siblings, or prefix siblings", () => {
	const parent = makeTempDir("guard-session-parent-");
	const origin = path.join(parent, "origin");
	const descendant = path.join(origin, "sub", "deeper");
	const sibling = path.join(parent, "sibling");
	const prefixSibling = path.join(parent, "origin-two");
	for (const dir of [origin, descendant, sibling, prefixSibling]) fs.mkdirSync(dir, { recursive: true });
	const scope = resolveWorkspaceScope(origin);
	assert.ok(scope);
	assert.equal(scopeContains(scope, origin), true);
	assert.equal(scopeContains(scope, descendant), true);
	assert.equal(scopeContains(scope, parent), false);
	assert.equal(scopeContains(scope, sibling), false);
	assert.equal(scopeContains(scope, prefixSibling), false);
	assert.equal(scopeContains(scope, path.join(os.tmpdir(), "guard-session-nonexistent")), false);
});

test("scopeContains rejects escaping and inbound symlinks", () => {
	const origin = makeTempDir("guard-session-symlink-origin-");
	const outside = makeTempDir("guard-session-symlink-outside-");
	fs.mkdirSync(path.join(outside, "inner"));
	const escape = path.join(origin, "escape");
	if (!trySymlink(outside, escape)) return;
	const scope = resolveWorkspaceScope(origin);
	assert.ok(scope);
	assert.equal(scopeContains(scope, escape), false);
	const inbound = path.join(outside, "inbound");
	if (trySymlink(path.join(origin, "sub"), inbound)) {
		fs.mkdirSync(path.join(origin, "sub"), { recursive: true });
		assert.equal(scopeContains(scope, inbound), false);
	}
});

test("pathWithinScope validates existing and non-existent target paths and rejects escaping symlinks", () => {
	const parent = makeTempDir("guard-session-path-parent-");
	const origin = path.join(parent, "origin");
	const outside = path.join(parent, "outside");
	fs.mkdirSync(path.join(origin, "sub"), { recursive: true });
	fs.mkdirSync(outside, { recursive: true });
	const scope = resolveWorkspaceScope(origin);
	assert.ok(scope);

	assert.equal(pathWithinScope(scope, "new-file.txt", origin), true);
	assert.equal(pathWithinScope(scope, "sub/missing-dir/new-file.txt", origin), true);
	assert.equal(pathWithinScope(scope, "../outside/file.txt", origin), false);
	assert.equal(pathWithinScope(scope, path.join(outside, "file.txt"), origin), false);

	const escape = path.join(origin, "escape");
	if (trySymlink(outside, escape)) {
		assert.equal(pathWithinScope(scope, "escape/new-file.txt", origin), false);
		const broken = path.join(origin, "broken");
		if (trySymlink(path.join(outside, "missing"), broken)) {
			assert.equal(pathWithinScope(scope, "broken", origin), false);
		}
	}
});

test("shell rules activate for origin and descendants, stay dormant elsewhere, and deduplicate", () => {
	const parent = makeTempDir("guard-session-store-parent-");
	const origin = path.join(parent, "origin");
	const descendant = path.join(origin, "nested");
	const other = path.join(parent, "other");
	for (const dir of [origin, descendant, other]) fs.mkdirSync(dir, { recursive: true });
	const store = new SessionGrantStore();
	const scope = resolveWorkspaceScope(origin);
	assert.ok(scope);
	store.addShellRules(scope, ["bash(echo one)", "bash(echo one)", "   "]);
	assert.deepEqual(store.shellRulesFor(origin), ["bash(echo one)"]);
	assert.deepEqual(store.shellRulesFor(descendant), ["bash(echo one)"]);
	assert.deepEqual(store.shellRulesFor(other), []);
	assert.equal(store.listShellRules().length, 1);

	(store.listShellRules()[0].rules as string[]).push("bash(echo injected)");
	assert.deepEqual(store.shellRulesFor(origin), ["bash(echo one)"]);
});

test("exact bash grants match byte-exact commands and stay scoped", () => {
	const parent = makeTempDir("guard-session-exact-");
	const origin = path.join(parent, "origin");
	const sub = path.join(origin, "sub");
	const other = path.join(parent, "other");
	for (const d of [origin, sub, other]) fs.mkdirSync(d, { recursive: true });
	const scope = resolveWorkspaceScope(origin);
	assert.ok(scope);
	const store = new SessionGrantStore();
	store.addExactBash(scope, "echo 'hi' && ls");
	assert.equal(store.hasExactBash(origin, "echo 'hi' && ls"), true);
	assert.equal(store.hasExactBash(sub, "echo 'hi' && ls"), true);
	assert.equal(store.hasExactBash(origin, "echo 'hi' && ls "), false);
	assert.equal(store.hasExactBash(other, "echo 'hi' && ls"), false);
	assert.equal(store.listExactBash().length, 1);
});

test("tool, exec, remote, and dir-write grants store, scope, deduplicate, and reset", () => {
	const parent = makeTempDir("guard-session-all-");
	const origin = path.join(parent, "origin");
	const other = path.join(parent, "other");
	fs.mkdirSync(origin, { recursive: true });
	fs.mkdirSync(other, { recursive: true });
	const scope = resolveWorkspaceScope(origin);
	assert.ok(scope);
	const store = new SessionGrantStore();

	store.addToolRules(scope, [{ tool: "git_write", subject: "commit:x" }, { tool: "git_write", subject: "commit:x" }]);
	assert.equal(store.toolRulesFor(origin).length, 1);
	assert.equal(store.toolRulesFor(other).length, 0);
	assert.equal(store.listToolRules().length, 1);

	store.addExecRules(scope, [{ pattern: "node -v", raw: "exec(node -v)" }, { pattern: "node -v", raw: "exec(node -v)" }]);
	assert.equal(store.execRulesFor(origin).length, 1);
	assert.equal(store.execRulesFor(other).length, 0);
	assert.equal(store.listExecRules().length, 1);

	store.addRemoteRules(scope, "web-fetch", ["web_fetch(example.com)"]);
	store.addRemoteRules(scope, "mcp", ["mcp__slack__post_message"]);
	assert.deepEqual(store.remoteRulesFor(origin, "web-fetch"), ["web_fetch(example.com)"]);
	assert.deepEqual(store.remoteRulesFor(origin, "mcp"), ["mcp__slack__post_message"]);
	assert.deepEqual(store.remoteRulesFor(other, "web-fetch"), []);
	assert.equal(store.listRemoteRules().length, 2);

	store.addDirWrite(scope);
	store.addDirWrite(scope);
	assert.equal(store.listDirWrites().length, 1);
	assert.equal(store.hasDirWrite("file.txt", origin), true);
	assert.equal(store.hasDirWrite(path.join(other, "file.txt"), origin), false);

	store.reset();
	assert.deepEqual(store.listShellRules(), []);
	assert.deepEqual(store.listExactBash(), []);
	assert.deepEqual(store.listToolRules(), []);
	assert.deepEqual(store.listExecRules(), []);
	assert.deepEqual(store.listRemoteRules(), []);
	assert.deepEqual(store.listDirWrites(), []);
});

after(() => {
	for (const dir of tempDirs) {
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
});
