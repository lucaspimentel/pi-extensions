/**
 * guard.json: user scope at ~/.pi/agent/guard.json, project scope at
 * <cwd>/.pi/guard.local.json (machine-local, not committed; mirrors the
 * pi-tool-permissions convention). All keys are optional; everything has a
 * built-in default. Corrupt or partially valid files fail safe: warn and use
 * defaults for the bad keys, never throw.
 *
 * The classifier model pin is the top-level string "model"
 * ("provider/modelId", see ../../shared/model-pin.ts) and is read from the
 * USER config only: a project "model" (or the retired "classifier" object) is
 * ignored, and index.ts warns about it once per session.
 *
 * Merge semantics (mirroring pi-tool-permissions): scalar keys project-wins
 * (cycleShortcut); list keys (protectedPaths, maskPatterns, maskExceptions,
 * classifierEnvironment, classifier NL lists, readRoots, writeRoots) unioned
 * with dedupe; top-level allow/ask/deny rules (plus deprecated hostBash and
 * webFetchAllow) unioned per domain/slot (deny > ask > allow is applied at
 * decision time, not merge time).
 */

import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { coerceModelPin, parseModelRef } from "../../shared/model-pin.ts";
import { DEFAULT_BASH_VALIDATORS, BASH_VALIDATOR_NONE } from "./bashtier.ts";
import { DEFAULT_CLASSIFIER } from "./classifier.ts";
import { isToolClass, OWNED_EXECUTORS, TOOL_CLASSES } from "./classes.ts";
import { compilePattern, normalizeTool, parseTopLevelRule, type McpRule, type ToolRule, type WebFetchRule } from "./rules.ts";

export const USER_CONFIG_REL = "guard.json";
export const PROJECT_CONFIG_REL = join(".pi", "guard.local.json");

/** Rule lists for the host shell tier (`bash(...)` / `powershell(...)` rules). */
export interface HostBashRules {
	allow?: string[];
	deny?: string[];
	ask?: string[];
}

/** Resolved structured tool rules (populated from top-level allow/ask/deny). */
export interface ToolRules {
	allow?: ToolRule[];
	deny?: ToolRule[];
	ask?: ToolRule[];
}

/** Resolved web_fetch rules (populated from top-level allow/ask/deny and legacy webFetchAllow). */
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
	/** Cycle hotkey; default "ctrl+alt+g" (pi-tool-permissions owns ctrl+alt+p). */
	cycleShortcut?: string;
	/** Top-level allow rules: bash(...), powershell(...), web_fetch(...), mcp__* / mcp(...), and structured tool rules. */
	allow?: string[];
	/** Top-level ask rules. */
	ask?: string[];
	/** Top-level deny rules. */
	deny?: string[];
	/** Extra top-level protected path names (added to the built-in list). */
	protectedPaths?: string[];
	/** Extra secret-mask filename patterns (added to the built-in list). */
	maskPatterns?: string[];
	/** Mask exceptions (per-project opt-outs, e.g. ".env.local"). */
	maskExceptions?: string[];
	/** Legacy web_fetch URL globs that are NOT exfil-capable (deprecated: use web_fetch(...) in allow). */
	webFetchAllow?: string[];
	/** Legacy HostBash(...) / Pwsh(...) rules for the host shell tier (deprecated: use top-level allow/ask/deny). */
	hostBash?: HostBashRules;
	/** Read roots for the read-only tier's path containment. */
	readRoots?: string[];
	/** Writable roots for write/edit (default profile) and redirect exemptions. */
	writeRoots?: string[];
	/**
	 * Classifier model pin, "provider/modelId". Read from the user config
	 * only; when absent or unusable the classifier uses the session model.
	 */
	model?: string;
	/** Free-text facts shown to the classifier. */
	classifierEnvironment?: string[];
	/** Additive natural-language classifier lists (on top of the defaults). */
	classifierAllow?: string[];
	classifierSoftDeny?: string[];
	classifierHardDeny?: string[];
	/** Per-command validator mapping ({ "duckdb": "readonly-duckdb" }; "none" disables). */
	bashValidators?: Record<string, string>;
	/** Tool-class overrides: exact names or globs to a ToolClass; beats the built-in map. */
	toolClasses?: Record<string, string>;
}

