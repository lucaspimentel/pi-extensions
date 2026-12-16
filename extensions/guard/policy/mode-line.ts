/**
 * The model-visible guard state line ("guard mode").
 *
 * Advisory only. The line tells the model what guard will do before it acts,
 * so a session stops discovering constraints from denials. It is rendered
 * from the same per-profile cells the decision core uses (profiles.ts), so
 * the text cannot contradict enforcement, and nothing in the policy path
 * reads it.
 *
 * index.ts writes the result into the prompt's `guard_state` section from a
 * `before_agent_start` handler, rebuilt on every run. The user-facing sibling
 * is footerLabel() in state.ts; this one deliberately names the classifier
 * nowhere.
 *
 * Pure and total: no I/O, no pi imports, and every input shape (including a
 * cast-invalid profile) resolves to a string or to null.
 */

import { hostShellCell, isProfile, writeEditCell, type Profile } from "./profiles.ts";

/** Prompt-section name carrying the line. Must match pi's section-name pattern. */
export const GUARD_STATE_SECTION = "guard_state";

/** Prompt-section name carrying tool routing guidelines. */
export const GUARD_GUIDELINES_SECTION = "guard_guidelines";

/** Routing guidelines injected via before_agent_start so models prefer structured tools over raw shell. */
export const GUARD_ROUTING_GUIDELINES = [
	"Prefer structured tools over raw bash when available: use read/ffgrep/fffind/fs_list for file inspection, fs_manage for filesystem operations, git_read/git_write for git, gh_read/gh_write for GitHub, and exec for direct non-shell commands.",
	"Read GitHub and local git state with gh_read and git_read instead of shell commands: gh_read is allowed as a read, while a raw `gh api` read may prompt; fan several GitHub reads out from one codemode script when needed.",
	"In work (solo) mode, bash commands that expand $VAR or $(...) are ineligible for persistent glob allow rules and prompt: inline known literal values when possible, and keep variables where they do real work.",
].join("\n");

/** Shown when the session's inheritance contract is invalid (no runtime exists). */
export const GUARD_STATE_BLOCKED_INHERITANCE = "guard: session blocked (inherited contract invalid); tool execution denied";

/** Shown instead of the state line when a clause cannot be resolved. */
export const GUARD_STATE_FALLBACK = "guard: initialized; effective state unavailable";

export interface GuardStateSectionInput {
	/** False before session_start installed the session state: emits no section. */
	initialized: boolean;
	/** The invalid-inheritance reason, or null for an ordinary session. */
	inheritanceError: string | null;
	profile: Profile;
	/** The inherited profile while the constraint is valid, else null. */
	inheritedProfile: Profile | null;
	/** False in print/JSON mode and in subagent children: prompts collapse to deny. */
	interactive: boolean;
	/** True when an OS sandbox marker (PI_GUARD_SANDBOX=1 / PI_YOLO=1) is active. */
	sandbox?: boolean;
	/** The bash parser's load diagnostic, or null/undefined while it is available. */
	shellAstDiagnostic?: string | null;
}

/**
 * The section body for this run, or null when guard has no session state yet
 * (an uninitialized session must not claim anything). Callers that see the
 * fallback string should also tell the user: presence of the section is meant
 * to be a reliable signal that guard is up.
 */
export function renderGuardStateSection(input: GuardStateSectionInput): string | null {
	if (!input.initialized) return null;
	if (input.inheritanceError !== null) return GUARD_STATE_BLOCKED_INHERITANCE;
	// Resolve every clause before joining: an unresolvable one must not leave a
	// half-truth on screen.
	const profile = profileClause(input);
	const hostShell = hostShellClause(input);
	const writes = writesClause(input);
	if (profile === null || hostShell === null || writes === null) return GUARD_STATE_FALLBACK;
	const clauses = [profile, hostShell, writes];
	if (input.shellAstDiagnostic != null) clauses.push(`bash parser unavailable (${input.shellAstDiagnostic}); host shell commands fail closed to a prompt`);
	return `guard: ${clauses.join("; ")}`;
}

function profileClause(input: GuardStateSectionInput): string | null {
	if (!isProfile(input.profile)) return null;
	const sb = input.sandbox ? " [sandbox]" : "";
	return input.inheritedProfile === null
		? `profile ${input.profile}${sb}`
		// Always shown while a valid constraint exists, including after the
		// child itself moved to readonly: the restriction stands either way.
		: `profile ${input.profile}${sb} (inherited, cannot be loosened)`;
}

/**
 * The host-shell clause, following Guard v2 precedence:
 * readonly (read-only tier only), work (rules -> tier -> prompt solo, or
 * rules -> allow in sandbox), yolo (deny/ask rules, else allow).
 */
function hostShellClause(input: GuardStateSectionInput): string | null {
	if (input.profile === "readonly") return "host shell read-only tier only";
	if (input.profile === "yolo") return "host shell deny/ask rules, else allow";
	if (input.profile === "work" && input.sandbox) return "host shell deny/ask rules, else allow (sandbox)";
	switch (hostShellCell(input.profile)) {
		case "prompt": return input.interactive
			? "host shell rules, then read-only tier, then prompt"
			: "host shell rules, then read-only tier, then denied (no UI, so prompts collapse)";
		case "allow": return "host shell rules, then read-only tier, then allow";
		case "deny": return "host shell denied";
	}
	return null;
}

/**
 * The writes clause: readonly denies all writes, work allows reversible
 * in-root writes (and destructive in-root writes in sandbox), yolo allows.
 */
function writesClause(input: GuardStateSectionInput): string | null {
	if (input.profile === "readonly") return "writes denied";
	if (input.profile === "work" && input.sandbox) {
		return input.interactive
			? "writes in-root allowed (sandbox), protected/out-of-root prompt"
			: "writes in-root allowed (sandbox), protected/out-of-root denied (no UI, so prompts collapse)";
	}
	switch (writeEditCell(input.profile)) {
		case "prompt":
			return input.interactive
				? "writes prompted (in-root or not)"
				: "writes denied (no UI, so prompts collapse)";
		case "roots":
			return input.interactive
				? "writes in-root allowed, out-of-root prompt"
				: "writes in-root allowed, out-of-root denied (no UI, so prompts collapse)";
		case "allow": return "writes allowed";
		case "deny": return "writes denied";
	}
	return null;
}
