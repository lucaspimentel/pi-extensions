/**
 * Memory-only session-scoped grants ("Allow for this session").
 * Reviewed rules, byte-exact commands, and directory write grants are
 * installed at an approval commit and never serialized: no config file,
 * session entry, environment variable, or child contract carries them, and
 * they are discarded when a fresh session starts.
 *
 * Scope: a grant belongs to the workspace it was approved in and to every
 * descendant workspace. Applicability requires BOTH lexical containment of the
 * current workspace spelling AND, when the current workspace resolves on disk,
 * physical (realpath) containment of it. That conjunction is deliberate: a
 * symlinked descendant that escapes the granting workspace passes the lexical
 * check alone, and a symlink into the granting workspace passes the physical
 * check alone; neither may widen a grant. An unresolvable identity fails
 * closed (no grant). Comparisons follow the platform's path semantics (the
 * shared component-aware `isWithin`): a differently cased spelling of the same
 * directory is rejected on a case-sensitive platform (fail closed) and folds
 * on a case-insensitive one.
 *
 * Grants stay recorded for every workspace visited in the session; records for
 * unrelated workspaces go dormant rather than being discarded, so navigating
 * back reactivates them.
 */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isWithin } from "./policy/host-paths.ts";
import type { ExecRule, ToolRule } from "./policy/rules.ts";

/** The workspace identity of one grant: display spelling plus canonical roots. */
export interface SessionGrantScope {
	/** The workspace as displayed to the user (the granting cwd spelling). */
	workspace: string;
	/** Resolved (lexical) spellings of the granting workspace. */
	lexical: string[];
	/** Canonical (realpath) identities of the granting workspace. */
	real: string[];
}

export type RemoteGrantKind = "web-fetch" | "mcp";

export interface SessionShellGrant {
	scope: SessionGrantScope;
	rules: string[];
}

export interface SessionExactBashGrant {
	scope: SessionGrantScope;
	commands: string[];
}

export interface SessionToolGrant {
	scope: SessionGrantScope;
	rules: ToolRule[];
}

export interface SessionExecGrant {
	scope: SessionGrantScope;
	rules: ExecRule[];
}

export interface SessionRemoteGrant {
	scope: SessionGrantScope;
	kind: RemoteGrantKind;
	rules: string[];
}

export interface SessionDirWriteGrant {
	scope: SessionGrantScope;
}

/**
 * Resolve one workspace into a grant scope, or null when its canonical
 * identity is unavailable (a missing directory, a permission failure, or any
 * other filesystem error). Callers must treat null as "cannot grant here" and
 * never offer or create a session allow for it.
 */
export function resolveWorkspaceScope(workspace: string): SessionGrantScope | null {
	const lexical = resolve(workspace);
	let real: string;
	try { real = realpathSync(lexical); } catch { return null; }
	return { workspace, lexical: [...new Set([lexical])], real: [...new Set([real])] };
}

/**
 * True when a workspace is the granting workspace or a descendant of it.
 * Lexical containment is checked first (cheap, and it rejects unrelated
 * workspaces whose realpath happens to land inside the scope), then physical
 * containment; an unresolvable current workspace is never covered.
 */
export function scopeContains(scope: SessionGrantScope, cwd: string): boolean {
	const lexical = resolve(cwd);
	if (!scope.lexical.some((root) => isWithin(lexical, root))) return false;
	let real: string;
	try { real = realpathSync(lexical); } catch { return false; }
	return scope.real.some((root) => isWithin(real, root));
}

/**
 * True when a target path (which may not exist yet) is lexically and
 * physically within `scope`. Resolves `targetPath` against `cwd`, checks
 * lexical `isWithin` against `scope.lexical`, then checks physical `isWithin`
 * against `scope.real` via `realpathSync` on `targetPath` or its nearest
 * existing parent directory. Fails closed on unresolvable paths or escaping
 * symlinks (including broken symlinks).
 */
export function pathWithinScope(scope: SessionGrantScope, targetPath: string, cwd: string): boolean {
	const lexical = resolve(cwd, targetPath);
	if (!scope.lexical.some((root) => isWithin(lexical, root))) return false;

	let cur = lexical;
	for (;;) {
		try {
			const real = realpathSync(cur);
			return scope.real.some((root) => isWithin(real, root));
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") return false;
			// A broken symlink exists as a symlink entry, so do not walk past it.
			try {
				if (lstatSync(cur).isSymbolicLink()) return false;
			} catch (lstatErr) {
				if ((lstatErr as NodeJS.ErrnoException).code !== "ENOENT") return false;
			}
			const parent = dirname(cur);
			if (parent === cur) return false;
			cur = parent;
		}
	}
}

function mergeScope(existing: SessionGrantScope, added: SessionGrantScope): SessionGrantScope {
	return {
		workspace: added.workspace,
		lexical: [...new Set([...existing.lexical, ...added.lexical])],
		real: [...new Set([...existing.real, ...added.real])],
	};
}

function cloneScope(scope: SessionGrantScope): SessionGrantScope {
	return {
		workspace: scope.workspace,
		lexical: [...scope.lexical],
		real: [...scope.real],
	};
}

