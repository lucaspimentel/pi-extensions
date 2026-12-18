/**
 * Authority-free orchestration for the guard save/deny/compound prompt flows
 * (design contract: docs/guard-design.md "Save, deny, and compound prompts").
 *
 * Everything here is UI only: stage sequencing, editor/validation loops,
 * and steering collection over INJECTED stage functions and validators. Prompt flows never write configuration, change policy, send
 * steering, execute tools, create approval epochs, or touch the runtime.
 * Callers (index.ts) own persistence, transitions, and the steering handoff,
 * and revalidate the returned outcomes at the final commit barrier.
 *
 * Typed outcomes distinguish explicit user denial, initial-selector
 * cancellation, ordinary save cancellation, once approval, reviewed
 * persistent saves, reviewed memory-only session grants, root
 * grant/no-grant. Owner invalidation never appears here: it propagates as a
 * thrown error through the dialog signal, never as an ordinary cancellation
 * result.
 */

import { isAbsolute, relative, sep } from "node:path";
import type { ConfigScope } from "./policy/config.ts";
import { notExactShellRules, notExactStructuredRules, type AllowSavePlan, type StructuredParseResult, type SuggestedPatch } from "./policy/save.ts";
import type { ToolRule } from "./policy/rules.ts";
import type { Decision, HostShellExplanation } from "./policy/bash-eval.ts";
import type { Profile } from "./policy/profiles.ts";
import type { StructuredCall, StructuredEffect } from "./policy/structured.ts";
import { displayPath } from "../shared/display-path.ts";
import type { GuardPickerStep } from "./ask-components.ts";

/** Injected UI surface. Every method takes the stage's dialog signal. */
export interface PromptFlowIO {
	select(title: string, options: string[], signal: AbortSignal): Promise<string | undefined>;
	/**
	 * Owned editor stage; omitted when the host lacks the capabilities. The
	 * optional noteFor callback supplies a live advisory line for the current
	 * editor text; it is display-only and the stage may drop it.
	 */
	editor?(title: string, prefill: string, signal: AbortSignal, noteFor?: (text: string) => string | undefined): Promise<string | undefined>;
	/** Owned checkbox picker stage; omitted when the host lacks the capabilities. */
	picker?(title: string, steps: readonly GuardPickerStep[], signal: AbortSignal, options?: { preselectedOccurrenceIds?: readonly number[]; requireSelection?: boolean }): Promise<number[] | undefined>;
	/** Signal-aware native text input (steering; capability-limited fallback). */
	inputText(title: string, signal: AbortSignal): Promise<string | undefined>;
	notify(message: string, level?: "info" | "warning"): void;
}

export type SteeringText = string | undefined;

export type ExecutionFlowOutcome =
	| { kind: "allow-once" }
	| { kind: "allow-burst" }
	| { kind: "deny-once"; explicit: boolean; steering: SteeringText }
	| { kind: "save-allow"; scope: ConfigScope; planKind: "whole-call" | "per-step"; rules: string[]; selectedOccurrenceIds: readonly number[]; patch: SuggestedPatch }
	| { kind: "session-allow"; planKind: "whole-call" | "per-step"; rules: string[]; selectedOccurrenceIds: readonly number[] }
	| { kind: "session-allow-exact" }
	| { kind: "save-deny"; scope: ConfigScope; rules: string[]; patch: SuggestedPatch; steering: SteeringText }
	| { kind: "switch-profile"; profile: Profile };

/** The approval-dialog label for coalescing queued identical prompts. */
export function allowAllQueuedLabel(count: number): string {
	return `Allow all ${count} queued`;
}

/** The approval-dialog label for a computed profile switch (this session only). */
export function switchProfileLabel(profile: Profile): string {
	return `Switch to ${profile} (this session only)`;
}

export type ReadFlowOutcome =
	| { kind: "allow-once" }
	| { kind: "allow-burst" }
	| { kind: "grant-session" }
	| { kind: "save-root"; scope: ConfigScope; root: string }
	| { kind: "deny"; steering: SteeringText }
	| { kind: "no-grant" };

/** The destination description for one scope (exact file path). */
export type DestinationFor = (scope: ConfigScope) => string;

/** Editor/validation loop result: either validated rules or an ordinary cancellation. */
type EditorLoopResult<T = undefined> = { kind: "ok"; rules: string[]; text: string; parsed: T } | { kind: "cancelled" };

const ALLOW_EDITOR_CONSEQUENCE = "Submitting saves and applies immediately; esc or empty returns to the menu.";
const SESSION_EDITOR_CONSEQUENCE = "Submitting grants for this session and applies immediately; esc or empty returns to the menu.";
const DENY_EDITOR_CONSEQUENCE = "Submitting saves the deny rule and denies this call; esc or empty returns to the menu.";
const ROOT_EDITOR_CONSEQUENCE = "Submitting saves the read root immediately; esc or empty returns to the menu.";

/**
 * The non-blocking advisory line for a rule set, or undefined when every rule
 * is the exact rendering of one of the reference subjects. Neutral wording on
 * purpose: a hand-edited rule may be narrower or wider than the subject, so
 * the note never claims proven broadening. Display-only.
 */
function notExactNoteFor(text: string, references: readonly string[]): string | undefined {
	const count = notExactShellRules(text, references).length;
	if (count === 0) return undefined;
	return count === 1
		? "Note: this rule is not limited to the exact command shown; it may match other commands and combinations."
		: `Note: ${count} of these rules are not limited to the exact command shown; they may match other commands and combinations.`;
}

/** Display names for the tools guard prompts for (OwnedExecutors plus pwsh routing). */
const TOOL_LABELS: Record<string, string> = { bash: "Bash", pwsh: "Pwsh" };

/**
 * The display budget for command text, in characters INCLUDING the marker that
 * stands in for hidden text. A head-only cut was misleading: everything past
 * the cut (the flags a command ends with, a loop's body and `done`) was
 * invisible, while the prompt still called itself the full command. The budget
 * stays close to the old 200 because the approval title shares the action
 * menu's row budget (ask-components.ts): every extra wrapped title line eats
 * into the row count before the stage blocks into its esc-only fallback.
 */
export const COMMAND_TRUNCATE_BUDGET = 300;

/** A display string and whether it was shortened. */
export interface TruncatedText {
	text: string;
	truncated: boolean;
}

/**
 * A command block's label and text, derived from one truncation. The label
 * already reports truncation, so no flag is repeated here to disagree with it.
 */
export interface LabeledCommand {
	label: string;
	text: string;
}

/** The marker standing in for hidden text; its own length is budgeted. */
function hiddenMarker(hidden: number): string {
	return `... (+${hidden} more chars) ...`;
}

const WHITESPACE = /\s/;

/**
 * Move a head boundary outward (backward) to the nearest whitespace so no
 * token is split, keeping the whitespace in the head. Three fallbacks keep the
 * arithmetic boundary instead: no whitespace is reachable, reaching one would
 * spend most of the head (a single token longer than half the head is not
 * worth showing a token-boundary fragment for), or the snapped head would be
 * empty or whitespace-only.
 */