/** Fully merged, ready-to-use policy configuration. */
export interface ResolvedGuardConfig {
	cycleShortcut: string;
	protectedPaths: string[];
	maskPatterns: string[];
	maskExceptions: string[];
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
	toolRules: Required<ToolRules>;
	/** Invalid structured tool-rule configuration must not weaken enrolled tools. */
	toolRulesInvalid?: boolean;
	readRoots: string[];
	writeRoots: string[];
	/** User-config classifier pin ("provider/modelId"); the session model when absent. */
	model?: string;
	classifierEnvironment: string[];
	classifierAllow: string[];
	classifierSoftDeny: string[];
	classifierHardDeny: string[];
	bashValidators: Record<string, string>;
	toolClasses: Record<string, string>;
	/** The cwd the project scope was loaded against (tier path checks, rules). */
	cwd: string;
}

export function userConfigPath(home: string = homedir()): string {
	return join(home, ".pi", "agent", USER_CONFIG_REL);
}

export function projectConfigPath(cwd: string): string {
	return join(cwd, PROJECT_CONFIG_REL);
}

function readJsonSafe(path: string, warnings: string[]): GuardConfig | null {
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			warnings.push(`${path}: top-level value must be an object; ignoring file`);
			return null;
		}
		return parsed as GuardConfig;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		warnings.push(`${path}: failed to read (${(err as Error).message}); ignoring file`);
		return null;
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
		if (!stat.isFile()) throw new Error(`guard config is not a regular file: ${path}`);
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
	return readJsonSafe(userConfigPath(home), warnings) ?? {};
}

export function saveUserConfig(cfg: GuardConfig, home: string = homedir()): void {
	withConfigLock(userConfigPath(home), () => writeJson(userConfigPath(home), cfg));
}

/**
 * Persist the classifier model pin ("provider/modelId") into the user config
 * as the top-level "model" key, preserving every sibling key. User scope
 * only: there is no project-scope pin. Invalid config and write errors throw.
 */
export function setUserModelPin(ref: string, home: string = homedir()): void {
	if (!parseModelRef(ref)) throw new Error(`invalid model reference "${ref}"; expected "provider/modelId"`);
	withConfigLock(userConfigPath(home), () => {
		const warnings: string[] = [];
		const existing = loadUserConfigRaw(home, warnings);
		if (warnings.length) throw new Error(warnings.join("; "));
		writeJson(userConfigPath(home), { ...existing, model: ref.trim() });
	});
}

/**
 * Remove the "model" pin from the user config, leaving every other key in
 * place. Returns false when there was no pin: nothing is read-modify-written
 * and the file is left byte-for-byte unchanged.
 */
export function clearUserModelPin(home: string = homedir()): boolean {
	return withConfigLock(userConfigPath(home), () => {
		const warnings: string[] = [];
		const existing = loadUserConfigRaw(home, warnings);
		if (warnings.length) throw new Error(warnings.join("; "));
		if (!Object.prototype.hasOwnProperty.call(existing, "model")) return false;
		delete existing.model;
		writeJson(userConfigPath(home), existing);
		return true;
	});
}

export function loadProjectConfigRaw(cwd: string, warnings: string[] = []): GuardConfig {
	return readJsonSafe(projectConfigPath(cwd), warnings) ?? {};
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
		if (!parsed.ok || parsed.kind !== "structured") throw new Error(`invalid structured tool rule: ${String(raw)}`);
		if (parsed.rule.tool !== expectedTool) {
			throw new Error(`rule tool '${parsed.rule.tool}' does not match '${expectedTool}'`);
		}
		if (!current.includes(parsed.raw)) current.push(parsed.raw);
	}
	tx.write(scope, { ...existing, [intent]: current });
}

/**
 * Keys read from the user config only: the classifier pin ("model" and the
 * retired "classifier"). A project file must not pick the classifier model, so
 * these are ignored in project scope; `leftoverUserOnlyProjectKeys` reports them once per session.
 */
export const USER_ONLY_CONFIG_KEYS: readonly string[] = ["model", "classifier"];

/**
 * User-only keys present in the raw project config, for the once-per-session
 * warning in index.ts. Derived from `USER_ONLY_CONFIG_KEYS` so the list and the
 * warning cannot disagree.
 */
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

function coerceHostBash(raw: unknown, warnings: string[]): Required<HostBashRules> {
	if (raw === undefined) return { allow: [], deny: [], ask: [] };
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push("guard config: hostBash must be an object; ignoring it");
		return { allow: [], deny: [], ask: [] };
	}
	const o = raw as HostBashRules;
	return {
		allow: stringList(o.allow, warnings, "hostBash.allow"),
		deny: stringList(o.deny, warnings, "hostBash.deny"),
		ask: stringList(o.ask, warnings, "hostBash.ask"),
	};
}

