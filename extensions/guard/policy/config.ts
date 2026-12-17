/**
 * guard.json v2: user scope at ~/.pi/agent/guard.json, project scope at
 * <cwd>/.pi/guard.local.json (machine-local, not committed). All keys are
 * optional; everything has a built-in default.
 *
 * Merge semantics: scalar keys project-wins (cycleShortcut); list keys
 * (protectedPaths, secretMasks, secretMaskExceptions, readRoots, writeRoots)
 * unioned with dedupe; top-level allow/ask/deny rules unioned per domain/slot
 * (deny > ask > allow is applied at decision time, not merge time).
 */

import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseModelRef } from "../../shared/model-pin.ts";
import { DEFAULT_BASH_VALIDATORS } from "./bashtier.ts";
import { normalizeTool, parseTopLevelRule, type ExecRule, type McpRule, type ToolRule, type WebFetchRule } from "./rules.ts";

export const USER_CONFIG_REL = "guard.json";
export const PROJECT_CONFIG_REL = join(".pi", "guard.local.json");

/** Rule lists for the host shell tier (`bash(...)` / `powershell(...)` rules). */
export interface HostBashRules {
	allow?: string[];
	deny?: string[];
	ask?: string[];
}

/** Resolved exec rules (populated from top-level allow/ask/deny). */
export interface ExecRules {
	allow?: ExecRule[];
	deny?: ExecRule[];
	ask?: ExecRule[];
}

/** Resolved structured tool rules (populated from top-level allow/ask/deny). */
export interface ToolRules {
	allow?: ToolRule[];
	deny?: ToolRule[];
	ask?: ToolRule[];
}

/** Resolved web_fetch rules (populated from top-level allow/ask/deny). */
export interface WebFetchRules {
	allow?: WebFetchRule[];
	deny?: WebFetchRule[];
	ask?: WebFetchRule[];
}

/** Resolved MCP rules (populated from top-level allow/ask/deny). */
export interface McpRules {
	allow?: McpRule[];
	deny?: McpRule[];
	ask?: McpRule[];
}

export interface GuardConfig {
	/** Schema version (v2). */
	version?: 2;
	/** Cycle hotkey; default "ctrl+alt+g". */
	cycleShortcut?: string;
	/** Top-level allow rules: bash(...), powershell(...), exec(...), web_fetch(...), mcp__* / mcp(...), and structured tool rules. */
	allow?: string[];
	/** Top-level ask rules. */
	ask?: string[];
	/** Top-level deny rules. */
	deny?: string[];
	/** Extra top-level protected path names (added to the built-in list). */
	protectedPaths?: string[];
	/** Extra secret-mask filename patterns (added to the built-in list). */
	secretMasks?: string[];
	/** Secret-mask exceptions (per-project opt-outs, e.g. ".env.example"). */
	secretMaskExceptions?: string[];
	/** Read roots for local read path containment. */
	readRoots?: string[];
	/** Writable roots for local write containment and redirect exemptions. */
	writeRoots?: string[];
}

/** Fully merged, ready-to-use policy configuration. */
export interface ResolvedGuardConfig {
	cycleShortcut: string;
	protectedPaths: string[];
	secretMasks: string[];
	secretMaskExceptions: string[];
	/** Derived from webFetchRules.allow for Phase 1 compat. */
	webFetchAllow: string[];
	webFetchRules: Required<WebFetchRules>;
	/** Invalid web_fetch deny/ask configuration must fail closed for web_fetch. */
	webFetchRulesInvalid?: boolean;
	mcpRules: Required<McpRules>;
	/** Invalid MCP deny/ask configuration must fail closed for MCP tools. */
	mcpRulesInvalid?: boolean;
	hostBash: Required<HostBashRules>;
	/** Invalid host-shell deny/ask configuration must fail closed for host shells. */
	hostShellRulesInvalid?: boolean;
	execRules: Required<ExecRules>;
	/** Invalid exec deny/ask configuration must fail closed for exec. */
	execRulesInvalid?: boolean;
	toolRules: Required<ToolRules>;
	/** Invalid structured tool-rule configuration must not weaken enrolled tools. */
	toolRulesInvalid?: boolean;
	readRoots: string[];
	/** Runtime-only read roots from loaded Pi skills (never read from or written to guard.json). */
	skillReadRoots?: readonly string[];
	writeRoots: string[];
	/** Phase 1 compat defaults. */
	bashValidators: Record<string, string>;
	toolClasses: Record<string, string>;
	/** The cwd the project scope was loaded against. */
	cwd: string;
}

