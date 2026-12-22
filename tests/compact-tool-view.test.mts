// compact-tool-view tests: pure gist derivation, the config loader, and the
// registerToolRenderer resolver (inline call-header gists, suppressed low-value
// gists, collapsed gist replacement, expanded/streaming delegation, the
// synthesized fallback body for a tool with no result renderer, hide mode,
// failure surfacing, and name pass-through).
//
// Run: node --test tests/compact-tool-view.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Box, Text } from "@earendil-works/pi-tui";

import compactToolView from "../extensions/compact-tool-view/index.ts";
import { DEFAULT_MODES, loadModes, resolveMode } from "../extensions/compact-tool-view/config.ts";
import { gistFor, isFailureResult } from "../extensions/compact-tool-view/gist.ts";

// ── Mock scaffolding ──────────────────────────────────────────────────────────

const WIDTH = 1000; // large enough that no wrapping occurs

// fg(role, text) wraps text with visible role markers so assertions can verify
// which role a line used.
const theme: any = {
	fg(role: string, text: string) {
		return `\u27e8${role}\u27e9${text}\u27e8/role\u27e9`;
	},
	bold(text: string) {
		return text;
	},
};

interface Loaded {
	resolver: (toolName: string, next: () => any) => any;
}

function loadExtension(agentDir: string): Loaded {
	// The factory reads the config at factory time via getAgentDir(), which
	// honors PI_CODING_AGENT_DIR.
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let resolver: ((toolName: string, next: () => any) => any) | undefined;
	const pi: any = {
		on() {
			return () => {};
		},
		registerToolRenderer(r: (toolName: string, next: () => any) => any) {
			resolver = r;
		},
	};
	(compactToolView as any)(pi);
	assert.ok(resolver, "extension did not register a tool renderer resolver");
	return { resolver };
}

function makeContext(args: unknown = {}, isError = false): any {
	return {
		args,
		toolCallId: "t1",
		state: {},
		isError,
		keyHint: (keybinding: string, description: string) => `[${keybinding}: ${description}]`,
	};
}

function makeBase() {
	return {
		renderResult: () => new Text("base body"),
	};
}

function renderLines(component: any, width = WIDTH): string[] {
	return (component.render(width) as string[]).map((line) => line.replace(/\s+$/, ""));
}

const emptyDir = () => mkdtempSync(join(tmpdir(), "ctv-empty-"));

/** The wrapped resolver for `web_fetch`, a non-suppressed tool whose base has no result renderer. */
const noBaseFetch = (agentDir = emptyDir()) => loadExtension(agentDir).resolver("web_fetch", () => undefined);

/** Asserts the streaming preview of a 7-line body: five lines, then the count and hint. */
function assertStreamingPreview(lines: string[]): void {
	assert.equal(lines.length, 6, JSON.stringify(lines));
	assert.ok(lines[0].includes("\u27e8toolOutput\u27e91"), JSON.stringify(lines));
	assert.ok(lines[4].includes("\u27e8toolOutput\u27e95"), JSON.stringify(lines));
	assert.ok(lines[5].includes("... (2 more lines,"), JSON.stringify(lines));
	assert.ok(lines[5].includes("[app.tools.expand: to expand]"), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("\u27e8toolOutput\u27e96")), JSON.stringify(lines));
}

function configDir(config: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), "ctv-config-"));
	writeFileSync(join(dir, "compact-tool-view.json"), JSON.stringify(config));
	return dir;
}

/** A result that is exactly one text block; results carrying anything else stay written out. */
const textResult = (text: string) => ({ content: [{ type: "text", text }] });

// The gist contract returns line objects; these helpers keep expectations
// readable. `normal` covers one or more normal lines, `dimmed` a dimmed extra.
const normal = (...texts: string[]) => texts.map((text) => ({ text }));
const dimmed = (text: string) => ({ text, dim: true });

// ── Gist derivation ───────────────────────────────────────────────────────────

test("read suppresses plain line counts and keeps truncation, image, and error gists", () => {
	assert.deepEqual(gistFor("read", textResult("a\nb\nc"), {}), []);
	assert.deepEqual(
		gistFor("read", { content: [{ type: "text", text: "a\nb" }], details: { truncation: { truncated: false, totalLines: 10 } } }, {}),
		[],
	);
	assert.deepEqual(
		gistFor("read", { content: [{ type: "text", text: "a\nb" }], details: { truncation: { truncated: true, totalLines: 412 } } }, {}),
		normal("412 lines, truncated"),
	);
	assert.deepEqual(
		gistFor("read", { content: [{ type: "text", text: "a\nb" }], details: { truncation: { truncated: true } } }, {}),
		normal("2 lines, truncated"),
	);
	assert.deepEqual(
		gistFor(
			"read",
			{ content: [{ type: "text", text: "Read image file [image/png]" }, { type: "image", data: "x", mimeType: "image/png" }] },
			{},
		),
		normal("image"),
	);
	assert.deepEqual(gistFor("read", { content: [{ type: "text", text: "ENOENT" }], isError: true }, {}), normal("error: ENOENT"));
});

test("bash and powershell gist the structured output line count", () => {
	const result = { content: [{ type: "text", text: "a\nb\nc" }], structuredContent: { output: "a\nb\nc", exit_code: 0 } };
	assert.deepEqual(gistFor("bash", result, {}), normal("done (3 lines)"));
	assert.deepEqual(gistFor("powershell", result, {}), normal("done (3 lines)"));
});

test("edit gists added and removed line counts", () => {
	const diff = "+1 a\n+2 b\n+3 c\n+4 d\n-1 e\n-2 f\n 3 g";
	assert.deepEqual(gistFor("edit", { content: [], details: { diff } }, {}), normal("+4 / -2"));
});

test("grep, find, and ls gist counts with limit markers", () => {
	assert.deepEqual(gistFor("grep", textResult("a:1:x\nb:2:y"), {}), normal("2 matches"));
	assert.deepEqual(gistFor("grep", { content: [], details: { matchLimitReached: 7 } }, {}), normal("7+ matches"));
	assert.deepEqual(gistFor("find", textResult("a\nb\nc"), {}), normal("3 files"));
	assert.deepEqual(gistFor("find", { content: [], details: { resultLimitReached: 23 } }, {}), normal("23+ files"));
	assert.deepEqual(gistFor("ls", textResult(Array.from({ length: 14 }, (_, i) => `e${i}`).join("\n")), {}), normal("14 entries"));
	assert.deepEqual(gistFor("ls", { content: [], details: { entryLimitReached: 14 } }, {}), normal("14+ entries"));
});

test("ffgrep and fffind gist their typed totals", () => {
	assert.deepEqual(gistFor("ffgrep", { content: [], details: { totalMatched: 7, totalFiles: 3 } }, {}), normal("7 matches in 3 files"));
	assert.deepEqual(gistFor("fffind", { content: [], details: { totalMatched: 23, totalFiles: 40 } }, {}), normal("23 files"));
});

test("python and node suppress ok and gist non-ok worker statuses", () => {
	assert.deepEqual(gistFor("python", { content: [], details: { status: "ok" } }, {}), []);
	assert.deepEqual(gistFor("node", { content: [], details: { status: "ok" } }, {}), []);
	assert.deepEqual(gistFor("node", { content: [], details: { status: "runtime_error" } }, {}), normal("runtime_error"));
	assert.deepEqual(gistFor("python", textResult("a\nb"), {}), normal("2 lines"));
});

