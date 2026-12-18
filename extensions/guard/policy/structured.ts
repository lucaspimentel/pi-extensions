/** Policy primitives for explicitly enrolled structured tools. Adapters are trusted
 * code, but their outputs are checked before they can reach authorization. */
import { toolRuleMatches, type ToolRule } from "./rules.ts";
import type { ResolvedGuardConfig } from "./config.ts";
import { evaluateEffect, toEffectEvalContext, type PolicyEffect, type PolicyState } from "./effects.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fsListAdapter, fsManageAdapter } from "../../fs/adapters.ts";
import { gitReadAdapter, gitWriteAdapter } from "../../git-read/adapters.ts";
import { ghWriteAdapter } from "../../gh-read/adapters.ts";
import { execAdapter } from "../../exec/adapters.ts";

export const STRUCTURED_AUTHORIZATION = "guard:structured:authorize";

export interface StructuredGrant {
	readonly policy: PolicyState;
}

interface StructuredAuthorizationRequest {
	tool: string;
	toolCallId: string;
	input: unknown;
	ctx: ExtensionContext;
	signal?: AbortSignal;
}

const STRUCTURED_REQUESTS_KEY = Symbol.for("pi-extensions.guard.structuredRequests.v1");
const STRUCTURED_AUTHORIZER_KEY = Symbol.for("pi-extensions.guard.structuredAuthorizer.v1");

function markAuthorizerRegistered(): void {
	const g = globalThis as Record<symbol, unknown>;
	if (g[STRUCTURED_AUTHORIZER_KEY] === true) return;
	Object.defineProperty(globalThis, STRUCTURED_AUTHORIZER_KEY, {
		value: true,
		writable: false,
		configurable: false,
		enumerable: false,
	});
}

interface PendingStructuredRequest {
	readonly request: Readonly<StructuredAuthorizationRequest>;
	readonly deliver: (promise: Promise<() => StructuredGrant>) => void;
}

function sharedRequestsMap(): WeakMap<object, PendingStructuredRequest> {
	const store = globalThis as Record<symbol, unknown>;
	const existing = store[STRUCTURED_REQUESTS_KEY];
	if (existing !== undefined) {
		if (!(existing instanceof WeakMap) || !Object.isFrozen(existing) || Reflect.ownKeys(existing).length > 0) {
			throw new Error("guard: structured authorization registry tampered");
		}
		return existing as WeakMap<object, PendingStructuredRequest>;
	}
	const created = Object.freeze(new WeakMap<object, PendingStructuredRequest>());
	Object.defineProperty(globalThis, STRUCTURED_REQUESTS_KEY, {
		value: created,
		writable: false,
		configurable: false,
		enumerable: false,
	});
	return created;
}

/** Only Guard's registered handler receives request data; the event carries an opaque token. */
export function structuredAuthorizationHandler(authorize: (request: StructuredAuthorizationRequest) => Promise<() => StructuredGrant>) {
	markAuthorizerRegistered();
	const requests = sharedRequestsMap();
	return (token: unknown): void => {
		if (typeof token !== "object" || token === null) return;
		const pending = requests.get(token);
		if (!pending) return;
		pending.deliver(authorize(pending.request));
	};
}

/** Call from the tool's execute method, after Pi has run all tool_call handlers.
 * Receives the authorized StructuredGrant (including PolicyState) from handoff,
 * or null when no Guard authorizer is loaded in the process. Once Guard has
 * registered, missing or invalid authorization fails closed.
 * Local filesystem adapters additionally need their own symlink/TOCTOU safeguards. */
export async function executeStructured<TInput, TResult>(
	pi: ExtensionAPI, tool: string, toolCallId: string, input: TInput,
	ctx: ExtensionContext, signal: AbortSignal | undefined,
	execute: (snapshot: TInput, grant: StructuredGrant | null) => Promise<TResult>,
): Promise<TResult> {
	const requests = sharedRequestsMap();
	const snapshot = structuredClone(input);
	const token = Object.freeze({});
	let authorizePromise: Promise<() => StructuredGrant> | undefined;
	const deliver = (promise: Promise<() => StructuredGrant>): void => {
		if (authorizePromise !== undefined) {
			void authorizePromise.catch(() => {});
			void promise.catch(() => {});
			authorizePromise = Promise.reject(new Error("guard: multiple structured authorizers"));
			return;
		}
		authorizePromise = promise;
	};
	const entry: PendingStructuredRequest = Object.freeze({
		request: Object.freeze({ tool, toolCallId, input: structuredClone(snapshot), ctx, signal }),
		deliver,
	});
	requests.set(token, entry);
	try { pi.events.emit(STRUCTURED_AUTHORIZATION, token); } finally { requests.delete(token); }
	if (!authorizePromise) {
		if ((globalThis as Record<symbol, unknown>)[STRUCTURED_AUTHORIZER_KEY] === true) {
			throw new Error("guard: structured authorization unavailable");
		}
		return execute(snapshot, null);
	}
	const handoff = await authorizePromise;
	const grant = handoff();
	if (!grant?.policy || typeof grant.policy !== "object") {
		throw new Error("guard: structured authorization returned no grant");
	}
	return execute(snapshot, grant);
}