export function userConfigPath(home: string = homedir()): string {
	return join(home, ".pi", "agent", USER_CONFIG_REL);
}

export function projectConfigPath(cwd: string): string {
	return join(cwd, PROJECT_CONFIG_REL);
}

export interface ConfigFileFingerprint {
	exists: boolean;
	mtimeMs: number;
	size: number;
	sha256: string;
	rejected?: string;
	raw?: string;
}

/**
 * Stat and hash a config file using lstatSync. Rejects symlinks and non-regular
 * files so reload/corruption checks fail closed.
 */
export function statAndHashConfigFile(path: string): ConfigFileFingerprint {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			return {
				exists: true,
				mtimeMs: stat.mtimeMs,
				size: stat.size,
				sha256: "",
				rejected: `${path}: refusing symlink or non-regular config file`,
			};
		}
		const buf = readFileSync(path);
		const sha256 = createHash("sha256").update(buf).digest("hex");
		return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size, sha256, raw: buf.toString("utf8") };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return { exists: false, mtimeMs: 0, size: 0, sha256: "" };
		}
		return {
			exists: true,
			mtimeMs: 0,
			size: 0,
			sha256: "",
			rejected: `${path}: failed to stat/read (${(err as Error).message})`,
		};
	}
}

function readJsonSafe(path: string, warnings: string[], preloaded?: ConfigFileFingerprint): { config: GuardConfig | null; corrupt: boolean } {
	const fp = preloaded ?? statAndHashConfigFile(path);
	if (!fp.exists) return { config: null, corrupt: false };
	if (fp.rejected) {
		warnings.push(fp.rejected);
		return { config: null, corrupt: true };
	}
	try {
		const raw = fp.raw ?? readFileSync(path, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			warnings.push(`${path}: top-level value must be an object; ignoring file`);
			return { config: null, corrupt: true };
		}
		return { config: parsed as GuardConfig, corrupt: false };
	} catch (err) {
		warnings.push(`${path}: failed to read (${(err as Error).message}); ignoring file`);
		return { config: null, corrupt: true };
	}
}

