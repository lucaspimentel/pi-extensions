/**
 * Guard v2 host-shell evaluation: splits bash commands via shellast.ts, checks
 * read-only tier, secret-mask arguments, redirect-aware allow rules, and
 * delegates per-step policy evaluation to `evaluateEffect` in `effects.ts`.
 */

import {
	hasBlockingInputRedirect,
	hasTopLevelFileRedirect,
	hasWritableRedirect,
	isNoopCd,
	isReadOnlyBashArgv,
	stripLineContinuations,
	validatorApprovedBashArgv,
	type StructuredRedirect,
} from "./bashtier.ts";
import type { ResolvedGuardConfig } from "./config.ts";
import { effectiveReadRoots, evaluateEffect, maskedReadPathReason, toEffectEvalContext, type PolicyState } from "./effects.ts";
import { DEFAULT_MASK_EXCEPTIONS, DEFAULT_MASK_PATTERNS, isMaskedName } from "./names.ts";
import type { Profile } from "./profiles.ts";
import { parseRule, ruleMatches, rulePatternAllowsRedirect, ruleToolForNamespace } from "./rules.ts";
import { stripTimeoutPrefix, stripTrailingHarmlessRedirects, type BreakdownReliability } from "./shell-text.ts";
import { rawScanTokens, shellAnalysisCauseReason, shellAstStatus, type ShellCommandAnalysis } from "./shellast.ts";

export type { BreakdownReliability };

export type DecisionAction = "allow" | "prompt" | "deny";

export interface Decision {
	action: DecisionAction;
	reason: string;
	headline?: string;
	nonInteractive?: true;
	provenance?: "explicit-ask" | "fallback";
	matchedRule?: string;
}

export interface HostShellStep {
	occurrenceId: number;
	display: string;
	subject: string | null;
	rawSubject: string;
	allowSubject: string | null;
	requiresRedirectAwareAllow: boolean;
	decision: Decision;
}

export interface HostShellExplanation {
	decision: Decision;
	steps: HostShellStep[];
	rawDenyRule?: string;
	rawAskRule?: string;
	splitCause?: string;
	failingSub?: string;
	breakdown: BreakdownReliability;
}

export interface HostShellCallInput {
	kind?: "host-shell";
	shell: "host-bash" | "pwsh";
	command: string;
}

function stripSurroundingQuotes(s: string): string {
	if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
		return s.slice(1, -1);
	}
	return s;
}

