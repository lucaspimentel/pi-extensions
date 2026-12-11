/**
 * Pure helpers for the save/deny/compound prompt flows (design contract:
 * docs/guard-design.md "Save, deny, and compound prompts"). Everything here
 * is policy-plane only: no UI, no classifier calls, no persistence, no
 * runtime/queue access. Parsing and validation operate on the exact
 * evaluation subjects from decision.ts so suggestions anchor to what the
 * evaluator matched, and edited patches are validated as complete
 * hypothetical merges against the whole original call. Bash allow prefills
 * use anchored exact patterns when a verbatim pattern would broaden the rule
 * or contain an expansion marker; deny prefills stay anchored exact. Allow saves use per-step
 * validation when the breakdown is reliable; the whole-call suggestion
 * survives only for unreliable breakdowns.
 */

import type { GuardCall, HostShellExplanation, PolicyState } from "./decision.ts";
import { decide, explainHostShellCommand } from "./decision.ts";
import type { ShellCommandAnalysis } from "./shellast.ts";
import type { SuggestedPatch } from "./suggest.ts";
import { effectiveAllowSuggestion } from "./suggest.ts";
import { normalizeMatchPath } from "./paths.ts";
import { isExactStructuredRule, parseRule, parseTopLevelRule, type McpRule, type ToolRule, type WebFetchRule } from "./rules.ts";
import { dedupe } from "./config.ts";
import { homedir } from "node:os";
import { escapeExactPattern, exactDenyRule, globAllowRule, ruleToolForNamespace } from "./shell-rule-prefill.ts";

export { escapeExactPattern, exactDenyRule, globAllowRule, ruleToolForNamespace } from "./shell-rule-prefill.ts";

/** True when one rule line is provably limited to one of the reference subjects. */
function shellRuleLineIsExact(line: string, references: readonly string[]): boolean {
	let parsed: ReturnType<typeof parseRule>;
	try {
		parsed = parseRule(line);
	} catch {
		return false; // an uncompilable regex body is never exact
	}
	if (!parsed || parsed.pattern === undefined) return false; // not a rule, or a bare tool-wide rule
	const pattern = parsed.pattern;
	if (pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
		// Compare the original body text, never RegExp.source: the anchored
		// exact form escapes '/' and compilePattern does not.
		const body = pattern.slice(1, -1);
		return references.some((reference) => body === `^${escapeExactPattern(reference)}$`);
	}
	return !pattern.includes("*") && !pattern.includes("?");
}

