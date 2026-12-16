import type { StructuredCall } from "../guard/policy/structured.ts";
import { displayPath } from "../shared/display-path.ts";
import { formatExecSubject, normalizeExecInput } from "./validate.ts";

/** Guard structured adapter for the argv-only `exec` tool. */
export function execAdapter(input: unknown, cwd: string): StructuredCall {
	const normalized = normalizeExecInput(input, cwd);
	const subject = formatExecSubject(normalized.command, normalized.args);
	const shownCwd = displayPath(normalized.cwd, cwd);
	return {
		identity: JSON.stringify(normalized),
		summary: `run ${subject} in ${shownCwd}`,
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
