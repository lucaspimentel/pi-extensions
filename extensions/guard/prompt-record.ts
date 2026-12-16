/**
 * Guard prompt records: one custom session entry per interactive prompt and
 * per refusal (design contract: docs/guard-design.md "Prompt records").
 *
 * Ledger only. A record never authorizes, denies, or changes a decision, and
 * a failed write is swallowed so a transcript problem can never become a
 * permission problem. Assembling the payload is as fallible as appending it,
 * so callers hand over a thunk and both steps run inside one try in
 * `writePromptRecord`. Nothing here awaits, and nothing here reads the
 * runtime.
 *
 * The entry type is versioned by name: a schema change ships as
 * `guard-prompt-v2` rather than reinterpreting records already written into
 * existing sessions.
 */
import { STRUCTURED_ROW_CAP, truncateCommand } from "./prompt-flow.ts";
import { DialogCancelledError } from "./dialogs.ts";
import type { DecisionAction } from "./policy/bash-eval.ts";
import { classificationName } from "./policy/rules.ts";
import type { ShellCommandAnalysis } from "./policy/shellast.ts";
import type { GuardCall } from "./policy/state.ts";

/** Thrown when a dialog or policy check becomes stale across a policy/cwd transition. */
export class RuntimeNotReadyError extends Error {}

/** Session entry type of one prompt or refusal record. */
export const GUARD_PROMPT_CUSTOM_TYPE = "guard-prompt-v2";

/** The pre-dialog decision action the record was taken from. */
export type PromptAction = "allow" | "prompt" | "deny";

/**
 * What happened. Dialog answers reuse the prompt-flow outcome names
 * (prompt-flow.ts) so the record and the flow cannot drift: `deny-once` is any
 * outcome where the user denied the current call, `save-deny` keeps its own
 * name because it also wrote rules. The refusal kinds cover every way a call
 * is refused without an answer, and `deny` is reserved for a policy deny (a
 * rule, a profile cell, or a header-level block), never a user denial.
 */
export type PromptOutcome =
	| "allow-once"
	| "save-allow"
	| "session-allow"
	| "switch-profile"
	| "save-deny"
	| "deny-once"
	| "grant-session"
	| "save-root"
	| "no-grant"
	| "deny"
	| "headless-deny"
	| "expired"
	| "refused-rules"
	| "cancelled"
	| "error";

/** Config destination named by an outcome that wrote or granted something. */
export type PromptScope = "project" | "user" | "session";

/** The per-call fields every record carries; captured before any dialog. */
export interface PromptRecordBase {
	tool: string;
	class: string;
	kind: string;
	/** Omitted only when no decision was reached (an abort or a dead runtime). */
	action?: PromptAction;
	/** Guard's canonical per-step subjects, capped at PROMPT_RECORD_SUBJECT_LIMIT. */
	subjects: string[];
	/**
	 * The text the dialog showed: the command, or the path, capped by the
	 * shared window. For a structured call it is the approval title built for
	 * the dialog (or, for a deny or headless refusal, the one that would have
	 * been built): shortened paths, not escaped, bounded to
	 * PROMPT_RECORD_DISPLAY_LINES lines of the shared window each.
	 */
	display: string;
	/** Structured calls only: every effect, exact and absolute, never row-capped. */
	effects?: PromptRecordEffect[];
	reason: string;
	profile: string;
	fromCodemode: boolean;
	toolCallId: string;
}

/** One effect of a structured call, kept as the exact text guard matched. */
export interface PromptRecordEffect {
	kind: string;
	path?: string;
	subject: string;
}

/** The permanent payload of one `guard-prompt-v2` entry. */
export interface PromptRecord extends PromptRecordBase {
	outcome: PromptOutcome;
	/** Omitted when no dialog opened; the whole lease, never the classifier. */
	dialogMs?: number;
	rules?: string[];
	scope?: PromptScope;
	root?: string;
	switchedTo?: string;
}

