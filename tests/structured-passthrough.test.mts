// Must never import extensions/guard/index.ts: tests run in an isolated
// process where Guard has not registered its structured authorizer yet.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import fsExtension from "../extensions/fs/index.ts";
import execExtension from "../extensions/exec/index.ts";
import ghReadExtension from "../extensions/gh-read/index.ts";
import { setApiSpawnOverride } from "../extensions/gh-read/api-spawn.ts";
import gitReadExtension from "../extensions/git-read/index.ts";
import { executeStructured, structuredAuthorizationHandler } from "../extensions/guard/policy/structured.ts";
import { setSpawnOverride } from "../extensions/shared/bounded-spawn.ts";

const AUTHORIZER_KEY = Symbol.for("pi-extensions.guard.structuredAuthorizer.v1");

function makePlainApi() {
	const registered = new Map<string, any>();
	const api = {
		on() {},
		registerTool(def: any) { registered.set(def.name, def); },
		registerCommand() {},
		registerShortcut() {},
		registerFlag() {},
		appendEntry() {},
		sendUserMessage() {},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		events: { on() {}, emit() {} },
	};
	return { api, registered };
}

test("Guard-absent process passes through with grant = null and snapshot isolation", async () => {
	assert.equal((globalThis as Record<symbol, unknown>)[AUTHORIZER_KEY], undefined);
	const noopPi = { events: { emit() {} } };
	const input = { nested: { value: 1 } };
	let sawGrant: unknown = "unset";
	let sawValue = 0;
	const result = await executeStructured(noopPi as any, "fs_list", "id", input, {} as any, undefined, async (snapshot, grant) => {
		input.nested.value = 999;
		sawGrant = grant;
		sawValue = snapshot.nested.value;
		return "ok";
	});
	assert.equal(result, "ok");
	assert.equal(sawGrant, null);
	assert.equal(sawValue, 1);
});

test("fs_list and fs_manage run without Guard while keeping cwd/ancestor/root refusals", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "passthrough-fs-")));
	const { api, registered } = makePlainApi();
	fsExtension(api as any);
	const ctx = { cwd } as any;
	try {
		const mk = await registered.get("fs_manage").execute("1", { action: "mkdir", path: "sub" }, undefined, undefined, ctx);
		assert.equal(mk.isError, undefined);
		const ls = await registered.get("fs_list").execute("2", { action: "ls", path: "." }, undefined, undefined, ctx);
		assert.equal(ls.isError, undefined);
		assert.match(ls.content[0].text, /sub\//);
		const rmCwd = await registered.get("fs_manage").execute("3", { action: "remove", path: "." }, undefined, undefined, ctx);
		assert.equal(rmCwd.isError, true);
		assert.match(rmCwd.content[0].text, /refusing to remove cwd, ancestor, or root/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("git_read and git_write run without Guard while keeping cwd/ancestor/root refusals", async () => {
	const home = mkdtempSync(join(tmpdir(), "passthrough-git-home-"));
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "passthrough-git-work-")));
	const oldGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
	const globalCfg = join(home, ".gitconfig");
	writeFileSync(globalCfg, "[user]\n\tname = Test User\n\temail = test@example.com\n");
	process.env.GIT_CONFIG_GLOBAL = globalCfg;
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
	writeFileSync(join(cwd, "a.txt"), "hello\n");

	const { api, registered } = makePlainApi();
	gitReadExtension(api as any);
	const ctx = { cwd } as any;
	try {
		const status = await registered.get("git_read").execute("1", { subcommand: "status" }, undefined, undefined, ctx);
		assert.equal(status.isError, undefined);
		const staged = await registered.get("git_write").execute("2", { action: "stage", all: true }, undefined, undefined, ctx);
		assert.equal(staged.isError, undefined);
		const wt = await registered.get("git_write").execute("3", { action: "worktree_remove", path: cwd }, undefined, undefined, ctx);
		assert.equal(wt.isError, true);
		assert.match(wt.content[0].text, /refusing to remove current working directory or ancestor/);
	} finally {
		if (oldGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = oldGitConfigGlobal;
		rmSync(cwd, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

test("gh_write runs without Guard while keeping validation and outcome reporting", async () => {
	const { api, registered } = makePlainApi();
	ghReadExtension(api as any);
	const ghWrite = registered.get("gh_write");
	assert.ok(ghWrite, "ghReadExtension must register gh_write");
	const invalid = await ghWrite.execute("1", { action: "pr_comment", repo: "bad", pr: 1, body: "hi" }, undefined, undefined, { cwd: "/tmp" });
	assert.equal(invalid.isError, true);
	assert.equal(invalid.details.outcome, "not_applied");

	setApiSpawnOverride((() => {
		const child = new EventEmitter() as any;
		child.stdin = new PassThrough();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		queueMicrotask(() => {
			child.stdout.emit("data", Buffer.from(`HTTP/1.1 201 Created\r\n\r\n${JSON.stringify({ id: 5, html_url: "https://github.com/o/r/pull/1#issuecomment-5" })}`));
			child.emit("close", 0, null);
		});
		return child;
	}) as never);
	try {
		const ok = await ghWrite.execute("2", { action: "pr_comment", repo: "o/r", pr: 1, body: "hi" }, undefined, undefined, { cwd: "/tmp" });
		assert.equal(ok.isError, undefined);
		assert.equal(ok.details.outcome, "applied");
	} finally {
		setApiSpawnOverride(null);
	}
});

test("exec runs without Guard while keeping escape-hatch validation", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "passthrough-exec-")));
	const { api, registered } = makePlainApi();
	execExtension(api as any);
	const execTool = registered.get("exec");
	assert.ok(execTool, "execExtension must register exec");
	const rejected = await execTool.execute("1", { command: "bash", args: ["-c", "echo hi"] }, undefined, undefined, { cwd });
	assert.equal(rejected.isError, true);
	assert.match(rejected.content[0].text, /use the bash tool/);

	setSpawnOverride((() => {
		const child = new EventEmitter() as any;
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.pid = 12345;
		child.kill = () => true;
		queueMicrotask(() => {
			child.stdout.emit("data", Buffer.from("ok\n", "utf8"));
			child.emit("close", 0, null);
		});
		return child;
	}) as any);
	try {
		const ok = await execTool.execute("2", { command: "git", args: ["status"] }, undefined, undefined, { cwd });
		assert.equal(ok.isError, undefined);
		assert.equal(ok.content[0].text, "ok\n");
	} finally {
		setSpawnOverride(null);
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("once structuredAuthorizationHandler is created, missing delivery fails closed", async () => {
	structuredAuthorizationHandler(async () => { throw new Error("x"); });
	assert.equal((globalThis as Record<symbol, unknown>)[AUTHORIZER_KEY], true);
	let executed = false;
	const noopPi = { events: { emit() {} } };
	await assert.rejects(
		executeStructured(noopPi as any, "fs_list", "id", {}, {} as any, undefined, async () => {
			executed = true;
		}),
		/unavailable/,
	);
	assert.equal(executed, false);
});
