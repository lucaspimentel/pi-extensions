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
import { initTheme } from "@earendil-works/pi-coding-agent";
import { ALL_PROFILES } from "../extensions/guard/policy/profiles.ts";

initTheme("dark", false);

const fakeTui = { terminal: { columns: 120, rows: 40 }, requestRender() {}, hasOverlay: () => false };

const configModule = new URL("../extensions/guard/policy/config.ts", import.meta.url).href;

function lockHolder(home: string, cwd: string) {
	const source = `
		import { withGuardConfigTransaction } from ${JSON.stringify(configModule)};
		const [home, cwd] = process.argv.slice(1);
		withGuardConfigTransaction(cwd, home, (tx) => {
			process.stdout.write("locked\\n");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
			tx.write("user", { ...tx.user, deny: ["test_copy"] });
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
		{ kind: "local-write-destructive" as const, path: input.destination, subject: `write:${input.destination}`, label: "write" },
	] };
};

const readAdapter = (input: any) => {
	if (!input || typeof input.path !== "string") throw new Error("bad input");
	return { identity: JSON.stringify(input), summary: `read ${input.path}`, summaryCoversEffects: true, effects: [{ kind: "local-read" as const, path: input.path, subject: input.path, label: "read" }] };
};

const writeAdapter = (input: any) => {
	if (!input || typeof input.path !== "string") throw new Error("bad input");
	return { identity: JSON.stringify(input), summary: `write ${input.path}`, summaryCoversEffects: true, effects: [{ kind: "local-write-destructive" as const, path: input.path, subject: input.path, label: "write" }] };
};

async function harness(fn: (h: any) => Promise<void>, selectedAdapter: any = adapter, beforeGuard?: (token: any) => void, toolName = "test_copy") {
	const home = mkdtempSync(join(tmpdir(), "guard-structured-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "guard-structured-work-"));
	const old = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;
	const handlers: Record<string, Function[]> = {};
	const answers: string[] = [];
	const notifications: Array<{ message: string; level?: string }> = [];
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
	guard(api as any, new Map([[toolName, selectedAdapter]]));
	const ctx: any = {
		cwd, hasUI: true, mode: "rpc", modelRegistry: { getAvailable: () => [], hasConfiguredAuth: () => false, find: () => undefined },
		ui: { notify(message: string, level?: string) { notifications.push({ message, level }); }, setStatus() {}, theme: { fg: (_: string, s: string) => s, bold: (s: string) => s }, select: async () => answers.shift(), input: async () => undefined },
	};
	try {
		await handlers.session_start[0]({}, ctx);
		const call = async (input: unknown, toolCallId = "test") => {
			try { await executeStructured(api as any, toolName, toolCallId, input, ctx, ctx.signal, async (snapshot) => { executed.push(snapshot); }); }
			catch (err) { return { block: true, reason: String(err) }; }
		};
		await fn({ handlers, ctx, answers, notifications, cwd, home, api, call, entries, emitted, commands, executed });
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
			writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ deny: ["test_copy"] }));
			return "Allow once";
		};
		const blocked = await call({ source: join(cwd, "a"), destination: join(cwd, "b") });
		assert.equal(blocked.block, true);
		assert.match(blocked.reason, /config changed/);
	});
});

test("concurrent configuration edit cancels a reviewed save", async () => {
	await harness(async ({ call, ctx, cwd }) => {
		ctx.mode = "tui";
		ctx.ui.setWorkingVisible = () => {};
		ctx.ui.onTerminalInput = () => () => {};
		const stages: any[] = [];
		ctx.ui.custom = (factory: any) => new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			stages.push(component);
		});
		const blockedPromise = call({ source: join(cwd, "a"), destination: join(cwd, "b") });
		for (let i = 0; i < 200 && stages.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
		for (let i = 0; i < 2; i++) stages[0].handleInput("\u001b[B");
		stages[0].handleInput("\r");
		for (let i = 0; i < 200 && stages.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ marker: "concurrent" }));
		stages[1].handleInput("\r");
		assert.equal((await blockedPromise).block, true);
		assert.deepEqual(JSON.parse(readFileSync(join(cwd, ".pi", "guard.local.json"), "utf8")), { marker: "concurrent" });
	});
});

test("an interprocess revocation after the final comparison refuses a structured save under the lock", async () => {
	await harness(async ({ call, ctx, cwd, home, executed, commands }) => {
		await commands.get("guard")("profile allow-edits", ctx);
		let holder: ReturnType<typeof lockHolder> | undefined;
		ctx.mode = "tui";
		ctx.ui.setWorkingVisible = () => {};
		ctx.ui.onTerminalInput = () => () => {};
		const stages: any[] = [];
		ctx.ui.custom = (factory: any) => new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			stages.push(component);
		});
		const blockedPromise = call({ path: join(cwd, "file") });
		for (let i = 0; i < 200 && stages.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
		for (let i = 0; i < 2; i++) stages[0].handleInput("\u001b[B");
		stages[0].handleInput("\r");
		for (let i = 0; i < 200 && stages.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		holder = lockHolder(home, cwd);
		await Promise.race([
			once(holder.child.stdout, "data"),
			holder.done.then(() => { throw new Error("holder exited before locking"); }),
		]);
		stages[1].handleInput("\r");
		const blocked = await blockedPromise;
		await holder!.done;
		assert.equal(blocked.block, true);
		assert.match(blocked.reason, /guard config changed before save/);
		assert.deepEqual(executed, []);
		assert.deepEqual(JSON.parse(readFileSync(userConfigPath(home), "utf8")).deny, ["test_copy"]);
		assert.equal(existsSync(join(cwd, ".pi", "guard.local.json")), false);
		assert.equal(existsSync(`${userConfigPath(home)}.lock`), false);
		assert.equal(existsSync(`${projectConfigPath(cwd)}.lock`), false);
	}, writeAdapter);
});

test("exact allow save survives reload and does not cover a different subject", async () => {
	await harness(async ({ call, answers, cwd, handlers, ctx }) => {
		ctx.mode = "tui";
		ctx.ui.setWorkingVisible = () => {};
		ctx.ui.onTerminalInput = () => () => {};
		const stages: any[] = [];
		ctx.ui.custom = (factory: any) => new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			stages.push(component);
		});
		const path = join(cwd, "literal*?");
		const pending = call({ path });
		for (let i = 0; i < 200 && stages.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
		for (let i = 0; i < 2; i++) stages[0].handleInput("\u001b[B");
		stages[0].handleInput("\r");
		for (let i = 0; i < 200 && stages.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		stages[1].handleInput("\r");
		assert.equal(await pending, undefined);
		const stored = JSON.parse(readFileSync(join(cwd, ".pi", "guard.local.json"), "utf8"));
		assert.equal(stored.allow.length, 1);
		assert.match(stored.allow[0], /^test_copy\(\/\^.*\$\/\)$/);
		ctx.ui.custom = undefined;
		await handlers.session_start[0]({}, ctx);
		answers.push("Deny (steer)");
		assert.equal(await call({ path }), undefined);
		assert.deepEqual(answers, ["Deny (steer)"]);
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
		await commands.get("guard")("profile work", ctx);
		let received: any;
		await executeStructured(api, "test_copy", "grant-test", { path: join(cwd, "file") }, ctx, undefined, async (_snapshot, grant) => {
			received = grant;
		});
		assert.equal(received.policy.cwd, cwd);
		assert.equal(received.policy.profile, "work");
	}, readAdapter);
});

test("deny persistence writes exact rules and blocks subsequent call", async () => {
	await harness(async ({ call, answers, cwd, ctx }) => {
		const input = { source: join(cwd, "a*"), destination: join(cwd, "b?") };
		const stages: Array<{ component: any }> = [];
		const fakeTui = { terminal: { columns: 120, rows: 40 }, requestRender() {}, hasOverlay: () => false };
		ctx.mode = "tui";
		ctx.ui.setWorkingVisible = () => {};
		ctx.ui.onTerminalInput = () => () => {};
		ctx.ui.custom = (factory: any) => new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			stages.push({ component });
		});
		const waitForStages = async (count: number) => {
			for (let i = 0; i < 200 && stages.length < count; i++) await new Promise((r) => setTimeout(r, 5));
			if (stages.length < count) throw new Error(`only ${stages.length} of ${count} stages mounted`);
		};
		const pending = call(input);
		await waitForStages(1);
		for (let i = 0; i < 4; i++) stages[0].component.handleInput("\u001b[B");
		stages[0].component.handleInput("\r");
		await waitForStages(2);
		stages[1].component.handleInput("\r");
		assert.equal((await pending).block, true);
		const stored = JSON.parse(readFileSync(join(cwd, ".pi", "guard.local.json"), "utf8"));
		assert.equal(stored.deny.length, 2);
		assert.match(stored.deny[0], /^test_copy\(\/\^read:.*\$\/\)$/);
		assert.match(stored.deny[1], /^test_copy\(\/\^write:.*\$\/\)$/);
		ctx.ui.custom = undefined;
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
			if (data.outcome === "allow-once") transition = commands.get("guard")("profile readonly", ctx);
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
		answers.push("Allow once", "Deny (steer)");
		assert.equal(await call(input), undefined);
		assert.equal((await call(input)).block, true);
		ctx.hasUI = false;
		assert.equal((await call(input)).block, true);
		assert.deepEqual(entries.map((entry: any) => entry.outcome), ["allow-once", "deny-once", "headless-deny"]);
		assert.ok(entries.every((entry: any) => entry.action === "prompt" && entry.subjects.length === 2));
		assert.ok(emitted.filter(([name]: any) => name === "guard:decision").every(([, data]: any) => data.enforcement && data.action === "prompt"));
	});
});

test("remote configured allows authorize across non-research profiles and remote dialogs never offer saves", async () => {
	const remoteAdapter = (input: any) => ({ identity: JSON.stringify(input), summary: `post to ${input.target}`, effects: [{ kind: "remote-write" as const, subject: `post:${input.target}`, label: "post" }] });
	await harness(async ({ call, ctx, cwd, handlers, commands, entries, emitted }) => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ allow: ["test_copy(post:target)"] }));
		await handlers.session_start[0]({}, ctx);
		for (const profile of ALL_PROFILES) {
			await commands.get("guard")(`profile ${profile}`, ctx);
			let options: string[] = [];
			ctx.ui.select = async (_title: string, choices: string[]) => { options = choices; return "Allow once"; };
			const result = await call({ target: "target" });
			if (profile === "readonly") assert.equal(result.block, true, profile);
			else assert.equal(result, undefined, profile);
			assert.deepEqual(options, [], `allowlisted remote call must not prompt in ${profile}`);
			if (profile === "work") {
				const unruled = await call({ target: "other" });
				assert.equal(unruled, undefined, profile);
				assert.deepEqual(options, ["Allow once", "Deny (steer)"], `unruled remote dialog must never offer saves in ${profile}`);
			} else if (profile === "yolo") {
				const unruled = await call({ target: "other" });
				assert.equal(unruled, undefined, profile);
				assert.deepEqual(options, [], `unruled remote dialog must not prompt in ${profile}`);
			}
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
		const lines = title.split("\n");
		assert.deepEqual(lines, [
			"Allow test_copy?",
			"",
			"Action:",
			`  copy ${join(cwd, "a")} to ${join(cwd, "b")}`,
			`  local-read               read .${sep}a`,
			`  local-write-destructive  write .${sep}b`,
			"",
			"Why: destructive write",
		]);
		assert.doesNotMatch(title, /Effects:/);
		assert.doesNotMatch(title, /[{}]/);
		const record = entries.at(-1);
		assert.equal(record.outcome, "allow-once");
		// The record's display is the same title, unescaped.
		assert.equal(record.display, title);
		assert.deepEqual(record.effects, [
			{ kind: "local-read", path: join(cwd, "a"), subject: `read:${join(cwd, "a")}` },
			{ kind: "local-write-destructive", path: join(cwd, "b"), subject: `write:${join(cwd, "b")}` },
		]);
		assert.equal(record.reason, `destructive write (${join(cwd, "b")})`);
	});
});

test("the save preview lists rule strings instead of JSON", async () => {
	await harness(async ({ call, ctx, cwd, entries }) => {
		const stages: Array<{ component: any }> = [];
		const fakeTui = { terminal: { columns: 120, rows: 40 }, requestRender() {}, hasOverlay: () => false };
		ctx.mode = "tui";
		ctx.ui.setWorkingVisible = () => {};
		ctx.ui.onTerminalInput = () => () => {};
		ctx.ui.custom = (factory: any) => new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			stages.push({ component });
		});
		const waitForStages = async (count: number) => {
			for (let i = 0; i < 200 && stages.length < count; i++) await new Promise((r) => setTimeout(r, 5));
			if (stages.length < count) throw new Error(`only ${stages.length} of ${count} stages mounted`);
		};
		const renderStage = (idx: number) => stages[idx].component.render(120).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
		const pending = call({ source: join(cwd, "a"), destination: join(cwd, "b") });
		await waitForStages(1);
		for (let i = 0; i < 2; i++) stages[0].component.handleInput("\u001b[B");
		stages[0].component.handleInput("\r");
		await waitForStages(2);
		const editor = renderStage(1);
		assert.match(editor, /Destination: /);
		assert.ok(editor.split("\n").some((line: string) => line.includes(`test_copy(read:${join(cwd, "a")})`)), editor);
		assert.ok(editor.split("\n").some((line: string) => line.includes(`test_copy(write:${join(cwd, "b")})`)), editor);
		stages[1].component.handleInput("\u001b");
		await waitForStages(3);
		stages[2].component.handleInput("\u001b");
		await pending;
		assert.equal(entries.at(-1).outcome, "deny-once");
	});
});

test("a record is written for a deny and a headless refusal with the title that would have shown", async () => {
	await harness(async ({ call, ctx, cwd, entries, handlers }) => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ deny: ["test_copy"] }));
		// Re-read the config so the signature check sees the deny rule.
		await handlers.session_start[0]({}, ctx);
		ctx.ui.select = async () => { throw new Error("no dialog expected"); };
		const denied = await call({ source: join(cwd, "a"), destination: join(cwd, "b") });
		assert.equal(denied.block, true);
		assert.match(denied.reason, /tool rule denies/);
		assert.equal(entries.at(-1).outcome, "deny");
		assert.equal(entries.at(-1).display.split("\n")[0], "Allow test_copy?");
		assert.match(entries.at(-1).display, /Why: denied by a tool rule/);
		assert.match(entries.at(-1).reason, /tool rule denies/);
	});
});

test("nested codemode structured prompts show (from codemode script) in Why: even for generic decisions", async () => {
	const execLikeAdapter = (input: any, cwd: string) => ({
		identity: JSON.stringify(input),
		summary: `run ${input.command} in .`,
		summaryCoversEffects: true,
		effects: [{ kind: "local-exec" as const, path: cwd, subject: input.command, label: "run" }],
	});
	await harness(async ({ api, ctx, entries, executed }) => {
		const titles: string[] = [];
		ctx.ui.select = async (title: string) => { titles.push(title); return "Allow once"; };
		await executeStructured(api, "exec", "parent/1", { command: "node --test" }, ctx, undefined, async (snapshot) => {
			executed.push(snapshot);
		});
		assert.equal(executed.length, 1);
		assert.deepEqual(titles[0].split("\n"), [
			"Allow exec?",
			"",
			"Command:",
			"  node --test",
			"",
			"Why: exec requires approval (from codemode script)",
		]);
		const record = entries.at(-1);
		assert.equal(record.outcome, "allow-once");
		assert.equal(record.fromCodemode, true);
		assert.equal(record.reason, "exec requires approval (node --test)");
	}, execLikeAdapter, undefined, "exec");
});

test("a structured call with no summary fails closed before any dialog", async () => {
	const brokenAdapter = (input: any) => ({ identity: JSON.stringify(input), effects: [{ kind: "local-write-destructive" as const, path: input.path, subject: input.path, label: "write" }] });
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
	const driftingSummary = (input: any) => ({ identity: JSON.stringify({ path: input.path }), summary: `write ${input.path} (${++counter})`, summaryCoversEffects: true, effects: [{ kind: "local-write-destructive" as const, path: input.path, subject: input.path, label: "write" }] });
	await harness(async ({ call, answers, ctx }) => {
		answers.push("Allow once");
		assert.equal(await call({ path: join(ctx.cwd, "a") }), undefined, "a changing summary is display only");
	}, driftingSummary);
	let subjectCounter = 0;
	const driftingSubject = (input: any) => ({ identity: JSON.stringify({ path: input.path }), summary: `write ${input.path}`, summaryCoversEffects: true, effects: [{ kind: "local-write-destructive" as const, path: input.path, subject: `${input.path}:${++subjectCounter}`, label: "write" }] });
	await harness(async ({ call, answers, ctx }) => {
		answers.push("Allow once");
		const result = await call({ path: join(ctx.cwd, "a") });
		assert.equal(result.block, true, "a changing subject is an execution change");
		assert.match(result.reason, /structured call changed during authorization/);
	}, driftingSubject);
});

test("unknown structured tool names warn once at session_start and reload without blocking enrolled tools", async () => {
	await harness(async ({ handlers, ctx, cwd, notifications, commands, call, answers }) => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({
			allow: ["Write(.env*)", "Git_Write(commit:*)", "Write(foo)"],
		}));
		notifications.length = 0;
		await handlers.session_start[0]({}, ctx);
		const warnings = notifications.filter((n: any) => n.level === "warning" && n.message.includes("matches no structured tool"));
		assert.equal(warnings.length, 2, "one warning per distinct unknown tool name");
		assert.ok(warnings.some((n: any) => n.message.includes("'Write'")));
		assert.ok(warnings.some((n: any) => n.message.includes("'Git_Write'")));

		notifications.length = 0;
		await commands.get("guard")("reload", ctx);
		const reloadWarnings = notifications.filter((n: any) => n.level === "warning" && n.message.includes("matches no structured tool"));
		assert.equal(reloadWarnings.length, 2);

		answers.push("Allow once");
		assert.equal(await call({ source: join(cwd, "a"), destination: join(cwd, "b") }), undefined);
	});
});

test("adapter names outside Tool(...) grammar still work with Allow once and offer no saves", async () => {
	await harness(async ({ call, ctx, cwd, executed }) => {
		let seenOptions: string[] = [];
		ctx.ui.select = async (_title: string, options: string[]) => {
			seenOptions = options;
			return "Allow once";
		};
		assert.equal(await call({ path: join(cwd, "a") }), undefined);
		assert.deepEqual(seenOptions, ["Allow once", "Deny (steer)"]);
		assert.equal(executed.length, 1);
	}, writeAdapter, undefined, "my-tool");
});

test("TUI editor save flow validates edits, saves a glob to top-level allow, and scopes subsequent matches", async () => {
	await harness(async ({ call, ctx, cwd, notifications, executed }) => {
		const stages: Array<{ component: any }> = [];
		const fakeTui = { terminal: { columns: 120, rows: 40 }, requestRender() {}, hasOverlay: () => false };
		ctx.mode = "tui";
		ctx.ui.setWorkingVisible = () => {};
		ctx.ui.onTerminalInput = () => () => {};
		ctx.ui.custom = (factory: any) => new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			stages.push({ component });
		});
		const waitForStages = async (count: number) => {
			for (let i = 0; i < 200 && stages.length < count; i++) await new Promise((r) => setTimeout(r, 5));
			if (stages.length < count) throw new Error(`only ${stages.length} of ${count} stages mounted`);
		};
		const renderStage = (idx: number) => stages[idx].component.render(120).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
		const sendText = (component: any, text: string) => {
			for (const ch of text) component.handleInput(ch);
		};

		const pending = call({ path: join(cwd, "sub", "one") });
		await waitForStages(1);
		for (let i = 0; i < 2; i++) stages[0].component.handleInput("\u001b[B");
		stages[0].component.handleInput("\r");

		// Editor stage 1: submit wrong tool "bash(*)", expect warning + preserved text.
		await waitForStages(2);
		stages[1].component.handleInput("\x15"); // Ctrl+U clears prefilled line
		sendText(stages[1].component, "bash(*)");
		stages[1].component.handleInput("\r");

		await waitForStages(3);
		assert.ok(notifications.some((n: any) => n.level === "warning" && n.message.includes("rule tool must be test_copy")));
		assert.match(renderStage(2), /bash\(\*\)/, "invalid edit preserved text in reopened editor");

		// Editor stage 2: submit rule that doesn't cover the call, expect validation error.
		stages[2].component.handleInput("\x15");
		sendText(stages[2].component, `test_copy(${join(cwd, "other/*")})`);
		stages[2].component.handleInput("\r");

		await waitForStages(4);
		assert.ok(notifications.some((n: any) => n.level === "warning" && n.message.includes("would not allow the complete call")));

		// Editor stage 3: submit valid glob covering sub/* -> commits immediately.
		const globRule = `test_copy(${join(cwd, "sub/*")})`;
		stages[3].component.handleInput("\x15");
		sendText(stages[3].component, globRule);
		stages[3].component.handleInput("\r");

		assert.equal(await pending, undefined);
		assert.equal(executed.length, 1);
		const stored = JSON.parse(readFileSync(join(cwd, ".pi", "guard.local.json"), "utf8"));
		assert.deepEqual(stored.allow, [globRule]);

		// Matching sibling path under sub/* runs without mounting another dialog.
		const beforeSecond = stages.length;
		assert.equal(await call({ path: join(cwd, "sub", "two") }), undefined);
		assert.equal(stages.length, beforeSecond);
		assert.equal(executed.length, 2);

		// Path outside sub/* still prompts.
		const outside = call({ path: join(cwd, "outside") });
		await waitForStages(beforeSecond + 1);
		stages[beforeSecond].component.handleInput("\r"); // Allow once
		assert.equal(await outside, undefined);
		assert.equal(executed.length, 3);
	}, writeAdapter);
});

test("queued structured call re-evaluates and auto-allows under session grant without prompting", async () => {
	await harness(async ({ call, ctx, cwd, entries, executed }) => {
		ctx.mode = "tui";
		ctx.ui.setWorkingVisible = () => {};
		ctx.ui.onTerminalInput = () => () => {};
		const stages: any[] = [];
		ctx.ui.custom = (factory: any) => new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			stages.push(component);
		});
		const input = { source: join(cwd, "a"), destination: join(cwd, "b") };
		const first = call(input, "structured-reeval-a");
		const second = call(input, "structured-reeval-b");
		for (let i = 0; i < 200 && stages.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
		assert.equal(stages.length, 1);
		stages[0].handleInput("\u001b[B");
		stages[0].handleInput("\u001b[B");
		stages[0].handleInput("\r");
		for (let i = 0; i < 200 && stages.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		stages[1].handleInput("\r");
		const [res1, res2] = await Promise.all([first, second]);
		assert.equal(res1, undefined);
		assert.equal(res2, undefined);
		assert.equal(executed.length, 2);
		assert.equal(stages.length, 2);
		assert.ok(!entries.some((r: any) => r.outcome === "expired"), "no expired record written");
		assert.ok(!entries.some((r: any) => r.toolCallId === "structured-reeval-b"), "queued auto-allow wrote no record");
	});
});
