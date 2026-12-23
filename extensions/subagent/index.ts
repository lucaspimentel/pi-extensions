/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Forked from pi's example extension:
 *   examples/extensions/subagent/index.ts
 *
 * Changes vs upstream:
 *   - agents.ts additionally discovers agents bundled in ./agents (this dir)
 *   - SingleResult.agentSource includes "bundled"
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports four modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *   - Panel: { panel: "preset", task: "..." } (read-only fan-out merged by a judge)
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message, Usage } from "@earendil-works/pi-ai";
import { parseModelRef } from "../shared/model-pin.ts";
import { stringEnum } from "../shared/string-enum.ts";
import {
	CONFIG_DIR_NAME,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type JsonAgentSessionEvent,
	type UsageRecord,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	type SlashCommandInfo,
	truncateHead,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	type AgentConfig,
	type AgentDiscoveryResult,
	type AgentScope,
	type AgentSource,
	type JudgeConfig,
	type PanelistConfig,
	THINKING_LEVELS,
	configuredAgent,
	discoverAgents,
	formatAgentCatalog,
	formatAgentList,
	formatAgentNames,
	formatPanelCatalog,
	isThinkingLevel,
	setDiagnosticSink,
	sortAgentsByName,
} from "./agents.ts";
import { INHERIT_ENV, serializeInheritance } from "../guard/policy/inheritance.ts";
import { queryGuardPresence, queryGuardSnapshot, type GuardPresence, type GuardSnapshot } from "./guard-snapshot.ts";
import {
	buildPanelJudgeInput,
	buildToolCallSummary,
	formatModelLabel,
	truncateTaskOutput,
	truncationNotice,
	type ModelSelection,
	type PanelReviewInput,
} from "./panel.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
/** Opt-in per-child wall-clock timeout for the panel phase (panelists and judge). */
const PANEL_CHILD_TIMEOUT_MS = 10 * 60 * 1000;
/** Grace period between SIGTERM and SIGKILL when terminating a child. */
const CHILD_KILL_GRACE_MS = 5 * 1000;
/** Fixed code-reading tool set for the judge, passed by the panel path itself. */
const JUDGE_TOOL_NAMES = ["read", "ffgrep", "fffind", "ls", "fs_list", "git_read", "gh_read"];
const ERROR_REASON_CAP = 160;
/** Bytes reserved for the truncation notice so it still fits pi's byte budget. */
const TRUNCATION_NOTICE_RESERVE = 256;
/** Stderr shown in an expanded row; the tool details keep the whole text. */
const STDERR_RENDER_CAP = 2 * 1024;

/**
 * Preferred tool -> built-in substitute, applied when the preferred tool is not
 * registered in the dispatching session (e.g. ffgrep/fffind come from the
 * optional @ff-labs/pi-fff package). pi silently ignores unknown names in
 * --tools, so without this a missing package would silently strip the agents'
 * search tools down to read/ls.
 */
const TOOL_FALLBACKS: Record<string, string> = { ffgrep: "grep", fffind: "find" };

export function resolveAgentTools(tools: string[], available: Set<string>): string[] | undefined {
	const resolved = tools
		.map((t) => (available.has(t) ? t : TOOL_FALLBACKS[t]))
		.filter((t): t is string => !!t && available.has(t));
	return resolved.length > 0 ? resolved : undefined;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(usage: {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens?: number;
	turns?: number;
}): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

/** Usage without `contextTokens`: never summed across children. */
type UsageTotals = Pick<UsageStats, "input" | "output" | "cacheRead" | "cacheWrite" | "cost" | "turns">;

/** Lifecycle state of one child, settled once when its process settles. */
type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "bundled" | "unknown";
	task: string;
	status: ChildStatus;
	/** Real exit code, or null when no process exit was observed (never a running sentinel). */
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	modelInherited?: boolean;
	thinkingLevel?: ThinkingLevel;
	thinkingInherited?: boolean;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
	terminationReason?: "timeout" | "aborted";
	terminationSignal?: NodeJS.Signals;
}

interface EffectivePanel {
	name: string;
	panelists: PanelistConfig[];
	judge: (JudgeConfig & ModelSelection) | null;
}

/** A panelist record: `results` in panel mode, never the judge. */
interface PanelistResult extends Omit<SingleResult, "step"> {
	model: string;
	output: string;
	toolCallSummary: string;
}

/** One judge invocation, kept raw even when it failed. */
interface JudgeAttempt extends Omit<SingleResult, "step"> {
	output: string;
}

interface PanelJudgeResult {
	agent: string;
	model?: string;
	modelInherited?: boolean;
	thinkingLevel?: ThinkingLevel;
	thinkingInherited?: boolean;
	output: string;
	usage: UsageTotals;
	attempts: JudgeAttempt[];
}

type PanelNoticeKind =
	| "merge-skipped"
	| "merge-failed"
	| "merge-aborted"
	| "partial-merge"
	| "single-model-merge"
	| "no-survivors";

interface PanelNotice {
	kind: PanelNoticeKind;
	reason: string;
}

interface BaseSubagentDetails {
	agentScope: AgentScope;
	projectAgentsDir: string | null;
}

interface DelegateDetails extends BaseSubagentDetails {
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
}

interface PanelDetails extends BaseSubagentDetails {
	mode: "panel";
	/** Omitted for preflight failures, where no preset was accepted. */
	panel?: EffectivePanel;
	/** Panelists only: the judge lives in `judge`. */
	results: PanelistResult[];
	judge: PanelJudgeResult | null;
	notices: PanelNotice[];
	mergedOutput: string | null;
}

type SubagentDetails = DelegateDetails | PanelDetails;

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

/** True while a child has not settled: never dispatched, or its process still runs. */
function isUnsettled(result: SingleResult | undefined): boolean {
	return result?.status === "pending" || result?.status === "running";
}

/**
 * Status shown next to a child. A failure's stop reason is appended when it adds
 * detail: "end" says nothing, and a reason equal to the status repeats it.
 */
function statusLabel(result: SingleResult): string {
	const reason = result.stopReason;
	if (!isFailedResult(result) || !reason || reason === "end" || reason === result.status) return result.status;
	return `${result.status} (${reason})`;
}

function getResultOutput(result: SingleResult): string {
	return isFailedResult(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

/**
 * Model-visible failure text: every piece of evidence, labeled and deduplicated,
 * so a child that exits nonzero with both an error and stderr output reports
 * both instead of only the first one that happens to be set.
 */
export function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};

	add("Error", result.errorMessage);
	if (result.errorMessage?.trim() !== `Subagent terminated by signal ${result.terminationSignal}`) {
		add("Signal", result.terminationSignal);
	}
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

/** One short line for a collapsed row, where the full evidence does not fit. */
export function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		getFinalOutput(result.messages) ||
		"(no output)"
	);
}

/**
 * Cap model-visible text at pi's own read limits, leaving room for the notice,
 * and point at the tool details that keep the untruncated result.
 */
export function truncateModelOutput(output: string): string {
	// One pass: the notice describes the tighter limits below, and the totals it
	// reports describe the whole input, so they also answer "was anything dropped?".
	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	if (body.totalLines <= DEFAULT_MAX_LINES && body.totalBytes <= DEFAULT_MAX_BYTES) return output;
	const omittedBytes = body.totalBytes - body.outputBytes;
	const notice = truncationNotice(omittedBytes);
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

/** Legacy parallel truncation now delegates to the shared panel helper. */
function truncateParallelOutput(output: string): string {
	return truncateTaskOutput(output);
}

/** Sum the additive usage fields. `contextTokens` is per child and never summed. */
function aggregateUsage(usages: readonly UsageStats[]): UsageTotals {
	const total: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
	for (const usage of usages) {
		total.input += usage.input;
		total.output += usage.output;
		total.cacheRead += usage.cacheRead;
		total.cacheWrite += usage.cacheWrite;
		total.cost += usage.cost;
		total.turns += usage.turns;
	}
	return total;
}

/** One bounded, whitespace-normalized line for content; details keep the raw text. */
function boundedLine(text: string, cap = ERROR_REASON_CAP): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (!normalized) return "(no details)";
	return normalized.length > cap ? `${normalized.slice(0, cap)}...` : normalized;
}

/**
 * First bytes of stderr for an expanded row, never a whole chatty child's
 * output. One encode plus one backward scan over continuation bytes keeps the
 * cut on a character boundary without re-encoding the prefix per character.
 */
function boundedStderr(stderr: string): string {
	const bytes = Buffer.from(stderr, "utf8");
	if (bytes.byteLength <= STDERR_RENDER_CAP) return stderr;
	let end = STDERR_RENDER_CAP;
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	const truncated = bytes.subarray(0, end).toString("utf8");
	return `${truncated}… (${bytes.byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted)`;
}

/** Short, actionable failure reason for content and the judge input. */
function failureReason(result: SingleResult): string {
	const reason =
		result.errorMessage ||
		result.stderr.trim() ||
		(result.terminationReason === "timeout"
			? "timed out after 10 minutes"
			: result.terminationReason === "aborted"
				? "aborted"
				: result.terminationSignal
					? `Terminated by signal ${result.terminationSignal}`
					: result.stopReason || "failed");
	return boundedLine(reason);
}

function hasNonzeroUsage(usage: UsageStats): boolean {
	return Boolean(usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.cost || usage.turns);
}

function usageText(usage: UsageStats | UsageTotals): string {
	return formatUsageStats(usage) || "no usage";
}

/** A judge attempt is a failure on a nonzero exit or an empty (whitespace-only) answer. */
function judgeAttemptFailed(result: SingleResult): boolean {
	return isFailedResult(result) || !getFinalOutput(result.messages).trim();
}

function toJudgeAttempt(result: SingleResult): JudgeAttempt {
	const { step: _step, ...rest } = result;
	return { ...rest, output: getFinalOutput(result.messages) };
}

function selectionFields(selection: ModelSelection): ModelSelection {
	return {
		...(selection.model !== undefined ? { model: selection.model } : {}),
		...(selection.model !== undefined && selection.modelInherited ? { modelInherited: true } : {}),
		...(selection.thinkingLevel !== undefined ? { thinkingLevel: selection.thinkingLevel } : {}),
		...(selection.thinkingLevel !== undefined && selection.thinkingInherited ? { thinkingInherited: true } : {}),
	};
}

function buildJudgeResult(
	agent: string,
	output: string,
	selection: ModelSelection,
	attempts: JudgeAttempt[],
): PanelJudgeResult {
	return {
		agent,
		model: selection.model,
		...selectionFields(selection),
		output,
		usage: aggregateUsage(attempts.map((attempt) => attempt.usage)),
		attempts,
	};
}

/** The last judge attempt holds a usable merge. */
function judgeIsMerged(judge: PanelJudgeResult): boolean {
	const last = judge.attempts.at(-1);
	return Boolean(last && !isFailedResult(last) && judge.output.trim());
}

/**
 * Panel notices: the fallback reasons plus the survivor labels. Merge labels
 * only describe a produced merge; when the judge did not merge, the labeled
 * per-model sections already carry the failures. Notices describe a finished
 * run: while any panelist or the judge is still in flight, a survivor count or
 * a merge verdict is not yet meaningful, so the list is empty.
 */
