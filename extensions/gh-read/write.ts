/**
 * Guard-enforced `gh_write` tool, bundled inside `extensions/gh-read/`.
 *
 * Performs allowlisted, non-retried GitHub write operations over tool-authored
 * REST and GraphQL `gh api` invocations using JSON stdin (`--input -`), with
 * explicit target validation, pre-write comment/thread membership verification,
 * per-target serialization, explicit `account` token resolution/redaction, and
 * explicit `applied` / `already_resolved` / `not_applied` / `unknown` outcome
 * reporting.
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { executeStructured } from "../guard/policy/structured.ts";
import { isPlainObject } from "../shared/input.ts";
import { expandedArgs, joinCallArgs, toolTitle } from "../shared/read-tool-call.ts";
import { accountDiagnostic, redactTokens, withAccount } from "./account.ts";
import {
	GH_WRITE_ACTIONS,
	ghWriteQueueKey,
	normalizeGhWrite,
	type GhWriteAction,
	type NormalizedGhWrite,
} from "./adapters.ts";
import {
	type ApiClock,
	type ApiRequestOutcome,
	defaultClock,
	GhApiRunner,
	type WriteApiRequester,
	type WriteHttpMethod,
} from "./api-spawn.ts";

const ghWriteParams = Type.Object({
	action: Type.Union(
		GH_WRITE_ACTIONS.map((a) => Type.Literal(a)),
		{ description: "GitHub write operation to perform." },
	),
	repo: Type.String({
		description: "Exact OWNER/REPO on github.com, e.g. 'DataDog/dd-trace-dotnet'. Required on every action.",
	}),
	account: Type.Optional(
		Type.String({
			description: "Optional authenticated github.com login (e.g. an EMU login) to run the write as; omitted uses the ambient active gh login.",
		}),
	),
	pr: Type.Optional(
		Type.Number({
			description: "Pull request (or issue, for pr_comment) number: positive safe integer >= 1.",
		}),
	),
	comment_id: Type.Optional(
		Type.Union([Type.Number(), Type.String()], {
			description: "For reply: review comment database ID (positive integer) or PRRC_... GraphQL node ID.",
		}),
	),
	thread_id: Type.Optional(
		Type.String({
			description: "For resolve: PRRT_... GraphQL review-thread node ID.",
		}),
	),
	body: Type.Optional(
		Type.String({
			description: "Body text (required for reply and pr_comment; required for submit_review unless event is APPROVE; optional for pr_edit and pr_create).",
		}),
	),
	event: Type.Optional(
		Type.Union(
			[Type.Literal("COMMENT"), Type.Literal("APPROVE"), Type.Literal("REQUEST_CHANGES")],
			{ description: "For submit_review: review verdict event." },
		),
	),
	commit_id: Type.Optional(
		Type.String({
			description: "For submit_review: optional 7-64 char hex commit SHA to pin the review to.",
		}),
	),
	title: Type.Optional(
		Type.String({
			description: "Pull request title (required for pr_create; optional for pr_edit).",
		}),
	),
	state: Type.Optional(
		Type.Union([Type.Literal("open"), Type.Literal("closed")], {
			description: "For pr_edit: PR state.",
		}),
	),
	base: Type.Optional(
		Type.String({
			description: "Target base branch (required for pr_create; optional for pr_edit).",
		}),
	),
	head: Type.Optional(
		Type.String({
			description: "For pr_create: head branch or 'owner:branch'.",
		}),
	),
	draft: Type.Optional(
		Type.Boolean({
			description: "For pr_create: create pull request as draft.",
		}),
	),
	maintainer_can_modify: Type.Optional(
		Type.Boolean({
			description: "For pr_create / pr_edit: allow maintainers to modify the PR branch.",
		}),
	),
	merge_method: Type.Optional(
		Type.Union([Type.Literal("merge"), Type.Literal("squash"), Type.Literal("rebase")], {
			description: "For pr_merge: merge strategy.",
		}),
	),
	sha: Type.Optional(
		Type.String({
			description: "For pr_merge: optional 7-64 char hex head SHA guard required to match PR head.",
		}),
	),
	commit_title: Type.Optional(
		Type.String({
			description: "For pr_merge: optional custom merge commit title.",
		}),
	),
	commit_message: Type.Optional(
		Type.String({
			description: "For pr_merge: optional custom merge commit message.",
		}),
	),
	run_id: Type.Optional(
		Type.Union([Type.Number(), Type.String()], {
			description: "For run_rerun: GitHub Actions run ID (positive integer or digits string).",
		}),
	),
	failed_only: Type.Optional(
		Type.Boolean({
			description: "For run_rerun: rerun only failed jobs (default false).",
		}),
	),
	enable_debug_logging: Type.Optional(
		Type.Boolean({
			description: "For run_rerun: enable diagnostic debug logging for the rerun.",
		}),
	),
});

export type GhWriteOutcome = "applied" | "already_resolved" | "not_applied" | "unknown";

export interface GhWriteDetails {
	action: GhWriteAction | "unknown";
	repo?: string;
	pr?: number;
	run_id?: string;
	account?: string;
	outcome: GhWriteOutcome;
	httpStatus?: number;
	timedOut?: boolean;
	failureReason?: string;
}

export interface GhWriteResult {
	content: [{ type: "text"; text: string }];
	details: GhWriteDetails & Record<string, unknown>;
	isError?: boolean;
}

export interface GhWriteDeps {
	requester?: WriteApiRequester;
	clock?: ApiClock;
	queue?: GhWriteQueue;
}

const COMMENT_NODE_QUERY =
	"query($id: ID!) { node(id: $id) { __typename ... on PullRequestReviewComment { fullDatabaseId pullRequest { number repository { nameWithOwner } } } } }";

const THREAD_NODE_QUERY =
	"query($id: ID!) { node(id: $id) { __typename ... on PullRequestReviewThread { id isResolved pullRequest { number repository { nameWithOwner } } } } }";

const RESOLVE_THREAD_MUTATION =
	"mutation($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } } }";

const PULL_REQUEST_URL_RE = /\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/;

function encodeRepo(repo: string): string {
	const [owner, name] = repo.split("/");
	return `${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}`;
}

function bareFailureReason(text: string): string {
	return (text.split("\n")[0] ?? "").replace(/^gh_write: /, "");
}

function targetSummary(n: NormalizedGhWrite): string {
	if (n.action === "pr_create") return `${n.repo} ${n.head}->${n.base}`;
	if (n.action === "run_rerun") return `${n.repo} run ${n.runId}`;
	return `${n.repo}#${n.pr}`;
}

function verificationTarget(n: NormalizedGhWrite): string {
	switch (n.action) {
		case "reply":
			return `gh_read (subcommand 'pr comments' or 'pr threads', repo '${n.repo}', pr ${n.pr})`;
		case "resolve":
			return `gh_read (subcommand 'pr threads', repo '${n.repo}', pr ${n.pr})`;
		case "submit_review":
			return `gh_read (subcommand 'pr reviews', repo '${n.repo}', pr ${n.pr})`;
		case "pr_comment":
			return `gh_read (subcommand 'issue comments', repo '${n.repo}', issue ${n.pr})`;
		case "pr_edit":
		case "pr_merge":
			return `gh_read (subcommand 'pr view', args ['${n.pr}', '-R', '${n.repo}'])`;
		case "pr_create": {
			const headBranch = n.head!.includes(":") ? n.head!.slice(n.head!.indexOf(":") + 1) : n.head!;
			return `gh_read (subcommand 'pr list', args ['-R', '${n.repo}', '--head', '${headBranch}'])`;
		}
		case "run_rerun":
			return `gh_read (subcommand 'run view', args ['${n.runId}', '-R', '${n.repo}'])`;
	}
}

function verificationGuidance(n: NormalizedGhWrite): string {
	return `Verify with ${verificationTarget(n)} before considering a retry; never retry blindly.`;
}

function baseDetails(n: NormalizedGhWrite, outcome: GhWriteOutcome, accountLabel?: string): GhWriteDetails {
	return {
		action: n.action,
		repo: n.repo,
		...(n.pr !== undefined ? { pr: n.pr } : {}),
		...(n.runId !== undefined ? { run_id: n.runId } : {}),
		...(accountLabel !== undefined ? { account: accountLabel } : {}),
		outcome,
	};
}

function writeSuccess(
	n: NormalizedGhWrite,
	outcome: "applied" | "already_resolved",
	payload: Record<string, unknown>,
	accountLabel: string,
	httpStatus?: number,
): GhWriteResult {
	const lines = [
		`gh_write: ${n.action} ${targetSummary(n)}`,
		`outcome: ${outcome}`,
		`account: ${accountLabel}`,
		...(httpStatus !== undefined ? [`http_status: ${httpStatus}`] : []),
		JSON.stringify(payload),
	];
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details: {
			...baseDetails(n, outcome, accountLabel),
			...(httpStatus !== undefined ? { httpStatus } : {}),
		},
	};
}

function writeFailure(
	n: NormalizedGhWrite | { action: GhWriteAction | "unknown" },
	outcome: "not_applied" | "unknown",
	reason: string,
	options?: { accountLabel?: string; httpStatus?: number; timedOut?: boolean; verifyHint?: string },
): GhWriteResult {
	const cleanReason = redactTokens(reason).replace(/^gh_write: /, "");
	const lines = [
		`gh_write: ${cleanReason}`,
		`outcome: ${outcome}`,
		...(options?.accountLabel !== undefined ? [`account: ${options.accountLabel}`] : []),
		...(options?.httpStatus !== undefined ? [`http_status: ${options.httpStatus}`] : []),
		...(options?.verifyHint !== undefined ? [`verify: ${options.verifyHint}`] : []),
	];
	const normalized = "repo" in n ? n : undefined;
	const details: GhWriteDetails & Record<string, unknown> = normalized
		? { ...baseDetails(normalized, outcome, options?.accountLabel) }
		: {
				action: n.action,
				...(options?.accountLabel !== undefined ? { account: options.accountLabel } : {}),
				outcome,
			};
	if (options?.httpStatus !== undefined) details.httpStatus = options.httpStatus;
	if (options?.timedOut !== undefined) details.timedOut = options.timedOut;
	details.failureReason = bareFailureReason(lines[0]!);
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details,
		isError: true,
	};
}

function extractGraphqlErrors(parsed: Record<string, unknown>): string | null {
	const errors = parsed["errors"];
	if (!Array.isArray(errors) || errors.length === 0) return null;
	const messages = errors
		.map((item) => (isPlainObject(item) && typeof item["message"] === "string" ? item["message"] : JSON.stringify(item)))
		.filter((m) => m.length > 0);
	return messages.length > 0 ? messages.join("; ") : "GraphQL error";
}

function describePrecheckError(label: string, outcome: ApiRequestOutcome): string {
	if (outcome.kind === "stop") return `${label}: ${outcome.reason}`;
	if (outcome.kind === "error") {
		const status = outcome.httpStatus !== undefined ? ` (HTTP ${outcome.httpStatus})` : "";
		const diag = outcome.stderr ? `: ${accountDiagnostic(outcome.stderr)}` : "";
		return `${label}${status}: ${outcome.reason}${diag}`;
	}
	return `${label}: unexpected response`;
}

/**
 * In-process per-target queue. Queued invocations honor `AbortSignal` before
 * dispatch and resolve immediately as cancelled without waiting for prior
 * queued work.
 */
