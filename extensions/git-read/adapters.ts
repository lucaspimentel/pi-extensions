/** Pure input normalization, argv construction, and Guard adapters for git_read and git_write. */
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { asPlainObject, optionalBool, rejectUnknownKeys, resolveInputPath } from "../shared/input.ts";
import { displayPath } from "../shared/display-path.ts";
import type { StructuredCall, StructuredEffect } from "../guard/policy/structured.ts";
import { CONTROL_CHARS_RE, isValidRev, normalizeInvocation, REMOTE_NAME_RE, type RawInvocation } from "./validate.ts";

function resolveCwd(obj: Record<string, unknown>, cwd: string): string {
	return obj.cwd === undefined ? resolve(cwd) : resolveInputPath(obj.cwd, cwd, "cwd");
}

export function gitReadCwd(input: unknown, cwd: string): string {
	return resolveCwd(asPlainObject(input, "git_read"), cwd);
}

export function gitReadAdapter(input: unknown, cwd: string): StructuredCall {
	const obj = asPlainObject(input, "git_read");
	const repoCwd = gitReadCwd(obj, cwd);
	const raw: RawInvocation = {
		...(typeof obj.subcommand === "string" ? { subcommand: obj.subcommand } : {}),
		...(Array.isArray(obj.args) ? { args: obj.args.filter((a): a is string => typeof a === "string") } : {}),
	};
	const norm = normalizeInvocation(raw);
	const subcommand = norm.ok ? norm.subcommand : "invalid";
	const args = norm.ok ? norm.args : (raw.args ?? []);
	const effects: StructuredEffect[] = [{ kind: "local-read", path: repoCwd, subject: `${subcommand}:${repoCwd}`, label: `git ${subcommand}` }];
	if (subcommand === "config" && args.includes("--global")) {
		const globalCfg = join(homedir(), ".gitconfig");
		effects.push({ kind: "local-read", path: globalCfg, subject: `config:${globalCfg}`, label: "read global config" });
	}
	return {
		identity: JSON.stringify({ subcommand, args, cwd: repoCwd }),
		directory: repoCwd,
		summary: `git ${subcommand}`,
		summaryCoversEffects: true,
		effects,
	};
}

export type GitWriteAction =
	| "stage"
	| "commit"
	| "push"
	| "rebase"
	| "fetch"
	| "pull"
	| "stash"
	| "restore"
	| "rm"
	| "switch"
	| "branch"
	| "worktree_add"
	| "worktree_remove";

export type NormalizedGitWrite = { cwd: string } & (
	| { action: "stage"; paths: string[]; all: boolean }
	| { action: "commit"; message: string; amend: boolean }
	| { action: "push"; remote: string; ref: string; setUpstream: boolean; forceWithLease: boolean }
	| { action: "fetch"; remote?: string; all: boolean; prune: boolean }
	| { action: "pull"; remote?: string; branch?: string; rebase: boolean }
	| { action: "rebase"; operation: "start" | "continue" | "abort" | "skip"; upstream?: string; onto?: string }
	| {
			action: "stash";
			operation: "push" | "pop" | "apply" | "drop";
			message?: string;
			includeUntracked: boolean;
			stashRef?: string;
	  }
	| { action: "restore"; paths: string[]; staged: boolean; source?: string }
	| { action: "rm"; paths: string[]; cached: boolean; recursive: boolean }
	| { action: "switch"; branch: string; create: boolean; startPoint?: string }
	| {
			action: "branch";
			operation: "create" | "delete" | "rename";
			branch: string;
			newName?: string;
			startPoint?: string;
			force: boolean;
	  }
	| { action: "worktree_add"; path: string; branch?: string; commitish?: string }
	| { action: "worktree_remove"; path: string; force: boolean }
);

const BRANCH_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const STASH_REF_RE = /^stash@\{\d+\}$/;

function checkRemoteName(value: unknown, field = "remote"): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`git_write: '${field}' must be a non-empty string`);
	if (value.includes("::") || value.includes("://")) {
		throw new Error(
			"git_write: remote must be a configured remote name; URLs and transports such as ext:: and fd:: are not accepted",
		);
	}
	if (!REMOTE_NAME_RE.test(value)) throw new Error(`git_write: invalid ${field} '${value}'`);
	return value;
}

