/** Pure input normalization and Guard structured-tool adapters for fs_list and fs_manage. */
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { StructuredCall, StructuredEffect } from "../guard/policy/structured.ts";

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

export function asPlainObject(input: unknown, tool: string): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error(`${tool}: input must be an object`);
	}
	return input as Record<string, unknown>;
}

export function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], tool: string): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) throw new Error(`${tool}: unexpected parameter '${key}'`);
	}
}

export function optionalBool(obj: Record<string, unknown>, key: string, tool: string): boolean {
	const value = obj[key];
	if (value === undefined) return false;
	if (typeof value !== "boolean") throw new Error(`${tool}: '${key}' must be a boolean`);
	return value;
}

export function resolveInputPath(value: unknown, cwd: string, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`);
	const trimmed = value.trim();
	if (!trimmed) throw new Error(`${field} must not be empty`);
	if (trimmed.includes("\0")) throw new Error(`${field} must not contain NUL bytes`);
	const expanded = trimmed === "~"
		? homedir()
		: trimmed.startsWith("~/") || trimmed.startsWith("~\\")
			? resolve(homedir(), trimmed.slice(2))
			: trimmed;
	return resolve(cwd, expanded);
}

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

export function fsListAdapter(input: unknown, cwd: string): StructuredCall {
	const normalized = normalizeFsList(input, cwd);
	return {
		identity: JSON.stringify(normalized),
		effects: [{ kind: "local-read", path: normalized.path, subject: `${normalized.action}:${normalized.path}` }],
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

function fsEffect(kind: StructuredEffect["kind"], path: string, subject: string): StructuredEffect {
	return kind === "remote-write" ? { kind, subject } : { kind, path, subject };
}

export function fsManageAdapter(input: unknown, cwd: string): StructuredCall {
	const normalized = normalizeFsManage(input, cwd);
	let effects: StructuredEffect[];
	switch (normalized.action) {
		case "mkdir":
		case "remove":
		case "chmod":
			effects = [fsEffect("local-write", normalized.path, `${normalized.action}:${normalized.path}`)];
			break;
		case "move":
			effects = [
				fsEffect("local-write", normalized.source, `move:source:${normalized.source}`),
				fsEffect("local-write", normalized.destination, `move:destination:${normalized.destination}`),
			];
			break;
		case "copy":
			effects = [
				fsEffect("local-read", normalized.source, `copy:read:${normalized.source}`),
				fsEffect("local-write", normalized.destination, `copy:write:${normalized.destination}`),
			];
			break;
		case "ln":
			effects = [
				fsEffect("local-read", normalized.target, `ln:read:${normalized.target}`),
				fsEffect("local-write", normalized.link, `ln:write:${normalized.link}`),
			];
			break;
	}
	return { identity: JSON.stringify(normalized), effects };
}
