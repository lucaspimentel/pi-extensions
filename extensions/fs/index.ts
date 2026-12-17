/** Guard-enforced structured filesystem tools: fs_list and fs_manage. */
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { chmodSync, closeSync, cpSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, rmdirSync, rmSync, renameSync, symlinkSync, unlinkSync, constants } from "node:fs";
import { join } from "node:path";
import { maskedReadPathReason, type PolicyState } from "../guard/policy/effects.ts";
import { executeStructured } from "../guard/policy/structured.ts";
import { displayPath } from "../shared/display-path.ts";
import { asRecord, expandedArgs, nonEmptyString, quoteArg, toolTitle } from "../shared/read-tool-call.ts";
import { chmodMode, LS_DEFAULT_LIMIT, LS_MAX_LIMIT, normalizeFsList, normalizeFsManage, type FsListAction, type FsManageAction, type NormalizedFsList } from "./adapters.ts";
import { containsProtectedDescendant, isCwdOrAncestorOrRoot, isProtectedLexicalOrReal, pathExistsLstat, readRefusal, tryRealpath, writeRefusal } from "./safety.ts";

export const WC_MAX_BYTES = 16 * 1024 * 1024;
const LS_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

interface FsToolDetails {
	action: FsListAction | FsManageAction;
	failureReason?: string;
	truncated?: boolean;
	maskedOmitted?: number;
	entryCount?: number;
	entryType?: "file" | "directory" | "symlink" | "other";
	size?: number;
	lines?: number;
	words?: number;
	bytes?: number;
}

function pathArg(value: unknown, cwd: string): string {
	const text = nonEmptyString(value);
	return text !== undefined ? quoteArg(displayPath(text, cwd)) : "...";
}

function recursiveTag(theme: Theme, rec: Record<string, unknown>): string {
	return rec.recursive === true ? theme.fg("muted", " (recursive)") : "";
}

function fsExpanded(name: string, args: unknown, theme: Theme): string {
	const title = toolTitle(name, theme);
	const body = expandedArgs(args, theme, ["action"]);
	return body === undefined ? title : `${title}\n${body}`;
}

function fsListCallLine(args: unknown, theme: Theme, cwd: string): string {
	const title = toolTitle("fs_list", theme);
	const rec = asRecord(args);
	const action = nonEmptyString(rec?.action);
	if (rec === undefined || action === undefined) return `${title} ${theme.fg("toolOutput", "...")}`;
	const act = theme.fg("accent", action);
	if (action === "ls") {
		const rawPath = nonEmptyString(rec.path);
		const path = rawPath !== undefined ? quoteArg(displayPath(rawPath, cwd)) : ".";
		const limitTag = Number.isFinite(rec.limit) ? theme.fg("muted", ` (limit ${rec.limit})`) : "";
		return `${title} ${act} ${theme.fg("toolOutput", path)}${limitTag}`;
	}
	if (action === "stat" || action === "wc") {
		return `${title} ${act} ${theme.fg("toolOutput", pathArg(rec.path, cwd))}`;
	}
	return `${title} ${act}`;
}

function fsManageCallLine(args: unknown, theme: Theme, cwd: string): string {
	const title = toolTitle("fs_manage", theme);
	const rec = asRecord(args);
	const action = nonEmptyString(rec?.action);
	if (rec === undefined || action === undefined) return `${title} ${theme.fg("toolOutput", "...")}`;
	const act = theme.fg("accent", action);
	switch (action) {
		case "mkdir":
		case "remove":
			return `${title} ${act} ${theme.fg("toolOutput", pathArg(rec.path, cwd))}${recursiveTag(theme, rec)}`;
		case "chmod": {
			const mode = nonEmptyString(rec.mode) ?? "...";
			return `${title} ${act} ${theme.fg("toolOutput", `${mode} ${pathArg(rec.path, cwd)}`)}`;
		}
		case "move":
		case "copy": {
			const tag = action === "copy" ? recursiveTag(theme, rec) : "";
			return `${title} ${act} ${theme.fg("toolOutput", `${pathArg(rec.source, cwd)} -> ${pathArg(rec.destination, cwd)}`)}${tag}`;
		}
		case "ln":
			return `${title} ${act} ${theme.fg("toolOutput", `${pathArg(rec.link, cwd)} -> ${pathArg(rec.target, cwd)}`)}`;
		default:
			return `${title} ${act}`;
	}
}