function tokenSecretMaskReason(tok: string, config: ResolvedGuardConfig): string | null {
	if (!tok) return null;
	let candidate = tok;
	if (tok.startsWith("-")) {
		const eq = tok.indexOf("=");
		if (eq <= 0) return null;
		candidate = tok.slice(eq + 1);
	}
	candidate = stripSurroundingQuotes(candidate);
	if (!candidate || /[`$(){}|&;<>]/.test(candidate)) return null;
	// Pure jq bracket filters like `.[0]`, `.[].key`, `.items[]`, `.items[].key` are not file globs.
	if (candidate.startsWith(".[") || (/^\.[^/]*\[\]/.test(candidate))) return null;
	const base = candidate.replace(/\\/g, "/").split("/").filter((p) => p.length > 0).pop() ?? candidate;
	const patterns = [...DEFAULT_MASK_PATTERNS, ...config.secretMasks];
	const exceptions = [...DEFAULT_MASK_EXCEPTIONS, ...config.secretMaskExceptions];
	const strippedGlob = base.replace(/[*?]+$/, "");
	if (
		isMaskedName(base, patterns, exceptions)
		|| (strippedGlob.length > 0 && strippedGlob !== base && isMaskedName(strippedGlob, patterns, exceptions))
	) {
		return `command argument matches secret mask pattern (${base})`;
	}
	return null;
}

/**
 * Basenames of a host command's non-flag tokens (plus `--flag=VALUE` values and
 * redirect targets) that match a secret-mask pattern: a file argument like
 * `.env` or `server.pem` hard-denies execution.
 */
export function maskArgumentVeto(
	argv: readonly string[],
	config: ResolvedGuardConfig,
	redirects?: readonly StructuredRedirect[],
): string | null {
	for (const tok of argv.slice(1)) {
		const reason = tokenSecretMaskReason(tok, config);
		if (reason !== null) return reason;
	}
	if (redirects) {
		for (const redirect of redirects) {
			if (redirect.target === null) continue;
			const target = stripSurroundingQuotes(redirect.target);
			const reason = maskedReadPathReason(target, config);
			if (reason !== null) return reason;
		}
	}
	return null;
}

function analysisHasSecretToken(analysis: ShellCommandAnalysis | null, fallbackCmd: string, config: ResolvedGuardConfig): boolean {
	const tokens = analysis?.allWordAndRedirectTokens ?? rawScanTokens(fallbackCmd);
	for (const tok of tokens) {
		if (tokenSecretMaskReason(tok, config) !== null) return true;
	}
	return false;
}

/**
 * Host-tier vetoes applied BEFORE the read-only tier for bash.
 * Returns a veto reason or null.
 */
export function hostTierVetoReason(
	argv: readonly string[],
	hasParameterExpansion: boolean,
	config: ResolvedGuardConfig,
): string | null {
	const first = (argv[0] ?? "").toLowerCase();
	if (first === "env" || first === "printenv") return "env/printenv removed from the host tier (host environment holds tokens)";
	if (hasParameterExpansion) return "$ expansion vetoes host-tier auto-allow";
	const mask = maskArgumentVeto(argv, config);
	if (mask) return mask;
	return null;
}

function matchedHostShellRule(
	list: readonly string[],
	shell: "host-bash" | "pwsh",
	commands: readonly (string | null)[],
	cwd: string,
): string | undefined {
	const tool = ruleToolForNamespace(shell);
	for (const raw of list) {
		const rule = parseRule(raw);
		if (rule && commands.some((command) => command !== null && ruleMatches(rule, tool, { command }, cwd))) return raw;
	}
	return undefined;
}

interface HostTierInput {
	tierNoopCdSubject: string;
	argv: readonly string[];
	redirects: readonly StructuredRedirect[];
	hasParameterExpansion: boolean;
	pureAssignment: boolean;
	requiresRedirectAwareAllow: boolean;
}

function hostTierAllowReason(step: HostTierInput, config: ResolvedGuardConfig): string | null {
	if (hostTierVetoReason(step.argv, step.hasParameterExpansion, config) !== null) return null;
	if (step.requiresRedirectAwareAllow) return null;
	const hasInput = hasBlockingInputRedirect(step.redirects);
	const readRoots = effectiveReadRoots(config);
	if (isReadOnlyBashArgv(step.argv, config.cwd, readRoots, hasInput)) {
		return "read-only host command (tightened tier)";
	}
	if (hasInput) return null;
	const validatorReason = validatorApprovedBashArgv(step.argv, config.cwd, config.bashValidators, readRoots);
	if (validatorReason !== null) return validatorReason;
	if (isNoopCd(step.tierNoopCdSubject, config.cwd)) return "no-op cd";
	if (step.pureAssignment) return "pure shell variable assignment";
	return null;
}

function readonlyTierReason(analysis: ShellCommandAnalysis | null, config: ResolvedGuardConfig): string | null {
	if (analysis === null || analysis.cause !== null || analysis.calls.length !== 1) return null;
	const call = analysis.calls[0];
	if (!call.complete) return null;
	const tier = hostTierAllowReason({
		tierNoopCdSubject: call.tierNoopCdSubject,
		argv: call.argv,
		redirects: call.redirects,
		hasParameterExpansion: call.hasParameterExpansion,
		pureAssignment: call.pureAssignment,
		requiresRedirectAwareAllow: hasWritableRedirect(call.redirects, [], { cwd: config.cwd }),
	}, config);
	return tier === null ? null : `${tier} (readonly)`;
}

function finalizeDecision(decision: Decision, interactive: boolean): Decision {
	if (decision.action === "prompt" && !interactive) {
		return {
			...decision,
			action: "deny",
			reason: `${decision.reason} (non-interactive session)`,
			nonInteractive: true,
		};
	}
	return decision;
}

interface EvaluableStep {
	subject: string | null;
	allowSubject: string | null;
	rawSubject: string;
	tierNoopCdSubject: string;
	argv: readonly string[];
	redirects: readonly StructuredRedirect[];
	hasParameterExpansion: boolean;
	hasActiveExpansion: boolean;
	pureAssignment: boolean;
	requiresRedirectAwareAllow: boolean;
	incompleteReason: string | null;
}

function evaluateHostShellSub(
	step: EvaluableStep,
	policy: PolicyState,
	shell: "host-bash" | "pwsh",
): { decision: Decision; subject: string | null; allowSubject: string | null; requiresRedirectAwareAllow: boolean } {
	const { config, profile, interactive } = policy;
	const tool = ruleToolForNamespace(shell);
	const cmd = step.subject;
	const subject = cmd;
	const requiresRedirectAwareAllow = step.requiresRedirectAwareAllow;
	const allowSubject = requiresRedirectAwareAllow
		? cmd
		: shell === "host-bash" && cmd !== null
			? stripTrailingHarmlessRedirects(cmd, true)
			: step.allowSubject;

	const hasSecretArg = maskArgumentVeto(step.argv, config, step.redirects) !== null;
	const denyRule = matchedHostShellRule(config.hostBash.deny, shell, [cmd, step.rawSubject], config.cwd);
	if (denyRule !== undefined) {
		const d = evaluateEffect(
			{ kind: "bash", readOnlyTier: false, hasSecretArg, command: cmd ?? step.rawSubject },
			toEffectEvalContext(policy, { ruleAction: "deny", ruleReason: `matched ${tool} deny rule '${denyRule}'` }),
		);
		return { decision: { ...d, matchedRule: denyRule }, subject, allowSubject, requiresRedirectAwareAllow };
	}

	const askRule = matchedHostShellRule(config.hostBash.ask, shell, [cmd, step.rawSubject], config.cwd);
	if (askRule !== undefined) {
		const d = evaluateEffect(
			{ kind: "bash", readOnlyTier: false, hasSecretArg, command: cmd ?? step.rawSubject },
			toEffectEvalContext(policy, { ruleAction: "ask", ruleReason: `matched ${tool} ask rule '${askRule}'` }),
		);
		return {
			decision: d.action === "deny" && !d.nonInteractive
				? d
				: { ...d, matchedRule: askRule, provenance: "explicit-ask" },
			subject,
			allowSubject,
			requiresRedirectAwareAllow,
		};
	}

	// Secret-mask argument check runs before incomplete/yolo/tier/allow.
	if (hasSecretArg) {
		const d = evaluateEffect(
			{ kind: "bash", readOnlyTier: false, hasSecretArg: true, command: cmd ?? step.rawSubject },
			toEffectEvalContext(policy),
		);
		return { decision: d, subject, allowSubject, requiresRedirectAwareAllow };
	}

	if (profile === "yolo") {
		const d = evaluateEffect(
			{ kind: "bash", readOnlyTier: false, hasSecretArg: false, command: cmd ?? step.rawSubject },
			toEffectEvalContext(policy),
		);
		return { decision: d, subject, allowSubject, requiresRedirectAwareAllow };
	}

	// An incomplete step cannot be authorized by the tier or persistent allow rules.
	if (step.incompleteReason !== null || cmd === null) {
		const d = evaluateEffect(
			{ kind: "bash", readOnlyTier: false, hasSecretArg: false, command: cmd ?? step.rawSubject },
			toEffectEvalContext(policy),
		);
		const reason = d.action === "allow" ? d.reason : (step.incompleteReason ?? "the command has no rule subject");
		return {
			decision: finalizeDecision({ action: d.action, reason }, interactive),
			subject,
			allowSubject,
			requiresRedirectAwareAllow,
		};
	}

	if (shell === "host-bash") {
		const tier = hostTierAllowReason(step, config);
		if (tier !== null) {
			const d = evaluateEffect(
				{ kind: "bash", readOnlyTier: true, hasSecretArg: false, command: cmd },
				toEffectEvalContext(policy),
			);
			return {
				decision: d.action === "allow" ? { action: "allow", reason: tier } : d,
				subject,
				allowSubject,
				requiresRedirectAwareAllow,
			};
		}
	}

	if (requiresRedirectAwareAllow) {
		if (step.hasActiveExpansion) {
			const d = evaluateEffect(
				{ kind: "bash", readOnlyTier: false, hasSecretArg: false, command: cmd },
				toEffectEvalContext(policy),
			);
			if (d.action === "allow") return { decision: d, subject, allowSubject, requiresRedirectAwareAllow };
			return {
				decision: finalizeDecision({
					action: "prompt",
					reason: "active shell expansion cannot be authorized by an allow rule",
				}, interactive),
				subject,
				allowSubject,
				requiresRedirectAwareAllow,
			};
		}
		for (const raw of config.hostBash.allow) {
			const rule = parseRule(raw);
			if (rule && rulePatternAllowsRedirect(rule) && ruleMatches(rule, tool, { command: cmd }, config.cwd)) {
				const d = evaluateEffect(
					{ kind: "bash", readOnlyTier: false, hasSecretArg: false, command: cmd },
					toEffectEvalContext(policy, { ruleAction: "allow", ruleReason: `matched redirect-aware allow rule '${raw}'` }),
				);
				return { decision: { ...d, matchedRule: raw }, subject, allowSubject, requiresRedirectAwareAllow };
			}
		}
		const d = evaluateEffect(
			{ kind: "bash", readOnlyTier: false, hasSecretArg: false, command: cmd },
			toEffectEvalContext(policy),
		);
		if (d.action === "allow") return { decision: d, subject, allowSubject, requiresRedirectAwareAllow };
		return {
			decision: finalizeDecision({
				action: "prompt",
				reason: "file redirect requires a redirect-aware allow rule (a pattern containing '>')",
			}, interactive),
			subject,
			allowSubject,
			requiresRedirectAwareAllow,
		};
	}

	const allowRule = matchedHostShellRule(config.hostBash.allow, shell, [allowSubject], config.cwd);
	if (allowRule !== undefined && !step.hasActiveExpansion) {
		const d = evaluateEffect(
			{ kind: "bash", readOnlyTier: false, hasSecretArg: false, command: cmd },
			toEffectEvalContext(policy, { ruleAction: "allow", ruleReason: `matched ${tool} allow rule '${allowRule}'` }),
		);
		return { decision: { ...d, matchedRule: allowRule }, subject, allowSubject, requiresRedirectAwareAllow };
	}

	const d = evaluateEffect(
		{ kind: "bash", readOnlyTier: false, hasSecretArg: false, command: cmd },
		toEffectEvalContext(policy),
	);
	if (allowRule !== undefined && step.hasActiveExpansion && d.action !== "allow") {
		return {
			decision: finalizeDecision({
				action: "prompt",
				reason: `host shell: prompts in this profile (allow rule '${allowRule}' cannot authorize active shell expansion)`,
			}, interactive),
			subject,
			allowSubject,
			requiresRedirectAwareAllow,
		};
	}
	return { decision: d, subject, allowSubject, requiresRedirectAwareAllow };
}

function evaluateHostShell(
	call: HostShellCallInput,
	policy: PolicyState,
	analysis: ShellCommandAnalysis | null,
): HostShellExplanation {
	const { profile, config, interactive } = policy;
	const shell = call.shell;
	const tool = ruleToolForNamespace(shell);

	if (config.hostShellRulesInvalid) {
		return { decision: { action: "deny", reason: "invalid host-shell rule configuration" }, steps: [], breakdown: { available: false, reason: "invalid host-shell rule configuration" } };
	}

	const cmd = stripLineContinuations(call.command);
	const rawDeny = matchedHostShellRule(config.hostBash.deny, shell, [cmd], config.cwd);
	if (rawDeny !== undefined) {
		return {
			decision: { action: "deny", reason: `matched ${tool} deny rule '${rawDeny}'`, matchedRule: rawDeny },
			steps: [],
			rawDenyRule: rawDeny,
			breakdown: { available: false, reason: "a whole-command deny rule matched" },
		};
	}

	if (profile === "readonly") {
		if (shell === "host-bash") {
			const readonlyBreakdown: BreakdownReliability = { available: false, reason: "readonly runs a whole-command read-only-tier check" };
			if (call.command.trim() === "") {
				return { decision: { action: "deny", reason: "readonly: no command to prove read-only" }, steps: [], breakdown: readonlyBreakdown };
			}
			for (const c of analysis?.calls ?? []) {
				const stepDeny = matchedHostShellRule(config.hostBash.deny, shell, [c.subject, c.rawSubject], config.cwd);
				if (stepDeny !== undefined) {
					return { decision: { action: "deny", reason: `matched ${tool} deny rule '${stepDeny}'`, matchedRule: stepDeny }, steps: [], breakdown: readonlyBreakdown };
				}
			}
			if (analysis?.calls.some((c) => maskArgumentVeto(c.argv, config, c.redirects) !== null) || analysisHasSecretToken(analysis, cmd, config)) {
				return { decision: { action: "deny", reason: "bash argument matches secret mask" }, steps: [], breakdown: readonlyBreakdown };
			}
			const tier = readonlyTierReason(analysis, config);
			if (tier !== null) {
				const d = evaluateEffect({ kind: "bash", readOnlyTier: true, hasSecretArg: false, command: call.command }, toEffectEvalContext(policy));
				return { decision: d.action === "allow" ? { action: "allow", reason: tier } : d, steps: [], breakdown: readonlyBreakdown };
			}
			return { decision: { action: "deny", reason: "readonly: only read-only-tier commands run" }, steps: [], breakdown: readonlyBreakdown };
		}
		return { decision: { action: "deny", reason: "host shell: denied in readonly (rules are ignored)" }, steps: [], breakdown: { available: false, reason: "readonly denies host execution regardless of steps" } };
	}

	const rawAsk = matchedHostShellRule(config.hostBash.ask, shell, [cmd], config.cwd);

	if (shell === "pwsh") return evaluatePwshCommand(cmd, policy);

	if (analysis == null || analysis.cause !== null) {
		const reason = analysis?.reason ?? shellAstStatus().diagnostic ?? "the bash parser is unavailable";
		const offending = analysis?.calls.find((c) => !c.complete)?.rawSubject;
		const breakdown: BreakdownReliability = offending === undefined ? { available: false, reason } : { available: false, reason, offending };
		const hasSecretArg = (analysis?.calls.some((c) => maskArgumentVeto(c.argv, config, c.redirects) !== null) ?? false)
			|| analysisHasSecretToken(analysis, cmd, config);
		if (hasSecretArg) {
			return { decision: { action: "deny", reason: "bash argument matches secret mask" }, steps: [], splitCause: reason, breakdown };
		}
		if (rawAsk !== undefined) {
			return {
				decision: finalizeDecision({ action: "prompt", reason: `matched ${tool} ask rule '${rawAsk}'`, matchedRule: rawAsk, provenance: "explicit-ask" }, interactive),
				steps: [],
				rawAskRule: rawAsk,
				splitCause: reason,
				breakdown,
			};
		}
		const d = evaluateEffect(
			{ kind: "bash", readOnlyTier: false, hasSecretArg: false, command: cmd },
			toEffectEvalContext(policy),
		);
		return {
			decision: d.action === "allow" ? d : finalizeDecision({ action: d.action, reason }, interactive),
			steps: [],
			splitCause: reason,
			breakdown,
		};
	}

	const evaluations = analysis.calls.map((c) => ({
		sub: c.rawSubject,
		ev: evaluateHostShellSub({
			subject: c.subject,
			allowSubject: c.allowSubject,
			rawSubject: c.rawSubject,
			tierNoopCdSubject: c.tierNoopCdSubject,
			argv: c.argv,
			redirects: c.redirects,
			hasParameterExpansion: c.hasParameterExpansion,
			hasActiveExpansion: c.hasActiveExpansion,
			pureAssignment: c.pureAssignment,
			requiresRedirectAwareAllow: hasWritableRedirect(c.redirects, config.writeRoots, { cwd: config.cwd }),
			incompleteReason: c.complete ? null : shellAnalysisCauseReason(c.cause ?? "unrecognized-node"),
		}, policy, shell),
	}));

	const incompleteCall = analysis.calls.find((c) => !c.complete);
	const reliability: BreakdownReliability = incompleteCall === undefined
		? { available: analysis.calls.length > 0 }
		: { available: false, reason: shellAnalysisCauseReason(incompleteCall.cause ?? "unrecognized-node"), offending: incompleteCall.rawSubject };
	const toStep = (i: number, e: { sub: string; ev: ReturnType<typeof evaluateHostShellSub> }): HostShellStep => ({
		occurrenceId: i,
		display: e.sub,
		rawSubject: e.sub,
		subject: e.ev.subject,
		allowSubject: e.ev.allowSubject,
		requiresRedirectAwareAllow: e.ev.requiresRedirectAwareAllow,
		decision: e.ev.decision,
	});

	if (evaluations.length === 1) {
		const e = evaluations[0];
		const decision = e.ev.decision.action !== "deny" && rawAsk !== undefined
			? finalizeDecision({ action: "prompt", reason: `matched ${tool} ask rule '${rawAsk}'`, matchedRule: rawAsk, provenance: "explicit-ask" }, interactive)
			: e.ev.decision;
		return { decision, steps: [toStep(0, e)], rawAskRule: rawAsk, breakdown: reliability };
	}

	if (!evaluations.some((e) => e.ev.decision.action === "deny" && !e.ev.decision.nonInteractive) && rawAsk !== undefined) {
		return {
			decision: finalizeDecision({ action: "prompt", reason: `matched ${tool} ask rule '${rawAsk}'`, matchedRule: rawAsk, provenance: "explicit-ask" }, interactive),
			steps: evaluations.map((e, i) => toStep(i, e)),
			rawAskRule: rawAsk,
			breakdown: reliability,
		};
	}

	const worst =
		evaluations.find((e) => e.ev.decision.action === "deny") ??
		evaluations.find((e) => e.ev.decision.action === "prompt") ??
		evaluations[0];
	if (worst.ev.decision.action !== "deny" && analysisHasSecretToken(analysis, cmd, config)) {
		return {
			decision: { action: "deny", reason: "bash argument matches secret mask" },
			steps: evaluations.map((e, i) => toStep(i, e)),
			rawAskRule: rawAsk,
			breakdown: reliability,
		};
	}
	const decision: Decision = {
		action: worst.ev.decision.action,
		matchedRule: worst.ev.decision.matchedRule,
		reason: `subcommand '${worst.sub}': ${worst.ev.decision.reason}`,
		...(worst.ev.decision.nonInteractive ? { nonInteractive: true as const } : {}),
		provenance: evaluations.some((e) => e.ev.decision.provenance === "explicit-ask") ? "explicit-ask" : worst.ev.decision.provenance,
	};
	return { decision, steps: evaluations.map((e, i) => toStep(i, e)), rawAskRule: rawAsk, failingSub: worst.sub, breakdown: reliability };
}

function evaluatePwshCommand(cmd: string, policy: PolicyState): HostShellExplanation {
	const breakdown: BreakdownReliability = { available: false, reason: "PowerShell commands are evaluated as one whole command (no per-step breakdown)" };
	const malformed = pwshMalformedReason(cmd);
	const subject = stripTimeoutPrefix(stripLineContinuations(cmd).trim());
	const requiresRedirectAwareAllow = hasTopLevelFileRedirect(cmd, policy.config.writeRoots, { cwd: policy.config.cwd });
	const ev = evaluateHostShellSub({
		subject,
		allowSubject: requiresRedirectAwareAllow ? subject : stripTrailingHarmlessRedirects(subject),
		rawSubject: subject,
		tierNoopCdSubject: subject,
		argv: ["", ...rawScanTokens(cmd)],
		redirects: [],
		hasParameterExpansion: false,
		hasActiveExpansion: false,
		pureAssignment: false,
		requiresRedirectAwareAllow,
		incompleteReason: malformed,
	}, policy, "pwsh");
	if (malformed !== null) return { decision: ev.decision, steps: [], splitCause: malformed, breakdown };
	const step: HostShellStep = {
		occurrenceId: 0,
		display: cmd,
		rawSubject: subject,
		subject: ev.subject,
		allowSubject: ev.allowSubject,
		requiresRedirectAwareAllow: ev.requiresRedirectAwareAllow,
		decision: ev.decision,
	};
	return { decision: ev.decision, steps: [step], breakdown };
}

function pwshMalformedReason(cmd: string): string | null {
	let inSingle = false;
	let inDouble = false;
	let i = 0;
	while (i < cmd.length) {
		const ch = cmd[i];
		if (ch === "\\" && !inSingle) { i += 2; continue; }
		if (ch === "'" && !inDouble) { inSingle = !inSingle; i++; continue; }
		if (ch === '"' && !inSingle) { inDouble = !inDouble; i++; continue; }
		i++;
	}
	return inSingle || inDouble ? "the PowerShell command has an unterminated quote" : null;
}

export function decideHostShellCommand(
	call: HostShellCallInput,
	policy: PolicyState,
	analysis: ShellCommandAnalysis | null,
): Decision {
	return evaluateHostShell(call, policy, analysis).decision;
}

export function explainHostShellCommand(
	call: HostShellCallInput,
	policy: PolicyState,
	analysis: ShellCommandAnalysis | null,
): HostShellExplanation {
	return evaluateHostShell(call, policy, analysis);
}

export const SWITCH_CANDIDATES: readonly Profile[] = ["work"];

export function qualifyingSwitchRungs(
	call: HostShellCallInput,
	policy: PolicyState,
	analysis: ShellCommandAnalysis | null,
): Profile[] {
	return SWITCH_CANDIDATES.filter((rung) =>
		rung !== policy.profile && decideHostShellCommand(call, { ...policy, profile: rung }, analysis).action === "allow");
}
