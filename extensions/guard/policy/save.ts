/**
 * Pure helpers for the save/deny/compound prompt flows (design contract:
 * docs/guard-design.md "Save, deny, and compound prompts"). Everything here
 * is policy-plane only: no UI, no persistence, no runtime/queue access. Parsing and validation operate on the exact
 * evaluation subjects from decision.ts so suggestions anchor to what the
 * evaluator matched, and edited patches are validated as complete
 * hypothetical merges against the whole original call. Bash allow prefills
 * use anchored exact patterns when a verbatim pattern would broaden the rule
 * or contain an expansion marker; deny prefills stay anchored exact. Allow saves use per-step
 * validation when the breakdown is reliable; the whole-call suggestion
 * survives only for unreliable breakdowns.
 */

import { homedir } from "node:os";
import { hasWritableRedirect } from "./bashtier.ts";
import { decideHostShellCommand, explainHostShellCommand, type HostShellExplanation } from "./bash-eval.ts";
import { dedupe, withAddedTopLevelRules, type GuardConfig } from "./config.ts";
import { evaluateEffect, isExfilCapableFetch, toEffectEvalContext, type PolicyState } from "./effects.ts";
import { normalizeMatchPath } from "./paths.ts";
import {
	escapeExactPattern,
	exactDenyRule,
	globAllowRule,
	isExactStructuredRule,
	mcpRuleMatches,
	parseRule,
	parseTopLevelRule,
	ruleToolForNamespace,
	webFetchRuleMatches,
	type ToolRule,
} from "./rules.ts";
import { stripTrailingHarmlessRedirects } from "./shell-text.ts";
import type { ShellCommandAnalysis } from "./shellast.ts";
import type { GuardCall } from "./state.ts";

export { escapeExactPattern, exactDenyRule, globAllowRule, ruleToolForNamespace } from "./rules.ts";

export type SuggestedPatch = Partial<GuardConfig>;

