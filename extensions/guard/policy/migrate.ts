/**
 * /guard migrate: convert pi-tool-permissions configs to guard.json and
 * normalize existing guard.json / .pi/guard.local.json files to the canonical
 * top-level rule schema.
 *
 * Scope (docs/guard-design.md, Config):
 * 1. Legacy pi-tool-permissions imports:
 *   - Bash(...) -> bash(...), Pwsh(...) -> powershell(...) in top-level allow/ask/deny;
 *   - WebFetch(...) -> web_fetch(...) in top-level allow/ask/deny;
 *   - Mcp(...) -> mcp(...) and bare mcp__* -> mcp__* in top-level allow/ask/deny;
 *   - readAllowPaths -> readRoots; writeAllowPaths / bashAllowRedirectsTo -> writeRoots.
 *   Dropped: Read/Write/Edit/Grep/Glob/Ls/Find rules, other tools' rules,
 *   toolDefaults, defaultAction, nonInteractiveAsk, implicit-allow toggles,
 *   bashValidators, and autoMode classifier settings.
 *   Suspected project-code runners are copied but LISTED for manual purge.
 *
 * 2. In-place guard.json / .pi/guard.local.json normalization:
 *   - hostBash.{allow,ask,deny} -> top-level allow/ask/deny (HostBash -> bash, Pwsh -> powershell), delete hostBash;
 *   - webFetchAllow -> top-level allow as web_fetch(...), delete webFetchAllow;
 *   - toolClasses mcp__* entries mapped to remote-read -> top-level allow, delete moved keys (and empty toolClasses);
 *   - Legacy prefixes in top-level allow/ask/deny (HostBash, Bash, Pwsh, WebFetch, Mcp) -> canonical names;
 *   - Retired keys: toolRules -> top-level strings; remove gondolin, discovery*, bashValidators, classifier*, and model.
 *
 * Pure and testable: reads only; writing is left to the caller (index.ts, via
 * withGuardConfigTransaction).
 */

