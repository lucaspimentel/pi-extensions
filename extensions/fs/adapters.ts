/** Pure input normalization and Guard structured-tool adapters for fs_list and fs_manage. */
import { resolve } from "node:path";
import type { StructuredCall, StructuredEffect } from "../guard/policy/structured.ts";
import { displayPath } from "../shared/display-path.ts";
import { asPlainObject, optionalBool, rejectUnknownKeys, resolveInputPath } from "../shared/input.ts";

export { resolveInputPath };

export const LS_DEFAULT_LIMIT = 500;
export const LS_MAX_LIMIT = 5000;

export type FsListAction = "ls" | "stat" | "wc";
export type FsManageAction = "mkdir" | "move" | "copy" | "remove" | "chmod" | "ln";

export type NormalizedFsList =
	| { action: "ls"; path: string; limit: number }
	| { action: "stat"; path: string }
	| { action: "wc"; path: string };

export type NormalizedFsManage =
	| { action: "mkdir"; path: string; recursive: boolean }
	| { action: "move"; source: string; destination: string }
	| { action: "copy"; source: string; destination: string; recursive: boolean }
	| { action: "remove"; path: string; recursive: boolean }
	| { action: "chmod"; path: string; mode: number }
	| { action: "ln"; target: string; link: string };

export function normalizeFsList(input: unknown, cwd: string): NormalizedFsList {
	const obj = asPlainObject(input, "fs_list");
	rejectUnknownKeys(obj, ["action", "path", "limit"], "fs_list");
	const action = obj.action;
	if (action === "ls") {
		const target = obj.path === undefined ? resolve(cwd) : resolveInputPath(obj.path, cwd, "path");
		let limit = LS_DEFAULT_LIMIT;
		if (obj.limit !== undefined) {
			if (typeof obj.limit !== "number" || !Number.isInteger(obj.limit) || obj.limit < 1 || obj.limit > LS_MAX_LIMIT) {
				throw new Error(`fs_list: 'limit' must be an integer between 1 and ${LS_MAX_LIMIT}`);
			}
			limit = obj.limit;
		}
		return { action: "ls", path: target, limit };
	}
	if (action === "stat" || action === "wc") {
		if (obj.limit !== undefined) throw new Error(`fs_list: 'limit' is only supported for 'ls'`);
		const target = resolveInputPath(obj.path, cwd, "path");
		return { action, path: target };
	}
	throw new Error(`fs_list: unknown action '${String(action)}'`);
}

const FS_LIST_LABELS: Record<FsListAction, string> = {
	ls: "list",
	stat: "stat",
	wc: "count",
};

export function fsListAdapter(input: unknown, cwd: string): StructuredCall {
	const normalized = normalizeFsList(input, cwd);
	const target = displayPath(normalized.path, cwd);
	const label = FS_LIST_LABELS[normalized.action];
	return {
		identity: JSON.stringify(normalized),
		summary: normalized.action === "wc" ? `count lines, words, and bytes in ${target}` : `${label} ${target}`,
		summaryCoversEffects: true,
		effects: [{ kind: "local-read", path: normalized.path, subject: `${normalized.action}:${normalized.path}`, label }],
	};
}