function invalidRuleDomain(value: unknown): "host-shell" | "web-fetch" | "mcp" | "structured" {
	if (typeof value !== "string") return "structured";
	const trimmed = value.trim();
	if (/^mcp__/i.test(trimmed)) return "mcp";
	const m = trimmed.match(/^([A-Za-z0-9_]+)(?:\(|$)/);
	if (!m) return "structured";
	const p = normalizeTool(m[1]);
	if (p === "hostbash" || p === "bash" || p === "pwsh" || p === "powershell") return "host-shell";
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
	webFetchRules: Required<WebFetchRules>;
	mcpRules: Required<McpRules>;
	toolRules: Required<ToolRules>;
	invalidStructured: boolean;
	invalidHostShell: boolean;
	invalidWebFetch: boolean;
	invalidMcp: boolean;
	hasSyntaxErrors: boolean;
} {
	const hostBash: Required<HostBashRules> = { allow: [], deny: [], ask: [] };
	const webFetchRules: Required<WebFetchRules> = { allow: [], deny: [], ask: [] };
	const mcpRules: Required<McpRules> = { allow: [], deny: [], ask: [] };
	const toolRules: Required<ToolRules> = { allow: [], deny: [], ask: [] };
	let invalidStructured = false;
	let invalidHostShell = false;
	let invalidWebFetch = false;
	let invalidMcp = false;
	let hasSyntaxErrors = false;
	if (Object.prototype.hasOwnProperty.call(raw, "toolRules")) {
		warnings.push(`guard config: ${scope} "toolRules" was removed; move rules to top-level "allow", "ask", and "deny" arrays (e.g. "git_write(commit:*)")`);
		invalidStructured = true;
		hasSyntaxErrors = true;
	}
	for (const slot of ["allow", "deny", "ask"] as const) {
		const value = raw[slot];
		if (value === undefined) continue;
		if (!Array.isArray(value)) {
			warnings.push(`guard config: ${scope} ${slot} must be a list; ignoring it`);
			invalidStructured = true;
			hasSyntaxErrors = true;
			if (slot === "deny" || slot === "ask") {
				invalidHostShell = true;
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
					else if (domain === "web-fetch") invalidWebFetch = true;
					else invalidMcp = true;
				}
				continue;
			}
			if ("deprecated" in parsed && parsed.deprecated) {
				warnings.push(`guard config: ${scope} ${slot}[${index}] ${parsed.deprecated}`);
			}
			if (parsed.kind === "host-shell") hostBash[slot].push(parsed.raw);
			else if (parsed.kind === "web-fetch") webFetchRules[slot].push(parsed.rule);
			else if (parsed.kind === "mcp") mcpRules[slot].push(parsed.rule);
			else toolRules[slot].push(parsed.rule);
		}
	}
	return { hostBash, webFetchRules, mcpRules, toolRules, invalidStructured, invalidHostShell, invalidWebFetch, invalidMcp, hasSyntaxErrors };
}

function coerceValidators(raw: unknown, warnings: string[]): Record<string, string> | undefined {
	if (raw === undefined) return undefined;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push("guard config: bashValidators must be an object; ignoring it");
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof v !== "string") {
			warnings.push(`guard config: bashValidators.${k} must be a string; ignoring it`);
			continue;
		}
		out[k] = v;
	}
	return out;
}

function coerceToolClasses(raw: unknown, warnings: string[]): Record<string, string> | undefined {
	if (raw === undefined) return undefined;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push("guard config: toolClasses must be an object; ignoring it");
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!isToolClass(v)) {
			warnings.push(`guard config: toolClasses["${k}"] must be one of ${TOOL_CLASSES.join(", ")}; ignoring it`);
			continue;
		}
		const owned = OWNED_EXECUTORS.filter((name) => {
			try { return compilePattern(k).test(name); } catch { return false; }
		});
		if (owned.length) {
			warnings.push(`guard config: toolClasses["${k}"] cannot reclassify owned executors (${owned.join(", ")}); ignored for those names`);
			if (!k.includes("*") && !k.includes("?")) continue;
		}
		out[k] = v;
	}
	return out;
}

export function dedupe(items: string[]): string[] {
	return Array.from(new Set(items));
}

