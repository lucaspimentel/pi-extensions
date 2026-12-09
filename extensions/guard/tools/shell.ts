/** One argv-spawned host shell per call. */
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { constants } from "node:os";
import type { ExecutionContext } from "../runtime.ts";

function hostBashPath(): string {
	if (process.platform !== "win32") return existsSync("/bin/bash") ? "/bin/bash" : "bash";
	for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs") : undefined]) {
		if (!base) continue;
		const candidate = join(base, "Git", "bin", "bash.exe");
		if (existsSync(candidate)) return candidate;
	}
	return "bash";
}

export function createGuardShellOperations(ctx: ExecutionContext): BashOperations {
	return { exec: async (command, cwd, { onData, timeout }) => {
		await ctx.revalidate();
		// No async gap between the final policy check and actual spawn.
		ctx.assertCurrent();
		const child: ChildProcess = spawn(hostBashPath(), ["--noprofile", "--norc", "-c", command], {
			cwd, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32", windowsHide: true,
		});
		const done: Promise<{ code: number | null; signal: string | null }> = new Promise((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (code, signal) => resolve({ code, signal }));
		});
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		let killPromise: Promise<void> | undefined;
		const kill = (): Promise<void> => {
			if (killPromise) return killPromise;
			killPromise = (async () => {
				if (!child.pid) return;
				if (process.platform === "win32") {
					const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
					await new Promise<void>((resolve, reject) => {
						killer.once("error", reject);
						killer.once("close", (code) => code === 0 || child.exitCode !== null || child.signalCode !== null ? resolve() : reject(new Error(`taskkill failed (${code})`)));
					});
				} else {
					try { process.kill(-child.pid, "SIGKILL"); }
					catch (err) {
						if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
					}
				}
			})();
			return killPromise;
		};
		let rejectTeardown!: (error: unknown) => void;
		const teardownFailure = new Promise<never>((_resolve, reject) => { rejectTeardown = reject; });
		// It is raced below, but attach now for immediately aborted calls.
		void teardownFailure.catch(() => {});
		let stopping: Promise<void> | undefined;
		const stop = (): Promise<void> => {
			if (stopping) return stopping;
			stopping = (async () => {
				let deadline: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						(async () => {
							await kill();
							if (child.pid === undefined) await done.catch(() => {});
							else await done;
						})(),
						new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("Shell teardown did not finish")), 5_000); }),
					]);
				} catch (err) { ctx.teardownFailed(err); }
				finally { if (deadline) clearTimeout(deadline); }
			})();
			void stopping.catch(rejectTeardown);
			return stopping;
		};
		ctx.setTeardown(stop);
		let timedOut = false;
		const timer = timeout === undefined ? undefined : setTimeout(() => { timedOut = true; void stop(); }, timeout * 1000);
		const onAbort = () => { void stop(); };
		ctx.signal.addEventListener("abort", onAbort, { once: true });
		if (ctx.signal.aborted) onAbort();
		try {
			// A known teardown failure must settle execution even if close never arrives.
			const result = await Promise.race([done, teardownFailure]);
			if (stopping) await stopping;
			if (ctx.signal.aborted) throw new Error("aborted");
			if (timedOut) throw new Error(`timeout:${timeout}`);
			return { exitCode: result.code ?? (result.signal ? 128 + (constants.signals[result.signal as keyof typeof constants.signals] ?? 0) : 1) };
		} finally {
			if (timer) clearTimeout(timer);
			ctx.signal.removeEventListener("abort", onAbort);
		}
	} };
}

/** The loadout facts the read-tool clause needs, structurally, so this module needs no pi types. */
export interface ReadToolLoadout {
	declared: readonly { name: string }[];
	callable: readonly { name: string }[];
}

/**
 * Whether one loadout list carries a tool. pi always passes arrays; a missing or
 * malformed field (absent, null, or not an array) carries nothing, which keeps
 * the clause builder total instead of letting a throw cost every description in
 * the request.
 */
function hasTool(list: readonly { name: string }[] | null | undefined, name: string): boolean {
	return Array.isArray(list) && list.some((tool) => tool?.name === name);
}

/** Where this request can reach a tool: directly, from codemode only, or nowhere. */
function toolRoute(loadout: ReadToolLoadout | null | undefined, name: string): "declared" | "codemode" | null {
	if (loadout == null) return null;
	if (hasTool(loadout.declared, name)) return "declared";
	if (hasTool(loadout.callable, name)) return "codemode";
	return null;
}

/**
 * The read-tool routing clause appended to the bash description. It names a
 * tool only when this request's loadout makes it reachable, and never invites a
 * direct call for a tool reachable only from codemode. Total: an absent, null,
 * or malformed loadout (a missing list, or a field that is not an array) yields
 * the empty string rather than a throw, so a clause failure can never cost the
 * live path substitution.
 */
export function readToolRoutingClause(loadout: ReadToolLoadout | null | undefined): string {
	const parts: string[] = [];
	const gh = toolRoute(loadout, "gh_read");
	if (gh === "declared") parts.push(toolRoute(loadout, "codemode") === null
		? "GitHub reads are gh_read, not a shell."
		: "GitHub reads are gh_read, not a shell: fan several reads out from one codemode script.");
	else if (gh === "codemode") parts.push("GitHub reads are gh_read from one codemode script, not a shell.");
	const git = toolRoute(loadout, "git_read");
	if (git === "declared") parts.push("Local git reads are git_read.");
	else if (git === "codemode") parts.push("Local git reads are git_read from one codemode script.");
	return parts.join(" ");
}

/** The routing bullets appended to the system prompt while the shell tool is active. */
export const SHELL_TOOL_GUIDELINES: readonly string[] = [
	"Read GitHub and local git state with the dedicated read tools, not the shell: the GitHub read tool is allowed as a read, while a raw `gh api` read may prompt, and a `gh api ... | jq` pipeline or a `gh pr view` loop in a script should be one codemode pass instead.",
];

export const BASH_PROMPT_SNIPPET = "Run a shell command on the host (gated by guard's HostBash rules and profile)";
/** Why an expanded variable prompts in bash, rendered only where the host shell prompts. */
export const HOST_SHELL_EXPANSION_NOTE = "In this profile, a command that expands $VAR or $(...) is ineligible for the pre-approved HostBash rules and for the read-only tier, so it prompts: when you already know a single literal value, inline it instead of assigning and expanding it, and keep variables where they do real work (loops, positional parameters, captured output, a GH_TOKEN=$(...) prefix).";

/**
 * The rendered read-tool clause, or the empty string when the caller supplied
 * nothing, only whitespace, or a padded sentence. Normalizing here keeps the
 * no-clause text byte-identical and stops a stray clause from introducing a
 * leading or doubled space into the routing rule.
 */
function renderReadToolClause(readToolClause?: string): string {
	const clause = readToolClause?.trim();
	return clause ? ` ${clause}` : "";
}

/**
 * The model-facing description of the bash tool. The optional `readToolClause`
 * carries this request's read-tool routing sentence before the HostBash rules
 * sentence; absent, the text is unchanged. The expansion note follows only
 * where the host shell prompts.
 */
export function bashToolDescription(native: string, hostShellPrompts = false, readToolClause?: string): string {
	const clause = renderReadToolClause(readToolClause);
	const expansion = hostShellPrompts ? ` ${HOST_SHELL_EXPANSION_NOTE}` : "";
	return `Host shell: runs on the host with network access and host credentials. ${native}${clause} Subject to HostBash rules and guard profile (the research profile runs only read-only-tier commands).${expansion}`;
}
