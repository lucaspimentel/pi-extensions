import type { StructuredCall } from "../guard/policy/structured.ts";
import { formatExecSubject, normalizeExecInput } from "./validate.ts";

/** Guard structured adapter for the argv-only `exec` tool. */
export function execAdapter(input: unknown, cwd: string): StructuredCall {
	const normalized = normalizeExecInput(input, cwd);
	const subject = formatExecSubject(normalized.command, normalized.args);
	return {
		identity: JSON.stringify(normalized),
		directory: normalized.cwd,
		summary: subject,
		summaryCoversEffects: true,
		effects: [
			{
				kind: "local-exec",
				path: normalized.cwd,
				subject,
				label: "exec",
				args: [normalized.command, ...normalized.args],
			},
		],
	};
}
