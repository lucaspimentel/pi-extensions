// Harness tests for guard's prompt-record ledger (extensions/guard/prompt-record.ts
// and its wiring in extensions/guard/index.ts): one custom session entry per
// interactive prompt and per refusal, the refusal classifier, the payload
// rules (capped strings, omitted fields), the once-per-session warning, and the
// guarantee that a record never changes enforcement.
//
// Run: node --test tests/guard-prompt-record.test.mts
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { initTheme } from "@earendil-works/pi-coding-agent";

import guardExtension from "../extensions/guard/index.ts";
import {
	GUARD_PROMPT_CUSTOM_TYPE,
	PROMPT_RECORD_SUBJECT_LIMIT,
	buildPromptRecord,
	extractPromptRecords,
	formatPromptSummary,
	promptActionFor,
	promptCallSubjects,
	promptCallText,
	promptRecordSubject,
	promptRefusal,
	recordedRefusal,
	refusalOutcomeFor,
	refusalReason,
	RuntimeNotReadyError,
	summarizePromptRecords,
	writePromptRecord,
	type PromptRecord,
} from "../extensions/guard/prompt-record.ts";
import { DialogCancelledError } from "../extensions/guard/dialogs.ts";
import { drainTempDirs, makeTempDir, tempDirs } from "./guard-test-temp.mts";

// Owned-stage components need an initialized host theme.
initTheme("dark", false);

after(() => { drainTempDirs(); });

/** The real home, captured before any HOME override in a test. */
const REAL_HOME = process.env.HOME ?? os.homedir();

/**
 * A grantable external directory: outside the workspace and outside the
 * reserved sandbox mountpoints, under the real home (never /tmp). Created
 * before any HOME override so mount resolution sees the real path. An absolute
 * prefix is the one case the shared helper does not cover (it joins
 * `os.tmpdir()`), so the directory is adopted for the same cleanup.
 */
function externalDir(): string {
	const dir = realpathSync(mkdtempSync(path.join(REAL_HOME, ".guard-record-grant-")));
	tempDirs.push(dir);
	return dir;
}

/** Override HOME for the duration of fn so guard config stays in a temp dir. */
async function withTempHome<T>(fn: () => Promise<T> | T): Promise<T> {
	const realHome = process.env.HOME;
	const realUserProfile = process.env.USERPROFILE;
	process.env.HOME = makeTempDir("guard-record-home-");
	if (process.platform === "win32") process.env.USERPROFILE = process.env.HOME;
	try {
		return await fn();
	} finally {
		if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
		if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
	}
}

// ── Pure module: the refusal classifier and the payload rules ────────────────

test("refusalOutcomeFor classifies guard refusals, foreign cancellations, and the rest", () => {
	assert.equal(refusalOutcomeFor(promptRefusal("expired", "guard: approval expired after a policy change")), "expired");
	assert.equal(refusalOutcomeFor(promptRefusal("refused-rules", "guard: the reviewed rules no longer authorize the selected steps")), "refused-rules");
	assert.equal(refusalOutcomeFor(promptRefusal("headless-deny", "guard: headless prompts deny")), "headless-deny");
	assert.equal(refusalOutcomeFor(promptRefusal("cancelled", "guard: call aborted; nothing saved or executed")), "cancelled");
	assert.equal(refusalOutcomeFor(new Error("guard: x")), "error");
	// An already-recorded refusal is skipped by every recording catch.
	assert.equal(refusalOutcomeFor(recordedRefusal("guard: execution denied")), null);
	// Foreign cancellations are typed: the dialog gate and an aborted SDK selector.
	assert.equal(refusalOutcomeFor(new DialogCancelledError("guard: dialog cancelled: approval expired during shutdown")), "cancelled");
	assert.equal(refusalOutcomeFor(Object.assign(new Error("the operation was aborted"), { name: "AbortError" })), "cancelled");
	// The runtime's readiness gate is staleness, not an unexpected failure.
	assert.equal(refusalOutcomeFor(new RuntimeNotReadyError("guard: runtime disposed")), "expired");
	assert.equal(refusalOutcomeFor(new RuntimeNotReadyError("guard: unresolved teardown: worker did not stop")), "expired");
	assert.equal(refusalOutcomeFor(new RuntimeNotReadyError("guard: policy transition in progress; retry the call")), "expired");
	// No message is ever classified: a plain error carrying a gate's wording is an
	// unexpected failure, and only the type makes it staleness or a cancellation.
	assert.equal(refusalOutcomeFor(new Error("guard: dialog cancelled: call aborted")), "error");
	assert.equal(refusalOutcomeFor(new Error("guard: runtime disposed")), "error");
	assert.equal(refusalOutcomeFor(new Error("guard: unresolved teardown: worker did not stop")), "error");
	assert.equal(refusalOutcomeFor("boom"), "error");
	// Only guard's own refusals drop the "Error: " rendering.
	assert.equal(refusalReason(promptRefusal("error", "guard: x")), "guard: x");
	assert.equal(refusalReason(new Error("boom")), "Error: boom");
});

