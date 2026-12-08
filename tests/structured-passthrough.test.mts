// Must never import extensions/guard/index.ts: tests run in an isolated
// process where Guard has not registered its structured authorizer yet.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fsExtension from "../extensions/fs/index.ts";
import gitReadExtension from "../extensions/git-read/index.ts";
import { executeStructured, structuredAuthorizationHandler } from "../extensions/guard/policy/structured.ts";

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
