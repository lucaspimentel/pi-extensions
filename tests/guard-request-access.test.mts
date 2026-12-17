// Harness-level tests for the request_read_access guard tool (extensions/guard/index.ts):
// the typed GrantOutcome helper (requestReadGrant), the decision contract around the guard-internal decisionFor
// self-check, the isAbsolute entry check, grant outcomes (session/project/user),
// denial steering, cancellation, no-UI and capability-limited diagnostics,
// abort/concurrency/staleness, and the config-race revalidations. The real
// extension closure runs against a fake pi API; grantable fixtures live under the
// real home directory, never under /tmp (a reserved location for read grants).
//
// Run: node --test tests/guard-request-access.test.mts
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { initTheme } from "@earendil-works/pi-coding-agent";

import guardExtension from "../extensions/guard/index.ts";
import { addToConfigScope, loadConfig, projectConfigPath, userConfigPath } from "../extensions/guard/policy/config.ts";

// Owned-stage components need an initialized host theme.
initTheme("dark", false);

const createdDirs: string[] = [];
after(() => {
	for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(path.join(prefix.startsWith("/") || prefix.includes(os.homedir()) ? prefix : path.join(os.tmpdir(), prefix))));
	createdDirs.push(dir);
	return dir;
}

/** External grantable directory: under the real home, never /tmp, created
 * BEFORE any HOME override so grant validation sees the real path. */
function externalDir(): string {
	return tempDir(path.join(os.homedir(), ".guard-req-access-"));
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

// ── Harness ──────────────────────────────────────────────────────────────────

interface Harness {
	handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>>;
	commandHandlers: Map<string, (args: string, ctx: unknown) => Promise<void>>;
	emitted: Array<[string, unknown]>;
	notifications: string[];
	steering: Array<{ text: string; deliverAs?: string }>;
	entries: Array<{ customType: string; data: unknown }>;
	registeredTools: Map<string, { name: string; label?: string; description?: string; parameters?: unknown; annotations?: Record<string, boolean | undefined>; renderCall?: unknown; execute: (...args: any[]) => Promise<any> }>;
}

function makeHarness(): Harness {
	const h: Harness = {
		handlers: {},
		commandHandlers: new Map(),
		emitted: [],
		notifications: [],
		steering: [],
		entries: [],
		registeredTools: new Map(),
	};
	const api = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			(h.handlers[event] ??= []).push(handler);
			return () => {};
		},
		registerTool: (tool: { name: string; execute: (...args: any[]) => Promise<any> }) => h.registeredTools.set(tool.name, tool),
		registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			h.commandHandlers.set(name, options.handler);
		},
		registerShortcut: () => {},
		registerFlag: () => {},
		// Mirrors the real API: guard records its prompts and refusals as custom entries.
		appendEntry: (customType: string, data: unknown) => { h.entries.push({ customType, data }); },
		sendUserMessage: (text: string, options?: { deliverAs?: string }) => { h.steering.push({ text, deliverAs: options?.deliverAs }); },
		getCommands: () => [],
		getActiveTools: () => [],
		getAllTools: () => [],
		events: {
			on: () => () => {},
			emit: (channel: string, data: unknown) => { h.emitted.push([channel, data]); },
		},
	};
	(guardExtension as (api: unknown) => void)(api);
	return h;
}

interface SelectCall { title: string; options: string[] }

/** Scripted selector: answers are consumed in order; a promise answer blocks
 * until resolved (deferred answers hold dialogs open for race tests). An
 * exhausted or undefined entry cancels. The selector honors the dialog's
 * abort signal like the real signal-aware native selector. */
function scriptSelect(ctx: Record<string, any>, script: Array<string | undefined | Promise<string | undefined>>, calls: SelectCall[]): void {
	ctx.ui.select = async (title: string, options: string[], opts?: { signal?: AbortSignal }) => {
		calls.push({ title, options });
		const entry = script.shift();
		if (entry === undefined) return undefined;
		const signal = opts?.signal;
		const aborted = new Promise<never>((_, reject) => {
			if (signal?.aborted) reject(signal.reason ?? new Error("aborted"));
			else signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
		});
		return await Promise.race([Promise.resolve(entry), aborted]);
	};
}

