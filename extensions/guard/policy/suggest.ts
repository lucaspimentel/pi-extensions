/**
 * Pure helpers for the step-3 permission dialogs. Step 2 (observe-only) adds
 * no dialogs: suggestRule computes the entry an "always" choice would save,
 * readGrantSuggestion computes the covering directory for an outside-root
 * read, and addToConfigScope unions a patch into a guard.json scope with
 * dedupe (never removes anything). Unit-tested; index.ts wires them into
 * dialogs in step 3.
 */

import { dirname } from "node:path";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { GuardConfig, GuardConfigTransaction } from "./config.ts";
import { dedupe, projectConfigPath, userConfigPath, withAddedTopLevelRules, withGuardConfigTransaction } from "./config.ts";
import type { GuardCall, PolicyState } from "./decision.ts";
import { normalizeMatchPath } from "./paths.ts";
import { decide } from "./decision.ts";
import type { ShellCommandAnalysis } from "./shellast.ts";
import { hasWritableRedirect } from "./bashtier.ts";
import { stripTrailingHarmlessRedirects } from "./shell-text.ts";
import { globAllowRule } from "./shell-rule-prefill.ts";
import { classificationName, formatExactToolRule, isMcpToolName } from "./rules.ts";

/** A partial guard.json patch an "always allow" choice would save. */
export type SuggestedPatch = Partial<GuardConfig>;

/**
 * Suggest the covering directory for an outside-root read target: the
 * nearest existing directory of the target (walk up until a real directory
 * is found). Purely path + fs probing; no writes.
 */
export function readGrantSuggestion(path: string, cwd: string): string {
	const resolved = normalizeMatchPath(path, cwd);
	try { if (statSync(resolved).isDirectory()) return resolved; } catch { /* missing targets use a covering parent */ }
	let dir = dirname(resolved);
	for (let i = 0; i < 32; i++) {
		try {
			if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
		} catch {
			// Unreadable entry: keep walking up.
		}
		const parent = dirname(dir);
		if (parent === dir) return dir; // filesystem root
		dir = parent;
	}
	return dir;
}

/** The write-root suggestion for an outside-root write target: its directory. */
function writeRootSuggestion(path: string, cwd: string): string {
	return dirname(normalizeMatchPath(path, cwd));
}

export function webFetchAllowPrefill(url: string): string | null {
	const parsed = urlSchemeAndHost(url);
	if (!parsed) return null;
	return `web_fetch(${parsed.scheme}://${parsed.host}/*)`;
}

export function webFetchDenyPrefill(url: string): string {
	return formatExactToolRule("web_fetch", url);
}

export function mcpPrefillRule(toolName: string, input: Record<string, unknown> = {}): string {
	if (toolName.toLowerCase() !== "mcp") return toolName;
	const inner = typeof input.tool === "string" ? input.tool.trim() : "";
	const server = typeof input.server === "string" ? input.server.trim() : "";
	if (server && inner) {
		const combined = `mcp__${server}__${inner}`;
		if (!/[()\s]/.test(combined)) return combined;
		return formatExactToolRule("mcp", combined);
	}
	if (inner) return formatExactToolRule("mcp", inner);
	return "mcp";
}

/**
 * The config entry an "always" choice would save for this call, or null when
 * there is nothing worth saving (e.g. a prompt on a remote write has no
 * allow-shaped home). Pure: returns data, never writes.
 *
 * - host shell: canonical per-step bash rules, or a whole raw powershell rule,
 *   in the call's shell namespace. Bash prefills use anchored exact patterns
 *   for wildcard, regex-shaped, and expansion-marker subjects;
 * - web_fetch: `web_fetch(<scheme>://<host>/*)`, for top-level allow;
 * - local read outside the roots: the grant directory, for readRoots;
 * - write outside the roots: the directory, for writeRoots;
 * - remote tools: `{ allow: [...] }` for MCP tools, or
 *   `{ toolClasses: { <name>: "remote-read" } }` for other read-like remote calls.
 */