test("buildPromptRecord caps every ledger string and omits absent fields", () => {
	const long = "x".repeat(500);
	const record = buildPromptRecord({
		tool: "bash", class: "host-shell", kind: "host-shell", action: "prompt",
		subjects: [long], display: long, reason: "widened by the default profile cell",
		profile: "default", fromCodemode: false, toolCallId: "call_1",
	}, "allow-once", { dialogMs: -5, rules: [long] });
	assert.equal(record.display.length, 300);
	assert.match(record.display, /^x+\.\.\. \(\+\d+ more chars\) \.\.\.x+$/);
	// Subjects are guard's own canonical text, not something a dialog showed, so
	// they keep their exact spelling up to their own (much larger) bound.
	assert.equal(record.subjects[0], long);
	assert.equal(record.rules?.[0]?.length, 300);
	assert.equal(record.reason, "widened by the default profile cell");
	assert.equal(record.dialogMs, 0, "a negative measurement is clamped, never dropped");
	assert.equal("scope" in record, false);
	assert.equal("root" in record, false);
	assert.equal("switchedTo" in record, false);

	// No decision was reached, so there is no action to name.
	const aborted = buildPromptRecord({
		tool: "bash", class: "host-shell", kind: "host-shell",
		subjects: [], display: "", reason: "guard: call aborted; nothing saved or executed",
		profile: "default", fromCodemode: true, toolCallId: "call_2",
	}, "cancelled");
	assert.equal("action" in aborted, false);
	assert.equal(aborted.fromCodemode, true);
	assert.equal("dialogMs" in aborted, false, "no dialog opened");
});

test("ledger subjects keep their own bound while dialog text takes the window", () => {
	const exact = "y".repeat(PROMPT_RECORD_SUBJECT_LIMIT);
	const over = "z".repeat(PROMPT_RECORD_SUBJECT_LIMIT + 1000);
	const base = {
		tool: "bash", class: "host-shell", kind: "host-shell", action: "prompt" as const,
		profile: "default", fromCodemode: false, toolCallId: "call_bound",
	};
	const record = buildPromptRecord({ ...base, subjects: [exact, over], display: "echo ok", reason: "widened by the default profile cell" }, "allow-once", { root: "/" + "d".repeat(400) });
	assert.equal(record.subjects[0], exact);
	assert.equal(record.subjects[1]?.length, PROMPT_RECORD_SUBJECT_LIMIT);
	assert.match(record.subjects[1] ?? "", /\.\.\. \(\+\d+ more chars\) \.\.\./);
	assert.equal(promptRecordSubject(over).length, PROMPT_RECORD_SUBJECT_LIMIT);
	assert.equal(record.root?.length, 300);
	// A local path in `display` takes the same window a command does.
	const longPath = { kind: "local-write", tool: "write", path: "/" + "d".repeat(400) + "/file.ts" } as const;
	assert.ok(promptCallText(longPath).length <= 300);
	assert.match(promptCallText(longPath), /\.\.\. \(\+\d+ more chars\) \.\.\./);
	assert.equal(GUARD_PROMPT_CUSTOM_TYPE, "guard-prompt-v2");
});