export type StructuredEffect =
	| { kind: "local-read" | "local-write-reversible" | "local-write-destructive"; path: string; subject: string; label: string }
	| { kind: "local-exec"; path: string; subject: string; label: string; args?: readonly string[] }
	| { kind: "remote-write"; subject: string; label: string; targets?: readonly string[] };

export interface StructuredCall {
	/** Stable, adapter-defined encoding of every execution-relevant argument. */
	identity: string;
	/** One-line, display-only description of the whole call. Never authorizes. */
	summary: string;
	/** Display-only working directory for the call. Never authorizes. */
	directory?: string;
	/** Display-only opt-out: always show effect rows instead of collapsing covered effects. */
	showEffectRows?: boolean;
	effects: readonly StructuredEffect[];
}

export type StructuredAdapter = (input: unknown, cwd: string) => StructuredCall;
export type StructuredRegistry = ReadonlyMap<string, StructuredAdapter>;
/** Production structured adapters enrolled in Guard. */
export const STRUCTURED_ADAPTERS: StructuredRegistry = new Map([
	["fs_list", fsListAdapter],
	["fs_manage", fsManageAdapter],
	["git_read", gitReadAdapter],
	["git_write", gitWriteAdapter],
	["gh_write", ghWriteAdapter],
	["exec", execAdapter],
]);

export function adaptStructuredCall(adapter: StructuredAdapter, input: unknown, cwd: string): StructuredCall {
	const call = adapter(input, cwd);
	if (!call || typeof call.identity !== "string" || !call.identity || !Array.isArray(call.effects) || call.effects.length === 0) {
		throw new Error("invalid structured call");
	}
	if (typeof call.summary !== "string" || !call.summary.trim()) throw new Error("invalid structured call summary");
	if (call.showEffectRows !== undefined && typeof call.showEffectRows !== "boolean") {
		throw new Error("invalid structured call showEffectRows");
	}
	if (call.directory !== undefined && (typeof call.directory !== "string" || !call.directory.trim())) {
		throw new Error("invalid structured call directory");
	}
	const effects: StructuredEffect[] = call.effects.map((effect) => {
		if (!effect || typeof effect !== "object" || typeof effect.subject !== "string" || !effect.subject) throw new Error("invalid structured effect");
		if (typeof effect.label !== "string" || !effect.label.trim()) throw new Error("invalid structured effect label");
		if (effect.kind === "remote-write") {
			if (effect.targets !== undefined && (!Array.isArray(effect.targets) || effect.targets.length === 0 || effect.targets.some((t: unknown) => typeof t !== "string" || !t))) {
				throw new Error("invalid structured remote-write targets");
			}
			return {
				kind: effect.kind,
				subject: effect.subject,
				label: effect.label,
				...(effect.targets !== undefined ? { targets: [...effect.targets] } : {}),
			};
		}
		if (effect.kind === "local-exec" && typeof effect.path === "string" && effect.path.trim()) {
			if (effect.args !== undefined && (!Array.isArray(effect.args) || effect.args.some((a: unknown) => typeof a !== "string"))) {
				throw new Error("invalid structured local-exec args");
			}
			return {
				kind: "local-exec",
				path: effect.path,
				subject: effect.subject,
				label: effect.label,
				...(effect.args !== undefined ? { args: [...effect.args] } : {}),
			};
		}
		if (
			(effect.kind === "local-read" || effect.kind === "local-write-reversible" || effect.kind === "local-write-destructive")
			&& typeof effect.path === "string" && effect.path.trim()
		) {
			return { kind: effect.kind, path: effect.path, subject: effect.subject, label: effect.label };
		}
		throw new Error("invalid structured effect path or kind");
	});
	return {
		identity: call.identity,
		summary: call.summary,
		...(call.directory !== undefined ? { directory: call.directory } : {}),
		...(call.showEffectRows !== undefined ? { showEffectRows: call.showEffectRows } : {}),
		effects,
	};
}

/** Execution-relevant effect fields, excluding display-only labels. */
export type ExecutionEffect =
	| { kind: "local-read" | "local-write-reversible" | "local-write-destructive"; path: string; subject: string }
	| { kind: "local-exec"; path: string; subject: string; args?: readonly string[] }
	| { kind: "remote-write"; subject: string };

/** Project a call's effects to the execution-relevant fields Guard matches and records. */
export function executionEffects(call: StructuredCall): ExecutionEffect[] {
	return call.effects.map((effect) => {
		if (effect.kind === "remote-write") return { kind: effect.kind, subject: effect.subject };
		if (effect.kind === "local-exec") {
			return {
				kind: effect.kind,
				path: effect.path,
				subject: effect.subject,
				...(effect.args !== undefined ? { args: effect.args } : {}),
			};
		}
		return { kind: effect.kind, path: effect.path, subject: effect.subject };
	});
}

/**
 * The execution-relevant projection of a call: adapter identity plus each
 * effect's kind, path and subject. Display text (summary, labels) is excluded
 * on purpose, so a cosmetic adapter change can never move the identity a
 * staleness check compares or the one a decision records.
 */