function nonEmptyLines(text: string): string[] {
	return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * The shell-rule lines that are not provably limited to one of the given
 * reference subjects: a `/regex/` body that is not the anchored escaped form
 * of any reference, a glob carrying `*` or `?`, a bare tool-wide rule, or an
 * unparseable line. Display-only and total: pure, never throws, never mutates
 * an input, and never consulted by a validator, plan builder, or commit path.
 */
export function notExactShellRules(text: string, references: readonly string[]): string[] {
	return nonEmptyLines(text).filter((line) => !shellRuleLineIsExact(line, references));
}

export type ParseResult = { ok: true; rules: string[] } | { ok: false; error: string };

function parseRuleLines(
	text: string,
	parseLine: (line: string) => { ok: true; rule: string } | { ok: false; error: string },
): ParseResult {
	const lines = nonEmptyLines(text);
	if (lines.length === 0) return { ok: false, error: "no rules entered" };
	const rules: string[] = [];
	const errors: string[] = [];
	for (const [index, line] of lines.entries()) {
		const parsed = parseLine(line);
		if (parsed.ok) rules.push(parsed.rule);
		else errors.push(`line ${index + 1}: ${parsed.error}`);
	}
	if (errors.length > 0) return { ok: false, error: errors.join("\n") };
	return { ok: true, rules: dedupe(rules) };
}

/**
 * Parse one editor line into a canonical host-shell rule expression. Wrong
 * shell namespaces, legacy prefixes, and non-compiling patterns are rejected;
 * glob/regex/tool-wide broadening is accepted here and reviewed through the
 * caller's preview.
 */
export function parseShellRuleLine(raw: string, shell: "host-bash" | "pwsh"): { ok: true; rule: string } | { ok: false; error: string } {
	const line = raw.trim();
	if (!line) return { ok: false, error: "empty rule" };
	const expected = ruleToolForNamespace(shell);
	const parsed = parseTopLevelRule(line);
	if (!parsed.ok) return { ok: false, error: parsed.error };
	if (parsed.kind !== "host-shell") return { ok: false, error: `rule tool must be ${expected} for this command's shell namespace` };
	const m = parsed.raw.match(/^([A-Za-z0-9_]+)(?:\(([\s\S]*)\))?$/);
	if (!m || m[1] !== expected) {
		return { ok: false, error: `rule tool must be ${expected} for this command's shell namespace` };
	}
	return { ok: true, rule: parsed.raw };
}

/**
 * Parse editor text into host-shell rule expressions: one complete rule per
 * nonempty line, parsed with the existing grammar.
 */
export function parseShellRuleLines(text: string, shell: "host-bash" | "pwsh"): ParseResult {
	return parseRuleLines(text, (line) => parseShellRuleLine(line, shell));
}

/** Merge rules additively into one hostBash slot of the policy config. */
function policyWithSlot(policy: PolicyState, intent: "allow" | "deny", rules: readonly string[]): PolicyState {
	const slot = policy.config.hostBash[intent];
	return {
		...policy,
		config: {
			...policy.config,
			hostBash: { ...policy.config.hostBash, [intent]: dedupe([...slot, ...rules]) },
		},
	};
}

export type ValidationResult = { ok: true } | { ok: false; error: string };

/**
 * Validate a complete hypothetical merge: with the edited rules added, the
 * ORIGINAL call (never fragments) must resolve to a deterministic allow
 * (explicit ask rules still prohibit allow-saving) or an effective deny.
 * Existing ask/deny entries are preserved and still apply first.
 */
export function validateShellSave(
	call: Extract<GuardCall, { kind: "host-shell" }>,
	policy: PolicyState,
	intent: "allow" | "deny",
	rules: readonly string[],
	analysis: ShellCommandAnalysis | null,
): ValidationResult {
	const decision = decide(policyWithSlot(policy, intent, rules), call, analysis);
	if (intent === "allow") {
		if (decision.action === "allow") return { ok: true };
		return { ok: false, error: `the edited rules would not allow the complete call (still: ${decision.reason})` };
	}
	if (decision.action === "deny") return { ok: true };
	return { ok: false, error: `the edited rules would not deny the complete call (${decision.reason})` };
}

/**
 * Validate a per-step allow save: with the edited rules merged, every
 * selected step must resolve to allow and the aggregate decision must not be
 * deny. Existing ask/deny rules cannot be bypassed: evaluateHostShellSub
 * checks deny, then ask, before the allow rules in the merged evaluation, so
 * a selected step resolving to allow proves no per-step ask or deny rule
 * matches it, and a whole-command ask rule surfaces as an aggregate
 * explicit-ask decision that blocks allow-saving upstream. Deliberate
 * broadening that also allows unselected steps, or the entire call, is
 * accepted. Fails closed on unreachable-invalid inputs: empty, duplicate, or
 * unknown selections and an unavailable merged breakdown are rejections,
 * never approvals.
 */
export function validateShellAllowSave(
	call: Extract<GuardCall, { kind: "host-shell" }>,
	policy: PolicyState,
	rules: readonly string[],
	selectedOccurrenceIds: readonly number[],
	analysis: ShellCommandAnalysis | null,
): ValidationResult {
	if (selectedOccurrenceIds.length === 0) return { ok: false, error: "no steps selected; select at least one step to allow" };
	if (new Set(selectedOccurrenceIds).size !== selectedOccurrenceIds.length) {
		return { ok: false, error: "duplicate step selections; the edited rules changed the step breakdown" };
	}
	const merged = explainHostShellCommand(call, policyWithSlot(policy, "allow", rules), analysis);
	if (!merged.breakdown.available || merged.steps.length === 0) {
		return { ok: false, error: "the merged policy could not split the command; per-step validation is unavailable" };
	}
	if (merged.decision.action === "deny") {
		return { ok: false, error: `the edited rules would leave the call denied (${merged.decision.reason})` };
	}
	const byId = new Map(merged.steps.map((step) => [step.occurrenceId, step]));
	for (const id of selectedOccurrenceIds) {
		const step = byId.get(id);
		if (!step) return { ok: false, error: "the edited rules changed the step breakdown; reselect the steps to allow" };
		if (step.decision.action !== "allow") {
			return { ok: false, error: `step '${step.display}' is not allowed by the edited rules (${step.decision.reason})` };
		}
	}
	return { ok: true };
}

/**
 * An allow-save plan: either the provably effective whole-call rule (kept
 * ONLY for unreliable breakdowns) or a per-step mapping from prompting step
 * occurrence IDs to their allow rules (reliable breakdowns).
 */
export type AllowSavePlan =
	| { kind: "whole-call"; rules: string[]; patch: SuggestedPatch }
	| { kind: "per-step"; perStep: ReadonlyArray<{ occurrenceId: number; rule: string }> };

/**
 * Plan the allow-save offer for a prompt. Explicit ask prohibitions apply.
 * A reliable breakdown plans per-step rules for every step lacking
 * effective permission (anchored to each evaluator allow subject; a
 * redirect-requiring step's subject makes its pattern
 * redirect-aware); the whole-call suggestion is retired on this path, and a
 * per-step validation failure plans nothing rather than falling back to a
 * guessed whole-call rule. An unavailable breakdown keeps the existing
 * whole-call suggestion when it provably authorizes the entire call, and
 * plans nothing otherwise.
 */
export function planAllowSave(
	call: Extract<GuardCall, { kind: "host-shell" }>,
	policy: PolicyState,
	explanation: HostShellExplanation,
	analysis: ShellCommandAnalysis | null,
): AllowSavePlan | null {
	if (explanation.decision.provenance === "explicit-ask" || (call.shell === "host-bash" && /[\r\n]/.test(call.command))) return null;
	if (!explanation.breakdown.available) {
		const whole = effectiveAllowSuggestion(call, policy, analysis);
		if (whole?.allow?.length) return { kind: "whole-call", rules: whole.allow, patch: whole };
		return null;
	}
	const needed = explanation.steps.filter((step) => step.decision.action !== "allow");
	if (needed.some((step) => step.allowSubject === null || /[\r\n]/.test(step.allowSubject))) return null;
	// Active shell expansion is never rule-authorizable, so no allow-save
	// plan can be built for a needed step that carries it.
	if (analysis !== null && needed.some((step) => analysis.calls[step.occurrenceId]?.hasActiveExpansion)) return null;
	const perStep = needed.map((step) => ({ occurrenceId: step.occurrenceId, rule: globAllowRule(call.shell, step.allowSubject!) }));
	if (perStep.length === 0) return null;
	const validation = validateShellAllowSave(call, policy, perStep.map((entry) => entry.rule), perStep.map((entry) => entry.occurrenceId), analysis);
	if (!validation.ok) return null;
	return { kind: "per-step", perStep };
}

/**
 * Exact deny rules for the selected step occurrence IDs (deny rules match
 * the evaluator's normalized subject). Dedupe collapses identical command
 * text; identity is preserved by occurrence ID at the picker level.
 */
export function planDenyRules(
	call: Extract<GuardCall, { kind: "host-shell" }>,
	explanation: HostShellExplanation,
	selectedOccurrenceIds: readonly number[],
): string[] {
	if (call.shell === "host-bash" && /[\r\n]/.test(call.command)) return [];
	const byId = new Map(explanation.steps.map((step) => [step.occurrenceId, step]));
	const rules = selectedOccurrenceIds
		.map((id) => byId.get(id))
		.filter((step): step is NonNullable<typeof step> => step !== undefined)
		.map((step) => step.subject ?? step.rawSubject);
	if (rules.some((subject) => /[\r\n]/.test(subject))) return [];
	return dedupe(rules.map((subject) => exactDenyRule(call.shell, subject)));
}

/** Parse editor lines for canonical web_fetch rules (rejects legacy WebFetch prefix). */
export function parseWebFetchRuleLines(text: string): ParseResult {
	return parseRuleLines(text, (line) => {
		const parsed = parseTopLevelRule(line);
		if (!parsed.ok) return { ok: false, error: parsed.error };
		if (parsed.kind !== "web-fetch" || parsed.deprecated) {
			return { ok: false, error: "rule must use canonical web_fetch(...) or web_fetch syntax" };
		}
		return { ok: true, rule: parsed.raw };
	});
}

/** Parse editor lines for canonical MCP rules (bare mcp__* or canonical mcp(...); rejects legacy Mcp prefix). */
export function parseMcpRuleLines(text: string): ParseResult {
	return parseRuleLines(text, (line) => {
		const parsed = parseTopLevelRule(line);
		if (!parsed.ok) return { ok: false, error: parsed.error };
		if (parsed.kind !== "mcp" || parsed.deprecated) {
			return { ok: false, error: "rule must use canonical mcp__* or mcp(...) syntax" };
		}
		return { ok: true, rule: parsed.raw };
	});
}

/** Validate a hypothetical web_fetch rule merge against the original call. */
export function validateWebFetchSave(
	call: Extract<GuardCall, { kind: "web-fetch" }>,
	policy: PolicyState,
	intent: "allow" | "deny",
	rules: readonly string[],
): ValidationResult {
	const added: WebFetchRule[] = [];
	for (const raw of rules) {
		const parsed = parseTopLevelRule(raw);
		if (!parsed.ok || parsed.kind !== "web-fetch") return { ok: false, error: `invalid web_fetch rule: ${raw}` };
		added.push(parsed.rule);
	}
	const mergedPolicy: PolicyState = {
		...policy,
		config: {
			...policy.config,
			webFetchRules: {
				...policy.config.webFetchRules,
				[intent]: [...policy.config.webFetchRules[intent], ...added],
			},
		},
	};
	const decision = decide(mergedPolicy, call, null);
	if (decision.action === intent) return { ok: true };
	return {
		ok: false,
		error: intent === "allow"
			? `the edited rules would not allow this web_fetch call (still: ${decision.reason})`
			: `the edited rules would not deny this web_fetch call (${decision.reason})`,
	};
}

/** Validate a hypothetical MCP rule merge against the original call. */
export function validateMcpSave(
	call: Extract<GuardCall, { kind: "remote-read" | "remote-write" }>,
	policy: PolicyState,
	intent: "allow" | "deny",
	rules: readonly string[],
): ValidationResult {
	const added: McpRule[] = [];
	for (const raw of rules) {
		const parsed = parseTopLevelRule(raw);
		if (!parsed.ok || parsed.kind !== "mcp") return { ok: false, error: `invalid MCP rule: ${raw}` };
		added.push(parsed.rule);
	}
	const mergedPolicy: PolicyState = {
		...policy,
		config: {
			...policy.config,
			mcpRules: {
				...policy.config.mcpRules,
				[intent]: [...policy.config.mcpRules[intent], ...added],
			},
		},
	};
	const decision = decide(mergedPolicy, call, null);
	if (decision.action === intent) return { ok: true };
	return {
		ok: false,
		error: intent === "allow"
			? `the edited rules would not allow this MCP call (still: ${decision.reason})`
			: `the edited rules would not deny this MCP call (${decision.reason})`,
	};
}

export type ReadRootParseResult = { ok: true; root: string } | { ok: false; error: string };

export type StructuredParseResult = { ok: true; rules: string[]; parsed: ToolRule[] } | { ok: false; error: string };

/** Parse structured-tool rule editor lines once, enforcing the target tool name on every line. */
export function parseStructuredRuleLines(text: string, expectedTool: string): StructuredParseResult {
	const lines = nonEmptyLines(text);
	if (lines.length === 0) return { ok: false, error: "no rules entered" };
	const rules: string[] = [];
	const parsedRules: ToolRule[] = [];
	const seen = new Set<string>();
	const errors: string[] = [];
	for (const [index, line] of lines.entries()) {
		const parsed = parseTopLevelRule(line);
		if (!parsed.ok) {
			errors.push(`line ${index + 1}: ${parsed.error}`);
		} else if (parsed.kind !== "structured" || parsed.rule.tool !== expectedTool) {
			errors.push(`line ${index + 1}: rule tool must be ${expectedTool}`);
		} else if (!seen.has(parsed.raw)) {
			seen.add(parsed.raw);
			rules.push(parsed.raw);
			parsedRules.push(parsed.rule);
		}
	}
	if (errors.length > 0) return { ok: false, error: errors.join("\n") };
	return { ok: true, rules, parsed: parsedRules };
}

/** Display-only: structured rule lines that are not provably limited to one of the reference subjects. */
export function notExactStructuredRules(text: string, references: readonly string[]): string[] {
	return nonEmptyLines(text).filter((line) => !isExactStructuredRule(line, references));
}

/**
 * Parse read-root editor text: one plain path, resolved against the captured
 * cwd with the existing normalization (including ~ and Git Bash drive forms).
 */
export function parseReadRootInput(text: string, cwd: string): ReadRootParseResult {
	const trimmed = text.trim();
	if (!trimmed || /[\r\n]/.test(trimmed)) return { ok: false, error: "enter exactly one directory path" };
	if (/\s/.test(trimmed)) return { ok: false, error: "the read root must be a single path without whitespace" };
	// Expand a leading ~ (normalizeMatchPath does not expand it).
	const expanded = trimmed === "~" || trimmed.startsWith("~/") ? `${homedir()}${trimmed.slice(1)}` : trimmed;
	return { ok: true, root: normalizeMatchPath(expanded, cwd) };
}