test("a structured record keeps the built title and the exact effects", () => {
	const long = "/" + "d".repeat(5000) + "/f.ts";
	const base = {
		tool: "fs_manage",
		class: "structured",
		kind: "structured",
		action: "prompt" as const,
		subjects: [`remove:${long}`],
		display: ["guard: fs_manage: requires approval", "remove ./x", "  local-write  remove ./x", ...Array.from({ length: 10 }, (_, i) => `  filler ${i}`)].join("\n"),
		effects: [
			{ kind: "local-write", path: long, subject: `remove:${long}` },
			{ kind: "remote-write", subject: "push:repo:origin:main" },
		],
		reason: `structured tool requires approval: remove:${long}`,
		profile: "default",
		fromCodemode: false,
		toolCallId: "call-1",
	};
	const record = buildPromptRecord(base, "allow-once", { dialogMs: 1200 });
	// A structured display keeps at most the documented line count, each in the window.
	const lines = record.display.split("\n");
	assert.ok(lines.length <= 8);
	for (const line of lines) assert.ok(line.length <= 300);
	assert.equal(lines[0], "guard: fs_manage: requires approval");
	// Effects are exact, absolute, and capped only by the much larger subject bound.
	assert.equal(record.effects?.length, 2);
	assert.equal(record.effects?.[0].path?.length, PROMPT_RECORD_SUBJECT_LIMIT);
	assert.equal(record.effects?.[0].subject.length, PROMPT_RECORD_SUBJECT_LIMIT);
	assert.equal(record.effects?.[1].kind, "remote-write");
	assert.equal("path" in (record.effects?.[1] ?? {}), false);
	assert.equal((record.effects?.[0] as Record<string, unknown>).label, undefined);
	assert.equal(record.reason, base.reason);
	// A non-structured record keeps the single-window display and no effects.
	const shell = buildPromptRecord({
		tool: "bash", class: "host-shell", kind: "host-shell", subjects: [], display: "git status",
		reason: "asks", profile: "default", fromCodemode: false, toolCallId: "call-2",
	}, "allow-once");
	assert.equal(shell.display, "git status");
	assert.equal("effects" in shell, false);
});

test("promptActionFor, promptCallText, and promptCallSubjects project one call", () => {
	assert.equal(promptActionFor("allow"), "allow");
	assert.equal(promptActionFor("deny"), "deny");
	assert.equal(promptActionFor("classify"), "prompt");
	const shell = { kind: "host-shell", shell: "host-bash", command: "git push origin main" } as const;
	assert.equal(promptCallText(shell), "git push origin main");
	assert.deepEqual(promptCallSubjects(shell, null), []);
	const write = { kind: "local-write", tool: "write", path: "/tmp/x.txt" } as const;
	assert.equal(promptCallText(write), "/tmp/x.txt");
	assert.deepEqual(promptCallSubjects(write, null), ["/tmp/x.txt"]);
	const wf = { kind: "web-fetch", url: "https://example.com" } as const;
	assert.equal(promptCallText(wf), "https://example.com");
	assert.deepEqual(promptCallSubjects(wf, null), ["https://example.com"]);
	const mcp = { kind: "remote-write", tool: "mcp", input: { server: "slack", tool: "post_message" } } as const;
	assert.equal(promptCallText(mcp), "mcp__slack__post_message");
	assert.deepEqual(promptCallSubjects(mcp, null), ["mcp__slack__post_message"]);
});