function checkBranchName(value: unknown, field = "branch"): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`git_write: '${field}' must be a non-empty string`);
	if (
		!BRANCH_NAME_RE.test(value) ||
		value.includes("..") ||
		value.includes("@{") ||
		value.endsWith(".lock") ||
		value.endsWith("/") ||
		value.endsWith(".")
	) {
		throw new Error(`git_write: invalid ${field} '${value}'`);
	}
	return value;
}

function checkRev(value: unknown, field: string): string {
	if (typeof value !== "string" || !isValidRev(value)) {
		throw new Error(`git_write: invalid ${field} '${String(value)}'`);
	}
	return value;
}

function checkPushRef(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) throw new Error("git_write: 'ref' must be a non-empty string");
	if (value.startsWith("+") || value.startsWith(":")) {
		throw new Error(`git_write: ref '${value}' cannot start with '+' or ':'`);
	}
	const colon = value.indexOf(":");
	if (colon === -1) {
		if (!isValidRev(value)) throw new Error(`git_write: invalid ref '${value}'`);
		return value;
	}
	if (value.indexOf(":", colon + 1) !== -1) {
		throw new Error(`git_write: invalid refspec '${value}'`);
	}
	const src = value.slice(0, colon);
	const dst = value.slice(colon + 1);
	if (!isValidRev(src) || !isValidRev(dst)) {
		throw new Error(`git_write: invalid refspec '${value}'`);
	}
	return value;
}

function checkPathspec(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) throw new Error("git_write: pathspec must be a non-empty string");
	if (CONTROL_CHARS_RE.test(value)) throw new Error("git_write: pathspec cannot contain control characters");
	if (value.startsWith("-") || value.startsWith(":")) {
		throw new Error(`git_write: pathspec '${value}' cannot start with '-' or ':'`);
	}
	if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value)) {
		throw new Error(`git_write: pathspec '${value}' must be relative`);
	}
	if (value.split(/[\\/]/).some((seg) => seg === "..")) {
		throw new Error(`git_write: pathspec '${value}' cannot contain '..'`);
	}
	return value;
}

function checkPathspecs(value: unknown): string[] {
	if (!Array.isArray(value)) throw new Error("git_write: 'paths' must be an array of strings");
	return value.map(checkPathspec);
}

function checkMessage(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error("git_write: 'message' must be a non-empty string");
	}
	if (value.includes("\0")) throw new Error("git_write: 'message' cannot contain NUL bytes");
	return value;
}

function checkStashRef(value: unknown): string {
	if (typeof value !== "string" || !STASH_REF_RE.test(value)) {
		throw new Error(`git_write: invalid stashRef '${String(value)}'`);
	}
	return value;
}

const ALLOWED_KEYS: Record<GitWriteAction, readonly string[]> = {
	stage: ["action", "cwd", "paths", "all"],
	commit: ["action", "cwd", "message", "amend"],
	push: ["action", "cwd", "remote", "ref", "setUpstream", "forceWithLease"],
	fetch: ["action", "cwd", "remote", "all", "prune"],
	pull: ["action", "cwd", "remote", "branch", "rebase"],
	rebase: ["action", "cwd", "operation", "upstream", "onto"],
	stash: ["action", "cwd", "operation", "message", "includeUntracked", "stashRef"],
	restore: ["action", "cwd", "paths", "staged", "source"],
	rm: ["action", "cwd", "paths", "cached", "recursive"],
	switch: ["action", "cwd", "branch", "create", "startPoint"],
	branch: ["action", "cwd", "operation", "branch", "newName", "startPoint", "force"],
	worktree_add: ["action", "cwd", "path", "branch", "commitish"],
	worktree_remove: ["action", "cwd", "path", "force"],
};

