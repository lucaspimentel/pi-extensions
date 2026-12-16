/**
 * Argv-only `exec` tool: runs a single non-shell executable via child_process
 * with `shell: false`, optional env unsetting, output filtering, and Guard
 * `local-exec` policy enforcement.
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { executeStructured } from "../guard/policy/structured.ts";
import { boundedExec, OUTPUT_CAP } from "../shared/bounded-spawn.ts";
import { expandedArgs, joinCallArgs, toolTitle } from "../shared/read-tool-call.ts";
import {
	DEFAULT_TIMEOUT_SEC,
	FILTERED_CAPTURE_CAP,
	filterExecOutput,
	MAX_TIMEOUT_SEC,
	normalizeExecInput,
	type NormalizedExecInput,
} from "./validate.ts";

const execParams = Type.Object({
	command: Type.String({ description: "Executable name or path (never a shell or wrapper)." }),
	args: Type.Optional(
		Type.Array(Type.String(), { description: "Arguments passed directly via argv (no shell interpolation)." }),
	),
	cwd: Type.Optional(
		Type.String({ description: "Working directory (absolute, ~, or relative to session cwd); defaults to session cwd." }),
	),
	unsetEnv: Type.Optional(
		Type.Array(Type.String(), { description: "Environment variable names to unset for this process." }),
	),
	headLines: Type.Optional(
		Type.Integer({ minimum: 1, description: "Keep only the first N lines after grep filtering." }),
	),
	tailLines: Type.Optional(
		Type.Integer({ minimum: 1, description: "Keep only the last N lines after headLines filtering." }),
	),
	grep: Type.Optional(
		Type.String({ description: "Regular expression to filter output lines before headLines/tailLines." }),
	),
	timeout: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: MAX_TIMEOUT_SEC,
			description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}).`,
		}),
	),
});

export interface ExecDetails {
	command: string;
	exitCode: number | null;
	timedOut: boolean;
	truncated: boolean;
	failureReason?: string;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const asText = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

function execCallLine(args: unknown, theme: Theme): string {
	const title = toolTitle("exec", theme);
	const record = asRecord(args);
	const command = record === undefined ? undefined : asText(record["command"]);
	if (command === undefined) return `${title} ${theme.fg("toolOutput", "...")}`;
	const argv = Array.isArray(record?.["args"])
		? (record["args"] as unknown[]).filter((arg): arg is string => typeof arg === "string")
		: [];
	const cmd = theme.fg("accent", command);
	const joined = joinCallArgs(argv);
	return joined === "" ? `${title} ${cmd}` : `${title} ${cmd} ${theme.fg("toolOutput", joined)}`;
}

function execExpandedLine(args: unknown, theme: Theme): string {
	const title = toolTitle("exec", theme);
	const body = expandedArgs(args, theme, ["command", "args", "cwd"]);
	return body === undefined ? title : `${title}\n${body}`;
}

function execError(command: string, reason: string) {
	const prefixFree = reason.startsWith("exec: ") ? reason.slice("exec: ".length) : reason;
	return {
		content: [{ type: "text" as const, text: `exec: ${prefixFree}` }],
		details: {
			command,
			exitCode: null,
			timedOut: false,
			truncated: false,
			failureReason: prefixFree,
		} satisfies ExecDetails,
		isError: true as const,
	};
}

export default function execExtension(pi: ExtensionAPI): void {
	pi.registerTool<typeof execParams, ExecDetails>({
		name: "exec",
		label: "Exec",
		description:
			"Run a single non-shell executable directly via argv (no shell interpolation, pipes, or redirections). Rejects shells, command wrappers, and inline-eval flags. Supports cwd, unsetEnv, grep/headLines/tailLines output filtering, and timeout.",
		promptSnippet: "Run a single non-shell command directly via argv (no shell interpolation)",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		promptGuidelines: [
			"Use exec for direct command execution without shell features (tests, builds, linters, compilers); pass executable and args separately.",
			"Do not pass shells (bash, sh, pwsh), wrappers (env, xargs), or inline-eval flags (node -e, python -c) to exec; use bash when shell syntax, pipes, or redirections are needed.",
		],
		parameters: execParams,
		renderCall(args, theme, context) {
			const text = context?.expanded === true ? execExpandedLine(args, theme) : execCallLine(args, theme);
			return new Text(text, 0, 0);
		},
		async execute(id, params, signal, _onUpdate, ctx) {
			try {
				normalizeExecInput(params, ctx.cwd);
			} catch (err) {
				const rawCommand =
					params && typeof params === "object" && typeof (params as { command?: unknown }).command === "string"
						? (params as { command: string }).command
						: "unknown";
				return execError(rawCommand, err instanceof Error ? err.message : String(err));
			}

			return executeStructured(pi, "exec", id, params, ctx, signal, async (snapshot) => {
				let normalized: NormalizedExecInput;
				try {
					normalized = normalizeExecInput(snapshot, ctx.cwd);
				} catch (err) {
					const rawCommand =
						snapshot && typeof snapshot === "object" && typeof (snapshot as { command?: unknown }).command === "string"
							? (snapshot as { command: string }).command
							: "unknown";
					return execError(rawCommand, err instanceof Error ? err.message : String(err));
				}

				const env: Record<string, string | undefined> = { ...process.env };
				if (process.platform === "win32") {
					const targets = new Set(normalized.unsetEnv.map((name) => name.toLowerCase()));
					for (const key of Object.keys(env)) {
						if (targets.has(key.toLowerCase())) {
							delete env[key];
						}
					}
				} else {
					for (const name of normalized.unsetEnv) {
						delete env[name];
					}
				}

				const hasFilter =
					normalized.grep !== undefined || normalized.headLines !== undefined || normalized.tailLines !== undefined;
				const captureCap = hasFilter ? FILTERED_CAPTURE_CAP : OUTPUT_CAP;

				const outcome = await boundedExec(normalized.command, normalized.args, env, normalized.cwd, {
					timeoutMs: normalized.timeoutMs,
					maxBytes: captureCap,
					signal,
					detached: true,
				});

				const combined =
					outcome.stdout && outcome.stderr
						? outcome.stdout.endsWith("\n")
							? `${outcome.stdout}${outcome.stderr}`
							: `${outcome.stdout}\n${outcome.stderr}`
						: outcome.stdout || outcome.stderr;

				const filtered = filterExecOutput(combined, {
					grep: normalized.grep,
					headLines: normalized.headLines,
					tailLines: normalized.tailLines,
					maxBytes: OUTPUT_CAP,
				});
				const truncated = outcome.truncated || filtered.truncated;

				if (outcome.spawnError !== undefined) {
					return {
						content: [{ type: "text" as const, text: `exec: ${outcome.spawnError}` }],
						details: {
							command: normalized.command,
							exitCode: null,
							timedOut: false,
							truncated,
							failureReason: outcome.spawnError,
						} satisfies ExecDetails,
						isError: true as const,
					};
				}

				if (outcome.timedOut) {
					const reason = `timed out after ${Math.round(normalized.timeoutMs / 1000)}s`;
					const text = filtered.text ? `${filtered.text}\nexec: ${reason}` : `exec: ${reason}`;
					return {
						content: [{ type: "text" as const, text }],
						details: {
							command: normalized.command,
							exitCode: outcome.code,
							timedOut: true,
							truncated,
							failureReason: reason,
						} satisfies ExecDetails,
						isError: true as const,
					};
				}

				if (outcome.code !== 0 || outcome.signal !== null) {
					const reason = outcome.code !== null ? `exited with code ${outcome.code}` : `killed by ${outcome.signal}`;
					const text = filtered.text ? `${filtered.text}\nexec: ${reason}` : `exec: ${reason}`;
					return {
						content: [{ type: "text" as const, text }],
						details: {
							command: normalized.command,
							exitCode: outcome.code,
							timedOut: false,
							truncated,
							failureReason: reason,
						} satisfies ExecDetails,
						isError: true as const,
					};
				}

				return {
					content: [{ type: "text" as const, text: filtered.text }],
					details: {
						command: normalized.command,
						exitCode: 0,
						timedOut: false,
						truncated,
					} satisfies ExecDetails,
				};
			});
		},
	});
}