test("write and action tools suppress success gists and keep errors and extra lines", () => {
	assert.deepEqual(gistFor("write", textResult("Successfully wrote to /x"), { content: "a\nb\nc" }), []);
	assert.deepEqual(gistFor("write", { content: [{ type: "text", text: "EACCES" }], isError: true }, {}), normal("error: EACCES"));
	assert.deepEqual(
		gistFor("write", { content: [{ type: "text", text: "ok" }, { type: "text", text: "guard: note" }] }, {}),
		[dimmed("guard: note")],
	);
	assert.deepEqual(gistFor("jira_update", textResult("Updated PROJ-1"), {}), []);
	assert.deepEqual(gistFor("request_read_access", textResult("Granted"), {}), []);
	assert.deepEqual(gistFor("fs_manage", { content: [{ type: "text", text: "created directory /tmp/x" }], details: { action: "mkdir" } }, {}), []);
	assert.deepEqual(
		gistFor("fs_manage", { content: [{ type: "text", text: "created directory /tmp/x" }, { type: "text", text: "guard: note" }], details: { action: "mkdir" } }, {}),
		[dimmed("guard: note")],
	);
	assert.deepEqual(
		gistFor("fs_manage", { content: [{ type: "text", text: "fs_manage: destination exists" }], details: { action: "move", failureReason: "destination exists" }, isError: true }, {}),
		normal("error: destination exists"),
	);
	assert.deepEqual(gistFor("jira_update", { content: [{ type: "text", text: "403" }], isError: true }, {}), normal("error: 403"));
});

test("memory_write gists the target and mode, not the file preview", () => {
	assert.deepEqual(gistFor("memory_write", { content: [], details: { target: "long_term", mode: "append" } }, {}), normal("MEMORY.md appended"));
	assert.deepEqual(gistFor("memory_write", { content: [], details: { target: "long_term", mode: "overwrite" } }, {}), normal("MEMORY.md overwritten"));
	assert.deepEqual(gistFor("memory_write", { content: [], details: { target: "daily", mode: "append" } }, {}), normal("daily log appended"));
	// An unexpected details shape (or none at all) falls through to the generic
	// line count of the result text, which is the target file preview.
	assert.deepEqual(gistFor("memory_write", textResult("Appended to daily log: /x\ny"), {}), normal("2 lines"));
});

test("scratchpad gists the action, and the counts for list", () => {
	assert.deepEqual(gistFor("scratchpad", { content: [], details: { count: 7, open: 3 } }, { action: "list" }), normal("3 open / 7 items"));
	assert.deepEqual(gistFor("scratchpad", textResult("Scratchpad is empty."), { action: "list" }), normal("empty"));
	assert.deepEqual(gistFor("scratchpad", { content: [], details: { action: "add" } }, { action: "add", text: "x" }), normal("item added"));
	assert.deepEqual(gistFor("scratchpad", { content: [], details: { action: "done" } }, { action: "done", text: "x" }), normal("item done"));
	assert.deepEqual(gistFor("scratchpad", { content: [], details: { action: "undo" } }, { action: "undo", text: "x" }), normal("item reopened"));
	assert.deepEqual(gistFor("scratchpad", { content: [], details: { action: "clear_done", removed: 2 } }, { action: "clear_done" }), normal("cleared 2 done items"));
	assert.deepEqual(gistFor("scratchpad", { content: [], details: { action: "clear_done", removed: 1 } }, { action: "clear_done" }), normal("cleared 1 done item"));
	// Failure paths carry empty details and must not claim a mutation happened.
	assert.deepEqual(gistFor("scratchpad", textResult("No matching open item found for: \"x\""), { action: "done", text: "x" }), normal("1 lines"));
	assert.deepEqual(gistFor("scratchpad", textResult("Error: 'text' is required for add."), { action: "add" }), normal("1 lines"));
});

test("memory_read gists the log list and the resolved daily date", () => {
	assert.deepEqual(gistFor("memory_read", { content: [], details: { files: ["2026-11-06.md", "2026-11-05.md"] } }, { target: "list" }), normal("2 daily logs"));
	assert.deepEqual(gistFor("memory_read", textResult("No daily logs found."), { target: "list" }), normal("no daily logs"));
	assert.deepEqual(
		gistFor(
			"memory_read",
			{ content: [{ type: "text", text: "a\nb\nc" }], details: { path: "/m/daily/2026-11-06.md", date: "2026-11-06" } },
			{ target: "daily" },
		),
		normal("2026-11-06 log, 3 lines"),
	);
	assert.deepEqual(gistFor("memory_read", textResult("No daily log for 2026-11-01."), { target: "daily", date: "2026-11-01" }), normal("no log"));
	// long_term and scratchpad already gist their line count.
	assert.deepEqual(gistFor("memory_read", textResult("a\nb"), { target: "long_term" }), normal("2 lines"));
});

test("memory_forget and memory_restore gist what changed", () => {
	assert.deepEqual(gistFor("memory_forget", { content: [], details: { path: "/m/MEMORY.md", removed: 3 } }, {}), normal("removed 3 entries"));
	assert.deepEqual(gistFor("memory_forget", { content: [], details: { path: "/m/MEMORY.md", removed: 1 } }, {}), normal("removed 1 entry"));
	assert.deepEqual(gistFor("memory_forget", { content: [], details: { path: "/m/MEMORY.md", removed: 0 } }, {}), normal("nothing removed"));
	assert.deepEqual(
		gistFor("memory_restore", { content: [], details: { recoveryId: "r1", target: "daily", path: "/m/d.md", restored: 2 } }, {}),
		normal("restored 2 entries"),
	);
	assert.deepEqual(
		gistFor("memory_restore", { content: [], details: { recoveryId: "r1", target: "daily", path: "/m/d.md", restored: 0 } }, {}),
		normal("already restored"),
	);
	assert.deepEqual(
		gistFor("memory_restore", { content: [], details: { recoveryId: "r1", restoredAt: "2026-11-06T00:00:00.000Z" } }, {}),
		normal("already restored"),
	);
});

test("memory_search gists the result count, mode, and embedding state", () => {
	assert.deepEqual(
		gistFor("memory_search", { content: [], details: { mode: "keyword", query: "x", count: 7, needsEmbed: false } }, {}),
		normal("7 results (keyword)"),
	);
	assert.deepEqual(
		gistFor("memory_search", { content: [], details: { mode: "semantic", query: "x", count: 0, needsEmbed: true } }, {}),
		normal("0 results (semantic), embeddings missing"),
	);
	assert.deepEqual(
		gistFor("memory_search", { content: [], details: { mode: "deep", query: "x", count: 0, needsEmbed: true, embedStarted: true } }, {}),
		normal("0 results (deep), embeddings started"),
	);
});

test("memory_status gists the health summary", () => {
	assert.deepEqual(
		gistFor("memory_status", { content: [], details: { qmd: true, collection: true, embeddings: "ready" } }, {}),
		normal("qmd ok, collection ok, embeddings ready"),
	);
	assert.deepEqual(
		gistFor("memory_status", { content: [], details: { qmd: true, collection: false, embeddings: "n/a" } }, {}),
		normal("qmd ok, collection missing, embeddings n/a"),
	);
	assert.deepEqual(gistFor("memory_status", { content: [], details: { qmd: false, embeddings: "n/a" } }, {}), normal("qmd unavailable"));
});

test("gitlab_read gists a timeout or a non-zero exit, and falls back otherwise", () => {
	// gitlab-read never sets isError, so these lines come from the typed branch.
	assert.deepEqual(gistFor("gitlab_read", { content: [], details: { subcommand: "job-status", timedOut: true, exitCode: null } }, {}), normal(
		"timed out",
	));
	assert.deepEqual(gistFor("gitlab_read", { content: [], details: { subcommand: "pipeline-status", timedOut: false, exitCode: 128 } }, {}), normal(
		"exit 128",
	));
	assert.deepEqual(
		gistFor("gitlab_read", { content: [{ type: "text", text: "a\nb" }], details: { subcommand: "pipeline-status", timedOut: false, exitCode: 0 } }, {}),
		normal("2 lines"),
	);
	// The validation-failure shape carries only the subcommand.
	assert.deepEqual(
		gistFor("gitlab_read", { content: [{ type: "text", text: "gitlab_read: nope" }], details: { subcommand: "job-status" } }, {}),
		normal("1 lines"),
	);
});