function scriptInput(ctx: Record<string, any>, inputs: Array<string | undefined>): void {
	ctx.ui.input = async () => inputs.shift();
}

interface FakeModel { provider: string; id: string; api: string; cost: { input: number; output: number } }
const FAKE_MODEL: FakeModel = { provider: "fake", id: "fake-classifier", api: "fake-api", cost: { input: 1, output: 2 } };
const OTHER_MODEL: FakeModel = { provider: "other", id: "other-classifier", api: "fake-api", cost: { input: 1, output: 2 } };

/** Counting classifier registry. `gate` holds completions open (staleness
 * tests); `responses` are raw model texts; `throwOnComplete` fails the call. */
function classifierRegistry(options: { responses?: string[]; throwOnComplete?: boolean; gate?: Promise<void> } = {}) {
	const prompts: string[] = [];
	const models: FakeModel[] = [];
	let served = 0;
	return {
		prompts,
		models,
		getAvailable: () => [FAKE_MODEL, OTHER_MODEL],
		hasConfiguredAuth: () => true,
		find: (provider: string, id: string) => [FAKE_MODEL, OTHER_MODEL].find((m) => m.provider === provider && m.id === id),
		streamSimple: (model: FakeModel, context: { messages: Array<{ content: Array<{ type: string; text?: string }> }> }) => {
			models.push(model);
			prompts.push((context.messages[0]?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n"));
			const respond = async () => {
				await options.gate;
				if (options.throwOnComplete) throw new Error("classifier endpoint unreachable");
				const responses = options.responses ?? [];
				const text = responses.length ? responses[Math.min(served, responses.length - 1)] : "VERDICT: allow\nREASON: fixture";
				served++;
				return { content: [{ type: "text", text }] };
			};
			// The production seam calls streamSimple(model, context).result():
			// result must be a FUNCTION returning the response promise.
			return { result: respond };
		},
	};
}

function harnessCtx(h: Harness, cwd: string, options: { hasUI?: boolean; registry?: ReturnType<typeof classifierRegistry> } = {}): Record<string, any> {
	const registry = options.registry;
	return {
		cwd,
		hasUI: options.hasUI ?? true,
		mode: "tui",
		// The classifier follows the session model when no pin is set: without
		// a session model every classifier test would silently lose it.
		model: registry ? FAKE_MODEL : undefined,
		scopedModels: [],
		modelRegistry: registry ?? {
			getAvailable: () => [],
			hasConfiguredAuth: () => false,
			find: () => undefined,
			streamSimple: () => { throw new Error("no model"); },
		},
		ui: {
			notify: (message: string) => { h.notifications.push(message); },
			setStatus: () => {},
			setWorkingVisible: () => {},
			select: async () => undefined,
			input: async () => undefined,
			theme: { fg: (_role: string, s: string) => s },
		},
	};
}

/** Install the owned editor/picker stage capabilities over a controlled fake
 * TUI and drive mounted stages automatically (mirrors the harness suite):
 * scripted DOWN-count answers for selector menus, Enter for editor prefills
 * and preview confirms. `ui.custom` mounts stages INLINE (guard's default
 * presentation, with no other overlay on screen). */
function installOwnedAutopilot(ctx: Record<string, any>, menuDowns: number[]): Array<{ kind: string; text: string }> {
	const overlays: Array<{ kind: string; text: string }> = [];
	const drive = (component: any): void => {
		setTimeout(() => {
			let text = "";
			try { text = component.render(120).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n"); } catch { text = ""; }
			let kind = "selector";
			if (text.includes("space toggle")) kind = "picker";
			else if (text.includes("enter submit")) kind = "editor";
			else if (text.includes("Confirm")) kind = "preview";
			overlays.push({ kind, text });
			if (kind === "editor" || kind === "preview") component.handleInput("\r");
			else {
				const downs = menuDowns.shift() ?? 0;
				for (let i = 0; i < downs; i++) component.handleInput("\u001b[B");
				component.handleInput("\r");
			}
		}, 0);
	};
	const fakeTui: any = {
		terminal: { columns: 120, rows: 40 },
		requestRender() {},
		hasOverlay: () => false,
	};
	ctx.ui.onTerminalInput = () => () => {};
	ctx.ui.custom = (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown) => {
		return new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			drive(component);
		});
	};
	return overlays;
}

/** Override HOME for the duration of fn so guard config stays in a temp dir. */
async function withTempHome<T>(fn: () => Promise<T> | T): Promise<T> {
	const realHome = process.env.HOME;
	const realUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempDir("guard-req-access-home-");
	if (process.platform === "win32") process.env.USERPROFILE = process.env.HOME;
	try {
		return await fn();
	} finally {
		if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
		if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
	}
}

async function startSession(h: Harness, ctx: Record<string, any>): Promise<void> {
	for (const handler of h.handlers.session_start ?? []) await handler({}, ctx);
}

async function shutdownSession(h: Harness): Promise<void> {
	for (const handler of h.handlers.session_shutdown ?? []) await handler({}, {});
}

async function setProfile(h: Harness, ctx: Record<string, any>, profile: string): Promise<void> {
	await h.commandHandlers.get("guard")!(`profile ${profile}`, ctx);
}

function tool(h: Harness) {
	return h.registeredTools.get("request_read_access")!;
}

function resultText(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }): string {
	return result.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

function effectiveReadRoots(h: Harness): string[] {
	const events = h.emitted.filter(([channel]) => channel === "guard:profile");
	const last = events.at(-1)?.[1] as { readRoots: string[] } | undefined;
	return last?.readRoots ?? [];
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, stepMs = 5): Promise<void> {
	for (let waited = 0; waited < timeoutMs; waited += stepMs) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, stepMs));
	}
	throw new Error("condition not met within timeout");
}