test("writePromptRecord reports failure instead of throwing", () => {
	const ok = writePromptRecord(() => ({ tool: "bash" } as unknown as PromptRecord), () => {});
	assert.equal(ok, true);
	assert.equal(writePromptRecord(() => { throw new Error("payload"); }, () => {}), false);
	assert.equal(writePromptRecord(() => ({ tool: "bash" } as unknown as PromptRecord), () => { throw new Error("no session file"); }), false);
});

// ── Harness: the five prompt and refusal surfaces ────────────────────────────

interface Harness {
	handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>>;
	commandHandlers: Map<string, (args: string, ctx: unknown) => Promise<void>>;
	registeredTools: Map<string, { execute: (...args: any[]) => Promise<any> }>;
	entries: Array<{ customType: string; data: PromptRecord }>;
	notifications: string[];
	appendEntryThrows: boolean;
}

function makeHarness(): Harness {
	const h: Harness = {
		handlers: {},
		commandHandlers: new Map(),
		registeredTools: new Map(),
		entries: [],
		notifications: [],
		appendEntryThrows: false,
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
		appendEntry: (customType: string, data: unknown) => {
			if (h.appendEntryThrows) throw new Error("the session file is unavailable");
			h.entries.push({ customType, data: data as PromptRecord });
		},
		sendUserMessage: () => {},
		getCommands: () => [],
		getActiveTools: () => [],
		getAllTools: () => [],
		events: { on: () => () => {}, emit: () => {} },
	};
	(guardExtension as (api: unknown) => void)(api);
	return h;
}

/** The prompt I/O surface: scripted selector answers, consumed in order. */
function harnessCtx(h: Harness, cwd: string, options: { hasUI?: boolean; select?: Array<string | undefined> } = {}): Record<string, any> {
	const script = [...(options.select ?? [])];
	return {
		cwd,
		hasUI: options.hasUI ?? true,
		// rpc keeps the plain native selector (no owned editor stages), which is
		// all the once/deny paths of these tests need.
		mode: "rpc",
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
			setStatus: () => {},
			setWorkingVisible: () => {},
			select: async () => script.shift(),
			input: async () => undefined,
			theme: { fg: (_role: string, s: string) => s },
		},
	};
}

async function startSession(h: Harness, ctx: Record<string, any>): Promise<void> {
	for (const handler of h.handlers.session_start ?? []) await handler({}, ctx);
}

async function setProfile(h: Harness, ctx: Record<string, any>, profile: string): Promise<void> {
	await h.commandHandlers.get("guard")!(`profile ${profile}`, ctx);
}

function toolCall(h: Harness, event: Record<string, unknown>, ctx: Record<string, any>): Promise<{ block?: boolean; reason?: string } | undefined> {
	return Promise.resolve(h.handlers.tool_call![0]!(event, ctx) as { block?: boolean; reason?: string } | undefined);
}

test("a hook-level policy deny records one refusal with the decision fields", () => withTempHome(async () => {
	const h = makeHarness();
	const ctx = harnessCtx(h, makeTempDir("guard-record-cwd-"));
	await startSession(h, ctx);
	// The readonly profile denies host shell execution outright.
	await setProfile(h, ctx, "readonly");
	const blocked = await toolCall(h, { toolName: "bash", toolCallId: "call_deny_1", input: { command: "touch /var/tmp/guard-record-probe" } }, ctx);
	assert.equal(blocked?.block, true);
	assert.equal(typeof blocked?.reason, "string");
	assert.equal(h.entries.length, 1);
	const { customType, data } = h.entries[0]!;
	assert.equal(customType, GUARD_PROMPT_CUSTOM_TYPE);
	assert.equal(data.tool, "bash");
	assert.equal(data.class, "host-shell");
	assert.equal(data.kind, "host-shell");
	assert.equal(data.action, "deny");
	assert.equal(data.outcome, "deny");
	assert.equal(data.profile, "readonly");
	assert.equal(data.fromCodemode, false);
	assert.equal(data.toolCallId, "call_deny_1");
	assert.equal(`guard: ${data.reason}`, blocked?.reason, "the recorded reason matches the block the model saw");
	assert.deepEqual(data.subjects, ["touch /var/tmp/guard-record-probe"]);
	assert.equal(data.display, "touch /var/tmp/guard-record-probe");
	assert.equal(data.dialogMs, undefined, "no dialog opened");
	// The entry timestamp comes from the session entry itself.
	assert.equal("ts" in data, false);
	assert.equal("rules" in data, false);
}));