export class GhWriteQueue {
	private chains = new Map<string, Promise<unknown>>();

	enqueue<T>(
		key: string,
		signal: AbortSignal | undefined,
		task: () => Promise<T>,
		onCancelledBeforeStart: () => T,
	): Promise<T> {
		if (signal?.aborted) {
			return Promise.resolve(onCancelledBeforeStart());
		}

		const previous = this.chains.get(key);
		let cancelled = false;
		let settleEarly: ((value: T) => void) | undefined;

		const earlyPromise = signal
			? new Promise<T>((resolveEarly) => {
					settleEarly = resolveEarly;
				})
			: undefined;

		const onAbort = (): void => {
			cancelled = true;
			settleEarly?.(onCancelledBeforeStart());
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		const run = async (): Promise<T> => {
			signal?.removeEventListener("abort", onAbort);
			if (cancelled || signal?.aborted) {
				return onCancelledBeforeStart();
			}
			return await task();
		};

		const taskPromise = previous ? previous.then(run, run) : run();
		const settledChain = taskPromise.then(
			() => undefined,
			() => undefined,
		);
		this.chains.set(key, settledChain);
		void settledChain.then(() => {
			if (this.chains.get(key) === settledChain) {
				this.chains.delete(key);
			}
		});

		return earlyPromise ? Promise.race([taskPromise, earlyPromise]) : taskPromise;
	}
}

const defaultWriteQueue = new GhWriteQueue();

function classifyMutationFailure(
	n: NormalizedGhWrite,
	outcome: ApiRequestOutcome,
	accountLabel: string,
): GhWriteResult {
	if (outcome.kind === "stop") {
		return writeFailure(n, "not_applied", outcome.reason, { accountLabel });
	}
	if (outcome.kind !== "error") {
		return writeFailure(n, "unknown", "unexpected mutation outcome", {
			accountLabel,
			verifyHint: verificationGuidance(n),
		});
	}
	const diag = outcome.stderr ? `: ${accountDiagnostic(outcome.stderr)}` : "";
	const timedOut = outcome.timedOut === true;
	if (outcome.dispatched === false) {
		return writeFailure(n, "not_applied", `${outcome.reason}${diag}`, {
			accountLabel,
			...(timedOut ? { timedOut: true } : {}),
		});
	}
	if (outcome.interrupted) {
		return writeFailure(n, "unknown", `${outcome.reason}${diag}`, {
			accountLabel,
			...(timedOut ? { timedOut: true } : {}),
			verifyHint: verificationGuidance(n),
		});
	}
	if (outcome.httpStatus !== undefined && outcome.httpStatus >= 400 && outcome.httpStatus < 500) {
		return writeFailure(n, "not_applied", `GitHub rejected ${n.action} (HTTP ${outcome.httpStatus})${diag}`, {
			accountLabel,
			httpStatus: outcome.httpStatus,
		});
	}
	const statusNote = outcome.httpStatus !== undefined ? ` (HTTP ${outcome.httpStatus})` : "";
	return writeFailure(n, "unknown", `${n.action} outcome uncertain${statusNote}: ${outcome.reason}${diag}`, {
		accountLabel,
		...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
		verifyHint: verificationGuidance(n),
	});
}

function parseJsonObject(body: string): { ok: true; data: Record<string, unknown> } | { ok: false; kind: "syntax" | "shape" } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return { ok: false, kind: "syntax" };
	}
	if (!isPlainObject(parsed)) return { ok: false, kind: "shape" };
	return { ok: true, data: parsed };
}