// ── Registration shape and classification ────────────────────────────────────

const posixGrantPaths = { skip: process.platform === "win32" ? "read grants require POSIX mount paths" : false };

test("request_read_access registers with the specified shape and a mutation-declaring description", () => {
	const h = makeHarness();
	const registered = tool(h);
	assert.ok(registered, "the tool is registered");
	assert.equal(registered.name, "request_read_access");
	assert.equal(registered.label, "request_read_access");
	assert.deepEqual(registered.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
	assert.match(registered.description ?? "", /guard dialog/);
	assert.match(registered.description ?? "", /[Mm]utates guard authorization state/);
	assert.match(registered.description ?? "", /[Nn]ever re-runs anything/);
	assert.ok(registered.parameters, "path parameter schema present");
	assert.equal(registered.renderCall, undefined, "no renderCall");
	assert.equal(typeof registered.execute, "function");
});

// ── Entry contracts ──────────────────────────────────────────────────────────

test("relative paths are refused before any policy evaluation, dialog, or write", async () => {
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-rel-");
		const registry = classifierRegistry();
		const ctx = harnessCtx(h, cwd, { registry });
		await startSession(h, ctx);
		await setProfile(h, ctx, "auto");
		const calls: SelectCall[] = [];
		scriptSelect(ctx, [], calls);
		const result = await tool(h).execute("id", { path: "relative/file.txt" }, undefined, undefined, ctx);
		assert.equal(result.isError, true);
		assert.equal(resultText(result), "request_read_access requires an absolute path; resolve the path first.");
		assert.equal(calls.length, 0, "no dialog");
		assert.equal(registry.prompts.length, 0, "no policy evaluation");
		assert.equal(existsSync(projectConfigPath(cwd)), false, "no config write");
		await shutdownSession(h);
	});
});