/** Outcome-specific additions, all optional. */
export interface PromptRecordDetails {
	dialogMs?: number;
	rules?: readonly string[];
	scope?: PromptScope;
	root?: string;
	switchedTo?: string;
	/** Replaces the base reason (used by refusals, whose cause is the error). */
	reason?: string;
}

/**
 * Cap one ledger string: the same head+tail window the dialogs display with.
 * Used for `display` (a command or a path), `rules`, and `root`.
 */
export function promptRecordText(text: string): string {
	return truncateCommand(text);
}

/**
 * Per-subject bound for ledger subjects. Much larger than the dialog window on
 * purpose: a subject is guard's canonical text, not something a dialog showed,
 * and it is the field the ledger's own analysis reads (two records of the same
 * command shape differ past the dialog's cut). The bound only stops a
 * pathological command from writing an arbitrary amount of text into the
 * session file, and truncation above it still uses the shared window.
 */
export const PROMPT_RECORD_SUBJECT_LIMIT = 4000;

/** Line bound for a structured `display` in `guard-prompt-v2` records (full `effects` and `reason` remain in their own fields). */
export const PROMPT_RECORD_DISPLAY_LINES = STRUCTURED_ROW_CAP + 3;

/**
 * Cap a multi-line display text: keep the first PROMPT_RECORD_DISPLAY_LINES
 * lines, each in the shared window. A raw line break in an unescaped summary
 * or path can push a structured title past this bound, so this cut is
 * load-bearing.
 */
export function promptRecordLines(text: string): string {
	return text.split("\n").slice(0, PROMPT_RECORD_DISPLAY_LINES).map((line) => truncateCommand(line)).join("\n");
}

/** Cap one ledger subject: exact canonical text, windowed only past the bound. */
export function promptRecordSubject(text: string): string {
	return truncateCommand(text, PROMPT_RECORD_SUBJECT_LIMIT);
}

/** Normalize a decision action: an unresolved "classify" is a prompt. */
export function promptActionFor(action: DecisionAction): PromptAction {
	if (action === "allow") return "allow";
	if (action === "deny") return "deny";
	return "prompt";
}

/** The capped display text for one call: the command, path, URL, or remote name. */
export function promptCallText(call: GuardCall): string {
	if (call.kind === "host-shell") return promptRecordText(call.command);
	if (call.kind === "local-read" || call.kind === "local-write") return promptRecordText(call.path ?? "");
	if (call.kind === "web-fetch") return promptRecordText(call.url);
	if (call.kind === "remote-read" || call.kind === "remote-write") return promptRecordText(classificationName(call.tool, call.input));
	return "";
}

/**
 * Guard's canonical per-step subjects for a host-shell call: the analysis's
 * per-call subjects, which are the strings the dialog's steps and the rule
 * prefills are built from, falling back to the raw spelling. No analysis (a
 * call that never ran, or a failure before one was built) yields none, and the
 * caller still has `display`.
 */
export function hostShellSubjects(analysis: ShellCommandAnalysis | null): string[] {
	return analysis?.calls.map((call) => call.subject ?? call.rawSubject) ?? [];
}

/**
 * The subjects for one call: guard's canonical shell subjects, the bare path
 * of a local read/write, the URL for web_fetch, or the classification name for remote calls.
 */
export function promptCallSubjects(call: GuardCall, analysis: ShellCommandAnalysis | null): string[] {
	if (call.kind === "local-read" || call.kind === "local-write") return call.path ? [call.path] : [];
	if (call.kind === "web-fetch") return call.url ? [call.url] : [];
	if (call.kind === "remote-read" || call.kind === "remote-write") return [classificationName(call.tool, call.input)];
	return hostShellSubjects(analysis);
}

