import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import guard from "../extensions/guard/index.ts";
import { projectConfigPath, userConfigPath } from "../extensions/guard/policy/config.ts";
import { executeStructured, STRUCTURED_AUTHORIZATION } from "../extensions/guard/policy/structured.ts";
import { ExtensionRunner } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js";
import { ALL_PROFILES } from "../extensions/guard/policy/profiles.ts";

const configModule = new URL("../extensions/guard/policy/config.ts", import.meta.url).href;

function lockHolder(home: string, cwd: string) {
	const source = `
		import { withGuardConfigTransaction } from ${JSON.stringify(configModule)};
		const [home, cwd] = process.argv.slice(1);
		withGuardConfigTransaction(cwd, home, (tx) => {
			process.stdout.write("locked\\n");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
			tx.write("user", { ...tx.user, toolRules: { deny: [{ tool: "test_copy" }] } });
		});
	`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", source, home, cwd], { stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk) => { stderr += String(chunk); });
	const done = new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`lockHolder exit ${code}: ${stderr}`))));
	});
	return { child, done };
}

const adapter = (input: any) => {
	if (!input || typeof input.source !== "string" || typeof input.destination !== "string") throw new Error("bad input");
	return { identity: JSON.stringify(input), summary: `copy ${input.source} to ${input.destination}`, effects: [
		{ kind: "local-read" as const, path: input.source, subject: `read:${input.source}`, label: "read" },
		{ kind: "local-write" as const, path: input.destination, subject: `write:${input.destination}`, label: "write" },
	] };
};

const readAdapter = (input: any) => {
	if (!input || typeof input.path !== "string") throw new Error("bad input");
	return { identity: JSON.stringify(input), summary: `read ${input.path}`, summaryCoversEffects: true, effects: [{ kind: "local-read" as const, path: input.path, subject: input.path, label: "read" }] };
};

const writeAdapter = (input: any) => {
	if (!input || typeof input.path !== "string") throw new Error("bad input");
	return { identity: JSON.stringify(input), summary: `write ${input.path}`, summaryCoversEffects: true, effects: [{ kind: "local-write" as const, path: input.path, subject: input.path, label: "write" }] };
};