function parseMutationJson(
	n: NormalizedGhWrite,
	body: string,
	httpStatus: number,
	accountLabel: string,
): { ok: true; data: Record<string, unknown> } | { ok: false; result: GhWriteResult } {
	const parsed = parseJsonObject(body);
	if (!parsed.ok) {
		const msg =
			parsed.kind === "syntax"
				? `${n.action} returned unparseable JSON (HTTP ${httpStatus})`
				: `${n.action} returned a non-object JSON response (HTTP ${httpStatus})`;
		return {
			ok: false,
			result: writeFailure(n, "unknown", msg, {
				accountLabel,
				httpStatus,
				verifyHint: verificationGuidance(n),
			}),
		};
	}
	return parsed;
}

function parseFullDatabaseId(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
	}
	if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw)) {
		const n = Number(raw);
		return Number.isSafeInteger(n) ? n : null;
	}
	return null;
}

function precheckFail(
	n: NormalizedGhWrite,
	reason: string,
	accountLabel: string,
	httpStatus?: number,
): { ok: false; result: GhWriteResult } {
	return {
		ok: false,
		result: writeFailure(n, "not_applied", reason, {
			accountLabel,
			...(httpStatus !== undefined ? { httpStatus } : {}),
		}),
	};
}

async function verifyNodeMembership(
	n: NormalizedGhWrite,
	requester: WriteApiRequester,
	options: { id: string; query: string; typename: string; label: string },
	accountLabel: string,
): Promise<{ ok: true; node: Record<string, unknown> } | { ok: false; result: GhWriteResult }> {
	const { id, query, typename, label } = options;
	const outcome = await requester.graphqlJson(query, { id });
	if (outcome.kind !== "response") {
		return precheckFail(
			n,
			describePrecheckError(`${label} membership check failed`, outcome),
			accountLabel,
			outcome.kind === "error" ? outcome.httpStatus : undefined,
		);
	}
	const parsed = parseJsonObject(outcome.body);
	if (!parsed.ok) {
		const kindDesc = parsed.kind === "syntax" ? "unparseable" : "non-object";
		return precheckFail(n, `${label} membership check returned ${kindDesc} JSON`, accountLabel);
	}
	const data = isPlainObject(parsed.data["data"]) ? parsed.data["data"] : undefined;
	const node = data && isPlainObject(data["node"]) ? data["node"] : undefined;
	if (!node || node["__typename"] !== typename) {
		const gqlErr = extractGraphqlErrors(parsed.data);
		return precheckFail(
			n,
			gqlErr ? `${label} '${id}' check failed: ${gqlErr}` : `${label} '${id}' is not a ${typename}`,
			accountLabel,
		);
	}
	const pullRequest = isPlainObject(node["pullRequest"]) ? node["pullRequest"] : undefined;
	const repository = pullRequest && isPlainObject(pullRequest["repository"]) ? pullRequest["repository"] : undefined;
	const actualRepo = repository && typeof repository["nameWithOwner"] === "string" ? repository["nameWithOwner"] : undefined;
	const actualPr = pullRequest && typeof pullRequest["number"] === "number" ? pullRequest["number"] : undefined;
	if (!actualRepo || actualPr === undefined) {
		return precheckFail(n, `${label} '${id}' membership could not be verified`, accountLabel);
	}
	if (actualRepo.toLowerCase() !== n.repo.toLowerCase() || actualPr !== n.pr) {
		return precheckFail(
			n,
			`${label} '${id}' belongs to ${actualRepo}#${actualPr}, expected ${n.repo}#${n.pr}`,
			accountLabel,
		);
	}
	return { ok: true, node };
}