function buildPanelNotices(
	panel: EffectivePanel,
	results: readonly PanelistResult[],
	judge: PanelJudgeResult | null,
	aborted: boolean,
	running: boolean,
): PanelNotice[] {
	if (running) return [];
	const labels = panelistLabels(results);
	const failed = results.flatMap((result, index) => (isFailedResult(result) ? [{ result, label: labels[index] }] : []));
	const survivorIndex = results.findIndex((result) => !isFailedResult(result));
	const survivorCount = results.length - failed.length;
	if (results.length > 0 && survivorCount === 0) {
		return [
			{
				kind: "no-survivors",
				reason: boundedLine(
					`all ${results.length} panelists failed: ${failed.map(({ result, label }) => `${label} (${failureReason(result)})`).join("; ")}`,
				),
			},
		];
	}

	const notices: PanelNotice[] = [];
	const merged = judge !== null && judgeIsMerged(judge);
	if (!merged) {
		if (judge === null && panel.judge === null) {
			notices.push({ kind: "merge-skipped", reason: "judge is null; per-model sections follow" });
		} else if (aborted) {
			notices.push({ kind: "merge-aborted", reason: "the judge was aborted" });
		} else {
			const lastAttempt = judge?.attempts.at(-1);
			notices.push({
				kind: "merge-failed",
				reason: lastAttempt ? failureReason(lastAttempt) : "the judge did not produce a merge",
			});
		}
	}
	if (merged && survivorCount === 1 && survivorIndex >= 0) {
		notices.push({ kind: "single-model-merge", reason: boundedLine(`only ${labels[survivorIndex]} answered`) });
	}
	if (merged && failed.length > 0) {
		notices.push({
			kind: "partial-merge",
			reason: boundedLine(
				`${failed.length} of ${results.length} panelists failed: ${failed.map(({ result, label }) => `${label} (${failureReason(result)})`).join("; ")}`,
			),
		});
	}
	return notices;
}

/**
 * Seat labels in `results` order:
 * `model (thinking)` by default; shared models with differing agents qualify as
 * `model (agent, thinking)`, and `#N` ordinal fallback disambiguates seats that
 * remain identical. Inherited fields are marked inline via `formatModelLabel`.
 */