function effectiveAllowSuggestion(
	call: Extract<GuardCall, { kind: "host-shell" }>,
	policy: PolicyState,
	analysis: ShellCommandAnalysis | null,
): SuggestedPatch | null {
	if (decideHostShellCommand(call, policy, analysis).provenance === "explicit-ask") return null;
	if (/[\r\n]/.test(call.command)) return null;
	let patch: SuggestedPatch | null = null;
	if (call.shell === "pwsh") {
		if (!call.command.trim()) return null;
		patch = { allow: [`powershell(${call.command})`] };
	} else {
		if (analysis === null || analysis.cause !== null || analysis.calls.length === 0) return null;
		if (analysis.calls.some((step) => step.hasActiveExpansion)) return null;
		const subjects = analysis.calls.map((step) => {
			if (!step.complete || step.subject === null) return null;
			return hasWritableRedirect(step.redirects, policy.config.writeRoots, { cwd: policy.config.cwd })
				? step.subject
				: stripTrailingHarmlessRedirects(step.subject, true);
		});
		if (subjects.some((subject) => subject === null || !subject.trim() || /[\r\n]/.test(subject))) return null;
		patch = { allow: dedupe(subjects.map((subject) => globAllowRule("host-bash", subject!))) };
	}
	if (!patch?.allow) return null;
	const merged = withAddedTopLevelRules(policy.config, "allow", patch.allow);
	if (!merged.ok) return null;
	return decideHostShellCommand(call, { ...policy, config: merged.config }, analysis).action === "allow" ? patch : null;
}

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
	const expected = ruleToolForNamespace(shell);
	const parsed = parseTopLevelRule(raw);
	if (!parsed.ok) return { ok: false, error: parsed.error };
	if (
		parsed.kind !== "host-shell" ||
		(parsed.raw !== expected && !parsed.raw.startsWith(`${expected}(`))
	) {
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
	const merged = withAddedTopLevelRules(policy.config, intent, rules);
	return merged.ok ? { ...policy, config: merged.config } : policy;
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
	const decision = decideHostShellCommand(call, policyWithSlot(policy, intent, rules), analysis);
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

function parseTypedRuleLines(text: string, kind: "web-fetch" | "mcp", expectedMessage: string): ParseResult {
	return parseRuleLines(text, (line) => {
		const parsed = parseTopLevelRule(line);
		if (!parsed.ok) return { ok: false, error: parsed.error };
		if (parsed.kind !== kind) return { ok: false, error: expectedMessage };
		return { ok: true, rule: parsed.raw };
	});
}

/** Parse editor lines for canonical web_fetch rules (rejects legacy WebFetch prefix). */
export function parseWebFetchRuleLines(text: string): ParseResult {
	return parseTypedRuleLines(text, "web-fetch", "rule must use canonical web_fetch(...) or web_fetch syntax");
}

/** Parse editor lines for canonical MCP rules (bare mcp__* or canonical mcp(...); rejects legacy Mcp prefix). */
export function parseMcpRuleLines(text: string): ParseResult {
	return parseTypedRuleLines(text, "mcp", "rule must use canonical mcp__* or mcp(...) syntax");
}

function decideRemoteCallForSave(
	call: Extract<GuardCall, { kind: "web-fetch" | "remote-read" | "remote-write" }>,
	policy: PolicyState,
) {
	const { config } = policy;
	if (call.kind === "web-fetch") {
		if (config.webFetchRulesInvalid) return { action: "deny" as const, reason: "invalid web_fetch rule configuration" };
		const deny = config.webFetchRules.deny.find((r) => webFetchRuleMatches(r, call.url));
		const ask = !deny ? config.webFetchRules.ask.find((r) => webFetchRuleMatches(r, call.url)) : undefined;
		const allow = !deny && !ask ? config.webFetchRules.allow.find((r) => webFetchRuleMatches(r, call.url)) : undefined;
		const ruleAction = deny ? "deny" as const : ask ? "ask" as const : allow ? "allow" as const : undefined;
		const ruleReason = deny ? `matched web_fetch deny rule '${deny.raw}'` : ask ? `matched web_fetch ask rule '${ask.raw}'` : allow ? `matched web_fetch allow rule '${allow.raw}'` : undefined;
		return evaluateEffect(
			{ kind: "remote-read", tool: "web_fetch", url: call.url, unallowlistedWebFetch: isExfilCapableFetch(call.url, config) },
			toEffectEvalContext(policy, { ruleAction, ruleReason }),
		);
	}
	if (config.mcpRulesInvalid) return { action: "deny" as const, reason: "invalid MCP rule configuration" };
	const input = call.input ?? {};
	const deny = config.mcpRules.deny.find((r) => mcpRuleMatches(r, call.tool, input));
	const ask = !deny ? config.mcpRules.ask.find((r) => mcpRuleMatches(r, call.tool, input)) : undefined;
	const allow = !deny && !ask ? config.mcpRules.allow.find((r) => mcpRuleMatches(r, call.tool, input)) : undefined;
	const ruleAction = deny ? "deny" as const : ask ? "ask" as const : allow ? "allow" as const : undefined;
	const ruleReason = deny ? `matched MCP deny rule '${deny.raw}'` : ask ? `matched MCP ask rule '${ask.raw}'` : allow ? `matched MCP allow rule '${allow.raw}'` : undefined;
	return evaluateEffect(
		{ kind: call.kind, tool: call.tool },
		toEffectEvalContext(policy, { ruleAction, ruleReason }),
	);
}

function validateRemoteSave(
	call: Extract<GuardCall, { kind: "web-fetch" | "remote-read" | "remote-write" }>,
	policy: PolicyState,
	intent: "allow" | "deny",
	rules: readonly string[],
	kind: "web-fetch" | "mcp",
	label: string,
): ValidationResult {
	const merged = withAddedTopLevelRules(policy.config, intent, rules, { requireKind: kind, label });
	if (!merged.ok) return merged;
	const decision = decideRemoteCallForSave(call, { ...policy, config: merged.config });
	if (decision.action === intent) return { ok: true };
	return {
		ok: false,
		error: intent === "allow"
			? `the edited rules would not allow this ${label} call (still: ${decision.reason})`
			: `the edited rules would not deny this ${label} call (${decision.reason})`,
	};
}

/** Validate a hypothetical web_fetch rule merge against the original call. */
export function validateWebFetchSave(
	call: Extract<GuardCall, { kind: "web-fetch" }>,
	policy: PolicyState,
	intent: "allow" | "deny",
	rules: readonly string[],
): ValidationResult {
	return validateRemoteSave(call, policy, intent, rules, "web-fetch", "web_fetch");
}

/** Validate a hypothetical MCP rule merge against the original call. */
export function validateMcpSave(
	call: Extract<GuardCall, { kind: "remote-read" | "remote-write" }>,
	policy: PolicyState,
	intent: "allow" | "deny",
	rules: readonly string[],
): ValidationResult {
	return validateRemoteSave(call, policy, intent, rules, "mcp", "MCP");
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
		} else if (expectedTool === "exec" && parsed.kind === "exec") {
			if (!seen.has(parsed.raw)) {
				seen.add(parsed.raw);
				rules.push(parsed.raw);
				const pattern = parsed.rule.pattern;
				const match =
					pattern === undefined
						? undefined
						: pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")
							? "regex"
							: pattern.includes("*") || pattern.includes("?")
								? "glob"
								: "exact";
				parsedRules.push(pattern === undefined ? { tool: "exec" } : { tool: "exec", subject: pattern, match });
			}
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
	if (/[\x00-\x1f\x7f]/.test(trimmed)) return { ok: false, error: "the read root cannot contain tabs or control characters" };
	// Expand a leading ~ (normalizeMatchPath does not expand it).
	const expanded = trimmed === "~" || trimmed.startsWith("~/") ? `${homedir()}${trimmed.slice(1)}` : trimmed;
	return { ok: true, root: normalizeMatchPath(expanded, cwd) };
}