function withConfigLock<T>(path: string, run: () => T): T {
	const lock = `${path}.lock`;
	mkdirSync(dirname(lock), { recursive: true });
	const deadline = Date.now() + 2_000;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			if (Date.now() >= deadline) throw new Error(`guard config lock is busy: ${lock}; if its owner has exited, remove the lock directory manually`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
	try {
		return run();
	} finally {
		rmdirSync(lock);
	}
}

function writeJson(path: string, data: GuardConfig): void {
	mkdirSync(dirname(path), { recursive: true });
	let mode = 0o600;
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`guard config is not a regular file: ${path}`);
		mode = stat.mode & 0o7777;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	const temp = `${path}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
	let fd: number | undefined;
	let created = false;
	try {
		fd = openSync(temp, "wx", 0o600);
		created = true;
		writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		// Windows inherits the directory ACL, so replacement can reset or broaden a custom file ACL.
		chmodSync(temp, mode);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, path);
		created = false;
	} finally {
		try {
			if (fd !== undefined) closeSync(fd);
		} finally {
			if (created) unlinkSync(temp);
		}
	}
}

export interface GuardConfigTransaction {
	user: GuardConfig;
	project: GuardConfig;
	warnings: string[];
	write(scope: "user" | "project", config: GuardConfig): void;
}

/** Guard writers coordinate on the user lock first, then the project lock. */
export function withGuardConfigTransaction<T>(cwd: string, home: string, run: (tx: GuardConfigTransaction) => T): T {
	const userPath = userConfigPath(home);
	const projectPath = projectConfigPath(cwd);
	return withConfigLock(userPath, () => withConfigLock(projectPath, () => {
		const warnings: string[] = [];
		let active = true;
		const tx: GuardConfigTransaction = {
			user: loadUserConfigRaw(home, warnings),
			project: loadProjectConfigRaw(cwd, warnings),
			warnings,
			write(scope, config) {
				if (!active) throw new Error("guard config transaction has ended");
				writeJson(scope === "user" ? userPath : projectPath, config);
				tx[scope] = config;
			},
		};
		try {
			const result = run(tx);
			if (result && (typeof result === "object" || typeof result === "function") && "then" in result && typeof result.then === "function") throw new Error("guard config transaction must be synchronous");
			return result;
		} finally {
			active = false;
		}
	}));
}

export function loadUserConfigRaw(home: string = homedir(), warnings: string[] = []): GuardConfig {
	return readJsonSafe(userConfigPath(home), warnings).config ?? {};
}

export function saveUserConfig(cfg: GuardConfig, home: string = homedir()): void {
	withConfigLock(userConfigPath(home), () => writeJson(userConfigPath(home), cfg));
}

/** Phase 1 compat helper retained for tests/callers. */
export function setUserModelPin(ref: string, home: string = homedir()): void {
	if (!parseModelRef(ref)) throw new Error(`invalid model reference "${ref}"; expected "provider/modelId"`);
	withConfigLock(userConfigPath(home), () => {
		const warnings: string[] = [];
		const existing = loadUserConfigRaw(home, warnings) as Record<string, unknown>;
		if (warnings.length) throw new Error(warnings.join("; "));
		writeJson(userConfigPath(home), { ...existing, model: ref.trim() } as GuardConfig);
	});
}

/** Phase 1 compat helper retained for tests/callers. */
export function clearUserModelPin(home: string = homedir()): boolean {
	return withConfigLock(userConfigPath(home), () => {
		const warnings: string[] = [];
		const existing = loadUserConfigRaw(home, warnings) as Record<string, unknown>;
		if (warnings.length) throw new Error(warnings.join("; "));
		if (!Object.prototype.hasOwnProperty.call(existing, "model")) return false;
		delete existing.model;
		writeJson(userConfigPath(home), existing as GuardConfig);
		return true;
	});
}

export function loadProjectConfigRaw(cwd: string, warnings: string[] = []): GuardConfig {
	return readJsonSafe(projectConfigPath(cwd), warnings).config ?? {};
}

export function saveProjectConfig(cwd: string, cfg: GuardConfig): void {
	withGuardConfigTransaction(cwd, homedir(), (tx) => tx.write("project", cfg));
}

/** Append validated structured tool rule strings to top-level allow/deny without discarding unrelated config. */
export function saveToolRulesInTransaction(
	tx: GuardConfigTransaction,
	scope: "user" | "project",
	intent: "allow" | "deny",
	rules: readonly string[],
	expectedTool: string,
): void {
	const warnings = [...tx.warnings];
	const existing = tx[scope];
	const coerced = coerceTopLevelRules(existing, warnings, scope);
	if (tx.warnings.length || coerced.hasSyntaxErrors) throw new Error("cannot save rules to invalid guard configuration");
	const current = Array.isArray(existing[intent]) ? [...existing[intent]] : [];
	for (const raw of rules) {
		const parsed = parseTopLevelRule(raw);
		if (parsed.ok && expectedTool === "exec" && parsed.kind === "exec") {
			if (!current.includes(parsed.raw)) current.push(parsed.raw);
			continue;
		}
		if (!parsed.ok || parsed.kind !== "structured") throw new Error(`invalid structured tool rule: ${String(raw)}`);
		if (parsed.rule.tool !== expectedTool) {
			throw new Error(`rule tool '${parsed.rule.tool}' does not match '${expectedTool}'`);
		}
		if (!current.includes(parsed.raw)) current.push(parsed.raw);
	}
	tx.write(scope, { ...existing, [intent]: current });
}

export const USER_ONLY_CONFIG_KEYS: readonly string[] = ["model", "classifier"];

export function leftoverUserOnlyProjectKeys(cwd: string): string[] {
	const raw = loadProjectConfigRaw(cwd) as Record<string, unknown>;
	return USER_ONLY_CONFIG_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(raw, key));
}

/** Load both scopes (raw, unmerged); warnings go to console.warn. */
export function loadConfigRaws(cwd: string, home: string = homedir()): { user: GuardConfig; project: GuardConfig; warnings: string[] } {
	const warnings: string[] = [];
	const user = loadUserConfigRaw(home, warnings);
	const project = loadProjectConfigRaw(cwd, warnings);
	for (const w of warnings) console.warn(`[guard] ${w}`);
	return { user, project, warnings };
}

function stringList(value: unknown, warnings: string[], label: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
		warnings.push(`guard config: ${label} must be a list of strings; ignoring it`);
		return [];
	}
	return value as string[];
}

function invalidRuleDomain(value: unknown): "host-shell" | "exec" | "web-fetch" | "mcp" | "structured" {
	if (typeof value !== "string") return "structured";
	const trimmed = value.trim();
	if (/^mcp__/i.test(trimmed)) return "mcp";
	const m = trimmed.match(/^([A-Za-z0-9_]+)(?:\(|$)/);
	if (!m) return "structured";
	const p = normalizeTool(m[1]);
	if (p === "hostbash" || p === "bash" || p === "pwsh" || p === "powershell") return "host-shell";
	if (p === "exec") return "exec";
	if (p === "webfetch") return "web-fetch";
	if (p === "mcp") return "mcp";
	return "structured";
}

function coerceTopLevelRules(
	raw: GuardConfig,
	warnings: string[],
	scope: string,
): {
	hostBash: Required<HostBashRules>;
	execRules: Required<ExecRules>;
	webFetchRules: Required<WebFetchRules>;
	mcpRules: Required<McpRules>;
	toolRules: Required<ToolRules>;
	invalidStructured: boolean;
	invalidHostShell: boolean;
	invalidExec: boolean;
	invalidWebFetch: boolean;
	invalidMcp: boolean;
	hasSyntaxErrors: boolean;
} {
	const hostBash: Required<HostBashRules> = { allow: [], deny: [], ask: [] };
	const execRules: Required<ExecRules> = { allow: [], deny: [], ask: [] };
	const webFetchRules: Required<WebFetchRules> = { allow: [], deny: [], ask: [] };
	const mcpRules: Required<McpRules> = { allow: [], deny: [], ask: [] };
	const toolRules: Required<ToolRules> = { allow: [], deny: [], ask: [] };
	let invalidStructured = false;
	let invalidHostShell = false;
	let invalidExec = false;
	let invalidWebFetch = false;
	let invalidMcp = false;
	let hasSyntaxErrors = false;
	for (const slot of ["allow", "deny", "ask"] as const) {
		const value = raw[slot];
		if (value === undefined) continue;
		if (!Array.isArray(value)) {
			warnings.push(`guard config: ${scope} ${slot} must be a list; ignoring it`);
			invalidStructured = true;
			hasSyntaxErrors = true;
			if (slot === "deny" || slot === "ask") {
				invalidHostShell = true;
				invalidExec = true;
				invalidWebFetch = true;
				invalidMcp = true;
			}
			continue;
		}
		for (const [index, item] of value.entries()) {
			const parsed = parseTopLevelRule(item);
			if (!parsed.ok) {
				warnings.push(`guard config: ${scope} ${slot}[${index}] is invalid (${parsed.error}); ignoring it`);
				hasSyntaxErrors = true;
				const domain = invalidRuleDomain(item);
				if (domain === "structured") invalidStructured = true;
				else if (slot === "deny" || slot === "ask") {
					if (domain === "host-shell") invalidHostShell = true;
					else if (domain === "exec") invalidExec = true;
					else if (domain === "web-fetch") invalidWebFetch = true;
					else invalidMcp = true;
				}
				continue;
			}
			if (parsed.kind === "host-shell") hostBash[slot].push(parsed.raw);
			else if (parsed.kind === "exec") execRules[slot].push(parsed.rule);
			else if (parsed.kind === "web-fetch") webFetchRules[slot].push(parsed.rule);
			else if (parsed.kind === "mcp") mcpRules[slot].push(parsed.rule);
			else toolRules[slot].push(parsed.rule);
		}
	}
	return { hostBash, execRules, webFetchRules, mcpRules, toolRules, invalidStructured, invalidHostShell, invalidExec, invalidWebFetch, invalidMcp, hasSyntaxErrors };
}

export function dedupe(items: string[]): string[] {
	return Array.from(new Set(items));
}

/** Add raw top-level rules into a resolved config's per-domain slot for hypothetical evaluation. */
export function withAddedTopLevelRules(
	config: ResolvedGuardConfig,
	slot: "allow" | "deny",
	rules: readonly string[],
	opts?: { requireKind?: "host-shell" | "exec" | "web-fetch" | "mcp"; label?: string },
): { ok: true; config: ResolvedGuardConfig } | { ok: false; error: string } {
	const shell: string[] = [];
	const execList: ExecRule[] = [];
	const webFetch: WebFetchRule[] = [];
	const mcp: McpRule[] = [];
	for (const raw of rules) {
		const parsed = parseTopLevelRule(raw);
		if (!parsed.ok) {
			if (opts?.requireKind) return { ok: false, error: `invalid ${opts.label ?? opts.requireKind} rule: ${raw}` };
			continue;
		}
		if (opts?.requireKind && parsed.kind !== opts.requireKind) {
			return { ok: false, error: `invalid ${opts.label ?? opts.requireKind} rule: ${raw}` };
		}
		if (parsed.kind === "host-shell") shell.push(parsed.raw);
		else if (parsed.kind === "exec") execList.push(parsed.rule);
		else if (parsed.kind === "web-fetch") webFetch.push(parsed.rule);
		else if (parsed.kind === "mcp") mcp.push(parsed.rule);
	}
	return {
		ok: true,
		config: {
			...config,
			...(shell.length > 0 ? { hostBash: { ...config.hostBash, [slot]: dedupe([...config.hostBash[slot], ...shell]) } } : {}),
			...(execList.length > 0 ? { execRules: { ...config.execRules, [slot]: [...config.execRules[slot], ...execList] } } : {}),
			...(webFetch.length > 0 ? { webFetchRules: { ...config.webFetchRules, [slot]: [...config.webFetchRules[slot], ...webFetch] } } : {}),
			...(mcp.length > 0 ? { mcpRules: { ...config.mcpRules, [slot]: [...config.mcpRules[slot], ...mcp] } } : {}),
		},
	};
}

const LEGACY_V1_KEYS = [
	"hostBash",
	"webFetchAllow",
	"toolRules",
	"maskPatterns",
	"maskExceptions",
	"model",
	"classifier",
	"classifierEnvironment",
	"classifierAllow",
	"classifierSoftDeny",
	"classifierHardDeny",
	"gondolin",
] as const;

function warnLegacyKeys(raw: GuardConfig, scope: string, warnings: string[]): void {
	const record = raw as Record<string, unknown>;
	for (const key of LEGACY_V1_KEYS) {
		if (Object.prototype.hasOwnProperty.call(record, key)) {
			warnings.push(`guard config: ${scope} "${key}" is a legacy v1 key and is ignored; run /guard migrate`);
		}
	}
}

/**
 * Pure merge of user + project config into a ResolvedGuardConfig. Factored
 * from loadConfig so tests can exercise the merge without touching disk.
 */
export function mergeConfig(
	user: GuardConfig,
	project: GuardConfig,
	cwd: string,
	home: string = homedir(),
): ResolvedGuardConfig & { warnings: string[]; hasSyntaxErrors: boolean } {
	void home;
	const warnings: string[] = [];
	const cycleShortcut =
		typeof project.cycleShortcut === "string" && project.cycleShortcut
			? project.cycleShortcut
			: typeof user.cycleShortcut === "string" && user.cycleShortcut
				? user.cycleShortcut
				: "ctrl+alt+g";
	warnLegacyKeys(user, "user", warnings);
	warnLegacyKeys(project, "project", warnings);
	const userTop = coerceTopLevelRules(user, warnings, "user");
	const projectTop = coerceTopLevelRules(project, warnings, "project");
	const toolRulesInvalid = userTop.invalidStructured || projectTop.invalidStructured;
	const hostShellRulesInvalid = userTop.invalidHostShell || projectTop.invalidHostShell;
	const execRulesInvalid = userTop.invalidExec || projectTop.invalidExec;
	const webFetchRulesInvalid = userTop.invalidWebFetch || projectTop.invalidWebFetch;
	const mcpRulesInvalid = userTop.invalidMcp || projectTop.invalidMcp;
	const hasSyntaxErrors = userTop.hasSyntaxErrors || projectTop.hasSyntaxErrors;

	const execRules: Required<ExecRules> = {
		allow: [...userTop.execRules.allow, ...projectTop.execRules.allow],
		deny: [...userTop.execRules.deny, ...projectTop.execRules.deny],
		ask: [...userTop.execRules.ask, ...projectTop.execRules.ask],
	};
	const webFetchRules: Required<WebFetchRules> = {
		allow: [...userTop.webFetchRules.allow, ...projectTop.webFetchRules.allow],
		deny: [...userTop.webFetchRules.deny, ...projectTop.webFetchRules.deny],
		ask: [...userTop.webFetchRules.ask, ...projectTop.webFetchRules.ask],
	};
	const mcpRules: Required<McpRules> = {
		allow: [...userTop.mcpRules.allow, ...projectTop.mcpRules.allow],
		deny: [...userTop.mcpRules.deny, ...projectTop.mcpRules.deny],
		ask: [...userTop.mcpRules.ask, ...projectTop.mcpRules.ask],
	};
	return {
		cycleShortcut,
		protectedPaths: dedupe([...stringList(user.protectedPaths, warnings, "protectedPaths"), ...stringList(project.protectedPaths, warnings, "protectedPaths")]),
		secretMasks: dedupe([...stringList(user.secretMasks, warnings, "secretMasks"), ...stringList(project.secretMasks, warnings, "secretMasks")]),
		secretMaskExceptions: dedupe([...stringList(user.secretMaskExceptions, warnings, "secretMaskExceptions"), ...stringList(project.secretMaskExceptions, warnings, "secretMaskExceptions")]),
		webFetchAllow: dedupe(webFetchRules.allow.map((rule) => rule.pattern ?? "*")),
		webFetchRules,
		webFetchRulesInvalid,
		mcpRules,
		mcpRulesInvalid,
		hostBash: {
			allow: dedupe([...userTop.hostBash.allow, ...projectTop.hostBash.allow]),
			deny: dedupe([...userTop.hostBash.deny, ...projectTop.hostBash.deny]),
			ask: dedupe([...userTop.hostBash.ask, ...projectTop.hostBash.ask]),
		},
		hostShellRulesInvalid,
		execRules,
		execRulesInvalid,
		// Keep scope order and duplicates; this layer does not decide precedence.
		toolRules: {
			allow: [...userTop.toolRules.allow, ...projectTop.toolRules.allow],
			deny: [...userTop.toolRules.deny, ...projectTop.toolRules.deny],
			ask: [...userTop.toolRules.ask, ...projectTop.toolRules.ask],
		},
		toolRulesInvalid,
		readRoots: dedupe([...stringList(user.readRoots, warnings, "readRoots"), ...stringList(project.readRoots, warnings, "readRoots")]),
		writeRoots: dedupe([...stringList(user.writeRoots, warnings, "writeRoots"), ...stringList(project.writeRoots, warnings, "writeRoots")]),
		bashValidators: { ...DEFAULT_BASH_VALIDATORS },
		toolClasses: {},
		cwd,
		warnings,
		hasSyntaxErrors,
	};
}

/** Load and merge both scopes; warnings go to console.warn. */
export function loadConfig(cwd: string, home: string = homedir()): ResolvedGuardConfig {
	const { user, project, warnings } = loadConfigRaws(cwd, home);
	const merged = mergeConfig(user, project, cwd, home);
	// An unreadable or invalid config could contain a tool, shell, exec, web_fetch, or MCP deny/ask rule.
	if (warnings.length > 0 || merged.hasSyntaxErrors) {
		merged.toolRulesInvalid = true;
		merged.hostShellRulesInvalid = true;
		merged.execRulesInvalid = true;
		merged.webFetchRulesInvalid = true;
		merged.mcpRulesInvalid = true;
	}
	return merged;
}

export interface ConfigReloadResult {
	changed: boolean;
	corrupt: boolean;
	warnings: string[];
	config: ResolvedGuardConfig;
}

export interface ConfigReloader {
	get(): ResolvedGuardConfig;
	check(): ConfigReloadResult;
	sync(): void;
}

function fingerprintsEqual(a: ConfigFileFingerprint, b: ConfigFileFingerprint): boolean {
	return a.exists === b.exists
		&& a.mtimeMs === b.mtimeMs
		&& a.size === b.size
		&& a.sha256 === b.sha256
		&& a.rejected === b.rejected;
}

function stripAllowRules(cfg: ResolvedGuardConfig): ResolvedGuardConfig {
	return {
		...cfg,
		hostBash: { ...cfg.hostBash, allow: [] },
		execRules: { ...cfg.execRules, allow: [] },
		webFetchRules: { ...cfg.webFetchRules, allow: [] },
		webFetchAllow: [],
		mcpRules: { ...cfg.mcpRules, allow: [] },
		toolRules: { ...cfg.toolRules, allow: [] },
		toolRulesInvalid: true,
		hostShellRulesInvalid: true,
		execRulesInvalid: true,
		webFetchRulesInvalid: true,
		mcpRulesInvalid: true,
	};
}

const RESTRICTION_LIST_KEYS = [
	"protectedPaths",
	"secretMasks",
	"secretMaskExceptions",
	"readRoots",
	"writeRoots",
] as const;

function stripRawFingerprint(fp: ConfigFileFingerprint): ConfigFileFingerprint {
	const { raw: _raw, ...rest } = fp;
	return rest;
}

function extractDenyAskOnly(cfg: GuardConfig): GuardConfig {
	const out: GuardConfig = {};
	if (Array.isArray(cfg.deny)) out.deny = [...cfg.deny];
	if (Array.isArray(cfg.ask)) out.ask = [...cfg.ask];
	if (Array.isArray(cfg.protectedPaths)) out.protectedPaths = [...cfg.protectedPaths];
	if (Array.isArray(cfg.secretMasks)) out.secretMasks = [...cfg.secretMasks];
	return out;
}

/**
 * Create a lightweight stat+sha256 config reloader for user and project guard
 * config files. On deletion, reverts that scope to defaults. On symlink
 * rejection, invalid JSON, or malformed rules/fields, fails closed: drops ALL
 * allow rules while preserving previous deny/ask rules and restrictions, and
 * returning warnings + corrupt: true.
 */
export function createConfigReloader(cwd: string, home: string = homedir()): ConfigReloader {
	const userPath = userConfigPath(home);
	const projectPath = projectConfigPath(cwd);

	let userFp: ConfigFileFingerprint | null = null;
	let projectFp: ConfigFileFingerprint | null = null;
	let lastValidUser: GuardConfig = {};
	let lastValidProject: GuardConfig = {};
	let lastCorrupt = false;
	let currentConfig: ResolvedGuardConfig;

	const evaluate = (
		preUserFp?: ConfigFileFingerprint,
		preProjectFp?: ConfigFileFingerprint,
	): { corrupt: boolean; warnings: string[]; config: ResolvedGuardConfig } => {
		const warnings: string[] = [];
		const nextUserFp = preUserFp ?? statAndHashConfigFile(userPath);
		const nextProjectFp = preProjectFp ?? statAndHashConfigFile(projectPath);

		const readScope = (
			path: string,
			fp: ConfigFileFingerprint,
			prevValid: GuardConfig,
		): { cfg: GuardConfig; nextValid: GuardConfig; corrupt: boolean } => {
			if (!fp.exists) return { cfg: {}, nextValid: {}, corrupt: false };
			const read = readJsonSafe(path, warnings, fp);
			if (read.corrupt || !read.config) {
				return { cfg: extractDenyAskOnly(prevValid), nextValid: prevValid, corrupt: true };
			}
			const scopeWarnings: string[] = [];
			const coerced = coerceTopLevelRules(read.config, scopeWarnings, path);
			let hasFieldErrors = false;
			for (const key of RESTRICTION_LIST_KEYS) {
				const val = (read.config as Record<string, unknown>)[key];
				if (val !== undefined && (!Array.isArray(val) || val.some((v) => typeof v !== "string"))) {
					scopeWarnings.push(`guard config: ${path} ${key} must be a list of strings; ignoring it`);
					hasFieldErrors = true;
				}
			}
			if (coerced.hasSyntaxErrors || hasFieldErrors) {
				warnings.push(...scopeWarnings);
				return { cfg: extractDenyAskOnly(prevValid), nextValid: prevValid, corrupt: true };
			}
			return { cfg: read.config, nextValid: read.config, corrupt: false };
		};

		const u = readScope(userPath, nextUserFp, lastValidUser);
		const p = readScope(projectPath, nextProjectFp, lastValidProject);
		userFp = stripRawFingerprint(nextUserFp);
		projectFp = stripRawFingerprint(nextProjectFp);
		lastValidUser = u.nextValid;
		lastValidProject = p.nextValid;

		const merged = mergeConfig(u.cfg, p.cfg, cwd, home);
		warnings.push(...merged.warnings);
		const corrupt = u.corrupt || p.corrupt || merged.hasSyntaxErrors;
		const baseConfig = corrupt ? stripAllowRules(merged) : merged;
		const config: ResolvedGuardConfig & { warnings?: string[] } = { ...baseConfig, warnings };
		lastCorrupt = corrupt;
		currentConfig = config;
		return { corrupt, warnings, config };
	};

	const initial = evaluate();
	currentConfig = initial.config;

	return {
		get() {
			return currentConfig;
		},
		sync() {
			evaluate();
		},
		check(): ConfigReloadResult {
			const nextUserFp = statAndHashConfigFile(userPath);
			const nextProjectFp = statAndHashConfigFile(projectPath);
			if (
				userFp && projectFp
				&& fingerprintsEqual(userFp, nextUserFp)
				&& fingerprintsEqual(projectFp, nextProjectFp)
			) {
				return { changed: false, corrupt: lastCorrupt, warnings: [], config: currentConfig };
			}
			const result = evaluate(nextUserFp, nextProjectFp);
			return { changed: true, corrupt: result.corrupt, warnings: result.warnings, config: result.config };
		},
	};
}

const LIST_KEYS: readonly (keyof GuardConfig)[] = [
	"allow",
	"ask",
	"deny",
	"protectedPaths",
	"secretMasks",
	"secretMaskExceptions",
	"readRoots",
	"writeRoots",
];

export type ConfigScope = "user" | "project";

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

/** Merge a GuardConfig patch onto an existing scope object without mutating it. */
export function mergeGuardConfigPatch(
	existing: GuardConfig,
	patch: Partial<GuardConfig>,
	opts: { scope: ConfigScope; strict?: boolean; countScalarChanges?: boolean },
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

	if (patch.cycleShortcut !== undefined) {
		if (opts.countScalarChanges && next.cycleShortcut !== patch.cycleShortcut) added++;
		next.cycleShortcut = patch.cycleShortcut;
	}

	if (patch.version !== undefined) {
		if (opts.countScalarChanges && next.version !== patch.version) added++;
		next.version = patch.version;
	}

	return { next, added };
}

/**
 * Union a patch into one guard.json scope: user (~/.pi/agent/guard.json) or
 * project (<cwd>/.pi/guard.local.json). List keys are unioned with dedupe.
 * Existing entries are never removed, so re-running with the same patch adds nothing.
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