import { constants, copyFileSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { GuardConfig } from "./config.ts";
import { dedupe, loadProjectConfigRaw, loadUserConfigRaw } from "./config.ts";
import { canonicalizeRuleString, formatExactToolRule } from "./rules.ts";
import { mergeGuardConfigPatch } from "./suggest.ts";

/**
 * Command prefixes whose allow rules look like project-code runners: running
 * them executes project code on the host. Copied to bash(...) anyway, but
 * LISTED for a manual purge.
 */
const SUSPECTED_RUNNER_PREFIXES = [
	"cargo", "dotnet", "pytest", "python -m pytest", "make", "npm run", "npm install", "npm ci",
	"yarn", "pnpm", "gradle", "mvn", "go build", "go test", "go run",
];

/** True when a shell rule's command starts with a suspected runner prefix. */
export function looksLikeProjectCodeRunner(rule: string): boolean {
	const m = rule.match(/^[A-Za-z0-9_]+\(([\s\S]*)\)$/);
	const command = m ? m[1] : rule;
	const cmd = command.replace(/\\/g, "/").trim().toLowerCase();
	return SUSPECTED_RUNNER_PREFIXES.some((p) => cmd === p || cmd.startsWith(`${p} `));
}

const USER_LEGACY_PATHS = [
	join(".pi", "agent", "pi-tool-permissions.json"),
	join(".pi", "tool-permissions.json"),
];
const PROJECT_LEGACY_PATHS = [
	join(".pi", "pi-tool-permissions.local.json"),
	join(".pi", "pi-tool-permissions.json"),
	join(".pi", "tool-permissions.json"),
];

export interface MigrateScopeReport {
	/** The legacy config file that was read (the first fallback that exists). */
	sourcePath: string;
	sourceFound: boolean;
	/** GuardConfig patch derived from the legacy pi-tool-permissions config (empty when sourceFound is false). */
	patch: GuardConfig;
	/** Full normalized + migrated config for this guard.json scope. */
	nextConfig: GuardConfig;
	/** Descriptions of in-place normalizations applied to existing guard.json keys. */
	normalized: string[];
	/** Entries/changes that would actually be written to this guard.json scope. */
	changes: number;
	/** Legacy settings with no guard home (reported, never written). */
	dropped: string[];
	/** Rules copied but flagged as project-code runners. */
	suspectedRunners: string[];
}

export interface MigrateReport {
	user: MigrateScopeReport;
	project: MigrateScopeReport;
	/** Human-readable summary for the command output. */
	summary: string;
}

interface LegacyAutoMode {
	classifier?: { provider?: unknown; model?: unknown };
	environment?: unknown;
	allow?: unknown;
	soft_deny?: unknown;
	hard_deny?: unknown;
	classifyAllShell?: unknown;
}

interface LegacyConfig {
	allow?: unknown;
	deny?: unknown;
	ask?: unknown;
	defaultAction?: unknown;
	toolDefaults?: unknown;
	nonInteractiveAsk?: unknown;
	readAllowPaths?: unknown;
	writeAllowPaths?: unknown;
	bashAllowRedirectsTo?: unknown;
	bashValidators?: unknown;
	readAllowCwd?: unknown;
	grepAllowCwd?: unknown;
	globAllowCwd?: unknown;
	lsAllowCwd?: unknown;
	findAllowCwd?: unknown;
	readAllowSkills?: unknown;
	readAllowPiDocs?: unknown;
	readAllowAgentDocs?: unknown;
	bashReadOnlyAllowCwd?: unknown;
	bashAllowPureVarAssign?: unknown;
	allowNoopCd?: unknown;
	readAllowScratch?: unknown;
	autoMode?: unknown;
}

const IMPLICIT_TOGGLE_KEYS: readonly (keyof LegacyConfig)[] = [
	"readAllowCwd",
	"grepAllowCwd",
	"globAllowCwd",
	"lsAllowCwd",
	"findAllowCwd",
	"readAllowSkills",
	"readAllowPiDocs",
	"readAllowAgentDocs",
	"bashReadOnlyAllowCwd",
	"bashAllowPureVarAssign",
	"allowNoopCd",
	"readAllowScratch",
];

function readLegacy(home: string, cwd: string, isUser: boolean): { path: string; found: boolean; cfg: LegacyConfig } {
	const base = isUser ? home : cwd;
	const candidates = isUser ? USER_LEGACY_PATHS : PROJECT_LEGACY_PATHS;
	for (const rel of candidates) {
		const p = join(base, rel);
		try {
			if (!existsSync(p)) continue;
			const parsed = JSON.parse(readFileSync(p, "utf8")) as LegacyConfig;
			return { path: p, found: true, cfg: parsed ?? {} };
		} catch {
			continue;
		}
	}
	return { path: join(base, candidates[0]), found: false, cfg: {} };
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((v): v is string => typeof v === "string");
}

/**
 * Convert one legacy rule slot into canonical top-level rules (`bash`,
 * `powershell`, `web_fetch`, `mcp`, `mcp__*`) and record dropped entries for
 * anything without a guard home.
 */
function convertSlot(
	rules: readonly string[],
	dropped: string[],
	suspected: string[],
	slotLabel: "allow" | "deny" | "ask",
): string[] {
	const converted: string[] = [];
	for (const raw of rules) {
		const trimmed = raw.trim();
		if (/^mcp__/i.test(trimmed) && !/[()\s]/.test(trimmed)) {
			converted.push(trimmed);
			continue;
		}
		const m = trimmed.match(/^([A-Za-z0-9_]+)(?:\(([\s\S]*)\))?$/);
		if (!m) {
			dropped.push(`${slotLabel}: '${raw}' (unrecognized rule shape)`);
			continue;
		}
		const tool = m[1].toLowerCase().replace(/_/g, "");
		const pattern = m[2];
		if (tool === "bash") {
			const newRule = pattern !== undefined ? `bash(${pattern})` : "bash";
			converted.push(newRule);
			if (slotLabel === "allow" && looksLikeProjectCodeRunner(newRule)) suspected.push(newRule);
		} else if (tool === "pwsh" || tool === "powershell") {
			converted.push(pattern !== undefined ? `powershell(${pattern})` : "powershell");
		} else if (tool === "webfetch") {
			converted.push(pattern !== undefined ? `web_fetch(${pattern})` : "web_fetch");
		} else if (tool === "mcp") {
			converted.push(pattern !== undefined ? `mcp(${pattern})` : "mcp");
		} else {
			dropped.push(`${slotLabel}: '${raw}' (no guard home; guard classifies or scopes these tools instead)`);
		}
	}
	return converted;
}

const DEAD_RETIRED_KEYS = [
	"gondolin",
	"discoveryPruneNames",
	"discoveryMatchCap",
	"discoveryTimeoutMs",
	"model",
	"classifier",
	"classifierEnvironment",
	"classifierAllow",
	"classifierSoftDeny",
	"classifierHardDeny",
	"bashValidators",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalize an existing guard.json / .pi/guard.local.json object in memory without mutating the input. */
function normalizeExistingConfig(
	existing: GuardConfig,
	scope: "user" | "project",
): { config: GuardConfig; normalized: string[]; structuralChanges: number } {
	const next: Record<string, unknown> = structuredClone(existing) as Record<string, unknown>;
	const normalized: string[] = [];
	let structuralChanges = 0;

	const slotRules: Record<"allow" | "ask" | "deny", string[]> = {
		allow: [],
		ask: [],
		deny: [],
	};
	let rewrittenPrefixes = 0;
	for (const slot of ["allow", "ask", "deny"] as const) {
		const rawList = next[slot];
		if (!Array.isArray(rawList)) continue;
		for (const item of rawList) {
			if (typeof item !== "string") continue;
			const { canonical, changed } = canonicalizeRuleString(item);
			if (changed) rewrittenPrefixes++;
			slotRules[slot].push(canonical);
		}
	}
	if (rewrittenPrefixes > 0) {
		normalized.push(`rewrote ${rewrittenPrefixes} legacy rule prefix(es) to canonical tool names`);
		structuralChanges += rewrittenPrefixes;
	}

	if (Object.prototype.hasOwnProperty.call(next, "hostBash")) {
		const hb = next.hostBash;
		let movedCount = 0;
		if (isPlainObject(hb)) {
			for (const slot of ["allow", "ask", "deny"] as const) {
				const list = hb[slot];
				if (!Array.isArray(list)) continue;
				for (const item of list) {
					if (typeof item !== "string" || !item.trim()) continue;
					const { canonical } = canonicalizeRuleString(item);
					slotRules[slot].push(canonical);
					movedCount++;
				}
			}
		}
		delete next.hostBash;
		normalized.push(movedCount > 0 ? `moved ${movedCount} hostBash rule(s) to top-level allow/ask/deny and removed hostBash` : "removed empty/invalid hostBash key");
		structuralChanges += Math.max(1, movedCount);
	}

	if (Object.prototype.hasOwnProperty.call(next, "webFetchAllow")) {
		const wf = next.webFetchAllow;
		let movedCount = 0;
		if (Array.isArray(wf)) {
			for (const item of wf) {
				if (typeof item !== "string" || !item.trim()) continue;
				slotRules.allow.push(`web_fetch(${item.trim()})`);
				movedCount++;
			}
		}
		delete next.webFetchAllow;
		normalized.push(movedCount > 0 ? `moved ${movedCount} webFetchAllow entry/entries to top-level allow and removed webFetchAllow` : "removed empty/invalid webFetchAllow key");
		structuralChanges += Math.max(1, movedCount);
	}

	if (isPlainObject(next.toolClasses)) {
		const keptClasses: Record<string, string> = {};
		let movedMcp = 0;
		for (const [k, v] of Object.entries(next.toolClasses)) {
			if (/^mcp__/i.test(k) && v === "remote-read" && !/[()\s]/.test(k)) {
				slotRules.allow.push(k);
				movedMcp++;
			} else if (typeof v === "string") {
				keptClasses[k] = v;
			}
		}
		if (movedMcp > 0) {
			normalized.push(`moved ${movedMcp} mcp__* remote-read entry/entries from toolClasses to top-level allow`);
			structuralChanges += movedMcp;
		}
		delete next.toolClasses;
		if (Object.keys(keptClasses).length > 0) {
			normalized.push('removed retired "toolClasses" key');
			structuralChanges++;
		}
	}

	if (Object.prototype.hasOwnProperty.call(next, "toolRules")) {
		const tr = next.toolRules;
		let movedToolRules = 0;
		if (isPlainObject(tr)) {
			for (const slot of ["allow", "ask", "deny"] as const) {
				const list = tr[slot];
				if (!Array.isArray(list)) continue;
				for (const item of list) {
					if (!isPlainObject(item) || typeof item.tool !== "string" || !item.tool.trim()) continue;
					const tool = item.tool.trim();
					if (item.subject === undefined) {
						slotRules[slot].push(tool);
						movedToolRules++;
					} else if (typeof item.subject === "string") {
						if (item.match === "glob" || item.match === "regex") slotRules[slot].push(`${tool}(${item.subject})`);
						else slotRules[slot].push(formatExactToolRule(tool, item.subject));
						movedToolRules++;
					}
				}
			}
		}
		delete next.toolRules;
		normalized.push(movedToolRules > 0 ? `upgraded ${movedToolRules} retired toolRules entry/entries to top-level allow/ask/deny` : "removed empty/invalid toolRules key");
		structuralChanges += Math.max(1, movedToolRules);
	}

	for (const [oldKey, newKey] of [
		["maskPatterns", "secretMasks"],
		["maskExceptions", "secretMaskExceptions"],
	] as const) {
		if (Object.prototype.hasOwnProperty.call(next, oldKey)) {
			const oldList = stringList(next[oldKey]);
			const curList = stringList(next[newKey]);
			const merged = dedupe([...curList, ...oldList]);
			if (merged.length > 0 || Array.isArray(next[newKey])) {
				next[newKey] = merged;
			}
			delete next[oldKey];
			normalized.push(`renamed "${oldKey}" to "${newKey}"`);
			structuralChanges++;
		}
	}

	for (const key of DEAD_RETIRED_KEYS) {
		if (Object.prototype.hasOwnProperty.call(next, key)) {
			delete next[key];
			normalized.push(`removed retired "${key}" key`);
			structuralChanges++;
		}
	}

	if (next.version !== 2) {
		const hasAnyData = Object.keys(next).length > 0;
		next.version = 2;
		if (hasAnyData) {
			normalized.push("set version: 2");
			structuralChanges++;
		}
	}

	for (const slot of ["allow", "ask", "deny"] as const) {
		const deduped = dedupe(slotRules[slot]);
		if (deduped.length > 0 || Array.isArray(next[slot])) {
			next[slot] = deduped;
		}
	}

	return { config: next as GuardConfig, normalized, structuralChanges };
}

/**
 * Compute the migration and normalization for one scope. `existing` is the
 * scope's current guard.json; pass {} when absent.
 */
function migrateScope(
	src: { path: string; found: boolean; cfg: LegacyConfig },
	existing: GuardConfig,
	scope: "user" | "project",
): MigrateScopeReport {
	const patch: GuardConfig = {};
	const dropped: string[] = [];
	const suspected: string[] = [];

	const norm = normalizeExistingConfig(existing, scope);

	if (src.found) {
		const cfg = src.cfg;
		for (const slot of ["allow", "deny", "ask"] as const) {
			const converted = convertSlot(stringList(cfg[slot]), dropped, suspected, slot);
			if (converted.length > 0) patch[slot] = dedupe(converted);
		}

		// Path roots.
		const readRoots = stringList(cfg.readAllowPaths);
		if (readRoots.length > 0) patch.readRoots = readRoots;
		const writeRoots = stringList(cfg.writeAllowPaths).length > 0
			? stringList(cfg.writeAllowPaths)
			: stringList(cfg.bashAllowRedirectsTo);
		if (writeRoots.length > 0) patch.writeRoots = writeRoots;

		// autoMode & bashValidators: dropped in Guard v2.
		if (cfg.bashValidators && typeof cfg.bashValidators === "object") {
			dropped.push("bashValidators (Guard v2 uses built-in read-only validators)");
		}
		if (cfg.autoMode && typeof cfg.autoMode === "object") {
			dropped.push("autoMode (Guard v2 retired the LLM classifier)");
		}

		// Dropped scalar settings.
		if (cfg.defaultAction !== undefined) dropped.push(`defaultAction: ${JSON.stringify(cfg.defaultAction)} (guard has no global default; cells decide)`);
		if (cfg.toolDefaults !== undefined) dropped.push("toolDefaults (guard classifies tools and uses profile cells instead)");
		if (cfg.nonInteractiveAsk !== undefined) dropped.push(`nonInteractiveAsk: ${JSON.stringify(cfg.nonInteractiveAsk)} (guard always denies headless prompts)`);
		for (const key of IMPLICIT_TOGGLE_KEYS) {
			if (cfg[key] !== undefined) dropped.push(`${key}: ${JSON.stringify(cfg[key])} (implicit-allow toggles have no guard home; cwd and roots are always readable)`);
		}
		if (cfg.autoMode && typeof cfg.autoMode === "object" && (cfg.autoMode as LegacyAutoMode).classifyAllShell !== undefined) {
			dropped.push("autoMode.classifyAllShell (guard's auto profile screens exactly the classify cells)");
		}
	}

	const applied = Object.keys(patch).length === 0
		? { next: norm.config, added: 0 }
		: mergeGuardConfigPatch(norm.config, patch, { scope, strict: false, countScalarChanges: true });
	const changes = norm.structuralChanges + applied.added;
	const finalConfig: GuardConfig = changes > 0 || src.found ? { version: 2, ...applied.next } : applied.next;
	return {
		sourcePath: src.path,
		sourceFound: src.found,
		patch,
		nextConfig: finalConfig,
		normalized: norm.normalized,
		changes,
		dropped,
		suspectedRunners: suspected,
	};
}

/**
 * Compute the migration and normalization for both scopes. Pure: no writes;
 * legacy reads and existing guard.json reads only. The caller writes
 * `nextConfig` per scope via withGuardConfigTransaction.
 */
export function computeMigration(home: string = homedir(), cwd: string = process.cwd()): MigrateReport {
	const userSrc = readLegacy(home, cwd, true);
	const projectSrc = readLegacy(home, cwd, false);
	const user = migrateScope(userSrc, loadUserConfigRaw(home), "user");
	const project = migrateScope(projectSrc, loadProjectConfigRaw(cwd), "project");

	const lines: string[] = [];
	for (const [label, scope, target] of [
		["user", user, "~/.pi/agent/guard.json"],
		["project", project, ".pi/guard.local.json"],
	] as const) {
		if (!scope.sourceFound && scope.normalized.length === 0) {
			lines.push(`${label}: no legacy pi-tool-permissions config found (looked near ${scope.sourcePath}) and ${target} needs no normalization`);
			continue;
		}
		if (scope.sourceFound) {
			const converted = countConverted(scope);
			lines.push(`${label}: ${scope.sourcePath} -> ${target}`);
			lines.push(`  ${converted} legacy rule(s)/setting(s) converted; ${scope.changes} change(s) to apply to ${target}`);
		} else {
			lines.push(`${label}: normalize ${target}`);
			lines.push(`  ${scope.changes} change(s) to apply to ${target}`);
		}
		if (scope.normalized.length > 0) {
			lines.push("  normalized in existing config:");
			for (const n of scope.normalized) lines.push(`    - ${n}`);
		}
		if (scope.suspectedRunners.length > 0) {
			lines.push("  suspected project-code runners (copied, but purge manually):");
			for (const r of scope.suspectedRunners) lines.push(`    - ${r}`);
		}
		if (scope.dropped.length > 0) {
			lines.push("  dropped (no guard home):");
			for (const d of scope.dropped) lines.push(`    - ${d}`);
		}
	}
	return { user, project, summary: lines.join("\n") };
}

function countConverted(scope: MigrateScopeReport): number {
	let n = 0;
	const patch = scope.patch as Record<string, unknown>;
	for (const value of Object.values(patch)) {
		if (Array.isArray(value)) n += value.length;
		else if (value && typeof value === "object") {
			for (const v of Object.values(value as Record<string, unknown>)) {
				if (Array.isArray(v)) n += v.length;
				else n += 1;
			}
		} else n += 1;
	}
	return n;
}

/**
 * Create a backup of a regular config file before migration without clobbering
 * existing backups or following symlinks. Uses `${path}.bak` when absent, or
 * `${path}.bak.1`, `${path}.bak.2`, ... if a regular `.bak` already exists.
 * Returns the backup path, or null when the source file does not exist.
 */
export function backupConfigFile(path: string): string | null {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new Error(`refusing to back up non-regular config file: ${path}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}

	const checkCandidate = (candidate: string): boolean => {
		try {
			const bstat = lstatSync(candidate);
			if (bstat.isSymbolicLink() || !bstat.isFile()) {
				throw new Error(`refusing to write backup over symlink or non-regular file: ${candidate}`);
			}
			return false; // regular file already exists
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
			throw err;
		}
	};

	const baseBackup = `${path}.bak`;
	if (checkCandidate(baseBackup)) {
		copyFileSync(path, baseBackup, constants.COPYFILE_EXCL);
		return baseBackup;
	}
	for (let i = 1; i <= 1000; i++) {
		const candidate = `${baseBackup}.${i}`;
		if (checkCandidate(candidate)) {
			copyFileSync(path, candidate, constants.COPYFILE_EXCL);
			return candidate;
		}
	}
	const fallback = `${baseBackup}.${Date.now()}`;
	checkCandidate(fallback);
	copyFileSync(path, fallback, constants.COPYFILE_EXCL);
	return fallback;
}