test("request_read_access refuses before the session state exists", async () => {
	const h = makeHarness();
	const ctx = harnessCtx(h, tempDir("guard-req-access-uninit-"));
	await assert.rejects(tool(h).execute("id", { path: "/tmp/x" }, undefined, undefined, ctx), /not initialized/);
});

// ── Decision contract (real decisionFor through the registered flow) ─────────

test("prompt decision in an interactive session opens the dialog; declining grants nothing", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-prompt-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		scriptSelect(ctx, [undefined], calls);
		const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(calls.length, 1, "exactly one dialog opened");
		assert.match(calls[0].title, /requests read-only access/);
		assert.match(calls[0].title, new RegExp(external.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the dialog discloses the request path");
		assert.equal(result.isError, true);
		assert.match(resultText(result), /the request was not approved/);
		assert.deepEqual(effectiveReadRoots(h), [], "nothing granted");
		await shutdownSession(h);
	});
});

test("interactive read_grant in readonly opens the dialog and declining grants nothing", async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-deny-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		await setProfile(h, ctx, "readonly");
		const calls: SelectCall[] = [];
		scriptSelect(ctx, [undefined], calls);
		const hook = await h.handlers.tool_call[0]({ toolName: "request_read_access", input: { path: path.join(external, "data.txt") } }, ctx);
		assert.equal(hook, undefined, "observe-only hook never blocks");
		const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(result.isError, true);
		assert.match(resultText(result), /No read grant: the request was not approved/);
		assert.equal(calls.length, 1, "dialog opened in readonly");
		assert.deepEqual(effectiveReadRoots(h), []);
		await shutdownSession(h);
	});
});

test("a nested call labels the read-grant dialog title with the codemode origin", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-nested-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		// Nested id shape (<parent id>/<n>): the title carries the suffix.
		scriptSelect(ctx, [undefined], calls);
		const nested = await tool(h).execute("parent/1", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(calls.length, 1, "exactly one dialog opened");
		assert.match(calls[0].title, /requests read-only access \(from codemode script\)/);
		assert.equal(nested.isError, true, "declining grants nothing");
		// Control: a top-level id never carries the suffix.
		scriptSelect(ctx, [undefined], calls);
		const top = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(calls.length, 2, "exactly one dialog per call");
		assert.match(calls[1].title, /requests read-only access/);
		assert.doesNotMatch(calls[1].title, /codemode/);
		assert.deepEqual(effectiveReadRoots(h), [], "nothing granted");
		await shutdownSession(h);
	});
});

test("a nested call's read-grant dialog in readonly still labels codemode origin", async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-nested-deny-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		await setProfile(h, ctx, "readonly");
		const calls: SelectCall[] = [];
		scriptSelect(ctx, ["Deny"], calls);
		const result = await tool(h).execute("parent/1", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(result.isError, true);
		assert.match(resultText(result), /Read request denied/);
		assert.equal(calls.length, 1);
		assert.match(calls[0].title, /\(from codemode script\)/);
		await shutdownSession(h);
	});
});

test("allow decisions still open the dialog and never grant automatically", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-allow-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		await setProfile(h, ctx, "unrestricted");
		const calls: SelectCall[] = [];
		scriptSelect(ctx, [undefined], calls);
		const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(calls.length, 1, "the dialog is the consent surface even for allow");
		assert.equal(result.isError, true);
		assert.match(resultText(result), /the request was not approved/);
		assert.deepEqual(effectiveReadRoots(h), [], "no automatic grant");
		await shutdownSession(h);
	});
});

// ── Grant outcomes ───────────────────────────────────────────────────────────

