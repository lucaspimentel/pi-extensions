/**
 * Pure session-state helpers for profiles.
 * Policy transitions and dialog invalidation precede publication in index.ts.
 * The footer, profile event and observation hook consume the derived views.
 *
 * Session-only: every session starts at "work"; nothing is persisted.
 * Subagent inheritance constraint: a child session starts in its inherited
 * profile and may only keep it or move to readonly; an invalid ambient
 * contract blocks the session entirely.
 */

import type { ResolvedGuardConfig } from "./config.ts";
import { isExfilCapableFetch, type PolicyState } from "./effects.ts";
import { DEFAULT_PROFILE, detectSandbox, nextProfile, profileFooterLabel, type Profile } from "./profiles.ts";
import type { InheritanceConstraint } from "./inheritance.ts";

export type ToolClass =
	| "host-shell"
	| "local-read"
	| "local-write"
	| "exfil-remote-read"
	| "remote-read"
	| "remote-write"
	| "meta";

export type GuardCall =
	| { kind: "host-shell"; shell: "host-bash" | "pwsh"; command: string }
	| { kind: "local-read"; tool: string; path?: string }
	| { kind: "local-write"; tool: string; path?: string }
	| { kind: "web-fetch"; url: string }
	| { kind: "remote-read"; tool: string; input?: Record<string, unknown> }
	| { kind: "remote-write"; tool: string; input?: Record<string, unknown> }
	| { kind: "meta"; tool: string };

const HOST_SHELL_TOOLS = new Set(["bash", "sh", "zsh", "powershell", "pwsh"]);
const LOCAL_READ_TOOLS = new Set([
	"read", "grep", "find", "ls", "fffind", "ffgrep",
	"session_search", "session_excerpt", "git_read", "fs_list",
]);
const LOCAL_WRITE_TOOLS = new Set([
	"write", "edit", "fs_manage", "git_write",
	"memory_write", "memory_forget", "memory_restore", "scratchpad",
]);
const REMOTE_READ_TOOLS = new Set(["web_search", "gh_read", "gitlab_read", "jira_read", "subagent_list"]);
const REMOTE_WRITE_TOOLS = new Set(["gh_write", "jira_update", "subagent", "ask_advisor"]);
const META_TOOLS = new Set([
	"request_read_access", "ask_user_question", "record_advisor_outcome",
	"advisor_config", "memory_read", "memory_search", "memory_status", "codemode",
]);