export function suggestRule(call: GuardCall, policy: PolicyState, analysis: ShellCommandAnalysis | null): SuggestedPatch | null {
	switch (call.kind) {
		case "host-shell": {
			if (/[\r\n]/.test(call.command)) return null;
			if (call.shell === "pwsh") {
				if (!call.command.trim()) return null;
				return { allow: [`powershell(${call.command})`] };
			}
			if (analysis === null || analysis.cause !== null || analysis.calls.length === 0) return null;
			// Active shell expansion can never be pre-authorized by a legacy
			// allow rule, so no suggestion is offered for such commands.
			if (analysis.calls.some((step) => step.hasActiveExpansion)) return null;
			const subjects = analysis.calls.map((step) => {
				if (!step.complete || step.subject === null) return null;
				return hasWritableRedirect(step.redirects, policy.config.writeRoots, { cwd: policy.config.cwd })
					? step.subject : stripTrailingHarmlessRedirects(step.subject, true);
			});
			if (subjects.some((subject) => subject === null || !subject.trim() || /[\r\n]/.test(subject))) return null;
			return { allow: dedupe(subjects.map((subject) => globAllowRule("host-bash", subject!))) };
		}
		case "web-fetch": {
			const rule = webFetchAllowPrefill(call.url);
			return rule ? { allow: [rule] } : null;
		}
		case "local-read": {
			if (call.path === undefined || call.path.trim() === "") return null;
			const dir = readGrantSuggestion(call.path, policy.cwd);
			return { readRoots: [dir] };
		}
		case "local-write": {
			if (call.path === undefined || call.path.trim() === "") return null;
			const dir = writeRootSuggestion(call.path, policy.cwd);
			return { writeRoots: [dir] };
		}
		case "remote-read": {
			// Only a prompt on a read-like remote call has a rule/toolClasses home.
			return null;
		}
		default:
			return null;
	}
}

/**
 * Remote-read variant consulted by the step-3 dialog: a prompt on a
 * read-classified call can be saved as an allow rule (MCP) or a `toolClasses`
 * entry pinning the tool to remote-read. Returns null for anything else.
 */
export function suggestRemoteReadRule(
	toolName: string,
	input: Record<string, unknown>,
	action: "allow" | "prompt" | "deny",
): SuggestedPatch | null {
	if (action !== "prompt") return null;
	if (isMcpToolName(toolName)) return { allow: [mcpPrefillRule(toolName, input)] };
	const name = classificationName(toolName, input);
	return { toolClasses: { [name]: "remote-read" } };
}

