/** Pure normalization and Guard structured-call adapter for `gh_write`. */
import type { StructuredCall } from "../guard/policy/structured.ts";
import { asPlainObject, optionalBool, rejectUnknownKeys } from "../shared/input.ts";
import { ACCOUNT_MAX_CHARS, API_ACCOUNT_RE, API_REPO_RE, JOB_ID_RE, REF_MAX_CHARS } from "./validate.ts";

export const GH_WRITE_ACTIONS = [
	"reply",
	"resolve",
	"submit_review",
	"pr_comment",
	"pr_edit",
	"pr_create",
	"pr_merge",
	"run_rerun",
] as const;

export type GhWriteAction = (typeof GH_WRITE_ACTIONS)[number];
export type ReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export type PrEditState = "open" | "closed";
export type MergeMethod = "merge" | "squash" | "rebase";

const REVIEW_EVENTS = new Set<ReviewEvent>(["COMMENT", "APPROVE", "REQUEST_CHANGES"]);
const PR_EDIT_STATES = new Set<PrEditState>(["open", "closed"]);
const MERGE_METHODS = new Set<MergeMethod>(["merge", "squash", "rebase"]);

const PRRC_ID_RE = /^PRRC_[A-Za-z0-9_+/=-]{4,128}$/;
const PRRT_ID_RE = /^PRRT_[A-Za-z0-9_+/=-]{4,128}$/;
const HEX_SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001F\u007F]/;

const ALLOWED_FIELDS: Record<GhWriteAction, readonly string[]> = {
	reply: ["action", "repo", "pr", "comment_id", "body", "account"],
	resolve: ["action", "repo", "pr", "thread_id", "account"],
	submit_review: ["action", "repo", "pr", "event", "body", "commit_id", "account"],
	pr_comment: ["action", "repo", "pr", "body", "account"],
	pr_edit: ["action", "repo", "pr", "title", "body", "state", "base", "maintainer_can_modify", "account"],
	pr_create: ["action", "repo", "title", "head", "base", "body", "draft", "maintainer_can_modify", "account"],
	pr_merge: ["action", "repo", "pr", "merge_method", "sha", "commit_title", "commit_message", "account"],
	run_rerun: ["action", "repo", "run_id", "failed_only", "enable_debug_logging", "account"],
};

export interface NormalizedGhWrite {
	action: GhWriteAction;
	repo: string;
	account?: string;
	pr?: number;
	commentId?: number | string;
	threadId?: string;
	body?: string;
	event?: ReviewEvent;
	commitId?: string;
	title?: string;
	state?: PrEditState;
	base?: string;
	head?: string;
	draft?: boolean;
	maintainerCanModify?: boolean;
	mergeMethod?: MergeMethod;
	sha?: string;
	commitTitle?: string;
	commitMessage?: string;
	runId?: string;
	failedOnly?: boolean;
	enableDebugLogging?: boolean;
}

function requirePositiveSafeInt(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new Error(`gh_write: '${field}' must be a positive safe integer`);
	}
	return value;
}

function requireNonEmptyText(value: unknown, field: string): string {
	if (typeof value !== "string" || value.includes("\0") || value.trim().length === 0) {
		throw new Error(`gh_write: '${field}' must be a non-empty string without NUL bytes`);
	}
	return value;
}

function optionalText(obj: Record<string, unknown>, field: string): string | undefined {
	const value = obj[field];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.includes("\0")) {
		throw new Error(`gh_write: '${field}' must be a string without NUL bytes`);
	}
	return value;
}

function optionalDefinedBool(obj: Record<string, unknown>, field: string): boolean | undefined {
	const value = obj[field];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error(`gh_write: '${field}' must be a boolean`);
	return value;
}

function requireRefName(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > REF_MAX_CHARS || CONTROL_OR_SPACE_RE.test(value)) {
		throw new Error(`gh_write: '${field}' must be a non-empty ref without whitespace or control characters`);
	}
	return value;
}

function optionalSha(obj: Record<string, unknown>, field: string): string | undefined {
	const value = obj[field];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !HEX_SHA_RE.test(value)) {
		throw new Error(`gh_write: '${field}' must be a 7-64 character hexadecimal SHA`);
	}
	return value;
}