async function verifyCommentMembership(
	n: NormalizedGhWrite,
	requester: WriteApiRequester,
	accountLabel: string,
): Promise<{ ok: true; databaseId: number } | { ok: false; result: GhWriteResult }> {
	const commentId = n.commentId!;
	if (typeof commentId === "string") {
		const checked = await verifyNodeMembership(
			n,
			requester,
			{ id: commentId, query: COMMENT_NODE_QUERY, typename: "PullRequestReviewComment", label: "comment" },
			accountLabel,
		);
		if (!checked.ok) return checked;
		const databaseId = parseFullDatabaseId(checked.node["fullDatabaseId"]);
		if (databaseId === null) {
			return precheckFail(n, `comment '${commentId}' is missing a valid fullDatabaseId`, accountLabel);
		}
		return { ok: true, databaseId };
	}

	const outcome = await requester.request(`repos/${encodeRepo(n.repo)}/pulls/comments/${commentId}`);
	if (outcome.kind !== "response") {
		return precheckFail(
			n,
			describePrecheckError(`comment ${commentId} check failed`, outcome),
			accountLabel,
			outcome.kind === "error" ? outcome.httpStatus : undefined,
		);
	}
	const parsed = parseJsonObject(outcome.body);
	if (!parsed.ok) {
		if (parsed.kind === "syntax") {
			return precheckFail(n, "comment membership check returned unparseable JSON", accountLabel);
		}
		return precheckFail(n, `comment ${commentId} response missing pull_request_url`, accountLabel);
	}
	const prUrl = parsed.data["pull_request_url"];
	if (typeof prUrl !== "string") {
		return precheckFail(n, `comment ${commentId} response missing pull_request_url`, accountLabel);
	}
	const match = PULL_REQUEST_URL_RE.exec(prUrl);
	if (!match) {
		return precheckFail(n, `comment ${commentId} pull_request_url is unexpected`, accountLabel);
	}
	const actualRepo = match[1]!;
	const actualPr = Number(match[2]!);
	if (actualRepo.toLowerCase() !== n.repo.toLowerCase() || actualPr !== n.pr) {
		return precheckFail(
			n,
			`comment ${commentId} belongs to ${actualRepo}#${actualPr}, expected ${n.repo}#${n.pr}`,
			accountLabel,
		);
	}
	return { ok: true, databaseId: commentId };
}