function panelistLabels(results: readonly PanelistResult[]): string[] {
	const agentsByModel = new Map<string, Set<string>>();
	for (const result of results) {
		let agents = agentsByModel.get(result.model);
		if (!agents) {
			agents = new Set();
			agentsByModel.set(result.model, agents);
		}
		agents.add(result.agent);
	}

	const baseLabels = results.map((result) => {
		const qualifyAgent = (agentsByModel.get(result.model)?.size ?? 0) > 1;
		return formatModelLabel(result, { qualifier: qualifyAgent ? result.agent : undefined });
	});

	const counts = new Map<string, number>();
	for (const label of baseLabels) {
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	const seen = new Map<string, number>();
	return baseLabels.map((label) => {
		if ((counts.get(label) ?? 0) <= 1) return label;
		const ordinal = (seen.get(label) ?? 0) + 1;
		seen.set(label, ordinal);
		return `${label} #${ordinal}`;
	});
}

function formatJudgeLabel(
	judge: (ModelSelection & { thinking?: ThinkingLevel }) | null | undefined,
): string {
	if (!judge) return "none";
	return formatModelLabel(
		{ ...judge, thinkingLevel: judge.thinkingLevel ?? judge.thinking },
		{ missingModel: "session model" },
	);
}

/** Capped labeled sections, the fallback whenever there is no merged review. */
function formatLabeledPanelReviews(results: readonly PanelistResult[]): string {
	const labels = panelistLabels(results);
	return results
		.map((result, index) => {
			const status = statusLabel(result);
			const body = isFailedResult(result) ? getFailureEvidence(result) : result.output || "(no output)";
			return `### [${labels[index]}] ${status}\n\n${truncateTaskOutput(body)}`;
		})
		.join("\n\n---\n\n");
}

/**
 * Model-facing panel content: a plain header, applicable notices, the merged
 * review or the labeled fallback sections, per-model usage, the judge usage
 * line, and one total across every panelist and every judge attempt. Never
 * contains ANSI sequences; dim styling lives in the renderer.
 */
function formatPanelContent(details: PanelDetails): string {
	const panel = details.panel;
	const judge = details.judge;
	const judgeLabel = formatJudgeLabel(judge);
	const modelCount = details.results.length;
	const lines = [`Panel ${panel?.name ?? "(unknown)"} (${modelCount} model${modelCount === 1 ? "" : "s"}; judge: ${judgeLabel})`];
	for (const notice of details.notices) lines.push(`${notice.kind}: ${notice.reason}`);
	lines.push("");
	lines.push(details.mergedOutput !== null ? truncateTaskOutput(details.mergedOutput) : formatLabeledPanelReviews(details.results));

	const labels = panelistLabels(details.results);
	const usageLines: string[] = [];
	details.results.forEach((result, index) => {
		if (!isFailedResult(result)) usageLines.push(`- ${labels[index]}: ${usageText(result.usage)}`);
	});
	details.results.forEach((result, index) => {
		if (!isFailedResult(result)) return;
		usageLines.push(`- ${labels[index]} failed: ${failureReason(result)}`);
		if (hasNonzeroUsage(result.usage)) usageLines.push(`  usage: ${usageText(result.usage)}`);
	});
	if (judge) {
		const retryNote = judge.attempts.length > 1 ? ` (${judge.attempts.length} attempts)` : "";
		const lastAttempt = judge.attempts.at(-1);
		const failure = !judgeIsMerged(judge) && lastAttempt ? ` failed: ${failureReason(lastAttempt)}` : "";
		usageLines.push(`- judge ${judgeLabel}: ${usageText(judge.usage)}${retryNote}${failure}`);
	}
	if (usageLines.length > 0) lines.push("", ...usageLines);

	const totals = aggregateUsage([
		...details.results.map((result) => result.usage),
		...(judge?.attempts ?? []).map((attempt) => attempt.usage),
	]);
	lines.push("", `Total: ${usageText(totals)}`);
	return lines.join("\n");
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

/** True for Bun standalone virtual entry paths on POSIX (`/$bunfs/root/...`) and Windows (`B:/~BUN/root/...`). */
export function isBunVirtualScript(scriptPath: string | undefined): boolean {
	return (
		scriptPath !== undefined &&
		(scriptPath.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(scriptPath))
	);
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	if (currentScript && !isBunVirtualScript(currentScript) && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

/**
 * The agents available to one task, resolved from that task's own effective
 * cwd: a task in another directory gets that directory's project agents, and a
 * relative `cwd` resolves from the session cwd.
 */
interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
	/** The discovery this resolution came from, so callers reuse its configured overrides. */
	discovery: AgentDiscoveryResult;
}

function cachedDiscovery(
	defaultCwd: string,
	scope: AgentScope,
	cwd?: string,
	cache?: Map<string, AgentDiscoveryResult>,
): { effectiveCwd: string; discovery: AgentDiscoveryResult } {
	const effectiveCwd = path.resolve(defaultCwd, cwd ?? ".");
	// A discovery is frozen for one dispatch or call row, keyed by cwd and scope:
	// tasks sharing a directory must not each re-read the bundled, user, and project agent dirs.
	const key = `${effectiveCwd}\0${scope}`;
	let discovery = cache?.get(key);
	if (!discovery) {
		discovery = discoverAgents(effectiveCwd, scope);
		cache?.set(key, discovery);
	}
	return { effectiveCwd, discovery };
}

function resolveAgent(
	defaultCwd: string,
	scope: AgentScope,
	name: string,
	cwd?: string,
	cache?: Map<string, AgentDiscoveryResult>,
): ResolvedAgent {
	const { effectiveCwd, discovery } = cachedDiscovery(defaultCwd, scope, cwd, cache);
	return {
		agent: discovery.agents.find((candidate) => candidate.name === name),
		available: discovery.agents,
		cwd: effectiveCwd,
		discovery,
	};
}

/** Real path of a directory, or undefined when it cannot be resolved. */
function realDirectory(dir: string | null | undefined): string | undefined {
	if (!dir) return undefined;
	try {
		return fs.realpathSync(dir);
	} catch {
		return undefined;
	}
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

/**
 * Guard step 5: per-spawn coupling with the parent guard. The snapshot query
 * must run synchronously immediately before spawn; the bootstrap path is the
 * child startup gate passed with --extension. When the snapshot goes
 * unanswered, the presence query and the command-provenance check decide
 * whether a guard extension is loaded but unresponsive (refuse) or absent
 * (dispatch without inheriting anything).
 */
interface GuardDispatch {
	bootstrapPath: string;
	snapshot: (cwd: string) => GuardSnapshot;
	presence: () => GuardPresence;
	guardCommands: () => readonly SlashCommandInfo[];
}

/** Absolute path of the child startup gate, resolved next to this module. */
const GUARD_BOOTSTRAP_PATH = fileURLToPath(new URL("./guard-bootstrap.ts", import.meta.url));

/**
 * Refusal used when the snapshot produced no answer but a guard extension is
 * provably loaded, so the dispatch cannot be treated as guard-absent.
 */
const GUARD_UNRESPONSIVE_REASON = "a guard extension is loaded but did not answer the snapshot handshake (uninitialized, transitioning, or not synchronous)";

/**
 * Directory part of a path, split on both separators. Node's `path.dirname`
 * is host-specific, so on a POSIX host it returns "." for a Windows-style
 * path and the layout check below would silently miss a guard loaded with
 * `--extension` from a Windows path.
 */
function directoryPart(filePath: string): string {
	const trimmed = filePath.replace(/[\\/]+$/, "");
	const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	if (index < 0) return "";
	return trimmed.slice(0, index) || "/";
}

/**
 * Candidate directories an extension command could have been loaded from.
 * `baseDir` is not trusted to be the extension's own directory: for a package
 * extension pi reports the base that contains the extension entry, which can
 * be the package root rather than the directory holding the file. Both
 * candidates are therefore checked, and a synthetic path (`builtin:` or
 * `<...>`) contributes nothing.
 */
function extensionDirectories(info: { path?: string; baseDir?: string } | undefined): string[] {
	if (!info) return [];
	const directories: string[] = [];
	if (typeof info.baseDir === "string" && info.baseDir.length > 0) directories.push(info.baseDir);
	const filePath = typeof info.path === "string" ? info.path : "";
	if (filePath.length > 0 && !filePath.startsWith("builtin:") && !(filePath.startsWith("<") && filePath.endsWith(">"))) {
		const directory = directoryPart(filePath);
		if (directory.length > 0) directories.push(directory);
	}
	return directories;
}

/** True when a directory is an `extensions/guard` directory, either separator, any casing. */
function isGuardLayout(directory: string): boolean {
	const parts = directory.replace(/[\\/]+$/, "").split(/[\\/]/);
	const name = parts.at(-1) ?? "";
	const parent = parts.at(-2) ?? "";
	return name.toLowerCase() === "guard" && parent.toLowerCase() === "extensions";
}

/**
 * Guard step 5: layout-based presence evidence for the absence test. Any
 * extension command whose directory is an `extensions/guard` directory means a
 * guard extension is loaded, even when it never answered a handshake, for
 * example an older build without the presence responder or a handler that
 * yielded before acknowledging. Matched by layout rather than exact path so a
 * working-tree install and an installed package both match, and by provenance
 * rather than name so a renamed command still counts. Tool provenance is
 * deliberately not used here: --tools, --exclude-tools, and defaultTools
 * filter custom tools out of the registry, which would make a loaded guard
 * look absent.
 */
function hasGuardRegistration(commands: readonly SlashCommandInfo[]): boolean {
	return commands.some((command) => {
		if (command.source !== "extension") return false;
		return extensionDirectories(command.sourceInfo).some(isGuardLayout);
	});
}

type SpawnFunction = typeof spawn;
let spawnOverride: SpawnFunction | null = null;
let bootstrapOverride: string | null = null;

/** Test seam: capture child argv/env and control spawn timing. */
export function setSpawnOverride(fn: SpawnFunction | null): void {
	spawnOverride = fn;
}

/** Test seam: point the child startup gate elsewhere (e.g. a missing file). */
export function setBootstrapPathOverride(path: string | null): void {
	bootstrapOverride = path;
}

/**
 * Directory used by `subagent`'s per-request description rewrite. `prepareLoadout`
 * receives no ctx, so the factory captures the session cwd from the
 * `session_start` / `before_agent_start` handlers (both call this seam). Null
 * until a cwd is known, in which case the declared static description is used.
 */
let agentListCwd: string | null = null;

/** Test seam: seed or clear the cwd used by `prepareLoadout`. */
export function setAgentListCwd(cwd: string | null): void {
	agentListCwd = cwd;
}

/**
 * A result for a child that never ran: an unknown agent, a guard refusal, a
 * missing startup gate, or an abort before spawn. No exit code was observed.
 */
function createUnstartedResult(
	agentName: string,
	agentSource: SingleResult["agentSource"],
	task: string,
	step: number | undefined,
	status: "failed" | "aborted",
	errorMessage: string,
	stderr = "",
	selection: ModelSelection = {},
): SingleResult {
	return {
		agent: agentName,
		agentSource,
		task,
		status,
		exitCode: null,
		messages: [],
		stderr,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		...selectionFields(selection),
		errorMessage,
		step,
	};
}

function refusedResult(
	agentName: string,
	agentSource: SingleResult["agentSource"],
	task: string,
	step: number | undefined,
	reason: string,
	selection: ModelSelection = {},
): SingleResult {
	return createUnstartedResult(
		agentName,
		agentSource,
		task,
		step,
		"failed",
		`guard refused subagent dispatch: ${reason}`,
		`guard: ${reason}`,
		selection,
	);
}

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

interface ChildOptions {
	/** `null` suppresses agent/session fallback; `undefined` inherits as before. */
	model?: string | null;
	modelInherited?: boolean;
	thinkingLevel?: ThinkingLevel;
	thinkingInherited?: boolean;
	tools?: string[];
	/** Opt-in wall-clock timeout; fires the shared kill sequence on expiry. */
	timeoutMs?: number;
	/** `verbatim` passes the task as the whole final argv entry (judge input). */
	promptMode?: "task" | "verbatim";
	onUsage?: (record: UsageRecord) => void;
}

function resolveUsageModel(
	msg: { provider?: string; model?: string; responseModel?: string },
	fallbackModel: string | undefined,
): { provider: string; model: string } {
	const reportedModel = msg.responseModel || msg.model;
	if (msg.provider) {
		return { provider: msg.provider, model: reportedModel || "unknown" };
	}
	const combined = reportedModel || fallbackModel;
	if (!combined) return { provider: "unknown", model: "unknown" };
	const parsed = parseModelRef(combined);
	return parsed ? { provider: parsed.provider, model: parsed.modelId } : { provider: "unknown", model: combined };
}

function normalizeUsage(usage: Partial<Usage> & { cost?: Partial<Usage["cost"]> }): Usage {
	const normalized: Usage = {
		input: usage.input ?? 0,
		output: usage.output ?? 0,
		cacheRead: usage.cacheRead ?? 0,
		cacheWrite: usage.cacheWrite ?? 0,
		totalTokens: usage.totalTokens ?? 0,
		cost: {
			input: usage.cost?.input ?? 0,
			output: usage.cost?.output ?? 0,
			cacheRead: usage.cost?.cacheRead ?? 0,
			cacheWrite: usage.cost?.cacheWrite ?? 0,
			total: usage.cost?.total ?? 0,
			...(usage.cost?.totalFromProvider !== undefined ? { totalFromProvider: usage.cost.totalFromProvider } : {}),
		},
	};
	if (usage.cacheWrite1h !== undefined) normalized.cacheWrite1h = usage.cacheWrite1h;
	if (usage.reasoning !== undefined) normalized.reasoning = usage.reasoning;
	if (usage.imageOutput !== undefined) normalized.imageOutput = usage.imageOutput;
	return normalized;
}

/** How one child process settled: exit code, termination signal, or a spawn failure. */
interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

interface ChildKillController {
	terminate(): boolean;
	dispose(): void;
}

/**
 * One shared termination sequence for abort and timeout: idempotent SIGTERM,
 * then SIGKILL after `CHILD_KILL_GRACE_MS` only if the child has not actually
 * exited. `proc.killed` becomes true on SIGTERM and must never gate escalation.
 */
function createChildKillController(proc: ChildProcess): ChildKillController {
	let terminated = false;
	let exited = false;
	let escalation: NodeJS.Timeout | undefined;
	let disposed = false;
	const markExited = () => {
		exited = true;
		if (escalation) {
			clearTimeout(escalation);
			escalation = undefined;
		}
	};
	proc.once("exit", markExited);
	proc.once("close", markExited);
	return {
		terminate() {
			if (terminated || disposed || exited || proc.exitCode != null || proc.signalCode != null) return false;
			if (!proc.kill("SIGTERM")) return false;
			terminated = true;
			escalation = setTimeout(() => {
				escalation = undefined;
				if (!disposed && !exited && proc.exitCode == null && proc.signalCode == null) proc.kill("SIGKILL");
			}, CHILD_KILL_GRACE_MS);
			return true;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (escalation) {
				clearTimeout(escalation);
				escalation = undefined;
			}
			proc.removeListener("exit", markExited);
			proc.removeListener("close", markExited);
		},
	};
}

async function runSingleAgent(
	sessionCwd: string,
	dispatchDefaults: DispatchDefaults,
	resolved: ResolvedAgent,
	availableTools: Set<string>,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	guard: GuardDispatch,
	child: ChildOptions = {},
): Promise<SingleResult> {
	const effectiveCwd = resolved.cwd;
	const agent = resolved.agent;

	if (!agent) {
		const available = formatAgentNames(sortAgentsByName(resolved.available.filter((a) => a.role !== "internal")));
		return createUnstartedResult(
			agentName,
			"unknown",
			task,
			step,
			"failed",
			`Unknown agent: "${agentName}". Available agents: ${available}.`,
			"",
			{
				model: child.model === null ? undefined : child.model,
				modelInherited: child.modelInherited,
				thinkingLevel: child.thinkingLevel,
				thinkingInherited: child.thinkingInherited,
			},
		);
	}

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	const model = child.model === null ? undefined : child.model ?? agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	const modelInherited =
		child.modelInherited ?? (child.model === undefined && agent.model === undefined && dispatchDefaults.model !== undefined);
	const thinking = child.thinkingLevel;
	if (thinking) args.push("--thinking", thinking);
	const childSelection = selectionFields({
		model,
		modelInherited,
		thinkingLevel: thinking,
		thinkingInherited: child.thinkingInherited,
	});
	if (child.tools !== undefined) {
		if (child.tools.length > 0) args.push("--tools", child.tools.join(","));
		else args.push("--no-tools");
	} else if (agent.tools && agent.tools.length > 0) {
		const tools = resolveAgentTools(agent.tools, availableTools);
		if (tools) args.push("--tools", tools.join(","));
	}

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		...childSelection,
		step,
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	// Declared outside the try so the failure-mode catch can tell a deliberate
	// abort/timeout throw apart from a spawn or prompt-preparation failure.
	let wasAborted = false;
	let timedOut = false;

	const abortBeforeSpawn = () => {
		wasAborted = true;
		currentResult.status = "aborted";
		currentResult.terminationReason = "aborted";
		currentResult.errorMessage = "Subagent was aborted";
		return currentResult;
	};

	try {
		if (signal?.aborted) return abortBeforeSpawn();

		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (signal?.aborted) return abortBeforeSpawn();

		args.push(child.promptMode === "verbatim" ? task : `Task: ${task}`);
		// A dispatched child counts as running from this point, before its first
		// output, so a queued child is the only one still shown as pending.
		emitUpdate();

		// Guard step 5: dispatch policy. Every child normally carries the child
		// startup gate and a fresh snapshot of the parent's effective profile,
		// taken after all asynchronous prompt preparation and immediately before
		// spawn, with no await in between. Only a provably absent guard unlocks
		// the ungated path: an unanswered snapshot plus silence on the load-time
		// presence ping plus no guard-layout command registration. Anything else
		// refuses instead of defaulting to an unguarded or default-profile run.
		const bootstrapPath = bootstrapOverride ?? guard.bootstrapPath;
		const snapshot = guard.snapshot(sessionCwd);
		if (!snapshot.ok) {
			if (snapshot.kind !== "absent") {
				return refusedResult(agentName, agent.source, task, step, snapshot.reason, childSelection);
			}
			// Absence must be proven twice: the load-time presence ping answers
			// even when the snapshot responder refuses, and a registered
			// guard-layout command covers guards too old to answer the ping and
			// non-synchronous handlers that ack after the emit returns.
			const presence = guard.presence();
			if (presence.present || hasGuardRegistration(guard.guardCommands())) {
				return refusedResult(agentName, agent.source, task, step, GUARD_UNRESPONSIVE_REASON, childSelection);
			}
		}
		let childEnv: NodeJS.ProcessEnv;
		if (snapshot.ok) {
			if (!fs.existsSync(bootstrapPath)) {
				return refusedResult(agentName, agent.source, task, step, `child startup gate not found: ${bootstrapPath}`, childSelection);
			}
			args.push("--extension", bootstrapPath);
			// Only the profile is inherited. The child loads its own guard
			// configuration for its cwd; parent rules, masks, roots, grants are never copied. Overriding the key also
			// replaces stale ambient inheritance so nested dispatch reflects the
			// current effective profile.
			childEnv = { ...process.env, [INHERIT_ENV]: serializeInheritance(snapshot.profile, randomUUID()) };
		} else {
			// Provably absent guard: no inherited profile and no startup gate. The
			// ambient environment passes through untouched, so a child whose own
			// cwd configuration loads guard still applies any inherited
			// restriction rather than losing it.
			childEnv = { ...process.env };
		}

		const outcome = await new Promise<ProcessOutcome>((resolve) => {
			const invocation = getPiInvocation(args);
			const spawnFn = spawnOverride ?? spawn;
			let buffer = "";
			let settled = false;
			let timeoutTimer: NodeJS.Timeout | undefined;
			let killController: ChildKillController | undefined;

			const killProc = () => {
				if (killController?.terminate()) wasAborted = true;
			};

			const settle = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				if (timeoutTimer) {
					clearTimeout(timeoutTimer);
					timeoutTimer = undefined;
				}
				signal?.removeEventListener("abort", killProc);
				killController?.dispose();
				resolve(result);
			};

			let proc: ReturnType<typeof spawn>;
			try {
				proc = spawnFn(invocation.command, invocation.args, {
					cwd: effectiveCwd,
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
					env: childEnv,
				});
			} catch (error) {
				// A synchronous spawn failure (a missing binary, for example) is this
				// child's failed result, never a rejected dispatch.
				settle({ code: null, signal: null, spawnError: error instanceof Error ? error : new Error(String(error)) });
				return;
			}
			killController = createChildKillController(proc);

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: JsonAgentSessionEvent;
				try {
					event = JSON.parse(line) as JsonAgentSessionEvent;
				} catch {
					return;
				}

				if (event.type !== "message_end" || !event.message) return;

				const eventMessage = event.message;
				if (
					eventMessage.role !== "user" &&
					eventMessage.role !== "assistant" &&
					eventMessage.role !== "toolResult"
				) {
					return;
				}

				const msg = eventMessage as Message;
				currentResult.messages.push(msg);

				if (msg.role === "assistant") {
					currentResult.usage.turns++;
					const usage = msg.usage;
					if (usage) {
						currentResult.usage.input += usage.input || 0;
						currentResult.usage.output += usage.output || 0;
						currentResult.usage.cacheRead += usage.cacheRead || 0;
						currentResult.usage.cacheWrite += usage.cacheWrite || 0;
						currentResult.usage.cost += usage.cost?.total || 0;
						currentResult.usage.contextTokens = usage.totalTokens || 0;
						child.onUsage?.({
							kind: "subagent",
							...resolveUsageModel(msg, childSelection.model),
							usage: normalizeUsage(usage),
							note: agentName,
						});
					}
					if (!currentResult.model && msg.model) {
						currentResult.model = msg.model;
						if (child.model === null || (child.model === undefined && !agent.model)) {
							currentResult.modelInherited = true;
						}
					}
					if (msg.stopReason) currentResult.stopReason = msg.stopReason;
					if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
				}
				emitUpdate();
			};

			const stdoutDecoder = new StringDecoder("utf8");
			const stderrDecoder = new StringDecoder("utf8");

			proc.stdout?.on("data", (data) => {
				// Decode across chunk boundaries so split multibyte UTF-8 characters are not corrupted.
				const chunk = typeof data === "string" ? data : stdoutDecoder.write(data);
				// Split only the new text, so a long line arriving in many chunks is not rescanned per chunk.
				const lines = chunk.split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr?.on("data", (data) => {
				currentResult.stderr += typeof data === "string" ? data : stderrDecoder.write(data);
			});

			proc.on("close", (code, terminationSignal) => {
				buffer += stdoutDecoder.end();
				currentResult.stderr += stderrDecoder.end();
				if (buffer.trim()) processLine(buffer);
				settle({ code, signal: terminationSignal });
			});

			proc.on("error", (error) => {
				settle({ code: null, signal: null, spawnError: error instanceof Error ? error : new Error(String(error)) });
			});

			if (signal) {
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}

			if (child.timeoutMs !== undefined) {
				timeoutTimer = setTimeout(() => {
					timeoutTimer = undefined;
					if (killController.terminate()) timedOut = true;
				}, child.timeoutMs);
			}
		});

		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;
		// One settlement classification, in precedence order. A timeout or abort
		// outranks the process outcome, and a spawn failure has no exit code.
		if (timedOut) {
			currentResult.status = "failed";
			currentResult.terminationReason = "timeout";
			currentResult.errorMessage = "timed out after 10 minutes";
		} else if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.terminationReason = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			if (!currentResult.errorMessage && !currentResult.stderr.trim()) {
				currentResult.errorMessage = `Subagent terminated by signal ${outcome.signal}`;
			}
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			if (!currentResult.errorMessage && !currentResult.stderr.trim()) {
				currentResult.errorMessage = `Subagent exited with code ${outcome.code}`;
			}
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else {
			currentResult.status = "completed";
		}
		return currentResult;
	} catch (error) {
		// Prompt preparation failed before any child existed: a failed result, never
		// a rejected dispatch.
		currentResult.status = "failed";
		if (!currentResult.errorMessage) {
			currentResult.errorMessage = error instanceof Error ? error.message : String(error);
		}
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

const ThinkingLevelSchema = stringEnum(THINKING_LEVELS, {
	description: "Explicit thinking level paired with model",
});

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	model: Type.Optional(Type.String({ description: "Explicit model ID (provider/id) for this child" })),
	thinking: Type.Optional(ThinkingLevelSchema),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process; its project agents are discovered from there" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	model: Type.Optional(Type.String({ description: "Explicit model ID (provider/id) for this child" })),
	thinking: Type.Optional(ThinkingLevelSchema),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process; its project agents are discovered from there" })),
});

/** One inline panelist override, mirroring a preset `panelists` entry. */
const PanelistItem = Type.Object({
	agent: Type.Optional(Type.String({ description: 'Panelist agent name; defaults to the bundled "panelist"' })),
	model: Type.String({ description: "Panelist model ID (provider/id)" }),
	thinking: Type.Optional(ThinkingLevelSchema),
});

/** The inline judge override, mirroring a preset `judge` object. */
const JudgeItem = Type.Object({
	agent: Type.Optional(Type.String({ description: 'Merge agent name; defaults to the bundled "judge"' })),
	model: Type.Optional(Type.String({ description: "Merge model ID; omit to inherit the judge model chain" })),
	thinking: Type.Optional(ThinkingLevelSchema),
});

const AgentScopeSchema = stringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the single agent" })),
	task: Type.Optional(Type.String({ description: "Task to delegate, shared by all panelists in panel mode" })),
	model: Type.Optional(Type.String({ description: "Explicit single-mode model ID; use panelists for panels" })),
	thinking: Type.Optional(ThinkingLevelSchema),
	panel: Type.Optional(Type.String({ description: "Named panel preset" })),
	panelists: Type.Optional(
		Type.Array(PanelistItem, { description: "Panel panelist overrides (1 to 4 entries); replaces the preset's panelists" }),
	),
	judge: Type.Optional(Type.Union([JudgeItem, Type.Null()], { description: "Panel judge override; null skips the merge" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single or panel mode); its project agents are discovered from there" })),
});

const SubagentListAgentSchema = Type.Object({
	name: Type.String(),
	role: stringEnum(["delegate", "internal"] as const),
	source: stringEnum(["user", "project", "bundled"] as const),
	description: Type.String(),
	model: Type.Union([Type.String(), Type.Null()]),
	thinking: Type.Union([Type.String(), Type.Null()]),
	tools: Type.Array(Type.String()),
});

const PanelistSchema = Type.Object({
	agent: Type.String(),
	model: Type.String(),
	thinking: Type.Union([Type.String(), Type.Null()]),
});
const PanelJudgeSchema = Type.Object({
	agent: Type.String(),
	model: Type.Union([Type.String(), Type.Null()]),
	thinking: Type.Union([Type.String(), Type.Null()]),
});
const PanelSchema = Type.Object({
	name: Type.String(),
	panelists: Type.Array(PanelistSchema),
	judge: Type.Union([PanelJudgeSchema, Type.Null()]),
	diagnostics: Type.Array(Type.String()),
});
const IgnoredPanelSchema = Type.Object({ name: Type.String(), reason: Type.String() });

const SubagentListParams = Type.Object({
	agentScope: Type.Optional(AgentScopeSchema),
});

const SubagentListOutput = Type.Object({
	agentScope: stringEnum(["user", "project", "both"] as const),
	projectAgentsDir: Type.Union([Type.String(), Type.Null()]),
	agents: Type.Array(SubagentListAgentSchema),
	panels: Type.Array(PanelSchema),
	ignoredPanels: Type.Array(IgnoredPanelSchema),
});

interface SubagentListDetails {
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	agents: Array<{
		name: string;
		role: "delegate" | "internal";
		source: AgentSource;
		description: string;
		model: string | null;
		thinking: ThinkingLevel | null;
		tools: string[];
	}>;
	panels: Array<{
		name: string;
		panelists: Array<{ agent: string; model: string; thinking: ThinkingLevel | null }>;
		judge: { agent: string; model: string | null; thinking: ThinkingLevel | null } | null;
		diagnostics: string[];
	}>;
	ignoredPanels: Array<{ name: string; reason: string }>;
}

function resolveThinking(
	explicitThinking: ThinkingLevel | undefined,
	winningLayerHasModel: boolean,
	effectiveModel: string | undefined,
	settings: { modelThinkingLevels?: Record<string, ThinkingLevel> },
	fallbackThinking: ThinkingLevel | undefined,
): { thinkingLevel?: ThinkingLevel; thinkingInherited: boolean } {
	const configured =
		explicitThinking ??
		(winningLayerHasModel && effectiveModel !== undefined ? settings.modelThinkingLevels?.[effectiveModel] : undefined);
	if (configured !== undefined) {
		return { thinkingLevel: configured, thinkingInherited: false };
	}
	return { thinkingLevel: fallbackThinking, thinkingInherited: fallbackThinking !== undefined };
}

function resolveDelegateSelection(
	inlineModel: string | undefined,
	inlineThinking: ThinkingLevel | undefined,
	agent: AgentConfig | undefined,
	settings: { modelThinkingLevels?: Record<string, ThinkingLevel> },
	dispatchDefaults: DispatchDefaults,
): ModelSelection {
	const model = inlineModel ?? agent?.model ?? dispatchDefaults.model;
	const modelInherited = inlineModel === undefined && agent?.model === undefined && dispatchDefaults.model !== undefined;
	let thinking: { thinkingLevel?: ThinkingLevel; thinkingInherited: boolean };
	if (inlineModel !== undefined) {
		thinking = resolveThinking(inlineThinking, true, inlineModel, settings, dispatchDefaults.thinkingLevel);
	} else if (agent?.model !== undefined) {
		thinking = resolveThinking(agent.thinking, true, agent.model, settings, dispatchDefaults.thinkingLevel);
	} else {
		thinking = resolveThinking(undefined, false, dispatchDefaults.model, settings, dispatchDefaults.thinkingLevel);
	}
	return selectionFields({ model, modelInherited, ...thinking });
}

function resolveJudgeSelection(
	inlineModel: string | undefined,
	inlineThinking: ThinkingLevel | undefined,
	presetJudge: JudgeConfig | undefined,
	configuredJudge: { model: string; thinking?: ThinkingLevel } | undefined,
	settings: { modelThinkingLevels?: Record<string, ThinkingLevel> },
	dispatchDefaults: DispatchDefaults,
): ModelSelection & { configThinking?: ThinkingLevel } {
	let model: string | undefined;
	let configThinking: ThinkingLevel | undefined;
	let judgeHasModel = false;
	let modelInherited = false;
	if (inlineModel !== undefined) {
		model = inlineModel;
		configThinking = inlineThinking;
		judgeHasModel = true;
	} else if (presetJudge?.model !== undefined) {
		model = presetJudge.model;
		configThinking = presetJudge.thinking;
		judgeHasModel = true;
	} else if (configuredJudge !== undefined) {
		model = configuredJudge.model;
		configThinking = configuredJudge.thinking;
		judgeHasModel = true;
	} else {
		model = dispatchDefaults.model;
		configThinking = undefined;
		judgeHasModel = false;
		modelInherited = dispatchDefaults.model !== undefined;
	}
	const thinking = resolveThinking(configThinking, judgeHasModel, model, settings, dispatchDefaults.thinkingLevel);
	return {
		...selectionFields({ model, modelInherited, ...thinking }),
		...(configThinking !== undefined ? { configThinking } : {}),
	};
}

/** Agent cap and per-agent description cap for the per-request description catalog. */
const DESCRIPTION_MAX_AGENTS = 20;
const DESCRIPTION_MAX_DESCRIPTION_CHARS = 160;

/** Cap for `subagent_list`; high enough that the full list normally fits. */
const SUBAGENT_LIST_MAX_AGENTS = 100;

/**
 * Static base text for the `subagent` tool. A function, not a constant, so the
 * user agents path reflects the environment at call time (relevant after a
 * reload that changes `PI_CODING_AGENT_DIR`).
 */
function baseSubagentDescription(): string {
	return [
		"Delegate tasks to specialized subagents with isolated context.",
		"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder), panel (a named preset fanned out across its read-only panelists).",
		"Bundled agents are always available; agents in the user agents dir override them by name.",
		`User agents live in ${path.join(getAgentDir(), "agents")}.`,
		`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		"Call subagent_list to list the discovered agents with their source, model, and tools without spawning anything.",
	].join(" ");
}

/**
 * Per-request description: the static base text plus one deterministic catalog
 * sentence for the scope-"user" agents. Two calls with unchanged files return
 * byte-identical strings (plain name sort, fixed punctuation, no timestamps).
 * The catalog lists only user-scope agents and mentions the project agents dir
 * without naming its agents, so it never implies they are reachable without
 * agentScope: "both". Never throws: returns undefined when no cwd is known.
 */
function buildSubagentDescription(): string | undefined {
	if (agentListCwd === null) return undefined;
	const discovery = discoverAgents(agentListCwd, "user");
	const catalog = formatAgentCatalog(
		sortAgentsByName(discovery.agents.filter((a) => a.role !== "internal")),
		DESCRIPTION_MAX_AGENTS,
		DESCRIPTION_MAX_DESCRIPTION_CHARS,
	);
	const projectNotice =
		discovery.projectAgentsDir !== null
			? ` Project-local agents exist under ${CONFIG_DIR_NAME}/agents but are not listed here; pass agentScope: "both" to subagent or subagent_list to include them.`
			: "";
	const panels = formatPanelCatalog(
		discovery.panels.filter((panel) =>
			panel.panelists.every((panelist) => discovery.agents.some((a) => a.name === panelist.agent && a.role !== "internal")),
		),
	);
	return `${baseSubagentDescription()} Discovered agents for agentScope "user": ${catalog}.${projectNotice}${panels ? ` Panels: ${panels}.` : ""}`;
}

/** Panel and config diagnostics already reported through a session's UI. */
const reportedDiagnostics = new Set<string>();

/**
 * Report one discovery diagnostic. A TUI session reports it once per reason in
 * the transcript, because an extension's stderr write during the TUI lands where
 * the cursor sits, which is the editor; modes without a UI keep the console,
 * where nothing is deduplicated (see `setDiagnosticSink`).
 */
function reportDiagnosticToUI(ctx: { hasUI?: boolean; ui?: { notify?: (message: string, type?: "info" | "warning" | "error") => void } }, reason: string): void {
	if (ctx.hasUI && typeof ctx.ui?.notify === "function") {
		if (reportedDiagnostics.has(reason)) return;
		reportedDiagnostics.add(reason);
		ctx.ui.notify(reason, "warning");
		return;
	}
	console.warn(reason);
}

export default function (pi: ExtensionAPI) {
	// Guard step 5: every spawn asks the parent guard for a fresh profile
	// snapshot over the synchronous bus handshake and passes the child startup
	// gate to the child. A snapshot that goes unanswered falls back to the
	// load-time presence query plus command provenance: a guard that is loaded
	// but unresponsive refuses the dispatch, while a provably absent guard
	// dispatches ungated.
	const guardDispatch: GuardDispatch = {
		bootstrapPath: bootstrapOverride ?? GUARD_BOOTSTRAP_PATH,
		snapshot: (cwd) => queryGuardSnapshot(pi.events, cwd),
		presence: () => queryGuardPresence(pi.events),
		guardCommands: () => pi.getCommands(),
	};
	let session: DispatchDefaults = {};
	const defaultsOf = (ctx: { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel }): DispatchDefaults => ({
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		thinkingLevel: ctx.thinkingLevel,
	});
	// prepareLoadout has no ctx, so capture the session cwd from the events that
	// carry one. Before the first event the static description is used.
	pi.on("session_start", (_event, ctx) => {
		setAgentListCwd(ctx.cwd);
		session = defaultsOf(ctx);
		// A new session can be a `/new`, `/resume`, or `/fork` in the same process,
		// so the reported set is cleared with the sink it belongs to.
		reportedDiagnostics.clear();
		setDiagnosticSink((reason) => reportDiagnosticToUI(ctx, reason));
	});
	pi.on("before_agent_start", (_event, ctx) => {
		setAgentListCwd(ctx.cwd);
		session = defaultsOf(ctx);
	});
	pi.on("model_select", (event) => {
		session = { ...session, model: `${event.model.provider}/${event.model.id}` };
	});
	pi.on("thinking_level_select", (event) => {
		session = { ...session, thinkingLevel: event.level };
	});
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: baseSubagentDescription(),
		promptSnippet: "Delegate tasks to specialized subagents (single, parallel, chain, panel) or list them",
		promptGuidelines: [
			"Use subagent({panel, task}) to fan one task across a named preset's panelists; tasks[] with per-item model supports a manual pair.",
			"Use scout for code reconnaissance, planner for implementation plans, researcher for evidence-gathering investigations, worker for edits, and reviewer for code review.",
			'Project-local agents require agentScope: "both"; the default scope lists bundled and user agents only.',
		],
		parameters: SubagentParams,

		prepareLoadout: () => {
			try {
				const description = buildSubagentDescription();
				return description ? { descriptions: { subagent: description } } : undefined;
			} catch {
				return undefined;
			}
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const settings = pi.getSettings();
			const onUsage = (record: UsageRecord) => pi.appendUsage(record);
			const dispatchDefaults = defaultsOf(ctx);
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const availableTools = new Set(pi.getAllTools().map((t) => t.name));
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasPanel = params.panel !== undefined;
			const hasSingle = Boolean(params.agent && params.task && !hasPanel);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle) + Number(hasPanel);
			const mode = hasPanel ? "panel" : hasChain ? "chain" : hasTasks ? "parallel" : "single";
			let panel: EffectivePanel | undefined;
			let panelTools: string[][] = [];
			let resolvedPanelists: ResolvedAgent[] = [];
			let judgeResolved: ResolvedAgent | undefined;
			let judgeSelection: ModelSelection = {};
			// Each task resolves its agents from its own effective cwd, before any
			// validation, so an unknown name is reported against that cwd's agents.
			// The cache keeps that per-directory discovery to one read per directory.
			const discoveryCache = new Map<string, AgentDiscoveryResult>();
			const resolvedChain = (params.chain ?? []).map((step) =>
				resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd, discoveryCache),
			);
			const resolvedTasks = (params.tasks ?? []).map((task) =>
				resolveAgent(ctx.cwd, agentScope, task.agent, task.cwd, discoveryCache),
			);
			const resolvedSingle = params.agent
				? resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd, discoveryCache)
				: undefined;
			const namesOf = (candidates: readonly AgentConfig[]): string =>
				formatAgentNames(sortAgentsByName(candidates.filter((a) => a.role !== "internal")));
			const available = namesOf(agents);
			// Legacy modes keep the original detail shape. Panel mode never calls this:
			// the panel block builds PanelDetails with panelists and the judge.
			const makeDetails =
				(mode: SubagentDetails["mode"]) =>
				(results: SingleResult[]): SubagentDetails =>
					mode === "panel"
						? {
								mode: "panel",
								agentScope,
								projectAgentsDir: discovery.projectAgentsDir,
								...(panel ? { panel } : {}),
								results: [],
								judge: null,
								notices: [],
								mergedOutput: null,
							}
						: { mode, agentScope, projectAgentsDir: discovery.projectAgentsDir, results };
			const invalid = (text: string, availableNames = available) => ({
				content: [{ type: "text" as const, text: `${text}\nAvailable agents: ${availableNames}` }],
				details: makeDetails(mode)([]),
				isError: true,
			});
			const panelOnly = ["panelists", "judge"].filter((field) => params[field as "panelists" | "judge"] !== undefined);
			if (!hasPanel && panelOnly.length) return invalid(`Parameters ${panelOnly.join(", ")} require panel. Use model for a single child.`);
			// A pre-2026-11-18 caller still reaches the tool with the old array; the schema
			// no longer declares it, so an extra property would otherwise be ignored and
			// the call would silently run the preset's own panelists instead.
			if ((params as Record<string, unknown>).models !== undefined) {
				return invalid("Parameter models is no longer accepted. Pass panelists: [{model, agent?}] with panel, or model for a single child; config presets use the same panelists/judge shape.");
			}
			// `agent` used to be the panel's panelist-agent override. Ignoring it now
			// would run the preset's own panelists instead, which is the same silent
			// fallback the retired `models` array is refused for.
			if (hasPanel && params.agent !== undefined) {
				return invalid('Parameter agent is only valid in single mode; name each panelist\'s agent in panelists: [{agent, model}].');
			}
			if (modeCount !== 1 || (hasPanel && (params.tasks !== undefined || params.chain !== undefined))) return invalid("Invalid parameters. Provide exactly one mode. Use agent + task, tasks, chain, or panel + task. Do not combine panel with tasks/chain or combine legacy modes.");
			if (hasTasks && params.tasks!.length > MAX_PARALLEL_TASKS) return invalid(`Too many parallel tasks (${params.tasks!.length}). Max is ${MAX_PARALLEL_TASKS}.`);
			if (params.model !== undefined && mode !== "single") return invalid(`Parameter model is only valid in single mode; use ${hasPanel ? "panelists for panel" : "per-item model in tasks/chain"}.`);
			if (params.thinking !== undefined && mode !== "single") return invalid(`Parameter thinking is only valid in single mode; use ${hasPanel ? "panelists/judge for panel" : "per-item thinking in tasks/chain"}.`);
			if (hasPanel && !params.task) return invalid("Parameter panel requires task. Use subagent({panel, task}).");

			const agentError = (name: string, field: string, resolved: ResolvedAgent, internal = false): string | undefined => {
				const agent = resolved.agent;
				if (!agent) return `Unknown agent: "${name}" in ${field}.`;
				if (!internal && agent.role === "internal") return `Agent "${name}" in ${field} is internal and cannot be dispatched directly or as a panelist. Use subagent({panel, task}) to reach internal judge metadata.`;
			};
			const usableModels = (ctx.scopedModels ?? []).map(({ model }) => `${model.provider}/${model.id}`).sort();
			const modelError = (model: string, field: string): string | undefined => {
				if (!model.trim()) return `Parameter ${field} must be a nonblank model ID.`;
				if (usableModels.length && !usableModels.includes(model)) return `Unknown or unavailable model "${model}" in ${field}. Usable models: ${usableModels.join(", ")}.`;
			};
			const thinkingError = (thinking: unknown, hasModel: boolean, field: string): string | undefined => {
				if (!isThinkingLevel(thinking)) {
					return `Invalid thinking level ${JSON.stringify(thinking)} in ${field}. Valid values: ${THINKING_LEVELS.join(", ")}.`;
				}
				if (!hasModel) {
					return `Parameter ${field} requires model on the same ${field === "single.thinking" ? "call" : field === "judge.thinking" ? "judge object" : "item"}.`;
				}
			};
			if (hasPanel) {
				const preset = discovery.panels.find((p) => p.name === params.panel);
				if (!preset) {
					const configured = discovery.panels.map((p) => p.name).sort();
					if (configured.length > 0) {
						return invalid(`Unknown panel "${params.panel}". Configured presets: ${configured.join(", ")} (from ${discovery.configPath}).`);
					}
					if (discovery.ignoredPanels.length > 0) {
						if (discovery.ignoredPanels.length === 1 && discovery.ignoredPanels[0].name === "subagent.json") {
							return invalid(
								`No usable panel preset "${params.panel}" in ${discovery.configPath}; configuration was rejected: ${discovery.ignoredPanels[0].reason}`,
							);
						}
						return invalid(
							`No usable panel preset "${params.panel}" in ${discovery.configPath}. Every preset there was ignored: ${discovery.ignoredPanels.map((p) => p.reason).join("; ")}`,
						);
					}
					return invalid(
						`No panel presets are configured. Add a "panels" object to ${discovery.configPath} with a preset name, its "panelists" (1 to 4 entries of {"agent"?: ..., "model": ..., "thinking"?: ...}), and an optional "judge" ({"agent"?: ..., "model"?: ..., "thinking"?: ...} or null; see the subagent extension README).`,
					);
				}
				const rawPanelists: unknown = params.panelists ?? preset.panelists;
				if (!Array.isArray(rawPanelists) || rawPanelists.length === 0 || rawPanelists.length > 4) {
					return invalid("Parameter panelists must contain 1 to 4 entries.");
				}
				// Inline entries collapse silently on a duplicate (agent, model, thinking)
				// tuple, the same way inline model overrides deduplicated before; the
				// effective list is what `details.panel` reports. The original index
				// travels with the entry so an error still names the position the caller
				// wrote.
				const requested: Array<PanelistConfig & { index: number }> = [];
				const seen = new Set<string>();
				for (let i = 0; i < rawPanelists.length; i++) {
					const entry = rawPanelists[i] as Record<string, unknown> | null;
					if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
						return invalid(`Parameter panelists[${i}] must be an object with a model.`);
					}
					if (typeof entry.model !== "string" || !entry.model.trim()) {
						return invalid(`Parameter panelists[${i}].model must be a nonblank model ID.`);
					}
					if (Object.hasOwn(entry, "agent") && (typeof entry.agent !== "string" || !entry.agent.trim())) {
						return invalid(`Parameter panelists[${i}].agent must be a nonblank agent name.`);
					}
					if (Object.hasOwn(entry, "thinking")) {
						const thinkingProblem = thinkingError(entry.thinking, true, `panelists[${i}].thinking`);
						if (thinkingProblem) return invalid(thinkingProblem);
					}
					const agent = typeof entry.agent === "string" ? entry.agent.trim() : "panelist";
					const model = entry.model.trim();
					const thinking = Object.hasOwn(entry, "thinking") ? (entry.thinking as ThinkingLevel) : undefined;
					const key = `${agent}\u0000${model}\u0000${thinking ?? ""}`;
					if (seen.has(key)) continue;
					seen.add(key);
					requested.push({ agent, model, ...(thinking !== undefined ? { thinking } : {}), index: i });
				}
				// Every panelist resolves its own agent, tools, and model: a panel may mix
				// read-only agents, and each child keeps its own resolved tool list.
				resolvedPanelists = [];
				panelTools = [];
				const panelists: PanelistConfig[] = [];
				for (const entry of requested) {
					const field = `panelists[${entry.index}]`;
					const resolved = resolveAgent(ctx.cwd, agentScope, entry.agent, params.cwd, discoveryCache);
					const error = agentError(entry.agent, `${field}.agent`, resolved);
					if (error) return invalid(error, namesOf(resolved.available));
					const agent = resolved.agent!;
					const forbidden = agent.tools?.filter((t) => ["write", "edit", "bash"].includes(t)) ?? [];
					if (!agent.tools?.length) return invalid(`Agent "${entry.agent}" panel tools declaration is missing or empty; default tools include write, edit, bash. Declare read-only tools explicitly.`);
					if (forbidden.length) return invalid(`Agent "${entry.agent}" panel tools contains forbidden tools: ${forbidden.join(", ")}. Declare read-only tools instead.`);
					const modelProblem = modelError(entry.model, `${field}.model`);
					if (modelProblem) return invalid(modelProblem);
					resolvedPanelists.push(resolved);
					panelTools.push(resolveAgentTools(agent.tools.filter((t) => t !== "subagent"), availableTools) ?? []);
					panelists.push({
						agent: entry.agent,
						model: entry.model,
						...(entry.thinking !== undefined ? { thinking: entry.thinking } : {}),
					});
				}
				const selectedJudge = params.judge !== undefined ? params.judge : preset.judge;
				let judge: EffectivePanel["judge"] = null;
				// An omitted judge (`undefined`) inherits the chain; `null` skips the merge.
				if (selectedJudge !== null) {
					const entry = (selectedJudge ?? {}) as Record<string, unknown>;
					if (typeof entry !== "object" || Array.isArray(entry)) {
						return invalid("Parameter judge must be an object with optional agent, model, and thinking, or null.");
					}
					if (Object.hasOwn(entry, "agent") && (typeof entry.agent !== "string" || !entry.agent.trim())) {
						return invalid("Parameter judge.agent must be a nonblank agent name.");
					}
					if (Object.hasOwn(entry, "model") && (typeof entry.model !== "string" || !entry.model.trim())) {
						return invalid("Parameter judge.model must be a nonblank model ID.");
					}
					if (Object.hasOwn(entry, "thinking")) {
						const thinkingProblem = thinkingError(entry.thinking, Object.hasOwn(entry, "model"), "judge.thinking");
						if (thinkingProblem) return invalid(thinkingProblem);
					}
					// An inline judge is merged field by field for `agent`, while `(model, thinking)`
					// are paired: inline `judge: { agent }` preserves preset `judge.model` and
					// `judge.thinking`, whereas setting `model` on a higher layer without
					// `thinking` resets lower-layer `thinking`.
					const presetJudge = preset.judge ?? undefined;
					const judgeAgent = (typeof entry.agent === "string" ? entry.agent.trim() : undefined) ?? presetJudge?.agent ?? "judge";
					// The judge is internal: it resolves from bundled and user scope only, so
					// a project agent can never shadow the bundled judge.
					judgeResolved = resolveAgent(ctx.cwd, "user", judgeAgent, params.cwd, discoveryCache);
					const error = agentError(judgeAgent, "judge.agent", judgeResolved, true);
					if (error) return invalid(error, namesOf(judgeResolved.available));
					if (judgeResolved.agent!.role !== "internal") {
						return invalid(`Agent "${judgeAgent}" in judge.agent is not internal; declare "role: internal" in its frontmatter.`);
					}
					// The override map comes from the resolution's own (user-scope)
					// discovery, not the request's: a judge agent that exists only in the
					// user dir has no entry in a project-scoped discovery.
					const configuredJudge = configuredAgent(judgeResolved.discovery, judgeAgent);
					const inlineModel = typeof entry.model === "string" ? entry.model.trim() : undefined;
					const inlineThinking = Object.hasOwn(entry, "thinking") ? (entry.thinking as ThinkingLevel) : undefined;
					const { configThinking, ...resolvedJudgeSel } = resolveJudgeSelection(
						inlineModel,
						inlineThinking,
						presetJudge,
						configuredJudge,
						settings,
						dispatchDefaults,
					);
					if (resolvedJudgeSel.model !== undefined) {
						const modelProblem = modelError(resolvedJudgeSel.model, "judge.model");
						if (modelProblem) return invalid(modelProblem);
					}
					judgeSelection = resolvedJudgeSel;
					judge = {
						agent: judgeAgent,
						...(configThinking !== undefined ? { thinking: configThinking } : {}),
						...selectionFields(resolvedJudgeSel),
						model: resolvedJudgeSel.model,
					};
				}
				panel = { name: preset.name, panelists, judge };
			} else {
				const requests = hasChain
					? params.chain!
					: hasTasks
						? params.tasks!
						: [{ agent: params.agent!, model: params.model, thinking: params.thinking }];
				const resolvedRequests = hasChain ? resolvedChain : hasTasks ? resolvedTasks : resolvedSingle ? [resolvedSingle] : [];
				for (let i = 0; i < requests.length; i++) {
					const request = requests[i];
					const field = hasChain ? `chain[${i}]` : hasTasks ? `tasks[${i}]` : "single";
					const error =
						agentError(request.agent, `${field}.agent`, resolvedRequests[i]) ??
						(request.model !== undefined ? modelError(request.model, `${field}.model`) : undefined) ??
						(request.thinking !== undefined ? thinkingError(request.thinking, request.model !== undefined, `${field}.thinking`) : undefined);
					if (error) return invalid(error, namesOf(resolvedRequests[i].available));
				}
			}

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				const selected = hasPanel
					? resolvedPanelists
					: hasChain
						? resolvedChain
						: hasTasks
							? resolvedTasks
							: resolvedSingle
								? [resolvedSingle]
								: [];
				const byPath = new Map<string, AgentConfig>();
				for (const resolved of selected) {
					if (resolved.agent?.source === "project") byPath.set(resolved.agent.filePath, resolved.agent);
				}
				// A trusted session project skips the confirmation only for the agents that
				// come from its own `.pi/agents`; an agent discovered from another task's
				// cwd, and every project agent in an untrusted session, still needs
				// explicit approval.
				const trustedProjectDir = ctx.isProjectTrusted() ? realDirectory(discovery.projectAgentsDir) : undefined;
				const projectAgentsRequested = [...byPath.values()].filter(
					(agent) => !trustedProjectDir || realDirectory(path.dirname(agent.filePath)) !== trustedProjectDir,
				);

				if (projectAgentsRequested.length > 0) {
					const sources = projectAgentsRequested.map((agent) => `- ${agent.name}: ${agent.filePath}`).join("\n");
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(mode)([]),
						};
				}
			}

			if (panel) {
				// Panelists are read-only, run with explicit model/thinking/tools, and get a
				// fresh guard snapshot per spawn. Their answers are always kept, whether or
				// not the judge merges them.
				const effective = panel;
				const panelistThinkings = effective.panelists.map((panelist) =>
					resolveThinking(panelist.thinking, true, panelist.model, settings, dispatchDefaults.thinkingLevel),
				);
				const allResults: SingleResult[] = effective.panelists.map((panelist, index) => ({
					agent: panelist.agent,
					agentSource: resolvedPanelists[index].agent!.source,
					task: params.task!,
					status: "pending",
					exitCode: null,
					messages: [],
					stderr: "",
					model: panelist.model,
					...selectionFields(panelistThinkings[index]),
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
				}));
				const judgeAttempts: JudgeAttempt[] = [];
				let currentJudge: PanelJudgeResult | null = null;
				// The judge phase is one unit: from the first attempt until the retry
				// decision is final. Until then every streamed emit keeps notices empty,
				// even while a settled failed attempt is already visible in `judge`.
				let judgePhaseDone = false;

				const toPanelistResult = (result: SingleResult): PanelistResult => {
					const { step: _step, ...rest } = result;
					return {
						...rest,
						model: result.model ?? "unknown",
						output: getFinalOutput(result.messages),
						toolCallSummary: buildToolCallSummary(result.messages),
					};
				};
				const makePanelDetails = (results: SingleResult[], judge: PanelJudgeResult | null = currentJudge): PanelDetails => {
					const panelists = results.map(toPanelistResult);
					const running = results.some(isUnsettled) || (effective.judge !== null && !judgePhaseDone);
					return {
						mode: "panel",
						agentScope,
						projectAgentsDir: discovery.projectAgentsDir,
						panel: effective,
						results: panelists,
						judge,
						notices: buildPanelNotices(effective, panelists, judge, false, running),
						mergedOutput: judge && judgeIsMerged(judge) ? judge.output : null,
					};
				};
				const emit = () =>
					onUpdate?.({
						content: [
							{
								type: "text" as const,
								text: `Panel ${effective.name}: ${allResults.filter((result) => !isUnsettled(result)).length}/${allResults.length} done`,
							},
						],
						details: makePanelDetails(allResults),
					});

				await mapWithConcurrencyLimit(effective.panelists, MAX_CONCURRENCY, async (panelist, index) => {
					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						resolvedPanelists[index],
						availableTools,
						panelist.agent,
						params.task!,
						undefined,
						signal,
						(partial) => {
							const streamed = partial.details?.results[0];
							// A streamed child is still running: only its final result settles the slot.
							if (streamed && isUnsettled(allResults[index])) {
								allResults[index] = streamed;
								emit();
							}
						},
						(partialResults) => makePanelDetails(partialResults),
						guardDispatch,
						{
							...panelistThinkings[index],
							model: panelist.model,
							modelInherited: false,
							tools: panelTools[index],
							timeoutMs: PANEL_CHILD_TIMEOUT_MS,
							onUsage,
						},
					);
					allResults[index] = result;
					emit();
					return result;
				});

				const panelists = allResults.map(toPanelistResult);
				const survivors = panelists.filter((result) => !isFailedResult(result));
				const reviews: PanelReviewInput[] = panelists.map((result) => ({
					model: result.model,
					agent: result.agent,
					thinking: result.thinkingLevel,
					task: params.task!,
					toolCallSummary: result.toolCallSummary,
					status: isFailedResult(result) ? "failed" : "completed",
					output: result.output,
					error: isFailedResult(result) ? failureReason(result) : undefined,
				}));

				let aborted = false;
				let mergedOutput: string | null = null;
				let judge: PanelJudgeResult | null = null;
				// Zero survivors: no judge call, the failures are returned as an error.
				// Judge disabled (`judge: null`): no call, merge-skipped notice.
				if (survivors.length > 0 && effective.judge) {
					const judgeAgent = effective.judge.agent;
					const judgeModel = effective.judge.model;
					// The judge tool set is fixed here, never read from the override agent's
					// declaration, so an override cannot widen it.
					const judgeTools = resolveAgentTools(JUDGE_TOOL_NAMES, availableTools) ?? [];
					const judgeInput = buildPanelJudgeInput(reviews);
					const attemptJudge = async (): Promise<SingleResult> =>
						runSingleAgent(
							ctx.cwd,
							dispatchDefaults,
							judgeResolved!,
							availableTools,
							judgeAgent,
							judgeInput,
							undefined,
							signal,
							(partial) => {
								const streamed = partial.details?.results[0];
								if (!streamed) return;
								currentJudge = buildJudgeResult(
									judgeAgent,
									getFinalOutput(streamed.messages),
									judgeSelection,
									[...judgeAttempts, toJudgeAttempt(streamed)],
								);
								emit();
							},
							(partialResults) => {
								const streamed = partialResults[0];
								const streamedJudge = streamed
									? buildJudgeResult(
											judgeAgent,
											getFinalOutput(streamed.messages),
											judgeSelection,
											[...judgeAttempts, toJudgeAttempt(streamed)],
										)
									: currentJudge;
								return makePanelDetails(allResults, streamedJudge);
							},
							guardDispatch,
							{
								...judgeSelection,
								model: judgeModel ?? null,
								tools: judgeTools,
								timeoutMs: PANEL_CHILD_TIMEOUT_MS,
								promptMode: "verbatim",
								onUsage,
							},
						);

					const first = await attemptJudge();
					judgeAttempts.push(toJudgeAttempt(first));
					currentJudge = buildJudgeResult(judgeAgent, getFinalOutput(first.messages), judgeSelection, judgeAttempts);
					let finalAttempt: SingleResult | null = first;
					// Exactly one retry after an ordinary failure. Timeout and abort are
					// terminal, and an already-aborted signal skips the retry entirely.
					if (judgeAttemptFailed(first) && !first.terminationReason) {
						if (signal?.aborted) {
							aborted = true;
							finalAttempt = null;
						} else {
							emit();
							const second = await attemptJudge();
							judgeAttempts.push(toJudgeAttempt(second));
							currentJudge = buildJudgeResult(judgeAgent, getFinalOutput(second.messages), judgeSelection, judgeAttempts);
							finalAttempt = second;
						}
					}
					if (judgeAttempts.some((attempt) => attempt.terminationReason === "aborted")) aborted = true;
					if (finalAttempt && !judgeAttemptFailed(finalAttempt)) mergedOutput = getFinalOutput(finalAttempt.messages);
					judge = buildJudgeResult(
						judgeAgent,
						finalAttempt ? getFinalOutput(finalAttempt.messages) : "",
						judgeSelection,
						judgeAttempts,
					);
					judgePhaseDone = true;
				}

				const details: PanelDetails = {
					mode: "panel",
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					panel: effective,
					results: panelists,
					judge,
					notices: buildPanelNotices(effective, panelists, judge, aborted, false),
					mergedOutput,
				};
				return {
					content: [{ type: "text" as const, text: formatPanelContent(details) }],
					details,
					isError: survivors.length === 0,
				};
			}

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const stepSelection = resolveDelegateSelection(
						step.model,
						step.thinking,
						resolvedChain[i].agent,
						settings,
						dispatchDefaults,
					);
					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						resolvedChain[i],
						availableTools,
						step.agent,
						taskWithContext,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
						guardDispatch,
						{ ...stepSelection, model: step.model, onUsage },
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [{ type: "text", text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`) }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(getFinalOutput(results[results.length - 1].messages) || "(no output)"),
						},
					],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				const taskSelections = params.tasks.map((t, index) =>
					resolveDelegateSelection(t.model, t.thinking, resolvedTasks[index].agent, settings, dispatchDefaults),
				);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: resolvedTasks[i].agent?.source ?? "unknown",
						task: params.tasks[i].task,
						status: "pending",
						exitCode: null,
						messages: [],
						stderr: "",
						...selectionFields(taskSelections[i]),
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.status === "running").length;
						const pending = allResults.filter((r) => r.status === "pending").length;
						const done = allResults.length - running - pending;
						onUpdate({
							content: [
								{
									type: "text",
									text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
								},
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						resolvedTasks[index],
						availableTools,
						t.agent,
						t.task,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
						guardDispatch,
						{ ...taskSelections[index], model: t.model, onUsage },
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					return `### [${r.agent}] ${statusLabel(r)}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
					isError: results.some(isFailedResult),
				};
			}

			if (params.agent && params.task && resolvedSingle) {
				const singleSelection = resolveDelegateSelection(
					params.model,
					params.thinking,
					resolvedSingle.agent,
					settings,
					dispatchDefaults,
				);
				const result = await runSingleAgent(
					ctx.cwd,
					dispatchDefaults,
					resolvedSingle,
					availableTools,
					params.agent,
					params.task,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
					guardDispatch,
					{ ...singleSelection, model: params.model, onUsage },
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [{ type: "text", text: truncateModelOutput(`Agent ${result.status}: ${errorMsg}`) }],
						details: makeDetails("single")([result]),
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: truncateModelOutput(getFinalOutput(result.messages) || "(no output)") }],
					details: makeDetails("single")([result]),
				};
			}

			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, context) {
			const scopeRaw = args.agentScope;
			const scope: AgentScope = scopeRaw === "user" || scopeRaw === "project" || scopeRaw === "both" ? scopeRaw : "user";
			const ctxObj = context as { cwd?: string; state?: Record<string, unknown> } | undefined;
			const cwd = typeof ctxObj?.cwd === "string" && ctxObj.cwd ? ctxObj.cwd : agentListCwd ?? process.cwd();
			let cache = ctxObj?.state?.subagentDiscoveries as Map<string, AgentDiscoveryResult> | undefined;
			if (!cache) {
				cache = new Map();
				if (ctxObj?.state) ctxObj.state.subagentDiscoveries = cache;
			}
			const settings = pi.getSettings();
			const callCwd = typeof args.cwd === "string" ? args.cwd : undefined;
			const nonBlank = (value: unknown): string | undefined => {
				if (typeof value !== "string") return undefined;
				const trimmed = value.trim();
				return trimmed || undefined;
			};
			const previewText = (value: unknown, max: number, fallback = ""): string => {
				const text = typeof value === "string" ? value : "";
				if (!text) return fallback;
				return text.length > max ? `${text.slice(0, max)}...` : text;
			};
			const delegateLabel = (agentName: unknown, inlineModel: unknown, inlineThinking: unknown, itemCwd: unknown) => {
				const name = nonBlank(agentName);
				const model = nonBlank(inlineModel);
				const thinking = model !== undefined && isThinkingLevel(inlineThinking) ? inlineThinking : undefined;
				const resolved = name
					? resolveAgent(cwd, scope, name, typeof itemCwd === "string" ? itemCwd : undefined, cache)
					: undefined;
				return formatModelLabel(resolveDelegateSelection(model, thinking, resolved?.agent, settings, session));
			};

			if (args.panel !== undefined) {
				const panelName = typeof args.panel === "string" && args.panel ? args.panel : "...";
				const preset =
					typeof args.panel === "string" && args.panel
						? cachedDiscovery(cwd, scope, undefined, cache).discovery.panels.find((p) => p.name === args.panel)
						: undefined;
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `panel ${panelName}`) +
					theme.fg("muted", ` [${scope}]`);
				// shortcut: no (agent, model, thinking) dedupe in the call preview; mirror execute's dedupe if previews diverge
				const rawPanelists: unknown[] = Array.isArray(args.panelists)
					? args.panelists
					: preset?.panelists ?? [];
				const validPanelists = rawPanelists
					.filter(
						(item): item is Record<string, unknown> =>
							typeof item === "object" &&
							item !== null &&
							!Array.isArray(item) &&
							nonBlank((item as Record<string, unknown>).model) !== undefined,
					)
					.slice(0, 4);
				for (const item of validPanelists) {
					const pAgent = nonBlank(item.agent) ?? "panelist";
					const pModel = nonBlank(item.model)!;
					const pThinking = isThinkingLevel(item.thinking) ? item.thinking : undefined;
					const pThinkingRes = resolveThinking(pThinking, true, pModel, settings, session.thinkingLevel);
					const pLabel = formatModelLabel({ model: pModel, ...pThinkingRes });
					text += `\n  ${theme.fg("accent", pAgent)}${theme.fg("muted", ` · ${pLabel}`)}`;
				}
				const selectedJudge = args.judge !== undefined ? args.judge : preset?.judge;
				if (selectedJudge === null) {
					text += `\n  ${theme.fg("muted", "judge: none")}`;
				} else {
					const jEntry =
						selectedJudge && typeof selectedJudge === "object" && !Array.isArray(selectedJudge)
							? (selectedJudge as Record<string, unknown>)
							: {};
					const jAgent = nonBlank(jEntry.agent) ?? preset?.judge?.agent ?? "judge";
					const jConfigured = configuredAgent(
						cachedDiscovery(cwd, "user", callCwd, cache).discovery,
						jAgent,
					);
					const jInlineModel = nonBlank(jEntry.model);
					const jInlineThinking =
						jInlineModel !== undefined && isThinkingLevel(jEntry.thinking) ? jEntry.thinking : undefined;
					const jSel = resolveJudgeSelection(
						jInlineModel,
						jInlineThinking,
						preset?.judge ?? undefined,
						jConfigured,
						settings,
						session,
					);
					text += `\n  ${theme.fg("muted", `judge: ${formatJudgeLabel(jSel)}`)}`;
				}
				text += `\n  ${theme.fg("dim", previewText(args.task, 60, "..."))}`;
				return new Text(text, 0, 0);
			}

			if (Array.isArray(args.chain) && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i] as Record<string, unknown> | undefined;
					const stepAgent = typeof step?.agent === "string" && step.agent ? step.agent : "...";
					const stepTask = typeof step?.task === "string" ? step.task : "";
					// Clean up {previous} placeholder for display
					const preview = previewText(stepTask.replace(/\{previous\}/g, "").trim(), 40);
					const label = delegateLabel(step?.agent, step?.model, step?.thinking, step?.cwd);
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", stepAgent) +
						theme.fg("muted", ` · ${label}`) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (Array.isArray(args.tasks) && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const rawTaskItem of args.tasks.slice(0, 3)) {
					const t = rawTaskItem as Record<string, unknown> | undefined;
					const tAgent = typeof t?.agent === "string" && t.agent ? t.agent : "...";
					const preview = previewText(t?.task, 40);
					const label = delegateLabel(t?.agent, t?.model, t?.thinking, t?.cwd);
					text += `\n  ${theme.fg("accent", tAgent)}${theme.fg("muted", ` · ${label}`)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = typeof args.agent === "string" && args.agent ? args.agent : "...";
			const label = delegateLabel(args.agent, args.model, args.thinking, callCwd);
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`) +
				theme.fg("muted", ` · ${label}`);
			text += `\n  ${theme.fg("dim", previewText(args.task, 60, "..."))}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();
			const modelLabel = (r: SingleResult) => theme.fg("muted", ` · ${formatModelLabel(r)}`);
			const expandHint = () =>
				`${theme.fg("muted", "(")}${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			/** Lifecycle mark: a pending or running child is never rendered as finished. */
			const resultIcon = (child: SingleResult): string => {
				if (isUnsettled(child)) return theme.fg("warning", "⏳");
				if (isFailedResult(child)) return theme.fg("error", "✗");
				return theme.fg("success", "✓");
			};

			/** Failure diagnostics for an expanded child section; stderr stays bounded. */
			const addDiagnostics = (container: Container, child: SingleResult) => {
				if (isFailedResult(child) && child.errorMessage)
					container.addChild(new Text(theme.fg("error", `Error: ${child.errorMessage}`), 0, 0));
				if (child.terminationSignal && child.errorMessage?.trim() !== `Subagent terminated by signal ${child.terminationSignal}`)
					container.addChild(new Text(theme.fg("error", `Signal: ${child.terminationSignal}`), 0, 0));
				if (child.stderr.trim())
					container.addChild(new Text(theme.fg("error", `stderr: ${boundedStderr(child.stderr.trim())}`), 0, 0));
			};

			/**
			 * Collapsed child body: its display items, or a one-line outcome when it has
			 * none (pending, running, failed without text, or empty).
			 */
			const collapsedBody = (child: SingleResult): string => {
				const displayItems = getDisplayItems(child.messages);
				if (displayItems.length > 0) return renderDisplayItems(displayItems, 5);
				if (child.status === "pending") return theme.fg("muted", "(pending...)");
				if (child.status === "running") return theme.fg("muted", "(running...)");
				if (isFailedResult(child)) return theme.fg("error", getFailureSummary(child));
				return theme.fg("muted", "(no output)");
			};

			if (details.mode === "panel") {
				const panel = details.panel;
				const judge = details.judge;
				const modelCount = details.results.length;
				const judgeLabel = formatJudgeLabel(judge ?? panel?.judge);
				const plural = modelCount === 1 ? "" : "s";
				const name = panel?.name ?? "(unknown)";
				const header = `${theme.fg("toolTitle", theme.bold(`Panel ${name}`))}${theme.fg("muted", ` (${modelCount} model${plural}; judge: ${judgeLabel})`)}`;
				const runningCount = details.results.filter((result) => result.status === "running").length;
				const pendingCount = details.results.filter((result) => result.status === "pending").length;
				const running = isPartial || runningCount > 0 || pendingCount > 0;
				const settledCount = modelCount - runningCount - pendingCount;
				const survivorCount = details.results.filter((result) => result.status === "completed").length;
				const merged = details.mergedOutput !== null;
				const noSurvivors = survivorCount === 0 && settledCount === modelCount;
				const statusIcon = running
					? theme.fg("warning", "⏳")
					: merged
						? theme.fg("success", "✓")
						: noSurvivors
							? theme.fg("error", "✗")
							: theme.fg("warning", "◐");

				const labels = panelistLabels(details.results);
				if (!expanded) {
					// Running: derived from details, never from the model-facing content.
					if (running) {
						let text = `${theme.fg("warning", "⏳")} ${header}${theme.fg("accent", ` ${settledCount}/${modelCount} done, ${runningCount} running, ${pendingCount} pending`)}`;
						details.results.forEach((result, index) => {
							text += `\n${resultIcon(result)} ${theme.fg("accent", labels[index])}`;
						});
						if (judge) {
							const attempt = judge.attempts.length > 1 ? theme.fg("dim", ` (attempt ${judge.attempts.length})`) : "";
							text += `\n${theme.fg("warning", "⏳")} ${theme.fg("accent", `judge ${judgeLabel}`)}${theme.fg("dim", " merging…")}${attempt}`;
						}
						return new Text(text, 0, 0);
					}

					// Collapsed finished: the model-facing content reproduced verbatim with only
					// its metadata lines dimmed (header, notices, and the trailing usage block).
					const raw = result.content[0];
					const body = raw?.type === "text" ? raw.text : "(no output)";
					const lines = body.split("\n");
					const dimmed = new Set<number>();
					dimmed.add(0);
					for (let index = 1; index <= details.notices.length && index < lines.length; index++) dimmed.add(index);
					const last = lines.length - 1;
					if (last >= 0 && lines[last].startsWith("Total: ")) {
						dimmed.add(last);
						let index = last - 1;
						if (index >= 0 && lines[index] === "") index--;
						while (index >= 0 && lines[index] !== "") {
							dimmed.add(index);
							index--;
						}
					}
					const styled = lines
						.map((line, index) => (dimmed.has(index) ? theme.fg("dim", line) : line))
						.join("\n");
					return new Text(`${statusIcon} ${styled}\n${expandHint()}`, 0, 0);
				}

				// Expanded (running or finished): one section per panelist, then the judge
				// with every attempt, then the total.
				const container = new Container();
				container.addChild(new Text(`${statusIcon} ${header}`, 0, 0));
				for (const notice of details.notices)
					container.addChild(new Text(theme.fg("dim", `${notice.kind}: ${notice.reason}`), 0, 0));
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", `Task: ${details.results[0]?.task ?? ""}`), 0, 0));
				if (merged) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── merged review ───"), 0, 0));
					container.addChild(new Markdown(details.mergedOutput!.trim(), 0, 0, mdTheme));
				}

				details.results.forEach((result, index) => {
					const unsettled = isUnsettled(result);
					const failed = !unsettled && isFailedResult(result);
					container.addChild(new Spacer(1));
					container.addChild(
						new Text(`${theme.fg("muted", "─── ")}${theme.fg("accent", labels[index])} ${resultIcon(result)}`, 0, 0),
					);
					for (const item of getDisplayItems(result.messages)) {
						if (item.type === "toolCall")
							container.addChild(
								new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)), 0, 0),
							);
					}
					if (failed) addDiagnostics(container, result);
					if (result.output) {
						container.addChild(new Spacer(1));
						if (failed) container.addChild(new Text(theme.fg("dim", "[Incomplete partial answer:]"), 0, 0));
						container.addChild(new Markdown(result.output.trim(), 0, 0, mdTheme));
					}
					// An unsettled panelist has no usage to report yet; "no usage" would be a
					// statement about a run that has not finished.
					if (!unsettled) container.addChild(new Text(theme.fg("dim", usageText(result.usage)), 0, 0));
				});

				if (judge) {
					const attempts = judge.attempts.length;
					const judgeMark = running ? theme.fg("warning", "⏳") : merged ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const attemptLabel = attempts > 1 ? theme.fg("muted", ` (${attempts} attempts)`) : "";
					container.addChild(new Spacer(1));
					container.addChild(
						new Text(
							`${theme.fg("muted", "─── ")}${theme.fg("accent", `judge ${judgeLabel}`)} ${judgeMark}${attemptLabel}`,
							0,
							0,
						),
					);
					for (let index = 0; index < attempts; index++) {
						const attempt = judge.attempts[index];
						if (attempts > 1) container.addChild(new Text(theme.fg("muted", `attempt ${index + 1}`), 0, 0));
						if (isFailedResult(attempt)) container.addChild(new Text(theme.fg("dim", `Error: ${failureReason(attempt)}`), 0, 0));
						for (const item of getDisplayItems(attempt.messages)) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)), 0, 0),
								);
						}
						if (attempt.output) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(attempt.output.trim(), 0, 0, mdTheme));
						}
					}
					container.addChild(new Text(theme.fg("dim", usageText(judge.usage)), 0, 0));
				}

				const totals = aggregateUsage([
					...details.results.map((result) => result.usage),
					...(judge?.attempts ?? []).map((attempt) => attempt.usage),
				]);
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", `Total: ${usageText(totals)}`), 0, 0));
				return container;
			}

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const isRunning = isUnsettled(r);
				const icon = resultIcon(r);
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}${modelLabel(r)}`;
					if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
					else if (isError) header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
					container.addChild(new Text(header, 0, 0));
					addDiagnostics(container, r);
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}${modelLabel(r)}`;
				if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}`;
				else if (isError) text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) {
					// A failed child with no error text still gets its one-line diagnosis
					// instead of the misleading "(no output)".
					text += isError
						? `\n${theme.fg("error", getFailureSummary(r))}`
						: `\n${theme.fg("muted", "(no output)")}`;
				} else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${expandHint()}`;
				}
				const usageStr = formatUsageStats(r.usage);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}


			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.status === "completed").length;
				const hasActive = details.results.some(isUnsettled);
				const icon = hasActive
					? theme.fg("warning", "⏳")
					: successCount === details.results.length
						? theme.fg("success", "✓")
						: theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)}${modelLabel(r)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						addDiagnostics(container, r);

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results.map((r) => r.usage)));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)}${modelLabel(r)} ${rIcon}`;
					text += `\n${collapsedBody(r)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results.map((r) => r.usage)));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${expandHint()}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.status === "running").length;
				const pending = details.results.filter((r) => r.status === "pending").length;
				const successCount = details.results.filter((r) => r.status === "completed").length;
				const failCount = details.results.filter(isFailedResult).length;
				const isRunning = running > 0 || pending > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)}${modelLabel(r)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						addDiagnostics(container, r);

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results.map((r) => r.usage)));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)}${modelLabel(r)} ${rIcon}`;
					text += `\n${collapsedBody(r)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results.map((r) => r.usage)));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				text += `\n${expandHint()}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});
	pi.registerTool({
		name: "subagent_list",
		label: "Subagent List",
		description: [
			"List the discovered subagents with their source, model, and tools.",
			"Spawns nothing and asks for no confirmation.",
			`Project-local agents in ${CONFIG_DIR_NAME}/agents require agentScope: "both".`,
		].join(" "),
		promptSnippet: "List discovered subagents (source, model, tools) without spawning",
		promptGuidelines: [
			"Use subagent_list to discover which agents are available before dispatching a subagent.",
			'Project-local agents require agentScope: "both"; the default scope lists bundled and user agents only.',
		],
		parameters: SubagentListParams,
		outputSchema: SubagentListOutput,
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = sortAgentsByName(discovery.agents);
			const { text: agentLines, remaining } = formatAgentList(agents, SUBAGENT_LIST_MAX_AGENTS);
			const agentEntries = agents.map((a) => ({
				name: a.name,
				role: a.role,
				source: a.source,
				description: a.description,
				model: a.model ?? null,
				thinking: a.thinking ?? null,
				tools: a.tools ?? [],
			}));
			const lines = [
				`subagent_list (agentScope: ${agentScope})`,
				`Agents: ${agents.length}`,
				`Project agents dir: ${discovery.projectAgentsDir ?? "not found"}`,
				agentLines,
			];
			if (remaining > 0) lines.push(`(+${remaining} more)`);
			const panels = discovery.panels.map((p) => ({
				name: p.name,
				panelists: p.panelists.map((panelist) => ({
					agent: panelist.agent,
					model: panelist.model,
					thinking: panelist.thinking ?? null,
				})),
				judge:
					p.judge === null
						? null
						: {
								agent: p.judge?.agent ?? "judge",
								model: p.judge?.model ?? null,
								thinking: p.judge?.thinking ?? null,
							},
				diagnostics: [...p.diagnostics],
			}));
			const ignoredPanels = discovery.ignoredPanels.map((p) => ({ ...p }));
			const appendRawListing = (label: string, entries: Array<{ name: string }>) => {
				const sorted = [...entries].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
				lines.push(`${label}: ${sorted.length ? "" : "[]"}`);
				lines.push(...sorted.slice(0, SUBAGENT_LIST_MAX_AGENTS).map((entry) => JSON.stringify(entry)));
				if (sorted.length > SUBAGENT_LIST_MAX_AGENTS) lines.push(`(+${sorted.length - SUBAGENT_LIST_MAX_AGENTS} more)`);
			};
			appendRawListing("Panels", panels);
			appendRawListing("Ignored panels", ignoredPanels);
			const details: SubagentListDetails = {
				agentScope,
				projectAgentsDir: discovery.projectAgentsDir,
				agents: agentEntries,
				panels,
				ignoredPanels,
			};
			return {
				content: [{ type: "text" as const, text: lines.join("\n") }],
				structuredContent: {
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					agents: agentEntries,
					panels,
					ignoredPanels,
				},
				details,
			};
		},
	});
}