export function normalizeGitWrite(input: unknown, cwd: string): NormalizedGitWrite {
	const obj = asPlainObject(input, "git_write");
	const action = obj.action;
	if (typeof action !== "string" || !(action in ALLOWED_KEYS)) {
		throw new Error(`git_write: unknown action '${String(action)}'`);
	}
	const typedAction = action as GitWriteAction;
	rejectUnknownKeys(obj, ALLOWED_KEYS[typedAction], "git_write");
	const repoCwd = resolveCwd(obj, cwd);

	switch (typedAction) {
		case "stage": {
			const all = optionalBool(obj, "all", "git_write");
			const paths = obj.paths === undefined ? [] : checkPathspecs(obj.paths);
			if (all === (paths.length > 0)) {
				throw new Error("git_write: stage requires exactly one of non-empty 'paths' or 'all: true'");
			}
			return { action: "stage", cwd: repoCwd, paths, all };
		}
		case "commit":
			return {
				action: "commit",
				cwd: repoCwd,
				message: checkMessage(obj.message),
				amend: optionalBool(obj, "amend", "git_write"),
			};
		case "push": {
			const missingRemote = obj.remote === undefined || obj.remote === "";
			const missingRef = obj.ref === undefined || obj.ref === "";
			if (missingRemote && missingRef) {
				throw new Error("git_write: push requires both 'remote' and 'ref'");
			}
			return {
				action: "push",
				cwd: repoCwd,
				remote: checkRemoteName(obj.remote),
				ref: checkPushRef(obj.ref),
				setUpstream: optionalBool(obj, "setUpstream", "git_write"),
				forceWithLease: optionalBool(obj, "forceWithLease", "git_write"),
			};
		}
		case "fetch": {
			const all = optionalBool(obj, "all", "git_write");
			const remote = obj.remote === undefined ? undefined : checkRemoteName(obj.remote);
			if (all && remote !== undefined) {
				throw new Error("git_write: fetch cannot specify both 'remote' and 'all'");
			}
			return {
				action: "fetch",
				cwd: repoCwd,
				...(remote !== undefined ? { remote } : {}),
				all,
				prune: optionalBool(obj, "prune", "git_write"),
			};
		}
		case "pull": {
			const remote = obj.remote === undefined ? undefined : checkRemoteName(obj.remote);
			const branch = obj.branch === undefined ? undefined : checkBranchName(checkRev(obj.branch, "branch"), "branch");
			if (branch !== undefined && remote === undefined) {
				throw new Error("git_write: pull 'branch' requires 'remote'");
			}
			return {
				action: "pull",
				cwd: repoCwd,
				...(remote !== undefined ? { remote } : {}),
				...(branch !== undefined ? { branch } : {}),
				rebase: optionalBool(obj, "rebase", "git_write"),
			};
		}
		case "rebase": {
			const op = obj.operation ?? "start";
			if (op !== "start" && op !== "continue" && op !== "abort" && op !== "skip") {
				throw new Error(`git_write: invalid rebase operation '${String(op)}'`);
			}
			const upstream = obj.upstream === undefined ? undefined : checkRev(obj.upstream, "upstream");
			const onto = obj.onto === undefined ? undefined : checkRev(obj.onto, "onto");
			if (op === "start") {
				if (upstream === undefined) throw new Error("git_write: rebase start requires 'upstream'");
			} else {
				if (upstream !== undefined || onto !== undefined) {
					throw new Error(`git_write: rebase ${op} does not accept 'upstream' or 'onto'`);
				}
			}
			return {
				action: "rebase",
				cwd: repoCwd,
				operation: op,
				...(upstream !== undefined ? { upstream } : {}),
				...(onto !== undefined ? { onto } : {}),
			};
		}
		case "stash": {
			const op = obj.operation;
			if (op !== "push" && op !== "pop" && op !== "apply" && op !== "drop") {
				throw new Error(`git_write: stash requires operation ('push' | 'pop' | 'apply' | 'drop')`);
			}
			const includeUntracked = optionalBool(obj, "includeUntracked", "git_write");
			const message = obj.message === undefined ? undefined : checkMessage(obj.message);
			const stashRef = obj.stashRef === undefined ? undefined : checkStashRef(obj.stashRef);
			if (op === "push") {
				if (stashRef !== undefined) throw new Error("git_write: stash push does not accept 'stashRef'");
			} else {
				if (message !== undefined || includeUntracked) {
					throw new Error(`git_write: stash ${op} does not accept 'message' or 'includeUntracked'`);
				}
			}
			return {
				action: "stash",
				cwd: repoCwd,
				operation: op,
				...(message !== undefined ? { message } : {}),
				includeUntracked,
				...(stashRef !== undefined ? { stashRef } : {}),
			};
		}
		case "restore": {
			const paths = checkPathspecs(obj.paths);
			if (paths.length === 0) throw new Error("git_write: restore requires non-empty 'paths'");
			const source = obj.source === undefined ? undefined : checkRev(obj.source, "source");
			return {
				action: "restore",
				cwd: repoCwd,
				paths,
				staged: optionalBool(obj, "staged", "git_write"),
				...(source !== undefined ? { source } : {}),
			};
		}
		case "rm": {
			const paths = checkPathspecs(obj.paths);
			if (paths.length === 0) throw new Error("git_write: rm requires non-empty 'paths'");
			return {
				action: "rm",
				cwd: repoCwd,
				paths,
				cached: optionalBool(obj, "cached", "git_write"),
				recursive: optionalBool(obj, "recursive", "git_write"),
			};
		}
		case "switch": {
			const branch = checkBranchName(obj.branch);
			const create = optionalBool(obj, "create", "git_write");
			const startPoint = obj.startPoint === undefined ? undefined : checkRev(obj.startPoint, "startPoint");
			if (startPoint !== undefined && !create) {
				throw new Error("git_write: switch 'startPoint' requires 'create: true'");
			}
			return {
				action: "switch",
				cwd: repoCwd,
				branch,
				create,
				...(startPoint !== undefined ? { startPoint } : {}),
			};
		}
		case "branch": {
			const op = obj.operation;
			if (op !== "create" && op !== "delete" && op !== "rename") {
				throw new Error("git_write: branch requires operation ('create' | 'delete' | 'rename')");
			}
			const branch = checkBranchName(obj.branch);
			const newName = obj.newName === undefined ? undefined : checkBranchName(obj.newName, "newName");
			const startPoint = obj.startPoint === undefined ? undefined : checkRev(obj.startPoint, "startPoint");
			const force = optionalBool(obj, "force", "git_write");
			if (op === "rename" && newName === undefined) {
				throw new Error("git_write: branch rename requires 'newName'");
			}
			if (op !== "rename" && newName !== undefined) {
				throw new Error(`git_write: branch ${op} does not accept 'newName'`);
			}
			if (op !== "create" && startPoint !== undefined) {
				throw new Error(`git_write: branch ${op} does not accept 'startPoint'`);
			}
			if (force && op !== "delete") {
				throw new Error(`git_write: branch ${op} does not accept 'force'`);
			}
			return {
				action: "branch",
				cwd: repoCwd,
				operation: op,
				branch,
				force,
				...(newName !== undefined ? { newName } : {}),
				...(startPoint !== undefined ? { startPoint } : {}),
			};
		}
		case "worktree_add": {
			const path = resolveInputPath(obj.path, repoCwd, "path");
			const branch = obj.branch === undefined ? undefined : checkBranchName(obj.branch);
			const commitish = obj.commitish === undefined ? undefined : checkRev(obj.commitish, "commitish");
			return {
				action: "worktree_add",
				cwd: repoCwd,
				path,
				...(branch !== undefined ? { branch } : {}),
				...(commitish !== undefined ? { commitish } : {}),
			};
		}
		case "worktree_remove":
			return {
				action: "worktree_remove",
				cwd: repoCwd,
				path: resolveInputPath(obj.path, repoCwd, "path"),
				force: optionalBool(obj, "force", "git_write"),
			};
	}
}