async function verifyThreadMembership(
	n: NormalizedGhWrite,
	requester: WriteApiRequester,
	accountLabel: string,
): Promise<{ ok: true; alreadyResolved: boolean } | { ok: false; result: GhWriteResult }> {
	const checked = await verifyNodeMembership(
		n,
		requester,
		{ id: n.threadId!, query: THREAD_NODE_QUERY, typename: "PullRequestReviewThread", label: "thread" },
		accountLabel,
	);
	if (!checked.ok) return checked;
	return { ok: true, alreadyResolved: checked.node["isResolved"] === true };
}

async function mutateAndReport(
	n: NormalizedGhWrite,
	requester: WriteApiRequester,
	method: WriteHttpMethod,
	endpoint: string,
	body: Record<string, unknown>,
	pickPayload: (data: Record<string, unknown>) => Record<string, unknown>,
	accountLabel: string,
): Promise<GhWriteResult> {
	const outcome = await requester.mutate(method, endpoint, body);
	if (outcome.kind !== "response") return classifyMutationFailure(n, outcome, accountLabel);
	const json = parseMutationJson(n, outcome.body, outcome.httpStatus, accountLabel);
	if (!json.ok) return json.result;
	return writeSuccess(n, "applied", pickPayload(json.data), accountLabel, outcome.httpStatus);
}