export function buildPromptRecord(base: PromptRecordBase, outcome: PromptOutcome, details: PromptRecordDetails = {}): PromptRecord {
	const record: PromptRecord = {
		tool: base.tool,
		class: base.class,
		kind: base.kind,
		outcome,
		subjects: base.subjects.map(promptRecordSubject),
		display: base.kind === "structured" ? promptRecordLines(base.display) : promptRecordText(base.display),
		reason: details.reason ?? base.reason,
		profile: base.profile,
		fromCodemode: base.fromCodemode,
		toolCallId: base.toolCallId,
	};
	if (base.action !== undefined) record.action = base.action;
	if (base.effects !== undefined) {
		record.effects = base.effects.map((effect) => ({
			kind: effect.kind,
			...(effect.path !== undefined ? { path: promptRecordSubject(effect.path) } : {}),
			subject: promptRecordSubject(effect.subject),
		}));
	}
	if (details.dialogMs !== undefined) record.dialogMs = Math.max(0, Math.round(details.dialogMs));
	if (details.rules && details.rules.length) record.rules = details.rules.map(promptRecordText);
	if (details.scope !== undefined) record.scope = details.scope;
	if (details.root !== undefined) record.root = promptRecordText(details.root);
	if (details.switchedTo !== undefined) record.switchedTo = details.switchedTo;
	return record;
}

/**
 * A refusal that carries its own record outcome, so a recording catch never
 * matches on prose. `outcome === null` means the refusal was already recorded
 * (an answer entry exists for this call), so a catch must not record again.
 *
 * `name` is deliberately left as the inherited "Error": several call sites
 * interpolate `String(err)` into user-visible reasons, and those strings must
 * not change.
 */
export class PromptRefusalError extends Error {
	readonly outcome: PromptOutcome | null;
	/**
	 * The fields the recording catch should use, set by a throw site that had
	 * the decision at hand (so its action and reason survive). Absent for a
	 * refusal raised before any decision; the catch then supplies its own.
	 */
	base?: () => PromptRecordBase;
	constructor(outcome: PromptOutcome | null, message: string) {
		super(message);
		this.outcome = outcome;
	}
}

/** A refusal that still needs a record. */
export function promptRefusal(outcome: PromptOutcome, message: string, base?: () => PromptRecordBase): PromptRefusalError {
	const error = new PromptRefusalError(outcome, message);
	if (base) error.base = base;
	return error;
}

/** A refusal whose entry was already written (the answer entry of this call). */
export function recordedRefusal(message: string): PromptRefusalError {
	return new PromptRefusalError(null, message);
}

/**
 * The outcome to record for an error thrown out of a prompt surface, or null
 * when the error was already recorded. Guard's own refusals carry the outcome;
 * every failure guard does not throw itself is typed by the module that raises
 * it (the gate's `DialogCancelledError`, the runtime's `RuntimeNotReadyError`)
 * or by the SDK (`AbortError`), so nothing here reads a message: a plain error
 * is an error however it is worded.
 */
export function refusalOutcomeFor(error: unknown): PromptOutcome | null {
	if (error instanceof PromptRefusalError) return error.outcome;
	if (error instanceof DialogCancelledError || (error instanceof Error && error.name === "AbortError")) return "cancelled";
	if (error instanceof RuntimeNotReadyError) return "expired";
	return "error";
}

/**
 * The reason text for a failed prompt flow: guard's own refusals read as the
 * message alone (their class is an implementation detail), anything else keeps
 * the full String(err) rendering the rest of guard reports.
 */
export function refusalReason(error: unknown): string {
	return error instanceof PromptRefusalError ? error.message : String(error);
}

/**
 * Best effort: build and append inside one try. Returns false when either step
 * failed, and the caller decides what (if anything) to say about it.
 */
export function writePromptRecord(build: () => PromptRecord, appendEntry: (customType: string, data: PromptRecord) => void): boolean {
	try {
		appendEntry(GUARD_PROMPT_CUSTOM_TYPE, build());
		return true;
	} catch {
		return false;
	}
}

