/** Policy primitives for explicitly enrolled structured tools. Adapters are trusted
 * code, but their outputs are checked before they can reach authorization. */
import { toolRuleMatches, type ToolRule } from "./rules.ts";
import type { ResolvedGuardConfig } from "./config.ts";

export type StructuredEffect =
	| { kind: "local-read" | "local-write"; path: string; subject: string }
	| { kind: "remote-write"; subject: string };

export interface StructuredCall {
	/** Stable, adapter-defined encoding of every execution-relevant argument. */
	identity: string;
	effects: readonly StructuredEffect[];
}

export type StructuredAdapter = (input: unknown, cwd: string) => StructuredCall;
export type StructuredRegistry = ReadonlyMap<string, StructuredAdapter>;
/** No future tools are enrolled until their actual schemas and execution semantics exist. */
export const STRUCTURED_ADAPTERS: StructuredRegistry = new Map();

export function adaptStructuredCall(adapter: StructuredAdapter, input: unknown, cwd: string): StructuredCall {
	const call = adapter(input, cwd);
	if (!call || typeof call.identity !== "string" || !call.identity || !Array.isArray(call.effects) || call.effects.length === 0) {
		throw new Error("invalid structured call");
	}
	const effects: StructuredEffect[] = call.effects.map((effect) => {
		if (!effect || typeof effect !== "object" || typeof effect.subject !== "string" || !effect.subject) throw new Error("invalid structured effect");
		if (effect.kind === "remote-write") return { kind: effect.kind, subject: effect.subject };
		if ((effect.kind === "local-read" || effect.kind === "local-write") && typeof effect.path === "string" && effect.path.trim()) {
			return { kind: effect.kind, path: effect.path, subject: effect.subject };
		}
		throw new Error("invalid structured effect path or kind");
	});
	return { identity: call.identity, effects };
}

export interface StructuredDecision {
	action: "allow" | "prompt" | "deny";
	reason: string;
}

/** A safety prompt is independent of rule matching and cannot be cleared by an allow rule. */
export function decideStructuredCall(
	tool: string,
	call: StructuredCall,
	config: ResolvedGuardConfig,
	checkEffect: (effect: StructuredEffect) => StructuredDecision,
): StructuredDecision {
	if (config.toolRulesInvalid) return { action: "deny", reason: "invalid toolRules configuration" };
	let prompt: StructuredDecision | undefined;
	const matches = (rules: readonly ToolRule[], subject: string) => rules.some((rule) => toolRuleMatches(rule, tool, subject));
	for (const effect of call.effects) {
		const safety = checkEffect(effect);
		if (!safety || !["allow", "prompt", "deny"].includes(safety.action) || typeof safety.reason !== "string") {
			throw new Error("invalid structured safety decision");
		}
		if (safety.action === "deny") return safety;
		if (safety.action === "prompt") prompt ??= safety;
		if (matches(config.toolRules.deny, effect.subject)) return { action: "deny", reason: `tool rule denies ${effect.subject}` };
		if (matches(config.toolRules.ask, effect.subject)) prompt ??= { action: "prompt", reason: `tool rule asks for ${effect.subject}` };
		else if (!matches(config.toolRules.allow, effect.subject)) prompt ??= { action: "prompt", reason: `structured tool requires approval: ${effect.subject}` };
	}
	return prompt ?? { action: "allow", reason: "all structured effects allowed" };
}
