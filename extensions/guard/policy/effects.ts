/**
 * Guard v2 uniform typed-effect policy engine (docs/guard-v2-design.md §4).
 *
 * Every tool call projects to one or more typed effects; multi-effect calls
 * aggregate as deny > prompt > allow. Non-interactive prompts collapse to
 * deny with nonInteractive: true.
 */

import { homedir } from "node:os";
import type { ResolvedGuardConfig } from "./config.ts";
import { pathInsideAllowedRoots } from "./bashtier.ts";
import { DEFAULT_MASK_EXCEPTIONS, DEFAULT_MASK_PATTERNS, isMaskedName } from "./names.ts";
import { discoverWorkspaceRoots, inGitRepo as probeInGitRepo, normalizeMatchPath, normalizeRootList } from "./paths.ts";
import type { Profile } from "./profiles.ts";
import { makeIsProtectedPath } from "./protected.ts";
import { execRuleMatches } from "./rules.ts";

export type PolicyEffect = (
	| { kind: "read"; path: string }
	| { kind: "secret-read"; path: string }
	| { kind: "write-reversible"; path: string }
	| { kind: "write-destructive"; path: string }
	| { kind: "remote-read"; tool: string; url?: string; unallowlistedWebFetch?: boolean }
	| { kind: "remote-write"; tool: string; target?: string }
	| { kind: "bash"; readOnlyTier: boolean; hasSecretArg?: boolean; command?: string }
	| { kind: "exec"; commandLine: string; args?: readonly string[]; hasSecretArg?: boolean }
	| { kind: "meta"; tool: string }
) & {
	/** Optional per-effect rule verdict (preferred over ctx.ruleAction in multi-effect calls). */
	ruleAction?: "allow" | "ask" | "deny";
	ruleReason?: string;
};

export interface EffectEvalContext {
	profile: Profile;
	sandbox: boolean;
	interactive: boolean;
	cwd: string;
	config: ResolvedGuardConfig;
	/** Optional precomputed workspace roots; defaults to discoverWorkspaceRoots(cwd). */
	workspaceRoots?: readonly string[];
	/** Optional override for git-repo reversibility check; defaults to inGitRepo(cwd). */
	inGitRepo?: boolean;
	/** Optional explicit rule verdict for this effect (deny > ask > allow). */
	ruleAction?: "allow" | "ask" | "deny";
	ruleReason?: string;
}

export interface EffectDecision {
	action: "allow" | "prompt" | "deny";
	reason: string;
	nonInteractive?: true;
}

function finalize(decision: EffectDecision, interactive: boolean): EffectDecision {
	if (decision.action === "prompt" && !interactive) {
		return {
			action: "deny",
			reason: `${decision.reason} (non-interactive session)`,
			nonInteractive: true,
		};
	}
	return decision;
}

function isPathSecretMasked(path: string, config: ResolvedGuardConfig, cwd: string): boolean {
	const norm = normalizeMatchPath(path, cwd);
	const base = norm.replace(/\\/g, "/").split("/").filter((p) => p.length > 0).pop();
	if (!base) return false;
	return isMaskedName(
		base,
		[...DEFAULT_MASK_PATTERNS, ...config.secretMasks],
		[...DEFAULT_MASK_EXCEPTIONS, ...config.secretMaskExceptions],
	);
}

function execArgHasSecret(
	effect: Extract<PolicyEffect, { kind: "exec" }>,
	config: ResolvedGuardConfig,
	cwd: string,
): boolean {
	if (effect.hasSecretArg) return true;
	if (!effect.args) return false;
	for (const tok of effect.args) {
		if (!tok) continue;
		if (isPathSecretMasked(tok, config, cwd)) return true;
		if (tok.startsWith("-")) {
			const eq = tok.indexOf("=");
			if (eq > 0 && isPathSecretMasked(tok.slice(eq + 1), config, cwd)) return true;
		}
	}
	return false;
}

function evalExecRules(commandLine: string, config: ResolvedGuardConfig): { action: "allow" | "ask" | "deny"; reason: string } | null {
	for (const rule of config.execRules.deny) {
		if (execRuleMatches(rule, commandLine)) return { action: "deny", reason: `denied by rule: ${rule.raw}` };
	}
	if (config.execRulesInvalid) {
		return { action: "deny", reason: "exec rules invalid; failing closed to deny" };
	}
	for (const rule of config.execRules.ask) {
		if (execRuleMatches(rule, commandLine)) return { action: "ask", reason: `asked by rule: ${rule.raw}` };
	}
	for (const rule of config.execRules.allow) {
		if (execRuleMatches(rule, commandLine)) return { action: "allow", reason: `allowed by rule: ${rule.raw}` };
	}
	return null;
}

