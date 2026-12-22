// Harness tests for the guard extension entry point (extensions/guard/index.ts)
// with a fake pi API object: session_start wiring, the observe-only tool_call
// hook, /guard subcommands, the cycle shortcut, debug
// notifications, and the migrate command flow.
// Run: node tests/guard-harness.test.mts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { initTheme } from "@earendil-works/pi-coding-agent";
import fsExtension from "../extensions/fs/index.ts";
import { projectConfigPath, userConfigPath } from "../extensions/guard/policy/config.ts";
import { INHERIT_ENV, serializeInheritance } from "../extensions/guard/policy/inheritance.ts";
import guardExtension from "../extensions/guard/index.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

interface Harness {
	api: unknown;
	handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>>;
	commands: Array<{ name: string; source?: string; sourceInfo?: { path?: string; baseDir?: string } | null }>;
	shortcuts: Array<{ shortcut: string; handler: (ctx: unknown) => Promise<void> }>;
	eventListeners: Record<string, Array<(data: unknown) => void>>;
	emitted: Array<[string, unknown]>;
	notifications: string[];
	status: Map<string, string | undefined>;
	commandHandlers: Map<string, (args: string, ctx: unknown) => Promise<void>>;
	tools: Array<{ name: string; annotations?: Record<string, boolean> }>;
	registeredTools: Map<string, { execute: (...args: any[]) => Promise<any>; annotations?: Record<string, boolean | undefined>; description?: string; promptSnippet?: string; promptGuidelines?: readonly string[]; prepareLoadout?: (loadout?: HarnessLoadout) => { descriptions?: Record<string, string> } | undefined }>;
	steering: Array<{ text: string; deliverAs?: string }>;
	entries: Array<{ customType: string; data: unknown }>;
}

/** The structural loadout a request hands the guard loadout hook. */
type HarnessLoadout = { declared?: readonly { name: string }[]; callable?: readonly { name: string }[] } | undefined;

const harnesses: Harness[] = [];

function makeHarness(tools: Harness["tools"] = []): Harness {
	const h: Harness = {
		api: undefined,
		handlers: {},
		commands: [],
		shortcuts: [],
		eventListeners: {},
		emitted: [],
		notifications: [],
		status: new Map(),
		commandHandlers: new Map(),
		tools,
		registeredTools: new Map(),
		steering: [],
		entries: [],
	};
	const api = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			(h.handlers[event] ??= []).push(handler);
			return () => {};
		},
		registerTool: (tool: { name: string; execute: (...args: any[]) => Promise<any>; annotations?: Record<string, boolean | undefined>; description?: string; promptSnippet?: string; promptGuidelines?: readonly string[]; prepareLoadout?: (loadout?: HarnessLoadout) => { descriptions?: Record<string, string> } | undefined }) => h.registeredTools.set(tool.name, tool),
		registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			h.commands.push({ name });
			h.commandHandlers.set(name, options.handler);
		},
		registerShortcut(shortcut: string, options: { handler: (ctx: unknown) => Promise<void> }) {
			h.shortcuts.push({ shortcut, handler: options.handler });
		},
		registerFlag: () => {},
		// Mirrors the real API: guard records its prompts and refusals as custom entries.
		appendEntry: (customType: string, data: unknown) => { h.entries.push({ customType, data }); },
		sendUserMessage: (text: string, options?: { deliverAs?: string }) => { h.steering.push({ text, deliverAs: options?.deliverAs }); },
		getCommands: () => h.commands,
		getActiveTools: () => h.tools.map((t) => t.name),
		getAllTools: () => h.tools,
		events: {
			on(channel: string, handler: (data: unknown) => void) {
				(h.eventListeners[channel] ??= []).push(handler);
				return () => {};
			},
			emit: (channel: string, data: unknown) => {
				h.emitted.push([channel, data]);
				// Mirror the real bus: listeners see emissions on their channel.
				for (const listener of h.eventListeners[channel] ?? []) listener(data);
			},
		},
	};
	h.api = api;
	(guardExtension as (api: unknown) => void)(api);
	harnesses.push(h);
	return h;
}

async function execBash(h: Harness, command: string, ctx: any, signal?: AbortSignal) {
	if (signal && ctx.ui) {
		for (const method of ["select", "custom"] as const) {
			const orig = ctx.ui[method];
			if (typeof orig === "function") {
				ctx.ui[method] = async (...args: any[]) => {
					if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
					return await new Promise((resolve, reject) => {
						const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
						signal.addEventListener("abort", onAbort, { once: true });
						Promise.resolve(orig(...args)).then(
							(v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
							(e) => { signal.removeEventListener("abort", onAbort); reject(e); },
						);
					});
				};
			}
		}
	}
	for (const fn of h.handlers["tool_call"] ?? []) {
		const res = await fn({ toolName: "bash", toolCallId: "id", input: { command } }, ctx) as { block?: boolean; reason?: string } | undefined;
		if (res?.block) throw new Error(res.reason ?? "blocked");
	}
	return { content: [{ type: "text", text: "" }], details: { exit_code: 0 }, structuredContent: { exit_code: 0 } };
}

function harnessCtx(h: Harness, cwd: string, selectResult: string | undefined = undefined, inputResult: string | undefined = undefined) {
	return {
		cwd,
		hasUI: true,
		mode: "tui",
		model: undefined,
		scopedModels: [],
		modelRegistry: {
			getAvailable: () => [],
			hasConfiguredAuth: () => false,
			find: () => undefined,
			streamSimple: () => { throw new Error("no model"); },
		},
		ui: {
			notify: (message: string) => h.notifications.push(message),
			setStatus: (key: string, value: string | undefined) => h.status.set(key, value),
			setWorkingVisible: (_visible: boolean) => {},
			select: async () => selectResult,
			input: async () => inputResult,
			theme: { fg: (_role: string, s: string) => s },
		},
	};
}

/** Install the owned-stage capabilities over a controlled fake TUI and drive
 * mounted stages automatically: scripted DOWN-count answers for selector
 * menus, Enter to submit editor prefills, Enter to confirm previews, and
 * space+Enter to continue the deny picker. Mirrors the controlled boundary of
 * a real pi TUI host: `ui.custom` mounts stages INLINE (guard's default
 * presentation, with no other overlay on screen). Optional per-stage actions override the automatic answer for the
 * re-prompt loop tests (picker esc, editor cancellation, a paused second
 * selector). */
function installOwnedAutopilot(ctx: { ui: Record<string, unknown> }, menuDowns: number[], actions: { picker?: (component: any) => void; editor?: (component: any) => void; selector?: (component: any, index: number) => void } = {}): Array<{ kind: string; text: string }> {
	const overlays: Array<{ kind: string; text: string }> = [];
	let selectorIndex = 0;
	const drive = (component: any): void => {
		setTimeout(() => {
			let text = "";
			try {
				text = component.render(120).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
			} catch { text = ""; }
			let kind = "selector";
			if (text.includes("space toggle")) kind = "picker";
			else if (text.includes("enter submit")) kind = "editor";
			else if (text.includes("Confirm")) kind = "preview";
			overlays.push({ kind, text });
			if (kind === "editor" || kind === "preview") (actions.editor && kind === "editor" ? actions.editor : (c: any) => c.handleInput("\r"))(component);
			else if (kind === "picker") (actions.picker ?? ((c: any) => { c.handleInput(" "); c.handleInput("\r"); }))(component);
			else (actions.selector ?? ((c: any, i: number) => {
				const downs = menuDowns[i] ?? 0;
				for (let d = 0; d < downs; d++) c.handleInput("\u001b[B");
				c.handleInput("\r");
			}))(component, selectorIndex++);
		}, 0);
	};
	const fakeTui: any = {
		terminal: { columns: 120, rows: 40 },
		requestRender() {},
		hasOverlay: () => false,
	};
	ctx.ui.onTerminalInput = () => () => {};
	ctx.ui.custom = (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown, options: unknown) => {
		if ((options as { overlay?: boolean } | undefined)?.overlay !== false) throw new Error(`harness autopilot: unexpected custom options ${JSON.stringify(options)}`);
		return new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			drive(component);
		});
	};
	return overlays;
}

/** Override the platform home for the duration of fn so config reads/writes stay isolated. */
async function withTempHome<T>(fn: () => Promise<T> | T): Promise<T> {
	const realHome = process.env.HOME;
	const realUserProfile = process.env.USERPROFILE;
	const home = makeTempDir("guard-harness-home-");
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;
	assert.equal(os.homedir(), home, "guard tests must not use the real home");
	const firstHarness = harnesses.length;
	try {
		return await fn();
	} finally {
		try {
			for (const h of harnesses.slice(firstHarness)) {
				for (const shutdown of h.handlers.session_shutdown ?? []) await shutdown({}, {});
			}
		} finally {
			if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
			if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
		}
	}
}

/** Set PI_GUARD_INHERIT for the duration of fn (the guard factory parses it once). */
async function withInheritanceEnv<T>(value: string | undefined, fn: () => Promise<T> | T): Promise<T> {
	const previous = process.env[INHERIT_ENV];
	if (value === undefined) delete process.env[INHERIT_ENV];
	else process.env[INHERIT_ENV] = value;
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env[INHERIT_ENV];
		else process.env[INHERIT_ENV] = previous;
	}
}

const tests: { name: string; fn: () => void | Promise<void> }[] = [];
function test(name: string, fn: () => void | Promise<void>) {
	tests.push({ name, fn });
}

// Owned-stage tests construct the real ExtensionSelectorComponent/Editor,
// which require an initialized host theme.
initTheme("dark", false);

test("harness: session_start initializes state, footer, and the profile event", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-");
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		const status = h.status.get("guard");
		assert.match(status ?? "", /guard: work/, "the default profile shows the work footer label");
		const profileEvents = h.emitted.filter(([c]) => c === "guard:profile");
		assert.equal(profileEvents.length, 1);
		const payload = profileEvents[0][1] as {
			profile: string;
			readRoots: string[];
		};
		assert.equal(payload.profile, "work");
		assert.deepEqual(Object.keys(payload).sort(), ["profile", "readRoots"]);
		assert.deepEqual(payload.readRoots, []);
	});
});

/** A before_agent_start-shaped event carrying a mutable, empty sections record. */
function stateEvent(): { systemPromptOptions: { sections: Record<string, string> } } {
	return { systemPromptOptions: { sections: {} } };
}