function dedupeStrings(rules: readonly string[]): string[] {
	const out: string[] = [];
	for (const rule of rules) {
		const trimmed = rule.trim();
		if (trimmed !== "" && !out.includes(trimmed)) out.push(trimmed);
	}
	return out;
}

function toolRuleKey(rule: ToolRule): string {
	return JSON.stringify([rule.tool, rule.subject ?? null, rule.match ?? null]);
}

function cloneToolRule(rule: ToolRule): ToolRule {
	return {
		tool: rule.tool,
		...(rule.subject !== undefined ? { subject: rule.subject } : {}),
		...(rule.match !== undefined ? { match: rule.match } : {}),
	};
}

function cloneExecRule(rule: ExecRule): ExecRule {
	return {
		raw: rule.raw,
		...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}),
	};
}

/** One session's in-memory grant records, keyed by canonical workspace identity. */
export class SessionGrantStore {
	private shellGrants: SessionShellGrant[] = [];
	private exactBashGrants: SessionExactBashGrant[] = [];
	private toolGrants: SessionToolGrant[] = [];
	private execGrants: SessionExecGrant[] = [];
	private remoteGrants: SessionRemoteGrant[] = [];
	private dirWriteGrants: SessionDirWriteGrant[] = [];

	/** Drop every record (a fresh session start). */
	reset(): void {
		this.shellGrants = [];
		this.exactBashGrants = [];
		this.toolGrants = [];
		this.execGrants = [];
		this.remoteGrants = [];
		this.dirWriteGrants = [];
	}

	// ── Per-step bash rules ──────────────────────────────────────────────────

	addShellRules(scope: SessionGrantScope, rules: readonly string[]): void {
		const added = dedupeStrings(rules);
		if (added.length === 0) return;
		const index = this.shellGrants.findIndex((g) => g.scope.real.some((r) => scope.real.includes(r)));
		if (index === -1) {
			this.shellGrants = [...this.shellGrants, { scope: cloneScope(scope), rules: added }];
			return;
		}
		const existing = this.shellGrants[index];
		const merged = [...existing.rules, ...added.filter((r) => !existing.rules.includes(r))];
		this.shellGrants = this.shellGrants.map((g, i) => (i === index ? { scope: mergeScope(existing.scope, scope), rules: merged } : g));
	}

	shellRulesFor(cwd: string): string[] {
		const rules: string[] = [];
		for (const grant of this.shellGrants) {
			if (!scopeContains(grant.scope, cwd)) continue;
			for (const rule of grant.rules) if (!rules.includes(rule)) rules.push(rule);
		}
		return rules;
	}

	listShellRules(): readonly SessionShellGrant[] {
		return this.shellGrants.map((g) => ({ scope: cloneScope(g.scope), rules: [...g.rules] }));
	}

	// ── Byte-exact bash commands ─────────────────────────────────────────────

	addExactBash(scope: SessionGrantScope, command: string): void {
		if (command === "") return;
		const index = this.exactBashGrants.findIndex((g) => g.scope.real.some((r) => scope.real.includes(r)));
		if (index === -1) {
			this.exactBashGrants = [...this.exactBashGrants, { scope: cloneScope(scope), commands: [command] }];
			return;
		}
		const existing = this.exactBashGrants[index];
		if (existing.commands.includes(command)) {
			const combined = mergeScope(existing.scope, scope);
			this.exactBashGrants = this.exactBashGrants.map((g, i) => (i === index ? { scope: combined, commands: existing.commands } : g));
			return;
		}
		this.exactBashGrants = this.exactBashGrants.map((g, i) => (
			i === index ? { scope: mergeScope(existing.scope, scope), commands: [...existing.commands, command] } : g
		));
	}

	hasExactBash(cwd: string, command: string): boolean {
		for (const grant of this.exactBashGrants) {
			if (!scopeContains(grant.scope, cwd)) continue;
			if (grant.commands.includes(command)) return true;
		}
		return false;
	}

	listExactBash(): readonly SessionExactBashGrant[] {
		return this.exactBashGrants.map((g) => ({ scope: cloneScope(g.scope), commands: [...g.commands] }));
	}

	// ── Structured tool rules ────────────────────────────────────────────────

	addToolRules(scope: SessionGrantScope, rules: readonly ToolRule[]): void {
		if (rules.length === 0) return;
		const added: ToolRule[] = [];
		const seen = new Set<string>();
		for (const rule of rules) {
			const key = toolRuleKey(rule);
			if (!seen.has(key)) {
				seen.add(key);
				added.push(cloneToolRule(rule));
			}
		}
		const index = this.toolGrants.findIndex((g) => g.scope.real.some((r) => scope.real.includes(r)));
		if (index === -1) {
			this.toolGrants = [...this.toolGrants, { scope: cloneScope(scope), rules: added }];
			return;
		}
		const existing = this.toolGrants[index];
		const existingKeys = new Set(existing.rules.map(toolRuleKey));
		const merged = [...existing.rules, ...added.filter((r) => !existingKeys.has(toolRuleKey(r)))];
		this.toolGrants = this.toolGrants.map((g, i) => (i === index ? { scope: mergeScope(existing.scope, scope), rules: merged } : g));
	}