test("a nested call records fromCodemode, still exactly once", () => withTempHome(async () => {
	const h = makeHarness();
	const ctx = harnessCtx(h, makeTempDir("guard-record-cwd-"));
	await startSession(h, ctx);
	await setProfile(h, ctx, "readonly");
	const blocked = await toolCall(h, {
		toolName: "bash", toolCallId: "call_nested_2/1", parentToolCallId: "call_nested_2",
		input: { command: "touch /var/tmp/guard-record-probe" },
	}, ctx);
	assert.equal(blocked?.block, true);
	assert.match(String(blocked?.reason), /from codemode script/);
	assert.equal(h.entries.length, 1);
	assert.equal(h.entries[0]!.data.fromCodemode, true);
	assert.equal(h.entries[0]!.data.toolCallId, "call_nested_2/1");
}));

test("a write/edit prompt records its answer and its dialog time", () => withTempHome(async () => {
	const h = makeHarness();
	const workspace = makeTempDir("guard-record-cwd-");
	const target = path.join(makeTempDir("guard-record-out-"), "probe.txt");
	const ctx = harnessCtx(h, workspace, { select: ["Deny (steer)"] });
	await startSession(h, ctx);
	const blocked = await toolCall(h, { toolName: "write", toolCallId: "call_write_1", input: { file_path: target, content: "x" } }, ctx);
	assert.equal(blocked?.block, true);
	assert.equal(blocked?.reason, "guard: write/edit denied");
	assert.equal(h.entries.length, 1);
	const data = h.entries[0]!.data;
	assert.equal(data.tool, "write");
	assert.equal(data.kind, "local-write");
	assert.equal(data.action, "prompt");
	assert.equal(data.outcome, "deny-once");
	assert.deepEqual(data.subjects, [target]);
	assert.equal(data.display, target);
	assert.equal(typeof data.dialogMs, "number");
	assert.ok((data.dialogMs ?? -1) >= 0);
}));

test("a headless write/edit prompt records headless-deny", () => withTempHome(async () => {
	const h = makeHarness();
	const workspace = makeTempDir("guard-record-cwd-");
	const target = path.join(makeTempDir("guard-record-out-"), "probe.txt");
	const ctx = harnessCtx(h, workspace, { hasUI: false });
	await startSession(h, ctx);
	const blocked = await toolCall(h, { toolName: "write", toolCallId: "call_headless_1", input: { file_path: target, content: "x" } }, ctx);
	assert.equal(blocked?.block, true);
	assert.equal(h.entries.length, 1);
	assert.equal(h.entries[0]!.data.outcome, "headless-deny");
	assert.equal(h.entries[0]!.data.action, "deny");
}));

test("a bash prompt records its answer, then blocks the call", () => withTempHome(async () => {
	const h = makeHarness();
	const ctx = harnessCtx(h, makeTempDir("guard-record-cwd-"), { select: ["Deny (steer)"] });
	await startSession(h, ctx);
	const blocked = await toolCall(h, { toolName: "bash", toolCallId: "call_exec_1", input: { command: "touch /var/tmp/guard-record-probe" } }, ctx);
	assert.equal(blocked?.block, true);
	assert.equal(h.entries.length, 1);
	const data = h.entries[0]!.data;
	assert.equal(data.tool, "bash");
	assert.equal(data.action, "prompt");
	assert.equal(data.outcome, "deny-once");
	assert.equal(data.toolCallId, "call_exec_1");
	assert.equal(typeof data.dialogMs, "number");
	assert.equal("switchedTo" in data, false);
}));