function rawEvaluateEffect(effect: PolicyEffect, ctx: EffectEvalContext): EffectDecision {
	const home = homedir();
	const workspaceRoots = ctx.workspaceRoots ?? discoverWorkspaceRoots(ctx.cwd);
	const readRoots = [...workspaceRoots, ...normalizeRootList(ctx.config.readRoots, ctx.cwd, home)];
	const writeRoots = [...workspaceRoots, ...normalizeRootList(ctx.config.writeRoots, ctx.cwd, home)];
	const isProtected = makeIsProtectedPath(ctx.config, workspaceRoots);
	const ruleAction = effect.ruleAction ?? ctx.ruleAction;
	const ruleReason = effect.ruleReason ?? ctx.ruleReason;

	// Secret-read is a hard deny in ALL profiles (including yolo), unless
	// exempted by secretMaskExceptions.
	if (effect.kind === "secret-read") {
		if (isPathSecretMasked(effect.path, ctx.config, ctx.cwd)) {
			return { action: "deny", reason: `secret-read blocked by secret mask (${effect.path})` };
		}
		// Exempted via secretMaskExceptions: treat as normal read.
		return rawEvaluateEffect({ kind: "read", path: effect.path, ruleAction, ruleReason }, ctx);
	}

	if (effect.kind === "read") {
		if (isPathSecretMasked(effect.path, ctx.config, ctx.cwd)) {
			return { action: "deny", reason: `secret-read blocked by secret mask (${effect.path})` };
		}
		if (ruleAction === "deny") return { action: "deny", reason: ruleReason ?? "denied by rule" };
		if (ruleAction === "ask") return { action: "prompt", reason: ruleReason ?? "asked by rule" };
		if (ctx.profile === "yolo") return { action: "allow", reason: "read allowed in yolo" };
		if (ruleAction === "allow") return { action: "allow", reason: ruleReason ?? "allowed by rule" };
		if (pathInsideAllowedRoots(effect.path, ctx.cwd, readRoots)) {
			return { action: "allow", reason: "read inside workspace/read roots" };
		}
		return { action: "prompt", reason: `read outside workspace/read roots (${effect.path})` };
	}

	if (effect.kind === "write-reversible" || effect.kind === "write-destructive") {
		if (ruleAction === "deny") return { action: "deny", reason: ruleReason ?? "denied by rule" };
		if (ctx.profile === "readonly") {
			return { action: "deny", reason: `${effect.kind} denied in readonly` };
		}
		if (ruleAction === "ask") return { action: "prompt", reason: ruleReason ?? "asked by rule" };
		if (ctx.profile === "yolo") return { action: "allow", reason: `${effect.kind} allowed in yolo` };

		// work profile (solo or sandbox)
		const protectedHit = isProtected(effect.path) || isPathSecretMasked(effect.path, ctx.config, ctx.cwd);
		if (protectedHit) {
			return { action: "prompt", reason: `protected path write (${effect.path})` };
		}
		const inWriteRoots = pathInsideAllowedRoots(effect.path, ctx.cwd, writeRoots);
		if (!inWriteRoots) {
			return { action: "prompt", reason: `write outside workspace/write roots (${effect.path})` };
		}
		if (ctx.sandbox) {
			return { action: "allow", reason: `${effect.kind} allowed in sandbox` };
		}
		if (ruleAction === "allow") {
			return { action: "allow", reason: ruleReason ?? "allowed by rule" };
		}
		if (effect.kind === "write-destructive") {
			return { action: "prompt", reason: `destructive write (${effect.path})` };
		}
		const inRepo = ctx.inGitRepo ?? probeInGitRepo(ctx.cwd);
		if (inRepo) {
			return { action: "allow", reason: "reversible write inside git repository" };
		}
		return { action: "prompt", reason: `write in non-git directory (${effect.path})` };
	}

	if (effect.kind === "remote-read") {
		if (ruleAction === "deny") return { action: "deny", reason: ruleReason ?? "denied by rule" };
		if (ruleAction === "ask") return { action: "prompt", reason: ruleReason ?? "asked by rule" };
		if (ctx.profile === "yolo") return { action: "allow", reason: "remote-read allowed in yolo" };
		if (effect.unallowlistedWebFetch) {
			if (ruleAction === "allow") return { action: "allow", reason: ruleReason ?? "allowed by rule" };
			return { action: "prompt", reason: `unallowlisted web_fetch (${effect.url ?? effect.tool})` };
		}
		return { action: "allow", reason: `remote-read allowed (${effect.tool})` };
	}

	if (effect.kind === "remote-write") {
		if (ruleAction === "deny") return { action: "deny", reason: ruleReason ?? "denied by rule" };
		if (ctx.profile === "readonly") return { action: "deny", reason: `remote-write denied in readonly (${effect.tool})` };
		if (ruleAction === "ask") return { action: "prompt", reason: ruleReason ?? "asked by rule" };
		if (ctx.profile === "yolo") return { action: "allow", reason: "remote-write allowed in yolo" };
		if (ruleAction === "allow") return { action: "allow", reason: ruleReason ?? "allowed by rule" };
		return { action: "prompt", reason: `remote-write requires approval (${effect.tool})` };
	}

	if (effect.kind === "bash") {
		if (effect.hasSecretArg) {
			return { action: "deny", reason: "bash argument matches secret mask" };
		}
		if (ruleAction === "deny") return { action: "deny", reason: ruleReason ?? "denied by rule" };
		if (ruleAction === "ask") return { action: "prompt", reason: ruleReason ?? "asked by rule" };
		if (effect.readOnlyTier) {
			return { action: "allow", reason: "bash read-only tier" };
		}
		if (ctx.profile === "readonly") {
			return { action: "deny", reason: "non-read-only bash denied in readonly" };
		}
		if (ctx.profile === "yolo") {
			return { action: "allow", reason: "bash allowed in yolo" };
		}
		if (ruleAction === "allow") {
			return { action: "allow", reason: ruleReason ?? "allowed by rule" };
		}
		if (ctx.sandbox) {
			return { action: "allow", reason: "bash allowed in sandbox" };
		}
		return { action: "prompt", reason: "bash requires approval" };
	}

	if (effect.kind === "exec") {
		if (execArgHasSecret(effect, ctx.config, ctx.cwd)) {
			return { action: "deny", reason: "exec argument matches secret mask" };
		}
		const execRule = evalExecRules(effect.commandLine, ctx.config);
		if (execRule?.action === "deny") return { action: "deny", reason: execRule.reason };
		if (ruleAction === "deny") return { action: "deny", reason: ruleReason ?? "denied by rule" };
		if (ctx.profile === "readonly") return { action: "deny", reason: "exec denied in readonly" };
		if (execRule?.action === "ask") return { action: "prompt", reason: execRule.reason };
		if (ruleAction === "ask") return { action: "prompt", reason: ruleReason ?? "asked by rule" };
		if (ctx.profile === "yolo") return { action: "allow", reason: "exec allowed in yolo" };
		if (execRule?.action === "allow") return { action: "allow", reason: execRule.reason };
		if (ruleAction === "allow") return { action: "allow", reason: ruleReason ?? "allowed by rule" };
		if (ctx.sandbox) return { action: "allow", reason: "exec allowed in sandbox" };
		return { action: "prompt", reason: `exec requires approval (${effect.commandLine})` };
	}

	// meta
	return { action: "allow", reason: `meta tool allowed (${effect.tool})` };
}

export function evaluateEffect(effect: PolicyEffect, ctx: EffectEvalContext): EffectDecision {
	return finalize(rawEvaluateEffect(effect, ctx), ctx.interactive);
}

const ACTION_RANK: Record<EffectDecision["action"], number> = {
	allow: 0,
	prompt: 1,
	deny: 2,
};

export function evaluateEffects(effects: readonly PolicyEffect[], ctx: EffectEvalContext): EffectDecision {
	if (effects.length === 0) {
		return { action: "allow", reason: "no policy effects" };
	}
	const effectCtx = effects.length === 1
		? ctx
		: { ...ctx, ruleAction: undefined, ruleReason: undefined };
	let worst: EffectDecision | null = null;
	for (const effect of effects) {
		const d = evaluateEffect(effect, effectCtx);
		if (!worst || ACTION_RANK[d.action] > ACTION_RANK[worst.action]) {
			worst = d;
		}
	}
	return worst!;
}