function errorResult(tool: string, action: FsListAction | FsManageAction, message: string, extra?: Partial<FsToolDetails>) {
	return {
		content: [{ type: "text" as const, text: `${tool}: ${message}` }],
		isError: true as const,
		details: { action, failureReason: message, ...extra } satisfies FsToolDetails,
	};
}

function okResult(text: string, details: FsToolDetails) {
	return {
		content: [{ type: "text" as const, text }],
		details,
	};
}

function formatFsError(err: unknown): string {
	if (err && typeof err === "object") {
		const code = (err as { code?: unknown }).code;
		const message = (err as { message?: unknown }).message;
		if (typeof code === "string" && typeof message === "string") return `${code}: ${message}`;
		if (typeof message === "string") return message;
	}
	return String(err);
}

function safeReadlink(p: string): string {
	try {
		return readlinkSync(p);
	} catch {
		return "?";
	}
}

function lsAction(normalized: Extract<NormalizedFsList, { action: "ls" }>, policy: PolicyState | null) {
	const refusal = readRefusal(normalized.path, policy);
	if (refusal) return errorResult("fs_list", "ls", refusal);
	const entries = readdirSync(normalized.path, { withFileTypes: true });
	const maskConfig = policy !== null ? policy.config : null;
	let maskedOmitted = 0;
	const visible: string[] = [];
	for (const entry of entries) {
		if (maskConfig !== null && maskedReadPathReason(entry.name, maskConfig) !== null) {
			maskedOmitted++;
			continue;
		}
		if (entry.isDirectory()) visible.push(`${entry.name}/`);
		else if (entry.isSymbolicLink()) visible.push(`${entry.name} -> ${safeReadlink(join(normalized.path, entry.name))}`);
		else visible.push(entry.name);
	}
	visible.sort((a, b) => LS_COLLATOR.compare(a, b));
	const truncated = visible.length > normalized.limit;
	const shown = truncated ? visible.slice(0, normalized.limit) : visible;
	const lines = shown.length > 0 ? [...shown] : ["(empty directory)"];
	if (truncated) lines.push(`[${visible.length - shown.length} more entries; raise limit]`);
	if (maskedOmitted > 0) lines.push(`${maskedOmitted} masked entries omitted`);
	return okResult(lines.join("\n"), {
		action: "ls",
		entryCount: shown.length,
		...(truncated ? { truncated: true } : {}),
		...(maskedOmitted > 0 ? { maskedOmitted } : {}),
	});
}

function statAction(normalized: Extract<NormalizedFsList, { action: "stat" }>, policy: PolicyState | null) {
	const st = lstatSync(normalized.path);
	const refusal = readRefusal(normalized.path, policy, { allowDangling: st.isSymbolicLink() });
	if (refusal) return errorResult("fs_list", "stat", refusal);
	const type = st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
	const lines = [
		`path: ${normalized.path}`,
		`type: ${type}`,
		`size: ${st.size}`,
		`mode: ${(st.mode & 0o7777).toString(8).padStart(4, "0")}`,
		`modified: ${st.mtime.toISOString()}`,
	];
	if (st.isSymbolicLink()) {
		lines.push(`target: ${readlinkSync(normalized.path)}`);
		const resolved = tryRealpath(normalized.path);
		if (resolved !== null) lines.push(`resolved: ${resolved}`);
	}
	return okResult(lines.join("\n"), { action: "stat", entryType: type, size: st.size });
}

function isAsciiWhitespace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0c || byte === 0x0b;
}

