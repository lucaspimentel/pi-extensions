/** Pure normalization and Guard structured-call adapter for `gh_write`. */
import type { StructuredCall } from "../guard/policy/structured.ts";
import { asPlainObject, optionalBool, optionalDefinedBool, rejectUnknownKeys } from "../shared/input.ts";
import { checkAccountValue, checkDigitsId, checkRepoValue, REF_MAX_CHARS } from "./validate.ts";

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

function optionalEnum<T extends string>(
	obj: Record<string, unknown>,
	field: string,
	allowed: ReadonlySet<T>,
	label: string,
): T | undefined {
	const value = obj[field];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !allowed.has(value as T)) {
		throw new Error(`gh_write: '${field}' must be ${label}`);
	}
	return value as T;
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
	const checked = checkRepoValue(obj["repo"]);
	if (!checked.ok) throw new Error(`gh_write: ${checked.reason}`);
	return checked.repo;
}

function optionalAccount(obj: Record<string, unknown>): string | undefined {
	const account = obj["account"];
	if (account === undefined) return undefined;
	const checked = checkAccountValue(account);
	if (!checked.ok) throw new Error(`gh_write: ${checked.reason}`);
	return checked.account;
}

function parseCommentId(value: unknown): number | string {
	if (typeof value === "number") return requirePositiveSafeInt(value, "comment_id");
	if (typeof value === "string" && PRRC_ID_RE.test(value)) return value;
	throw new Error("gh_write: 'comment_id' must be a positive safe integer or a PRRC_... GraphQL node id");
}

function parseRunId(value: unknown): string {
	const checked = checkDigitsId(value, "run_id");
	if (!checked.ok) throw new Error(`gh_write: ${checked.reason}`);
	return checked.id;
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
			const typedEvent = optionalEnum(obj, "event", REVIEW_EVENTS, "COMMENT, APPROVE, or REQUEST_CHANGES");
			if (typedEvent === undefined) {
				throw new Error("gh_write: 'event' must be COMMENT, APPROVE, or REQUEST_CHANGES");
			}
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
			const state = optionalEnum(obj, "state", PR_EDIT_STATES, "'open' or 'closed'");
			const base = obj["base"] === undefined ? undefined : requireRefName(obj["base"], "base");
			const maintainerCanModify = optionalDefinedBool(obj, "maintainer_can_modify", "gh_write");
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
			const draft = optionalDefinedBool(obj, "draft", "gh_write");
			const maintainerCanModify = optionalDefinedBool(obj, "maintainer_can_modify", "gh_write");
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
			const mergeMethod = optionalEnum(obj, "merge_method", MERGE_METHODS, "merge, squash, or rebase");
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
			const enableDebugLogging = optionalDefinedBool(obj, "enable_debug_logging", "gh_write");
			return {
				...baseResult,
				runId,
				failedOnly,
				...(enableDebugLogging !== undefined ? { enableDebugLogging } : {}),
			};
		}
	}
}

function targetParts(n: NormalizedGhWrite): { subjectTarget: string; queueTarget: string } {
	if (n.action === "pr_create") {
		const range = `${n.head}->${n.base}`;
		return { subjectTarget: `:${range}`, queueTarget: `create:${range}` };
	}
	if (n.action === "run_rerun") {
		return { subjectTarget: `#run-${n.runId}`, queueTarget: `run:${n.runId}` };
	}
	return { subjectTarget: `#${n.pr}`, queueTarget: `pr:${n.pr}` };
}

export function ghWriteSubject(n: NormalizedGhWrite): string {
	const repo = n.repo.toLowerCase();
	const suffix = n.account !== undefined ? `:${n.account.toLowerCase()}` : "";
	return `${n.action}:${repo}${targetParts(n).subjectTarget}${suffix}`;
}

/**
 * Serialization key for the remote target. Deliberately omits `account` so
 * two accounts targeting the same remote PR/run still serialize cleanly.
 */
export function ghWriteQueueKey(n: NormalizedGhWrite): string {
	return `${n.repo.toLowerCase()}|${targetParts(n).queueTarget}`;
}

/** The dialog label of the one effect a gh write produces. */
const GH_WRITE_LABELS: Record<GhWriteAction, string> = {
	reply: "reply",
	resolve: "resolve thread",
	submit_review: "submit review",
	pr_comment: "comment",
	pr_edit: "edit PR",
	pr_create: "create PR",
	pr_merge: "merge PR",
	run_rerun: "rerun",
};

function ghWriteActionSummary(n: NormalizedGhWrite): string {
	const pr = n.pr !== undefined ? `${n.repo}#${n.pr}` : n.repo;
	switch (n.action) {
		case "reply":
			return `reply to review comment ${n.commentId} on ${pr}`;
		case "resolve":
			return `resolve a review thread on ${pr}`;
		case "submit_review":
			return `submit ${n.event} review on ${pr}`;
		case "pr_comment":
			return `comment on ${pr}`;
		case "pr_edit": {
			const fields: string[] = [];
			if (n.title !== undefined) fields.push("title");
			if (n.body !== undefined) fields.push("body");
			if (n.state !== undefined) fields.push(`state ${n.state}`);
			if (n.base !== undefined) fields.push(`base ${n.base}`);
			if (n.maintainerCanModify !== undefined) fields.push(`maintainer edits ${n.maintainerCanModify ? "on" : "off"}`);
			return `edit ${pr}: ${fields.join(", ")}`;
		}
		case "pr_create":
			return `create PR ${n.head} -> ${n.base} on ${n.repo}${n.draft === true ? " (draft)" : ""}`;
		case "pr_merge":
			return `merge ${pr}${n.mergeMethod !== undefined ? ` (${n.mergeMethod})` : ""}${n.sha !== undefined ? ` at ${n.sha}` : ""}`;
		case "run_rerun":
			return `${n.failedOnly === true ? "rerun failed jobs of" : "rerun"} run ${n.runId} on ${n.repo}${n.enableDebugLogging === true ? " with debug logging" : ""}`;
	}
}

/**
 * One display line for a gh write. Never the PR title, body, commit title or
 * commit message: the field names a `pr_edit` touches and the short validated
 * `state`/`base` values are the only argument detail, because they change what
 * the call does.
 */
function ghWriteSummary(n: NormalizedGhWrite): string {
	const base = ghWriteActionSummary(n);
	return n.account !== undefined ? `${base} as ${n.account}` : base;
}

function ghWriteRemoteTargets(n: NormalizedGhWrite): string[] {
	const account = n.account !== undefined ? [n.account] : [];
	if (n.action === "pr_create") return [n.repo, n.head!, n.base!, ...account];
	if (n.action === "run_rerun") return [n.repo, `run ${n.runId}`, ...account];
	return [`${n.repo}#${n.pr}`, ...account];
}

export function ghWriteAdapter(input: unknown, _cwd: string): StructuredCall {
	const n = normalizeGhWrite(input);
	return {
		identity: JSON.stringify(n),
		summary: ghWriteSummary(n),
		effects: [{
			kind: "remote-write",
			subject: ghWriteSubject(n),
			label: GH_WRITE_LABELS[n.action],
			targets: ghWriteRemoteTargets(n),
		}],
	};
}