test("an aborted call records a cancellation, with no decision to name", () => withTempHome(async () => {
	const h = makeHarness();
	const ctx = harnessCtx(h, makeTempDir("guard-record-cwd-"));
	await startSession(h, ctx);
	ctx.ui.select = async () => {
		throw Object.assign(new Error("the operation was aborted"), { name: "AbortError" });
	};
	const blocked = await toolCall(h, { toolName: "bash", toolCallId: "call_abort_1", input: { command: "touch /var/tmp/guard-record-probe" } }, ctx);
	assert.equal(blocked?.block, true);
	assert.equal(h.entries.length, 1);
	const data = h.entries[0]!.data;
	assert.equal(data.outcome, "cancelled");
	assert.equal(data.toolCallId, "call_abort_1");
	assert.equal(data.action, "prompt");
	assert.equal(data.dialogMs, undefined);
}));

test("a fail-closed block records expired before session_start and keeps its reason", () => withTempHome(async () => {
	const h = makeHarness();
	const ctx = harnessCtx(h, makeTempDir("guard-record-cwd-"));
	// No session_start: policyFor throws RuntimeNotReadyError and the hook fails closed.
	const blocked = await toolCall(h, { toolName: "bash", toolCallId: "call_closed_1", input: { command: "ls" } }, ctx);
	assert.equal(blocked?.block, true);
	assert.match(String(blocked?.reason), /failed closed/);
	assert.equal(h.entries.length, 1);
	const data = h.entries[0]!.data;
	assert.equal(data.outcome, "expired");
	assert.equal(data.tool, "bash");
	// The call cannot be mapped before the session exists, so the classification
	// fields stay unknown; the tool name is still the truth that matters.
	assert.equal(data.class, "unknown");
	assert.equal(data.kind, "unknown");
	assert.equal("action" in data, false);
}));

test("read-grant prompts record their answers, including the refusal paths", { skip: process.platform === "win32" ? "read grants require POSIX mount paths" : false }, () => withTempHome(async () => {
	const h = makeHarness();
	const workspace = makeTempDir("guard-record-cwd-");
	// Outside the workspace, so the request is a real read grant rather than one
	// guard refuses as already covered, and outside /tmp (a reserved mount).
	const requested = path.join(externalDir(), "config.json");
	const ctx = harnessCtx(h, workspace, { select: ["Deny"] });
	await startSession(h, ctx);
	const denied = await h.registeredTools.get("request_read_access")!.execute("call_read_1", { path: requested }, undefined, undefined, ctx);
	assert.equal(denied.isError, true);
	assert.match(String(denied.content[0].text), /Read request denied/);
	assert.equal(h.entries.length, 1);
	const data = h.entries[0]!.data;
	assert.equal(data.tool, "request_read_access");
	// The decision layer's own mapping: guard's request tool declares
	// readOnlyHint false and no destructive hint, so the annotation stage and the
	// name heuristic both pass it through to the fail-closed remote-write class.
	// The record reports that mapping; the grant's subject is the requested path.
	assert.equal(data.class, "meta");
	assert.equal(data.kind, "meta");
	assert.equal(data.outcome, "deny-once");
	assert.deepEqual(data.subjects, [requested]);
	assert.equal(data.display, requested);
	assert.equal(typeof data.dialogMs, "number");

	// Cancelling the selector grants nothing and records no-grant instead.
	const cancelled = harnessCtx(h, workspace, { select: [undefined] });
	await startSession(h, cancelled);
	await h.registeredTools.get("request_read_access")!.execute("call_read_2", { path: requested }, undefined, undefined, cancelled);
	assert.equal(h.entries.length, 2);
	assert.equal(h.entries[1]!.data.outcome, "no-grant");
	assert.equal(h.entries[1]!.data.toolCallId, "call_read_2");
}));