async function dispatchGhWrite(
	n: NormalizedGhWrite,
	requester: WriteApiRequester,
	accountLabel: string,
): Promise<GhWriteResult> {
	const repoPath = encodeRepo(n.repo);

	switch (n.action) {
		case "reply": {
			const checked = await verifyCommentMembership(n, requester, accountLabel);
			if (!checked.ok) return checked.result;
			return await mutateAndReport(
				n,
				requester,
				"POST",
				`repos/${repoPath}/pulls/${n.pr}/comments`,
				{ body: n.body, in_reply_to: checked.databaseId },
				(data) => ({
					commentId: data["id"] ?? null,
					nodeId: data["node_id"] ?? null,
					url: data["html_url"] ?? null,
				}),
				accountLabel,
			);
		}
		case "resolve": {
			const checked = await verifyThreadMembership(n, requester, accountLabel);
			if (!checked.ok) return checked.result;
			if (checked.alreadyResolved) {
				return writeSuccess(
					n,
					"already_resolved",
					{ threadId: n.threadId, isResolved: true },
					accountLabel,
				);
			}
			const outcome = await requester.graphqlJson(RESOLVE_THREAD_MUTATION, { threadId: n.threadId });
			if (outcome.kind !== "response") return classifyMutationFailure(n, outcome, accountLabel);
			const json = parseMutationJson(n, outcome.body, outcome.httpStatus, accountLabel);
			if (!json.ok) return json.result;
			const data = isPlainObject(json.data["data"]) ? json.data["data"] : undefined;
			const resolvePayload = data && isPlainObject(data["resolveReviewThread"]) ? data["resolveReviewThread"] : undefined;
			const thread = resolvePayload && isPlainObject(resolvePayload["thread"]) ? resolvePayload["thread"] : undefined;
			if (thread && typeof thread["id"] === "string") {
				return writeSuccess(
					n,
					"applied",
					{ threadId: thread["id"], isResolved: thread["isResolved"] === true },
					accountLabel,
					outcome.httpStatus,
				);
			}
			const gqlErr = extractGraphqlErrors(json.data);
			if (gqlErr !== null) {
				return writeFailure(n, "not_applied", `resolve failed: ${gqlErr}`, {
					accountLabel,
					httpStatus: outcome.httpStatus,
				});
			}
			return writeFailure(n, "unknown", "resolve returned an unexpected GraphQL response", {
				accountLabel,
				httpStatus: outcome.httpStatus,
				verifyHint: verificationGuidance(n),
			});
		}
		case "submit_review": {
			const payload: Record<string, unknown> = { event: n.event };
			if (n.body !== undefined) payload["body"] = n.body;
			if (n.commitId !== undefined) payload["commit_id"] = n.commitId;
			return await mutateAndReport(
				n,
				requester,
				"POST",
				`repos/${repoPath}/pulls/${n.pr}/reviews`,
				payload,
				(data) => ({
					reviewId: data["id"] ?? null,
					state: data["state"] ?? null,
					url: data["html_url"] ?? null,
					submittedAt: data["submitted_at"] ?? null,
				}),
				accountLabel,
			);
		}
		case "pr_comment": {
			return await mutateAndReport(
				n,
				requester,
				"POST",
				`repos/${repoPath}/issues/${n.pr}/comments`,
				{ body: n.body },
				(data) => ({
					commentId: data["id"] ?? null,
					url: data["html_url"] ?? null,
				}),
				accountLabel,
			);
		}
		case "pr_edit": {
			const payload: Record<string, unknown> = {};
			if (n.title !== undefined) payload["title"] = n.title;
			if (n.body !== undefined) payload["body"] = n.body;
			if (n.state !== undefined) payload["state"] = n.state;
			if (n.base !== undefined) payload["base"] = n.base;
			if (n.maintainerCanModify !== undefined) payload["maintainer_can_modify"] = n.maintainerCanModify;
			return await mutateAndReport(
				n,
				requester,
				"PATCH",
				`repos/${repoPath}/pulls/${n.pr}`,
				payload,
				(data) => ({
					pr: data["number"] ?? n.pr,
					state: data["state"] ?? null,
					title: data["title"] ?? null,
					url: data["html_url"] ?? null,
				}),
				accountLabel,
			);
		}
		case "pr_create": {
			const payload: Record<string, unknown> = {
				title: n.title,
				head: n.head,
				base: n.base,
			};
			if (n.body !== undefined) payload["body"] = n.body;
			if (n.draft !== undefined) payload["draft"] = n.draft;
			if (n.maintainerCanModify !== undefined) payload["maintainer_can_modify"] = n.maintainerCanModify;
			return await mutateAndReport(
				n,
				requester,
				"POST",
				`repos/${repoPath}/pulls`,
				payload,
				(data) => ({
					pr: data["number"] ?? null,
					state: data["state"] ?? null,
					draft: data["draft"] ?? null,
					url: data["html_url"] ?? null,
				}),
				accountLabel,
			);
		}
		case "pr_merge": {
			const payload: Record<string, unknown> = {};
			if (n.mergeMethod !== undefined) payload["merge_method"] = n.mergeMethod;
			if (n.sha !== undefined) payload["sha"] = n.sha;
			if (n.commitTitle !== undefined) payload["commit_title"] = n.commitTitle;
			if (n.commitMessage !== undefined) payload["commit_message"] = n.commitMessage;
			return await mutateAndReport(
				n,
				requester,
				"PUT",
				`repos/${repoPath}/pulls/${n.pr}/merge`,
				payload,
				(data) => ({
					merged: data["merged"] ?? null,
					sha: data["sha"] ?? null,
					message: data["message"] ?? null,
				}),
				accountLabel,
			);
		}
		case "run_rerun": {
			const endpoint = n.failedOnly
				? `repos/${repoPath}/actions/runs/${n.runId}/rerun-failed-jobs`
				: `repos/${repoPath}/actions/runs/${n.runId}/rerun`;
			const body = n.enableDebugLogging !== undefined ? { enable_debug_logging: n.enableDebugLogging } : undefined;
			const outcome = await requester.mutate("POST", endpoint, body);
			if (outcome.kind !== "response") return classifyMutationFailure(n, outcome, accountLabel);
			if (outcome.body.trim().length > 0) {
				const json = parseMutationJson(n, outcome.body, outcome.httpStatus, accountLabel);
				if (!json.ok) return json.result;
			}
			return writeSuccess(
				n,
				"applied",
				{
					runId: n.runId,
					failedOnly: n.failedOnly ?? false,
					...(n.enableDebugLogging !== undefined ? { enableDebugLogging: n.enableDebugLogging } : {}),
				},
				accountLabel,
				outcome.httpStatus,
			);
		}
	}
}