const WRITE_PREFIX = ["--no-pager", "-c", "protocol.ext.allow=never", "-c", "protocol.fd.allow=never"] as const;

export function buildGitWriteArgv(n: NormalizedGitWrite): string[] {
	switch (n.action) {
		case "stage":
			return n.all ? [...WRITE_PREFIX, "add", "--all"] : [...WRITE_PREFIX, "add", "--", ...n.paths];
		case "commit":
			return [...WRITE_PREFIX, "commit", `--message=${n.message}`, ...(n.amend ? ["--amend"] : [])];
		case "push":
			return [
				...WRITE_PREFIX,
				"push",
				...(n.setUpstream ? ["--set-upstream"] : []),
				...(n.forceWithLease ? ["--force-with-lease"] : []),
				n.remote,
				n.ref,
			];
		case "fetch":
			return [
				...WRITE_PREFIX,
				"fetch",
				...(n.prune ? ["--prune"] : []),
				...(n.all ? ["--all"] : n.remote !== undefined ? [n.remote] : []),
			];
		case "pull":
			return [
				...WRITE_PREFIX,
				"pull",
				n.rebase ? "--rebase" : "--ff-only",
				...(n.remote !== undefined ? [n.remote, ...(n.branch !== undefined ? [n.branch] : [])] : []),
			];
		case "rebase":
			if (n.operation !== "start") return [...WRITE_PREFIX, "rebase", `--${n.operation}`];
			return [...WRITE_PREFIX, "rebase", ...(n.onto !== undefined ? ["--onto", n.onto] : []), n.upstream!];
		case "stash":
			if (n.operation === "push") {
				return [
					...WRITE_PREFIX,
					"stash",
					"push",
					...(n.includeUntracked ? ["--include-untracked"] : []),
					...(n.message !== undefined ? [`--message=${n.message}`] : []),
				];
			}
			return [...WRITE_PREFIX, "stash", n.operation, ...(n.stashRef !== undefined ? [n.stashRef] : [])];
		case "restore":
			return [
				...WRITE_PREFIX,
				"restore",
				...(n.staged ? ["--staged"] : []),
				...(n.source !== undefined ? [`--source=${n.source}`] : []),
				"--",
				...n.paths,
			];
		case "rm":
			return [
				...WRITE_PREFIX,
				"rm",
				...(n.cached ? ["--cached"] : []),
				...(n.recursive ? ["-r"] : []),
				"--",
				...n.paths,
			];
		case "switch":
			return [
				...WRITE_PREFIX,
				"switch",
				...(n.create ? ["--create"] : []),
				n.branch,
				...(n.startPoint !== undefined ? [n.startPoint] : []),
			];
		case "branch":
			if (n.operation === "create") {
				return [...WRITE_PREFIX, "branch", n.branch, ...(n.startPoint !== undefined ? [n.startPoint] : [])];
			}
			if (n.operation === "delete") return [...WRITE_PREFIX, "branch", n.force ? "-D" : "--delete", n.branch];
			return [...WRITE_PREFIX, "branch", "--move", n.branch, n.newName!];
		case "worktree_add":
			return [
				...WRITE_PREFIX,
				"worktree",
				"add",
				...(n.branch !== undefined ? ["-b", n.branch] : []),
				n.path,
				...(n.commitish !== undefined ? [n.commitish] : []),
			];
		case "worktree_remove":
			return [...WRITE_PREFIX, "worktree", "remove", ...(n.force ? ["--force"] : []), n.path];
	}
}

