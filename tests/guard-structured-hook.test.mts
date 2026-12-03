import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import guard from "../extensions/guard/index.ts";

const adapter = (input: any) => {
	if (!input || typeof input.source !== "string" || typeof input.destination !== "string") throw new Error("bad input");
	return { identity: JSON.stringify(input), effects: [
		{ kind: "local-read" as const, path: input.source, subject: `read:${input.source}` },
		{ kind: "local-write" as const, path: input.destination, subject: `write:${input.destination}` },
	] };
};

async function harness(fn: (h: any) => Promise<void>, selectedAdapter: any = adapter) {
	const home = mkdtempSync(join(tmpdir(), "guard-structured-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "guard-structured-work-"));
	const old = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;
	const handlers: Record<string, Function[]> = {};
	const answers: string[] = [];
	const api = {
		on(name: string, fn: Function) { (handlers[name] ??= []).push(fn); },
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerFlag() {}, appendEntry() {}, sendUserMessage() {},
		getCommands: () => [], getAllTools: () => [], getActiveTools: () => [],
		events: { on() {}, emit() {} },
	};
	guard(api as any, new Map([["test_copy", selectedAdapter]]));
	const ctx: any = {
		cwd, hasUI: true, mode: "rpc", modelRegistry: { getAvailable: () => [], hasConfiguredAuth: () => false, find: () => undefined },
		ui: { notify() {}, setStatus() {}, theme: { fg: (_: string, s: string) => s }, select: async () => answers.shift(), input: async () => undefined },
	};
	try {
		await handlers.session_start[0]({}, ctx);
		await fn({ handlers, ctx, answers, cwd, home, call: (input: unknown) => handlers.tool_call[0]({ toolName: "test_copy", toolCallId: "test", input }, ctx) });
	} finally {
		for (const shutdown of handlers.session_shutdown ?? []) await shutdown({}, ctx);
		if (old === undefined) delete process.env.HOME; else process.env.HOME = old;
		if (oldUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldUserProfile;
		rmSync(home, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true });
	}
}

test("registered hook fails closed on bad input and headless prompts", async () => {
	await harness(async ({ call, ctx, cwd }) => {
		assert.equal((await call({})).block, true);
		ctx.hasUI = false;
		assert.equal((await call({ source: join(cwd, "a"), destination: join(cwd, "b") })).block, true);
	});
});

test("once approval authorizes complete unchanged call without writing config", async () => {
	await harness(async ({ call, answers, cwd }) => {
		answers.push("Allow once");
		assert.equal(await call({ source: join(cwd, "a"), destination: join(cwd, "b") }), undefined);
		assert.throws(() => readFileSync(join(cwd, ".pi", "guard.local.json")));
	});
});

test("a changed call while the approval is open fails closed", async () => {
	await harness(async ({ call, ctx, cwd }) => {
		const input = { source: join(cwd, "a"), destination: join(cwd, "b") };
		ctx.ui.select = async () => { input.destination = join(cwd, "changed"); return "Allow once"; };
		assert.equal((await call(input)).block, true);
	});
});

test("unavailable runtime and cancellation fail closed", async () => {
	await harness(async ({ call, ctx, cwd, handlers }) => {
		const controller = new AbortController();
		ctx.signal = controller.signal;
		ctx.ui.select = async () => { controller.abort(); return "Allow once"; };
		assert.equal((await call({ source: join(cwd, "a"), destination: join(cwd, "b") })).block, true);
		ctx.signal = undefined;
		await handlers.session_shutdown[0]({}, ctx);
		assert.equal((await call({ source: join(cwd, "a"), destination: join(cwd, "b") })).block, true);
	});
});

test("config changes during approval refuse the call", async () => {
	await harness(async ({ call, ctx, cwd }) => {
		ctx.ui.select = async () => {
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ toolRules: { deny: [{ tool: "test_copy" }] } }));
			return "Allow once";
		};
		const blocked = await call({ source: join(cwd, "a"), destination: join(cwd, "b") });
		assert.equal(blocked.block, true);
		assert.match(blocked.reason, /config changed/);
	});
});

test("concurrent configuration edit cancels a reviewed save", async () => {
	await harness(async ({ call, ctx, cwd }) => {
		let stage = 0;
		ctx.ui.select = async () => {
			if (stage++ === 0) return "Save deny (project)";
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ marker: "concurrent" }));
			return "Confirm";
		};
		assert.equal((await call({ source: join(cwd, "a"), destination: join(cwd, "b") })).block, true);
		assert.deepEqual(JSON.parse(readFileSync(join(cwd, ".pi", "guard.local.json"), "utf8")), { marker: "concurrent" });
	});
});

test("exact allow save survives reload and does not cover a different subject", async () => {
	const readAdapter = (input: any) => {
		if (!input || typeof input.path !== "string") throw new Error("bad input");
		return { identity: JSON.stringify(input), effects: [{ kind: "local-read" as const, path: input.path, subject: input.path }] };
	};
	await harness(async ({ call, answers, cwd, handlers, ctx }) => {
		const path = join(cwd, "literal*?");
		answers.push("Save allow (project)", "Confirm");
		assert.equal(await call({ path }), undefined);
		const stored = JSON.parse(readFileSync(join(cwd, ".pi", "guard.local.json"), "utf8"));
		assert.deepEqual(stored.toolRules.allow, [{ tool: "test_copy", subject: path, match: "exact" }]);
		await handlers.session_start[0]({}, ctx);
		answers.push("Deny");
		assert.equal(await call({ path }), undefined);
		assert.deepEqual(answers, ["Deny"]);
		assert.equal((await call({ path: join(cwd, "literalXXX") })).block, true);
	}, readAdapter);
});

test("deny persistence writes exact rules and blocks subsequent call", async () => {
	await harness(async ({ call, answers, cwd }) => {
		const input = { source: join(cwd, "a*"), destination: join(cwd, "b?") };
		answers.push("Save deny (project)", "Confirm");
		assert.equal((await call(input)).block, true);
		const stored = JSON.parse(readFileSync(join(cwd, ".pi", "guard.local.json"), "utf8"));
		assert.deepEqual(stored.toolRules.deny, [
			{ tool: "test_copy", subject: `read:${input.source}`, match: "exact" },
			{ tool: "test_copy", subject: `write:${input.destination}`, match: "exact" },
		]);
		answers.push("Allow once");
		const blocked = await call(input);
		assert.equal(blocked.block, true);
		assert.match(blocked.reason, /tool rule denies/);
		assert.deepEqual(answers, ["Allow once"], "explicit deny must not open a dialog");
	});
});