function wcAction(normalized: Extract<NormalizedFsList, { action: "wc" }>, policy: PolicyState | null) {
	const refusal = readRefusal(normalized.path, policy);
	if (refusal) return errorResult("fs_list", "wc", refusal);
	const fd = openSync(normalized.path, constants.O_RDONLY);
	let lines = 0;
	let words = 0;
	let total = 0;
	let inWord = false;
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return errorResult("fs_list", "wc", `not a regular file: ${normalized.path}`);
		if (st.size > WC_MAX_BYTES) return errorResult("fs_list", "wc", `file exceeds the 16 MiB wc cap (${st.size} bytes)`);
		const scratch = Buffer.allocUnsafe(64 * 1024);
		for (;;) {
			const n = readSync(fd, scratch, 0, scratch.length, null);
			if (n === 0) break;
			total += n;
			if (total > WC_MAX_BYTES) return errorResult("fs_list", "wc", `file exceeds the 16 MiB wc cap (${total} bytes)`);
			for (let i = 0; i < n; i++) {
				const b = scratch[i];
				if (b === 0x0a) lines++;
				if (isAsciiWhitespace(b)) {
					inWord = false;
				} else if (!inWord) {
					inWord = true;
					words++;
				}
			}
		}
	} finally {
		closeSync(fd);
	}
	return okResult(`${lines} ${words} ${total} ${normalized.path}`, { action: "wc", lines, words, bytes: total });
}

function runFsList(input: unknown, policy: PolicyState | null, cwd: string, signal?: AbortSignal) {
	const normalized = normalizeFsList(input, cwd);
	const action = normalized.action;
	if (signal?.aborted) return errorResult("fs_list", action, "cancelled");
	try {
		if (normalized.action === "ls") return lsAction(normalized, policy);
		if (normalized.action === "stat") return statAction(normalized, policy);
		return wcAction(normalized, policy);
	} catch (err) {
		return errorResult("fs_list", action, formatFsError(err));
	}
}