function writeSubjectTag(n: NormalizedGitWrite): string {
	switch (n.action) {
		case "commit":
			return n.amend ? "commit-amend" : "commit";
		case "stash":
			return `stash-${n.operation}`;
		case "restore":
			return n.staged ? "restore-staged" : "restore";
		case "branch":
			return n.force ? `branch-${n.operation}-force` : `branch-${n.operation}`;
		case "worktree_remove":
			return n.force ? "worktree_remove-force" : "worktree_remove";
		default:
			return n.action;
	}
}

export function writeTargetPaths(n: NormalizedGitWrite): string[] {
	if ((n.action === "stage" && !n.all) || n.action === "restore" || n.action === "rm") {
		return n.paths.map((p) => resolve(n.cwd, p));
	}
	return [];
}

function gitWriteEffectKind(n: NormalizedGitWrite): "local-write-reversible" | "local-write-destructive" {
	switch (n.action) {
		case "stage":
		case "switch":
		case "fetch":
		case "push":
			return "local-write-reversible";
		case "commit":
			return n.amend ? "local-write-destructive" : "local-write-reversible";
		case "pull":
			return n.rebase ? "local-write-destructive" : "local-write-reversible";
		case "stash":
			return n.operation === "drop" ? "local-write-destructive" : "local-write-reversible";
		case "branch":
			return n.operation === "delete" ? "local-write-destructive" : "local-write-reversible";
		case "rebase":
		case "restore":
		case "rm":
		case "worktree_add":
		case "worktree_remove":
			return "local-write-destructive";
	}
}

export function gitWriteAdapter(input: unknown, cwd: string): StructuredCall {
	const n = normalizeGitWrite(input, cwd);
	const c = n.cwd;
	const subjectTag = writeSubjectTag(n);
	const localKind = gitWriteEffectKind(n);
	const effects: StructuredEffect[] = [{ kind: localKind, path: c, subject: `${subjectTag}:${c}`, label: gitWriteRepoLabel(n) }];
	if (n.action === "push") {
		const kind = n.forceWithLease ? "push-force-with-lease" : "push";
		const label = n.forceWithLease
			? `force-push ${n.ref} to ${n.remote} (with lease)`
			: `push ${n.ref} to ${n.remote}`;
		effects.push({ kind: "remote-write", subject: `${kind}:${c}:${n.remote}:${n.ref}`, label });
	} else if (n.action === "worktree_add" || n.action === "worktree_remove") {
		const label = n.action === "worktree_add" ? "create worktree" : "remove worktree";
		effects.push({ kind: localKind, path: n.path, subject: `${subjectTag}:target:${n.path}`, label });
	} else {
		const pathLabel = gitWritePathLabel(n);
		for (const target of writeTargetPaths(n)) {
			effects.push({ kind: localKind, path: target, subject: `${subjectTag}:${target}`, label: pathLabel });
		}
	}
	return {
		identity: JSON.stringify(n),
		directory: c,
		summary: gitWriteSummary(n, cwd),
		...(n.action !== "worktree_add" ? { summaryCoversEffects: true } : {}),
		effects,
	};
}