async function runWithDispatchGuard(
	n: NormalizedGhWrite,
	requester: WriteApiRequester,
	accountLabel: string,
): Promise<GhWriteResult> {
	try {
		return await dispatchGhWrite(n, requester, accountLabel);
	} catch (err) {
		return writeFailure(
			n,
			"unknown",
			`${n.action} failed unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
			{ accountLabel, verifyHint: verificationGuidance(n) },
		);
	}
}

export async function runGhWriteTool(
	input: unknown,
	cwd: string,
	signal: AbortSignal | undefined,
	deps?: GhWriteDeps,
): Promise<GhWriteResult> {
	let n: NormalizedGhWrite;
	try {
		n = normalizeGhWrite(input);
	} catch (err) {
		const raw = isPlainObject(input) ? input["action"] : undefined;
		const rawAction: GhWriteAction | "unknown" =
			typeof raw === "string" && (GH_WRITE_ACTIONS as readonly string[]).includes(raw)
				? (raw as GhWriteAction)
				: "unknown";
		return writeFailure({ action: rawAction }, "not_applied", err instanceof Error ? err.message : String(err));
	}

	if (signal?.aborted) {
		return writeFailure(n, "not_applied", "cancelled before any remote dispatch");
	}

	const queue = deps?.queue ?? defaultWriteQueue;
	return await queue.enqueue(
		ghWriteQueueKey(n),
		signal,
		async () => {
			if (signal?.aborted) {
				return writeFailure(n, "not_applied", "cancelled before any remote dispatch");
			}
			const clock = deps?.clock ?? defaultClock;
			const requester = deps?.requester ?? new GhApiRunner({ cwd, clock, signal });

			return await withAccount(
				requester,
				n.account,
				async (scopedRequester, accountLogin) => await runWithDispatchGuard(n, scopedRequester, accountLogin ?? "(active)"),
				(reason) => writeFailure(n, "not_applied", reason, { accountLabel: n.account! }),
			);
		},
		() => writeFailure(n, "not_applied", "cancelled while queued before dispatch"),
	);
}

function optStr(obj: Record<string, unknown>, key: string): string | undefined {
	const value = obj[key];
	return typeof value === "string" ? value : undefined;
}

export function ghWriteCallLine(args: unknown, theme: Theme): string {
	const title = toolTitle("gh_write", theme);
	if (!isPlainObject(args)) return title;
	const action = optStr(args, "action");
	const repo = optStr(args, "repo");
	const pr = typeof args["pr"] === "number" ? args["pr"] : undefined;
	const runId = args["run_id"] !== undefined ? String(args["run_id"]) : undefined;
	const head = optStr(args, "head");
	const base = optStr(args, "base");
	const event = optStr(args, "event");
	const account = optStr(args, "account");
	const failedOnly = args["failed_only"] === true;

	const tokens: string[] = [];
	if (action) tokens.push(action);
	if (repo) {
		if (action === "pr_create" && head && base) tokens.push(`${repo}:${head}->${base}`);
		else if (action === "run_rerun" && runId) tokens.push(`${repo}#run-${runId}`);
		else if (pr !== undefined) tokens.push(`${repo}#${pr}`);
		else tokens.push(repo);
	}
	if (event) tokens.push(event);
	if (failedOnly) tokens.push("[failed-only]");
	if (account) tokens.push(`[${account}]`);

	const suffix = joinCallArgs(tokens);
	return suffix.length > 0 ? `${title} ${suffix}` : title;
}

export function ghWriteExpandedLine(args: unknown, theme: Theme): string {
	const title = toolTitle("gh_write", theme);
	const body = expandedArgs(args, theme, ["action", "repo"]);
	return body === undefined ? title : `${title}\n${body}`;
}

export function registerGhWrite(pi: ExtensionAPI): void {
	pi.registerTool<typeof ghWriteParams, GhWriteDetails>({
		name: "gh_write",
		label: "GitHub Write",
		description: [
			"Perform allowlisted, non-retried GitHub mutations over JSON stdin (no shell, no temp files):",
			"- reply: reply to an inline PR review comment (comment_id as integer or PRRC_... node ID; verifies comment belongs to repo + pr).",
			"- resolve: resolve a PR review thread (thread_id as PRRT_... node ID; verifies thread belongs to repo + pr; no-op if already resolved).",
			"- submit_review: create and submit a PR review (event COMMENT | APPROVE | REQUEST_CHANGES; body required unless APPROVE; optional commit_id).",
			"- pr_comment: post a conversation comment on a PR or issue (via pr number).",
			"- pr_edit: update PR fields (title, body, state, base, maintainer_can_modify) in one atomic PATCH.",
			"- pr_create: open a new pull request (title, head, base, optional body, draft, maintainer_can_modify).",
			"- pr_merge: merge a PR (optional merge_method, sha head guard, commit_title, commit_message).",
			"- run_rerun: rerun a GitHub Actions workflow run (optional failed_only, enable_debug_logging).",
			"Every action requires explicit repo ('OWNER/REPO' on github.com) and accepts an optional account (authenticated github.com login) matching gh_read.",
			"Reports outcome ('applied', 'already_resolved', 'not_applied', or 'unknown'). Never retries automatically: when outcome is 'unknown', verify with gh_read before retrying.",
		].join("\n"),
		promptSnippet: "Perform scoped GitHub writes (reply, resolve, submit_review, pr_comment, pr_edit, pr_create, pr_merge, run_rerun) with optional account selection",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
		promptGuidelines: [
			"Use gh_write instead of host_bash `gh` or `gh api` mutations for PR review replies, resolving review threads, submitting reviews, PR conversation comments, creating/editing/merging PRs, and rerunning Actions runs.",
			"Pass `account` on gh_write whenever targeting a repo that requires a non-active GitHub login (e.g. a work EMU account on ddoghq/*), instead of `gh auth switch` or `GH_TOKEN=$(gh auth token ...)` in host_bash.",
			"gh_write never retries automatically: if it returns `outcome: unknown`, verify the remote state with `gh_read` before considering a retry.",
			"Keep `reply` and `resolve` separate: if `reply` returns `outcome: unknown`, do not call `resolve` until `gh_read` confirms the reply landed.",
		],
		parameters: ghWriteParams,
		renderCall(args, theme, context) {
			const text = context?.expanded === true ? ghWriteExpandedLine(args, theme) : ghWriteCallLine(args, theme);
			return new Text(text, 0, 0);
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			return await executeStructured(
				pi,
				"gh_write",
				_id,
				params,
				ctx,
				signal,
				async (snapshot, _grant) => await runGhWriteTool(snapshot, ctx.cwd, signal),
			);
		},
	});
}