test("a headless read request records headless-deny", () => withTempHome(async () => {
	const h = makeHarness();
	const workspace = makeTempDir("guard-record-cwd-");
	const requested = path.join(externalDir(), "config.json");
	const ctx = harnessCtx(h, workspace, { hasUI: false });
	await startSession(h, ctx);
	const denied = await h.registeredTools.get("request_read_access")!.execute("call_read_3", { path: requested }, undefined, undefined, ctx);
	assert.equal(denied.isError, true);
	assert.equal(h.entries.length, 1);
	assert.equal(h.entries[0]!.data.outcome, "headless-deny");
	assert.equal(h.entries[0]!.data.action, "allow");
}));

test("a failed write warns once per session and never changes enforcement", () => withTempHome(async () => {
	const h = makeHarness();
	const ctx = harnessCtx(h, makeTempDir("guard-record-cwd-"));
	await startSession(h, ctx);
	await setProfile(h, ctx, "readonly");
	h.appendEntryThrows = true;
	const first = await toolCall(h, { toolName: "bash", toolCallId: "call_warn_1", input: { command: "touch /var/tmp/guard-record-probe" } }, ctx);
	const second = await toolCall(h, { toolName: "bash", toolCallId: "call_warn_2", input: { command: "touch /var/tmp/guard-record-probe" } }, ctx);
	assert.equal(first?.block, true, "the block still happens");
	assert.equal(second?.block, true);
	assert.equal(typeof second?.reason, "string", "the block reason is unchanged");
	assert.equal(h.entries.length, 0);
	assert.equal(h.notifications.filter((message) => /could not record a prompt entry/.test(message)).length, 1);
}));

test("extractPromptRecords, summarizePromptRecords, and formatPromptSummary aggregate branch entries", () => {
	const r1 = buildPromptRecord({
		tool: "bash", class: "host-shell", kind: "host-shell", action: "prompt",
		subjects: ["npm test"], display: "npm test", reason: "asks",
		profile: "work", fromCodemode: false, toolCallId: "c1",
	}, "allow-once", { dialogMs: 100 });
	const r2 = buildPromptRecord({
		tool: "bash", class: "host-shell", kind: "host-shell", action: "prompt",
		subjects: ["npm test"], display: "npm test", reason: "asks",
		profile: "work", fromCodemode: false, toolCallId: "c2",
	}, "allow-once", { dialogMs: 250 });
	const r3 = buildPromptRecord({
		tool: "write", class: "local-write", kind: "local-write", action: "prompt",
		subjects: ["/tmp/x.txt"], display: "/tmp/x.txt", reason: "non-git",
		profile: "work", fromCodemode: false, toolCallId: "c3",
	}, "deny-once", { dialogMs: 50 });

	const extracted = extractPromptRecords([
		{ type: "message", role: "user", content: "hi" },
		{ type: "custom", customType: "other", data: { tool: "bash", outcome: "allow-once" } },
		{ type: "custom", customType: GUARD_PROMPT_CUSTOM_TYPE, data: r1 },
		{ type: "custom", customType: GUARD_PROMPT_CUSTOM_TYPE, data: r2 },
		{ type: "custom", customType: GUARD_PROMPT_CUSTOM_TYPE, data: r3 },
	]);
	assert.equal(extracted.length, 3);

	const summary = summarizePromptRecords(extracted);
	assert.equal(summary.total, 3);
	assert.equal(summary.totalDialogMs, 400);
	assert.deepEqual(summary.byOutcome, { "allow-once": 2, "deny-once": 1 });
	assert.deepEqual(summary.byTool, { bash: 2, write: 1 });
	assert.equal(summary.groups[0].tool, "bash");
	assert.equal(summary.groups[0].count, 2);

	const formatted = formatPromptSummary(summary);
	assert.match(formatted, /3 prompt record\(s\) \(400ms total dialog time\)/);
	assert.match(formatted, /bash \[allow-once\] x2: npm test/);
	assert.match(formatted, /write \[deny-once\] x1: \/tmp\/x\.txt/);

	assert.equal(formatPromptSummary(summarizePromptRecords([])), "guard: no prompt records in this session.");
});