test("pup_* gists the item count from pup's JSON envelope", () => {
	const pupResult = (parsed: unknown, refreshed = false) => ({
		content: [{ type: "text", text: "$ pup monitors list\n\n{...}" }],
		details: { argv: [], exitCode: 0, killed: false, refreshed, parsed },
	});
	// The item paths were verified against the installed CLI: pup wraps every
	// payload in its own envelope, so the array sits below `data`.
	assert.deepEqual(gistFor("pup_monitors_list", pupResult({ data: [{ id: 1 }, { id: 2 }] }), {}), normal("2 monitors"));
	assert.deepEqual(gistFor("pup_logs_search", pupResult({ data: [{}, {}, {}] }), {}), normal("3 logs"));
	assert.deepEqual(gistFor("pup_traces_search", pupResult({ data: [{}] }), {}), normal("1 traces"));
	assert.deepEqual(gistFor("pup_apm_services", pupResult({ data: { attributes: { services: ["a", "b", "c", "d"] } } }), {}), normal(
		"4 services",
	));
	assert.deepEqual(gistFor("pup_logs_aggregate", pupResult({ data: { buckets: [{}] } }), {}), normal("1 buckets"));
	assert.deepEqual(gistFor("pup_metrics_query", pupResult({ data: { series: [{}] } }), {}), normal("1 series"));
	// pup_run is the escape hatch, so its noun is the generic one.
	assert.deepEqual(gistFor("pup_run", pupResult({ data: [{}, {}] }, false), {}), normal("2 items"));
	assert.deepEqual(gistFor("pup_monitors_list", pupResult({ data: [] }), {}), normal("0 monitors"));
	assert.deepEqual(gistFor("pup_monitors_list", pupResult({ data: [{}] }, true), {}), normal("1 monitors, auth refreshed"));
});

test("pup_* falls back to the line count on an unexpected payload", () => {
	const withParsed = (parsed: unknown, text: string) => ({ content: [{ type: "text", text }], details: { parsed } });
	// A wrapper the count path does not match, a non-JSON stdout (no `parsed`),
	// and a pup tool without a typed line all fall through.
	assert.deepEqual(gistFor("pup_run", withParsed({ data: { items: [] } }, "a"), {}), normal("1 lines"));
	assert.deepEqual(gistFor("pup_run", withParsed({ items: [{}] }, "a"), {}), normal("1 lines"));
	assert.deepEqual(gistFor("pup_monitors_list", withParsed({ data: { items: [] } }, "a\nb\nc"), {}), normal("3 lines"));
	assert.deepEqual(
		gistFor("pup_monitors_list", { content: [{ type: "text", text: "a\nb" }], details: { argv: [], exitCode: 0, killed: false, refreshed: false } }, {}),
		normal("2 lines"),
	);
});

test("pup_auth_status gists the auth state and site", () => {
	const withParsed = (parsed: unknown, text: string) => ({ content: [{ type: "text", text }], details: { parsed } });
	// Authenticated and not authenticated mirror each other, with the site read
	// from `parsed.site` (never hardcoded).
	assert.deepEqual(gistFor("pup_auth_status", withParsed({ authenticated: true, site: "datadoghq.com" }, "a\nb"), {}), normal(
		"authenticated (datadoghq.com)",
	));
	assert.deepEqual(gistFor("pup_auth_status", withParsed({ authenticated: false, site: "datadoghq.com" }, "a\nb"), {}), normal(
		"not authenticated (datadoghq.com)",
	));
	// A missing or empty site drops the parenthetical.
	assert.deepEqual(gistFor("pup_auth_status", withParsed({ authenticated: true }, "a\nb"), {}), normal("authenticated"));
	assert.deepEqual(gistFor("pup_auth_status", withParsed({ authenticated: false, site: "" }, "a\nb"), {}), normal("not authenticated"));
	// `refresh: true` is a pre-step, not a state on this line: no `, auth refreshed`.
	assert.deepEqual(
		gistFor(
			"pup_auth_status",
			{ content: [{ type: "text", text: "a\nb" }], details: { parsed: { authenticated: true, site: "datadoghq.com" }, refreshed: true } },
			{},
		),
		normal("authenticated (datadoghq.com)"),
	);
	// Any other shape (no boolean `authenticated`, no `parsed`) keeps the generic line count.
	assert.deepEqual(gistFor("pup_auth_status", withParsed({ authenticated: "yes", site: "datadoghq.com" }, "a\nb"), {}), normal("2 lines"));
	assert.deepEqual(gistFor("pup_auth_status", withParsed(undefined, "a\nb"), {}), normal("2 lines"));
});

test("pup failures gist the exit code or a timeout from details", () => {
	const failure = (details: Record<string, unknown>) => ({
		content: [{ type: "text", text: "$ pup monitors list  → exit 1" }],
		details,
		isError: true,
	});
	assert.deepEqual(gistFor("pup_monitors_list", failure({ exitCode: 1, killed: false }), {}), normal("exit 1"));
	assert.deepEqual(gistFor("pup_monitors_list", failure({ exitCode: 137, killed: true }), {}), normal("timed out"));
	// The numeric details exit code is the shared failure path, not pup-specific.
	assert.deepEqual(gistFor("unknown_tool", failure({ exitCode: 3 }), {}), normal("exit 3"));
	assert.deepEqual(gistFor("gitlab_read", failure({ exitCode: 3 }), {}), normal("exit 3"));
});

test("gh_read gists its structured failure and keeps a success on the line count", () => {
	const ghFailure = (details: Record<string, unknown>, text: string) => ({ content: [{ type: "text", text }], details, isError: true });
	// gh-read now sets isError and carries both fields, so the failure path (not
	// a typed branch) produces these lines.
	assert.deepEqual(gistFor("gh_read", ghFailure({ subcommand: "run view", exitCode: null, timedOut: true }, ""), {}), normal("timed out"));
	assert.deepEqual(
		gistFor("gh_read", ghFailure({ subcommand: "pr list", exitCode: 128, timedOut: false }, "gh_read: gh exited with code 128\nboom"), {}),
		normal("exit 128"),
	);
	assert.deepEqual(
		gistFor("gh_read", ghFailure({ subcommand: "pr list", exitCode: null, timedOut: false }, "gh_read: not inside a git worktree"), {}),
		normal("error: gh_read: not inside a git worktree"),
	);
	// A successful read has no count noun: heterogeneous payloads keep the count.
	assert.deepEqual(
		gistFor("gh_read", { content: [{ type: "text", text: "a\nb" }], details: { subcommand: "pr list", exitCode: 0, timedOut: false } }, {}),
		normal("2 lines"),
	);
	// A structured reason from the tool beats the text's first line, which for an
	// API result is the summary the row title already carries.
	assert.deepEqual(
		gistFor(
			"gh_read",
			ghFailure(
				{ subcommand: "repo metadata", failureReason: "metadata read failed: Not Found (HTTP 404)" },
				"gh_read api: repo metadata o/r\nnotice: metadata read failed: Not Found (HTTP 404)\ndata:",
			),
			{},
		),
		normal("error: metadata read failed: Not Found (HTTP 404)"),
	);
	// An exit code still outranks the reason, and a failure never gains the cap marker.
	assert.deepEqual(
		gistFor("gh_read", ghFailure({ subcommand: "run view", exitCode: 1, failureReason: "gh exited with code 1" }, "boom"), {}),
		normal("exit 1"),
	);
	assert.deepEqual(
		gistFor("gh_read", ghFailure({ subcommand: "repo contents", failureReason: "nope", output_truncated: true }, "a\nb"), {}),
		normal("error: nope"),
	);
});

