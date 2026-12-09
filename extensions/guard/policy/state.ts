/**
 * Pure session-state helpers for profiles.
 * Runtime teardown precedes every mutation and publication in index.ts.
 * The footer, profile event and observation hook consume the derived views.
 *
 * Session-only: every session starts at "default"; nothing is persisted.
 * Step 5 adds the subagent
 * inheritance constraint: a child session starts in its inherited profile
 * and may only keep it or move to research; an invalid ambient contract
 * blocks the session entirely.
 */

import type { ResolvedGuardConfig } from "./config.ts";
import { classifyToolCall, type ToolClass } from "./classes.ts";
import type { GuardCall, PolicyState } from "./decision.ts";
import { makeIsProtectedPath } from "./protected.ts";
import { nextProfile, profileFooterLabel, type Profile } from "./profiles.ts";
import type { InheritanceConstraint } from "./inheritance.ts";

export interface GuardSessionState {
	profile: Profile;
	/** Resolved classifier model id for the auto footer label, when known. */
	classifierLabel: string | null;
	/**
	 * Step-5 subagent inheritance. null in ordinary sessions. A valid
	 * constraint pins the profile the child starts in; the child may only keep
	 * it or switch to research. An error constraint blocks the session: no
	 * executable runtime, every owned executor fails closed. Never persisted;
	 * the extension entry point re-derives it from the process environment.
	 */
	inherited: InheritanceConstraint | null;
}

export interface CreateStateOptions {
	config: ResolvedGuardConfig;
	cwd: string;
	interactive: boolean;
	/** Step-5 inheritance constraint captured once by the extension factory. */
	inherited?: InheritanceConstraint | null;
}

export function createSessionState(options: CreateStateOptions): GuardSessionState {
	void options.config;
	void options.cwd;
	void options.interactive;
	return {
		profile: options.inherited && "profile" in options.inherited ? options.inherited.profile : "default",
		classifierLabel: null,
		inherited: options.inherited ?? null,
	};
}

/**
 * Central profile-change validation for the step-5 inherited restriction.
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
	if (state.inherited && profile !== state.inherited.profile && profile !== "research") {
		return {
			ok: false,
			// The ladder is not a permission ordering: default can allow what
			// auto denies through classification, so there is no ceiling to
			// clamp to. Refuse instead of silently choosing another profile.
			notice: `inherited profile ${state.inherited.profile}: only "${state.inherited.profile}" and "research" are allowed in this subagent`,
		};
	}
	return { ok: true };
}

/** Cycle to the next profile (unrestricted cycles to research). */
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
 * Set a profile directly. unrestricted is command-only (never in the cycle).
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

/** Build the PolicyState the decision function consumes (predicate included). */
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

/** Footer label for the current state (blank in default). */
export function footerLabel(state: GuardSessionState): string {
	const parts: string[] = [];
	if (state.inherited) {
		if ("error" in state.inherited) parts.push("inheritance invalid");
		else parts.push(`inherited ${state.inherited.profile}`);
	}
	const label = profileFooterLabel(state.profile, state.classifierLabel ?? undefined);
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
	const cls = classifyToolCall(toolName, input, {
		toolClasses: config.toolClasses,
		webFetchAllow: config.webFetchAllow,
		getAnnotations,
	});
	switch (cls) {
		case "host-shell": {
			// pi's built-in "powershell" tool shares the pwsh shell tier, so
			// Pwsh(...) rules and the pwsh host-shell cells govern it too.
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
			return { cls: "remote-read", call: { kind: "remote-read", tool: toolName } };
		}
		case "remote-write":
			return { cls, call: { kind: "remote-write", tool: toolName, input } };
		case "meta":
			return { cls, call: { kind: "meta", tool: toolName } };
	}
}