function requireRepo(obj: Record<string, unknown>): string {
	const repo = obj["repo"];
	if (typeof repo !== "string" || !API_REPO_RE.test(repo)) {
		throw new Error(`gh_write: 'repo' must be exact OWNER/REPO on github.com`);
	}
	const [, name] = repo.split("/");
	if (name === "." || name === "..") {
		throw new Error(`gh_write: 'repo' has invalid repository name '${name}'`);
	}
	return repo;
}

function optionalAccount(obj: Record<string, unknown>): string | undefined {
	const account = obj["account"];
	if (account === undefined) return undefined;
	if (
		typeof account !== "string"
		|| account.length === 0
		|| account.length > ACCOUNT_MAX_CHARS
		|| !API_ACCOUNT_RE.test(account)
	) {
		throw new Error("gh_write: 'account' must be a bare GitHub login (letters, digits, hyphens, underscores)");
	}
	return account;
}

function parseCommentId(value: unknown): number | string {
	if (typeof value === "number") return requirePositiveSafeInt(value, "comment_id");
	if (typeof value === "string" && PRRC_ID_RE.test(value)) return value;
	throw new Error("gh_write: 'comment_id' must be a positive safe integer or a PRRC_... GraphQL node id");
}

function parseRunId(value: unknown): string {
	if (typeof value === "number") return String(requirePositiveSafeInt(value, "run_id"));
	if (typeof value === "string" && JOB_ID_RE.test(value)) return value;
	throw new Error("gh_write: 'run_id' must be a positive integer or a digits string");
}