export function normalizeFsManage(input: unknown, cwd: string): NormalizedFsManage {
	const obj = asPlainObject(input, "fs_manage");
	const action = obj.action;
	switch (action) {
		case "mkdir": {
			rejectUnknownKeys(obj, ["action", "path", "recursive"], "fs_manage");
			return { action, path: resolveInputPath(obj.path, cwd, "path"), recursive: optionalBool(obj, "recursive", "fs_manage") };
		}
		case "move": {
			rejectUnknownKeys(obj, ["action", "source", "destination"], "fs_manage");
			return {
				action,
				source: resolveInputPath(obj.source, cwd, "source"),
				destination: resolveInputPath(obj.destination, cwd, "destination"),
			};
		}
		case "copy": {
			rejectUnknownKeys(obj, ["action", "source", "destination", "recursive"], "fs_manage");
			return {
				action,
				source: resolveInputPath(obj.source, cwd, "source"),
				destination: resolveInputPath(obj.destination, cwd, "destination"),
				recursive: optionalBool(obj, "recursive", "fs_manage"),
			};
		}
		case "remove": {
			rejectUnknownKeys(obj, ["action", "path", "recursive"], "fs_manage");
			return { action, path: resolveInputPath(obj.path, cwd, "path"), recursive: optionalBool(obj, "recursive", "fs_manage") };
		}
		case "chmod": {
			rejectUnknownKeys(obj, ["action", "path", "mode"], "fs_manage");
			const rawMode = obj.mode;
			if (typeof rawMode !== "string" || !/^0?[0-7]{3}$/.test(rawMode.trim())) {
				throw new Error("fs_manage: 'mode' must be a 3-digit octal string (for example '0755' or '755')");
			}
			return { action, path: resolveInputPath(obj.path, cwd, "path"), mode: Number.parseInt(rawMode.trim(), 8) };
		}
		case "ln": {
			rejectUnknownKeys(obj, ["action", "target", "link"], "fs_manage");
			return {
				action,
				target: resolveInputPath(obj.target, cwd, "target"),
				link: resolveInputPath(obj.link, cwd, "link"),
			};
		}
		default:
			throw new Error(`fs_manage: unknown action '${String(action)}'`);
	}
}

function fsEffect(
	kind: "local-read" | "local-write-reversible" | "local-write-destructive",
	path: string,
	subject: string,
	label: string,
): StructuredEffect {
	return { kind, path, subject, label };
}

export function fsManageAdapter(input: unknown, cwd: string): StructuredCall {
	const normalized = normalizeFsManage(input, cwd);
	const d = (path: string) => displayPath(path, cwd);
	let effects: StructuredEffect[];
	let summary: string;
	switch (normalized.action) {
		case "mkdir":
			effects = [fsEffect("local-write-reversible", normalized.path, `mkdir:${normalized.path}`, "create directory")];
			// "and missing parents" rather than "recursive": that is the flag's effect here.
			summary = `create directory ${d(normalized.path)}${normalized.recursive ? " and missing parents" : ""}`;
			break;
		case "remove":
			effects = [fsEffect("local-write-destructive", normalized.path, `remove:${normalized.path}`, "remove")];
			summary = `remove ${d(normalized.path)}${normalized.recursive ? " recursively" : ""}`;
			break;
		case "chmod": {
			const mode = chmodMode(normalized.mode);
			effects = [fsEffect("local-write-destructive", normalized.path, `chmod:${normalized.path}`, `chmod ${mode}`)];
			summary = `chmod ${mode} ${d(normalized.path)}`;
			break;
		}
		case "move":
			effects = [
				fsEffect("local-write-reversible", normalized.source, `move:source:${normalized.source}`, "move from"),
				fsEffect("local-write-reversible", normalized.destination, `move:destination:${normalized.destination}`, "move to"),
			];
			summary = `move ${d(normalized.source)} to ${d(normalized.destination)}`;
			break;
		case "copy":
			effects = [
				fsEffect("local-read", normalized.source, `copy:read:${normalized.source}`, "read"),
				fsEffect("local-write-reversible", normalized.destination, `copy:write:${normalized.destination}`, "write"),
			];
			summary = `copy ${d(normalized.source)} to ${d(normalized.destination)}${normalized.recursive ? " recursively" : ""}`;
			break;
		case "ln":
			effects = [
				fsEffect("local-read", normalized.target, `ln:read:${normalized.target}`, "link target"),
				fsEffect("local-write-reversible", normalized.link, `ln:write:${normalized.link}`, "create link"),
			];
			summary = `link ${d(normalized.link)} to ${d(normalized.target)}`;
			break;
	}
	return {
		identity: JSON.stringify(normalized),
		summary,
		...(effects.length === 1 ? { summaryCoversEffects: true } : {}),
		effects,
	};
}

/** The octal mode a chmod call applies, in the spelling the dialog shows. */
export function chmodMode(mode: number): string {
	return mode.toString(8).padStart(4, "0");
}