/** The dialog label of the repository effect, the one whose subject is the repo cwd. */
function gitWriteRepoLabel(n: NormalizedGitWrite): string {
	switch (n.action) {
		case "stage":
		case "fetch":
		case "pull":
		case "rebase":
		case "stash":
		case "switch":
			return n.action;
		case "commit":
			return n.amend ? "amend" : "commit";
		case "push":
			return "update refs";
		case "branch":
			if (n.operation === "create") return "create branch";
			if (n.operation === "delete") return "delete branch";
			return "rename branch";
		default:
			return "update repository";
	}
}

/** The dialog label of one path effect: what the call does to that path. */
function gitWritePathLabel(n: NormalizedGitWrite): string {
	if (n.action === "restore") return n.staged ? "unstage" : "restore";
	if (n.action === "rm") return n.cached ? "untrack" : "remove";
	return "stage";
}

/** Counted noun for a path list: `1 path`, `3 paths`. */
function countPaths(count: number): string {
	return count === 1 ? "1 path" : `${count} paths`;
}

function singleWritePath(n: { cwd: string; paths: string[] }): string {
	return relative(n.cwd, resolve(n.cwd, n.paths[0])) || ".";
}

/**
 * One display line for a git write. Never the commit or stash message and never
 * the argv: only the action and its refs, which is what the approval is about.
 */
function gitWriteSummary(n: NormalizedGitWrite, cwd: string): string {
	switch (n.action) {
		case "stage":
			return n.all ? "stage all changes" : `stage ${n.paths.length === 1 ? singleWritePath(n) : countPaths(n.paths.length)}`;
		case "commit":
			return n.amend ? "amend the last commit" : "commit staged changes";
		case "push":
			return `push ${n.ref} to ${n.remote}${n.forceWithLease ? ", force with lease" : ""}${n.setUpstream ? ", set upstream" : ""}`;
		case "fetch": {
			let from = "fetch the default remote";
			if (n.all) from = "fetch all remotes";
			else if (n.remote !== undefined) from = `fetch ${n.remote}`;
			return `${from}${n.prune ? " with prune" : ""}`;
		}
		case "pull": {
			let from = "pull the upstream";
			if (n.remote !== undefined) from = n.branch !== undefined ? `pull ${n.remote} ${n.branch}` : `pull ${n.remote}`;
			return `${from}${n.rebase ? " (rebase)" : " (fast-forward only)"}`;
		}
		case "rebase":
			if (n.operation !== "start") return `${n.operation} the rebase`;
			return n.onto !== undefined ? `rebase onto ${n.onto} from ${n.upstream ?? "the upstream"}` : `rebase onto ${n.upstream ?? "the upstream"}`;
		case "stash":
			if (n.operation !== "push") return `${n.operation} ${n.stashRef ?? "the latest stash"}`;
			return `stash changes${n.includeUntracked ? " including untracked files" : ""}`;
		case "restore":
			return `restore ${n.paths.length === 1 ? singleWritePath(n) : countPaths(n.paths.length)}${n.staged ? " (staged)" : ""}${n.source !== undefined ? ` from ${n.source}` : ""}`;
		case "rm":
			return `remove ${n.paths.length === 1 ? singleWritePath(n) : countPaths(n.paths.length)}${n.cached ? " (index only)" : ""}${n.recursive ? " recursively" : ""}`;
		case "switch":
			return n.create
				? `create and switch to ${n.branch}${n.startPoint !== undefined ? ` from ${n.startPoint}` : ""}`
				: `switch to ${n.branch}`;
		case "branch":
			if (n.operation === "create") return `create branch ${n.branch}${n.startPoint !== undefined ? ` at ${n.startPoint}` : ""}`;
			if (n.operation === "delete") return `delete branch ${n.branch}${n.force ? " (force)" : ""}`;
			return `rename branch ${n.branch} to ${n.newName ?? "the new name"}`;
		case "worktree_add":
			return `add worktree ${displayPath(n.path, cwd)}${n.branch !== undefined ? ` on new branch ${n.branch}` : ""}${n.commitish !== undefined ? ` at ${n.commitish}` : ""}`;
		case "worktree_remove":
			return `remove worktree ${displayPath(n.path, cwd)}${n.force ? " (force)" : ""}`;
	}
}