function runFsManage(input: unknown, policy: PolicyState | null, cwd: string, signal?: AbortSignal) {
	const normalized = normalizeFsManage(input, cwd);
	const action = normalized.action;
	if (signal?.aborted) return errorResult("fs_manage", action, "cancelled");
	try {
		switch (normalized.action) {
			case "mkdir": {
				const refusal = writeRefusal(normalized.path, policy);
				if (refusal) return errorResult("fs_manage", action, refusal);
				mkdirSync(normalized.path, { recursive: normalized.recursive });
				return okResult(`created directory ${normalized.path}`, { action });
			}
			case "move": {
				const readErr = readRefusal(normalized.source, policy);
				if (readErr) return errorResult("fs_manage", action, readErr);
				const srcWriteErr = writeRefusal(normalized.source, policy);
				if (srcWriteErr) return errorResult("fs_manage", action, srcWriteErr);
				if (isCwdOrAncestorOrRoot(normalized.source, policy?.cwd ?? cwd)) {
					return errorResult("fs_manage", action, `refusing to move cwd, ancestor, or root: ${normalized.source}`);
				}
				const realSource = tryRealpath(normalized.source) ?? normalized.source;
				if (isProtectedLexicalOrReal(normalized.source, policy) || isProtectedLexicalOrReal(realSource, policy)) {
					return errorResult("fs_manage", action, `${normalized.source} is a protected path`);
				}
				if (lstatSync(normalized.source).isDirectory()) {
					const nestedProtected = containsProtectedDescendant(normalized.source, policy);
					if (nestedProtected) {
						return errorResult("fs_manage", action, `refusing to move directory containing protected entry '${nestedProtected}'`);
					}
				}
				const writeErr = writeRefusal(normalized.destination, policy);
				if (writeErr) return errorResult("fs_manage", action, writeErr);
				if (pathExistsLstat(normalized.destination)) {
					return errorResult("fs_manage", action, `destination exists: ${normalized.destination}`);
				}
				renameSync(normalized.source, normalized.destination);
				return okResult(`moved ${normalized.source} -> ${normalized.destination}`, { action });
			}
			case "copy": {
				const readErr = readRefusal(normalized.source, policy);
				if (readErr) return errorResult("fs_manage", action, readErr);
				const writeErr = writeRefusal(normalized.destination, policy);
				if (writeErr) return errorResult("fs_manage", action, writeErr);
				if (pathExistsLstat(normalized.destination)) {
					return errorResult("fs_manage", action, `destination exists: ${normalized.destination}`);
				}
				const st = lstatSync(normalized.source);
				if (st.isDirectory()) {
					if (!normalized.recursive) {
						return errorResult("fs_manage", action, `source is a directory; pass recursive: true to copy ${normalized.source}`);
					}
					const nestedProtected = containsProtectedDescendant(normalized.source, policy);
					if (nestedProtected) {
						return errorResult("fs_manage", action, `refusing to copy directory containing protected entry '${nestedProtected}'`);
					}
				}
				cpSync(normalized.source, normalized.destination, {
					recursive: normalized.recursive,
					errorOnExist: true,
					force: false,
					dereference: false,
					verbatimSymlinks: true,
				});
				return okResult(`copied ${normalized.source} -> ${normalized.destination}`, { action });
			}
			case "remove": {
				if (isCwdOrAncestorOrRoot(normalized.path, policy?.cwd ?? cwd)) {
					return errorResult("fs_manage", action, `refusing to remove cwd, ancestor, or root: ${normalized.path}`);
				}
				const writeErr = writeRefusal(normalized.path, policy);
				if (writeErr) return errorResult("fs_manage", action, writeErr);
				const st = lstatSync(normalized.path);
				if (st.isDirectory()) {
					if (!normalized.recursive) {
						try {
							rmdirSync(normalized.path);
						} catch (err: any) {
							if (err?.code === "ENOTEMPTY" || err?.code === "EEXIST") {
								return errorResult("fs_manage", action, `directory not empty; pass recursive: true to remove ${normalized.path}`);
							}
							throw err;
						}
					} else {
						const nestedProtected = containsProtectedDescendant(normalized.path, policy);
						if (nestedProtected) {
							return errorResult("fs_manage", action, `refusing recursive remove: directory contains protected entry '${nestedProtected}'`);
						}
						rmSync(normalized.path, { recursive: true, force: false });
					}
				} else {
					unlinkSync(normalized.path);
				}
				return okResult(`removed ${normalized.path}`, { action });
			}
			case "chmod": {
				const writeErr = writeRefusal(normalized.path, policy);
				if (writeErr) return errorResult("fs_manage", action, writeErr);
				const st = lstatSync(normalized.path);
				if (st.isSymbolicLink()) {
					return errorResult("fs_manage", action, `refusing chmod on symbolic link: ${normalized.path}`);
				}
				chmodSync(normalized.path, normalized.mode);
				return okResult(`chmod ${chmodMode(normalized.mode)} ${normalized.path}`, { action });
			}
			case "ln": {
				const readErr = readRefusal(normalized.target, policy);
				if (readErr) return errorResult("fs_manage", action, readErr);
				const resolvedTarget = realpathSync(normalized.target);
				const targetWriteErr = writeRefusal(resolvedTarget, policy);
				if (targetWriteErr) return errorResult("fs_manage", action, targetWriteErr);
				const writeErr = writeRefusal(normalized.link, policy);
				if (writeErr) return errorResult("fs_manage", action, writeErr);
				if (pathExistsLstat(normalized.link)) {
					return errorResult("fs_manage", action, `destination exists: ${normalized.link}`);
				}
				symlinkSync(resolvedTarget, normalized.link);
				return okResult(`linked ${normalized.link} -> ${resolvedTarget}`, { action });
			}
		}
	} catch (err) {
		return errorResult("fs_manage", action, formatFsError(err));
	}
}

