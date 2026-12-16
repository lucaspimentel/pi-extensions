/**
 * Rule parsing and matching: glob and /regex/ patterns with the optional
 * " *" pair transform. Ported from extensions/pi-tool-permissions/rules.ts
 * (copied and adapted; that file is never modified or imported by guard).
 * Rule tool names are case-insensitive and underscore-agnostic; guard adds
 * bash (and powershell) as matchable rule tools.
 */

import { normalizeMatchPath } from "./paths.ts";

export function ruleToolForNamespace(shell: "host-bash" | "pwsh"): "bash" | "powershell" {
	return shell === "pwsh" ? "powershell" : "bash";
}

/** Escape a subject into an anchored exact pattern. */
export function escapeExactPattern(subject: string): string {
	return subject.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/**
 * Bash subjects with glob metacharacters or regex-shaped text need an exact
 * regex to avoid unintentionally broadening the suggested rule. PowerShell
 * prefills retain their existing semantics.
 */
export function globAllowRule(shell: "host-bash" | "pwsh", subject: string): string {
	const tool = ruleToolForNamespace(shell);
	if (shell === "host-bash" && (/[?*]/.test(subject) || (subject.startsWith("/") && subject.endsWith("/")))) {
		return `${tool}(/^${escapeExactPattern(subject)}$/)`;
	}
	return `${tool}(${subject})`;
}

export function exactDenyRule(shell: "host-bash" | "pwsh", subject: string): string {
	return `${ruleToolForNamespace(shell)}(/^${escapeExactPattern(subject)}$/)`;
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
 * Normalize a tool name for comparison: lowercase and strip underscores.
 * Makes WebSearch, websearch, and web_search all equivalent.
 */
export function normalizeTool(name: string): string {
	return name.toLowerCase().replace(/_/g, "");
}

/**
 * Compile a glob (or `/regex/`) into a RegExp matching the whole string, case-insensitive.
 *
 * Special glob rule: a space-asterisk pair `" *"` is treated as *optional*; it compiles
 * to `( .*)?` so that `HostBash(git status *)` matches both `"git status"` and
 * `"git status -s"`. A bare `*` without a leading space is unaffected (e.g. `npm*`
 * still requires the matched string to start with `npm`).
 */
export function compilePattern(pattern: string): RegExp {
	if (pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
		return new RegExp(pattern.slice(1, -1), "i");
	}
	// Use a placeholder (U+0000) to protect " *" sequences before other transforms.
	const PLACEHOLDER = "\u0000";
	const escaped = pattern
		.replace(/ \*/g, PLACEHOLDER)          // 1. mark " *" pairs
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")  // 2. escape regex specials
		.replace(/\*/g, ".*")                   // 3. remaining * → .*
		.replace(/\?/g, ".")                    // 4. ? → .
		.replace(/\u0000/g, "( .*)?");          // 5. placeholder → optional space+anything
	return new RegExp(`^${escaped}$`, "i");
}

/** A general structured tool rule. Subjects are adapter-defined opaque strings, not paths. */
export interface ToolRule {
	tool: string;
	subject?: string;
	/** Exact is the default. Glob supports * and ? (case-sensitive); regex is /pattern/ (case-sensitive). */
	match?: "exact" | "glob" | "regex";
}

const TOP_LEVEL_RULE_RE = /^([A-Za-z0-9_]+)(?:\(([\s\S]*)\))?$/;
const compiledToolRegexCache = new Map<string, RegExp>();
const compiledPatternCache = new Map<string, RegExp>();
const MAX_COMPILED_TOOL_REGEX_CACHE = 256;

export function isValidRuleToolName(tool: string): boolean {
	return /^[A-Za-z0-9_]+$/.test(tool);
}

/** Cached `compilePattern` for stateless matchers (`compilePattern` sets only `"i"`). */
export function compiledPatternCached(pattern: string): RegExp {
	let re = compiledPatternCache.get(pattern);
	if (!re) {
		re = compilePattern(pattern);
		if (compiledPatternCache.size >= MAX_COMPILED_TOOL_REGEX_CACHE) compiledPatternCache.clear();
		compiledPatternCache.set(pattern, re);
	}
	return re;
}

function compiledToolRegex(body: string): RegExp {
	let re = compiledToolRegexCache.get(body);
	if (!re) {
		re = new RegExp(body);
		if (compiledToolRegexCache.size >= MAX_COMPILED_TOOL_REGEX_CACHE) compiledToolRegexCache.clear();
		compiledToolRegexCache.set(body, re);
	}
	return re;
}

/** Map legacy rule tool prefixes to their canonical tool name for matching. */
export function canonicalRuleTool(name: string): string {
	const t = normalizeTool(name);
	if (t === "hostbash" || t === "bash") return "bash";
	if (t === "pwsh" || t === "powershell") return "powershell";
	return t;
}

/** True when a Pi tool name is an MCP tool (direct `mcp__*` or `mcp` proxy). */
export function isMcpToolName(toolName: string): boolean {
	const lower = toolName.toLowerCase();
	return lower === "mcp" || lower.startsWith("mcp__");
}

/**
 * The classification name a `toolClasses` key or MCP rule matches against.
 * Built-in MCP calls arrive as `mcp__<server>__<tool>` and pass through
 * unchanged. The `mcp` proxy (pi-mcp-adapter) carries the target in
 * `input.tool` (and optionally a `server` field).
 */
export function classificationName(toolName: string, input: Record<string, unknown> = {}): string {
	if (toolName.toLowerCase() !== "mcp") return toolName;
	const inner = typeof input.tool === "string" ? input.tool : "";
	if (!inner) return toolName;
	const server = typeof input.server === "string" && input.server ? input.server : undefined;
	return server ? `mcp__${server}__${inner}` : `mcp:${inner}`;
}

export interface WebFetchRule {
	pattern?: string;
	raw: string;
}

export interface ExecRule {
	pattern?: string;
	raw: string;
}

export type McpRule =
	| { kind: "bare"; pattern: string; raw: string }
	| { kind: "proxy"; pattern?: string; raw: string };

export type ParsedTopLevelRule =
	| { ok: true; kind: "host-shell"; raw: string }
	| { ok: true; kind: "exec"; raw: string; rule: ExecRule }
	| { ok: true; kind: "web-fetch"; raw: string; rule: WebFetchRule }
	| { ok: true; kind: "mcp"; raw: string; rule: McpRule }
	| { ok: true; kind: "structured"; raw: string; rule: ToolRule }
	| { ok: false; error: string };

function escapeExactRegex(subject: string): string {
	return escapeExactPattern(subject)
		.replace(/\r/g, "\\r")
		.replace(/\n/g, "\\n");
}

/** Format an exact structured tool rule string, escaping metacharacters via anchored regex only when needed. */
export function formatExactToolRule(tool: string, subject: string): string {
	if (subject === "" || /[?*\r\n]/.test(subject) || (subject.length >= 2 && subject.startsWith("/") && subject.endsWith("/"))) {
		return `${tool}(/^${escapeExactRegex(subject)}$/)`;
	}
	return `${tool}(${subject})`;
}

const SPECIAL_RULE_TOOLS: Readonly<Record<string, {
	kind: "host-shell" | "exec" | "web-fetch" | "mcp";
	canonical: string;
	label: string;
}>> = {
	hostbash: { kind: "host-shell", canonical: "bash", label: "host-shell" },
	bash: { kind: "host-shell", canonical: "bash", label: "host-shell" },
	pwsh: { kind: "host-shell", canonical: "powershell", label: "host-shell" },
	powershell: { kind: "host-shell", canonical: "powershell", label: "host-shell" },
	exec: { kind: "exec", canonical: "exec", label: "exec" },
	webfetch: { kind: "web-fetch", canonical: "web_fetch", label: "web_fetch" },
	mcp: { kind: "mcp", canonical: "mcp", label: "mcp" },
};

function validateDomainPattern(
	tool: string,
	pattern: string | undefined,
	canonical: string,
	label: string,
): { ok: true } | { ok: false; error: string } {
	if (tool !== canonical) {
		return { ok: false, error: `legacy rule prefix "${tool}" is no longer supported; use "${canonical}" (run /guard migrate)` };
	}
	if (pattern === "") {
		return { ok: false, error: `empty pattern in ${tool}(); omit parentheses for a tool-wide rule` };
	}
	if (pattern !== undefined && /[\r\n]/.test(pattern)) {
		return { ok: false, error: `invalid ${label} rule` };
	}
	if (pattern !== undefined && pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
		try {
			new RegExp(pattern.slice(1, -1), "i");
		} catch (err) {
			return { ok: false, error: `invalid regex: ${err instanceof Error ? err.message : String(err)}` };
		}
	}
	return { ok: true };
}

/** Rewrite legacy rule prefixes (HostBash, Bash, Pwsh, WebFetch, Mcp) to canonical lowercase names. */
export function canonicalizeRuleString(raw: string): { canonical: string; changed: boolean } {
	const trimmed = raw.trim();
	const m = trimmed.match(TOP_LEVEL_RULE_RE);
	if (!m) return { canonical: trimmed, changed: false };
	const tool = m[1];
	const pattern = m[2];
	const target = SPECIAL_RULE_TOOLS[normalizeTool(tool)]?.canonical;
	if (!target || tool === target) return { canonical: trimmed, changed: false };
	const canonical = pattern !== undefined ? `${target}(${pattern})` : target;
	return { canonical, changed: true };
}

/** Parse one entry from top-level allow/ask/deny into a host-shell, web_fetch, mcp, or structured rule. */
export function parseTopLevelRule(value: unknown): ParsedTopLevelRule {
	if (typeof value !== "string") return { ok: false, error: "must be a string" };
	const trimmed = value.trim();
	if (!trimmed) return { ok: false, error: "empty rule" };
	if (/^mcp__/i.test(trimmed)) {
		if (/[()\s]/.test(trimmed)) {
			return { ok: false, error: "bare mcp__* tool rules cannot take parentheses or whitespace" };
		}
		return { ok: true, kind: "mcp", raw: trimmed, rule: { kind: "bare", pattern: trimmed, raw: trimmed } };
	}
	const m = trimmed.match(TOP_LEVEL_RULE_RE);
	if (!m) return { ok: false, error: "expected Tool or Tool(pattern)" };
	const tool = m[1];
	const pattern = m[2];
	const special = SPECIAL_RULE_TOOLS[normalizeTool(tool)];
	if (special) {
		const check = validateDomainPattern(tool, pattern, special.canonical, special.label);
		if (!check.ok) return check;
		if (special.kind === "host-shell") {
			return { ok: true, kind: "host-shell", raw: trimmed };
		}
		if (special.kind === "exec") {
			return {
				ok: true,
				kind: "exec",
				raw: trimmed,
				rule: { ...(pattern !== undefined ? { pattern } : {}), raw: trimmed },
			};
		}
		if (special.kind === "web-fetch") {
			return {
				ok: true,
				kind: "web-fetch",
				raw: trimmed,
				rule: { ...(pattern !== undefined ? { pattern } : {}), raw: trimmed },
			};
		}
		return {
			ok: true,
			kind: "mcp",
			raw: trimmed,
			rule: { kind: "proxy", ...(pattern !== undefined ? { pattern } : {}), raw: trimmed },
		};
	}
	if (pattern === undefined) {
		return { ok: true, kind: "structured", raw: trimmed, rule: { tool } };
	}
	if (pattern === "") {
		return { ok: false, error: "empty pattern in Tool(); omit parentheses for a tool-wide rule" };
	}
	if (pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
		try {
			new RegExp(pattern.slice(1, -1));
		} catch (err) {
			return { ok: false, error: `invalid regex: ${err instanceof Error ? err.message : String(err)}` };
		}
		return { ok: true, kind: "structured", raw: trimmed, rule: { tool, subject: pattern, match: "regex" } };
	}
	if (pattern.includes("*") || pattern.includes("?")) {
		return { ok: true, kind: "structured", raw: trimmed, rule: { tool, subject: pattern, match: "glob" } };
	}
	return { ok: true, kind: "structured", raw: trimmed, rule: { tool, subject: pattern, match: "exact" } };
}

/** Match an exec rule against a command line (`<command> <args joined>`). */
export function execRuleMatches(rule: ExecRule, commandLine: string): boolean {
	if (rule.pattern === undefined) return true;
	try {
		return compiledPatternCached(rule.pattern).test(commandLine);
	} catch {
		return false;
	}
}

/** Match a web_fetch rule against a URL. */
export function webFetchRuleMatches(rule: WebFetchRule, url: string): boolean {
	if (rule.pattern === undefined) return true;
	try {
		return compiledPatternCached(rule.pattern).test(url);
	} catch {
		return false;
	}
}

/** Match an MCP rule (bare mcp__* glob or mcp(...) proxy/pattern) against a tool call. */
export function mcpRuleMatches(rule: McpRule, toolName: string, input: Record<string, unknown> = {}): boolean {
	if (!isMcpToolName(toolName)) return false;
	const name = classificationName(toolName, input);
	if (rule.kind === "bare") {
		try {
			return compiledPatternCached(rule.pattern).test(name);
		} catch {
			return false;
		}
	}
	if (rule.pattern === undefined) return true;
	try {
		const re = compiledPatternCached(rule.pattern);
		if (re.test(name)) return true;
		if (toolName.toLowerCase() === "mcp" && typeof input.tool === "string" && input.tool) {
			return re.test(input.tool);
		}
		return false;
	} catch {
		return false;
	}
}

/** Validate a structured tool rule string without widening malformed rules. */
export function parseToolRule(value: unknown): ToolRule | null {
	const parsed = parseTopLevelRule(value);
	return parsed.ok && parsed.kind === "structured" ? parsed.rule : null;
}

/** True when a structured tool rule string is provably limited to an exact match of one of the reference subjects. */
export function isExactStructuredRule(line: string, references: readonly string[]): boolean {
	const top = parseTopLevelRule(line);
	if (!top.ok) return false;
	if (top.kind === "exec") {
		const pattern = top.rule.pattern;
		if (pattern === undefined) return false;
		if (pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
			const body = pattern.slice(1, -1);
			return references.some((reference) => body === `^${escapeExactRegex(reference)}$`);
		}
		return !pattern.includes("*") && !pattern.includes("?");
	}
	if (top.kind !== "structured" || top.rule.subject === undefined) return false;
	if (top.rule.match === "exact") return true;
	if (top.rule.match === "regex") {
		const body = top.rule.subject.slice(1, -1);
		return references.some((reference) => body === `^${escapeExactRegex(reference)}$`);
	}
	return false;
}

/** Match one adapter-provided subject; tool-wide rules also match an absent subject. */
export function toolRuleMatches(rule: ToolRule, tool: string, subject?: string): boolean {
	if (rule.tool !== tool) return false;
	if (rule.subject === undefined) return true;
	if (subject === undefined) return false;
	if (rule.match === "regex") return compiledToolRegex(rule.subject.slice(1, -1)).test(subject);
	if (rule.match !== "glob") return rule.subject === subject;
	// Dynamic programming avoids exponential regex backtracking on repeated stars.
	// Array.from gives ? one Unicode code point, including a newline.
	const chars = Array.from(subject);
	let previous = new Uint8Array(chars.length + 1);
	previous[0] = 1;
	for (const token of rule.subject) {
		const next = new Uint8Array(chars.length + 1);
		if (token === "*") next[0] = previous[0];
		for (let i = 1; i <= chars.length; i++) {
			if (token === "*") next[i] = previous[i] || next[i - 1];
			else if (previous[i - 1] && (token === "?" || token === chars[i - 1])) next[i] = 1;
		}
		previous = next;
	}
	return previous[chars.length] === 1;
}

export interface ParsedRule {
	tool: string;
	pattern?: string;
	regex?: RegExp;
	raw: string;
}

export function parseRule(raw: string): ParsedRule | null {
	const trimmed = (raw ?? "").trim();
	if (!trimmed) return null;
	const m = trimmed.match(/^([A-Za-z0-9_]+)(?:\((.*)\))?$/);
	if (!m) return null;
	const tool = normalizeTool(m[1]);
	const pattern = m[2];
	return {
		tool,
		pattern,
		regex: pattern ? compilePattern(pattern) : undefined,
		raw: trimmed,
	};
}

/**
 * The field of the tool input that a rule pattern matches against. Guard
 * domain names: hostbash and pwsh match the command; write/edit match the
 * path; webfetch matches the URL; mcp matches the MCP tool name.
 */
export function getMatchField(toolName: string, input: Record<string, unknown>): string {
	const t = normalizeTool(toolName);
	if (t === "bash" || t === "hostbash" || t === "pwsh" || t === "powershell") return String(input.command ?? "");
	if (t === "write" || t === "edit") return String(input.path ?? "");
	if (t === "webfetch") return String(input.url ?? "");
	if (t === "mcp") return String(input.tool ?? "");
	try {
		return JSON.stringify(input);
	} catch {
		return "";
	}
}

function isPathTool(toolName: string): boolean {
	const t = normalizeTool(toolName);
	return t === "write" || t === "edit";
}

export function ruleMatches(rule: ParsedRule, toolName: string, input: Record<string, unknown>, cwd?: string): boolean {
	if (canonicalRuleTool(rule.tool) !== canonicalRuleTool(toolName)) return false;
	if (!rule.regex) return true;
	const field = getMatchField(toolName, input);
	// For path-based tools, also test the cwd-resolved absolute path so that a
	// rule like Write(/abs/dir/**) matches relative calls. The original field
	// is tested first to preserve relative user rules like Write(.env*).
	if (cwd && field && isPathTool(toolName)) {
		const resolved = normalizeMatchPath(field, cwd);
		if (resolved !== field && rule.regex.test(resolved)) return true;
	}
	return rule.regex.test(field);
}

/**
 * Returns true when an allow rule is eligible to authorize a shell command
 * that contains a top-level *file* output redirection (e.g. `rg x > out.txt`).
 *
 * A broad allow rule whose pattern contains no `>` (e.g. `bash(rg *)`) is
 * intentionally NOT redirect-aware: it would otherwise silently authorize
 * writing to arbitrary files via redirection. To pre-allow a redirected form,
 * the user must add a rule whose pattern explicitly includes the redirect
 * operator (e.g. `bash(rg * > *)`). A bare rule (no pattern) is treated
 * as non-redirect-aware for the same reason.
 *
 * `deny` and `ask` rules are redirect-agnostic; safety rules must always win
 * over a redirected command, so this filter applies to the `allow` list only.
 */
export function rulePatternAllowsRedirect(rule: ParsedRule): boolean {
	return typeof rule.pattern === "string" && rule.pattern.includes(">");
}