test("a capped gh_read or git_read success says so, like the read row", () => {
	const success = (details: Record<string, unknown>, text: string) => ({ content: [{ type: "text", text }], details });
	assert.deepEqual(gistFor("gh_read", success({ subcommand: "repo contents", output_truncated: true }, "a\nb\nc"), {}), normal("3 lines, truncated"));
	assert.deepEqual(gistFor("gh_read", success({ subcommand: "repo contents", output_truncated: false }, "a\nb"), {}), normal("2 lines"));
	assert.deepEqual(gistFor("git_read", success({ subcommand: "show", truncated: true }, "a\nb"), {}), normal("2 lines, truncated"));
	assert.deepEqual(gistFor("git_read", success({ subcommand: "status", truncated: false }, "a\nb"), {}), normal("2 lines"));
	assert.deepEqual(gistFor("gh_write", success({ action: "pr_comment", outcome: "applied" }, "gh_write: pr_comment o/r#1\noutcome: applied"), {}), normal("applied"));
	assert.deepEqual(gistFor("gh_write", success({ action: "resolve", outcome: "already_resolved" }, "gh_write: resolve o/r#1\noutcome: already_resolved"), {}), normal("already_resolved"));
	assert.deepEqual(
		gistFor("gh_write", { content: [{ type: "text", text: "gh_write: boom" }], details: { action: "pr_comment", outcome: "unknown", failureReason: "outcome uncertain (HTTP 502)" }, isError: true }, {}),
		normal("error: outcome uncertain (HTTP 502)"),
	);
	// Another tool's cap flag does not leak into its gist.
	assert.deepEqual(gistFor("unknown_tool", success({ output_truncated: true }, "a\nb"), {}), normal("2 lines"));
	// A failure keeps its reason even when the payload was capped.
	assert.deepEqual(
		gistFor("git_read", { content: [{ type: "text", text: "caps" }], details: { truncated: true, failureReason: "not inside a git worktree" }, isError: true }, {}),
		normal("error: not inside a git worktree"),
	);
});

test("fs_list gists ls, stat, wc, fallback, size rounding, and failure", () => {
	const success = (details: Record<string, unknown>, text: string) => ({ content: [{ type: "text", text }], details });
	assert.deepEqual(gistFor("fs_list", success({ action: "ls", truncated: true }, "a\nb\n[1 more entries; raise limit]"), {}), normal("3 lines, truncated"));
	assert.deepEqual(gistFor("fs_list", success({ action: "stat" }, "path: /x\ntype: file"), {}), normal("2 lines"));
	assert.deepEqual(gistFor("fs_list", success({ action: "ls", entryCount: 0 }, "(empty directory)"), {}), normal("empty"));
	assert.deepEqual(
		gistFor("fs_list", success({ action: "ls", entryCount: 5, maskedOmitted: 2, truncated: true }, "a\nb"), {}),
		normal("5 entries, 2 masked, truncated"),
	);
	assert.deepEqual(gistFor("fs_list", success({ action: "stat", entryType: "directory", size: 4096 }, "path: /x\ntype: directory"), {}), normal("directory"));
	assert.deepEqual(gistFor("fs_list", success({ action: "stat", entryType: "file", size: 1536 }, "path: /x\ntype: file"), {}), normal("file, 1.5 KiB"));
	assert.deepEqual(gistFor("fs_list", success({ action: "stat", entryType: "file", size: 1048575 }, "path: /x\ntype: file"), {}), normal("file, 1.0 MiB"));
	assert.deepEqual(gistFor("fs_list", success({ action: "stat", entryType: "symlink", size: 12 }, "path: /x\ntype: symlink"), {}), normal("symlink, 12 B"));
	assert.deepEqual(gistFor("fs_list", success({ action: "stat", entryType: "file" }, "path: /x\ntype: file"), {}), normal("file"));
	assert.deepEqual(
		gistFor("fs_list", success({ action: "wc", lines: 120, words: 450, bytes: 3482 }, "120 450 3482 /x"), {}),
		normal("120 lines, 450 words, 3.4 KiB"),
	);
	assert.deepEqual(
		gistFor("fs_list", { content: [{ type: "text", text: "fs_list: ENOENT" }], details: { action: "stat", failureReason: "ENOENT" }, isError: true }, {}),
		normal("error: ENOENT"),
	);
});

test("jira_read gists ticket status, comment counts, spilled state, and falls back otherwise", () => {
	const jiraResult = (summary: Record<string, unknown>, text = "a\nb") => ({
		content: [{ type: "text", text }],
		details: { summary },
	});
	// Explicit get (ticketFromBranch false or omitted): omit ticket, show status or fall back.
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "get", ticket: "PROJ-1", ticketFromBranch: false, status: "Team Intake" }), {}),
		normal("Team Intake"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "get", ticket: "PROJ-1", status: "Team Intake", spilled: true }), {}),
		normal("Team Intake, spilled"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "get", ticket: "PROJ-1", ticketFromBranch: false, spilled: true }, "a\nb\nc"), {}),
		normal("3 lines"),
	);
	// Branch-resolved get (ticketFromBranch true): include ticket.
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "get", ticket: "FEDRAMP-251", ticketFromBranch: true, status: "Team Intake" }), {}),
		normal("FEDRAMP-251 (Team Intake)"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "get", ticket: "FEDRAMP-251", ticketFromBranch: true, status: "Team Intake", spilled: true }), {}),
		normal("FEDRAMP-251 (Team Intake), spilled"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "get", ticket: "FEDRAMP-251", ticketFromBranch: true }), {}),
		normal("FEDRAMP-251"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "get", ticket: "FEDRAMP-251", ticketFromBranch: true, spilled: true }), {}),
		normal("FEDRAMP-251, spilled"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "comments", ticket: "PROJ-1", shown: 20, total: 57 }), {}),
		normal("20/57 comments"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "comments", ticket: "PROJ-1", shown: 3 }), {}),
		normal("3 comments"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "comments", ticket: "PROJ-1", shown: 2, total: 5, spilled: true }), {}),
		normal("2/5 comments, spilled"),
	);
	assert.deepEqual(
		gistFor("jira_read", jiraResult({ action: "comments", shown: 1, spilled: false }), {}),
		normal("1 comments"),
	);
	assert.deepEqual(gistFor("jira_read", { content: [{ type: "text", text: "a\nb\nc" }], details: {} }, {}), normal("3 lines"));
});

test("tools without a typed gist fall back to the line count or image", () => {
	assert.deepEqual(gistFor("web_fetch", textResult("a\nb"), {}), normal("2 lines"));
	assert.deepEqual(gistFor("unknown_tool", { content: [{ type: "image", data: "x", mimeType: "image/png" }] }, {}), normal("image"));
});

test("an unexpected details shape falls through to the generic fallback", () => {
	// A bash-shaped details object on an unknown tool must not be read.
	assert.deepEqual(gistFor("unknown_tool", { content: [{ type: "text", text: "a\nb" }], details: { diff: "+x" } }, {}), normal("2 lines"));
	assert.deepEqual(gistFor("read", { content: [{ type: "text", text: "a\nb" }], details: { truncation: "nope" } }, {}), []);
	assert.deepEqual(gistFor("edit", { content: [{ type: "text", text: "a\nb" }], details: { diff: 123 } }, {}), normal("2 lines"));
});

test("failures surface exit codes and the first error line", () => {
	assert.deepEqual(
		gistFor("bash", { content: [{ type: "text", text: "boom" }], structuredContent: { exit_code: 1 }, isError: true }, {}),
		normal("exit 1"),
	);
	// pi's ToolExecutionComponent does not forward structuredContent; the native
	// shell tools append the exit status to the model-facing text instead.
	assert.deepEqual(
		gistFor("bash", { content: [{ type: "text", text: "boom\n\nCommand exited with code 3" }], isError: true }, {}),
		normal("exit 3"),
	);
	assert.deepEqual(gistFor("web_fetch", { content: [{ type: "text", text: "boom\nmore" }], isError: true }, {}), normal("error: boom"));
});

test("content blocks beyond the first render as extra dimmed lines", () => {
	assert.deepEqual(
		gistFor("read", { content: [{ type: "text", text: "a\nb\nc" }, { type: "text", text: "guard: rule saved" }] }, {}),
		[dimmed("guard: rule saved")],
	);
	assert.deepEqual(
		gistFor("grep", { content: [{ type: "text", text: "a:1\nb:2" }, { type: "text", text: "guard: rule saved" }] }, {}),
		[...normal("2 matches"), dimmed("guard: rule saved")],
	);
});