test("a session grant names the root and scope without touching disk config", posixGrantPaths, async () => {
	const external = externalDir();
	writeFileSync(path.join(external, "data.txt"), "granted-read");
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-session-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		scriptSelect(ctx, ["Grant for session"], calls);
		const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(result.isError, undefined);
		const text = resultText(result);
		assert.match(text, new RegExp(external.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.match(text, /session scope/);
		assert.match(text, /Nothing was re-run; previously run code was not replayed\./);
		assert.equal(existsSync(projectConfigPath(cwd)), false, "disk config unchanged");
		assert.deepEqual(loadConfig(cwd).readRoots, []);
		assert.ok(effectiveReadRoots(h).includes(external), "the granted root is live for the session");
		await shutdownSession(h);
		await startSession(h, ctx);
		assert.deepEqual(effectiveReadRoots(h), [], "a session grant does not survive a fresh session");
		await shutdownSession(h);
	});
});

test("a persistent project save writes .pi/guard.local.json, names the destination, and states the no-replay consequence", posixGrantPaths, async () => {
	const external = externalDir();
	writeFileSync(path.join(external, "data.txt"), "allowed");
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-project-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		installOwnedAutopilot(ctx, [1]); // "Save for project", editor prefill, "Confirm"
		const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(result.isError, undefined);
		const text = resultText(result);
		assert.match(text, /project scope/);
		assert.match(text, new RegExp(`${cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/\\.pi\\/guard\\.local\\.json`), "the destination file is named");
		assert.match(text, /previously run code was not replayed\./);
		const saved = JSON.parse(readFileSync(projectConfigPath(cwd), "utf8")) as { readRoots?: string[] };
		assert.ok(saved.readRoots?.includes(external), "the root is persisted");
		assert.equal(existsSync(userConfigPath()), false, "user config untouched");
		await shutdownSession(h);
		await startSession(h, ctx);
		assert.ok(effectiveReadRoots(h).includes(external), "a persistent save survives a fresh session");
		await shutdownSession(h);
	});
});