export function normalizeGhWrite(input: unknown): NormalizedGhWrite {
	const obj = asPlainObject(input, "gh_write");
	const rawAction = obj["action"];
	if (typeof rawAction !== "string" || !(GH_WRITE_ACTIONS as readonly string[]).includes(rawAction)) {
		throw new Error(`gh_write: unknown action '${String(rawAction)}'`);
	}
	const action = rawAction as GhWriteAction;
	rejectUnknownKeys(obj, ALLOWED_FIELDS[action], "gh_write");

	const repo = requireRepo(obj);
	const account = optionalAccount(obj);
	const baseResult: NormalizedGhWrite = { action, repo, ...(account !== undefined ? { account } : {}) };

	switch (action) {
		case "reply": {
			const pr = requirePositiveSafeInt(obj["pr"], "pr");
			const commentId = parseCommentId(obj["comment_id"]);
			const body = requireNonEmptyText(obj["body"], "body");
			return { ...baseResult, pr, commentId, body };
		}
		case "resolve": {
			const pr = requirePositiveSafeInt(obj["pr"], "pr");
			const threadId = obj["thread_id"];
			if (typeof threadId !== "string" || !PRRT_ID_RE.test(threadId)) {
				throw new Error("gh_write: 'thread_id' must be a PRRT_... GraphQL node id");
			}
			return { ...baseResult, pr, threadId };
		}
		case "submit_review": {
			const pr = requirePositiveSafeInt(obj["pr"], "pr");
			const event = obj["event"];
			if (typeof event !== "string" || !REVIEW_EVENTS.has(event as ReviewEvent)) {
				throw new Error("gh_write: 'event' must be COMMENT, APPROVE, or REQUEST_CHANGES");
			}
			const typedEvent = event as ReviewEvent;
			const rawBody = obj["body"];
			let body: string | undefined;
			if (rawBody !== undefined) {
				body = requireNonEmptyText(rawBody, "body");
			} else if (typedEvent !== "APPROVE") {
				throw new Error(`gh_write: 'body' is required for ${typedEvent} reviews`);
			}
			const commitId = optionalSha(obj, "commit_id");
			return {
				...baseResult,
				pr,
				event: typedEvent,
				...(body !== undefined ? { body } : {}),
				...(commitId !== undefined ? { commitId } : {}),
			};
		}
		case "pr_comment": {
			const pr = requirePositiveSafeInt(obj["pr"], "pr");
			const body = requireNonEmptyText(obj["body"], "body");
			return { ...baseResult, pr, body };
		}
		case "pr_edit": {
			const pr = requirePositiveSafeInt(obj["pr"], "pr");
			const title = obj["title"] === undefined ? undefined : requireNonEmptyText(obj["title"], "title");
			const body = optionalText(obj, "body");
			const rawState = obj["state"];
			let state: PrEditState | undefined;
			if (rawState !== undefined) {
				if (typeof rawState !== "string" || !PR_EDIT_STATES.has(rawState as PrEditState)) {
					throw new Error("gh_write: 'state' must be 'open' or 'closed'");
				}
				state = rawState as PrEditState;
			}
			const base = obj["base"] === undefined ? undefined : requireRefName(obj["base"], "base");
			const maintainerCanModify = optionalDefinedBool(obj, "maintainer_can_modify");
			if (
				title === undefined
				&& body === undefined
				&& state === undefined
				&& base === undefined
				&& maintainerCanModify === undefined
			) {
				throw new Error("gh_write: pr_edit requires at least one of title, body, state, base, maintainer_can_modify");
			}
			return {
				...baseResult,
				pr,
				...(title !== undefined ? { title } : {}),
				...(body !== undefined ? { body } : {}),
				...(state !== undefined ? { state } : {}),
				...(base !== undefined ? { base } : {}),
				...(maintainerCanModify !== undefined ? { maintainerCanModify } : {}),
			};
		}
		case "pr_create": {
			const title = requireNonEmptyText(obj["title"], "title");
			const head = requireRefName(obj["head"], "head");
			const base = requireRefName(obj["base"], "base");
			const body = optionalText(obj, "body");
			const draft = optionalDefinedBool(obj, "draft");
			const maintainerCanModify = optionalDefinedBool(obj, "maintainer_can_modify");
			return {
				...baseResult,
				title,
				head,
				base,
				...(body !== undefined ? { body } : {}),
				...(draft !== undefined ? { draft } : {}),
				...(maintainerCanModify !== undefined ? { maintainerCanModify } : {}),
			};
		}
		case "pr_merge": {
			const pr = requirePositiveSafeInt(obj["pr"], "pr");
			const rawMethod = obj["merge_method"];
			let mergeMethod: MergeMethod | undefined;
			if (rawMethod !== undefined) {
				if (typeof rawMethod !== "string" || !MERGE_METHODS.has(rawMethod as MergeMethod)) {
					throw new Error("gh_write: 'merge_method' must be merge, squash, or rebase");
				}
				mergeMethod = rawMethod as MergeMethod;
			}
			const sha = optionalSha(obj, "sha");
			const commitTitle = obj["commit_title"] === undefined ? undefined : requireNonEmptyText(obj["commit_title"], "commit_title");
			const commitMessage = optionalText(obj, "commit_message");
			return {
				...baseResult,
				pr,
				...(mergeMethod !== undefined ? { mergeMethod } : {}),
				...(sha !== undefined ? { sha } : {}),
				...(commitTitle !== undefined ? { commitTitle } : {}),
				...(commitMessage !== undefined ? { commitMessage } : {}),
			};
		}
		case "run_rerun": {
			const runId = parseRunId(obj["run_id"]);
			const failedOnly = optionalBool(obj, "failed_only", "gh_write");
			const enableDebugLogging = optionalDefinedBool(obj, "enable_debug_logging");
			return {
				...baseResult,
				runId,
				failedOnly,
				...(enableDebugLogging !== undefined ? { enableDebugLogging } : {}),
			};
		}
	}
}

export function ghWriteSubject(n: NormalizedGhWrite): string {
	const repo = n.repo.toLowerCase();
	const suffix = n.account !== undefined ? `:${n.account.toLowerCase()}` : "";
	if (n.action === "pr_create") {
		return `pr_create:${repo}:${n.head}->${n.base}${suffix}`;
	}
	if (n.action === "run_rerun") {
		return `run_rerun:${repo}#run-${n.runId}${suffix}`;
	}
	return `${n.action}:${repo}#${n.pr}${suffix}`;
}

/**
 * Serialization key for the remote target. Deliberately omits `account` so
 * two accounts targeting the same remote PR/run still serialize cleanly.
 */
export function ghWriteQueueKey(n: NormalizedGhWrite): string {
	const repo = n.repo.toLowerCase();
	if (n.action === "pr_create") return `${repo}|create:${n.head}->${n.base}`;
	if (n.action === "run_rerun") return `${repo}|run:${n.runId}`;
	return `${repo}|pr:${n.pr}`;
}

export function ghWriteAdapter(input: unknown, _cwd: string): StructuredCall {
	const n = normalizeGhWrite(input);
	return {
		identity: JSON.stringify(n),
		effects: [{ kind: "remote-write", subject: ghWriteSubject(n) }],
	};
}