test("isFailureResult detects context errors and gitlab_read failures", () => {
	assert.equal(isFailureResult("bash", { content: [], isError: true }), true);
	assert.equal(isFailureResult("bash", { content: [], isError: false }), false);
	assert.equal(isFailureResult("gitlab_read", { content: [], details: { timedOut: true } }), true);
	assert.equal(isFailureResult("gitlab_read", { content: [], details: { exitCode: 128 } }), true);
	assert.equal(isFailureResult("gitlab_read", { content: [], details: { exitCode: 0 } }), false);
});

// codemode's result header, exactly as pi writes it (renderer.js SCRIPT_HEADER).
const codemodeHeader = (verb: string) => `${verb}\nWall time 0.5 seconds\nOutput:\n`;

test("codemode gists the script outcome, nested calls, and output lines", () => {
	// No nested calls and no output: the zero case still names both counts.
	assert.deepEqual(
		gistFor("codemode", { content: [{ type: "text", text: codemodeHeader("Script completed") }], details: { calls: [] } }, {}),
		normal("Script completed, 0 calls, 0 lines"),
	);
	// Three nested calls with one error, plus a three-line output block.
	assert.deepEqual(
		gistFor(
			"codemode",
			{
				content: [{ type: "text", text: codemodeHeader("Script completed") }, { type: "text", text: "a\nb\nc" }],
				details: { calls: [{ status: "ok" }, { status: "ok" }, { status: "error" }] },
			},
			{},
		),
		normal("Script completed, 3 calls, 1 failed, 3 lines"),
	);
	// A cancelled call counts in N, never in the `failed` suffix.
	assert.deepEqual(
		gistFor("codemode", { content: [{ type: "text", text: codemodeHeader("Script completed") }, { type: "text", text: "a\nb" }], details: { calls: [{ status: "cancelled" }] } }, {}),
		normal("Script completed, 1 calls, 2 lines"),
	);
	// Truncation: the count is the head+tail stub the model saw (4 lines), not
	// the `Total output lines: 400` notice, and the marker is appended.
	assert.deepEqual(
		gistFor(
			"codemode",
			{
				content: [
					{ type: "text", text: codemodeHeader("Script completed") },
					{ type: "text", text: "Warning: truncated output (original token count: 500)\nTotal output lines: 400\n\nhead...tail" },
				],
				details: { calls: [{ status: "ok" }], fullOutputPath: "/tmp/pi-codemode-x.txt" },
			},
			{},
		),
		normal("Script completed, 1 calls, 4 lines, truncated"),
	);
	// An image-only script: pi's `[Image saved to ...]` block is output, and the
	// image itself is drawn by pi below the gist line.
	assert.deepEqual(
		gistFor(
			"codemode",
			{
				content: [
					{ type: "text", text: codemodeHeader("Script completed") },
					{ type: "text", text: "[Image saved to /tmp/a.png (image/png, 1KB)]" },
					{ type: "image", data: "x", mimeType: "image/png" },
				],
				details: { calls: [] },
			},
			{},
		),
		normal("Script completed, 0 calls, 1 lines"),
	);
});

test("codemode consumes its content blocks instead of dumping the output", () => {
	const lines = gistFor(
		"codemode",
		{
			content: [
				{ type: "text", text: codemodeHeader("Script completed") },
				{ type: "text", text: "first output block" },
				{ type: "text", text: "second output block" },
			],
			details: { calls: [] },
		},
		{},
	);
	assert.equal(lines.length, 1, JSON.stringify(lines));
});

test("codemode failures gist two normal lines: the call summary and the error", () => {
	const failed = (calls: unknown[]) => ({
		content: [
			{ type: "text", text: codemodeHeader("Script failed") },
			{ type: "text", text: "partial output" },
			{ type: "text", text: "Script error:\nboom\n\nNo tool calls were made." },
		],
		details: { calls },
		isError: true,
	});
	// Both lines are normal: no `dim` flag on either.
	assert.deepEqual(gistFor("codemode", failed([]), {}), normal("Script failed, 0 calls", "boom"));
	assert.deepEqual(
		gistFor("codemode", failed([{ status: "ok" }, { status: "error" }]), {}),
		normal("Script failed, 2 calls, 1 failed", "boom"),
	);
	// A script rejected before it ran has no header and no `Script error:` block,
	// so the generic single-line failure path takes over.
	assert.deepEqual(
		gistFor("codemode", { content: [{ type: "text", text: "Invalid options: Unexpected token" }], isError: true }, {}),
		normal("error: Invalid options: Unexpected token"),
	);
});

test("tool_search gists the loaded tool count", () => {
	assert.deepEqual(gistFor("tool_search", { content: [], details: { loaded: ["a", "b", "c"] } }, {}), normal("3 tools loaded"));
	assert.deepEqual(gistFor("tool_search", { content: [], details: { loaded: [] } }, {}), normal("no matches"));
	// No usable `loaded` array: the generic line count applies.
	assert.deepEqual(gistFor("tool_search", textResult("a\nb"), {}), normal("2 lines"));
});

test("the MCP resource tools fall back to the generic line count", () => {
	for (const name of ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]) {
		assert.deepEqual(gistFor(name, { content: [{ type: "text", text: "a\nb\nc" }], details: { server: "s", tool: name } }, {}), normal("3 lines"));
	}
});

// ── Config loader ─────────────────────────────────────────────────────────────

test("config: a missing file is pure defaults with no warning", () => {
	const { table, warning } = loadModes(join(emptyDir(), "compact-tool-view.json"));
	assert.equal(warning, undefined);
	assert.equal(resolveMode(table, "read"), "gist");
	assert.equal(resolveMode(table, "subagent"), undefined);
	assert.equal(DEFAULT_MODES.read, "gist");
});

test("config: the shipped defaults include codemode, tool_search, and the MCP resource tools", () => {
	const { table } = loadModes(join(emptyDir(), "compact-tool-view.json"));
	for (const name of ["codemode", "tool_search", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "fs_list", "fs_manage", "gitlab_read"]) {
		assert.equal(resolveMode(table, name), "gist");
	}
	// Still excluded on purpose: it renders itself.
	assert.equal(resolveMode(table, "subagent"), undefined);
});

test("config: overrides win, stock removes a default, and unknown names are kept", () => {
	const path = join(configDir({ read: "hide", bash: "stock", mytool: "gist" }), "compact-tool-view.json");
	const { table, warning } = loadModes(path);
	assert.equal(warning, undefined);
	assert.equal(resolveMode(table, "read"), "hide");
	assert.equal(resolveMode(table, "bash"), undefined);
	assert.equal(resolveMode(table, "mytool"), "gist");
});

test("config: invalid values are skipped and folded into one warning", () => {
	const path = join(configDir({ read: "weird", bash: 5 }), "compact-tool-view.json");
	const { table, warning } = loadModes(path);
	assert.equal(resolveMode(table, "read"), "gist");
	assert.equal(resolveMode(table, "bash"), "gist");
	assert.ok(warning, "expected a warning");
	assert.ok(warning!.includes('read="weird"'), warning);
	assert.ok(warning!.includes("bash=5"), warning);
});

test("config: a non-object top level and unparseable JSON warn and keep defaults", () => {
	const dir = mkdtempSync(join(tmpdir(), "ctv-bad-"));
	const path = join(dir, "compact-tool-view.json");
	writeFileSync(path, "[1,2]");
	assert.ok(loadModes(path).warning);
	assert.equal(resolveMode(loadModes(path).table, "read"), "gist");
	writeFileSync(path, "{not json");
	assert.ok(loadModes(path).warning);
	assert.equal(resolveMode(loadModes(path).table, "read"), "gist");
});

test("config: a prefix pattern covers a whole tool family", () => {
	const path = join(configDir({ "mcp__*": "gist" }), "compact-tool-view.json");
	const { table, warning } = loadModes(path);
	assert.equal(warning, undefined);
	assert.equal(resolveMode(table, "mcp__atlassian__search"), "gist");
	assert.equal(resolveMode(table, "mcp__"), "gist");
	assert.equal(resolveMode(table, "mcpx"), undefined);
});