test("harness: before_agent_start publishes the guard state section on every run", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-state-");
		const ctx = harnessCtx(h, cwd);
		assert.equal((h.handlers["before_agent_start"] ?? []).length, 1, "exactly one before_agent_start handler");
		const handler = h.handlers.before_agent_start[0];
		// Before session_start there is no session state, so nothing is claimed.
		const pre = stateEvent();
		await handler(pre, ctx);
		assert.equal(pre.systemPromptOptions.sections.guard_state, undefined, "no section before initialization");
		for (const start of h.handlers["session_start"] ?? []) await start({}, ctx);
		const first = stateEvent();
		await handler(first, ctx);
		assert.match(first.systemPromptOptions.sections.guard_state, /^guard: profile work; host shell /);
		assert.match(first.systemPromptOptions.sections.guard_state, /host shell .*; writes /);
		// pi normalizes fresh options for every run, so a profile change is
		// reflected on the next run and a stale value is never left in place.
		await h.commandHandlers.get("guard")!("profile readonly", ctx);
		const second = stateEvent();
		await handler(second, ctx);
		assert.match(second.systemPromptOptions.sections.guard_state, /^guard: profile readonly;/);
		const stale = stateEvent();
		stale.systemPromptOptions.sections.guard_state = "stale";
		await handler(stale, ctx);
		assert.notEqual(stale.systemPromptOptions.sections.guard_state, "stale", "the run's value is always rebuilt");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("harness: the guard state section reports blocked sessions", async () => {
	// An invalid ambient inheritance contract blocks the session: the line says
	// so instead of claiming an effective profile.
	await withTempHome(async () => {
		await withInheritanceEnv("not-a-valid-payload", async () => {
			const h = makeHarness();
			const cwd = makeTempDir("guard-state-blocked-");
			const ctx = harnessCtx(h, cwd);
			await h.handlers.session_start[0]({}, ctx);
			const event = stateEvent();
			await h.handlers.before_agent_start[0](event, ctx);
			assert.equal(
				event.systemPromptOptions.sections.guard_state,
				"guard: session blocked (inherited contract invalid); tool execution denied",
			);
		});
	});
});

test("harness: tool_call observer records decisions and never blocks", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-obs-");
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		h.emitted.length = 0;
		const observers = h.handlers["tool_call"] ?? [];
		assert.equal(observers.length, 1, "exactly one observe hook");

		// A tier-proven read-only bash command allows and emits a decision.
		const result = await observers[0]({ toolName: "bash", input: { command: "ls" }, toolCallId: "call-1" }, ctx) as { block?: boolean } | undefined;
		assert.equal(result, undefined, "an allowed call is not blocked");
		const decisions = h.emitted.filter(([c]) => c === "guard:decision");
		assert.equal(decisions.length, 1);
		const payload = decisions[0][1] as { action: string; class: string; call: { kind: string }; reason: string; fromCodemode: boolean };
		assert.equal(payload.action, "allow");
		assert.equal(payload.class, "host-shell");
		assert.equal(payload.call.kind, "host-shell");
		assert.equal(payload.fromCodemode, false, "a top-level call is not labeled");
		assert.doesNotMatch(payload.reason, /codemode/, "top-level reasons stay unsuffixed");

		// A host-shell command that would be denied is observed as deny, never blocked.
		fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		fs.writeFileSync(projectConfigPath(cwd), JSON.stringify({ deny: ["powershell(rm -rf*)"] }), "utf8");
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		h.emitted.length = 0;
		await observers[0]({ toolName: "pwsh", input: { command: "rm -rf ./build" } }, ctx);
		const denyPayload = h.emitted.filter(([c]) => c === "guard:decision").at(-1)?.[1] as { action: string; class: string };
		assert.equal(denyPayload.action, "deny");
		assert.equal(denyPayload.class, "host-shell");
		assert.equal(h.emitted.filter(([c]) => c === "guard:decision").length, 1);

		// A protected-path write is ENFORCED now: the decision is prompt, and the
		// dialog (scripted select: undefined) denies without steering.
		await observers[0]({ toolName: "write", input: { path: path.join(cwd, "AGENTS.md"), content: "x" } }, ctx);
		const writeDecision = h.emitted.filter(([c]) => c === "guard:decision").at(-1)?.[1] as { action: string; class: string; enforcement: boolean };
		assert.equal(writeDecision.action, "prompt");
		assert.equal(writeDecision.class, "local-write");
		assert.equal(writeDecision.enforcement, true, "write/edit emits the enforcement flag");

		// Local reads inside cwd are observed as allow.
		await observers[0]({ toolName: "read", input: { path: path.join(cwd, "src.ts") } }, ctx);
		const readDecision = h.emitted.filter(([c]) => c === "guard:decision").at(-1)?.[1] as { action: string; class: string };
		assert.equal(readDecision.action, "allow");
		assert.equal(readDecision.class, "local-read");

		// Unknown tools classify (fallback remote-write) and still observe.
		await observers[0]({ toolName: "frobnicate", input: {} }, ctx);
		const unknown = h.emitted.filter(([c]) => c === "guard:decision").at(-1)?.[1] as { action: string; class: string };
		assert.equal(unknown.class, "remote-write");
		assert.equal(unknown.action, "prompt", "remote writes prompt in work (observe-only)");
	});
});

test("harness: nested tool calls are labeled as codemode origin in decisions and debug notify", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-nested-obs-");
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		h.emitted.length = 0;
		const observers = h.handlers["tool_call"] ?? [];

		// A nested call (parentToolCallId set) emits fromCodemode and a suffixed reason.
		await observers[0]({ toolName: "bash", input: { command: "ls" }, toolCallId: "parent/1", parentToolCallId: "parent" }, ctx);
		const nested = h.emitted.filter(([c]) => c === "guard:decision").at(-1)?.[1] as { action: string; reason: string; fromCodemode: boolean };
		assert.equal(nested.fromCodemode, true);
		assert.match(nested.reason, /\(from codemode script\)$/);

		// A nested id shape alone (no parentToolCallId) is also labeled, matching
		// the execute() path where the parent field is unavailable.
		h.emitted.length = 0;
		await observers[0]({ toolName: "bash", input: { command: "ls" }, toolCallId: "parent/2" }, ctx);
		const byShape = h.emitted.filter(([c]) => c === "guard:decision").at(-1)?.[1] as { reason: string; fromCodemode: boolean };
		assert.equal(byShape.fromCodemode, true);
		assert.match(byShape.reason, /\(from codemode script\)$/);

		// The debug notify carries the same suffix.
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("debug on", ctx);
		await observers[0]({ toolName: "bash", input: { command: "ls" }, toolCallId: "parent/3", parentToolCallId: "parent" }, ctx);
		assert.match(h.notifications.at(-1) ?? "", /\(from codemode script\)\)$/);
	});
});

test("harness: tool_call observer errors never break the call", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-err-");
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		const observers = h.handlers["tool_call"] ?? [];
		// A broken notify (debug on) must not throw out of the hook.
		h.notifications.length = 0;
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		await h.commandHandlers.get("guard")!("debug on", ctx);
		(ctx.ui as { notify: (m: string) => void }).notify = () => { throw new Error("ui gone"); };
		const result = await observers[0]({ toolName: "bash", input: { command: "ls" } }, ctx) as { block?: boolean } | undefined;
		// Nothing escapes the hook: never a thrown notify failure.
		assert.equal(result, undefined);
	});
});

test("harness: /guard profile and cycle shortcut", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-cmd-");
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		const handler = h.commandHandlers.get("guard");
		assert.ok(handler, "/guard command registered");
		h.emitted.length = 0;

		await handler("profile yolo", ctx);
		assert.ok(h.notifications.some((n) => /Profile: yolo/.test(n)));
		const yoloEvent = h.emitted.filter(([c]) => c === "guard:profile").at(-1)?.[1] as { profile: string };
		assert.equal(yoloEvent.profile, "yolo");
		assert.match(h.status.get("guard") ?? "", /yolo/);
		assert.ok(h.shortcuts.some((s) => s.shortcut === "ctrl+alt+g"), "ctrl+alt+g is the default cycle hotkey");
		await h.shortcuts[0]!.handler(ctx);
		assert.ok(h.notifications.some((n) => /Profile: readonly/.test(n)), "cycling from yolo goes to readonly");

		// The retired ack subcommand is no longer recognized.
		h.notifications.length = 0;
		await handler("ack", ctx);
		assert.ok(h.notifications.some((n) => /Unknown subcommand "ack"/.test(n)));
	});
});

test("harness: /guard debug on produces observe notifications", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-debug-");
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		const handler = h.commandHandlers.get("guard");
		const observers = h.handlers["tool_call"] ?? [];
		h.notifications.length = 0;
		await observers[0]({ toolName: "bash", input: { command: "ls" } }, ctx);
		assert.equal(h.notifications.length, 0, "debug off: no notifications");
		await handler!("debug on", ctx);
		h.notifications.length = 0;
		await observers[0]({ toolName: "bash", input: { command: "ls" } }, ctx);
		assert.equal(h.notifications.length, 1);
		assert.match(h.notifications[0], /\[guard enforce\] bash: allow \(/);
		await handler!("debug off", ctx);
		h.notifications.length = 0;
		await observers[0]({ toolName: "bash", input: { command: "ls" } }, ctx);
		assert.equal(h.notifications.length, 0);
	});
});

test("harness: /guard migrate dry writes nothing", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-mig-dry-cwd-");
		fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".pi", "pi-tool-permissions.local.json"), JSON.stringify({ allow: ["Bash(dotnet build *)"] }), "utf8");
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("migrate dry", ctx);
		assert.ok(h.notifications.some((n) => /migrate \(dry\)/.test(n)));
		assert.ok(h.notifications.some((n) => /bash\(dotnet build \*\)/.test(n)), "the report shows the converted rule");
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "dry writes nothing");
		assert.equal(fs.existsSync(userConfigPath(process.env.HOME as string)), false, "dry writes nothing to the user scope");
	});
});

test("harness: /guard migrate with a confirm choice writes both scopes idempotently", async () => {
	await withTempHome(async () => {
		const home = process.env.HOME as string;
		const h = makeHarness();
		const cwd = makeTempDir("guard-mig-write-cwd-");
		fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".pi", "pi-tool-permissions.local.json"), JSON.stringify({ allow: ["Bash(dotnet build *)"] }), "utf8");
		fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
		fs.writeFileSync(path.join(home, ".pi", "agent", "pi-tool-permissions.json"), JSON.stringify({ allow: ["Bash(git status*)"], readAllowPaths: ["/tmp/docs"] }), "utf8");
		const ctx = harnessCtx(h, cwd, "Write");
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		h.notifications.length = 0;
		ctx.ui.select = async () => {
			assert.ok(h.notifications.some((message) => message.includes("rule(s)/setting(s) converted")), "preview is shown before the confirmation dialog");
			assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "preview precedes writes");
			return "Write";
		};
		await h.commandHandlers.get("guard")!("migrate", ctx);
		ctx.ui.select = async () => "Write";
		const projectCfg = JSON.parse(fs.readFileSync(projectConfigPath(cwd), "utf8")) as { allow?: string[]; hostBash?: unknown };
		assert.deepEqual(projectCfg.allow, ["bash(dotnet build *)"], "project scope written to top-level allow");
		assert.equal(projectCfg.hostBash, undefined);
		const userCfg = JSON.parse(fs.readFileSync(userConfigPath(home), "utf8")) as { allow?: string[]; readRoots?: string[]; hostBash?: unknown };
		assert.deepEqual(userCfg.allow, ["bash(git status*)"], "user scope written to top-level allow");
		assert.equal(userCfg.hostBash, undefined);
		assert.deepEqual(userCfg.readRoots, ["/tmp/docs"], "readAllowPaths became readRoots");
		assert.ok(h.notifications.some((n) => /wrote \d+ new entr/.test(n)));
		assert.ok(h.notifications.some((n) => /union with dedupe/.test(n)));

		// Second run with Cancel: files unchanged.
		const before = fs.readFileSync(projectConfigPath(cwd), "utf8");
		const ctxCancel = harnessCtx(h, cwd, "Cancel");
		await h.commandHandlers.get("guard")!("migrate", ctxCancel);
		assert.ok(h.notifications.some((n) => /cancelled/.test(n)));
		assert.equal(fs.readFileSync(projectConfigPath(cwd), "utf8"), before);

		// Second run with Write: adds nothing.
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("migrate", ctx);
		assert.ok(h.notifications.some((n) => /wrote 0 new entries/.test(n)), "re-running adds nothing");
	});
});