function urlSchemeAndHost(url: string): { scheme: "http" | "https"; host: string } | null {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
		return { scheme: parsed.protocol === "https:" ? "https" : "http", host: parsed.host };
	} catch {
		const m = url.match(/^(https?):\/\/([^/?#]+)/i);
		return m ? { scheme: m[1].toLowerCase() as "http" | "https", host: m[2] } : null;
	}
}

/** The list keys of GuardConfig (unioned with dedupe by addToConfigScope). */
const LIST_KEYS: readonly (keyof GuardConfig)[] = [
	"allow",
	"ask",
	"deny",
	"protectedPaths",
	"maskPatterns",
	"maskExceptions",
	"webFetchAllow",
	"readRoots",
	"writeRoots",
	"classifierEnvironment",
	"classifierAllow",
	"classifierSoftDeny",
	"classifierHardDeny",
];

export type ConfigScope = "user" | "project";

/** Save only patches whose effective merge authorizes the complete call. */
export function effectiveAllowSuggestion(call: GuardCall, policy: PolicyState, analysis: ShellCommandAnalysis | null): SuggestedPatch | null {
	if (decide(policy, call, analysis).provenance === "explicit-ask") return null;
	const patch = suggestRule(call, policy, analysis);
	if (!patch?.allow) return null;
	const merged = withAddedTopLevelRules(policy.config, "allow", patch.allow);
	if (!merged.ok) return null;
	return decide({ ...policy, config: merged.config }, call, analysis).action === "allow" ? patch : null;
}

export interface AddToScopeResult {
	/** The file the patch was written to. */
	path: string;
	/** How many entries were actually added (0 when everything was present). */
	added: number;
}

function unionStrings(existing: unknown, patch: unknown, strict: boolean): { list: string[]; added: number } {
	if (existing !== undefined && (!Array.isArray(existing) || existing.some((value) => typeof value !== "string"))) {
		if (strict) throw new Error("cannot merge malformed guard config list");
	}
	const base = Array.isArray(existing) ? existing.filter((v): v is string => typeof v === "string") : [];
	const patchList = Array.isArray(patch) ? patch.filter((v): v is string => typeof v === "string") : [];
	const uniqueBase = dedupe(base);
	const merged = dedupe([...uniqueBase, ...patchList]);
	return { list: merged, added: merged.length - uniqueBase.length };
}

function mergeRecordSlot(
	existing: unknown,
	patch: Record<string, string>,
	fieldName: string,
	strict: boolean,
): { merged: Record<string, string>; added: number } {
	const isBad = existing !== undefined && (typeof existing !== "object" || existing === null || Array.isArray(existing));
	if (isBad && strict) throw new Error(`cannot merge malformed guard ${fieldName} config`);
	const base: Record<string, string> = !isBad && existing ? { ...(existing as Record<string, string>) } : {};
	let added = 0;
	for (const [k, v] of Object.entries(patch)) {
		if (base[k] === undefined) {
			base[k] = v;
			added++;
		}
	}
	return { merged: base, added };
}

/** Merge a GuardConfig patch onto an existing scope object without mutating it. */
export function mergeGuardConfigPatch(
	existing: GuardConfig,
	patch: Partial<GuardConfig>,
	opts: { scope: ConfigScope; strict?: boolean; countScalarChanges?: boolean } ,
): { next: GuardConfig; added: number } {
	const strict = opts.strict ?? true;
	let added = 0;
	const next: GuardConfig = { ...existing };

	for (const key of LIST_KEYS) {
		const patchValue = patch[key];
		if (patchValue === undefined) continue;
		const { list, added: n } = unionStrings(existing[key], patchValue, strict);
		if (n > 0 || list.length > 0) {
			(next as Record<string, unknown>)[key] = list;
			added += n;
		}
	}

	if (patch.hostBash) {
		if (existing.hostBash !== undefined && (typeof existing.hostBash !== "object" || existing.hostBash === null || Array.isArray(existing.hostBash))) {
			if (strict) throw new Error("cannot merge malformed guard hostBash config");
		}
		const base = (existing.hostBash && typeof existing.hostBash === "object" && !Array.isArray(existing.hostBash)) ? existing.hostBash : {};
		const merged = { ...base };
		for (const slot of ["allow", "deny", "ask"] as const) {
			const patchRules = patch.hostBash[slot];
			if (patchRules === undefined) continue;
			const { list, added: n } = unionStrings(base[slot], patchRules, strict);
			merged[slot] = list;
			added += n;
		}
		next.hostBash = merged;
	}

	if (patch.toolClasses) {
		const r = mergeRecordSlot(existing.toolClasses, patch.toolClasses, "toolClasses", strict);
		next.toolClasses = r.merged;
		added += r.added;
	}

	if (patch.bashValidators) {
		const r = mergeRecordSlot(existing.bashValidators, patch.bashValidators, "bashValidators", strict);
		next.bashValidators = r.merged;
		added += r.added;
	}

	for (const key of ["cycleShortcut", "model"] as const) {
		const value = patch[key];
		if (value === undefined) continue;
		if (key === "model" && opts.scope === "project") continue;
		if (opts.countScalarChanges && next[key] !== value) added++;
		(next as Record<string, unknown>)[key] = value;
	}

	return { next, added };
}

/**
 * Union a patch into one guard.json scope: user (~/.pi/agent/guard.json) or
 * project (<cwd>/.pi/guard.local.json). List keys are unioned with dedupe,
 * hostBash rule slots unioned per slot, toolClasses merged per key, scalar
 * keys set from the patch when present. Existing entries are never removed,
 * so re-running with the same patch adds nothing.
 */
export function addToConfigScope(
	scope: ConfigScope,
	patch: Partial<GuardConfig>,
	opts: { cwd?: string; home?: string } = {},
): AddToScopeResult {
	const home = opts.home ?? homedir();
	const cwd = opts.cwd ?? process.cwd();
	return withGuardConfigTransaction(cwd, home, (tx) => addToConfigScopeInTransaction(tx, scope, patch, { cwd, home }));
}

export function addToConfigScopeInTransaction(
	tx: GuardConfigTransaction,
	scope: ConfigScope,
	patch: Partial<GuardConfig>,
	opts: { cwd?: string; home?: string } = {},
): AddToScopeResult {
	const home = opts.home ?? homedir();
	const cwd = opts.cwd ?? process.cwd();
	if (tx.warnings.length) throw new Error(`cannot save invalid guard configuration: ${tx.warnings.join("; ")}`);
	const path = scope === "user" ? userConfigPath(home) : projectConfigPath(cwd);
	const { next, added } = mergeGuardConfigPatch(tx[scope], patch, { scope, strict: true });
	tx.write(scope, next);
	return { path, added };
}