test("config: the longest matching pattern wins, and \"*\" matches everything", () => {
	const path = join(configDir({ "*": "hide", "mcp__*": "gist" }), "compact-tool-view.json");
	const { table } = loadModes(path);
	assert.equal(resolveMode(table, "read"), "hide");
	assert.equal(resolveMode(table, "zzz"), "hide");
	assert.equal(resolveMode(table, "mcp__foo"), "gist");
});

test("config: an exact entry beats a pattern, including an exact stock", () => {
	const path = join(configDir({ "mcp__*": "hide", "mcp__foo": "gist" }), "compact-tool-view.json");
	const { table } = loadModes(path);
	assert.equal(resolveMode(table, "mcp__foo"), "gist");
	assert.equal(resolveMode(table, "mcp__bar"), "hide");

	const stocked = loadModes(join(configDir({ "mcp__*": "gist", "mcp__foo": "stock" }), "compact-tool-view.json")).table;
	assert.equal(resolveMode(stocked, "mcp__foo"), undefined);
	assert.equal(resolveMode(stocked, "mcp__bar"), "gist");
});

test("config: a pattern beats a code default, and a stock pattern means no gist", () => {
	const path = join(configDir({ "r*": "hide", "pup_*": "stock", subagent: "gist" }), "compact-tool-view.json");
	const { table } = loadModes(path);
	assert.equal(resolveMode(table, "read"), "hide");
	assert.equal(resolveMode(table, "pup_run"), undefined);
	assert.equal(resolveMode(table, "subagent"), "gist");
});

test("config: a misplaced * is an invalid key and folds into the one warning", () => {
	const path = join(configDir({ "mcp__*__read*": "gist", "*foo": "gist", "**": "hide" }), "compact-tool-view.json");
	const { table, warning } = loadModes(path);
	assert.ok(warning, "expected a warning");
	assert.ok(warning!.includes('invalid key "mcp__*__read*"'), warning);
	assert.ok(warning!.includes('invalid key "*foo"'), warning);
	assert.ok(warning!.includes('invalid key "**"'), warning);
	assert.equal(resolveMode(table, "mcp__x__ready"), undefined);
});

// ── Resolver wiring ───────────────────────────────────────────────────────────

test("resolver replaces the collapsed base result with the gist", () => {
	const loaded = loadExtension(emptyDir());
	const wrapped = loaded.resolver("bash", () => makeBase());
	const lines = renderLines(
		wrapped.renderResult(textResult("a\nb\nc"), { expanded: false, isPartial: false }, theme, makeContext()),
	);
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9done (3 lines)")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("base body")), JSON.stringify(lines));
});

test("expanded and streaming views delegate to the base renderer", () => {
	const loaded = loadExtension(emptyDir());
	const sentinel = new Text("BASE");
	const wrapped = loaded.resolver("read", () => ({ renderResult: () => sentinel }));
	assert.equal(wrapped.renderResult({ content: [] }, { expanded: true, isPartial: false }, theme, makeContext()), sentinel);
	assert.equal(wrapped.renderResult({ content: [] }, { expanded: false, isPartial: true }, theme, makeContext()), sentinel);
});

test("unknown and stock names pass through unchanged", () => {
	const base = makeBase();
	assert.equal(loadExtension(emptyDir()).resolver("mystery", () => base), base);
	assert.equal(loadExtension(emptyDir()).resolver("mystery", () => undefined), undefined);
	assert.equal(loadExtension(configDir({ read: "stock" })).resolver("read", () => base), base);
});

test("a config pattern wraps every matching tool name", () => {
	const loaded = loadExtension(configDir({ "mcp__*": "gist" }));
	const wrapped = loaded.resolver("mcp__atlassian__search", () => makeBase());
	const lines = renderLines(
		wrapped.renderResult(textResult("a\nb"), { expanded: false, isPartial: false }, theme, makeContext()),
	);
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e92 lines")), JSON.stringify(lines));
	const base = makeBase();
	assert.equal(loaded.resolver("mcpx", () => base), base);
});

test("hide mode shows only the dimmed expand hint when collapsed", () => {
	const loaded = loadExtension(configDir({ read: "hide" }));
	const wrapped = loaded.resolver("read", () => makeBase());
	const lines = renderLines(
		wrapped.renderResult(textResult("secret body"), { expanded: false, isPartial: false }, theme, makeContext()),
	);
	assert.ok(lines.some((line) => line.includes("\u27e8muted\u27e9[app.tools.expand: to expand]")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("secret body")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("base body")), JSON.stringify(lines));
});

test("hide mode delegates to a base renderer when expanded", () => {
	const loaded = loadExtension(configDir({ read: "hide" }));
	const sentinel = new Text("BASE");
	const wrapped = loaded.resolver("read", () => ({ renderResult: () => sentinel }));
	assert.equal(wrapped.renderResult({ content: [] }, { expanded: true, isPartial: false }, theme, makeContext()), sentinel);
});

test("a failure carried on the render context overrides hide mode", () => {
	const loaded = loadExtension(configDir({ read: "hide" }));
	const wrapped = loaded.resolver("read", () => makeBase());
	// pi forwards only content/details; isError arrives on the render context.
	const result = textResult("boom");
	const lines = renderLines(wrapped.renderResult(result, { expanded: false, isPartial: false }, theme, makeContext({}, true)));
	assert.ok(lines.some((line) => line.includes("error: boom")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("app.tools.expand")), JSON.stringify(lines));
});

test("a tool with no base renderer still gists when collapsed", () => {
	const wrapped = noBaseFetch();
	const result = textResult("line 1\nline 2\nline 3");
	const collapsed = renderLines(wrapped.renderResult(result, { expanded: false, isPartial: false }, theme, makeContext({ url: "https://x" })));
	assert.ok(collapsed.some((line) => line.includes("3 lines")), JSON.stringify(collapsed));
	// An empty result has no fallback body to synthesize, so the gist stands in.
	const empty = renderLines(wrapped.renderResult({ content: [] }, { expanded: true, isPartial: false }, theme, makeContext({ url: "https://x" })));
	assert.ok(empty.some((line) => line.includes("1 lines")), JSON.stringify(empty));

	// Suppressed tools with no base renderer produce 0 lines when collapsed.
	const writeWrapped = loadExtension(emptyDir()).resolver("write", () => undefined);
	assert.deepEqual(
		renderLines(writeWrapped.renderResult(textResult("Successfully wrote to /x"), { expanded: false, isPartial: false }, theme, makeContext({ content: "a\nb" }))),
		[],
	);
});

test("expanded renders the synthesized fallback body when the base has no result renderer", () => {
	const wrapped = noBaseFetch();
	const result = textResult("line one\nline two");
	const lines = renderLines(wrapped.renderResult(result, { expanded: true, isPartial: false }, theme, makeContext({ url: "https://x" })));
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9line one")), JSON.stringify(lines));
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9line two")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("2 lines")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("app.tools.expand")), JSON.stringify(lines));
	// An error result is styled the same way: pi's fallback body never switches role.
	const failed = renderLines(
		wrapped.renderResult(textResult("boom"), { expanded: true, isPartial: false }, theme, makeContext({}, true)),
	);
	assert.ok(failed.some((line) => line.includes("\u27e8toolOutput\u27e9boom")), JSON.stringify(failed));
});

test("streaming previews five lines plus the expand hint when the base has no result renderer", () => {
	const wrapped = noBaseFetch();
	const lines = renderLines(
		wrapped.renderResult(textResult("1\n2\n3\n4\n5\n6\n7"), { expanded: false, isPartial: true }, theme, makeContext()),
	);
	assertStreamingPreview(lines);
});

test("hide mode with no base renderer still shows the body when expanded", () => {
	const wrapped = noBaseFetch(configDir({ web_fetch: "hide" }));
	const result = textResult("body line");
	const collapsed = renderLines(wrapped.renderResult(result, { expanded: false, isPartial: false }, theme, makeContext({ url: "https://x" })));
	assert.ok(collapsed.some((line) => line.includes("\u27e8muted\u27e9[app.tools.expand: to expand]")), JSON.stringify(collapsed));
	assert.ok(!collapsed.some((line) => line.includes("body line")), JSON.stringify(collapsed));
	const expanded = renderLines(wrapped.renderResult(result, { expanded: true, isPartial: false }, theme, makeContext({ url: "https://x" })));
	assert.ok(expanded.some((line) => line.includes("\u27e8toolOutput\u27e9body line")), JSON.stringify(expanded));
});