/** Add raw top-level rules into a resolved config's per-domain slot for hypothetical evaluation. */
export function withAddedTopLevelRules(
	config: ResolvedGuardConfig,
	slot: "allow" | "deny",
	rules: readonly string[],
	opts?: { requireKind?: "host-shell" | "web-fetch" | "mcp"; label?: string },
): { ok: true; config: ResolvedGuardConfig } | { ok: false; error: string } {
	const shell: string[] = [];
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
		else if (parsed.kind === "web-fetch") webFetch.push(parsed.rule);
		else if (parsed.kind === "mcp") mcp.push(parsed.rule);
	}
	return {
		ok: true,
		config: {
			...config,
			...(shell.length > 0 ? { hostBash: { ...config.hostBash, [slot]: dedupe([...config.hostBash[slot], ...shell]) } } : {}),
			...(webFetch.length > 0 ? { webFetchRules: { ...config.webFetchRules, [slot]: [...config.webFetchRules[slot], ...webFetch] } } : {}),
			...(mcp.length > 0 ? { mcpRules: { ...config.mcpRules, [slot]: [...config.mcpRules[slot], ...mcp] } } : {}),
		},
	};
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
): ResolvedGuardConfig & { warnings: string[] } {
	const warnings: string[] = [];
	const cycleShortcut =
		typeof project.cycleShortcut === "string" && project.cycleShortcut
			? project.cycleShortcut
			: typeof user.cycleShortcut === "string" && user.cycleShortcut
				? user.cycleShortcut
				: "ctrl+alt+g";
	const userTop = coerceTopLevelRules(user, warnings, "user");
	const projectTop = coerceTopLevelRules(project, warnings, "project");
	const toolRulesInvalid = userTop.invalidStructured || projectTop.invalidStructured;
	const hostShellRulesInvalid = userTop.invalidHostShell || projectTop.invalidHostShell;
	const webFetchRulesInvalid = userTop.invalidWebFetch || projectTop.invalidWebFetch;
	const mcpRulesInvalid = userTop.invalidMcp || projectTop.invalidMcp;
	if (Object.prototype.hasOwnProperty.call(user, "hostBash")) {
		warnings.push('guard config: user "hostBash" is deprecated; move rules to top-level "allow", "ask", and "deny" and run /guard migrate');
	}
	if (Object.prototype.hasOwnProperty.call(project, "hostBash")) {
		warnings.push('guard config: project "hostBash" is deprecated; move rules to top-level "allow", "ask", and "deny" and run /guard migrate');
	}
	const userHostBash = coerceHostBash(user.hostBash, warnings);
	const projectHostBash = coerceHostBash(project.hostBash, warnings);
	if (Object.prototype.hasOwnProperty.call(user, "webFetchAllow")) {
		warnings.push('guard config: user "webFetchAllow" is deprecated; use "web_fetch(...)" in top-level "allow" and run /guard migrate');
	}
	if (Object.prototype.hasOwnProperty.call(project, "webFetchAllow")) {
		warnings.push('guard config: project "webFetchAllow" is deprecated; use "web_fetch(...)" in top-level "allow" and run /guard migrate');
	}
	const legacyWebFetchRules = dedupe([
		...stringList(user.webFetchAllow, warnings, "webFetchAllow"),
		...stringList(project.webFetchAllow, warnings, "webFetchAllow"),
	]).map((pattern): WebFetchRule => ({ pattern, raw: `web_fetch(${pattern})` }));
	const webFetchRules: Required<WebFetchRules> = {
		allow: [...legacyWebFetchRules, ...userTop.webFetchRules.allow, ...projectTop.webFetchRules.allow],
		deny: [...userTop.webFetchRules.deny, ...projectTop.webFetchRules.deny],
		ask: [...userTop.webFetchRules.ask, ...projectTop.webFetchRules.ask],
	};
	const mcpRules: Required<McpRules> = {
		allow: [...userTop.mcpRules.allow, ...projectTop.mcpRules.allow],
		deny: [...userTop.mcpRules.deny, ...projectTop.mcpRules.deny],
		ask: [...userTop.mcpRules.ask, ...projectTop.mcpRules.ask],
	};
	const validatorsRaw = { ...coerceValidators(user.bashValidators, warnings), ...coerceValidators(project.bashValidators, warnings) };
	// toolClasses: project wins per key; invalid classes are warned and ignored.
	const userClasses = coerceToolClasses(user.toolClasses, warnings) ?? {};
	const projectClasses = coerceToolClasses(project.toolClasses, warnings) ?? {};
	const toolClasses = { ...userClasses, ...projectClasses };
	// Built-in defaults sit at the bottom of the merge; entries set to the
	// "none" sentinel are stripped so any scope can disable a validator.
	const bashValidators = { ...DEFAULT_BASH_VALIDATORS, ...validatorsRaw };
	for (const [cmd, name] of Object.entries(bashValidators)) {
		if (name === BASH_VALIDATOR_NONE) delete bashValidators[cmd];
	}
	// Classifier pin: user config only (project
	// keys are ignored and reported separately by index.ts via
	// leftoverUserOnlyProjectKeys).
	const pin = coerceModelPin((user as Record<string, unknown>).model, "guard config");
	if (pin.warning) warnings.push(pin.warning);
	if (Object.prototype.hasOwnProperty.call(user, "classifier")) {
		warnings.push('guard config: the user "classifier" key is no longer read; use "model": "provider/modelId"');
	}
	if (Object.prototype.hasOwnProperty.call(user, "gondolin")) warnings.push('guard config: the user "gondolin" key is no longer read; the Gondolin sandbox backend was removed');
	return {
		cycleShortcut,
		protectedPaths: dedupe([...stringList(user.protectedPaths, warnings, "protectedPaths"), ...stringList(project.protectedPaths, warnings, "protectedPaths")]),
		maskPatterns: dedupe([...stringList(user.maskPatterns, warnings, "maskPatterns"), ...stringList(project.maskPatterns, warnings, "maskPatterns")]),
		maskExceptions: dedupe([...stringList(user.maskExceptions, warnings, "maskExceptions"), ...stringList(project.maskExceptions, warnings, "maskExceptions")]),
		webFetchAllow: dedupe(webFetchRules.allow.map((rule) => rule.pattern ?? "*")),
		webFetchRules,
		webFetchRulesInvalid,
		mcpRules,
		mcpRulesInvalid,
		hostBash: {
			allow: dedupe([...userHostBash.allow, ...projectHostBash.allow, ...userTop.hostBash.allow, ...projectTop.hostBash.allow]),
			deny: dedupe([...userHostBash.deny, ...projectHostBash.deny, ...userTop.hostBash.deny, ...projectTop.hostBash.deny]),
			ask: dedupe([...userHostBash.ask, ...projectHostBash.ask, ...userTop.hostBash.ask, ...projectTop.hostBash.ask]),
		},
		hostShellRulesInvalid,
		// Keep scope order and duplicates; this layer does not decide precedence.
		toolRules: {
			allow: [...userTop.toolRules.allow, ...projectTop.toolRules.allow],
			deny: [...userTop.toolRules.deny, ...projectTop.toolRules.deny],
			ask: [...userTop.toolRules.ask, ...projectTop.toolRules.ask],
		},
		toolRulesInvalid,
		readRoots: dedupe([...stringList(user.readRoots, warnings, "readRoots"), ...stringList(project.readRoots, warnings, "readRoots")]),
		writeRoots: dedupe([...stringList(user.writeRoots, warnings, "writeRoots"), ...stringList(project.writeRoots, warnings, "writeRoots")]),
		...(pin.ref ? { model: pin.ref } : {}),
		classifierEnvironment: dedupe([...stringList(user.classifierEnvironment, warnings, "classifierEnvironment"), ...stringList(project.classifierEnvironment, warnings, "classifierEnvironment")]),
		classifierAllow: dedupe([...stringList(user.classifierAllow, warnings, "classifierAllow"), ...stringList(project.classifierAllow, warnings, "classifierAllow")]),
		classifierSoftDeny: dedupe([...stringList(user.classifierSoftDeny, warnings, "classifierSoftDeny"), ...stringList(project.classifierSoftDeny, warnings, "classifierSoftDeny")]),
		classifierHardDeny: dedupe([...stringList(user.classifierHardDeny, warnings, "classifierHardDeny"), ...stringList(project.classifierHardDeny, warnings, "classifierHardDeny")]),
		bashValidators,
		toolClasses,
		cwd,
		warnings,
	};
}

/** Resolved classifier config (defaults at the bottom, additive lists). */
export function resolvedClassifierConfig(cfg: ResolvedGuardConfig) {
	return {
		environment: cfg.classifierEnvironment,
		allow: dedupe([...DEFAULT_CLASSIFIER.allow, ...cfg.classifierAllow]),
		soft_deny: dedupe([...DEFAULT_CLASSIFIER.soft_deny, ...cfg.classifierSoftDeny]),
		hard_deny: dedupe([...DEFAULT_CLASSIFIER.hard_deny, ...cfg.classifierHardDeny]),
	};
}

/** Load and merge both scopes; warnings go to console.warn. */
export function loadConfig(cwd: string, home: string = homedir()): ResolvedGuardConfig {
	const { user, project, warnings } = loadConfigRaws(cwd, home);
	const merged = mergeConfig(user, project, cwd, home);
	// An unreadable or invalid config could contain a tool, shell, web_fetch, or MCP deny/ask rule.
	if (warnings.length > 0) {
		merged.toolRulesInvalid = true;
		merged.hostShellRulesInvalid = true;
		merged.webFetchRulesInvalid = true;
		merged.mcpRulesInvalid = true;
	}
	return merged;
}