export function classifyToolCall(
	toolName: string,
	input: Record<string, unknown>,
	config: ResolvedGuardConfig,
	getAnnotations?: (name: string) => { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
): ToolClass {
	const lower = toolName.toLowerCase();
	if (HOST_SHELL_TOOLS.has(lower)) return "host-shell";
	if (lower === "web_fetch") {
		const url = typeof input.url === "string" ? input.url : "";
		return isExfilCapableFetch(url, config) ? "exfil-remote-read" : "remote-read";
	}
	if (LOCAL_READ_TOOLS.has(lower)) return "local-read";
	if (LOCAL_WRITE_TOOLS.has(lower)) return "local-write";
	if (REMOTE_READ_TOOLS.has(lower)) return "remote-read";
	if (REMOTE_WRITE_TOOLS.has(lower)) return "remote-write";
	if (META_TOOLS.has(lower)) return "meta";
	const ann = getAnnotations?.(toolName);
	if (ann?.readOnlyHint === true && ann?.destructiveHint !== true) return "remote-read";
	return "remote-write";
}

export interface GuardSessionState {
	profile: Profile;
	/** True when an OS sandbox marker (PI_GUARD_SANDBOX=1 / PI_YOLO=1) is active. */
	sandbox: boolean;
	/**
	 * Subagent inheritance. null in ordinary sessions. A valid
	 * constraint pins the profile the child starts in; the child may only keep
	 * it or switch to readonly. An error constraint blocks the session: no
	 * executable runtime, every owned executor fails closed. Never persisted;
	 * the extension entry point re-derives it from the process environment.
	 */
	inherited: InheritanceConstraint | null;
}

export interface CreateStateOptions {
	config: ResolvedGuardConfig;
	cwd: string;
	interactive: boolean;
	/** Optional override for sandbox detection (defaults to detectSandbox()). */
	sandbox?: boolean;
	/** Inheritance constraint captured once by the extension factory. */
	inherited?: InheritanceConstraint | null;
}

export function createSessionState(options: CreateStateOptions): GuardSessionState {
	void options.config;
	void options.cwd;
	void options.interactive;
	return {
		profile: options.inherited && "profile" in options.inherited ? options.inherited.profile : DEFAULT_PROFILE,
		sandbox: options.sandbox ?? detectSandbox(),
		inherited: options.inherited ?? null,
	};
}

/**
 * Central profile-change validation for the inherited restriction.
 * Every mutation path (set, cycle, commands, picker, reload, recovery) must
 * route through setProfile or cycleProfile, which both call this; nothing
 * may assign state.profile directly from a handler.
 */
export function profileChangeAllowed(
	state: GuardSessionState,
	profile: Profile,
): { ok: true } | { ok: false; notice: string } {
	if (state.inherited && "error" in state.inherited) {
		return { ok: false, notice: `guard inheritance is invalid (${state.inherited.error}); profile changes are disabled` };
	}
	if (state.inherited && profile !== state.inherited.profile && profile !== "readonly") {
		return {
			ok: false,
			notice: `inherited profile ${state.inherited.profile}: only "${state.inherited.profile}" and "readonly" are allowed in this subagent`,
		};
	}
	return { ok: true };
}

/** Cycle to the next profile. */
export function cycleProfile(
	state: GuardSessionState,
): { ok: true; profile: Profile } | { ok: false; notice: string } {
	const next = nextProfile(state.profile);
	const allowed = profileChangeAllowed(state, next);
	if (!allowed.ok) return allowed;
	state.profile = next;
	return { ok: true, profile: state.profile };
}

/**
 * Set a profile directly.
 */
export function setProfile(
	state: GuardSessionState,
	profile: Profile,
): { ok: true } | { ok: false; notice: string } {
	const allowed = profileChangeAllowed(state, profile);
	if (!allowed.ok) return allowed;
	state.profile = profile;
	return { ok: true };
}

/** Build the PolicyState the decision function consumes. */
export function toPolicyState(
	state: GuardSessionState,
	config: ResolvedGuardConfig,
	cwd: string,
	interactive: boolean,
): PolicyState {
	return {
		profile: state.profile,
		config,
		cwd,
		interactive,
		inherited: state.inherited !== null,
		sandbox: state.sandbox,
	};
}

/** Published after the runtime transition has completed. */
export interface ProfileEventPayload {
	profile: Profile;
	readRoots: string[];
}

export function profileEventPayload(state: GuardSessionState, config: ResolvedGuardConfig): ProfileEventPayload {
	return { profile: state.profile, readRoots: config.readRoots };
}

/** Footer label for the current state (blank in solo work). */
export function footerLabel(state: GuardSessionState): string {
	const parts: string[] = [];
	if (state.inherited) {
		if ("error" in state.inherited) parts.push("inheritance invalid");
		else parts.push(`inherited ${state.inherited.profile}`);
	}
	const label = profileFooterLabel(state.profile, state.sandbox);
	if (label) parts.push(label);
	return parts.join(" | ");
}

/** How a mapped pi tool call presents to the decision core and the event. */
export interface MappedToolCall {
	cls: ToolClass;
	call: GuardCall;
}

/** Extract a path argument from a tool input (read/grep/find/ls/write/edit). */
function extractPath(input: Record<string, unknown>): string | undefined {
	for (const key of ["path", "file_path"]) {
		const v = input[key];
		if (typeof v === "string" && v.trim() !== "") return v;
	}
	return undefined;
}

/**
 * Map a pi tool call to guard's call domain, using the classification order
 * (toolClasses, built-in map, annotations, heuristic, fallback). The caller
 * supplies the resolved config and the injected annotation lookup.
 */
export function mapToolCallToGuardCall(
	toolName: string,
	input: Record<string, unknown>,
	config: ResolvedGuardConfig,
	getAnnotations?: (name: string) => { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
): MappedToolCall {
	const cls = classifyToolCall(toolName, input, config, getAnnotations);
	switch (cls) {
		case "host-shell": {
			// pi's built-in "powershell" tool shares the pwsh shell tier, so
			// powershell(...) rules and the pwsh host-shell cells govern it too.
			const name = toolName.toLowerCase();
			const shell = name === "pwsh" || name === "powershell" ? "pwsh" : "host-bash";
			return { cls, call: { kind: "host-shell", shell, command: String(input.command ?? "") } };
		}
		case "local-read":
			return { cls, call: { kind: "local-read", tool: toolName, path: extractPath(input) } };
		case "local-write": {
			const isWriteEdit = toolName.toLowerCase() === "write" || toolName.toLowerCase() === "edit";
			return { cls, call: { kind: "local-write", tool: toolName, path: isWriteEdit ? extractPath(input) : undefined } };
		}
		case "exfil-remote-read":
		case "remote-read": {
			if (toolName.toLowerCase() === "web_fetch") {
				return { cls, call: { kind: "web-fetch", url: String(input.url ?? "") } };
			}
			return { cls: "remote-read", call: { kind: "remote-read", tool: toolName, input } };
		}
		case "remote-write":
			return { cls, call: { kind: "remote-write", tool: toolName, input } };
		case "meta":
			return { cls, call: { kind: "meta", tool: toolName } };
	}
}