function snapHeadEnd(text: string, nominalEnd: number): number {
	if (nominalEnd <= 0 || nominalEnd >= text.length) return nominalEnd;
	// A whitespace on either side of the cut already means no token straddles it.
	if (WHITESPACE.test(text[nominalEnd - 1]) || WHITESPACE.test(text[nominalEnd])) return nominalEnd;
	const lowestIndex = Math.floor(nominalEnd / 2);
	for (let i = nominalEnd - 2; i >= lowestIndex; i--) {
		if (!WHITESPACE.test(text[i])) continue;
		const candidate = i + 1;
		return text.slice(0, candidate).trim().length > 0 ? candidate : nominalEnd;
	}
	return nominalEnd;
}

/**
 * Move a tail boundary outward (forward) to the nearest whitespace, keeping
 * that whitespace as the separator after the marker. Same three fallbacks as
 * the head, mirrored: the arithmetic boundary when the whitespace is further
 * than half the tail away, when it is unreachable, or when the snapped tail
 * would be whitespace-only.
 */
function snapTailStart(text: string, nominalStart: number): number {
	if (nominalStart <= 0 || nominalStart >= text.length) return nominalStart;
	if (WHITESPACE.test(text[nominalStart]) || WHITESPACE.test(text[nominalStart - 1])) return nominalStart;
	const highestIndex = nominalStart + Math.floor((text.length - nominalStart) / 2);
	for (let i = nominalStart + 1; i <= highestIndex; i++) {
		if (!WHITESPACE.test(text[i])) continue;
		return text.slice(i).trim().length > 0 ? i : nominalStart;
	}
	return nominalStart;
}

/**
 * Truncate display text to a head+tail window: the first and last halves of
 * the budget, cut at whitespace where possible, with a marker reporting the
 * exact number of hidden characters between them. Text within the budget is
 * returned verbatim. The window is over raw characters including newlines, so
 * a multi-line command keeps its shape and a loop's `done` stays visible.
 * `budget` must be comfortably larger than the marker itself. One case is left
 * as it is rather than special-cased: a region that is entirely whitespace
 * (a command padded with hundreds of spaces, say) is still displayed, and the
 * marker still reports the exact hidden count.
 */
export function truncateWindow(text: string, budget: number = COMMAND_TRUNCATE_BUDGET): TruncatedText {
	if (text.length <= budget) return { text, truncated: false };
	// The marker's own length depends on the digit count of the hidden length,
	// which depends on the marker's length: converge before splitting so a
	// hidden count crossing a digit boundary cannot overshoot the budget.
	let markerLength = hiddenMarker(text.length - budget).length;
	for (let i = 0; i < 4; i++) {
		const available = Math.max(0, budget - markerLength);
		const next = hiddenMarker(text.length - available).length;
		if (next === markerLength) break;
		markerLength = next;
	}
	const available = Math.max(0, budget - markerLength);
	const nominalHeadEnd = Math.ceil(available / 2);
	const nominalTailStart = text.length - (available - nominalHeadEnd);
	const headEnd = snapHeadEnd(text, nominalHeadEnd);
	const tailStart = snapTailStart(text, nominalTailStart);
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	return { text: `${head}${hiddenMarker(tailStart - headEnd)}${tail}`, truncated: true };
}

/**
 * Truncate display text to the head+tail window. Also the cap for prompt
 * records (prompt-record.ts), so the ledger shows exactly what the dialog
 * showed (subjects keep their own, much larger bound).
 */
export function truncateCommand(text: string, budget: number = COMMAND_TRUNCATE_BUDGET): string {
	return truncateWindow(text, budget).text;
}

/**
 * One command block: its label and text from a single truncation, so the label
 * can never claim more than the text shows. The label distinguishes a shell
 * command from a non-shell executor's code and reports truncation, which is
 * why it is not a literal at the call sites.
 */
export function formatCommandBlock(text: string, kind: "command" | "code" = "command"): LabeledCommand {
	const window = truncateWindow(text);
	const base = kind === "code" ? "Code" : "Full command";
	return { label: window.truncated ? `${base} (truncated):` : `${base}:`, text: window.text };
}

/** Structured approval dialog budget: rendered effect rows before the overflow line. */
export const STRUCTURED_ROW_CAP = 5;

/**
 * The characters a dialog line may not contain literally: control characters
 * (\p{Cc}: C0 incl. CR/LF/TAB/ESC, DEL, C1), format controls (\p{Cf}: bidi
 * controls incl. U+061C, zero-width spaces, BOM, soft hyphen), line and
 * paragraph separators (\p{Zl}, \p{Zp}), and unpaired surrogates. A branch name
 * or path carrying one of these could paint an option line or spoof text such
 * as `.e\u200Bnv` as `.env`. Under `/u`, valid surrogate pairs are single code
 * points outside this class and pass through intact.
 */
const DISPLAY_ESCAPE_RE = /(\\*)(u\{|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uD800-\uDFFF])/gu;

/**
 * Neutralize the characters above by rendering them as visible `\u{<hex>}`
 * text. The escape is injective, which is why a run of backslashes in front of
 * an escaped character (or of a literal `u{`) is doubled too: without that,
 * `\` followed by a real ESC and the literal text `\u{1b}` would render
 * identically, and the second could impersonate the first. Ordinary
 * backslashes are untouched, so a Windows path such as `C:\Users` stays
 * readable.
 */
export function sanitizeDisplayText(text: string): string {
	return text.replace(DISPLAY_ESCAPE_RE, (_match, backslashes: string, found: string) => {
		const doubled = backslashes + backslashes;
		if (found === "u{") return `${doubled}u{`;
		return `${doubled}\\u{${(found.codePointAt(0) ?? 0).toString(16)}}`;
	});
}

/** One dialog line: sanitized, then windowed to the shared budget. */
function displayLine(line: string): string {
	return truncateCommand(sanitizeDisplayText(line));
}

/** What a structured approval title is built from. */
export interface StructuredTitleInput {
	tool: string;
	headline: string;
	call: StructuredCall;
	cwd: string;
}

function isCleanDisplayText(text: string): boolean {
	return sanitizeDisplayText(text) === text;
}

/**
 * `text` occurs in `summary` as a whole space-delimited run, so `/a` never
 * matches inside `/a.bak` and a path with spaces still matches.
 */
function namesWhole(summary: string, text: string): boolean {
	return text.length > 0 && ` ${summary} `.includes(` ${text} `);
}

function namesPath(summary: string, path: string, cwd: string): boolean {
	return namesWhole(summary, path) || namesWhole(summary, displayPath(path, cwd));
}

function relativeInside(base: string, target: string): string | undefined {
	const rel = relative(base, target);
	if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel)) {
		return undefined;
	}
	return rel;
}