test("hide mode with no base renderer streams the synthesized body", () => {
	const wrapped = noBaseFetch(configDir({ web_fetch: "hide" }));
	const lines = renderLines(
		wrapped.renderResult(textResult("1\n2\n3\n4\n5\n6\n7"), { expanded: false, isPartial: true }, theme, makeContext()),
	);
	assertStreamingPreview(lines);
	// The streamed body replaces hide's collapsed hint rather than sitting under it.
	assert.ok(!lines.some((line) => line === theme.fg("muted", "[app.tools.expand: to expand]")), JSON.stringify(lines));
	// An empty streaming body has nothing to synthesize, so hide's hint stands in.
	const empty = renderLines(wrapped.renderResult({ content: [] }, { expanded: false, isPartial: true }, theme, makeContext()));
	assert.ok(empty.some((line) => line.includes("\u27e8muted\u27e9[app.tools.expand: to expand]")), JSON.stringify(empty));
});

test("the synthesized body keeps tabs and strips escapes and control characters", () => {
	const wrapped = noBaseFetch();
	const result = textResult("col1\tcol2\n\u001b[31mred\u001b[0m\nx\u0001y");
	const lines = renderLines(wrapped.renderResult(result, { expanded: true, isPartial: false }, theme, makeContext()));
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9col1   col2")), JSON.stringify(lines));
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9red")), JSON.stringify(lines));
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9x y")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("\u001b")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("col1 col2")), JSON.stringify(lines));
});

test("extra content blocks render as a second dimmed line under the gist", () => {
	const loaded = loadExtension(emptyDir());
	const wrapped = loaded.resolver("bash", () => makeBase());
	const result = { content: [{ type: "text", text: "a\nb" }, { type: "text", text: "guard warning" }] };
	const lines = renderLines(wrapped.renderResult(result, { expanded: false, isPartial: false }, theme, makeContext()));
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9done (2 lines)")), JSON.stringify(lines));
	assert.ok(lines.some((line) => line.includes("\u27e8muted\u27e9guard warning")), JSON.stringify(lines));

	// Suppressed read with an extra block renders only the dimmed line.
	const readWrapped = loaded.resolver("read", () => makeBase());
	const readLines = renderLines(readWrapped.renderResult(result, { expanded: false, isPartial: false }, theme, makeContext()));
	assert.deepEqual(readLines, ["\u27e8muted\u27e9guard warning\u27e8/role\u27e9"]);
});

test("codemode result lines render in the normal output role", () => {
	const loaded = loadExtension(emptyDir());
	const wrapped = loaded.resolver("codemode", () => makeBase());
	const lines = renderLines(
		wrapped.renderResult(
			{
				content: [
					{ type: "text", text: codemodeHeader("Script failed") },
					{ type: "text", text: "Script error:\nboom" },
				],
				details: { calls: [] },
			},
			{ expanded: false, isPartial: false },
			theme,
			makeContext({}, true),
		),
	);
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9Script failed, 0 calls")), JSON.stringify(lines));
	assert.ok(lines.some((line) => line.includes("\u27e8toolOutput\u27e9boom")), JSON.stringify(lines));
	assert.ok(!lines.some((line) => line.includes("\u27e8muted\u27e9")), JSON.stringify(lines));
});

// ── Inline call-header rendering ──────────────────────────────────────────────

/** Simulates ToolExecutionComponent's updateDisplay + Box.render(width) pass. */
function renderRow(wrapped: any, args: unknown, result: unknown, options: { expanded: boolean; isPartial: boolean }, context: any, width = WIDTH) {
	const callComp = wrapped.renderCall(args, theme, context);
	const resultComp = wrapped.renderResult(result, options, theme, context);
	return { callComp, resultComp, callLines: renderLines(callComp, width), resultLines: renderLines(resultComp, width) };
}

test("inline: single-line success gist appends to call header and clears result", () => {
	const loaded = loadExtension(emptyDir());
	const wrapped = loaded.resolver("bash", () => ({
		renderCall: () => new Text("bash\n$ ls", 0, 0),
		renderResult: () => new Text("base"),
	}));
	const { callLines, resultLines } = renderRow(
		wrapped,
		{ command: "ls" },
		textResult("a\nb\nc"),
		{ expanded: false, isPartial: false },
		makeContext({ command: "ls" }),
	);
	assert.deepEqual(callLines, ["bash\u27e8muted\u27e9 \u00b7 done (3 lines)\u27e8/role\u27e9", "$ ls"]);
	assert.deepEqual(resultLines, []);
});

test("inline: hide mode inlines expand hint onto call header when it fits", () => {
	const loaded = loadExtension(configDir({ read: "hide" }));
	const wrapped = loaded.resolver("read", () => ({
		renderCall: () => new Text("read foo.ts", 0, 0),
		renderResult: () => new Text("base"),
	}));
	const { callLines, resultLines } = renderRow(
		wrapped,
		{ path: "foo.ts" },
		textResult("secret"),
		{ expanded: false, isPartial: false },
		makeContext({ path: "foo.ts" }),
	);
	assert.deepEqual(callLines, ["read foo.ts\u27e8muted\u27e9 \u00b7 [app.tools.expand: to expand]\u27e8/role\u27e9"]);
	assert.deepEqual(resultLines, []);
});

test("inline: falls back to result line when width is too narrow and updates on resize", () => {
	const loaded = loadExtension(emptyDir());
	const innerCall = new Text("gh_read pr list --limit 20", 0, 0);
	const wrapped = loaded.resolver("gh_read", () => ({
		renderCall: () => innerCall,
	}));
	const ctx = makeContext({ subcommand: "pr list" });
	const { callComp, resultComp } = renderRow(wrapped, { subcommand: "pr list" }, textResult("a\nb"), { expanded: false, isPartial: false }, ctx, 80);
	assert.equal((callComp.render(80)[0] as string).includes("2 lines"), true);
	assert.deepEqual(resultComp.render(80), []);

	// Narrow width: cannot fit "gh_read pr list --limit 20" + mock suffix, falls back below without mutating innerCall cache.
	assert.deepEqual(renderLines(callComp, 32), ["gh_read pr list --limit 20"]);
	assert.deepEqual(renderLines(resultComp, 32), ["\u27e8toolOutput\u27e92 lines\u27e8/role\u27e9"]);

	// Wide again: re-inlines cleanly.
	assert.equal((callComp.render(80)[0] as string).includes("2 lines"), true);
	assert.deepEqual(resultComp.render(80), []);
});

test("inline: truecolor foreground ANSI does not trigger background detection", () => {
	const loaded = loadExtension(emptyDir());
	const header = "\x1b[38;2;45;100;200mgh_read\x1b[39m pr view";
	const wrapped = loaded.resolver("gh_read", () => ({
		renderCall: () => new Text(header, 0, 0),
	}));
	const { callLines, resultLines } = renderRow(
		wrapped,
		{},
		textResult("a\nb"),
		{ expanded: false, isPartial: false },
		makeContext(),
	);
	assert.equal(callLines[0].includes("2 lines"), true, JSON.stringify(callLines));
	assert.deepEqual(resultLines, []);
});