test("migration confirmation from a replaced session expires even when the new epoch has the same number", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-migrate-stale-session-");
		fs.mkdirSync(path.join(cwd, ".pi"));
		fs.writeFileSync(path.join(cwd, ".pi/pi-tool-permissions.local.json"), JSON.stringify({ allow: ["Bash(echo imported)"] }));
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let show!: () => void;
		const shown = new Promise<void>((resolve) => { show = resolve; });
		ctx.ui.select = async (_title?: string, _options?: string[], opts?: { signal?: AbortSignal }) => {
			show();
			if (opts?.signal?.aborted) return undefined;
			return new Promise<string>((resolve) => {
				opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
			});
		};
		const migrating = h.commandHandlers.get("guard")!("migrate", ctx);
		await shown;
		// Cancellation settles automatically when the replacement session starts.
		await h.handlers.session_start[0]({}, ctx);
		await migrating;
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false);
		assert.ok(h.notifications.some((message) => /migration expired/.test(message)));
	});
});

test("harness: /guard list and reload report the effective policy", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-list-");
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		const list = h.notifications.join("\n");
		assert.match(list, /profile \(this session\): work/);
		assert.doesNotMatch(list, /sandbox:|workspace:|discovery|shared scratch/);
		assert.match(list, /persistent host-shell rules: 0 deny, 0 ask, 0 allow/);
		assert.match(list, /debug: off/);
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("reload", ctx);
		assert.ok(h.notifications.some((n) => /config reloaded/.test(n)));
		// help mentions enforcement and observe-only boundaries.
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("help", ctx);
		assert.match(h.notifications.join("\n"), /ENFORCES bash, read, write\/edit, web_fetch, MCP, and enrolled structured tools; other tools remain observe-only/);
				assert.doesNotMatch(h.notifications.join("\n"), /\/guard ack/);
	});
});

test("harness: a user gondolin key warns once at session start and discovery keys are ignored silently", async () => {
	await withTempHome(async () => {
		const home = process.env.HOME as string;
		fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
		fs.writeFileSync(userConfigPath(home), JSON.stringify({ gondolin: true, discoveryMatchCap: 9 }), "utf8");
		const h = makeHarness();
		const ctx = harnessCtx(h, makeTempDir("guard-harness-gondolin-"));
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		assert.equal(h.notifications.filter((n) => /"gondolin" is a legacy v1 key/.test(n)).length, 1);
		assert.ok(!h.notifications.some((n) => /discovery/.test(n)), "retired discovery keys are silent");
	});
});

test("before_agent_start injects guard_guidelines and guard does not register bash", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-loadout-");
		const ctx = harnessCtx(h, cwd);
		assert.equal(h.registeredTools.has("bash"), false);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		const sections: Record<string, string> = {};
		for (const handler of h.handlers["before_agent_start"] ?? []) await handler({ systemPromptOptions: { sections } }, ctx);
		assert.match(sections.guard_guidelines ?? "", /Prefer structured tools over raw bash/);
		assert.match(sections.guard_guidelines ?? "", /gh_read and git_read/);
		assert.match(sections.guard_guidelines ?? "", /expand \$VAR or \$\(\.\.\.\)/);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("registered tools own request_read_access and reject calls before session initialization", async () => {
	const h = makeHarness();
	assert.deepEqual([...h.registeredTools.keys()].sort(), ["request_read_access"]);
	const ctx = harnessCtx(h, makeTempDir("guard-uninitialized-"));
	const result = await h.handlers.tool_call[0]({ toolName: "bash", input: {} }, ctx) as { block: boolean };
	assert.equal(result.block, true);
	await assert.rejects(h.registeredTools.get("request_read_access")!.execute("id", { path: "/tmp/x" }, undefined, undefined, ctx), /not initialized/);
});

test("bash honors HostBash rules and fixed identities", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-raw-rules-");
		fs.mkdirSync(path.join(cwd, ".pi"));
		fs.writeFileSync(projectConfigPath(cwd), JSON.stringify({ deny: ["bash(echo blocked)"], ask: ["bash(echo asked)"] }));
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		await h.commandHandlers.get("guard")!("profile yolo", ctx);
		// The misleading toolClasses entry cannot reclassify bash.
		await assert.rejects(execBash(h, "echo blocked", ctx), /deny rule/);
		const blocked = await h.handlers.tool_call[0]({ toolName: "bash", input: { command: "echo blocked" } }, ctx) as { block: boolean };
		assert.equal(blocked.block, true);
		await assert.rejects(execBash(h, "echo asked", ctx), /denied/);
		
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("explicit asks offer once/deny only; fallback saves exact effective rules", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-dialog-");
		fs.mkdirSync(path.join(cwd, ".pi"));
		fs.writeFileSync(projectConfigPath(cwd), JSON.stringify({ ask: ["bash(echo asked)"] }));
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let offered: string[] = [];
		ctx.ui.select = async (_title?: string, options?: string[]) => { offered = options ?? []; return "Deny (steer)"; };
		await assert.rejects(execBash(h, "echo asked", ctx), /denied/);
		assert.deepEqual(offered, ["Allow once", "Deny (steer)"], "capability-limited hosts keep once actions only");
		assert.ok(!offered.some((o) => o.startsWith("Switch to")), "an explicit ask still prompts under trusted, so no rung qualifies");
		// With owned stages, the explicit ask still permits deny saves
		// but never allow saves, and the whole-call exact rule saves through the editor.
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1]); // "Save deny (project)"
		await assert.rejects(execBash(h, "echo asked", ctx), /denied/);
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "picker", "editor"]);
		assert.doesNotMatch(overlays[0].text, /Save allow/, "explicit ask never offers allow saves");
		assert.deepEqual(JSON.parse(fs.readFileSync(projectConfigPath(cwd), "utf8")).deny, ["bash(/^echo asked$/)"]);
		const saveOverlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2]); // 1-keypress "Save allow (project)"
		const result = await execBash(h, "touch guard-harness-probe", ctx);
		assert.equal(saveOverlays[0].kind, "selector");
		assert.equal(result.structuredContent.exit_code, 0);
		const saved = JSON.parse(fs.readFileSync(projectConfigPath(cwd), "utf8"));
		assert.deepEqual(saved.ask, ["bash(echo asked)"]);
		assert.deepEqual(saved.allow, ["bash(touch guard-harness-probe)"]);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("compound suggestions are hidden unless the complete call is authorized", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-dialog-compound-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let offered: string[] = [];
		ctx.ui.select = async (_title?: string, options?: string[]) => { offered = options ?? []; return "Deny (steer)"; };
		await assert.rejects(execBash(h, "touch guard-harness-probe; touch guard-harness-probe-2", ctx), /denied/);
		assert.ok(offered.includes("Allow once") && offered.includes("Deny (steer)"));
		assert.ok(!offered.includes("Edit rule..."));
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});


test("an inherited session is never offered the computed switch", async () => {
	await withTempHome(async () => {
		// The factory parses PI_GUARD_INHERIT once, so it must be set before makeHarness.
		await withInheritanceEnv(serializeInheritance("work", "nonce-1"), async () => {
			const h = makeHarness();
			const cwd = makeTempDir("guard-inherited-switch-");
			const ctx = harnessCtx(h, cwd);
			await h.handlers.session_start[0]({}, ctx);
			let offered: string[] = [];
			ctx.ui.select = async (_title?: string, options?: string[]) => { offered = options ?? []; return "Deny (steer)"; };
			await assert.rejects(execBash(h, "touch guard-harness-probe", ctx), /denied/);
			assert.ok(!offered.some((o) => o.startsWith("Switch to")), `a child cannot escalate through the dialog: ${offered.join(", ")}`);
			assert.ok(offered.includes("Allow once") && offered.includes("Deny (steer)"));
		});
	});
});

test("aborting a pending owned approval never saves its rule", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-aborted-approval-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let show!: () => void;
		let answer!: (choice: string) => void;
		const shown = new Promise<void>((resolve) => { show = resolve; });
		ctx.ui.select = async (_title?: string, _options?: string[], opts?: { signal?: AbortSignal }) => {
			show();
			if (opts?.signal?.aborted) return undefined;
			return new Promise<string>((resolve) => {
				answer = (choice) => resolve(choice);
				opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
			});
		};
		const abort = new AbortController();
		const executing = execBash(h, "touch guard-harness-probe", ctx, abort.signal);
		void executing.catch(() => {});
		await shown;
		abort.abort();
		answer("Save for project");
		await assert.rejects(executing, /cancel|abort/);
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false);
	});
});

test("stale approvals save nothing and headless dialogs fail closed", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-dialog-stale-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let show!: () => void;
		const shown = new Promise<void>((resolve) => { show = resolve; });
		ctx.ui.select = async (_title?: string, _options?: string[], opts?: { signal?: AbortSignal }) => {
			show();
			if (opts?.signal?.aborted) return undefined;
			return new Promise<string>((resolve) => {
				opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
			});
		};
		const pending = execBash(h, "touch guard-harness-probe", ctx);
		void pending.catch(() => {});
		await shown;
		// Cancellation settles automatically; no manual answer is needed.
		await h.commandHandlers.get("guard")!("profile readonly", ctx);
		await assert.rejects(pending, /expired/);
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false);
		await h.commandHandlers.get("guard")!("profile work", ctx);
		ctx.hasUI = false;
		await assert.rejects(execBash(h, "touch guard-harness-probe", ctx), /non-interactive|headless/);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

// ── Enforced write/edit (settled 2026-10-16 design) ─────────────────────────

test("enforced write/edit: allow once runs, deny once blocks with steering, esc blocks", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-enforce-");
		const observers = h.handlers["tool_call"] ?? [];
		// Allow once on an out-of-root write.
		const allowCtx = harnessCtx(h, cwd, "Allow once");
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, allowCtx);
		const result = await observers[0]({ toolName: "edit", input: { path: "/etc/hosts" } }, allowCtx);
		assert.equal(result, undefined, "allow once lets the call run");
		// Deny (steer) with a steering instruction.
		const denyCtx = harnessCtx(h, cwd, "Deny (steer)", "write the test first instead");
		const denied = await observers[0]({ toolName: "edit", input: { path: "/etc/hosts" } }, denyCtx);
		assert.deepEqual(denied, { block: true, reason: "guard: write/edit denied" });
		assert.deepEqual(h.steering, [{ text: "write the test first instead", deliverAs: "steer" }]);
		// esc (selector cancellation): non-explicit deny, no steering.
		const escCtx = harnessCtx(h, cwd);
		const esc = await observers[0]({ toolName: "edit", input: { path: "/etc/hosts" } }, escCtx);
		assert.deepEqual(esc, { block: true, reason: "guard: write/edit denied" });
		assert.equal(h.steering.length, 1, "selector cancellation skips steering");
	});
});


test("enforced write/edit: out-of-root and protected prompts never offer the switch; headless denies", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-noswitch-");
		const observers = h.handlers["tool_call"] ?? [];
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		// Record the selector options through a wrapper around ui.select.
		const seen: string[][] = [];
		(ctx.ui as Record<string, unknown>).select = async (_title: string, options: string[]) => {
			seen.push(options);
			return undefined;
		};
		const outOfRoot = await observers[0]({ toolName: "edit", input: { path: "/etc/hosts" } }, ctx);
		assert.deepEqual(outOfRoot, { block: true, reason: "guard: write/edit denied" });
		assert.ok(seen[0].includes("Deny (steer)"));
		
		const protectedWrite = await observers[0]({ toolName: "edit", input: { path: path.join(cwd, "AGENTS.md") } }, ctx);
		assert.deepEqual(protectedWrite, { block: true, reason: "guard: write/edit denied" });
		
		// Headless contexts deny without a dialog: resolveDecision collapses
		// non-interactive prompts to deny before enforcement sees them.
		const headless = { ...ctx, hasUI: false, mode: "rpc" };
		const headlessResult = await observers[0]({ toolName: "edit", input: { path: "/etc/hosts" } }, headless);
		assert.equal(headlessResult?.block, true);
		assert.match((headlessResult as { reason: string }).reason, /non-interactive session/);
		assert.equal(seen.length, 2, "headless denial opens no dialog");
	});
});