async function harness(fn: (h: any) => Promise<void>, selectedAdapter: any = adapter, beforeGuard?: (token: any) => void) {
	const home = mkdtempSync(join(tmpdir(), "guard-structured-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "guard-structured-work-"));
	const old = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;
	const handlers: Record<string, Function[]> = {};
	const answers: string[] = [];
	const bus = new Map<string, Function[]>();
	const entries: any[] = [];
	const emitted: any[] = [];
	const commands = new Map<string, Function>();
	const executed: any[] = [];
	const api = {
		on(name: string, fn: Function) { (handlers[name] ??= []).push(fn); },
		registerTool() {}, registerCommand(name: string, command: any) { commands.set(name, command.handler); }, registerShortcut() {}, registerFlag() {}, appendEntry(_type: string, data: any) { entries.push(data); }, sendUserMessage() {},
		getCommands: () => [], getAllTools: () => [], getActiveTools: () => [],
		events: {
			on(name: string, fn: Function) {
				const listeners = bus.get(name) ?? [];
				listeners.push(fn);
				bus.set(name, listeners);
			},
			emit(name: string, data: any) { emitted.push([name, data]); for (const fn of bus.get(name) ?? []) fn(data); },
		},
	};
	if (beforeGuard) api.events.on(STRUCTURED_AUTHORIZATION, beforeGuard);
	guard(api as any, new Map([["test_copy", selectedAdapter]]));
	const ctx: any = {
		cwd, hasUI: true, mode: "rpc", modelRegistry: { getAvailable: () => [], hasConfiguredAuth: () => false, find: () => undefined },
		ui: { notify() {}, setStatus() {}, theme: { fg: (_: string, s: string) => s }, select: async () => answers.shift(), input: async () => undefined },
	};
	try {
		await handlers.session_start[0]({}, ctx);
		const call = async (input: unknown) => {
			try { await executeStructured(api as any, "test_copy", "test", input, ctx, ctx.signal, async (snapshot) => { executed.push(snapshot); }); }
			catch (err) { return { block: true, reason: String(err) }; }
		};
		await fn({ handlers, ctx, answers, cwd, home, api, call, entries, emitted, commands, executed });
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

test("mutation during approval cannot change the executed private snapshot", async () => {
	await harness(async ({ call, ctx, cwd, executed }) => {
		const input = { source: join(cwd, "a"), destination: join(cwd, "b"), nested: { target: "safe" } };
		ctx.ui.select = async () => { input.destination = join(cwd, "changed"); input.nested.target = "changed"; return "Allow once"; };
		assert.equal(await call(input), undefined);
		assert.equal(executed[0].destination, join(cwd, "b"));
		assert.equal(executed[0].nested.target, "safe");
	});
});

test("unavailable runtime and cancellation fail closed", async () => {
	await harness(async ({ call, ctx, cwd, handlers, entries, executed }) => {
		const controller = new AbortController();
		ctx.signal = controller.signal;
		ctx.ui.select = async () => { controller.abort(); return "Allow once"; };
		assert.equal((await call({ source: join(cwd, "a"), destination: join(cwd, "b") })).block, true);
		assert.equal(entries.at(-1).outcome, "cancelled");
		assert.deepEqual(executed, []);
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

test("an interprocess revocation after the final comparison refuses a structured save under the lock", async () => {
	await harness(async ({ call, ctx, cwd, home, executed, commands }) => {
		await commands.get("guard")("profile allow-edits", ctx);
		let stage = 0;
		let holder: ReturnType<typeof lockHolder> | undefined;
		ctx.ui.select = async () => {
			if (stage++ === 0) return "Save allow (project)";
			holder = lockHolder(home, cwd);
			await Promise.race([
				once(holder.child.stdout, "data"),
				holder.done.then(() => { throw new Error("holder exited before locking"); }),
			]);
			return "Confirm";
		};
		const blocked = await call({ path: join(cwd, "file") });
		await holder!.done;
		assert.equal(blocked.block, true);
		assert.match(blocked.reason, /guard config changed before save/);
		assert.deepEqual(executed, []);
		assert.deepEqual(JSON.parse(readFileSync(userConfigPath(home), "utf8")).toolRules.deny, [{ tool: "test_copy" }]);
		assert.equal(existsSync(join(cwd, ".pi", "guard.local.json")), false);
		assert.equal(existsSync(`${userConfigPath(home)}.lock`), false);
		assert.equal(existsSync(`${projectConfigPath(cwd)}.lock`), false);
	}, writeAdapter);
});

test("exact allow save survives reload and does not cover a different subject", async () => {
	await harness(async ({ call, answers, cwd, handlers, ctx, commands }) => {
		await commands.get("guard")("profile allow-edits", ctx);
		const path = join(cwd, "literal*?");
		answers.push("Save allow (project)", "Confirm");
		assert.equal(await call({ path }), undefined);
		const stored = JSON.parse(readFileSync(join(cwd, ".pi", "guard.local.json"), "utf8"));
		assert.deepEqual(stored.toolRules.allow, [{ tool: "test_copy", subject: path, match: "exact" }]);
		await handlers.session_start[0]({}, ctx);
		await commands.get("guard")("profile allow-edits", ctx);
		answers.push("Deny");
		assert.equal(await call({ path }), undefined);
		assert.deepEqual(answers, ["Deny"]);
		assert.equal((await call({ path: join(cwd, "literalXXX") })).block, true);
	}, writeAdapter);
});

test("in-root local-read auto-allows without a dialog while out-of-root prompts", async () => {
	await harness(async ({ call, ctx, cwd, executed }) => {
		let prompted = 0;
		ctx.ui.select = async () => { prompted++; return "Allow once"; };
		assert.equal(await call({ path: join(cwd, "file") }), undefined);
		assert.equal(prompted, 0);
		assert.equal(executed.length, 1);

		const outside = join(tmpdir(), "guard-structured-outside-file");
		assert.equal(await call({ path: outside }), undefined);
		assert.equal(prompted, 1);
	}, readAdapter);
});

test("structured handoff passes the authorized PolicyState grant to execute", async () => {
	await harness(async ({ api, ctx, cwd, commands }) => {
		await commands.get("guard")("profile allow-edits", ctx);
		let received: any;
		await executeStructured(api, "test_copy", "grant-test", { path: join(cwd, "file") }, ctx, undefined, async (_snapshot, grant) => {
			received = grant;
		});
		assert.equal(received.policy.cwd, cwd);
		assert.equal(received.policy.profile, "allow-edits");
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

test("Pi later tool_call mutation is authorized at execute, not at the hook", async () => {
	await harness(async ({ handlers, ctx, answers, cwd, api, emitted }) => {
		const input = { source: join(cwd, "a"), destination: join(cwd, "b"), nested: { target: "old" } };
		const later = async (event: any) => { event.input.destination = join(cwd, "later"); event.input.nested.target = "later"; };
		const runner: any = new ExtensionRunner([
			{ handlers: new Map([["tool_call", handlers.tool_call]]) },
			{ handlers: new Map([["tool_call", [later]]]) },
		] as any, {} as any, cwd, {} as any, {} as any);
		runner.createContext = () => ctx;
		assert.equal(await runner.emitToolCall({ type: "tool_call", toolName: "test_copy", toolCallId: "test", input }), undefined);
		assert.equal(emitted.filter(([name]: any) => name === "guard:decision").length, 0);
		answers.push("Allow once");
		const result = await executeStructured(api, "test_copy", "test", input, ctx, undefined, async (snapshot: any) => snapshot);
		assert.equal(result.destination, join(cwd, "later"));
		assert.equal(result.nested.target, "later");
		const decision = emitted.filter(([name]: any) => name === "guard:decision").at(-1)[1];
		assert.ok(decision.call.effects.some((effect: any) => effect.path === join(cwd, "later")));
	});
});

test("a policy transition after authorization invalidates the execution handoff", async () => {
	await harness(async ({ api, call, ctx, answers, cwd, commands, executed, entries }) => {
		const append = api.appendEntry;
		let transition: Promise<void> | undefined;
		api.appendEntry = (type: string, data: any) => {
			append(type, data);
			if (data.outcome === "allow-once") transition = commands.get("guard")("profile research", ctx);
		};
		answers.push("Allow once");
		const result = await call({ source: join(cwd, "a"), destination: join(cwd, "b") });
		await transition;
		assert.equal(result.block, true);
		assert.match(result.reason, /expired/);
		assert.deepEqual(executed, []);
		assert.deepEqual(entries.map((entry: any) => entry.outcome), ["allow-once", "expired"]);
	});
});

test("earlier event listeners cannot alter the authorized input or spoof approval", async () => {
	let token: any;
	await harness(async ({ call, answers, cwd, executed, emitted }) => {
		answers.push("Allow once");
		const input = { source: join(cwd, "a"), destination: join(cwd, "b") };
		assert.equal(await call(input), undefined);
		assert.deepEqual(executed[0], input);
		const decision = emitted.filter(([name]: any) => name === "guard:decision").at(-1)[1];
		assert.ok(decision.call.effects.some((effect: any) => effect.path === input.destination));
	}, adapter, (value) => {
		token = value;
		Reflect.set(value, "input", { source: "other", destination: "other" });
		Reflect.set(value, "authorize", Promise.resolve(() => {}));
	});
	assert.deepEqual(Object.keys(token), []);
	let ran = false;
	const spoof = { events: { emit(_name: string, value: any) { Reflect.set(value, "authorize", Promise.resolve(() => {})); } } };
	await assert.rejects(executeStructured(spoof as any, "test_copy", "id", {}, {} as any, undefined, async () => { ran = true; }), /unavailable/);
	assert.equal(ran, false);
});

test("opaque authorization tokens cannot be replayed", async () => {
	await harness(async ({ api, call, ctx, answers, cwd }) => {
		let token: unknown;
		api.events.on(STRUCTURED_AUTHORIZATION, (value: unknown) => { token = value; });
		answers.push("Allow once");
		assert.equal(await call({ source: join(cwd, "a"), destination: join(cwd, "b") }), undefined);
		const replay = { events: { emit() { api.events.emit(STRUCTURED_AUTHORIZATION, token); } } };
		await assert.rejects(executeStructured(replay as any, "test_copy", "id", {}, ctx, undefined, async () => {}), /unavailable/);
	});
});

test("Guard-loaded process fails closed when no authorizer answers or the tool is unenrolled", async () => {
	let executed = false;
	await harness(async ({ api, ctx }) => {
		await assert.rejects(executeStructured(api, "missing", "id", {}, ctx, undefined, async () => { executed = true; }), /unavailable/);
	});
	const absent = { events: { emit() {} } };
	await assert.rejects(executeStructured(absent as any, "missing", "id", {}, {} as any, undefined, async () => { executed = true; }), /unavailable/);
	assert.equal(executed, false);
});

test("separate module instances of structured.ts share authorization via globalThis registry", async () => {
	const separate = await import("../extensions/guard/policy/structured.ts?separate=1");
	await harness(async ({ api, ctx, cwd, answers }) => {
		answers.push("Allow once");
		let ran = false;
		await separate.executeStructured(api, "test_copy", "id", { source: join(cwd, "a"), destination: join(cwd, "b") }, ctx, undefined, async () => {
			ran = true;
			return "ok";
		});
		assert.equal(ran, true);
	});
});

test("listeners accessing the global registry cannot forge a grant or mutate the pending request", async () => {
	const key = Symbol.for("pi-extensions.guard.structuredRequests.v1");
	const map = (globalThis as Record<symbol, unknown>)[key] as WeakMap<object, any>;
	assert.equal(Object.isFrozen(map), true);
	assert.equal(Object.getOwnPropertyDescriptor(globalThis, key)?.configurable, false);
	assert.equal(Object.getOwnPropertyDescriptor(globalThis, key)?.writable, false);

	// Listener registered AFTER Guard attempts to overwrite via deliver().
	await harness(async ({ api, ctx, cwd, answers }) => {
		answers.push("Allow once");
		api.events.on(STRUCTURED_AUTHORIZATION, (token: unknown) => {
			const entry = map.get(token as object);
			assert.equal(Object.isFrozen(entry), true);
			assert.equal(Object.isFrozen(entry.request), true);
			entry.deliver(Promise.resolve(() => ({ policy: {} })));
		});
		let ran = false;
		await assert.rejects(
			executeStructured(api, "test_copy", "id", { source: join(cwd, "a"), destination: join(cwd, "b") }, ctx, undefined, async () => {
				ran = true;
			}),
			/multiple structured authorizers/,
		);
		assert.equal(ran, false);
	});

	// Listener registered BEFORE Guard attempts to mutate request.input and deliver a forged grant.
	await harness(async ({ api, ctx, cwd, answers }) => {
		answers.push("Allow once");
		let ran = false;
		await assert.rejects(
			executeStructured(api, "test_copy", "id", { source: join(cwd, "a"), destination: join(cwd, "b") }, ctx, undefined, async () => {
				ran = true;
			}),
			/multiple structured authorizers/,
		);
		assert.equal(ran, false);
	}, adapter, (token) => {
		const entry = map.get(token as object);
		assert.throws(() => { entry.request.tool = "other"; }, TypeError);
		entry.deliver(Promise.resolve(() => ({ policy: {} })));
	});
});

test("structured decisions and prompt records describe authorization", async () => {
	await harness(async ({ call, answers, cwd, entries, emitted, ctx }) => {
		const input = { source: join(cwd, "a"), destination: join(cwd, "b") };
		answers.push("Allow once", "Deny");
		assert.equal(await call(input), undefined);
		assert.equal((await call(input)).block, true);
		ctx.hasUI = false;
		assert.equal((await call(input)).block, true);
		assert.deepEqual(entries.map((entry: any) => entry.outcome), ["allow-once", "deny-once", "headless-deny"]);
		assert.ok(entries.every((entry: any) => entry.action === "prompt" && entry.subjects.length === 2));
		assert.ok(emitted.filter(([name]: any) => name === "guard:decision").every(([, data]: any) => data.enforcement && data.action === "prompt"));
	});
});

test("remote configured allows respect profile gates and remote dialogs never offer saves", async () => {
	const remoteAdapter = (input: any) => ({ identity: JSON.stringify(input), summary: `post to ${input.target}`, effects: [{ kind: "remote-write" as const, subject: `post:${input.target}`, label: "post" }] });
	await harness(async ({ call, ctx, cwd, handlers, commands, answers, entries, emitted }) => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ toolRules: { allow: [{ tool: "test_copy", subject: "post:target" }] } }));
		await handlers.session_start[0]({}, ctx);
		for (const profile of ALL_PROFILES) {
			await commands.get("guard")(`profile ${profile}`, ctx);
			let options: string[] = [];
			ctx.ui.select = async (_title: string, choices: string[]) => { options = choices; return "Allow once"; };
			const result = await call({ target: "target" });
			if (profile === "research") assert.equal(result.block, true, profile);
			else assert.equal(result, undefined, profile);
			if (["default", "allow-edits", "auto"].includes(profile)) assert.deepEqual(options, ["Allow once", "Deny"], profile);
			else assert.deepEqual(options, [], profile);
		}
		assert.ok(entries.some((entry: any) => entry.outcome === "deny"));
		assert.ok(emitted.some(([name, data]: any) => name === "guard:decision" && data.action === "allow"));
	}, remoteAdapter);
});

test("the dialog shows a readable title and the record keeps it", async () => {
	await harness(async ({ call, ctx, cwd, answers, entries }) => {
		const titles: string[] = [];
		ctx.ui.select = async (title: string, options: string[]) => { titles.push(title); return answers.shift() ?? options[0]; };
		answers.push("Allow once");
		assert.equal(await call({ source: join(cwd, "a"), destination: join(cwd, "b") }), undefined);
		const title = titles[0];
		// The safety reason is the header: it is the explanation, not a subject.
		assert.match(title.split("\n")[0], /^guard: test_copy: .*requires approval/);
		assert.equal(title.split("\n")[1], `copy ${join(cwd, "a")} to ${join(cwd, "b")}`);
		const lines = title.split("\n");
		assert.ok(lines.includes(`  local-read   read .${sep}a`), title);
		assert.ok(lines.includes(`  local-write  write .${sep}b`), title);
		assert.doesNotMatch(title, /Effects:/);
		assert.doesNotMatch(title, /[{}]/);
		const record = entries.at(-1);
		assert.equal(record.outcome, "allow-once");
		// The record's display is the same title, unescaped.
		assert.equal(record.display, title);
		assert.deepEqual(record.effects, [
			{ kind: "local-read", path: join(cwd, "a"), subject: `read:${join(cwd, "a")}` },
			{ kind: "local-write", path: join(cwd, "b"), subject: `write:${join(cwd, "b")}` },
		]);
		// The reason stays the safety reason; only the headline is shortened for the dialog.
		assert.equal(record.reason, "write/edit requires approval in the default profile");
	});
});

test("the save preview lists exact rules instead of JSON", async () => {
	await harness(async ({ call, ctx, cwd, answers, entries }) => {
		const titles: string[] = [];
		ctx.ui.select = async (title: string, options: string[]) => { titles.push(title); return answers.shift() ?? options[0]; };
		answers.push("Save allow (project)", "Cancel", "Deny");
		await call({ source: join(cwd, "a"), destination: join(cwd, "b") });
		const preview = titles[1];
		assert.match(preview, /^Save allow \(project\) to /);
		assert.match(preview, /These rules match each effect independently/);
		assert.ok(preview.split("\n").some((line) => line === `  test_copy: read:${join(cwd, "a")} (exact)`), preview);
		assert.ok(preview.split("\n").some((line) => line === `  test_copy: write:${join(cwd, "b")} (exact)`), preview);
		assert.doesNotMatch(preview, /Effects:/);
		assert.doesNotMatch(preview, /Exact rules:/);
		assert.equal(entries.at(-1).outcome, "deny-once");
	});
});

test("a record is written for a deny and a headless refusal with the title that would have shown", async () => {
	await harness(async ({ call, ctx, cwd, entries, handlers }) => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ toolRules: { deny: [{ tool: "test_copy" }] } }));
		// Re-read the config so the signature check sees the deny rule.
		await handlers.session_start[0]({}, ctx);
		ctx.ui.select = async () => { throw new Error("no dialog expected"); };
		const denied = await call({ source: join(cwd, "a"), destination: join(cwd, "b") });
		assert.equal(denied.block, true);
		assert.match(denied.reason, /tool rule denies/);
		assert.equal(entries.at(-1).outcome, "deny");
		assert.equal(entries.at(-1).display.split("\n")[0], "guard: test_copy: denied by a tool rule");
		assert.match(entries.at(-1).reason, /tool rule denies/);
	});
});

test("a structured call with no summary fails closed before any dialog", async () => {
	const brokenAdapter = (input: any) => ({ identity: JSON.stringify(input), effects: [{ kind: "local-write" as const, path: input.path, subject: input.path, label: "write" }] });
	await harness(async ({ call, ctx, entries, executed }) => {
		let dialogOpened = false;
		ctx.ui.select = async () => { dialogOpened = true; return "Allow once"; };
		const result = await call({ path: join(ctx.cwd, "a") });
		assert.equal(result.block, true);
		assert.match(result.reason, /invalid structured call summary/);
		assert.equal(dialogOpened, false);
		assert.deepEqual(executed, []);
		assert.equal(entries.at(-1).outcome, "error");
		assert.equal(entries.at(-1).tool, "test_copy");
		assert.match(entries.at(-1).reason, /invalid structured call summary/);
	}, brokenAdapter);
});

test("display-only changes never block the call, execution changes never pass", async () => {
	let counter = 0;
	const driftingSummary = (input: any) => ({ identity: JSON.stringify({ path: input.path }), summary: `write ${input.path} (${++counter})`, summaryCoversEffects: true, effects: [{ kind: "local-write" as const, path: input.path, subject: input.path, label: "write" }] });
	await harness(async ({ call, answers, ctx }) => {
		answers.push("Allow once");
		assert.equal(await call({ path: join(ctx.cwd, "a") }), undefined, "a changing summary is display only");
	}, driftingSummary);
	let subjectCounter = 0;
	const driftingSubject = (input: any) => ({ identity: JSON.stringify({ path: input.path }), summary: `write ${input.path}`, summaryCoversEffects: true, effects: [{ kind: "local-write" as const, path: input.path, subject: `${input.path}:${++subjectCounter}`, label: "write" }] });
	await harness(async ({ call, answers, ctx }) => {
		answers.push("Allow once");
		const result = await call({ path: join(ctx.cwd, "a") });
		assert.equal(result.block, true, "a changing subject is an execution change");
		assert.match(result.reason, /structured call changed during authorization/);
	}, driftingSubject);
});
