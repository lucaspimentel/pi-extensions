/** Guard-enforced git_write tool, bundled inside extensions/git-read/. */
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import { Type } from "typebox";
import { isCwdOrAncestorOrRoot, pathExistsLstat, readRefusal, writeRefusal } from "../fs/safety.ts";
import type { PolicyState } from "../guard/policy/decision.ts";
import { executeStructured } from "../guard/policy/structured.ts";
import { expandedArgs, joinCallArgs, toolTitle } from "../shared/read-tool-call.ts";
import { buildGitWriteArgv, normalizeGitWrite, type GitWriteAction, type NormalizedGitWrite } from "./adapters.ts";
import { runGitWrite } from "./spawn.ts";

const gitWriteParams = Type.Object({
	action: Type.Union(
		[
			Type.Literal("stage"),
			Type.Literal("commit"),
			Type.Literal("push"),
			Type.Literal("rebase"),
			Type.Literal("fetch"),
			Type.Literal("pull"),
			Type.Literal("stash"),
			Type.Literal("restore"),
			Type.Literal("rm"),
			Type.Literal("switch"),
			Type.Literal("branch"),
			Type.Literal("worktree_add"),
			Type.Literal("worktree_remove"),
		],
		{ description: "Git write operation to perform." },
	),
	cwd: Type.Optional(
		Type.String({ description: "Repository directory (absolute, ~, or relative to session cwd); defaults to session cwd." }),
	),
	paths: Type.Optional(Type.Array(Type.String(), { description: "Relative pathspecs for stage, restore, and rm." })),
	all: Type.Optional(Type.Boolean({ description: "For stage: stage all changes; for fetch: fetch all remotes." })),
	message: Type.Optional(Type.String({ description: "Commit or stash message (commit, stash)." })),
	amend: Type.Optional(Type.Boolean({ description: "For commit: amend the previous commit." })),
	remote: Type.Optional(Type.String({ description: "Configured remote name (push, fetch, pull)." })),
	ref: Type.Optional(Type.String({ description: "Target ref or refspec without leading + or : (push)." })),
	setUpstream: Type.Optional(Type.Boolean({ description: "For push: set upstream tracking reference (--set-upstream)." })),
	forceWithLease: Type.Optional(Type.Boolean({ description: "For push: pass --force-with-lease (never --force)." })),
	prune: Type.Optional(Type.Boolean({ description: "For fetch: prune deleted remote-tracking branches (--prune)." })),
	rebase: Type.Optional(Type.Boolean({ description: "For pull: pass --rebase instead of --ff-only." })),
	operation: Type.Optional(
		Type.Union(
			[
				Type.Literal("start"),
				Type.Literal("continue"),
				Type.Literal("abort"),
				Type.Literal("skip"),
				Type.Literal("push"),
				Type.Literal("pop"),
				Type.Literal("apply"),
				Type.Literal("drop"),
				Type.Literal("create"),
				Type.Literal("delete"),
				Type.Literal("rename"),
			],
			{ description: "Sub-operation for rebase (start/continue/abort/skip), stash (push/pop/apply/drop), or branch (create/delete/rename)." },
		),
	),
	upstream: Type.Optional(Type.String({ description: "For rebase start: upstream revision." })),
	onto: Type.Optional(Type.String({ description: "For rebase start: optional --onto revision." })),
	includeUntracked: Type.Optional(Type.Boolean({ description: "For stash push: include untracked files (--include-untracked)." })),
	stashRef: Type.Optional(Type.String({ description: "For stash pop/apply/drop: stash@{n} reference." })),
	staged: Type.Optional(Type.Boolean({ description: "For restore: restore index (--staged)." })),
	source: Type.Optional(Type.String({ description: "For restore: --source=<rev>." })),
	cached: Type.Optional(Type.Boolean({ description: "For rm: remove from index only (--cached)." })),
	recursive: Type.Optional(Type.Boolean({ description: "For rm: allow recursive removal (-r)." })),
	branch: Type.Optional(Type.String({ description: "Branch name for switch, branch, pull, or worktree_add (-b)." })),
	create: Type.Optional(Type.Boolean({ description: "For switch: create branch (--create)." })),
	startPoint: Type.Optional(Type.String({ description: "Starting revision for switch (--create) or branch create." })),
	newName: Type.Optional(Type.String({ description: "For branch rename: new branch name." })),
	force: Type.Optional(
		Type.Boolean({
			description:
				"For branch delete: force-delete an unmerged branch (-D); for worktree_remove: remove a worktree with local changes (--force). Never applies to push.",
		}),
	),
	path: Type.Optional(Type.String({ description: "Target directory for worktree_add or worktree_remove." })),
	commitish: Type.Optional(Type.String({ description: "For worktree_add: optional starting commit/branch." })),
});

export interface GitWriteDetails {
	action: GitWriteAction | "unknown";
	exitCode: number | null;
	timedOut: boolean;
	truncated: boolean;
	failureReason?: string;
}

function writeError(action: GitWriteAction | "unknown", reason: string) {
	const prefixFree = reason.startsWith("git_write: ") ? reason.slice("git_write: ".length) : reason;
	return {
		content: [{ type: "text" as const, text: `git_write: ${prefixFree}` }],
		details: {
			action,
			exitCode: null,
			timedOut: false,
			truncated: false,
			failureReason: prefixFree,
		} satisfies GitWriteDetails,
		isError: true as const,
	};
}