test("enforced write/edit: nested calls label the dialog title with the codemode origin", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-nested-write-");
		const observers = h.handlers["tool_call"] ?? [];
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		// Record dialog titles through a wrapper around ui.select.
		const titles: string[] = [];
		(ctx.ui as Record<string, unknown>).select = async (title: string) => { titles.push(title); return undefined; };
		// A top-level write: no suffix in the title.
		await observers[0]({ toolName: "write", input: { path: "/etc/hosts", content: "x" }, toolCallId: "call-1" }, ctx);
		assert.doesNotMatch(titles[0], /codemode/);
		// A nested write: the title's Why line carries the suffix.
		await observers[0]({ toolName: "write", input: { path: "/etc/hosts", content: "y" }, toolCallId: "parent/1", parentToolCallId: "parent" }, ctx);
		assert.equal(titles.length, 2, "exactly one dialog per call; a skipped selector would misindex the titles array");
		assert.match(titles[1], /Why: .*\(from codemode script\)$/);
	});
});

test("enforced write/edit: research denies without a dialog; a default child cannot self-escalate", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-harness-research-");
		const observers = h.handlers["tool_call"] ?? [];
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		await h.commandHandlers.get("guard")!("profile readonly", ctx);
		const seen: string[][] = [];
		(ctx.ui as Record<string, unknown>).select = async (_title: string, options: string[]) => {
			seen.push(options);
			return undefined;
		};
		const result = await observers[0]({ toolName: "edit", input: { path: path.join(cwd, "a.ts") } }, ctx);
		assert.deepEqual(result, { block: true, reason: "guard: write-reversible denied in readonly" });
		assert.equal(seen.length, 0, "research denies with no dialog");
	});
});

// ── Per-step allow saves: re-prompt loop, notifications, cancellation ────────

const COMPOUND = "touch guard-harness-probe && touch guard-harness-probe-2";
const savedRules = (cwd: string): string[] => {
	const cfg = JSON.parse(fs.readFileSync(projectConfigPath(cwd), "utf8")) as { allow?: string[]; deny?: string[] };
	return cfg.allow ?? [];
};

test("per-step allow save: partial commit re-prompts with the saved step allowed, then Allow once completes", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-perstep-partial-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		// Default picker action toggles the highlighted (preselected) first step
		// off, so only the second prompting step is saved.
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2, 0]); // "Save allow (project)" -> "Allow once"
		const result = await execBash(h, COMPOUND, ctx);
		assert.equal(result.structuredContent.exit_code, 0, "the compound command executed after the second dialog");
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "picker", "editor", "selector"], "a fresh approval dialog followed the partial save");
		assert.match(overlays[1].text, /Select the steps to allow \(project\)/, "the picker opened over the breakdown steps");
		assert.match(overlays[1].text, /◉ touch guard-harness-probe/, "prompting steps start preselected");
		const saved = savedRules(cwd);
		assert.deepEqual(saved, ["bash(touch guard-harness-probe-2)"], "exactly the selected step's rule was saved");
		// The fresh dialog recomputes the breakdown: the saved step is allowed context.
		assert.ok(overlays[3].text.includes("[✓] touch guard-harness-probe-2"), "the saved step now shows as allowed", overlays[3].text);
		assert.ok(overlays[3].text.includes("» [?] touch guard-harness-probe"), "the unselected step still prompts");
		const saveNotices = h.notifications.filter((n) => /saved \d+ allow rule/.test(n));
		assert.equal(saveNotices.length, 1, "exactly one save notification");
		assert.match(saveNotices[0], /saved 1 allow rule\(s\) for project \(/);
		assert.match(saveNotices[0], /guard\.local\.json/);
		assert.match(saveNotices[0], /; 1 step\(s\) still prompt/);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("per-step allow save: full coverage commits once, executes, and omits the still-prompt clause", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-perstep-full-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2]); // "Save allow (project)"
		const result = await execBash(h, "touch guard-harness-probe", ctx);
		assert.equal(result.structuredContent.exit_code, 0, "the call executed without a further prompt");
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "editor"], "save executes via editor without a second dialog");
		assert.deepEqual(savedRules(cwd), ["bash(touch guard-harness-probe)"]);
		const saveNotices = h.notifications.filter((n) => /saved \d+ allow rule/.test(n));
		assert.equal(saveNotices.length, 1);
		assert.doesNotMatch(saveNotices[0], /still prompt/);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("per-step allow save: picker esc returns to the menu; Allow once then executes and saves nothing", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-perstep-picker-esc-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2, 0], { picker: (c) => c.handleInput("\x1b") });
		const result = await execBash(h, COMPOUND, ctx);
		assert.equal(result.structuredContent.exit_code, 0, "Allow once executed after returning to the menu");
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "picker", "selector"], "the menu was reopened after the picker esc");
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "nothing was written");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("per-step allow save: editor cancellation returns to the menu; Allow once then executes and saves nothing", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-perstep-editor-esc-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2, 0], { editor: (c) => c.handleInput("\x1b") });
		const result = await execBash(h, COMPOUND, ctx);
		assert.equal(result.structuredContent.exit_code, 0, "Allow once executed after returning to the menu");
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "picker", "editor", "selector"]);
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "nothing was saved");
		assert.equal(h.notifications.some((n) => /saved \d+/.test(n)), false, "no save notification");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("per-step allow save: cancellation after the commit keeps the rule but never executes", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-perstep-abort-after-commit-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const abort = new AbortController();
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2], {
			// Answer the first menu ("Save allow (project)"),
			// then abort during the fresh dialog's selector.
			selector: (component, index) => {
				if (index === 0) {
					for (let i = 0; i < 2; i++) component.handleInput("\u001b[B");
					component.handleInput("\r");
					return;
				}
				abort.abort();
			},
		});
		await assert.rejects(
			execBash(h, COMPOUND, ctx, abort.signal),
			/abort|cancel|expired/,
		);
		assert.ok(overlays.length >= 4, "the fresh dialog opened before the cancellation");
		assert.deepEqual(savedRules(cwd), ["bash(touch guard-harness-probe-2)"], "the committed rule persists");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("per-step allow save: an external policy change between iterations expires the fresh dialog", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-perstep-external-change-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let secondSelector = false;
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2], {
			selector: (component, index) => {
				if (index === 0) {
					for (let i = 0; i < 2; i++) component.handleInput("\u001b[B");
					component.handleInput("\r");
					return;
				}
				secondSelector = true;
				// Out-of-band policy change while the fresh dialog is open.
				void h.commandHandlers.get("guard")!("profile readonly", ctx);
			},
		});
		await assert.rejects(
			execBash(h, COMPOUND, ctx),
			/expired|readonly/,
		);
		assert.equal(secondSelector, true, "the fresh dialog opened before the external change");
		assert.deepEqual(savedRules(cwd), ["bash(touch guard-harness-probe-2)"], "the first save persists");
		assert.equal(overlays.filter((o) => o.kind === "editor").length, 1, "no further save was committed");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("initial selector esc denies without saving or executing; deny saves now announce themselves", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-perstep-deny-notify-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		{
			const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [], { selector: (c) => c.handleInput("\x1b") });
			await assert.rejects(execBash(h, COMPOUND, ctx), /denied/);
			assert.deepEqual(overlays.map((o) => o.kind), ["selector"], "esc on the first selector denies immediately");
			assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "nothing was saved");
			assert.equal(h.notifications.some((n) => /saved \d+/.test(n)), false);
		}
		h.notifications.length = 0;
		{
			// Deny save: "Save deny (project)" (4).
			installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [4]);
			await assert.rejects(execBash(h, "touch guard-harness-probe", ctx), /denied/);
			const denyNotices = h.notifications.filter((n) => /saved \d+ deny rule/.test(n));
			assert.equal(denyNotices.length, 1, "the previously silent deny save now announces itself");
			assert.match(denyNotices[0], /saved 1 deny rule\(s\) for project \(/);
			assert.doesNotMatch(denyNotices[0], /still prompt/);
			const cfg = JSON.parse(fs.readFileSync(projectConfigPath(cwd), "utf8")) as { deny?: string[] };
			assert.deepEqual(cfg.deny, ["bash(/^touch guard-harness-probe$/)"]);
		}
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

// ── Session host-shell grants ("Allow for this session") ──────────────────────

