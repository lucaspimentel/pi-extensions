/** Shared input-validation and path-resolution helpers for structured tools. */
import { homedir } from "node:os";
import { resolve } from "node:path";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asPlainObject(input: unknown, tool: string): Record<string, unknown> {
	if (!isPlainObject(input)) {
		throw new Error(`${tool}: input must be an object`);
	}
	return input;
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

export function optionalDefinedBool(obj: Record<string, unknown>, key: string, tool: string): boolean | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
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