test("inline: skips Box with paddingY and lines with background ANSI, falling back below", () => {
	const loaded = loadExtension(emptyDir());
	const boxWrapped = loaded.resolver("edit", () => ({
		renderCall: () => {
			const box = new Box(1, 1);
			box.addChild(new Text("edit foo.ts", 0, 0));
			return box;
		},
		renderResult: () => new Text("base"),
	}));
	const boxRow = renderRow(
		boxWrapped,
		{},
		{ content: [], details: { diff: "+a\n-b" } },
		{ expanded: false, isPartial: false },
		makeContext(),
	);
	assert.ok(!boxRow.callLines.some((l) => l.includes("+1 / -1")), JSON.stringify(boxRow.callLines));
	assert.deepEqual(boxRow.resultLines, ["\u27e8toolOutput\u27e9+1 / -1\u27e8/role\u27e9"]);

	const bgWrapped = loaded.resolver("grep", () => ({
		renderCall: () => new Text("\x1b[48;2;30;30;30mgrep foo\x1b[49m", 0, 0),
	}));
	const bgRow = renderRow(bgWrapped, {}, textResult("x:1"), { expanded: false, isPartial: false }, makeContext());
	assert.ok(!bgRow.callLines[0].includes("1 matches"), JSON.stringify(bgRow.callLines));
	assert.deepEqual(bgRow.resultLines, ["\u27e8toolOutput\u27e91 matches\u27e8/role\u27e9"]);
});

test("inline: suppressed tools leave call unmodified and render 0 result lines", () => {
	const loaded = loadExtension(emptyDir());
	for (const [name, result, args] of [
		["read", textResult("a\nb"), { path: "a.ts" }],
		["write", textResult("ok"), { path: "a.ts", content: "x" }],
		["python", { content: [], details: { status: "ok" } }, { code: "1" }],
		["jira_update", textResult("done"), { ticketKey: "P-1" }],
		["request_read_access", textResult("granted"), { path: "/x" }],
	] as const) {
		const wrapped = loaded.resolver(name, () => ({
			renderCall: () => new Text(`${name} call`, 0, 0),
		}));
		const { callLines, resultLines } = renderRow(wrapped, args, result, { expanded: false, isPartial: false }, makeContext(args));
		assert.deepEqual(callLines, [`${name} call`], name);
		assert.deepEqual(resultLines, [], name);
	}
});

test("inline: primary gist inlines while extraLines stay below, or both fall back when narrow", () => {
	const loaded = loadExtension(emptyDir());
	const wrapped = loaded.resolver("bash", () => ({
		renderCall: () => new Text("bash long-command-name", 0, 0),
	}));
	const result = { content: [{ type: "text", text: "a\nb" }, { type: "text", text: "guard warning" }] };
	const ctx = makeContext();
	const { callComp, resultComp, callLines, resultLines } = renderRow(wrapped, {}, result, { expanded: false, isPartial: false }, ctx);
	assert.deepEqual(callLines, ["bash long-command-name\u27e8muted\u27e9 \u00b7 done (2 lines)\u27e8/role\u27e9"]);
	assert.deepEqual(resultLines, ["\u27e8muted\u27e9guard warning\u27e8/role\u27e9"]);

	// Narrow width: primary cannot inline, so both primary and extra render below.
	assert.deepEqual(renderLines(callComp, 36), ["bash long-command-name"]);
	assert.deepEqual(
		renderLines(resultComp, 36),
		["\u27e8toolOutput\u27e9done (2 lines)\u27e8/role\u27e9", "\u27e8muted\u27e9guard warning\u27e8/role\u27e9"],
	);
});

test("inline: failures never inline and ignore hide, including gitlab_read", () => {
	const loaded = loadExtension(configDir({ gh_read: "hide", gitlab_read: "hide" }));
	const ghWrapped = loaded.resolver("gh_read", () => ({ renderCall: () => new Text("gh_read", 0, 0) }));
	const ghRow = renderRow(ghWrapped, {}, textResult("boom"), { expanded: false, isPartial: false }, makeContext({}, true));
	assert.deepEqual(ghRow.callLines, ["gh_read"]);
	assert.deepEqual(ghRow.resultLines, ["\u27e8toolOutput\u27e9error: boom\u27e8/role\u27e9"]);

	const glWrapped = loaded.resolver("gitlab_read", () => ({ renderCall: () => new Text("gitlab_read", 0, 0) }));
	const glRow = renderRow(
		glWrapped,
		{},
		{ content: [], details: { timedOut: true } },
		{ expanded: false, isPartial: false },
		makeContext({}, false),
	);
	assert.deepEqual(glRow.callLines, ["gitlab_read"]);
	assert.deepEqual(glRow.resultLines, ["\u27e8toolOutput\u27e9timed out\u27e8/role\u27e9"]);
});

test("inline: expanded, streaming, and pending calls do not retain stale inline suffixes", () => {
	const loaded = loadExtension(emptyDir());
	const wrapped = loaded.resolver("gh_read", () => ({
		renderCall: () => new Text("gh_read", 0, 0),
	}));
	const ctx = makeContext();
	// First: collapsed final result sets inlineSuffix.
	const first = renderRow(wrapped, {}, textResult("a\nb"), { expanded: false, isPartial: false }, ctx);
	assert.equal(first.callLines[0].includes("2 lines"), true);
	// Pending call on same context (renderCall without renderResult) clears stale suffix.
	const pendingCall = wrapped.renderCall({}, theme, ctx);
	assert.deepEqual(renderLines(pendingCall), ["gh_read"]);
	// Streaming and expanded clear stale suffix too.
	const streaming = renderRow(wrapped, {}, textResult("a\nb"), { expanded: false, isPartial: true }, ctx);
	assert.deepEqual(streaming.callLines, ["gh_read"]);
	const expanded = renderRow(wrapped, {}, textResult("a\nb"), { expanded: true, isPartial: false }, ctx);
	assert.deepEqual(expanded.callLines, ["gh_read"]);
});

test("resolver forwards inner lastComponent and preserves renderShell", () => {
	const loaded = loadExtension(emptyDir());
	const seenCallLast: unknown[] = [];
	const seenResultLast: unknown[] = [];
	const innerCall = new Text("inner call", 0, 0);
	const innerResult = new Text("inner result", 0, 0);
	const wrapped = loaded.resolver("read", () => ({
		renderShell: "self",
		renderCall(_args: unknown, _t: unknown, ctx: any) {
			seenCallLast.push(ctx.lastComponent);
			return innerCall;
		},
		renderResult(_res: unknown, _opts: unknown, _t: unknown, ctx: any) {
			seenResultLast.push(ctx.lastComponent);
			return innerResult;
		},
	}));
	assert.equal(wrapped.renderShell, "self");
	const ctx = makeContext();
	const callWrapper1 = wrapped.renderCall({}, theme, { ...ctx, lastComponent: "outer-sentinel" });
	wrapped.renderCall({}, theme, { ...ctx, lastComponent: callWrapper1 });
	assert.deepEqual(seenCallLast, [undefined, innerCall]);

	const resWrapper1 = wrapped.renderResult({}, { expanded: true, isPartial: false }, theme, { ...ctx, lastComponent: "outer-res" });
	wrapped.renderResult({}, { expanded: true, isPartial: false }, theme, { ...ctx, lastComponent: resWrapper1 });
	assert.deepEqual(seenResultLast, [undefined, innerResult]);
});

test("fallback renderCall formats args and supports inline gists", () => {
	const wrapped = noBaseFetch();
	const ctx = makeContext({ url: "https://example.com" });
	const { callLines, resultLines } = renderRow(
		wrapped,
		{ url: "https://example.com" },
		textResult("a\nb\nc"),
		{ expanded: false, isPartial: false },
		ctx,
	);
	assert.deepEqual(callLines, [
		"\u27e8toolTitle\u27e9web_fetch\u27e8/role\u27e9 \u27e8muted\u27e9url=\"https://example.com\"\u27e8/role\u27e9\u27e8muted\u27e9 \u00b7 3 lines\u27e8/role\u27e9",
	]);
	assert.deepEqual(resultLines, []);

	// Expanded fallback call formats key: value lines without inlining.
	const expComp = wrapped.renderCall({ url: "https://example.com" }, theme, { ...ctx, expanded: true });
	assert.deepEqual(renderLines(expComp), ["\u27e8toolTitle\u27e9web_fetch\u27e8/role\u27e9", "\u27e8muted\u27e9  url: https://example.com\u27e8/role\u27e9"]);
});
