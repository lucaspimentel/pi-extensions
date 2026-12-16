/**
 * Guard v2's profile ladder and sandbox detection.
 *
 * Session-only: every session starts at "work" unless constrained by
 * PI_GUARD_INHERIT; nothing is persisted.
 * The ladder is the ctrl+alt+g cycle order: readonly -> work -> yolo -> readonly.
 */

export type Profile = "readonly" | "work" | "yolo";

export const DEFAULT_PROFILE: Profile = "work";

/** Cycle order for ctrl+alt+g and the /guard picker. */
export const PROFILE_LADDER: readonly Profile[] = ["readonly", "work", "yolo"];

/** Every valid profile. */
export const ALL_PROFILES: readonly Profile[] = PROFILE_LADDER;

export function isProfile(value: unknown): value is Profile {
	return typeof value === "string" && (ALL_PROFILES as readonly string[]).includes(value);
}

/** The next profile in the cycle, wrapping around. */
export function nextProfile(current: Profile): Profile {
	const i = PROFILE_LADDER.indexOf(current);
	return PROFILE_LADDER[(i + 1) % PROFILE_LADDER.length];
}

/**
 * Explicit OS-sandbox detection from launcher environment markers.
 * Never probes the filesystem heuristically.
 */
export function detectSandbox(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return env.PI_GUARD_SANDBOX === "1" || env.PI_YOLO === "1";
}

/**
 * Static action for a tool-class cell.
 */
export type CellAction = "allow" | "prompt" | "deny";

/**
 * Legacy compat cell: bash / pwsh per profile.
 */
export function hostShellCell(profile: Profile): CellAction {
	switch (profile) {
		case "readonly": return "deny";
		case "work": return "prompt";
		case "yolo": return "allow";
	}
}

/**
 * Legacy compat cell: write/edit per profile. "roots" means allowed inside
 * workspace roots and configured write roots, prompt outside.
 */
export function writeEditCell(profile: Profile): CellAction | "roots" {
	switch (profile) {
		case "readonly": return "deny";
		case "work": return "roots";
		case "yolo": return "allow";
	}
}

/** Legacy compat cell: protected-path write per profile. */
export function protectedPathCell(profile: Profile): CellAction {
	switch (profile) {
		case "readonly": return "deny";
		case "work": return "prompt";
		case "yolo": return "allow";
	}
}

/** Legacy compat cell: local-read per profile. */
export function localReadCell(profile: Profile): "roots" | "allow" {
	switch (profile) {
		case "readonly":
		case "work": return "roots";
		case "yolo": return "allow";
	}
}

/** Legacy compat cell: secret-mask read is denied in all profiles. */
export function maskReadCell(_profile: Profile): CellAction {
	return "deny";
}

/** Legacy compat cell: exfil-capable remote read (unallowlisted web_fetch). */
export function exfilRemoteReadCell(profile: Profile): CellAction {
	switch (profile) {
		case "readonly":
		case "work": return "prompt";
		case "yolo": return "allow";
	}
}

/** Other remote reads (web_search, gh_read, gitlab_read, jira_read) are always allowed. */
export function otherRemoteReadCell(_profile: Profile): CellAction {
	return "allow";
}

/** Legacy compat cell: remote write per profile. */
export function remoteWriteCell(profile: Profile): CellAction {
	switch (profile) {
		case "readonly": return "deny";
		case "work": return "prompt";
		case "yolo": return "allow";
	}
}

/** Meta tools are allowed in every profile; nested calls are gated individually. */
export function metaCell(_profile: Profile): CellAction {
	return "allow";
}

/**
 * Footer label for a profile and sandbox state.
 * Solo "work" is blank: no footer noise.
 */
export function profileFooterLabel(profile: Profile, sandbox = false): string {
	switch (profile) {
		case "readonly": return "readonly";
		case "work": return sandbox ? "work [sandbox]" : "";
		case "yolo": return sandbox ? "yolo [sandbox]" : "yolo";
	}
}