	toolRulesFor(cwd: string): ToolRule[] {
		const out: ToolRule[] = [];
		const seen = new Set<string>();
		for (const grant of this.toolGrants) {
			if (!scopeContains(grant.scope, cwd)) continue;
			for (const rule of grant.rules) {
				const key = toolRuleKey(rule);
				if (!seen.has(key)) {
					seen.add(key);
					out.push(cloneToolRule(rule));
				}
			}
		}
		return out;
	}

	listToolRules(): readonly SessionToolGrant[] {
		return this.toolGrants.map((g) => ({ scope: cloneScope(g.scope), rules: g.rules.map(cloneToolRule) }));
	}

	// ── Exec rules ───────────────────────────────────────────────────────────

	addExecRules(scope: SessionGrantScope, rules: readonly ExecRule[]): void {
		if (rules.length === 0) return;
		const added: ExecRule[] = [];
		const seen = new Set<string>();
		for (const rule of rules) {
			const raw = rule.raw.trim();
			if (raw !== "" && !seen.has(raw)) {
				seen.add(raw);
				added.push(cloneExecRule({ ...rule, raw }));
			}
		}
		if (added.length === 0) return;
		const index = this.execGrants.findIndex((g) => g.scope.real.some((r) => scope.real.includes(r)));
		if (index === -1) {
			this.execGrants = [...this.execGrants, { scope: cloneScope(scope), rules: added }];
			return;
		}
		const existing = this.execGrants[index];
		const existingRaws = new Set(existing.rules.map((r) => r.raw));
		const merged = [...existing.rules, ...added.filter((r) => !existingRaws.has(r.raw))];
		this.execGrants = this.execGrants.map((g, i) => (i === index ? { scope: mergeScope(existing.scope, scope), rules: merged } : g));
	}

	execRulesFor(cwd: string): ExecRule[] {
		const out: ExecRule[] = [];
		const seen = new Set<string>();
		for (const grant of this.execGrants) {
			if (!scopeContains(grant.scope, cwd)) continue;
			for (const rule of grant.rules) {
				if (!seen.has(rule.raw)) {
					seen.add(rule.raw);
					out.push(cloneExecRule(rule));
				}
			}
		}
		return out;
	}

	listExecRules(): readonly SessionExecGrant[] {
		return this.execGrants.map((g) => ({ scope: cloneScope(g.scope), rules: g.rules.map(cloneExecRule) }));
	}

	// ── Remote rules (web-fetch / mcp) ───────────────────────────────────────

	addRemoteRules(scope: SessionGrantScope, kind: RemoteGrantKind, rules: readonly string[]): void {
		const added = dedupeStrings(rules);
		if (added.length === 0) return;
		const index = this.remoteGrants.findIndex((g) => g.kind === kind && g.scope.real.some((r) => scope.real.includes(r)));
		if (index === -1) {
			this.remoteGrants = [...this.remoteGrants, { scope: cloneScope(scope), kind, rules: added }];
			return;
		}
		const existing = this.remoteGrants[index];
		const merged = [...existing.rules, ...added.filter((r) => !existing.rules.includes(r))];
		this.remoteGrants = this.remoteGrants.map((g, i) => (i === index ? { scope: mergeScope(existing.scope, scope), kind, rules: merged } : g));
	}

	remoteRulesFor(cwd: string, kind: RemoteGrantKind): string[] {
		const out: string[] = [];
		for (const grant of this.remoteGrants) {
			if (grant.kind !== kind || !scopeContains(grant.scope, cwd)) continue;
			for (const rule of grant.rules) if (!out.includes(rule)) out.push(rule);
		}
		return out;
	}

	listRemoteRules(): readonly SessionRemoteGrant[] {
		return this.remoteGrants.map((g) => ({ scope: cloneScope(g.scope), kind: g.kind, rules: [...g.rules] }));
	}

	// ── Solo non-git directory write grants ──────────────────────────────────

	addDirWrite(scope: SessionGrantScope): void {
		const index = this.dirWriteGrants.findIndex((g) => g.scope.real.some((r) => scope.real.includes(r)));
		if (index === -1) {
			this.dirWriteGrants = [...this.dirWriteGrants, { scope: cloneScope(scope) }];
			return;
		}
		const existing = this.dirWriteGrants[index];
		this.dirWriteGrants = this.dirWriteGrants.map((g, i) => (i === index ? { scope: mergeScope(existing.scope, scope) } : g));
	}

	hasDirWrite(targetPath: string, cwd: string): boolean {
		for (const grant of this.dirWriteGrants) {
			if (pathWithinScope(grant.scope, targetPath, cwd)) return true;
		}
		return false;
	}

	listDirWrites(): readonly SessionDirWriteGrant[] {
		return this.dirWriteGrants.map((g) => ({ scope: cloneScope(g.scope) }));
	}
}