const fsListParameters = Type.Object({
	action: Type.Union([Type.Literal("ls"), Type.Literal("stat"), Type.Literal("wc")], {
		description: "Operation: 'ls' lists a directory, 'stat' inspects metadata, 'wc' counts lines, words, and bytes.",
	}),
	path: Type.Optional(Type.String({
		description: "Target path (defaults to cwd for 'ls'; required for 'stat' and 'wc').",
	})),
	limit: Type.Optional(Type.Integer({
		minimum: 1,
		maximum: LS_MAX_LIMIT,
		description: `Maximum entries returned by 'ls' (default ${LS_DEFAULT_LIMIT}, max ${LS_MAX_LIMIT}).`,
	})),
});

const fsManageParameters = Type.Object({
	action: Type.Union([
		Type.Literal("mkdir"),
		Type.Literal("move"),
		Type.Literal("copy"),
		Type.Literal("remove"),
		Type.Literal("chmod"),
		Type.Literal("ln"),
	], {
		description: "Filesystem mutation action to perform.",
	}),
	path: Type.Optional(Type.String({
		description: "Target path for 'mkdir', 'remove', and 'chmod'.",
	})),
	source: Type.Optional(Type.String({
		description: "Source path for 'move' and 'copy'.",
	})),
	destination: Type.Optional(Type.String({
		description: "Destination path for 'move' and 'copy' (must not exist).",
	})),
	target: Type.Optional(Type.String({
		description: "Existing target path for 'ln' (stored as its resolved absolute path).",
	})),
	link: Type.Optional(Type.String({
		description: "Symbolic link path to create for 'ln' (must not exist).",
	})),
	recursive: Type.Optional(Type.Boolean({
		description: "For 'mkdir' (create parents), 'copy' (directories), and 'remove' (non-empty directories); defaults to false.",
	})),
	mode: Type.Optional(Type.String({
		description: "3-digit octal permission mode for 'chmod' (for example '0755' or '755').",
	})),
});

export default function fsExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "fs_list",
		label: "fs_list",
		description: "Inspect directory listings, file metadata, or line/word/byte counts without a shell. Enforces guard read roots and secret masks.",
		promptSnippet: "List directories, stat metadata, or count lines/words/bytes without a shell",
		promptGuidelines: [
			"Use fs_list for directory listings, file metadata, and line/word/byte counts instead of ls, stat, or wc in a shell.",
		],
		parameters: fsListParameters,
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		renderCall(args, theme, context) {
			const text = context?.expanded === true ? fsExpanded("fs_list", args, theme) : fsListCallLine(args, theme, context?.cwd ?? "");
			return new Text(text, 0, 0);
		},
		execute: (toolCallId, params, signal, _onUpdate, ctx) =>
			executeStructured(pi, "fs_list", toolCallId, params, ctx, signal, async (snapshot, grant) =>
				runFsList(snapshot, grant?.policy ?? null, ctx.cwd, signal)),
	});

	pi.registerTool({
		name: "fs_manage",
		label: "fs_manage",
		description: "Perform filesystem mutations (mkdir, move, copy, remove, chmod, ln) under guard policy. Destinations must not exist; non-empty directories require recursive: true; ln creates symlinks to the resolved absolute target.",
		promptSnippet: "Create dirs, move, copy, remove, chmod, or symlink files under guard policy",
		promptGuidelines: [
			"Use fs_manage instead of mkdir, mv, cp, rm, chmod, or ln -s in a shell. Destinations for move, copy, and ln must not exist; non-empty directories need recursive: true; ln creates a symlink whose target is the resolved absolute path.",
		],
		parameters: fsManageParameters,
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
		renderCall(args, theme, context) {
			const text = context?.expanded === true ? fsExpanded("fs_manage", args, theme) : fsManageCallLine(args, theme, context?.cwd ?? "");
			return new Text(text, 0, 0);
		},
		execute: (toolCallId, params, signal, _onUpdate, ctx) =>
			executeStructured(pi, "fs_manage", toolCallId, params, ctx, signal, async (snapshot, grant) =>
				runFsManage(snapshot, grant?.policy ?? null, ctx.cwd, signal)),
	});
}