async function runGitWriteTool(input: unknown, policy: PolicyState | null, cwd: string, signal?: AbortSignal) {
	let n: NormalizedGitWrite;
	try {
		n = normalizeGitWrite(input, cwd);
	} catch (err) {
		const rawAction =
			input && typeof input === "object" && typeof (input as { action?: unknown }).action === "string"
				? ((input as { action: string }).action as GitWriteAction)
				: "unknown";
		return writeError(rawAction, err instanceof Error ? err.message : String(err));
	}

	const cwdRefusal = writeRefusal(n.cwd, policy);
	if (cwdRefusal) return writeError(n.action, cwdRefusal);

	if (n.action === "worktree_add") {
		const targetRefusal = writeRefusal(n.path, policy);
		if (targetRefusal) return writeError(n.action, targetRefusal);
		if (pathExistsLstat(n.path)) return writeError(n.action, `destination exists: ${n.path}`);
	} else if (n.action === "worktree_remove") {
		if (isCwdOrAncestorOrRoot(n.path, policy?.cwd ?? cwd) || isCwdOrAncestorOrRoot(n.path, n.cwd)) {
			return writeError(n.action, `refusing to remove current working directory or ancestor (${n.path})`);
		}
		const targetRefusal = writeRefusal(n.path, policy);
		if (targetRefusal) return writeError(n.action, targetRefusal);
	} else if ((n.action === "stage" && !n.all) || n.action === "restore" || n.action === "rm") {
		for (const p of n.paths) {
			const target = resolve(n.cwd, p);
			const refusal = writeRefusal(target, policy);
			if (refusal) return writeError(n.action, refusal);
			if (n.action === "stage") {
				const maskErr = readRefusal(target, policy, { allowDangling: true });
				if (maskErr) return writeError(n.action, maskErr);
			}
		}
	}

	const result = await runGitWrite(buildGitWriteArgv(n), n.cwd, {
		signal,
		checkToplevel: (toplevel) => (toplevel !== n.cwd ? writeRefusal(toplevel, policy) : null),
	});
	return {
		content: [{ type: "text" as const, text: result.text }],
		details: {
			action: n.action,
			exitCode: result.exitCode,
			timedOut: result.timedOut,
			truncated: result.truncated,
			...(result.failureReason !== undefined ? { failureReason: result.failureReason } : {}),
		} satisfies GitWriteDetails,
		...(result.ok ? {} : { isError: true as const }),
	};
}

function gitWriteCallLine(args: unknown, theme: Theme): string {
	const title = toolTitle("git_write", theme);
	if (!args || typeof args !== "object" || Array.isArray(args)) return `${title} ${theme.fg("toolOutput", "...")}`;
	const rec = args as Record<string, unknown>;
	const action = typeof rec.action === "string" && rec.action !== "" ? rec.action : undefined;
	if (!action) return `${title} ${theme.fg("toolOutput", "...")}`;
	const parts: string[] = [];
	if (typeof rec.operation === "string" && rec.operation !== "") parts.push(rec.operation);
	if (typeof rec.remote === "string" && rec.remote !== "") parts.push(rec.remote);
	if (typeof rec.ref === "string" && rec.ref !== "") parts.push(rec.ref);
	if (typeof rec.branch === "string" && rec.branch !== "") parts.push(rec.branch);
	if (typeof rec.upstream === "string" && rec.upstream !== "") parts.push(rec.upstream);
	if (typeof rec.path === "string" && rec.path !== "") parts.push(rec.path);
	if (Array.isArray(rec.paths)) {
		const paths = rec.paths.filter((p): p is string => typeof p === "string");
		if (paths.length > 0) parts.push(...paths);
	}
	if (rec.all === true) parts.push("--all");
	if (typeof rec.message === "string" && rec.message !== "") parts.push(rec.message);
	const summary = joinCallArgs(parts);
	const op = theme.fg("accent", action);
	return summary === "" ? `${title} ${op}` : `${title} ${op} ${theme.fg("toolOutput", summary)}`;
}

export function registerGitWrite(pi: ExtensionAPI): void {
	pi.registerTool<typeof gitWriteParams, GitWriteDetails>({
		name: "git_write",
		label: "Git Write",
		description:
			"Run a structured, Guard-enforced git write action (stage, commit, push, rebase, fetch, pull, stash, restore, rm, switch, branch, worktree_add, worktree_remove). Never accepts raw flags or remote URLs.",
		promptSnippet: "Run Guard-enforced git write operations",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		promptGuidelines: [
			"Use git_write instead of git add/commit/push/rebase/fetch/pull/stash/restore/rm/switch/branch/worktree in a shell; pass cwd instead of cd; remotes are configured names; push never forces, use forceWithLease; force only applies to branch delete and worktree_remove.",
		],
		parameters: gitWriteParams,
		renderCall(args, theme, context) {
			if (context?.expanded === true) {
				const title = toolTitle("git_write", theme);
				const body = expandedArgs(args, theme, ["action"]);
				return new Text(body === undefined ? title : `${title}\n${body}`, 0, 0);
			}
			return new Text(gitWriteCallLine(args, theme), 0, 0);
		},
		async execute(id, params, signal, _onUpdate, ctx) {
			return executeStructured(pi, "git_write", id, params, ctx, signal, async (snapshot, grant) =>
				runGitWriteTool(snapshot, grant?.policy ?? null, ctx.cwd, signal),
			);
		},
	});
}