function verifiedDirectory(call: StructuredCall): string | undefined {
	if (call.directory === undefined || !isCleanDisplayText(call.directory)) return undefined;
	return call.effects.some((effect) => effect.kind !== "remote-write" && effect.path === call.directory)
		? call.directory
		: undefined;
}

function localAnchor(call: StructuredCall, cwd: string, activeDirectory: string | undefined): string | undefined {
	if (activeDirectory !== undefined) return activeDirectory;
	const covered = new Set<string>();
	for (const effect of call.effects) {
		if (effect.kind === "remote-write") continue;
		if (isCleanDisplayText(effect.path) && namesPath(call.summary, effect.path, cwd)) {
			covered.add(effect.path);
		}
	}
	return covered.size === 1 ? [...covered][0] : undefined;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesRemoteToken(summary: string, token: string): boolean {
	if (!token) return false;
	const re = new RegExp(`(?<![A-Za-z0-9_./#-])` + escapeRegExp(token) + `(?![A-Za-z0-9_./#-])`, "i");
	return re.test(summary);
}

function remoteSubjectTokens(subject: string, activeDirectory: string | undefined): string[] | null {
	const firstColon = subject.indexOf(":");
	if (firstColon === -1) return null;
	let rest = subject.slice(firstColon + 1);
	if (activeDirectory !== undefined && rest.startsWith(`${activeDirectory}:`)) {
		rest = rest.slice(activeDirectory.length + 1);
	}
	const rawSegments = rest.split(":").filter((segment) => segment.length > 0);
	if (rawSegments.length === 0) return null;
	const tokens: string[] = [];
	for (const segment of rawSegments) {
		if (segment.includes("->")) {
			for (const part of segment.split("->")) {
				if (part.length > 0) tokens.push(part);
			}
			continue;
		}
		const runMatch = /^(.+)#run-(\d+)$/.exec(segment);
		if (runMatch) {
			tokens.push(runMatch[1], `run ${runMatch[2]}`);
			continue;
		}
		tokens.push(segment);
	}
	return tokens.length > 0 ? tokens : null;
}

function effectCovered(
	effect: StructuredEffect,
	call: StructuredCall,
	cwd: string,
	activeDirectory: string | undefined,
	anchor: string | undefined,
): boolean {
	if (effect.kind === "remote-write") {
		if (!isCleanDisplayText(effect.subject)) return false;
		if (namesWhole(call.summary, effect.subject)) return true;
		const tokens = remoteSubjectTokens(effect.subject, activeDirectory);
		return tokens !== null && tokens.every((token) => matchesRemoteToken(call.summary, token));
	}
	if (effect.kind === "local-exec") {
		if (!isCleanDisplayText(effect.subject) || !isCleanDisplayText(effect.path)) return false;
		return namesWhole(call.summary, effect.subject)
			&& (namesPath(call.summary, effect.path, cwd) || (activeDirectory !== undefined && effect.path === activeDirectory));
	}
	if (!isCleanDisplayText(effect.path)) return false;
	if (namesPath(call.summary, effect.path, cwd)) return true;
	if (activeDirectory !== undefined && effect.path === activeDirectory) return true;
	if (anchor !== undefined) {
		const rel = relativeInside(anchor, effect.path);
		if (rel !== undefined && namesWhole(call.summary, rel)) return true;
	}
	return false;
}

function uncoveredEffects(
	call: StructuredCall,
	cwd: string,
	activeDirectory: string | undefined,
): readonly StructuredEffect[] {
	if (call.summaryCoversEffects !== true) return call.effects;
	if (!isCleanDisplayText(call.summary) || `  ${call.summary}`.length > COMMAND_TRUNCATE_BUDGET) return call.effects;
	const anchor = localAnchor(call, cwd, activeDirectory);
	return call.effects.filter((effect) => !effectCovered(effect, call, cwd, activeDirectory, anchor));
}

function formatEffectPath(effectPath: string, cwd: string, activeDirectory: string | undefined): string {
	if (activeDirectory !== undefined) {
		const rel = relativeInside(activeDirectory, effectPath);
		if (rel !== undefined) return rel;
	}
	return displayPath(effectPath, cwd);
}

/** Generic default approval reasons omitted from the `Why:` footer. */
const GENERIC_APPROVAL_REASONS = new Set([
	"requires approval",
	"bash requires approval",
	"exec requires approval",
	"remote-write requires approval",
	"unallowlisted web_fetch",
]);

/**
 * The title lines before display formatting: a uniform `Allow <tool>?` header
 * with the indented `summary`, uncovered effect rows (when not verified as
 * covered by `summary` / `Directory:`), and a grouped `Directory:` / `Why:`
 * footer. Paths are shortened relative to `activeDirectory` or `cwd` / home;
 * subjects stay exact. Every effect kind costs one row up to `STRUCTURED_ROW_CAP`.
 */
function structuredTitleLines(input: StructuredTitleInput): string[] {
	const { tool, headline, call, cwd } = input;
	const activeDirectory = verifiedDirectory(call);
	const lines = [`Allow ${tool}?`, `  ${call.summary}`];
	const uncovered = uncoveredEffects(call, cwd, activeDirectory);
	const shown = Math.min(uncovered.length, STRUCTURED_ROW_CAP);
	for (let i = 0; i < shown; i++) {
		const effect = uncovered[i];
		if (effect.kind === "remote-write") {
			lines.push(`  ${effect.label} (${effect.subject})`);
		} else if (effect.kind === "local-exec") {
			lines.push(`  ${effect.label} (${effect.subject}) in ${formatEffectPath(effect.path, cwd, activeDirectory)}`);
		} else if (effect.kind === "local-write-destructive") {
			lines.push(`  ${effect.label} ${formatEffectPath(effect.path, cwd, activeDirectory)} (destructive)`);
		} else {
			lines.push(`  ${effect.label} ${formatEffectPath(effect.path, cwd, activeDirectory)}`);
		}
	}
	if (uncovered.length > STRUCTURED_ROW_CAP) {
		lines.push(`  ... ${uncovered.length - STRUCTURED_ROW_CAP} more effects`);
	}
	const footer: string[] = [];
	if (activeDirectory !== undefined) {
		const shownDir = displayPath(activeDirectory, cwd);
		if (shownDir !== ".") footer.push(`Directory: ${shownDir}`);
	}
	if (!GENERIC_APPROVAL_REASONS.has(headline)) {
		footer.push(`Why: ${headline}`);
	}
	if (footer.length > 0) lines.push("", ...footer);
	return lines;
}

/** The structured approval title the user sees: every line sanitized and windowed. */
export function structuredPromptTitle(input: StructuredTitleInput): string {
	return structuredTitleLines(input).map(displayLine).join("\n");
}

/**
 * The structured title as the prompt record keeps it: shortened paths but no
 * escaping, so the ledger holds the adapter's and the path's real characters.
 * Bounded by construction unless an adapter summary or path carries a raw line
 * break; then `promptRecordLines` cuts the extra lines, and the record's
 * `effects` still holds every effect.
 */
export function structuredPromptDisplay(input: StructuredTitleInput): string {
	return structuredTitleLines(input).map((line) => truncateCommand(line)).join("\n");
}

/** Step action icon: allow ✓, deny ✗, ask/classify ? (matches the old breakdown icons). */
function actionIcon(action: string): string {
	if (action === "allow") return "✓";
	if (action === "deny") return "✗";
	return "?";
}

/**
 * One row per parsed step: two-space gutter, bracketed action icon, step text.
 * Every prompting (ask) step gets a `»` cursor instead of the blank gutter:
 * these are the steps a save would add rules for. Approval always runs the
 * complete command, so the cursor highlights steps; it never implies
 * per-step selection (old formatBreakdownLine).
 */
function breakdownRows(explanation: HostShellExplanation): string[] {
	return explanation.steps.map((step) => {
		const icon = actionIcon(step.decision.action);
		const gutter = icon === "?" ? " » " : "   ";
		return `${gutter}[${icon}] ${step.display}`;
	});
}

/** One-line failing-step display: first line through the same window as the
 *  full command, plus a line-count note when the subcommand spans more lines
 *  (commit messages, heredocs). Both notes may appear: the character count is
 *  about that line, the line count is about what follows it. */
function failingStepLine(sub: string): string {
	const lines = sub.split("\n");
	const line = truncateCommand(lines[0]);
	return lines.length > 1 ? `${line} (+${lines.length - 1} more lines)` : line;
}

/**
 * One approval prompt in the pi-tool-permissions prompt format: a friendly
 * header, the command through the head+tail window, the per-step icon
 * breakdown, and a trailing "Why:" line with the aggregate decision reason.
 * An unavailable breakdown is explicitly marked (and the attributed failing
 * step labeled), and the "Why:" line is dropped when the reason it would show
 * is the same reason that line already printed; the original execution is
 * unchanged.
 */
export function executionPromptTitle(input: {
	toolName: string;
	command: string;
	decision: Decision;
	explanation: HostShellExplanation | null;
	shell: "host-bash" | "pwsh";
}): string {
	const explanation = input.explanation;
	let failingSub: string | undefined;
	let why = input.decision.reason;
	if (explanation?.failingSub) {
		const prefix = `subcommand '${explanation.failingSub}': `;
		if (input.decision.reason.startsWith(prefix)) {
			why = input.decision.reason.slice(prefix.length);
			failingSub = explanation.failingSub;
		}
	}
	const stepsAvailable = explanation !== null && explanation.breakdown.available && explanation.steps.length > 0;
	const shellLabel = input.shell === "pwsh" ? "Pwsh" : "Bash";
	const header = explanation === null
		? `Allow ${TOOL_LABELS[input.toolName] ?? input.toolName}?`
		: stepsAvailable && explanation.steps.length > 1 ? `Allow ${shellLabel} subcommand?` : `Allow ${shellLabel}?`;

	const lines: string[] = [header, ""];
	const block = formatCommandBlock(input.command, explanation === null ? "code" : "command");
	lines.push(block.label, `  ${block.text}`);
	// The reason the unavailable-breakdown line printed, when it printed one.
	// A decision reason that equals it is the same sentence twice, so the
	// trailing "Why:" line is dropped; every other branch keeps its own reason
	// (a matching ask rule, pwsh, a step that lost to a different step).
	let unavailableReason: string | undefined;
	if (explanation) {
		if (stepsAvailable) {
			lines.push("", "Breakdown:", ...breakdownRows(explanation));
		} else {
			unavailableReason = explanation.breakdown.reason ?? "unreliable parsing";
			lines.push("", `Breakdown unavailable: ${unavailableReason}`);
			if (explanation.breakdown.offending) lines.push(`  Offending step: ${truncateCommand(explanation.breakdown.offending)}`);
			if (failingSub) lines.push("", "Failing step:", `  ${failingStepLine(failingSub)}`);
		}
	}
	if (why !== unavailableReason && !GENERIC_APPROVAL_REASONS.has(why)) lines.push("", `Why: ${why}`);
	return lines.join("\n");
}

/** Collect the optional steering instruction after an explicit denial. */
export async function collectSteering(io: PromptFlowIO, signal: AbortSignal, contextLine: string): Promise<SteeringText> {
	const text = await io.inputText(
		`Optional instruction for the agent after this denial (empty or esc skips; the call is denied either way)\n${contextLine}`,
		signal,
	);
	const trimmed = text?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * Run one editor/validation loop. Invalid input preserves the submitted text
 * and loops with an error notice; it is never a cancellation. Ordinary
 * cancellation (esc) or an empty submission returns "cancelled" with the
 * documented fallback effect chosen by the caller.
 */
async function editorSaveLoop<T = undefined>(
	io: PromptFlowIO,
	signal: AbortSignal,
	options: {
		title: string;
		consequence: string;
		prefill: string;
		/** Optional live advisory for the current editor text (display-only). */
		noteFor?: (text: string) => string | undefined;
		parse: (text: string) => { ok: true; rules: string[]; parsed?: T } | { ok: false; error: string };
		validate: (rules: string[], parsed: T) => { ok: true } | { ok: false; error: string };
	},
): Promise<EditorLoopResult<T>> {
	if (!io.editor) throw new Error("guard: the editor stage is unavailable; save actions must not be offered");
	let text = options.prefill;
	for (;;) {
		const submitted = await io.editor(`${options.title}\n${options.consequence}`, text, signal, options.noteFor);
		if (submitted === undefined || submitted.trim() === "") return { kind: "cancelled" };
		const result = options.parse(submitted);
		if (!result.ok) {
			io.notify(`guard: ${result.error}`, "warning");
			text = submitted;
			continue;
		}
		const payload = result.parsed as T;
		const validation = options.validate(result.rules, payload);
		if (!validation.ok) {
			io.notify(`guard: ${validation.error}`, "warning");
			text = submitted;
			continue;
		}
		return { kind: "ok", rules: result.rules, text: submitted, parsed: payload };
	}
}

/** Dependencies of runExecutionPrompt beyond the IO surface. */
export interface ExecutionPromptDeps {
	io: PromptFlowIO;
	signal: AbortSignal;
	toolName: string;
	command: string;
	decision: Decision;
	explanation: HostShellExplanation | null;
	allowPlan: AllowSavePlan | null;
	denySaveSupported: boolean;
	/** Number of matching queued calls behind this prompt (for burst coalescing). */
	queuedCount?: number;
	/**
	 * Offer "Allow for this session" (memory-only rules or exact command):
	 * requires a workspace whose canonical identity resolved.
	 */
	sessionAllowSupported?: boolean;
	/** Display-only label for the session grant's workspace scope. */
	sessionScopeLabel?: string;
	/**
	 * Rungs the caller computed that would allow this exact call; empty/omitted
	 * hosts never see the action. Appended last in the action menu, after the
	 * save/deny entries.
	 */
	switchProfileRungs?: readonly Profile[];
	shell: "host-bash" | "pwsh";
	scopes: readonly ConfigScope[];
	parseRules(text: string): { ok: true; rules: string[] } | { ok: false; error: string };
	validateRules(intent: "allow" | "deny", rules: string[]): { ok: true } | { ok: false; error: string };
	/** Per-step allow-save validation over the selected occurrence IDs. */
	validateAllowSave(rules: string[], selectedOccurrenceIds: readonly number[]): { ok: true } | { ok: false; error: string };
	denyRulesFor(selectedOccurrenceIds: readonly number[]): string[];
	destination: DestinationFor;
}

/**
 * Run the execution-approval flow: flat actions, the per-step allow picker
 * with preselection, optional save editors with separate previews, and
 * post-denial steering. Returns a typed outcome; the caller performs all
 * persistence and the steering handoff. The outer loop exists so the allow
 * step picker can return to the action menu: escaping the picker or
 * confirming zero selections grants nothing, executes nothing, and reopens
 * the menu.
 */
export async function runExecutionPrompt(deps: ExecutionPromptDeps): Promise<ExecutionFlowOutcome> {
	const { io, signal } = deps;
	const editorAvailable = typeof io.editor === "function";
	const title = executionPromptTitle(deps);
	// Every stage of this flow names the command the same way, label included.
	const commandBlock = formatCommandBlock(deps.command, deps.explanation === null ? "code" : "command");
	const sessionLabel = deps.sessionScopeLabel ?? "this workspace";
	const switchRungs = deps.switchProfileRungs ?? [];
	const queuedCount = deps.queuedCount ?? 0;
	const canSessionAllow = Boolean(deps.sessionAllowSupported) && (!deps.allowPlan || editorAvailable);
	const canSaveAllow = Boolean(deps.allowPlan) && editorAvailable;
	const canSaveDeny = deps.denySaveSupported && editorAvailable;

	for (;;) {
		const options = [
			"Allow once",
			...(queuedCount > 0 ? [allowAllQueuedLabel(queuedCount)] : []),
			...(canSessionAllow ? ["Allow for this session"] : []),
			...(canSaveAllow ? deps.scopes.map((scope) => `Save allow (${scope})`) : []),
			...(canSaveDeny ? deps.scopes.map((scope) => `Save deny (${scope})`) : []),
			"Deny (steer)",
			...switchRungs.map(switchProfileLabel),
		];
		const answer = await io.select(title, options, signal);
		// Initial selector cancellation denies without saving or steering.
		if (answer === undefined) return { kind: "deny-once", explicit: false, steering: undefined };
		if (answer === "Allow once") return { kind: "allow-once" };
		if (queuedCount > 0 && answer === allowAllQueuedLabel(queuedCount)) return { kind: "allow-burst" };
		if (answer === "Deny (steer)") {
			return { kind: "deny-once", explicit: true, steering: await collectSteering(io, signal, `denied: ${deps.command || deps.toolName}`) };
		}
		// A computed profile switch is a plain menu choice; an unoffered label
		// matches no computed label and falls through to the unexpected-answer
		// throw below (hiding an action is not an authorization check).
		const rung = switchRungs.find((candidate) => answer === switchProfileLabel(candidate));
		if (rung !== undefined) return { kind: "switch-profile", profile: rung };

		if (answer === "Allow for this session" && !deps.allowPlan) {
			if (!canSessionAllow) throw new Error("guard: session allow was not offered");
			return { kind: "session-allow-exact" };
		}

		if (answer === "Allow for this session" || (answer.startsWith("Save allow (") && answer.endsWith(")"))) {
			const session = answer === "Allow for this session";
			if (!deps.allowPlan || !editorAvailable) throw new Error("guard: allow saving is unavailable");
			if (session && !deps.sessionAllowSupported) throw new Error("guard: session allow was not offered");
			const scope = session ? undefined : answer.slice("Save allow (".length, -1) as ConfigScope;
			if (!session && !deps.scopes.includes(scope!)) throw new Error(`guard: unexpected approval answer: ${answer}`);
			const target = session ? "this session" : scope!;
			const plan = deps.allowPlan;
			const prompting = (deps.explanation?.steps ?? []).filter((step) => step.decision.action !== "allow");
			let selected: readonly number[] = [];
			if (plan.kind === "per-step") {
				if (io.picker && prompting.length > 1) {
					const pickerSteps: GuardPickerStep[] = (deps.explanation?.steps ?? []).map((step) => ({
						occurrenceId: step.occurrenceId,
						label: step.display,
						detail: `${step.decision.action} (${step.decision.reason})`,
						selectable: step.decision.action !== "allow",
					}));
					const picked = await io.picker(
						`Select the steps to allow (${target})\n${commandBlock.label}\n  ${commandBlock.text}\nEach selected step gets an allow rule that also authorizes matching commands outside this sequence; deselect steps to narrow the ${session ? "grant" : "save"}`,
						pickerSteps,
						signal,
						{ preselectedOccurrenceIds: prompting.map((step) => step.occurrenceId), requireSelection: false },
					);
					if (picked === undefined) continue;
					const selectable = new Set(prompting.map((step) => step.occurrenceId));
					const filtered = [...new Set(picked)].filter((id) => selectable.has(id));
					if (filtered.length === 0) continue;
					selected = filtered;
				} else {
					selected = prompting.map((step) => step.occurrenceId);
				}
			}
			const prefill = plan.kind === "per-step"
				? plan.perStep.filter((entry) => selected.includes(entry.occurrenceId)).map((entry) => entry.rule).join("\n")
				: plan.rules.join("\n");
			const stepById = new Map((deps.explanation?.steps ?? []).map((step) => [step.occurrenceId, step]));
			const allowReferences: string[] = plan.kind === "per-step"
				? selected.map((id) => stepById.get(id)?.allowSubject).filter((value): value is string => value !== undefined)
				: [deps.command];
			const noteFor = (text: string): string | undefined => notExactNoteFor(text, allowReferences);
			const destLine = session
				? `Destination: this session only (memory; ${displayLine(sessionLabel)})`
				: `Destination: ${displayLine(deps.destination(scope!))}`;
			const baseTitle = `Edit the allow rules to ${session ? "grant" : "save"} (${target})\n${destLine}\n${commandBlock.label}\n  ${commandBlock.text}`;
			const result = await editorSaveLoop(io, signal, {
				title: baseTitle,
				consequence: session ? SESSION_EDITOR_CONSEQUENCE : ALLOW_EDITOR_CONSEQUENCE,
				prefill,
				noteFor,
				parse: deps.parseRules,
				validate: plan.kind === "per-step"
					? (rules) => deps.validateAllowSave(rules, selected)
					: (rules) => deps.validateRules("allow", rules),
			});
			if (result.kind === "cancelled") continue;
			if (session) return {
				kind: "session-allow",
				planKind: plan.kind,
				rules: result.rules,
				selectedOccurrenceIds: plan.kind === "per-step" ? selected : [],
			};
			return {
				kind: "save-allow",
				scope: scope!,
				planKind: plan.kind,
				rules: result.rules,
				selectedOccurrenceIds: plan.kind === "per-step" ? selected : [],
				patch: { allow: result.rules },
			};
		}

		if (answer.startsWith("Save deny (") && answer.endsWith(")")) {
			const scope = answer.slice("Save deny (".length, -1) as ConfigScope;
			if (!canSaveDeny || !deps.scopes.includes(scope)) {
				throw new Error(`guard: unexpected approval answer: ${answer}`);
			}
			let prefill = "";
			let denyReferences: string[] = [deps.command];
			if (deps.explanation?.breakdown.available && deps.explanation.steps.length > 0 && io.picker) {
				const pickerSteps: GuardPickerStep[] = deps.explanation.steps.map((step) => ({
					occurrenceId: step.occurrenceId,
					label: step.display,
					detail: `${step.decision.action} (${step.decision.reason})`,
				}));
				const selected = await io.picker(
					`Select the steps to deny (${scope})\n${commandBlock.label}\n  ${commandBlock.text}\nMatching a selected step denies the whole call; the rules also deny matching commands outside this sequence`,
					pickerSteps,
					signal,
				);
				if (selected === undefined || selected.length === 0) continue;
				prefill = deps.denyRulesFor(selected).join("\n");
				denyReferences = deps.explanation.steps
					.filter((step) => selected.includes(step.occurrenceId))
					.map((step) => step.subject ?? step.rawSubject);
			}
			const noteFor = (text: string): string | undefined => notExactNoteFor(text, denyReferences);
			const baseTitle = `Edit the deny rules to save (${scope})\nDestination: ${displayLine(deps.destination(scope))}\n${commandBlock.label}\n  ${commandBlock.text}`;
			const result = await editorSaveLoop(io, signal, {
				title: baseTitle,
				consequence: DENY_EDITOR_CONSEQUENCE,
				prefill,
				noteFor,
				parse: deps.parseRules,
				validate: (rules) => deps.validateRules("deny", rules),
			});
			if (result.kind === "cancelled") continue;
			return {
				kind: "save-deny",
				scope,
				rules: result.rules,
				patch: { deny: result.rules },
				steering: await collectSteering(io, signal, `denied: ${deps.command || deps.toolName}`),
			};
		}
		throw new Error(`guard: unexpected approval answer: ${answer}`);
	}
}

/** Dependencies of runReadGrantPrompt beyond the IO surface. */
export interface ReadGrantPromptDeps {
	io: PromptFlowIO;
	signal: AbortSignal;
	/** Optional suffix appended to the title's first line, marking the requester as a nested tool call. */
	originSuffix?: string;
	/** Optional tool label for the prompt title (defaults to "request_read_access"). */
	toolLabel?: string;
	/** When true (built-in read out-of-root prompt), offers "Allow once" as the first option. */
	allowOnce?: boolean;
	/** Number of matching queued calls behind this prompt (for burst coalescing). */
	queuedCount?: number;
	requestPath: string;
	suggestedRoot?: string;
	scopes: readonly ConfigScope[];
	parseReadRoot(text: string): { ok: true; root: string } | { ok: false; error: string };
	validateRoot(root: string): { ok: true } | { ok: false; error: string };
	destination: DestinationFor;
}

/**
 * Run the read-grant flow: optional allow-once (for built-in read), session
 * grant, persistent project/user root saves through an editor and separate
 * preview, and explicit denial with optional steering. Cancellation of a root
 * save grants nothing and is not an explicit denial.
 */
export async function runReadGrantPrompt(deps: ReadGrantPromptDeps): Promise<ReadFlowOutcome> {
	const { io, signal } = deps;
	const editorAvailable = typeof io.editor === "function";
	const toolLabel = deps.toolLabel ?? "request_read_access";
	const suggestedRoot = deps.suggestedRoot || undefined;
	const titleLines = [
		`${toolLabel} requests read-only access${deps.originSuffix ?? ""}`,
		"",
		"Path:",
		`  ${deps.requestPath}`,
		...(suggestedRoot ? ["", "Suggested root:", `  ${suggestedRoot}`] : []),
	];
	if (!deps.allowOnce) {
		titleLines.push("", "Nothing is re-run after a grant; re-run the read yourself");
	}
	const title = titleLines.join("\n");
	const queuedCount = deps.queuedCount ?? 0;
	const showBurst = Boolean(deps.allowOnce) && queuedCount > 0;
	const options = [
		...(deps.allowOnce ? ["Allow once"] : []),
		...(showBurst ? [allowAllQueuedLabel(queuedCount)] : []),
		...(suggestedRoot ? ["Grant for session"] : []),
		...(suggestedRoot && editorAvailable ? deps.scopes.map((scope) => `Save for ${scope}`) : []),
		"Deny",
	];
	for (;;) {
		const answer = await io.select(title, options, signal);
		// Initial selector cancellation grants nothing (and skips steering).
		if (answer === undefined) return { kind: "no-grant" };
		if (deps.allowOnce && answer === "Allow once") return { kind: "allow-once" };
		if (showBurst && answer === allowAllQueuedLabel(queuedCount)) return { kind: "allow-burst" };
		if (suggestedRoot && answer === "Grant for session") return { kind: "grant-session" };
		if (answer === "Deny") {
			return { kind: "deny", steering: await collectSteering(io, signal, `read request denied: ${deps.requestPath}`) };
		}
		if (suggestedRoot && answer.startsWith("Save for ")) {
			const scope = answer.slice("Save for ".length) as ConfigScope;
			if (!editorAvailable || !deps.scopes.includes(scope)) {
				throw new Error(`guard: unexpected read-grant answer: ${answer}`);
			}
			const baseTitle = `Edit the read root to save (${scope})\nDestination: ${displayLine(deps.destination(scope))}\nRequest path: ${displayLine(deps.requestPath)}\nOne plain directory path`;
			let current = suggestedRoot;
			for (;;) {
				const submitted = await io.editor!(`${baseTitle}\n${ROOT_EDITOR_CONSEQUENCE}`, current, signal);
				// Cancellation or an empty root submission returns to the top-level menu.
				if (submitted === undefined || submitted.trim() === "") break;
				const parsed = deps.parseReadRoot(submitted);
				if (!parsed.ok) {
					io.notify(`guard: ${parsed.error}`, "warning");
					current = submitted;
					continue;
				}
				const validation = deps.validateRoot(parsed.root);
				if (!validation.ok) {
					io.notify(`guard: ${validation.error}`, "warning");
					current = submitted;
					continue;
				}
				return { kind: "save-root", scope, root: parsed.root };
			}
			continue;
		}
		throw new Error(`guard: unexpected read-grant answer: ${answer}`);
	}
}

/** Outcome of the write/edit approval flow. The caller performs the steering handoff and optional session grant. */
export type WriteEditFlowOutcome =
	| { kind: "allow-once" }
	| { kind: "allow-burst" }
	| { kind: "session-dir-allow" }
	| { kind: "deny-once"; explicit: boolean; steering: SteeringText };

/** Title for the write/edit approval dialog. */
export function writeEditPromptTitle(input: { toolName: string; path: string; decision: Decision }): string {
	const label = input.toolName.toLowerCase() === "edit" ? "Edit" : "Write";
	const why = input.decision.headline ?? input.decision.reason;
	const lines = [
		`Allow ${label}?`,
		"",
		"Path:",
		`  ${displayLine(input.path)}`,
	];
	if (!GENERIC_APPROVAL_REASONS.has(why)) lines.push("", displayLine(`Why: ${why}`));
	return lines.join("\n");
}

/** Dependencies of runWriteEditPrompt beyond the IO surface. */
export interface WriteEditPromptDeps {
	io: PromptFlowIO;
	signal: AbortSignal;
	toolName: string;
	path: string;
	decision: Decision;
	/** Number of matching queued calls behind this prompt (for burst coalescing). */
	queuedCount?: number;
	/** Offer "Allow for this session" for solo non-git directory reversible writes. */
	canSessionDirGrant?: boolean;
}

/**
 * Run the write/edit approval flow: flat once actions plus optional burst
 * coalescing and session directory grant for solo non-git reversible writes.
 */
export async function runWriteEditPrompt(deps: WriteEditPromptDeps): Promise<WriteEditFlowOutcome> {
	const { io, signal } = deps;
	const title = writeEditPromptTitle(deps);
	const queuedCount = deps.queuedCount ?? 0;
	const options = [
		"Allow once",
		...(queuedCount > 0 ? [allowAllQueuedLabel(queuedCount)] : []),
		...(deps.canSessionDirGrant ? ["Allow for this session"] : []),
		"Deny (steer)",
	];
	const answer = await io.select(title, options, signal);
	// Initial selector cancellation denies without steering.
	if (answer === undefined) return { kind: "deny-once", explicit: false, steering: undefined };
	if (answer === "Allow once") return { kind: "allow-once" };
	if (queuedCount > 0 && answer === allowAllQueuedLabel(queuedCount)) return { kind: "allow-burst" };
	if (answer === "Allow for this session") {
		if (!deps.canSessionDirGrant) throw new Error(`guard: unexpected write/edit approval answer: ${answer}`);
		return { kind: "session-dir-allow" };
	}
	if (answer === "Deny (steer)") {
		return { kind: "deny-once", explicit: true, steering: await collectSteering(io, signal, `denied: ${deps.toolName} ${deps.path}`) };
	}
	throw new Error(`guard: unexpected write/edit approval answer: ${answer}`);
}

export type StructuredFlowOutcome =
	| { kind: "allow-once" }
	| { kind: "allow-burst" }
	| { kind: "session-allow"; rules: string[]; parsed: ToolRule[] }
	| { kind: "deny"; explicit: boolean; steering?: SteeringText }
	| { kind: "save"; intent: "allow" | "deny"; scope: ConfigScope; rules: string[]; parsed: ToolRule[] };

export interface StructuredPromptDeps {
	io: PromptFlowIO;
	signal: AbortSignal;
	tool: string;
	summary: string;
	title: string;
	queuedCount?: number;
	isRemoteWrite?: boolean;
	canSessionAllow?: boolean;
	canSaveAllow: boolean;
	canSaveDeny: boolean;
	defaultRules: readonly string[];
	references: readonly string[];
	destination: DestinationFor;
	parseRules(text: string): StructuredParseResult;
	validateRules(intent: "allow" | "deny", parsed: readonly ToolRule[]): { ok: true } | { ok: false; error: string };
}

function notExactStructuredNoteFor(text: string, references: readonly string[]): string | undefined {
	const count = notExactStructuredRules(text, references).length;
	if (count === 0) return undefined;
	return count === 1
		? "Note: this rule is not limited to the exact effect shown; it may match other targets and actions."
		: `Note: ${count} of these rules are not limited to the exact effects shown; they may match other targets and actions.`;
}

/**
 * Run the structured-tool approval flow as a 1-keypress menu, with an optional
 * "Edit rule..." escape hatch on capable TUI hosts for non-remote-write calls.
 */
export async function runStructuredPrompt(deps: StructuredPromptDeps): Promise<StructuredFlowOutcome> {
	const { io, signal } = deps;
	const queuedCount = deps.queuedCount ?? 0;
	const editorAvailable = typeof io.editor === "function";
	const canPersist = !deps.isRemoteWrite;
	const canSessionAllow = Boolean(deps.canSessionAllow) && editorAvailable;
	const canSaveAllow = canPersist && deps.canSaveAllow && editorAvailable;
	const canSaveDeny = canPersist && deps.canSaveDeny && editorAvailable;
	for (;;) {
		const options = [
			"Allow once",
			...(queuedCount > 0 ? [allowAllQueuedLabel(queuedCount)] : []),
			...(canSessionAllow ? ["Allow for this session"] : []),
			...(canSaveAllow ? ["Save allow (project)", "Save allow (user)"] : []),
			...(canSaveDeny ? ["Save deny (project)", "Save deny (user)"] : []),
			"Deny (steer)",
		];
		const choice = await io.select(deps.title, options, signal);
		if (choice === undefined) return { kind: "deny", explicit: false };
		if (choice === "Allow once") return { kind: "allow-once" };
		if (queuedCount > 0 && choice === allowAllQueuedLabel(queuedCount)) return { kind: "allow-burst" };
		if (choice === "Deny (steer)") {
			return { kind: "deny", explicit: true, steering: await collectSteering(io, signal, `denied: ${deps.tool} ${deps.summary}`) };
		}
		const isSession = choice === "Allow for this session";
		const isSaveAllow = choice === "Save allow (project)" || choice === "Save allow (user)";
		const isSaveDeny = choice === "Save deny (project)" || choice === "Save deny (user)";
		if (isSession || isSaveAllow || isSaveDeny) {
			if (isSession && !canSessionAllow) throw new Error(`guard: unexpected structured approval answer: ${choice}`);
			if (isSaveAllow && !canSaveAllow) throw new Error(`guard: unexpected structured approval answer: ${choice}`);
			if (isSaveDeny && !canSaveDeny) throw new Error(`guard: unexpected structured approval answer: ${choice}`);
			const intent: "allow" | "deny" = isSaveDeny ? "deny" : "allow";
			const scope: ConfigScope | undefined = isSession ? undefined : choice.endsWith("(project)") ? "project" : "user";
			const destLine = isSession
				? "Destination: this session only (memory; not written to config)"
				: `Destination: ${displayLine(deps.destination(scope!))}`;
			const editorHeading = isSession
				? "Edit the allow rules to grant (this session)"
				: `Edit the ${intent} rules to save (${scope})`;
			const editorTitle = `${editorHeading}\n${destLine}\n${displayLine(deps.summary)}\nOne rule per line for ${deps.tool} (exact unless * or ? is used, e.g. ${deps.tool}(action:*))`;
			const consequence = isSession
				? SESSION_EDITOR_CONSEQUENCE
				: intent === "allow" ? ALLOW_EDITOR_CONSEQUENCE : DENY_EDITOR_CONSEQUENCE;
			const noteFor = (text: string): string | undefined => notExactStructuredNoteFor(text, deps.references);
			const result = await editorSaveLoop(io, signal, {
				title: editorTitle,
				consequence,
				prefill: deps.defaultRules.join("\n"),
				noteFor,
				parse: deps.parseRules,
				validate: (_rules, parsed) => deps.validateRules(intent, parsed),
			});
			if (result.kind === "cancelled") continue;
			if (isSession) return { kind: "session-allow", rules: result.rules, parsed: result.parsed };
			return { kind: "save", intent, scope: scope!, rules: result.rules, parsed: result.parsed };
		}
		throw new Error(`guard: unexpected structured approval answer: ${choice}`);
	}
}

export type RemoteRuleFlowOutcome =
	| { kind: "allow-once" }
	| { kind: "allow-burst" }
	| { kind: "session-allow"; rules: string[] }
	| { kind: "deny-once"; explicit: boolean; steering: SteeringText }
	| { kind: "save"; intent: "allow" | "deny"; scope: ConfigScope; rules: string[]; steering: SteeringText };

export interface RemoteRulePromptDeps {
	io: PromptFlowIO;
	signal: AbortSignal;
	toolLabel: string;
	targetLabel: string;
	targetValue: string;
	decision: Decision;
	scopes: readonly ConfigScope[];
	queuedCount?: number;
	isRemoteWrite?: boolean;
	canSessionAllow?: boolean;
	canSaveAllow: boolean;
	canSaveDeny: boolean;
	allowPrefill?: string;
	denyPrefill: string;
	parseRules(text: string): { ok: true; rules: string[] } | { ok: false; error: string };
	validateRules(intent: "allow" | "deny", rules: string[]): { ok: true } | { ok: false; error: string };
	destination: DestinationFor;
}

export function remoteRulePromptTitle(input: {
	toolLabel: string;
	targetLabel: string;
	targetValue: string;
	decision: Decision;
}): string {
	const why = input.decision.headline ?? input.decision.reason;
	const lines = [
		displayLine(`Allow ${input.toolLabel}?`),
		"",
		displayLine(`${input.targetLabel}:`),
		`  ${displayLine(input.targetValue)}`,
	];
	if (!GENERIC_APPROVAL_REASONS.has(why)) lines.push("", displayLine(`Why: ${why}`));
	return lines.join("\n");
}

/**
 * Run the approval flow for web_fetch and MCP calls as a 1-keypress menu,
 * with an optional "Edit rule..." escape hatch for non-remote-write calls.
 */
export async function runRemoteRulePrompt(deps: RemoteRulePromptDeps): Promise<RemoteRuleFlowOutcome> {
	const { io, signal } = deps;
	const editorAvailable = typeof io.editor === "function";
	const title = remoteRulePromptTitle(deps);
	const queuedCount = deps.queuedCount ?? 0;
	const canPersist = !deps.isRemoteWrite;
	const canSessionAllow = Boolean(deps.canSessionAllow && deps.allowPrefill) && editorAvailable;
	const canSaveAllow = canPersist && deps.canSaveAllow && Boolean(deps.allowPrefill) && editorAvailable;
	const canSaveDeny = canPersist && deps.canSaveDeny && editorAvailable;

	for (;;) {
		const options = [
			"Allow once",
			...(queuedCount > 0 ? [allowAllQueuedLabel(queuedCount)] : []),
			...(canSessionAllow ? ["Allow for this session"] : []),
			...(canSaveAllow ? deps.scopes.map((scope) => `Save allow (${scope})`) : []),
			...(canSaveDeny ? deps.scopes.map((scope) => `Save deny (${scope})`) : []),
			"Deny (steer)",
		];
		const answer = await io.select(title, options, signal);
		if (answer === undefined) return { kind: "deny-once", explicit: false, steering: undefined };
		if (answer === "Allow once") return { kind: "allow-once" };
		if (queuedCount > 0 && answer === allowAllQueuedLabel(queuedCount)) return { kind: "allow-burst" };
		if (answer === "Deny (steer)") {
			return {
				kind: "deny-once",
				explicit: true,
				steering: await collectSteering(io, signal, `denied: ${deps.toolLabel} ${deps.targetValue}`),
			};
		}
		const isSession = answer === "Allow for this session";
		const isSaveAllow = answer.startsWith("Save allow (") && answer.endsWith(")");
		const isSaveDeny = answer.startsWith("Save deny (") && answer.endsWith(")");
		if (isSession || isSaveAllow || isSaveDeny) {
			if (isSession && !canSessionAllow) throw new Error(`guard: unexpected approval answer: ${answer}`);
			const intent: "allow" | "deny" = isSaveDeny ? "deny" : "allow";
			const scope = isSession
				? undefined
				: (intent === "allow" ? answer.slice("Save allow (".length, -1) : answer.slice("Save deny (".length, -1)) as ConfigScope;
			if (!isSession && (!deps.scopes.includes(scope!) || (intent === "allow" ? !canSaveAllow : !canSaveDeny))) {
				throw new Error(`guard: unexpected approval answer: ${answer}`);
			}
			const prefill = intent === "allow" ? deps.allowPrefill! : deps.denyPrefill;
			const destLine = isSession
				? "Destination: this session only (memory; not written to config)"
				: `Destination: ${displayLine(deps.destination(scope!))}`;
			const editorHeading = isSession
				? "Edit the allow rules to grant (this session)"
				: `Edit the ${intent} rules to save (${scope})`;
			const baseTitle = `${displayLine(editorHeading)}\n${destLine}\n${displayLine(deps.targetLabel)}: ${displayLine(deps.targetValue)}`;
			const consequence = isSession
				? SESSION_EDITOR_CONSEQUENCE
				: intent === "allow" ? ALLOW_EDITOR_CONSEQUENCE : DENY_EDITOR_CONSEQUENCE;
			const result = await editorSaveLoop(io, signal, {
				title: baseTitle,
				consequence,
				prefill,
				parse: deps.parseRules,
				validate: (rules) => deps.validateRules(intent, rules),
			});
			if (result.kind === "cancelled") continue;
			if (isSession) return { kind: "session-allow", rules: result.rules };
			const steering = intent === "deny"
				? await collectSteering(io, signal, `denied: ${deps.toolLabel} ${deps.targetValue}`)
				: undefined;
			return { kind: "save", intent, scope: scope!, rules: result.rules, steering };
		}
		throw new Error(`guard: unexpected approval answer: ${answer}`);
	}
}
