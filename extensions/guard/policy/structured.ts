/** Policy primitives for explicitly enrolled structured tools. Adapters are trusted
 * code, but their outputs are checked before they can reach authorization. */
import { toolRuleMatches, type ToolRule } from "./rules.ts";
import type { ResolvedGuardConfig } from "./config.ts";
import type { PolicyState } from "./decision.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fsListAdapter, fsManageAdapter } from "../../fs/adapters.ts";
import { gitReadAdapter, gitWriteAdapter } from "../../git-read/adapters.ts";
import { ghWriteAdapter } from "../../gh-read/adapters.ts";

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
	| { kind: "local-read" | "local-write"; path: string; subject: string }
	| { kind: "remote-write"; subject: string };

export interface StructuredCall {
	/** Stable, adapter-defined encoding of every execution-relevant argument. */
	identity: string;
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
]);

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
		const autoAllowedRead = effect.kind === "local-read" && safety.action === "allow";
		if (matches(config.toolRules.deny, effect.subject)) return { action: "deny", reason: `tool rule denies ${effect.subject}` };
		if (matches(config.toolRules.ask, effect.subject)) prompt ??= { action: "prompt", reason: `tool rule asks for ${effect.subject}` };
		else if (!autoAllowedRead && !matches(config.toolRules.allow, effect.subject)) prompt ??= { action: "prompt", reason: `structured tool requires approval: ${effect.subject}` };
	}
	return prompt ?? { action: "allow", reason: "all structured effects allowed" };
}