export function executionIdentity(call: StructuredCall): string {
	return JSON.stringify({ identity: call.identity, effects: executionEffects(call) });
}

/** A per-effect safety decision: independent of rule matching, cannot be cleared by an allow rule. */
export interface StructuredSafety {
	action: "allow" | "prompt" | "deny";
	reason: string;
	headline?: string;
	/** True when `effects.ts` evaluated the full v2 policy table (including profile/sandbox/rules). */
	authoritative?: boolean;
}

export interface StructuredDecision extends StructuredSafety {
	/** Subject-free dialog header text. `reason` keeps the subject, for records and refusals. */
	headline: string;
}

function toPolicyEffect(tool: string, effect: StructuredEffect): PolicyEffect {
	switch (effect.kind) {
		case "local-read":
			return { kind: "read", path: effect.path };
		case "local-write-reversible":
			return { kind: "write-reversible", path: effect.path };
		case "local-write-destructive":
			return { kind: "write-destructive", path: effect.path };
		case "local-exec":
			return { kind: "exec", commandLine: effect.subject, args: effect.args, cwd: effect.path };
		case "remote-write":
			return { kind: "remote-write", tool, target: effect.subject };
	}
}

/**
 * Evaluate policy for one structured effect via `effects.ts`.
 * `ruleOverride` carries any matched structured tool rule so `evaluateEffect`
 * applies `deny > ask > allow` in the canonical v2 order while preserving
 * hard gates (`readonly`, secret masks, protected paths, root containment).
 */
export function structuredEffectSafety(
	tool: string,
	effect: StructuredEffect,
	policy: PolicyState,
	ruleOverride?: { ruleAction?: "allow" | "ask" | "deny"; ruleReason?: string },
): StructuredSafety {
	const d = evaluateEffect(
		toPolicyEffect(tool, effect),
		toEffectEvalContext({ ...policy, interactive: true }, ruleOverride),
	);
	return { action: d.action, reason: d.reason, ...(d.headline !== undefined ? { headline: d.headline } : {}), authoritative: true };
}

/** Evaluate rules and safety gates for every effect of a structured call. */
export function decideStructuredCall(
	tool: string,
	call: StructuredCall,
	config: ResolvedGuardConfig,
	checkEffect: (effect: StructuredEffect, ruleOverride?: { ruleAction?: "allow" | "ask" | "deny"; ruleReason?: string }) => StructuredSafety,
): StructuredDecision {
	if (config.toolRulesInvalid) return { action: "deny", reason: "invalid rule configuration", headline: "invalid rule configuration" };
	let prompt: StructuredDecision | undefined;
	const matches = (rules: readonly ToolRule[], subject: string) => rules.some((rule) => toolRuleMatches(rule, tool, subject));
	for (const effect of call.effects) {
		const denyMatched = matches(config.toolRules.deny, effect.subject);
		const askMatched = !denyMatched && matches(config.toolRules.ask, effect.subject);
		const allowMatched = !denyMatched && !askMatched && matches(config.toolRules.allow, effect.subject);
		const ruleOverride = denyMatched
			? { ruleAction: "deny" as const, ruleReason: `tool rule denies ${effect.subject}` }
			: askMatched
				? { ruleAction: "ask" as const, ruleReason: `tool rule asks for ${effect.subject}` }
				: allowMatched
					? { ruleAction: "allow" as const, ruleReason: `tool rule allows ${effect.subject}` }
					: undefined;
		const safety = checkEffect(effect, ruleOverride);
		if (!safety || !["allow", "prompt", "deny"].includes(safety.action) || typeof safety.reason !== "string") {
			throw new Error("invalid structured safety decision");
		}
		// Copy rather than return the injected object, so no extra field leaks in.
		const decided: StructuredDecision = { action: safety.action, reason: safety.reason, headline: safety.headline ?? safety.reason };
		if (safety.action === "deny") {
			if (denyMatched && safety.reason === ruleOverride?.ruleReason && safety.headline === undefined) {
				return { action: "deny", reason: safety.reason, headline: "denied by a tool rule" };
			}
			return decided;
		}
		if (denyMatched) return { action: "deny", reason: `tool rule denies ${effect.subject}`, headline: "denied by a tool rule" };
		if (safety.action === "prompt") {
			if (askMatched) {
				prompt ??= { action: "prompt", reason: `tool rule asks for ${effect.subject}`, headline: "a tool rule asks for approval" };
			} else {
				prompt ??= decided;
			}
			continue;
		}
		if (askMatched) {
			prompt ??= { action: "prompt", reason: `tool rule asks for ${effect.subject}`, headline: "a tool rule asks for approval" };
			continue;
		}
		const autoAllowed = safety.authoritative === true
			|| effect.kind === "local-read"
			|| effect.kind === "local-write-reversible";
		if (!autoAllowed && !allowMatched) {
			prompt ??= { action: "prompt", reason: `structured tool requires approval: ${effect.subject}`, headline: "requires approval" };
		}
	}
	return prompt ?? { action: "allow", reason: "all structured effects allowed", headline: "all structured effects allowed" };
}