test("a persistent user save writes the user guard.json and names its destination", posixGrantPaths, async () => {
	const external = externalDir();
	writeFileSync(path.join(external, "data.txt"), "allowed");
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-user-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		installOwnedAutopilot(ctx, [2]); // "Save for user", editor prefill, "Confirm"
		const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(result.isError, undefined);
		assert.match(resultText(result), /user scope/);
		assert.match(resultText(result), new RegExp(`${path.join(os.homedir(), ".pi", "agent", "guard.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		const saved = JSON.parse(readFileSync(userConfigPath(), "utf8")) as { readRoots?: string[] };
		assert.ok(saved.readRoots?.includes(external));
		assert.equal(existsSync(projectConfigPath(cwd)), false, "project config untouched");
		await shutdownSession(h);
	});
});

// ── Denial, cancellation, no-UI, capability-limited UI ───────────────────────

test("an explicit denial delivers steering and persists nothing", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-denied-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		scriptSelect(ctx, ["Deny"], calls);
		scriptInput(ctx, ["stop reading there"]);
		const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(result.isError, true);
		assert.match(resultText(result), /Read request denied/);
		assert.match(resultText(result), /no previously run code was replayed/);
		assert.deepEqual(h.steering, [{ text: "stop reading there", deliverAs: "steer" }], "steering goes through the existing deliverSteering handoff");
		assert.equal(existsSync(projectConfigPath(cwd)), false);
		assert.deepEqual(effectiveReadRoots(h), []);
		await shutdownSession(h);
	});
});

test("selector cancellation grants nothing, dispatches no steering, and writes nothing", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-cancel-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		scriptSelect(ctx, [], calls);
		const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(result.isError, true);
		assert.match(resultText(result), /the request was not approved/);
		assert.deepEqual(h.steering, [], "no steering dispatch");
		assert.equal(existsSync(projectConfigPath(cwd)), false);
		await shutdownSession(h);
	});
});

test("no-UI sessions get distinct actionable refusals and never open a dialog", async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-noui-");
		// yolo: the decision is allow, so the refusal comes from the helper's
		// no-UI branch with the actionable diagnostic.
		const ctxYolo = harnessCtx(h, cwd, { hasUI: false });
		await startSession(h, ctxYolo);
		await setProfile(h, ctxYolo, "yolo");
		const callsYolo: SelectCall[] = [];
		scriptSelect(ctxYolo, [], callsYolo);
		const allowed = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctxYolo);
		assert.equal(allowed.isError, true);
		assert.match(resultText(allowed), /no interactive UI is available/);
		assert.match(resultText(allowed), /interactive session/);
		assert.equal(callsYolo.length, 0, "no dialog attempts");
		assert.equal(existsSync(projectConfigPath(cwd)), false);
		await shutdownSession(h);
		// default: no-UI also refuses with the actionable diagnostic.
		const ctxDefault = harnessCtx(h, cwd, { hasUI: false });
		await startSession(h, ctxDefault);
		const callsDefault: SelectCall[] = [];
		scriptSelect(ctxDefault, [], callsDefault);
		const denied = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctxDefault);
		assert.equal(denied.isError, true);
		assert.match(resultText(denied), /no interactive UI is available/);
		assert.equal(callsDefault.length, 0);
		await shutdownSession(h);
	});
});

test("capability-limited hosts offer session grant and deny only, append the offerable note on non-grants, and still grant sessions", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-caplim-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		// First call: inspect the offered options, then cancel.
		const gate = deferred<string | undefined>();
		scriptSelect(ctx, [gate.promise], calls);
		const cancelled = tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		await waitFor(() => calls.length === 1);
		assert.deepEqual(calls[0].options, ["Grant for session", "Deny"], "no editor means no persistent save actions");
		gate.resolve(undefined);
		const cancelResult = await cancelled;
		assert.equal(cancelResult.isError, true);
		assert.match(resultText(cancelResult), /the request was not approved/);
		assert.match(resultText(cancelResult), /only a session grant was offerable/i);
		// Second call: explicit denial also carries the note.
		scriptSelect(ctx, ["Deny"], calls);
		scriptInput(ctx, [undefined]);
		const denied = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(denied.isError, true);
		assert.match(resultText(denied), /Read request denied/);
		assert.match(resultText(denied), /only a session grant was offerable/i);
		// Third call: a session grant works under capability-limited UI.
		scriptSelect(ctx, ["Grant for session"], calls);
		const granted = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		assert.equal(granted.isError, undefined);
		assert.match(resultText(granted), /session scope/);
		assert.ok(effectiveReadRoots(h).includes(external));
		await shutdownSession(h);
	});
});

// ── Abort, concurrency, staleness, config races ──────────────────────────────

test("aborting the owning signal while the dialog is open grants nothing and writes nothing", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-abort-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		const gate = deferred<string | undefined>();
		scriptSelect(ctx, [gate.promise], calls);
		const ac = new AbortController();
		const pending = tool(h).execute("id", { path: path.join(external, "data.txt") }, ac.signal, undefined, ctx);
		await waitFor(() => calls.length === 1);
		ac.abort();
		const result = await pending;
		assert.equal(result.isError, true);
		assert.match(resultText(result), /[Rr]efused|[Aa]bort/);
		assert.deepEqual(h.steering, []);
		assert.deepEqual(effectiveReadRoots(h), [], "no grant");
		assert.equal(existsSync(projectConfigPath(cwd)), false, "no write");
		gate.resolve(undefined); // settle the scripted selector; the gate already cancelled
		await shutdownSession(h);
	});
});

test("an out-of-band config write during the open dialog is detected and fails closed", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-race-during-");
		const racer = externalDir();
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		await setProfile(h, ctx, "yolo");
		const calls: SelectCall[] = [];
		const gate = deferred<string | undefined>();
		scriptSelect(ctx, [gate.promise], calls);
		const pending = tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		await waitFor(() => calls.length === 1);
		addToConfigScope("project", { readRoots: [racer] }, { cwd });
		gate.resolve("Grant for session");
		const result = await pending;
		assert.equal(result.isError, true, "out-of-band config write during dialog fails closed");
		assert.match(resultText(result), /config changed while waiting/);
		const saved = JSON.parse(readFileSync(projectConfigPath(cwd), "utf8")) as { readRoots?: string[] };
		assert.ok(saved.readRoots?.includes(racer), "the racing write stays intact");
		assert.ok(!saved.readRoots?.includes(external), "the refused grant writes nothing to disk");
		const roots = effectiveReadRoots(h);
		assert.ok(!roots.includes(external), "the refused grant is not added to session roots");
		await shutdownSession(h);
	});
});

test("a policy transition while the dialog is open invalidates it and fails closed before any write", posixGrantPaths, async () => {
	// Through the extension, every epoch-advancing transition (here /guard
	// reload) invalidates the dialog gate synchronously first, so the observed
	// refusal is the gate invalidation; the post-answer epoch revalidation
	// ("Read grant expired; nothing saved or replayed") remains as
	// defense-in-depth for non-wrapper epoch advances.
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-epoch-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		const gate = deferred<string | undefined>();
		scriptSelect(ctx, [gate.promise], calls);
		const pending = tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		await waitFor(() => calls.length === 1);
		await h.commandHandlers.get("guard")!("reload", ctx);
		gate.resolve("Grant for session");
		const result = await pending;
		assert.equal(result.isError, true);
		assert.match(resultText(result), /Read grant refused/);
		assert.match(resultText(result), /approval expired/);
		assert.deepEqual(effectiveReadRoots(h), [], "nothing granted");
		assert.equal(existsSync(projectConfigPath(cwd)), false, "nothing written");
		await shutdownSession(h);
	});
});

test("the one dialog gate serializes concurrent requests: the winner grants once, the queued loser re-evaluates and reports the path as already covered", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-concurrent-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		const gate = deferred<string | undefined>();
		scriptSelect(ctx, [gate.promise], calls);
		const first = tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		await waitFor(() => calls.length === 1);
		const second = tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(calls.length, 1, "the second request waits on the open dialog");
		gate.resolve("Grant for session");
		const win = await first;
		const lose = await second;
		assert.equal(win.isError, undefined);
		assert.match(resultText(win), /session scope/);
		assert.notEqual(lose.isError, true);
		assert.match(resultText(lose), /already covered/);
		assert.equal(calls.length, 1, "the queued loser never opened a second dialog");
		const roots = effectiveReadRoots(h);
		assert.equal(roots.filter((root) => root === external).length, 1, "no double grant");
		assert.equal(existsSync(projectConfigPath(cwd)), false, "no duplicated write");
		await shutdownSession(h);
	});
});

test("a queued request whose path is not covered by the winner's grant opens a fresh dialog instead of reporting already covered", posixGrantPaths, async () => {
	const extA = externalDir();
	const extB = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-uncovered-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		const gate = deferred<string | undefined>();
		scriptSelect(ctx, [gate.promise, undefined], calls);
		const first = tool(h).execute("id-a", { path: path.join(extA, "data.txt") }, undefined, undefined, ctx);
		await waitFor(() => calls.length === 1);
		const second = tool(h).execute("id-b", { path: path.join(extB, "data.txt") }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(calls.length, 1, "the second request waits on the open dialog");
		gate.resolve("Grant for session");
		const win = await first;
		const lose = await second;
		assert.equal(win.isError, undefined);
		assert.match(resultText(win), /session scope/);
		assert.equal(calls.length, 2, "the queued loser opened a second dialog because its path was not covered");
		assert.equal(lose.isError, true);
		assert.doesNotMatch(resultText(lose), /already covered/);
		assert.match(resultText(lose), /not approved/);
		await shutdownSession(h);
	});
});

test("queued request_read_access hits the re-evaluation cap and fails closed with an expired record", posixGrantPaths, async () => {
	const external = externalDir();
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-cap-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		let releaseA!: (choice: string | undefined) => void;
		let selectCalls = 0;
		(ctx.ui as Record<string, unknown>).select = async () => {
			selectCalls++;
			// Intentionally ignore abort signal so the first request holds the lease across reloads.
			return await new Promise<string | undefined>((resolve) => { releaseA = resolve; });
		};
		const first = tool(h).execute("req-cap-a", { path: path.join(external, "a.txt") }, undefined, undefined, ctx);
		await waitFor(() => selectCalls === 1);
		const second = tool(h).execute("req-cap-b", { path: path.join(external, "b.txt") }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 10));
		for (let i = 0; i < 33; i++) {
			await h.commandHandlers.get("guard")!("reload", ctx);
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		const resB = await second;
		assert.equal(resB.isError, true);
		assert.match(resultText(resB), /No read grant: approval expired after repeated policy changes/);
		assert.doesNotMatch(resultText(resB), /No read grant: guard:/);
		assert.equal(selectCalls, 1);
		releaseA("Grant for session");
		const resA = await first;
		assert.equal(resA.isError, true);
		const records = h.entries.filter((e) => e.customType === "guard-prompt-v2").map((e) => e.data as { toolCallId: string; outcome: string });
		const bRecords = records.filter((r) => r.toolCallId === "req-cap-b");
		assert.equal(bRecords.length, 1);
		assert.equal(bRecords[0].outcome, "expired");
		await shutdownSession(h);
	});
});

test("queued request_read_access does not report a symlink pointing outside allowed roots as already covered", posixGrantPaths, async () => {
	const extA = externalDir();
	const extB = externalDir();
	writeFileSync(path.join(extB, "secret.txt"), "secret");
	const linkPath = path.join(extA, "escape-link.txt");
	symlinkSync(path.join(extB, "secret.txt"), linkPath);
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-symlink-");
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		const calls: SelectCall[] = [];
		const gate = deferred<string | undefined>();
		scriptSelect(ctx, [gate.promise, undefined], calls);
		const first = tool(h).execute("sym-a", { path: path.join(extA, "data.txt") }, undefined, undefined, ctx);
		await waitFor(() => calls.length === 1);
		const second = tool(h).execute("sym-b", { path: linkPath }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 20));
		gate.resolve("Grant for session");
		const win = await first;
		const lose = await second;
		assert.equal(win.isError, undefined);
		assert.equal(calls.length, 2, "symlink to uncovered external target must open a fresh dialog");
		assert.equal(lose.isError, true);
		assert.doesNotMatch(resultText(lose), /already covered/);
		await shutdownSession(h);
	});
});

test("grant-session succeeds without touching or locking guard.json on disk even when config dirs are read-only", posixGrantPaths, async () => {
	const external = externalDir();
	writeFileSync(path.join(external, "data.txt"), "granted-read");
	await withTempHome(async () => {
		const h = makeHarness();
		const cwd = tempDir("guard-req-access-readonly-dir-");
		const projectDir = path.dirname(projectConfigPath(cwd));
		const userDir = path.dirname(userConfigPath(process.env.HOME!));
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(userDir, { recursive: true });
		const ctx = harnessCtx(h, cwd);
		await startSession(h, ctx);
		chmodSync(projectDir, 0o555);
		chmodSync(userDir, 0o555);
		try {
			const calls: SelectCall[] = [];
			scriptSelect(ctx, ["Grant for session"], calls);
			const result = await tool(h).execute("id", { path: path.join(external, "data.txt") }, undefined, undefined, ctx);
			assert.equal(result.isError, undefined, "grant-session must succeed without writing or locking disk config");
			assert.match(resultText(result), /session scope/);
			assert.ok(effectiveReadRoots(h).includes(external));
		} finally {
			chmodSync(projectDir, 0o755);
			chmodSync(userDir, 0o755);
			await shutdownSession(h);
		}
	});
});