test("session allow grants memory-only rules, runs matching commands without a dialog, and writes no config", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-session-allow-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		// "Allow for this session" at index 1.
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1]);
		const result = await execBash(h, "touch guard-harness-probe", ctx);
		assert.equal(result.structuredContent.exit_code, 0, "the granted call still executes");
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "editor"]);
		assert.match(overlays[0].text, /Allow for this session/, "the session action is offered");
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "no project config was written");
		assert.equal(fs.existsSync(userConfigPath(process.env.HOME!)), false, "no user config was written");
		const notices = h.notifications.filter((n) => /granted for this session/.test(n));
		assert.equal(notices.length, 1, "the grant is announced");
		assert.match(notices[0], /memory only, nothing was written to the config/);
		// The same command now runs with no dialog at all.
		const again = await execBash(h, "touch guard-harness-probe", ctx);
		assert.equal(again.structuredContent.exit_code, 0);
		assert.equal(overlays.length, 2, "no further dialog opened");
		// /guard list reports the session rules separately from the persistent ones.
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		const list = h.notifications.join("\n");
		assert.match(list, /persistent host-shell rules: 0 deny, 0 ask, 0 allow/, "persistent rules stay zero");
		assert.ok(list.includes(`session host-shell grants (this session only, never written to config): 1 allow @ ${cwd}`));
		assert.match(list, /session rules in force here: bash\(touch guard-harness-probe\)/);
		// Child isolation: the subagent handshake still carries the profile only, never
		// the parent's session grants.
		h.emitted.length = 0;
		h.eventListeners["guard:subagent-snapshot-request"][0]({ id: "sub-1", cwd });
		const ack = h.emitted.find(([name]) => name === "guard:subagent-snapshot-ack")![1] as Record<string, unknown>;
		assert.deepEqual(Object.keys(ack).sort(), ["id", "ok", "profile", "version"], "the snapshot payload has no rule field");
		assert.equal(ack.ok, true);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("session allow survives tree navigation, reloads, and profile changes, and is discarded by a fresh session", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-session-lifetime-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1]);
		await execBash(h, "touch guard-session-probe", ctx);
		assert.equal(overlays.length, 2);
		const runSilently = async (label: string) => {
			const before = overlays.length;
			const run = await execBash(h, "touch guard-session-probe", ctx);
			assert.equal(run.structuredContent.exit_code, 0, label);
			assert.equal(overlays.length, before, `${label}: no dialog`);
		};
		await h.handlers.session_tree[0]({}, ctx);
		await runSilently("after a tree replacement");
		await h.commandHandlers.get("guard")!("reload", ctx);
		await runSilently("after a config reload");
		await h.commandHandlers.get("guard")!("profile auto", ctx);
		await h.commandHandlers.get("guard")!("profile work", ctx);
		await runSilently("after profile changes");
		// A fresh session start clears the grants: the command prompts again and the
		// session action is gone from the menu.
		await h.handlers.session_start[0]({}, ctx);
		const afterFresh = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [], { selector: (component: any) => component.handleInput("\x1b") });
		await assert.rejects(execBash(h, "touch guard-session-probe", ctx), /denied/);
		// The rejected call proves the rules are gone; the action itself stays
		// available, since eligibility is about creating a grant, not about having one.
		assert.match(afterFresh[0].text, /Save allow \(project\)/, "persistent saves are offered again");
		assert.match(afterFresh[0].text, /Allow for this session/, "a new session grant can still be created");
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		assert.match(h.notifications.join("\n"), /session host-shell grants \(this session only, never written to config\): \(none\)/);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("session allow is scoped to the granting workspace and its descendants; another workspace stays dormant", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const parent = makeTempDir("guard-session-scope-");
		const origin = path.join(parent, "origin");
		const descendant = path.join(origin, "nested");
		const other = path.join(parent, "other");
		for (const dir of [origin, descendant, other]) fs.mkdirSync(dir, { recursive: true });
		const ctx = harnessCtx(h, origin);
		await h.handlers.session_start[0]({}, ctx);
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1]);
		await execBash(h, "touch guard-scope-probe", ctx);
		assert.equal(overlays.length, 2);
		// A descendant workspace keeps the grant active (session_tree reloads the
		// config for the new cwd and rebuilds the runtime policy).
		ctx.cwd = descendant;
		await h.handlers.session_tree[0]({}, ctx);
		const inDescendant = await execBash(h, "touch guard-scope-probe", ctx);
		assert.equal(inDescendant.structuredContent.exit_code, 0);
		assert.equal(overlays.length, 2, "a descendant runs silently");
		// A sibling workspace is out of scope: the command prompts again and the
		// session action is no longer eligible there (the current policy allows it,
		// so no allow plan exists).
		ctx.cwd = other;
		await h.handlers.session_tree[0]({}, ctx);
		const sibling = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [], { selector: (component: any) => component.handleInput("\x1b") });
		await assert.rejects(execBash(h, "touch guard-scope-probe", ctx), /denied/);
		assert.match(sibling[0].text, /Allow Bash\?/, "the sibling command prompts: the origin grant is dormant here");
		assert.match(sibling[0].text, /touch guard-scope-probe/, "the sibling prompt shows the command");
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		const list = h.notifications.join("\n");
		assert.match(list, /dormant/, "the out-of-scope record is reported as dormant");
		assert.doesNotMatch(list, /session rules in force here/, "no session rule applies in the sibling workspace");
		// Returning to the granting workspace reactivates the record.
		ctx.cwd = origin;
		await h.handlers.session_tree[0]({}, ctx);
		const back = await execBash(h, "touch guard-scope-probe", ctx);
		assert.equal(back.structuredContent.exit_code, 0);
		assert.equal(overlays.length, 2, "the origin runs silently again");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("session rules never leak into a persistent save", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-session-noleak-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const sessionOverlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1]); // "Allow for this session"
		await execBash(h, "touch guard-session-probe-one", ctx);
		assert.equal(sessionOverlays.length, 2);
		// Byte-level isolation: neither scope wrote anything for the session grant.
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "the project config is untouched by the session grant");
		assert.equal(fs.existsSync(userConfigPath(process.env.HOME!)), false, "the user config is untouched by the session grant");
		// A later persistent allow save for a different command writes only its own
		// reviewed rules, never the session grant.
		installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2]); // "Save allow for project"
		await execBash(h, "touch guard-session-probe-two", ctx);
		const saved = savedRules(cwd);
		assert.deepEqual(saved, ["bash(touch guard-session-probe-two)"], "only the reviewed persistent rule was written");
		assert.ok(!saved.some((rule) => rule.includes("guard-session-probe-one")), "the session rule is absent from disk");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("the session action is hidden when the granting workspace identity cannot be resolved", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = path.join(makeTempDir("guard-session-unresolved-"), "gone");
		fs.mkdirSync(cwd);
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		// The workspace no longer resolves, so no session grant could be installed: the
		// action is hidden before the dialog rather than offered and then failed.
		fs.rmdirSync(cwd);
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [], { selector: (component: any) => component.handleInput("\x1b") });
		await assert.rejects(execBash(h, "touch guard-session-probe-unresolved", ctx), /denied/);
		assert.match(overlays[0].text, /Save allow \(project\)/, "persistent allow saves stay offered");
		assert.doesNotMatch(overlays[0].text, /Allow for this session/, "the session action is hidden");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("session allow fails closed when the workspace identity disappears before the commit", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-session-vanish-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1], {
			// Remove the workspace while the editor is open: the commit-time identity
			// re-resolution must fail closed, granting and executing nothing.
			editor: (component: any) => {
				fs.rmdirSync(cwd);
				component.handleInput("\r");
			},
		});
		await assert.rejects(
			execBash(h, "touch guard-session-probe-vanish", ctx),
			/workspace identity could not be resolved/,
		);
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "editor"], "the interaction completed before the commit failed");
		assert.equal(h.notifications.some((n) => /granted for this session/.test(n)), false, "no grant was announced");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("aborting a session grant after its commit keeps the rules but never executes the stale call", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-session-abort-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const abort = new AbortController();
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1], {
			// The first menu opens "Allow for this session"
			// with a partial selection (second step only); the fresh dialog is aborted.
			selector: (component: any, index: number) => {
				if (index === 0) {
					component.handleInput("\u001b[B");
					component.handleInput("\r");
					return;
				}
				abort.abort();
			},
			picker: (component: any) => {
				// Deselect the preselected first step so only the second is granted.
				component.handleInput(" ");
				component.handleInput("\r");
			},
		});
		await assert.rejects(
			execBash(h, COMPOUND, ctx, abort.signal),
			/abort|cancel|expired/,
		);
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "picker", "editor", "selector"], "the grant committed, then the fresh dialog opened before the abort");
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "nothing was written to disk");
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		assert.match(h.notifications.join("\n"), /session rules in force here: bash\(touch guard-harness-probe-2\)/, "the partial grant persists for the session");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("session allow: a partial grant re-prompts and the second dialog completes the call", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-session-partial-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		// First menu: "Allow for this session". The picker's default action toggles
		// the preselected first step off, so only the second prompting step is
		// granted; the fresh dialog then answers "Allow once" (index 0).
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1, 0]);
		const result = await execBash(h, COMPOUND, ctx);
		assert.equal(result.structuredContent.exit_code, 0, "the compound command executed after the second dialog");
		assert.deepEqual(overlays.map((o) => o.kind), ["selector", "picker", "editor", "selector"], "a fresh approval dialog followed the partial grant");
		assert.ok(overlays[3].text.includes("» [?] touch guard-harness-probe"), "the unselected step still prompts in the fresh breakdown", overlays[3].text);
		assert.equal(fs.existsSync(projectConfigPath(cwd)), false, "the grant stayed in memory");
		const notices = h.notifications.filter((n) => /granted for this session/.test(n));
		assert.equal(notices.length, 1, "exactly one grant notification");
		assert.match(notices[0], /; 1 step\(s\) still prompt/);
		// Exactly the selected step's rule was granted, and it applies on its own.
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		assert.match(h.notifications.join("\n"), /session rules in force here: bash\(touch guard-harness-probe-2\)/);
		const standalone = await execBash(h, "touch guard-harness-probe-2", ctx);
		assert.equal(standalone.structuredContent.exit_code, 0, "the granted step runs on its own");
		assert.equal(overlays.length, 4, "the granted rule needs no dialog");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("enforced web_fetch and MCP: allow/deny/prompt, interactive saves, headless deny, strict research, and exempt unknown-tool warnings", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-remote-enforce-");
		fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		fs.writeFileSync(
			projectConfigPath(cwd),
			JSON.stringify({
				allow: ["web_fetch(https://allowed.example.com/*)", "mcp__slack__read_channel"],
				deny: ["web_fetch(https://blocked.example.com/*)", "mcp__slack__delete_channel"],
			}),
			"utf8",
		);
		const ctx = harnessCtx(h, cwd);
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);

		// web_fetch, mcp, and mcp__* rules never emit unknown-structured-tool warnings.
		assert.equal(
			h.notifications.some((n) => n.includes("matches no structured tool enrolled")),
			false,
			"web_fetch and MCP rules are exempt from unknown-structured-tool warnings",
		);

		const toolCall = h.handlers["tool_call"][0];

		// Policy allow runs without prompting; policy deny blocks.
		assert.equal(await toolCall({ toolName: "web_fetch", toolCallId: "wf-1", input: { url: "https://allowed.example.com/docs" } }, ctx), undefined);
		const wfBlocked = await toolCall({ toolName: "web_fetch", toolCallId: "wf-2", input: { url: "https://blocked.example.com/a" } }, ctx);
		assert.equal(wfBlocked?.block, true);
		assert.match(wfBlocked?.reason ?? "", /matched web_fetch deny rule/);

		assert.equal(await toolCall({ toolName: "mcp__slack__read_channel", toolCallId: "mcp-1", input: {} }, ctx), undefined);
		const mcpBlocked = await toolCall({ toolName: "mcp__slack__delete_channel", toolCallId: "mcp-2", input: {} }, ctx);
		assert.equal(mcpBlocked?.block, true);
		assert.match(mcpBlocked?.reason ?? "", /matched MCP deny rule/);

		// Unruled web_fetch "Save allow (project)" at index 2 saves web_fetch(https://new.example.com/*).
		const wfOverlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2]);
		assert.equal(await toolCall({ toolName: "web_fetch", toolCallId: "wf-3", input: { url: "https://new.example.com/page" } }, ctx), undefined);
		assert.deepEqual(wfOverlays.map((o) => o.kind), ["selector", "editor"]);
		assert.ok(savedRules(cwd).includes("web_fetch(https://new.example.com/*)"));
		assert.equal(await toolCall({ toolName: "web_fetch", toolCallId: "wf-4", input: { url: "https://new.example.com/other" } }, ctx), undefined);
		assert.equal(wfOverlays.length, 2, "saved rule authorizes follow-up call without dialog");

		// Unruled remote-write MCP strictly omits persistent saves; without editorAvailable it keeps once actions only.
		const mcpCtx = harnessCtx(h, cwd);
		let mcpOptions: string[] = [];
		mcpCtx.ui.select = async (_title?: string, options?: string[]) => {
			mcpOptions = options ?? [];
			return "Deny (steer)";
		};
		mcpCtx.ui.input = async () => "do not post to slack";
		const mcpDeny = await toolCall({ toolName: "mcp__slack__post_message", toolCallId: "mcp-3", input: { text: "hi" } }, mcpCtx);
		assert.equal(mcpDeny?.block, true);
		assert.deepEqual(mcpOptions, ["Allow once", "Deny (steer)"]);
		assert.ok(h.steering.some((m) => m.text === "do not post to slack"));

		// Headless mode denies unruled web_fetch and MCP prompts without dialog.
		const headlessCtx = harnessCtx(h, cwd);
		headlessCtx.hasUI = false;
		const headlessWf = await toolCall({ toolName: "web_fetch", toolCallId: "wf-5", input: { url: "https://unruled.example.com/x" } }, headlessCtx);
		assert.equal(headlessWf?.block, true);
		assert.match(headlessWf?.reason ?? "", /web_fetch/);
		assert.match(headlessWf?.reason ?? "", /non-interactive session/);
		const headlessMcp = await toolCall({ toolName: "mcp__github__create_issue", toolCallId: "mcp-4", input: {} }, headlessCtx);
		assert.equal(headlessMcp?.block, true);
		assert.match(headlessMcp?.reason ?? "", /mcp__github__create_issue/);
		assert.match(headlessMcp?.reason ?? "", /non-interactive session/);

		// Strict research: ignores allow rules for web_fetch and MCP, never offers Save allow.
		await h.commandHandlers.get("guard")!("profile readonly", ctx);
		let offeredResearch: string[] = [];
		ctx.ui = harnessCtx(h, cwd).ui;
		ctx.ui.select = async (_title?: string, options?: string[]) => { offeredResearch = options ?? []; return "Deny (steer)"; };
		const researchWf = await toolCall({ toolName: "web_fetch", toolCallId: "wf-6", input: { url: "https://unruled.example.com/x" } }, ctx);
		assert.equal(researchWf?.block, true);

		// Prompt records were written for enforcement actions.
		assert.ok(h.entries.some((e) => e.customType === "guard-prompt-v2" && (e.data as { tool: string }).tool === "web_fetch"));
		assert.ok(h.entries.some((e) => e.customType === "guard-prompt-v2" && (e.data as { tool: string }).tool === "mcp__slack__post_message"));

		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("harness: /guard migrate normalizes existing guard.json even without legacy pi-tool-permissions", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-mig-norm-harness-");
		fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		fs.writeFileSync(
			projectConfigPath(cwd),
			JSON.stringify({
				hostBash: { allow: ["HostBash(git status *)"] },
				webFetchAllow: ["https://docs.example.com/*"],
				toolClasses: { mcp__slack__read_channel: "remote-read" },
			}),
			"utf8",
		);
		const ctx = harnessCtx(h, cwd, "Write");
		for (const handler of h.handlers["session_start"] ?? []) await handler({}, ctx);
		assert.ok(h.notifications.some((n) => /"hostBash" is a legacy v1 key/.test(n)));
		assert.ok(h.notifications.some((n) => /"webFetchAllow" is a legacy v1 key/.test(n)));
		await h.commandHandlers.get("guard")!("migrate", ctx);
		const updated = JSON.parse(fs.readFileSync(projectConfigPath(cwd), "utf8")) as Record<string, unknown>;
		assert.deepEqual(updated.allow, ["bash(git status *)", "web_fetch(https://docs.example.com/*)", "mcp__slack__read_channel"]);
		assert.equal("hostBash" in updated, false);
		assert.equal("webFetchAllow" in updated, false);
		assert.equal("toolClasses" in updated, false);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("burst coalescing: Allow all N queued resolves matching queued calls, revalidates, and records allow-once for each", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-burst-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let releaseZero!: (choice: string) => void;
		let selectCalls = 0;
		(ctx.ui as Record<string, unknown>).select = async (_title: string, options: string[]) => {
			selectCalls++;
			if (selectCalls === 1) {
				return await new Promise<string>((resolve) => { releaseZero = resolve; });
			}
			assert.ok(options.includes("Allow all 1 queued"), `expected Allow all 1 queued in ${options.join(", ")}`);
			return "Allow all 1 queued";
		};
		const p0 = execBash(h, "touch burst-blocker", ctx, undefined, "call-0");
		await new Promise((r) => setTimeout(r, 10));
		const p1 = execBash(h, "touch burst-probe", ctx, undefined, "call-1");
		const p2 = execBash(h, "touch burst-probe", ctx, undefined, "call-2");
		await new Promise((r) => setTimeout(r, 10));
		releaseZero("Allow once");
		const [r0, r1, r2] = await Promise.all([p0, p1, p2]);
		assert.equal(r0.structuredContent.exit_code, 0);
		assert.equal(r1.structuredContent.exit_code, 0);
		assert.equal(r2.structuredContent.exit_code, 0);
		assert.equal(selectCalls, 2, "p0 opened one dialog, and p1 coalesced p2 in one dialog");
		const promptRecords = h.entries.filter((e) => e.customType === "guard-prompt-v2").map((e) => e.data as { toolCallId: string; outcome: string });
		assert.deepEqual(promptRecords.map((r) => r.outcome), ["allow-once", "allow-once", "allow-once"]);
		assert.equal(promptRecords.length, 3);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("burst coalescing: burst-resolved waiter fails revalidation when config changes on disk while queued", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-burst-stale-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let releaseZero!: (choice: string) => void;
		let selectCalls = 0;
		(ctx.ui as Record<string, unknown>).select = async (_title: string, options: string[]) => {
			selectCalls++;
			if (selectCalls === 1) {
				return await new Promise<string>((resolve) => { releaseZero = resolve; });
			}
			assert.ok(options.includes("Allow all 1 queued"), `expected Allow all 1 queued in ${options.join(", ")}`);
			// Change config on disk while the burst dialog is open so policyEpoch advances on refreshConfigFromReloader.
			fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
			fs.writeFileSync(projectConfigPath(cwd), JSON.stringify({ allow: ["bash(echo other)"] }), "utf8");
			return "Allow all 1 queued";
		};
		const p0 = execBash(h, "touch burst-stale-blocker", ctx, undefined, "call-0");
		await new Promise((r) => setTimeout(r, 10));
		const p1 = execBash(h, "touch burst-stale-probe", ctx, undefined, "call-1");
		const p2 = execBash(h, "touch burst-stale-probe", ctx, undefined, "call-2");
		await new Promise((r) => setTimeout(r, 10));
		releaseZero("Allow once");
		assert.equal((await p0).structuredContent.exit_code, 0);
		await assert.rejects(p1, /expired/);
		await assert.rejects(p2, /expired/);
		assert.equal(selectCalls, 2);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("burst coalescing: distinct pwsh and unparseable bash commands do not coalesce", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-burst-nocollide-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let releaseZero!: (choice: string) => void;
		let selectCalls = 0;
		const seenOptions: string[][] = [];
		(ctx.ui as Record<string, unknown>).select = async (_title: string, options: string[]) => {
			selectCalls++;
			seenOptions.push(options);
			if (selectCalls === 1) {
				return await new Promise<string>((resolve) => { releaseZero = resolve; });
			}
			return "Allow once";
		};
		const toolCall = h.handlers["tool_call"][0];
		const p0 = execBash(h, "touch nocollide-blocker", ctx, undefined, "call-0");
		await new Promise((r) => setTimeout(r, 10));
		// Distinct pwsh commands (no bash AST analysis) must not share a burstKey.
		const pwsh1 = toolCall({ toolName: "pwsh", toolCallId: "pwsh-1", input: { command: "Write-Host one" } }, ctx);
		const pwsh2 = toolCall({ toolName: "pwsh", toolCallId: "pwsh-2", input: { command: "Write-Host two" } }, ctx);
		// Distinct unparseable bash commands (incomplete analysis) must not share a burstKey.
		const bad1 = toolCall({ toolName: "bash", toolCallId: "bad-1", input: { command: "if true; then echo one" } }, ctx);
		const bad2 = toolCall({ toolName: "bash", toolCallId: "bad-2", input: { command: "if true; then echo two" } }, ctx);
		await new Promise((r) => setTimeout(r, 10));
		releaseZero("Allow once");
		await p0;
		await Promise.all([pwsh1, pwsh2, bad1, bad2]);
		assert.equal(selectCalls, 5, "all 5 calls prompted separately without coalescing");
		for (const opts of seenOptions) {
			assert.ok(!opts.some((o) => o.startsWith("Allow all ")), `unexpected burst option in ${opts.join(", ")}`);
		}
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("session-allow-exact grants byte-exact bash command without bypassing explicit ask", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-exact-bash-");
		const ctx = harnessCtx(h, cwd, "Allow for this session");
		await h.handlers.session_start[0]({}, ctx);
		// Expansion-bearing command has no allowPlan, so "Allow for this session" uses exact grant.
		const res1 = await execBash(h, "echo https://example.com/*", ctx);
		assert.equal(res1.structuredContent.exit_code, 0);
		// Second identical call runs without prompting.
		let prompted = false;
		(ctx.ui as Record<string, unknown>).select = async () => { prompted = true; return "Deny (steer)"; };
		const res2 = await execBash(h, "echo https://example.com/*", ctx);
		assert.equal(res2.structuredContent.exit_code, 0);
		assert.equal(prompted, false);

		// Explicit ask rule is never bypassed by an exact session grant.
		fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		fs.writeFileSync(projectConfigPath(cwd), JSON.stringify({ ask: ["bash(echo https://example.com/*)"] }));
		await h.commandHandlers.get("guard")!("reload", ctx);
		await assert.rejects(execBash(h, "echo https://example.com/*", ctx), /denied/);
		assert.equal(prompted, true);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("session-dir-allow grants non-git reversible writes for the workspace without bypassing protected paths", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-dir-grant-");
		const ctx = harnessCtx(h, cwd, "Allow for this session");
		await h.handlers.session_start[0]({}, ctx);
		const toolCall = h.handlers["tool_call"][0];
		// First reversible write in non-git dir prompts and grants dir write.
		assert.equal(await toolCall({ toolName: "write", toolCallId: "w1", input: { file_path: path.join(cwd, "a.txt"), content: "hi" } }, ctx), undefined);
		// Second reversible write in same non-git dir runs without prompting.
		let prompted = false;
		(ctx.ui as Record<string, unknown>).select = async () => { prompted = true; return "Deny (steer)"; };
		assert.equal(await toolCall({ toolName: "write", toolCallId: "w2", input: { file_path: path.join(cwd, "b.txt"), content: "hi" } }, ctx), undefined);
		assert.equal(prompted, false);
		// Protected path still prompts.
		const prot = await toolCall({ toolName: "write", toolCallId: "w3", input: { file_path: path.join(cwd, "AGENTS.md"), content: "hi" } }, ctx);
		assert.equal(prot?.block, true);
		assert.equal(prompted, true);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("/guard prompts summarizes guard-prompt-v2 entries from the current branch", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-prompts-cmd-");
		const ctx = harnessCtx(h, cwd, "Allow once");
		(ctx as Record<string, unknown>).sessionManager = {
			getBranch: () => h.entries.map((e) => ({ type: "custom", customType: e.customType, data: e.data })),
		};
		await h.handlers.session_start[0]({}, ctx);
		await execBash(h, "touch prompt-summary-probe", ctx, undefined, "p1");
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("prompts", ctx);
		const output = h.notifications.join("\n");
		assert.match(output, /1 prompt record\(s\)/);
		assert.match(output, /bash \[allow-once\] x1/);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

async function assertQueuedAutoAllow(opts: {
	prefix: string;
	choice: string;
	toolName: string;
	inputs: (cwd: string) => [Record<string, unknown>, Record<string, unknown>];
	owned?: boolean;
}): Promise<void> {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir(`guard-reeval-${opts.prefix}-`);
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let selectCalls = 0;
		let overlays: Array<{ kind: string; text: string }> = [];
		if (opts.owned) {
			overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [2]);
		} else {
			let releaseA!: (choice: string | undefined) => void;
			(ctx.ui as Record<string, unknown>).select = async (_title: string, options: string[]) => {
				selectCalls++;
				assert.ok(options.includes(opts.choice), `expected ${opts.choice} in ${options.join(", ")}`);
				return await new Promise<string | undefined>((resolve) => { releaseA = resolve; });
			};
			const [inputA, inputB] = opts.inputs(cwd);
			const toolCall = h.handlers["tool_call"][0];
			const a = toolCall({ toolName: opts.toolName, toolCallId: `reeval-${opts.prefix}-a`, input: inputA }, ctx);
			const b = toolCall({ toolName: opts.toolName, toolCallId: `reeval-${opts.prefix}-b`, input: inputB }, ctx);
			await waitFor(() => selectCalls === 1);
			releaseA(opts.choice);
			const [resA, resB] = await Promise.all([a, b]);
			assert.equal(resA, undefined);
			assert.equal(resB, undefined);
			assert.equal(selectCalls, 1);
			const records = h.entries.filter((e) => e.customType === "guard-prompt-v2").map((e) => e.data as { toolCallId: string; outcome: string });
			assert.ok(!records.some((r) => r.outcome === "expired"), "no expired record written");
			assert.ok(!records.some((r) => r.toolCallId === `reeval-${opts.prefix}-b`), "queued auto-allow wrote no record");
			await h.handlers.session_shutdown[0]({}, ctx);
			return;
		}
		const [inputA, inputB] = opts.inputs(cwd);
		const toolCall = h.handlers["tool_call"][0];
		const a = toolCall({ toolName: opts.toolName, toolCallId: `reeval-${opts.prefix}-a`, input: inputA }, ctx);
		const b = toolCall({ toolName: opts.toolName, toolCallId: `reeval-${opts.prefix}-b`, input: inputB }, ctx);
		const [resA, resB] = await Promise.all([a, b]);
		assert.equal(resA, undefined);
		assert.equal(resB, undefined);
		assert.equal(overlays.filter((o) => o.kind === "selector").length, 1);
		const records = h.entries.filter((e) => e.customType === "guard-prompt-v2").map((e) => e.data as { toolCallId: string; outcome: string });
		assert.ok(!records.some((r) => r.outcome === "expired"), "no expired record written");
		assert.ok(!records.some((r) => r.toolCallId === `reeval-${opts.prefix}-b`), "queued auto-allow wrote no record");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
}

test("queued re-evaluation: bash auto-allows under session grant without a second prompt or expired record", async () => {
	await assertQueuedAutoAllow({
		prefix: "bash",
		choice: "Allow for this session",
		toolName: "bash",
		inputs: () => [{ command: "touch reeval-probe" }, { command: "touch reeval-probe" }],
		owned: true,
	});
});

if (process.platform !== "win32") {
	test("queued re-evaluation: read auto-allows under session grant without a second prompt or expired record", async () => {
		const ext = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".pi-guard-reeval-read-")));
		tempDirs.push(ext);
		fs.writeFileSync(path.join(ext, "a.txt"), "a");
		fs.writeFileSync(path.join(ext, "b.txt"), "b");
		await assertQueuedAutoAllow({
			prefix: "read",
			choice: "Grant for session",
			toolName: "read",
			inputs: () => [{ path: path.join(ext, "a.txt") }, { path: path.join(ext, "b.txt") }],
		});
	});
}

test("queued re-evaluation: write auto-allows under session dir grant without a second prompt or expired record", async () => {
	await assertQueuedAutoAllow({
		prefix: "write",
		choice: "Allow for this session",
		toolName: "write",
		inputs: (cwd) => [
			{ file_path: path.join(cwd, "a.txt"), content: "a" },
			{ file_path: path.join(cwd, "b.txt"), content: "b" },
		],
	});
});

test("queued re-evaluation: web_fetch auto-allows under session grant without a second prompt or expired record", async () => {
	await assertQueuedAutoAllow({
		prefix: "wf",
		choice: "Allow for this session",
		toolName: "web_fetch",
		inputs: () => [{ url: "https://reeval.example.com/page" }, { url: "https://reeval.example.com/page" }],
		owned: true,
	});
});

test("queued re-evaluation: switching to readonly denies the queued call with the new deny reason while failing the open dialog closed", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-reeval-deny-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let selectCalls = 0;
		(ctx.ui as Record<string, unknown>).select = async (_title: string, _options: string[], opts?: { signal?: AbortSignal }) => {
			selectCalls++;
			return await new Promise<string | undefined>((resolve) => {
				if (opts?.signal?.aborted) { resolve(undefined); return; }
				opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
			});
		};
		const toolCall = h.handlers["tool_call"][0];
		const a = toolCall({ toolName: "bash", toolCallId: "reeval-deny-a", input: { command: "touch reeval-deny-probe" } }, ctx);
		const b = toolCall({ toolName: "bash", toolCallId: "reeval-deny-b", input: { command: "touch reeval-deny-probe" } }, ctx);
		await waitFor(() => selectCalls === 1);
		await h.commandHandlers.get("guard")!("profile readonly", ctx);
		const [resA, resB] = await Promise.all([a, b]) as Array<{ block?: boolean; reason?: string } | undefined>;
		assert.equal(resA?.block, true);
		assert.match(resA?.reason ?? "", /expired|cancel/);
		assert.equal(resB?.block, true);
		assert.doesNotMatch(resB?.reason ?? "", /expired/);
		assert.match(resB?.reason ?? "", /readonly/);
		assert.equal(selectCalls, 1);
		const records = h.entries.filter((e) => e.customType === "guard-prompt-v2").map((e) => e.data as { toolCallId: string; outcome: string });
		const bRecords = records.filter((r) => r.toolCallId === "reeval-deny-b");
		assert.equal(bRecords.length, 1);
		assert.equal(bRecords[0].outcome, "deny");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("queued re-evaluation: queued call re-prompts when the session grant does not cover it", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-reeval-reprompt-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		const overlays = installOwnedAutopilot(ctx as { ui: Record<string, unknown> }, [1, 0]);
		const toolCall = h.handlers["tool_call"][0];
		const a = toolCall({ toolName: "bash", toolCallId: "reeval-rep-a", input: { command: "touch reeval-a" } }, ctx);
		const b = toolCall({ toolName: "bash", toolCallId: "reeval-rep-b", input: { command: "touch reeval-b" } }, ctx);
		const [resA, resB] = await Promise.all([a, b]);
		assert.equal(resA, undefined);
		assert.equal(resB, undefined);
		assert.equal(overlays.filter((o) => o.kind === "selector").length, 2);
		const records = h.entries.filter((e) => e.customType === "guard-prompt-v2").map((e) => e.data as { toolCallId: string; outcome: string });
		assert.ok(!records.some((r) => r.outcome === "expired"), "no expired record written");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("queued re-evaluation: open dialog fails closed on /guard reload while queued call re-prompts cleanly", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir("guard-reeval-reload-");
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let selectCalls = 0;
		(ctx.ui as Record<string, unknown>).select = async (_title: string, options: string[], opts?: { signal?: AbortSignal }) => {
			selectCalls++;
			if (selectCalls === 1) {
				return await new Promise<string | undefined>((resolve) => {
					if (opts?.signal?.aborted) { resolve(undefined); return; }
					opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
				});
			}
			assert.ok(options.includes("Allow once"), `expected Allow once in ${options.join(", ")}`);
			return "Allow once";
		};
		const toolCall = h.handlers["tool_call"][0];
		const a = toolCall({ toolName: "bash", toolCallId: "reeval-rel-a", input: { command: "touch reeval-rel-a" } }, ctx);
		const b = toolCall({ toolName: "bash", toolCallId: "reeval-rel-b", input: { command: "touch reeval-rel-b" } }, ctx);
		await waitFor(() => selectCalls === 1);
		await h.commandHandlers.get("guard")!("reload", ctx);
		const [resA, resB] = await Promise.all([a, b]) as Array<{ block?: boolean; reason?: string } | undefined>;
		assert.equal(resA?.block, true);
		assert.match(resA?.reason ?? "", /expired|cancel/);
		assert.equal(resB, undefined);
		assert.equal(selectCalls, 2);
		const records = h.entries.filter((e) => e.customType === "guard-prompt-v2").map((e) => e.data as { toolCallId: string; outcome: string });
		assert.ok(!records.some((r) => r.toolCallId === "reeval-rel-b" && r.outcome === "expired"), "queued call wrote no expired record");
		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

async function assertQueuedReevalCap(opts: {
	prefix: string;
	toolName: string;
	inputA: Record<string, unknown>;
	inputB: Record<string, unknown>;
}): Promise<void> {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = makeTempDir(`guard-reeval-${opts.prefix}-`);
		const ctx = harnessCtx(h, cwd);
		await h.handlers.session_start[0]({}, ctx);
		let releaseA!: (choice: string | undefined) => void;
		let selectCalls = 0;
		(ctx.ui as Record<string, unknown>).select = async () => {
			selectCalls++;
			// Intentionally ignore abort signal so A holds the lease across reloads.
			return await new Promise<string | undefined>((resolve) => { releaseA = resolve; });
		};
		const toolCall = h.handlers["tool_call"][0];
		const a = toolCall({ toolName: opts.toolName, toolCallId: `reeval-${opts.prefix}-a`, input: opts.inputA }, ctx);
		const b = toolCall({ toolName: opts.toolName, toolCallId: `reeval-${opts.prefix}-b`, input: opts.inputB }, ctx);
		await waitFor(() => selectCalls === 1);
		for (let i = 0; i < 33; i++) {
			await h.commandHandlers.get("guard")!("reload", ctx);
			await new Promise((r) => setTimeout(r, 0));
		}
		const resB = await b as { block?: boolean; reason?: string } | undefined;
		assert.equal(resB?.block, true);
		assert.match(resB?.reason ?? "", /approval expired after repeated policy changes/);
		assert.equal(selectCalls, 1);
		releaseA("Allow once");
		const resA = await a as { block?: boolean; reason?: string } | undefined;
		assert.equal(resA?.block, true);
		const records = h.entries.filter((e) => e.customType === "guard-prompt-v2").map((e) => e.data as { toolCallId: string; outcome: string; reason: string });
		const bRecords = records.filter((r) => r.toolCallId === `reeval-${opts.prefix}-b`);
		assert.equal(bRecords.length, 1);
		assert.equal(bRecords[0].outcome, "expired");
		assert.match(bRecords[0].reason, /approval expired after repeated policy changes/);
		await h.handlers.session_shutdown[0]({}, ctx);
	});
}

test("queued re-evaluation: repeated policy transitions hit the re-evaluation cap and fail closed", async () => {
	await assertQueuedReevalCap({
		prefix: "cap",
		toolName: "bash",
		inputA: { command: "touch reeval-cap-a" },
		inputB: { command: "touch reeval-cap-b" },
	});
});

test("queued re-evaluation: web_fetch hits the re-evaluation cap and records an expired refusal", async () => {
	await assertQueuedReevalCap({
		prefix: "wf-cap",
		toolName: "web_fetch",
		inputA: { url: "https://cap.example.com/a" },
		inputB: { url: "https://cap.example.com/b" },
	});
});

test("harness: skill directories auto-allow reads across tools without entering readRoots or guard:profile", async () => {
	await withTempHome(async () => {
		const base = makeTempDir("guard-skill-harness-");
		const cwd = path.join(base, "repo");
		const agentDir = path.join(base, "agent");
		const regularSkillDir = path.join(agentDir, "skills", "regular-skill");
		const targetSkillDir = path.join(base, "shared-skills", "linked-skill");
		const linkedSkillDir = path.join(agentDir, "skills", "linked-skill");
		const outsideDir = path.join(base, "outside");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(path.join(regularSkillDir, "references"), { recursive: true });
		fs.mkdirSync(path.join(targetSkillDir, "scripts"), { recursive: true });
		fs.mkdirSync(outsideDir, { recursive: true });
		fs.writeFileSync(path.join(regularSkillDir, "SKILL.md"), "# regular\n");
		fs.writeFileSync(path.join(regularSkillDir, "references", "ref.md"), "ref\n");
		fs.writeFileSync(path.join(regularSkillDir, ".env"), "SECRET=1\n");
		fs.writeFileSync(path.join(targetSkillDir, "SKILL.md"), "# linked\n");
		fs.writeFileSync(path.join(targetSkillDir, "scripts", "helper.sh"), "echo hi\n");
		fs.writeFileSync(path.join(outsideDir, "outside.txt"), "outside\n");
		fs.writeFileSync(path.join(agentDir, "auth.json"), "{}\n");
		fs.writeFileSync(path.join(agentDir, "guard.json"), "{}\n");
		if (process.platform !== "win32") {
			fs.symlinkSync(targetSkillDir, linkedSkillDir);
			fs.symlinkSync(path.join(outsideDir, "outside.txt"), path.join(targetSkillDir, "escape.txt"));
		}

		const h = makeHarness();
		(fsExtension as (api: unknown) => void)(h.api);
		h.commands.push(
			{ name: "minimal" },
			{ name: "skill:regular-skill", source: "skill", sourceInfo: { path: path.join(regularSkillDir, "SKILL.md"), baseDir: regularSkillDir } },
			...(process.platform !== "win32"
				? [{ name: "skill:linked-skill", source: "skill", sourceInfo: { path: path.join(linkedSkillDir, "SKILL.md"), baseDir: linkedSkillDir } }]
				: []),
		);

		let selectCalls = 0;
		const ctx = harnessCtx(h, cwd);
		(ctx.ui as Record<string, unknown>).select = async () => {
			selectCalls++;
			return undefined;
		};

		await h.handlers.session_start[0]({}, ctx);

		// guard:profile readRoots must not include skill directories
		const profileEvents = h.emitted.filter(([c]) => c === "guard:profile");
		assert.ok(profileEvents.length >= 1);
		assert.deepEqual((profileEvents[profileEvents.length - 1][1] as { readRoots: string[] }).readRoots, []);

		// /guard list shows read roots: (none) and skill roots: <N> loaded
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		const listText = h.notifications.join("\n");
		assert.match(listText, /^read roots: \(none\)$/m);
		const expectedSkillRootsCount = process.platform !== "win32" ? 3 : 1;
		assert.match(listText, new RegExp(`^skill roots: ${expectedSkillRootsCount} loaded$`, "m"));

		const toolCall = h.handlers.tool_call[0];
		const fsList = h.registeredTools.get("fs_list")!;

		for (const profile of ["work", "readonly"] as const) {
			await h.commandHandlers.get("guard")!(`profile ${profile}`, ctx);
			const beforePrompts = selectCalls;

			// read and ffgrep on regular skill and companion files auto-allow without prompting
			assert.equal(await toolCall({ toolName: "read", toolCallId: `r1-${profile}`, input: { path: path.join(regularSkillDir, "SKILL.md") } }, ctx), undefined);
			assert.equal(await toolCall({ toolName: "read", toolCallId: `r2-${profile}`, input: { path: path.join(regularSkillDir, "references", "ref.md") } }, ctx), undefined);
			const decisionsBeforeGrep = h.emitted.length;
			assert.equal(await toolCall({ toolName: "ffgrep", toolCallId: `g1-${profile}`, input: { pattern: "ref", path: regularSkillDir } }, ctx), undefined);
			const grepDecision = h.emitted.slice(decisionsBeforeGrep).find(([c]) => c === "guard:decision")?.[1] as { toolName?: string; action?: string } | undefined;
			assert.equal(grepDecision?.toolName, "ffgrep");
			assert.equal(grepDecision?.action, "allow");

			// fs_list auto-allows on regular and symlinked skill dirs
			const lsReg = await fsList.execute(`fl1-${profile}`, { action: "ls", path: regularSkillDir }, undefined, undefined, ctx);
			assert.equal(lsReg.isError, undefined);
			assert.equal(selectCalls, beforePrompts);

			// read-only bash auto-allows
			await execBash(h, `cat "${path.join(regularSkillDir, "SKILL.md")}"`, ctx);
			assert.equal(selectCalls, beforePrompts);

			if (process.platform !== "win32") {
				// symlinked skill directory works via both lexical and real paths
				assert.equal(await toolCall({ toolName: "read", toolCallId: `r3-${profile}`, input: { path: path.join(linkedSkillDir, "SKILL.md") } }, ctx), undefined);
				assert.equal(await toolCall({ toolName: "read", toolCallId: `r4-${profile}`, input: { path: path.join(targetSkillDir, "scripts", "helper.sh") } }, ctx), undefined);
				const lsLinked = await fsList.execute(`fl2-${profile}`, { action: "ls", path: linkedSkillDir }, undefined, undefined, ctx);
				assert.equal(lsLinked.isError, undefined);
				assert.equal(selectCalls, beforePrompts);

				// symlink inside skill dir pointing outside prompts for read and is refused for fs_list
				const promptsBeforeEscape = selectCalls;
				const escapeRead = await toolCall({ toolName: "read", toolCallId: `re-${profile}`, input: { path: path.join(linkedSkillDir, "escape.txt") } }, ctx) as { block?: boolean } | undefined;
				assert.equal(escapeRead?.block, true);
				assert.equal(selectCalls, promptsBeforeEscape + 1);

				const escapeLs = await fsList.execute(`fle-${profile}`, { action: "stat", path: path.join(linkedSkillDir, "escape.txt") }, undefined, undefined, ctx);
				assert.equal(escapeLs.isError, true);
			}

			// secret-mask files inside a skill dir are still hard-denied without prompting
			const promptsBeforeSecret = selectCalls;
			const envRead = await toolCall({ toolName: "read", toolCallId: `rs-${profile}`, input: { path: path.join(regularSkillDir, ".env") } }, ctx) as { block?: boolean; reason?: string } | undefined;
			assert.equal(envRead?.block, true);
			assert.match(envRead?.reason ?? "", /secret mask/);
			assert.equal(selectCalls, promptsBeforeSecret);

			// sibling non-skill paths under simulated .pi/agent still prompt
			const promptsBeforeSibling = selectCalls;
			const authRead = await toolCall({ toolName: "read", toolCallId: `ra-${profile}`, input: { path: path.join(agentDir, "auth.json") } }, ctx) as { block?: boolean } | undefined;
			assert.equal(authRead?.block, true);
			assert.equal(selectCalls, promptsBeforeSibling + 1);
			const guardRead = await toolCall({ toolName: "read", toolCallId: `rg-${profile}`, input: { path: path.join(agentDir, "guard.json") } }, ctx) as { block?: boolean } | undefined;
			assert.equal(guardRead?.block, true);
			assert.equal(selectCalls, promptsBeforeSibling + 2);
		}

		// before_agent_start and /guard reload refresh skillReadRoots when commands change
		await h.commandHandlers.get("guard")!("profile work", ctx);
		const lateSkillDir = path.join(base, "late-skill");
		fs.mkdirSync(lateSkillDir, { recursive: true });
		fs.writeFileSync(path.join(lateSkillDir, "SKILL.md"), "# late\n");
		h.commands.push({ name: "skill:late-skill", source: "skill", sourceInfo: { path: path.join(lateSkillDir, "SKILL.md"), baseDir: lateSkillDir } });

		await h.handlers.before_agent_start[0](stateEvent(), ctx);
		const promptsBeforeLate = selectCalls;
		assert.equal(await toolCall({ toolName: "read", toolCallId: "r-late", input: { path: path.join(lateSkillDir, "SKILL.md") } }, ctx), undefined);
		assert.equal(selectCalls, promptsBeforeLate);

		// Remove all skills and verify /guard reload clears skill roots and reports (none)
		h.commands.length = 0;
		await h.commandHandlers.get("guard")!("reload", ctx);
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		const reloadedList = h.notifications.join("\n");
		assert.match(reloadedList, /^read roots: \(none\)$/m);
		assert.match(reloadedList, /^skill roots: \(none\)$/m);
		const promptsAfterReload = selectCalls;
		const lateBlocked = await toolCall({ toolName: "read", toolCallId: "r-late-after", input: { path: path.join(lateSkillDir, "SKILL.md") } }, ctx) as { block?: boolean } | undefined;
		assert.equal(lateBlocked?.block, true);
		assert.equal(selectCalls, promptsAfterReload + 1);

		await h.handlers.session_shutdown[0]({}, ctx);
	});
});

test("refreshSkillReadRoots surfaces errors in /guard list, deduplicates warnings, re-warns on reload and distinct errors, and clears on recovery", async () => {
	await withTempHome(async () => {
		const base = makeTempDir("guard-skill-refresh-error-");
		const cwd = path.join(base, "repo");
		const skillDir = path.join(base, "agent", "skills", "recovered-skill");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# recovered\n");

		const h = makeHarness();
		const ctx = harnessCtx(h, cwd);
		const notified: Array<{ message: string; level?: string }> = [];
		const origNotify = ctx.ui.notify as (message: string, level?: string) => void;
		(ctx.ui as Record<string, unknown>).notify = (message: string, level?: string) => {
			notified.push({ message, level });
			origNotify(message, level);
		};

		let currentError: Error | null = new Error("EPERM: denied");
		(h.api as { getCommands: () => unknown }).getCommands = () => {
			if (currentError) throw currentError;
			return [{ name: "skill:recovered-skill", source: "skill", sourceInfo: { path: path.join(skillDir, "SKILL.md"), baseDir: skillDir } }];
		};

		const warningNotifications = () => notified.filter((n) => n.level === "warning" && n.message.includes("guard: failed to refresh skill read roots:"));

		await h.handlers.session_start[0]({}, ctx);
		assert.deepEqual(warningNotifications(), [{ message: "guard: failed to refresh skill read roots: EPERM: denied", level: "warning" }]);

		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		assert.match(h.notifications.join("\n"), /^skill roots: \(none\) \(error: EPERM: denied\)$/m);

		// Repeated turns with the same error do not emit duplicate warnings
		notified.length = 0;
		await h.handlers.before_agent_start[0](stateEvent(), ctx);
		await h.handlers.before_agent_start[0](stateEvent(), ctx);
		assert.equal(warningNotifications().length, 0);

		// /guard reload clears the dedupe key and warns again even for the same error
		notified.length = 0;
		await h.commandHandlers.get("guard")!("reload", ctx);
		assert.deepEqual(warningNotifications(), [{ message: "guard: failed to refresh skill read roots: EPERM: denied", level: "warning" }]);

		// A different error warns again and updates /guard list
		notified.length = 0;
		currentError = new Error("EIO: disk error");
		await h.handlers.before_agent_start[0](stateEvent(), ctx);
		assert.deepEqual(warningNotifications(), [{ message: "guard: failed to refresh skill read roots: EIO: disk error", level: "warning" }]);
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		assert.match(h.notifications.join("\n"), /^skill roots: \(none\) \(error: EIO: disk error\)$/m);

		// Recovery loads skill roots, removes the error suffix, and clears the dedupe key
		notified.length = 0;
		currentError = null;
		await h.handlers.before_agent_start[0](stateEvent(), ctx);
		assert.equal(warningNotifications().length, 0);
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		const recoveredList = h.notifications.join("\n");
		assert.match(recoveredList, /^skill roots: \d+ loaded$/m);
		assert.doesNotMatch(recoveredList, /\(error:/);

		// Later failure with the previously seen error warns again
		notified.length = 0;
		currentError = new Error("EIO: disk error");
		await h.handlers.before_agent_start[0](stateEvent(), ctx);
		assert.deepEqual(warningNotifications(), [{ message: "guard: failed to refresh skill read roots: EIO: disk error", level: "warning" }]);

		// Multiline error messages are collapsed to a single line for /guard list
		notified.length = 0;
		currentError = new Error("EIO:\nline   two\n");
		await h.handlers.before_agent_start[0](stateEvent(), ctx);
		assert.deepEqual(warningNotifications(), [{ message: "guard: failed to refresh skill read roots: EIO: line two", level: "warning" }]);
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		assert.match(h.notifications.join("\n"), /^skill roots: \(none\) \(error: EIO: line two\)$/m);

		await h.handlers.session_shutdown[0]({}, ctx);

		// session_shutdown resets error and warning dedupe state even without a fresh startSession
		notified.length = 0;
		await h.handlers.session_tree[0]({}, ctx);
		assert.deepEqual(warningNotifications(), [{ message: "guard: failed to refresh skill read roots: EIO: line two", level: "warning" }]);
		h.notifications.length = 0;
		await h.commandHandlers.get("guard")!("list", ctx);
		assert.match(h.notifications.join("\n"), /^skill roots: \(none\) \(error: EIO: line two\)$/m);

		await h.handlers.session_shutdown[0]({}, ctx);
	});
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
