/**
 * Rule parsing and matching: glob and /regex/ patterns with the optional
 * " *" pair transform. Ported from extensions/pi-tool-permissions/rules.ts
 * (copied and adapted; that file is never modified or imported by guard).
 * Rule tool names are case-insensitive and underscore-agnostic; guard adds
 * HostBash (and Pwsh) as matchable rule tools.
 */

import { normalizeMatchPath } from "./paths.ts";
import { escapeExactPattern } from "./shell-rule-prefill.ts";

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
const MAX_COMPILED_TOOL_REGEX_CACHE = 256;

export function isValidRuleToolName(tool: string): boolean {
	return /^[A-Za-z0-9_]+$/.test(tool);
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

export type ParsedTopLevelRule =
	| { ok: true; kind: "host-shell"; raw: string }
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

/** Parse one entry from top-level allow/ask/deny into either a host-shell rule or a structured ToolRule. */
export function parseTopLevelRule(value: unknown): ParsedTopLevelRule {
	if (typeof value !== "string") return { ok: false, error: "must be a string" };
	const trimmed = value.trim();
	if (!trimmed) return { ok: false, error: "empty rule" };
	const m = trimmed.match(TOP_LEVEL_RULE_RE);
	if (!m) return { ok: false, error: "expected Tool or Tool(pattern)" };
	const tool = m[1];
	const pattern = m[2];
	const normalized = normalizeTool(tool);
	if (normalized === "bash") {
		return { ok: false, error: 'use "HostBash(...)" instead of "Bash(...)"' };
	}
	if (normalized === "hostbash" || normalized === "pwsh") {
		if (pattern !== undefined && /[\r\n]/.test(pattern)) {
			return { ok: false, error: "invalid host-shell rule" };
		}
		if (pattern !== undefined && pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
			try {
				new RegExp(pattern.slice(1, -1), "i");
			} catch (err) {
				return { ok: false, error: `invalid regex: ${err instanceof Error ? err.message : String(err)}` };
			}
		}
		return { ok: true, kind: "host-shell", raw: trimmed };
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

/** Validate a structured tool rule string without widening malformed rules. */
export function parseToolRule(value: unknown): ToolRule | null {
	const parsed = parseTopLevelRule(value);
	return parsed.ok && parsed.kind === "structured" ? parsed.rule : null;
}

/** True when a structured tool rule string is provably limited to an exact match of one of the reference subjects. */
export function isExactStructuredRule(line: string, references: readonly string[]): boolean {
	const parsed = parseToolRule(line);
	if (!parsed || parsed.subject === undefined) return false;
	if (parsed.match === "exact") return true;
	if (parsed.match === "regex") {
		const body = parsed.subject.slice(1, -1);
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
	if (t === "bash" || t === "hostbash" || t === "pwsh") return String(input.command ?? "");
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
	if (rule.tool !== normalizeTool(toolName)) return false;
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
 * A broad allow rule whose pattern contains no `>` (e.g. `HostBash(rg *)`) is
 * intentionally NOT redirect-aware: it would otherwise silently authorize
 * writing to arbitrary files via redirection. To pre-allow a redirected form,
 * the user must add a rule whose pattern explicitly includes the redirect
 * operator (e.g. `HostBash(rg * > *)`). A bare rule (no pattern) is treated
 * as non-redirect-aware for the same reason.
 *
 * `deny` and `ask` rules are redirect-agnostic; safety rules must always win
 * over a redirected command, so this filter applies to the `allow` list only.
 */
export function rulePatternAllowsRedirect(rule: ParsedRule): boolean {
	return typeof rule.pattern === "string" && rule.pattern.includes(">");
}