export interface PromptSummaryGroup {
	tool: string;
	outcome: PromptOutcome;
	count: number;
	subjects: string[];
	reasons: string[];
}

export interface PromptSummary {
	total: number;
	byOutcome: Partial<Record<PromptOutcome, number>>;
	byTool: Record<string, number>;
	groups: PromptSummaryGroup[];
	totalDialogMs: number;
}

/** Extract valid `guard-prompt-v2` records from session branch entries. */
export function extractPromptRecords(entries: readonly unknown[]): PromptRecord[] {
	const out: PromptRecord[] = [];
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const rec = entry as { type?: unknown; customType?: unknown; data?: unknown };
		if (rec.type !== undefined && rec.type !== "custom") continue;
		if (rec.customType !== GUARD_PROMPT_CUSTOM_TYPE) continue;
		if (typeof rec.data !== "object" || rec.data === null) continue;
		const data = rec.data as Partial<PromptRecord>;
		if (typeof data.tool !== "string" || typeof data.outcome !== "string") continue;
		out.push({
			...(data as PromptRecord),
			subjects: Array.isArray(data.subjects) ? data.subjects : [],
		});
	}
	return out;
}

/** Aggregate prompt records by outcome, tool, and (tool, outcome) group. */
export function summarizePromptRecords(records: readonly PromptRecord[]): PromptSummary {
	const byOutcome: Partial<Record<PromptOutcome, number>> = {};
	const byTool: Record<string, number> = {};
	const groupMap = new Map<string, PromptSummaryGroup>();
	let totalDialogMs = 0;

	for (const record of records) {
		byOutcome[record.outcome] = (byOutcome[record.outcome] ?? 0) + 1;
		byTool[record.tool] = (byTool[record.tool] ?? 0) + 1;
		if (typeof record.dialogMs === "number" && Number.isFinite(record.dialogMs)) {
			totalDialogMs += Math.max(0, record.dialogMs);
		}
		const key = `${record.tool}\0${record.outcome}`;
		let group = groupMap.get(key);
		if (!group) {
			group = { tool: record.tool, outcome: record.outcome, count: 0, subjects: [], reasons: [] };
			groupMap.set(key, group);
		}
		group.count++;
		if (Array.isArray(record.subjects)) {
			for (const subject of record.subjects) {
				if (typeof subject === "string" && subject && !group.subjects.includes(subject)) group.subjects.push(subject);
			}
		}
		if (record.reason && !group.reasons.includes(record.reason)) group.reasons.push(record.reason);
	}

	const groups = [...groupMap.values()].sort((a, b) => (
		b.count - a.count || a.tool.localeCompare(b.tool) || a.outcome.localeCompare(b.outcome)
	));

	return {
		total: records.length,
		byOutcome,
		byTool,
		groups,
		totalDialogMs,
	};
}

/** Format a PromptSummary into a human-readable multi-line report. */
export function formatPromptSummary(summary: PromptSummary): string {
	if (summary.total === 0) return "guard: no prompt records in this session.";
	const outcomes = Object.entries(summary.byOutcome)
		.sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0) || a[0].localeCompare(b[0]))
		.map(([k, v]) => `${k}=${v}`)
		.join(", ");
	const tools = Object.entries(summary.byTool)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([k, v]) => `${k}=${v}`)
		.join(", ");
	const lines = [
		`guard: ${summary.total} prompt record(s) (${summary.totalDialogMs}ms total dialog time)`,
		`outcomes: ${outcomes}`,
		`tools: ${tools}`,
	];
	for (const group of summary.groups.slice(0, 10)) {
		const sample = group.subjects[0] ?? group.reasons[0] ?? "";
		const suffix = sample ? `: ${promptRecordText(sample)}` : "";
		lines.push(`  ${group.tool} [${group.outcome}] x${group.count}${suffix}`);
	}
	if (summary.groups.length > 10) {
		lines.push(`  ... ${summary.groups.length - 10} more group(s)`);
	}
	return lines.join("\n");
}
