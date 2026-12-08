/**
 * gh-read API operations: pinned repository contents and trees, combined
 * commit checks, exact advisory lookup, check-run annotations, repository
 * metadata, mutable PR comments/reviews and issue comments/issue timeline,
 * PR review threads (resolved and outdated included) over a tool-authored
 * GraphQL POST, one organization team by org + slug, a batched multi-target
 * PR read that runs one plain `gh pr view` per target, and one GitHub Actions
 * job's raw log text (`job logs`).
 * Operation orchestration and result rendering live together in this module.
 *
 * Contract highlights (docs/gh-read-design.md, "GitHub API operations"):
 * - Omitted refs resolve through repository default-branch metadata, then
 *   resolve once to a full commit SHA; every dependent read is pinned to
 *   that SHA and the requested target plus resolved SHA are reported.
 * - All endpoint segments and query values are percent-encoded here; the
 *   requester (api-spawn.ts) receives final, tool-authored paths only.
 * - Combined checks fetch check runs (filter=latest) and latest legacy
 *   statuses per context against one immutable SHA, auto-paging at most
 *   10 pages x 100 items per source per invocation via strictly validated
 *   Link headers. Mutable CI results are not a transactional snapshot.
 * - Continuations are versioned, size-bounded tokens carrying operation,
 *   target/query, pinned SHA, and independent per-source page/done states;
 *   they are matched against the invocation and resumed refs are never
 *   re-resolved.
 * - External jq filtering (jq.ts) is applied once to the final newly fetched
 *   batch, never to tool metadata. For API operations the filter is compiled
 *   AFTER the fetch and before jq execution: the only prepareJq call is
 *   inside runToolJq, which renderData reaches once the data is already in
 *   hand (the expression's safety gates still run before any jq child).
 * - The displayed result is capped at API_DISPLAY_CAP bytes including
 *   metadata, escaping, diagnostics, and notices; overflow produces an
 *   explicitly incomplete UTF-8-safe prefix preview plus narrowing guidance.
 *   The head always carries `output_truncated: true|false` (except
 *   `job logs`, the text-mode exception). No hidden full payload is retained
 *   in details or on disk.
 */

import {
	API_HEADERS_CAP,
	API_STDOUT_BUDGET,
	type ApiClock,
	type ApiRequester,
	type ApiRequestOutcome,
	defaultClock,
	GhApiRunner,
	type GhApiResponse,
	isGhApiError,
	isGhApiStop,
} from "./api-spawn.ts";
import { CONTINUATION_MAX_CHARS, type AdvisoryType, type ApiOperation, type ValidApiInvocation } from "./validate.ts";
import { executeJq, prepareJq, type JqOutcome, type JqPrepared } from "./jq.ts";

/** Byte cap for the ENTIRE displayed API result, metadata included. */
export const API_DISPLAY_CAP = 50 * 1024;
/** Decoded file-text cap for contents reads. */
export const CONTENTS_MAX_DECODED_BYTES = 1024 * 1024;
/** Directory entries per GitHub contents page; at this size incompleteness is possible. */
export const DIRECTORY_PAGE_SIZE = 1000;
/** Per-source page ceiling: at most 10 pages x 100 items per invocation. */
export const MAX_PAGES_PER_SOURCE = 10;
export const PAGE_SIZE = 100;
const SHA_RE = /^[0-9a-f]{40}$/;
const FULL_SHA_RE = /^[0-9a-fA-F]{40}$/;

export interface ApiToolResult {
	content: [{ type: "text"; text: string }];
	details: Record<string, unknown>;
	isError?: boolean;
}

export interface ApiOperationDeps {
	/** Test seam: requester override (network-free orchestration tests). */
	requester?: ApiRequester;
	clock?: ApiClock;
	/** Test seam: jq execution override. */
	jqRun?: (expression: string, document: string) => Promise<JqOutcome>;
}

// ── Request construction ─────────────────────────────────────────────────────

/** Percent-encodes one path segment for a GitHub API endpoint. */
function encodeSegment(segment: string): string {
	return encodeURIComponent(segment);
}

/** Serializes query parameters in fixed key order; values percent-encoded. */
function buildQuery(entries: ReadonlyArray<readonly [string, string | number]>): string {
	const parts = entries.map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`);
	return parts.join("&");
}

/** Endpoint for one contents read (path may be empty for the root). */
function contentsEndpoint(repo: string, path: string): string {
	const [owner, name] = splitRepo(repo);
	if (path.length === 0) return `repos/${owner}/${name}/contents`;
	const segments = path.split("/").map(encodeSegment).join("/");
	return `repos/${owner}/${name}/contents/${segments}`;
}

function splitRepo(repo: string): [string, string] {
	const at = repo.indexOf("/");
	return [repo.slice(0, at), repo.slice(at + 1)];
}

function commitEndpoint(repo: string, ref: string): string {
	const [owner, name] = splitRepo(repo);
	return `repos/${owner}/${name}/commits/${encodeSegment(ref)}`;
}

function checkRunsEndpoint(repo: string, sha: string, page: number): string {
	const [owner, name] = splitRepo(repo);
	const query = buildQuery([
		["filter", "latest"],
		["per_page", PAGE_SIZE],
		["page", page],
	]);
	return `repos/${owner}/${name}/commits/${sha}/check-runs?${query}`;
}

function statusEndpoint(repo: string, sha: string, page: number): string {
	const [owner, name] = splitRepo(repo);
	const query = buildQuery([
		["per_page", PAGE_SIZE],
		["page", page],
	]);
	return `repos/${owner}/${name}/commits/${sha}/status?${query}`;
}

function prCommentsEndpoint(repo: string, pr: number, page: number): string {
	const [owner, name] = splitRepo(repo);
	return `repos/${owner}/${name}/pulls/${pr}/comments?${buildQuery([["per_page", PAGE_SIZE], ["page", page]])}`;
}

function prReviewsEndpoint(repo: string, pr: number, page: number): string {
	const [owner, name] = splitRepo(repo);
	return `repos/${owner}/${name}/pulls/${pr}/reviews?${buildQuery([["per_page", PAGE_SIZE], ["page", page]])}`;
}

function issueCommentsEndpoint(repo: string, issue: number, page: number): string {
	const [owner, name] = splitRepo(repo);
	return `repos/${owner}/${name}/issues/${issue}/comments?${buildQuery([["per_page", PAGE_SIZE], ["page", page]])}`;
}

function issueTimelineEndpoint(repo: string, issue: number, page: number): string {
	const [owner, name] = splitRepo(repo);
	return `repos/${owner}/${name}/issues/${issue}/timeline?${buildQuery([["per_page", PAGE_SIZE], ["page", page]])}`;
}

function treeEndpoint(repo: string, treeSha: string, recursive: boolean): string {
	const [owner, name] = splitRepo(repo);
	if (!recursive) return `repos/${owner}/${name}/git/trees/${treeSha}`;
	return `repos/${owner}/${name}/git/trees/${treeSha}?${buildQuery([["recursive", 1]])}`;
}

function cveAdvisoriesEndpoint(id: string, type: string, page: number): string {
	const query = buildQuery([
		["cve_id", id],
		["type", type],
		["per_page", PAGE_SIZE],
		["page", page],
	]);
	return `advisories?${query}`;
}

function advisoryEndpoint(id: string): string {
	return `advisories/${encodeSegment(id)}`;
}

/**
 * Endpoint for one check run's annotations: a single page of at most 100
 * items, no pagination, no Link parsing, exactly ONE request ever. The id
 * is a validated safe integer from validate.ts.
 */
function annotationsEndpoint(repo: string, checkRunId: number): string {
	const [owner, name] = splitRepo(repo);
	return `repos/${owner}/${name}/check-runs/${checkRunId}/annotations?${buildQuery([["per_page", PAGE_SIZE]])}`;
}

/**
 * Endpoint for one organization team: a single object, no pagination, no
 * Link parsing, exactly ONE request ever. Both segments are validated bare
 * tokens from validate.ts and still encoded individually for transport.
 */
function teamEndpoint(org: string, slug: string): string {
	return `orgs/${encodeSegment(org)}/teams/${encodeSegment(slug)}`;
}

/**
 * Endpoint for one GitHub Actions job's raw log text: one GET request,
 * no pagination, no Link parsing. `jobId` is a validated digits string.
 */
function jobLogsEndpoint(repo: string, jobId: string): string {
	const [owner, name] = splitRepo(repo);
	return `repos/${owner}/${name}/actions/jobs/${jobId}/logs`;
}

/**
 * The one GraphQL document the tool ever sends: a pull request's review
 * threads with their first 100 comments each, paginated by cursor. It is a
 * fixed module constant (never caller-supplied text); the only variable
 * values are the validated owner, repo, pr, and cursor.
 */
export const REVIEW_THREADS_QUERY =
	"query($owner:String!,$repo:String!,$pr:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$pr){url reviewThreads(first:100, after:$cursor){totalCount pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line startLine comments(first:100){totalCount pageInfo{hasNextPage endCursor} nodes{id databaseId author{login __typename} body createdAt url}}}}}}}";

// ── Link-header pagination ───────────────────────────────────────────────────

/** Extracts the rel="next" target from a retained header block, or null. */
function nextLinkFromHeaders(headers: string): string | null {
	const match = /<([^>]*)>;\s*rel="next"/i.exec(headers);
	return match !== null ? match[1]! : null;
}

/**
 * GitHub serves some paged repo-scoped collections from the canonical
 * `/repositories/<numeric-id>/<tail>` form rather than the requested
 * `/repos/{owner}/{repo}/...` path. The numeric id is never read or verified:
 * only the tail after the repo prefix is compared, and requests are always
 * rebuilt from the tool-owned template. The legacy combined-status source
 * additionally renames its tail, so the ONE declared alias maps
 * `commits/<sha>/status` to `status/<sha>`.
 */
function requestedRepoTail(pathname: string): string | null {
	const segments = pathname.split("/");
	// ["", "repos", owner, name, ...tail]
	if (segments.length < 5 || segments[1] !== "repos") return null;
	return segments.slice(4).join("/");
}

/** Declared canonical-tail aliases for a requested repo-scoped tail. */
function canonicalTailAliases(requestedTail: string): readonly string[] {
	const match = /^commits\/([^/]+)\/status$/.exec(requestedTail);
	return match !== null ? [`status/${match[1]!}`] : [];
}

/**
 * Accepts a next-link path when it is the exact requested path, or GitHub's
 * canonical `/repositories/<digits>/<tail>` form whose tail is byte-identical
 * to the requested path minus the `repos/{owner}/{repo}` prefix (or one of
 * the declared tail aliases above). The numeric id itself is ignored.
 */
function nextLinkPathAccepted(linkPathname: string, expectedPath: string): { ok: true } | { ok: false; reason: string } {
	if (linkPathname === expectedPath) return { ok: true };
	const tail = requestedRepoTail(expectedPath);
	if (tail !== null) {
		const match = /^\/repositories\/(\d+)\/(.+)$/.exec(linkPathname);
		if (match !== null) {
			const canonicalTail = match[2]!;
			if (canonicalTail === tail || canonicalTailAliases(tail).includes(canonicalTail)) {
				return { ok: true };
			}
		}
	}
	return {
		ok: false,
		reason: `next link path '${linkPathname}' does not match '${expectedPath}' or its canonical '/repositories/<id>/<tail>' form`,
	};
}

/**
 * Validates a next-link against the current request and extracts ONLY the
 * page number. The origin must be api.github.com on https, the endpoint path
 * must be either the current one or GitHub's canonical
 * `/repositories/<digits>/<tail>` form with a byte-identical tail (plus the
 * declared statuses alias), every invariant query parameter must be present
 * and unchanged, no unexpected parameter may appear, and the page must be
 * exactly current + 1 (cycles, foreign URLs, and ambiguous links are
 * rejected). Requests are always reconstructed from tool-owned templates;
 * the URL itself is never fetched.
 */
function validateNextPage(
	nextUrl: string,
	currentEndpoint: string,
	currentQuery: ReadonlyArray<readonly [string, string | number]>,
	currentPage: number,
): { ok: true; page: number } | { ok: false; reason: string } {
	let parsed: URL;
	try {
		parsed = new URL(nextUrl);
	} catch {
		return { ok: false, reason: "next link is not a valid URL" };
	}
	if (parsed.origin !== "https://api.github.com") {
		return { ok: false, reason: `next link origin '${parsed.origin}' is not https://api.github.com` };
	}
	const pathCheck = nextLinkPathAccepted(parsed.pathname, `/${currentEndpoint.split("?")[0]}`);
	if (!pathCheck.ok) {
		return { ok: false, reason: pathCheck.reason };
	}
	const invariants = new Map(currentQuery.filter(([key]) => key !== "page").map(([key, value]) => [key, String(value)]));
	const seen = new Set<string>();
	for (const [key, value] of parsed.searchParams) {
		if (key === "page") continue;
		if (!invariants.has(key) || invariants.get(key) !== value) {
			return { ok: false, reason: `next link changed or added query parameter '${key}'` };
		}
		seen.add(key);
	}
	for (const key of invariants.keys()) {
		if (!seen.has(key)) return { ok: false, reason: `next link dropped invariant query parameter '${key}'` };
	}
	const pageRaw = parsed.searchParams.get("page");
	if (pageRaw === null || !/^\d+$/.test(pageRaw)) {
		return { ok: false, reason: "next link is missing a valid page parameter" };
	}
	const page = Number(pageRaw);
	if (!Number.isSafeInteger(page) || page !== currentPage + 1) {
		return { ok: false, reason: `next link page ${pageRaw} is not the expected ${currentPage + 1}` };
	}
	return { ok: true, page };
}

// ── Continuations ────────────────────────────────────────────────────────────

// Each continuation payload may carry an optional `account`: the account the
// traversal was started under, omitted for an account-less call. A token is
// bound to its account, and the comparison is case-insensitive because GitHub
// logins are: an account-scoped token resumes only under the same account, and
// an account-less token resumes only account-less.

interface SourceState {
	page: number;
	done: boolean;
}

interface CommitChecksContinuation {
	v: 1;
	op: "commit checks";
	repo: string;
	ref: string;
	sha: string;
	checks: SourceState;
	statuses: SourceState;
	account?: string;
}

interface AdvisoryContinuation {
	v: 1;
	op: "advisory view";
	id: string;
	type: AdvisoryType;
	advisories: SourceState;
	account?: string;
}

type PrReadOperation = "pr comments" | "pr reviews";

interface PrReadContinuation {
	v: 1;
	op: PrReadOperation;
	repo: string;
	pr: number;
	perPage: number;
	source: SourceState;
	account?: string;
}

function decodePrReadContinuation(record: Record<string, unknown>): PrReadContinuation | null {
	if (record["v"] !== 1 || (record["op"] !== "pr comments" && record["op"] !== "pr reviews")) return null;
	if (typeof record["repo"] !== "string" || typeof record["pr"] !== "number" || !Number.isSafeInteger(record["pr"]) || record["pr"] < 1) return null;
	if (record["perPage"] !== PAGE_SIZE) return null;
	const source = record["source"];
	if (typeof source !== "object" || source === null || Array.isArray(source)) return null;
	const state = source as Record<string, unknown>;
	if (typeof state["page"] !== "number" || !Number.isSafeInteger(state["page"]) || state["page"] < 1 || state["done"] !== false) return null;
	if (record["account"] !== undefined && typeof record["account"] !== "string") return null;
	return record as unknown as PrReadContinuation;
}

/**
 * Cursor-based continuation for the GraphQL review-thread read. `first` is
 * pinned at the page size (the operation never changes it) and `cursor` is
 * the last observed endCursor, or null for a first-page retry.
 */
interface PrThreadsContinuation {
	v: 1;
	op: "pr threads";
	repo: string;
	pr: number;
	first: 100;
	cursor: string | null;
	account?: string;
}

/** Opaque GitHub cursors, bounded to printable ASCII. */
const GRAPHQL_CURSOR_RE = /^[\x21-\x7e]{1,512}$/;

function decodePrThreadsContinuation(record: Record<string, unknown>): PrThreadsContinuation | null {
	if (record["v"] !== 1 || record["op"] !== "pr threads") return null;
	if (typeof record["repo"] !== "string") return null;
	if (typeof record["pr"] !== "number" || !Number.isSafeInteger(record["pr"]) || record["pr"] < 1) return null;
	if (record["first"] !== PAGE_SIZE) return null;
	const cursor = record["cursor"];
	if (cursor !== null && (typeof cursor !== "string" || !GRAPHQL_CURSOR_RE.test(cursor))) return null;
	if (record["account"] !== undefined && typeof record["account"] !== "string") return null;
	return record as unknown as PrThreadsContinuation;
}

interface IssueCommentsContinuation {
	v: 1;
	op: "issue comments";
	repo: string;
	issue: number;
	perPage: number;
	source: SourceState;
	account?: string;
}

function decodeIssueCommentsContinuation(record: Record<string, unknown>): IssueCommentsContinuation | null {
	if (record["v"] !== 1 || record["op"] !== "issue comments") return null;
	if (typeof record["repo"] !== "string" || typeof record["issue"] !== "number" || !Number.isSafeInteger(record["issue"]) || record["issue"] < 1) return null;
	if (record["perPage"] !== PAGE_SIZE) return null;
	const source = record["source"];
	if (typeof source !== "object" || source === null || Array.isArray(source)) return null;
	const state = source as Record<string, unknown>;
	if (typeof state["page"] !== "number" || !Number.isSafeInteger(state["page"]) || state["page"] < 1 || state["done"] !== false) return null;
	if (record["account"] !== undefined && typeof record["account"] !== "string") return null;
	return record as unknown as IssueCommentsContinuation;
}

interface IssueTimelineContinuation {
	v: 1;
	op: "issue timeline";
	repo: string;
	issue: number;
	perPage: number;
	source: SourceState;
	account?: string;
}

function decodeIssueTimelineContinuation(record: Record<string, unknown>): IssueTimelineContinuation | null {
	if (record["v"] !== 1 || record["op"] !== "issue timeline") return null;
	if (typeof record["repo"] !== "string" || typeof record["issue"] !== "number" || !Number.isSafeInteger(record["issue"]) || record["issue"] < 1) return null;
	if (record["perPage"] !== PAGE_SIZE) return null;
	const source = record["source"];
	if (typeof source !== "object" || source === null || Array.isArray(source)) return null;
	const state = source as Record<string, unknown>;
	if (typeof state["page"] !== "number" || !Number.isSafeInteger(state["page"]) || state["page"] < 1 || state["done"] !== false) return null;
	if (record["account"] !== undefined && typeof record["account"] !== "string") return null;
	return record as unknown as IssueTimelineContinuation;
}

type ContinuationPayload =
	| CommitChecksContinuation
	| AdvisoryContinuation
	| PrReadContinuation
	| IssueCommentsContinuation
	| IssueTimelineContinuation
	| PrThreadsContinuation;

/**
 * The continuation's account binding, present only when the caller named an
 * account. Omitting it for account-less calls keeps the pre-account token
 * bytes, so existing tokens still decode and match.
 */
function accountContinuationField(account: string | undefined): { account?: string } {
	return account === undefined ? {} : { account };
}

/**
 * Whether a continuation's recorded account permits resuming this
 * invocation: a token that named an account is bound to it (compared
 * case-insensitively, GitHub logins being case-insensitive), and an
 * account-less token only matches an account-less call. A non-string
 * recorded value never matches; only the unvalidated commit-checks/CVE
 * pass-through can produce one.
 */
function continuationAccountMatches(recorded: unknown, account: string | undefined): boolean {
	if (recorded === undefined) return account === undefined;
	if (typeof recorded !== "string") return false;
	return account !== undefined && recorded.toLowerCase() === account.toLowerCase();
}

function encodeContinuation(payload: ContinuationPayload): { ok: true; token: string } | { ok: false; reason: string } {
	const token = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
	if (token.length > CONTINUATION_MAX_CHARS) {
		return { ok: false, reason: `continuation token exceeds ${CONTINUATION_MAX_CHARS} characters` };
	}
	return { ok: true, token };
}

function decodeContinuation(token: string): ContinuationPayload | null {
	try {
		const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as unknown;
		if (typeof parsed !== "object" || parsed === null) return null;
		const record = parsed as Record<string, unknown>;
		if (record["v"] !== 1) return null;
		if (record["op"] === "commit checks" || record["op"] === "advisory view") return parsed as ContinuationPayload;
		if (record["op"] === "pr comments" || record["op"] === "pr reviews") return decodePrReadContinuation(record);
		if (record["op"] === "issue comments") return decodeIssueCommentsContinuation(record);
		if (record["op"] === "issue timeline") return decodeIssueTimelineContinuation(record);
		if (record["op"] === "pr threads") return decodePrThreadsContinuation(record);
		return null;
	} catch {
		return null;
	}
}

// ── Shared helpers ───────────────────────────────────────────────────────────

interface ResolvedRef {
	kind: "resolved";
	sha: string;
	/** Human-readable description of what was requested. */
	target: string;
}

type RefResolution = ResolvedRef | { kind: "error"; reason: string; isError: true };

/**
 * Resolves a branch/tag/SHA ref once to a full commit SHA. An omitted ref
 * resolves through repository default-branch metadata. An already-complete
 * lowercase 40-hex SHA is used directly (it is already immutable; uppercase
 * hex and short SHAs still resolve through the API).
 */
async function resolveRef(
	requester: ApiRequester,
	repo: string,
	ref: string | undefined,
): Promise<RefResolution> {
	let refName: string;
	let target: string;
	if (ref === undefined) {
		const [owner, name] = splitRepo(repo);
		const outcome = await requester.request(`repos/${owner}/${name}`);
		if (!isResponse(outcome)) {
			return { kind: "error", reason: describeRequestFailure("default-branch lookup", outcome), isError: true };
		}
		const body = parseJsonObject(outcome.body);
		if (typeof body !== "object" || body === null || typeof (body as Record<string, unknown>)["default_branch"] !== "string") {
			return { kind: "error", reason: "repository metadata did not contain a default_branch", isError: true };
		}
		refName = (body as Record<string, unknown>)["default_branch"] as string;
		target = `default branch '${refName}'`;
	} else {
		refName = ref;
		target = `ref '${ref}'`;
	}
	if (SHA_RE.test(refName)) {
		return { kind: "resolved", sha: refName, target: `${target} (complete SHA used directly)` };
	}
	const outcome = await requester.request(commitEndpoint(repo, refName));
	if (!isResponse(outcome)) {
		return { kind: "error", reason: describeRequestFailure(`ref resolution for ${target}`, outcome), isError: true };
	}
	const body = parseJsonObject(outcome.body);
	if (typeof body !== "object" || body === null || typeof (body as Record<string, unknown>)["sha"] !== "string") {
		return { kind: "error", reason: `commit lookup for ${target} did not return a sha`, isError: true };
	}
	const sha = (body as Record<string, unknown>)["sha"] as string;
	if (!SHA_RE.test(sha)) {
		return { kind: "error", reason: `resolved sha '${sha}' is not a full 40-hex commit SHA`, isError: true };
	}
	return { kind: "resolved", sha, target };
}

function isResponse(outcome: ApiRequestOutcome): outcome is GhApiResponse {
	return outcome.kind === "response";
}

function describeRequestFailure(what: string, outcome: ApiRequestOutcome): string {
	if (isGhApiStop(outcome)) return `${what}: ${outcome.reason}`;
	if (isGhApiError(outcome)) {
		return `${what} failed: ${outcome.reason}${outcome.httpStatus !== undefined ? ` (HTTP ${outcome.httpStatus})` : ""}`;
	}
	return `${what}: unexpected response outcome`;
}

/** Strict UTF-8 + JSON parse of a response body; returns an error string on failure. */
function parseJsonObject(body: string): Record<string, unknown> | string {
	try {
		const parsed = JSON.parse(body) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return "response body was not a JSON object";
		}
		return parsed as Record<string, unknown>;
	} catch {
		return "response body was not valid JSON";
	}
}

/**
 * Strips C0/C1 control characters plus U+2028/U+2029 line separators from
 * externally sourced head text (a PR URL or a GraphQL error message) and
 * truncates to 500 characters, so a hostile or malformed value cannot inject
 * lines into the rendered metadata/notices head.
 */
function sanitizeHeadText(value: string): string {
	return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "").slice(0, 500);
}

/**
 * Extracts the sanitized `message` strings of one GraphQL `errors` array.
 * Entries without a string `message` are dropped and messages are sanitized;
 * dedupe and the 10-line cap are deliberately NOT applied here. The caller
 * accumulates the strings across every page of a traversal and applies
 * `boundGraphqlMessages` once at the end, so the bound is per invocation: a
 * 10-page read whose pages each carry `errors` still shows at most 10 notice
 * lines in total, however long the metadata head grows.
 */
function extractGraphqlMessages(raw: unknown): string[] {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
	const errors = (raw as Record<string, unknown>)["errors"];
	if (!Array.isArray(errors)) return [];
	const messages: string[] = [];
	for (const entry of errors) {
		if (typeof entry !== "object" || entry === null) continue;
		const message = (entry as Record<string, unknown>)["message"];
		if (typeof message !== "string") continue;
		messages.push(sanitizeHeadText(message));
	}
	return messages;
}

/**
 * Renders the messages accumulated for one invocation as at most 10 notice
 * lines. Duplicates are removed preserving first-seen order and the count of
 * any remaining distinct messages is appended as a single omission notice.
 */
function boundGraphqlMessages(messages: readonly string[]): string[] {
	const seen = new Set<string>();
	const distinct: string[] = [];
	for (const message of messages) {
		if (seen.has(message)) continue;
		seen.add(message);
		distinct.push(message);
	}
	const shown = distinct.slice(0, 10).map((message) => `GraphQL error: ${message}`);
	const remaining = distinct.length - shown.length;
	if (remaining > 0) shown.push(`${remaining} more GraphQL error messages omitted`);
	return shown;
}

// ── Rendering ────────────────────────────────────────────────────────────────

interface RenderOptions {
	isError: boolean;
	/** Extra notice lines rendered above the data block. */
	notices?: string[];
	/** Appended as a notice line only when the display is actually clipped. */
	clipNotice?: string;
	/**
	 * Prefix-free reason for a failed result. It reaches the model as one of the
	 * notice lines (whose text is unchanged) and is additionally exposed as
	 * `details.failureReason`, so a compact result row
	 * (extensions/compact-tool-view/gist.ts) states the reason itself instead of
	 * the summary line, which the row title already carries. Ignored when
	 * `isError` is false, so a success can never report a reason.
	 */
	failureReason?: string;
}

/**
 * Renders metadata lines plus the data block under API_DISPLAY_CAP. The
 * metadata block is always complete; on overflow the data becomes an
 * explicitly incomplete UTF-8-safe prefix preview with narrowing guidance.
 * The head always states `output_truncated: true|false`, so a head reader or
 * a codemode script detects clipping without matching the trailing prose:
 * the prefix can end mid-line, and the trailing notice is not distinguishable
 * from data by position. An optional clipNotice is appended only on overflow,
 * and its bytes are reserved in the head budget so the preview stays honest.
 * Nothing beyond the displayed text is retained anywhere.
 */
function renderResult(summary: string, metadata: ReadonlyArray<[string, string | number | boolean | null]>, dataText: string, options: RenderOptions): ApiToolResult {
	const lines: string[] = [summary];
	for (const [key, value] of metadata) {
		lines.push(`${key}: ${String(value)}`);
	}
	const headBody = lines.join("\n");
	const notices = (options.notices ?? []).map((notice) => `\nnotice: ${notice}`).join("");
	// The flag is part of the head for byte accounting but is not known until
	// after the decision, so both variants are buildable. The decision uses the
	// longer "false" literal: the rendered "true" head is one byte shorter, so
	// the prefix can never overshoot API_DISPLAY_CAP, and the flag shown always
	// matches whether the data was actually clipped.
	const headWithFlag = (truncated: boolean): string => `${headBody}\noutput_truncated: ${truncated}${notices}`;
	// Stable machine boundary between the metadata head and the data block; see
	// docs/gh-read-design.md, "API result shape and display cap". Split at the FIRST line
	// whose content is exactly "data:": head lines may themselves contain newlines.
	const dataLabel = "data:";
	const overflowNotice =
		"[gh_read: the displayed result was clipped at 50 KiB. The block above is an incomplete UTF-8-safe prefix of the payload, NOT the complete result. Narrow the request (jq filter, line range, subtree path, shallower recursion) and re-run.]";

	const clipLine = options.clipNotice !== undefined ? `\nnotice: ${options.clipNotice}` : "";
	const reserveBytes = Buffer.byteLength(headWithFlag(false), "utf8") + Buffer.byteLength(dataLabel, "utf8") + 2 + Buffer.byteLength(overflowNotice, "utf8") + 1 + Buffer.byteLength(clipLine, "utf8");
	let data = dataText;
	let outputTruncated = false;
	if (reserveBytes + Buffer.byteLength(dataText, "utf8") > API_DISPLAY_CAP) {
		outputTruncated = true;
		const budget = Math.max(0, API_DISPLAY_CAP - reserveBytes);
		data = utf8SafePrefix(dataText, budget);
	}

	const head = headWithFlag(outputTruncated);
	const text = outputTruncated ? `${head}\n${dataLabel}\n${data}\n${overflowNotice}${clipLine}` : `${head}\n${dataLabel}\n${data}`;
	const details: Record<string, unknown> = {
		output_truncated: outputTruncated,
	};
	for (const [key, value] of metadata) details[key] = value;
	if (options.isError && options.failureReason !== undefined) details["failureReason"] = options.failureReason;
	return {
		content: [{ type: "text", text }],
		details,
		...(options.isError ? { isError: true } : {}),
	};
}

/**
 * A failed API result whose reason is both the notice line the model reads and
 * `details.failureReason`. `standings` are informational notices that render
 * before the reason, which is the order the call sites use by hand: every
 * failure site passed its diagnostic as the last notice, so wrapping them here
 * keeps the text byte-identical while making the reason explicit rather than
 * inferred from the notice list.
 */
function failedResult(
	summary: string,
	metadata: ReadonlyArray<[string, string | number | boolean | null]>,
	reason: string,
	standings: { notices?: string[]; clipNotice?: string } = {},
): ApiToolResult {
	return renderResult(summary, metadata, "", {
		isError: true,
		notices: [...(standings.notices ?? []), reason],
		failureReason: reason,
		clipNotice: standings.clipNotice,
	});
}

/**
 * Renders the `job logs` text-mode exception: keeps the metadata/notice head
 * and `data:` boundary, omits `output_truncated`, and never clips the already
 * dual-windowed log body at API_DISPLAY_CAP.
 */
function renderLogResult(
	summary: string,
	metadata: ReadonlyArray<[string, string | number | boolean | null]>,
	text: string,
	options: { isError: boolean; notices: string[]; failureReason?: string },
): ApiToolResult {
	const lines: string[] = [summary];
	for (const [key, value] of metadata) {
		lines.push(`${key}: ${String(value)}`);
	}
	const notices = options.notices.map((notice) => `\nnotice: ${notice}`).join("");
	const fullText = `${lines.join("\n")}${notices}\ndata:\n${text}`;
	const details: Record<string, unknown> = {};
	for (const [key, value] of metadata) details[key] = value;
	if (options.isError && options.failureReason !== undefined) details["failureReason"] = options.failureReason;
	return {
		content: [{ type: "text", text: fullText }],
		details,
		...(options.isError ? { isError: true } : {}),
	};
}

/** UTF-8-safe prefix: never splits a multibyte sequence or a surrogate pair. */
function utf8SafePrefix(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let cut = maxBytes;
	// Walk back over continuation bytes so a multibyte char is never split.
	while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut -= 1;
	// Also drop an incomplete lead byte at the boundary.
	if (cut > 0 && (buf[cut - 1]! & 0xc0) === 0xc0) cut -= 1;
	// Recompute from the JS string so surrogate pairs stay intact.
	let s = buf.subarray(0, cut).toString("utf8");
	while (s.length > 0) {
		const code = s.codePointAt(s.length - 1)!;
		if (code >= 0xd800 && code <= 0xdfff && !/\p{L}|\p{N}/u.test(s.slice(-2))) break;
		s = s.slice(0, -1);
		if (Buffer.byteLength(s, "utf8") <= cut - 3 || s.length === 0) break;
	}
	return s;
}

// ── Operation: repository contents ──────────────────────────────────────────

function splitLines(text: string): string[] {
	const lines: string[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\n" || (ch === "\r" && text[i + 1] !== "\n")) {
			lines.push(text.slice(start, i + 1));
			start = i + 1;
		}
	}
	if (start < text.length) lines.push(text.slice(start));
	return lines;
}

function decodeStrictBase64(content: string): { ok: true; bytes: Buffer } | { ok: false; reason: string } {
	const cleaned = content.replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
		return { ok: false, reason: "content is not strictly base64-encoded" };
	}
	return { ok: true, bytes: Buffer.from(cleaned, "base64") };
}

function decodeUtf8Strict(bytes: Buffer): { ok: true; text: string } | { ok: false; reason: string } {
	try {
		return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
	} catch {
		return { ok: false, reason: "content is not valid UTF-8" };
	}
}

interface FileTextResult {
	kind: "text";
	text: string;
	totalLines: number;
	firstLine: number;
	lastLine: number;
}

type FileContentOutcome =
	| FileTextResult
	| { kind: "metadata"; reason: string }
	| { kind: "error"; reason: string };

/** Applies the contents contract to one GitHub file/symlink/submodule object. */
function fileContentOutcome(obj: Record<string, unknown>): FileContentOutcome {
	const type = obj["type"];
	if (type === "commit") {
		return { kind: "metadata", reason: "submodule entry: not ordinary file content; submodules are never traversed" };
	}
	if (type !== "file" && type !== "symlink") {
		return { kind: "metadata", reason: `nonordinary content type '${String(type)}': metadata only` };
	}
	const rawContent = typeof obj["content"] === "string" ? obj["content"] : "";
	const size = typeof obj["size"] === "number" ? obj["size"] : 0;
	if ((rawContent.length === 0 && size > 0) || size > CONTENTS_MAX_DECODED_BYTES) {
		return { kind: "metadata", reason: `oversized file (${size} bytes): GitHub serves inline content only up to about 1 MiB; clone or use the git blobs API outside this tool` };
	}
	const decoded = decodeStrictBase64(rawContent);
	if (!decoded.ok) return { kind: "error", reason: `GitHub returned ${decoded.reason}` };
	if (decoded.bytes.includes(0)) {
		return { kind: "metadata", reason: `binary content (${decoded.bytes.length} bytes, contains NUL bytes): text output unsupported` };
	}
	const utf8 = decodeUtf8Strict(decoded.bytes);
	if (!utf8.ok) {
		return { kind: "metadata", reason: `${utf8.reason} (${decoded.bytes.length} bytes): text output unsupported` };
	}
	if (type === "symlink") {
		// A symlink object's content is its target path, not file text.
		return { kind: "metadata", reason: `symlink targeting '${utf8.text}': metadata only` };
	}
	return { kind: "text", text: utf8.text, totalLines: 0, firstLine: 0, lastLine: 0 };
}

// ── Operation bodies ─────────────────────────────────────────────────────────

async function opRepoContents(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const path = invocation.path!;
	const metadata: Array<[string, string | number | boolean | null]> = [["repo", repo], ["path", path.length === 0 ? "(root)" : path]];

	const resolved = await resolveRef(requester, repo, invocation.ref);
	if (resolved.kind === "error") {
		return failedResult(`gh_read api: repo contents ${repo}`, metadata, resolved.reason);
	}
	metadata.push(["target", resolved.target], ["resolved_sha", resolved.sha]);

	const outcome = await requester.request(contentsEndpoint(repo, path) + `?${buildQuery([["ref", resolved.sha]])}`);
	if (!isResponse(outcome)) {
		return failedResult(`gh_read api: repo contents ${repo}`, metadata, describeRequestFailure("contents read", outcome));
	}
	const parsed = JSON.parse(outcome.body) as unknown;
	if (Array.isArray(parsed)) {
		if (invocation.startLine !== undefined || invocation.endLine !== undefined) {
			return failedResult(`gh_read api: repo contents ${repo}`, metadata, "line ranges apply only to text files, not directory listings");
		}
		const possiblyIncomplete = parsed.length >= DIRECTORY_PAGE_SIZE;
		const notices = possiblyIncomplete
			? [`directory listing returned ${parsed.length} entries (GitHub caps a contents page at ${DIRECTORY_PAGE_SIZE}); entries may be incomplete: use a tree read for completeness`]
			: [];
		return await renderData(invocation, `gh_read api: repo contents ${repo} ${path.length === 0 ? "(root)" : path}`, metadata, parsed, notices, false, requester, deps);
	}
	if (typeof parsed !== "object" || parsed === null) {
		return failedResult(`gh_read api: repo contents ${repo}`, metadata, "response body was not a JSON object or array");
	}
	const obj = parsed as Record<string, unknown>;
	const entryType = typeof obj["type"] === "string" ? obj["type"] : "unknown";

	if (entryType === "symlink") {
		const followResult = await followSymlink(invocation, requester, obj, metadata, resolved.sha);
		return followResult;
	}

	const contentOutcome = fileContentOutcome(obj);
	if (contentOutcome.kind === "error") {
		return failedResult(`gh_read api: repo contents ${repo}`, metadata, contentOutcome.reason);
	}
	if (contentOutcome.kind === "metadata") {
		metadata.push(["type", entryType], ["size", typeof obj["size"] === "number" ? obj["size"] : null]);
		return renderResult(`gh_read api: repo contents ${repo} ${path.length === 0 ? "(root)" : path}`, metadata, "", {
			isError: false,
			notices: [contentOutcome.reason],
		});
	}

	// Text file: apply the 1-based inclusive line range.
	if (invocation.jq !== undefined) {
		return failedResult(`gh_read api: repo contents ${repo} ${path}`, metadata, "jq is supported only for directory JSON, not file text");
	}
	if (invocation.startLine !== undefined || invocation.endLine !== undefined) {
		const lines = splitLines(contentOutcome.text);
		const start = invocation.startLine ?? 1;
		const end = invocation.endLine ?? lines.length;
		const selected = lines.slice(start - 1, end);
		metadata.push(
			["total_lines", lines.length],
			["line_range", `${start}-${Math.min(end, lines.length)}`],
			["line_endings", "preserved verbatim"],
		);
		return renderResult(`gh_read api: repo contents ${repo} ${path}`, metadata, selected.join(""), { isError: false });
	}
	metadata.push(["total_lines", splitLines(contentOutcome.text).length]);
	return renderResult(`gh_read api: repo contents ${repo} ${path}`, metadata, contentOutcome.text, { isError: false });
}

/**
 * Follows an in-repository ordinary-file symlink target exactly one level:
 * the decoded target is joined to the symlink's directory and a single
 * metadata lookup decides whether it resolves to an ordinary file. External
 * URLs, downloads, and further traversal are never followed.
 */
async function followSymlink(
	invocation: ValidApiInvocation,
	requester: ApiRequester,
	obj: Record<string, unknown>,
	metadata: Array<[string, string | number | boolean | null]>,
	sha: string,
): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const path = invocation.path!;
	const rawContent = typeof obj["content"] === "string" ? obj["content"] : "";
	const decoded = decodeStrictBase64(rawContent);
	if (!decoded.ok) {
		return failedResult(`gh_read api: repo contents ${repo} ${path}`, metadata, `GitHub returned ${decoded.reason}`);
	}
	const targetPath = decoded.bytes.toString("utf8");
	metadata.push(["type", "symlink"], ["symlink_target", targetPath]);

	if (invocation.jq !== undefined) {
		return failedResult(`gh_read api: repo contents ${repo} ${path}`, metadata, "jq is supported only for directory JSON, not symlink or file text");
	}

	// Join the target relative to the symlink's directory, lexically, never
	// escaping the repository root.
	const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
	const segments: string[] = [];
	for (const part of targetPath.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (segments.length === 0) {
				return renderResult(`gh_read api: repo contents ${repo} ${path}`, metadata, "", {
					isError: false,
					notices: [`symlink target '${targetPath}' escapes the repository root; not followed`],
				});
			}
			segments.pop();
			continue;
		}
		segments.push(part);
	}
	const joined = segments.join("/");

	const outcome = await requester.request(contentsEndpoint(repo, joined) + `?${buildQuery([["ref", sha]])}`);
	if (!isResponse(outcome)) {
		return renderResult(`gh_read api: repo contents ${repo} ${path}`, metadata, "", {
			isError: false,
			notices: [`symlink target '${joined}' lookup failed (${describeRequestFailure("target read", outcome)}); not followed`],
		});
	}
	const parsed = JSON.parse(outcome.body) as unknown;
	if (Array.isArray(parsed) || typeof parsed !== "object" || parsed === null) {
		return renderResult(`gh_read api: repo contents ${repo} ${path}`, metadata, "", {
			isError: false,
			notices: [`symlink target '${joined}' is not an ordinary file; not followed`],
		});
	}
	const targetObj = parsed as Record<string, unknown>;
	if (targetObj["type"] !== "file") {
		return renderResult(`gh_read api: repo contents ${repo} ${path}`, metadata, "", {
			isError: false,
			notices: [`symlink target '${joined}' has type '${String(targetObj["type"])}'; only ordinary files are followed`],
		});
	}
	const contentOutcome = fileContentOutcome(targetObj);
	if (contentOutcome.kind !== "text") {
		const reason = contentOutcome.kind === "error" ? contentOutcome.reason : contentOutcome.reason;
		return renderResult(`gh_read api: repo contents ${repo} ${path}`, metadata, "", {
			isError: contentOutcome.kind === "error",
			notices: [`symlink target '${joined}' could not be served as text: ${reason}`],
		});
	}
	metadata.push(["followed_symlink", joined], ["total_lines", splitLines(contentOutcome.text).length]);
	return renderResult(`gh_read api: repo contents ${repo} ${path} (via symlink '${joined}')`, metadata, contentOutcome.text, { isError: false });
}

/**
 * Renders a JSON data payload with optional external jq filtering (applied
 * once, to the final fetched batch only).
 */
async function renderData(
	invocation: ValidApiInvocation,
	summary: string,
	metadata: Array<[string, string | number | boolean | null]>,
	data: unknown,
	notices: string[],
	isError: boolean,
	requester: ApiRequester,
	deps?: ApiOperationDeps,
	renderOptions?: { clipNotice?: string; failureReason?: string },
): Promise<ApiToolResult> {
	if (invocation.jq !== undefined) {
		const document = JSON.stringify(data);
		const jqResult = deps?.jqRun
			? await deps.jqRun(invocation.jq, document)
			: await runToolJq(invocation.jq, document, requester, deps);
		if (jqResult.kind === "error") {
			// The filtering failure is the reason even when the payload fetch had
			// already failed: it is the failure the result now reports.
			const jqReason = `jq filtering failed: ${jqResult.reason}`;
			return renderResult(summary, metadata, "", {
				isError: true,
				notices: [...notices, jqReason],
				failureReason: jqReason,
			});
		}
		const jqNotices = [...notices];
		if (jqResult.outputTruncated) jqNotices.push(`jq output exceeded the ${1024 * 1024}-byte capture cap and was clipped`);
		if (jqResult.output.length === 0) jqNotices.push("jq produced no output values: empty filtered result");
		return renderResult(summary, metadata, jqResult.output, { isError, notices: jqNotices, clipNotice: renderOptions?.clipNotice, failureReason: renderOptions?.failureReason });
	}
	return renderResult(summary, metadata, JSON.stringify(data), { isError, notices, clipNotice: renderOptions?.clipNotice, failureReason: renderOptions?.failureReason });
}

/** Preflight + execute wiring under the requester's shared deadline. */
async function runToolJq(expression: string, document: string, requester: ApiRequester, deps?: ApiOperationDeps): Promise<JqOutcome> {
	const clock = deps?.clock ?? defaultClock;
	const deadlineAt = requester.deadline();
	const prepared: JqPrepared = await prepareJq(expression, { deadlineAt, clock });
	if (prepared.kind === "error") return prepared;
	return await executeJq(prepared, expression, document, { deadlineAt, clock });
}

async function opRepoTree(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const metadata: Array<[string, string | number | boolean | null]> = [["repo", repo]];
	const recursive = invocation.recursive ?? true;
	const summary = `gh_read api: repo tree ${repo}`;

	const resolved = await resolveRef(requester, repo, invocation.ref);
	if (resolved.kind === "error") {
		return failedResult(summary, metadata, resolved.reason);
	}
	metadata.push(["target", resolved.target], ["resolved_sha", resolved.sha], ["recursive", recursive]);

	// Resolve the commit's tree SHA, then read the tree.
	const commitOutcome = await requester.request(`repos/${splitRepo(repo)[0]}/${splitRepo(repo)[1]}/git/commits/${resolved.sha}`);
	if (!isResponse(commitOutcome)) {
		return failedResult(summary, metadata, describeRequestFailure("tree-sha lookup", commitOutcome));
	}
	const commitBody = parseJsonObject(commitOutcome.body);
	if (typeof commitBody === "string") {
		return failedResult(summary, metadata, commitBody);
	}
	const treeObj = commitBody["tree"];
	if (typeof treeObj !== "object" || treeObj === null || typeof (treeObj as Record<string, unknown>)["sha"] !== "string") {
		return failedResult(summary, metadata, "git commit lookup did not return a tree sha");
	}
	const treeSha = (treeObj as Record<string, unknown>)["sha"] as string;
	metadata.push(["tree_sha", treeSha]);

	// Shallow mode omits the recursive query parameter entirely.
	const treeOutcome = await requester.request(treeEndpoint(repo, treeSha, recursive));
	if (!isResponse(treeOutcome)) {
		return failedResult(summary, metadata, describeRequestFailure("tree read", treeOutcome));
	}
	const treeBody = parseJsonObject(treeOutcome.body);
	if (typeof treeBody === "string") {
		return failedResult(summary, metadata, treeBody);
	}

	// Optional subtree filter: entries equal to the path or under it. Truncated
	// upstream responses are preserved as-is; truncation is never repaired by
	// expanding subtrees.
	let data: Record<string, unknown> = treeBody;
	const subtree = invocation.path;
	if (subtree !== undefined && subtree.length > 0) {
		const entries = Array.isArray(treeBody["tree"]) ? (treeBody["tree"] as unknown[]) : [];
		const filtered = entries.filter((entry) => {
			if (typeof entry !== "object" || entry === null) return false;
			const entryPath = (entry as Record<string, unknown>)["path"];
			return entryPath === subtree || (typeof entryPath === "string" && entryPath.startsWith(`${subtree}/`));
		});
		data = { ...treeBody, tree: filtered };
		metadata.push(["subtree_path", subtree], ["subtree_entries", filtered.length]);
		if (filtered.length === 0) {
			metadata.push(["subtree_match", false]);
		}
	}
	if (treeBody["truncated"] === true) {
		metadata.push(["upstream_truncated", true]);
	}
	const notices: string[] = [];
	if (treeBody["truncated"] === true) {
		notices.push("GitHub reported the tree as truncated: the upstream response is incomplete and this tool does not repair truncation; use a shallower or subtree read");
	}
	return await renderData(invocation, summary, metadata, data, notices, false, requester, deps);
}

// ── Operation: combined commit checks ──────────────────────────────────────

interface SourceFetchResult {
	items: unknown[];
	done: boolean;
	/** Next unfetched page when not done. */
	page: number;
	/** Nonerror incompleteness reason (page/budget stop between responses). */
	stopReason?: string;
	/** Error state: the source failed and the position is retained for retry. */
	error?: { reason: string };
	/** Extra metadata describing the fetch. */
	pagesFetched: number;
}

async function fetchPagedSource(
	requester: ApiRequester,
	buildRequest: (page: number) => { endpoint: string; query: ReadonlyArray<readonly [string, string | number]> },
	extractItems: (body: unknown) => unknown[] | string,
	state: SourceState,
): Promise<SourceFetchResult> {
	const items: unknown[] = [];
	let page = state.page;
	let pagesFetched = 0;
	if (state.done) return { items, done: true, page, pagesFetched };

	while (pagesFetched < MAX_PAGES_PER_SOURCE) {
		if (requester.budgetExhausted()) {
			return { items, done: false, page, pagesFetched, stopReason: `captured-output budget of ${API_STDOUT_BUDGET} bytes exhausted between responses` };
		}
		const { endpoint, query } = buildRequest(page);
		const outcome = await requester.request(endpoint);
		if (isGhApiStop(outcome)) {
			return { items, done: false, page, pagesFetched, stopReason: outcome.reason };
		}
		if (isGhApiError(outcome)) {
			// Interrupted/error responses are errors; the position is retained
			// so a continuation retries this exact page.
			return { items, done: false, page, pagesFetched, error: { reason: describeRequestFailure("paged read", outcome) } };
		}
		pagesFetched += 1;
		let parsedBody: unknown;
		try {
			parsedBody = JSON.parse(outcome.body) as unknown;
		} catch {
			return { items, done: false, page, pagesFetched, error: { reason: "response body was not valid JSON" } };
		}
		const extracted = extractItems(parsedBody);
		if (typeof extracted === "string") {
			return { items, done: false, page, pagesFetched, error: { reason: extracted } };
		}
		items.push(...extracted);

		const next = nextLinkFromHeaders(outcome.headers);
		if (next === null) {
			return { items, done: true, page, pagesFetched };
		}
		const validated = validateNextPage(next, endpoint, query, page);
		if (!validated.ok) {
			return { items, done: false, page: page + 1, pagesFetched, error: { reason: `next-link validation failed: ${validated.reason}` } };
		}
		page = validated.page;
	}
	return {
		items,
		done: false,
		page,
		pagesFetched,
		stopReason: `page limit reached (${MAX_PAGES_PER_SOURCE} pages x ${PAGE_SIZE} items per source per invocation)`,
	};
}

async function opCommitChecks(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const ref = invocation.ref!;
	const summary = `gh_read api: commit checks ${repo}`;
	const metadata: Array<[string, string | number | boolean | null]> = [["repo", repo], ["ref", ref]];
	const notices: string[] = [];
	let isError = false;
	let failureReason: string | undefined;

	// Continuation match: the token must name this exact operation, repo, and
	// ref; a resumed ref is never re-resolved (the pinned SHA is reused).
	let sha: string;
	let checksState: SourceState;
	let statusesState: SourceState;
	if (invocation.continuation !== undefined) {
		const payload = decodeContinuation(invocation.continuation);
		if (payload === null || payload.op !== "commit checks" || payload.repo !== repo || payload.ref !== ref || !continuationAccountMatches(payload.account, invocation.account)) {
			return failedResult(summary, metadata, "continuation does not match this invocation (operation, repo, ref, or account differ)");
		}
		sha = payload.sha;
		checksState = { ...payload.checks };
		statusesState = { ...payload.statuses };
		metadata.push(["resumed", true], ["resolved_sha", sha]);
		if (payload.checks.done && !payload.statuses.done) {
			notices.push("check-runs source completed in the earlier invocation; only the newly fetched statuses batch is shown");
		} else if (payload.statuses.done && !payload.checks.done) {
			notices.push("statuses source completed in the earlier invocation; only the newly fetched check-runs batch is shown");
		}
	} else {
		const resolved = await resolveRef(requester, repo, ref);
		if (resolved.kind === "error") {
			return failedResult(summary, metadata, resolved.reason);
		}
		sha = resolved.sha;
		checksState = { page: 1, done: false };
		statusesState = { page: 1, done: false };
		metadata.push(["target", resolved.target], ["resolved_sha", sha]);
	}
	metadata.push(["pinned", "both sources read against the immutable resolved SHA"]);

	const checksQuery: ReadonlyArray<readonly [string, string | number]> = [
		["filter", "latest"],
		["per_page", PAGE_SIZE],
		["page", checksState.page],
	];
	const statusesQuery: ReadonlyArray<readonly [string, string | number]> = [
		["per_page", PAGE_SIZE],
		["page", statusesState.page],
	];

	const checks = await fetchPagedSource(
		requester,
		(page) => ({ endpoint: checkRunsEndpoint(repo, sha, page), query: checksQuery }),
		(body) => {
			if (typeof body !== "object" || body === null) return "check-runs response was not a JSON object";
			const runs = (body as Record<string, unknown>)["check_runs"];
			return Array.isArray(runs) ? (runs as unknown[]) : "check-runs response had no check_runs array";
		},
		checksState,
	);
	const statuses = await fetchPagedSource(
		requester,
		(page) => ({ endpoint: statusEndpoint(repo, sha, page), query: statusesQuery }),
		(body) => {
			if (typeof body !== "object" || body === null) return "combined-status response was not a JSON object";
			const list = (body as Record<string, unknown>)["statuses"];
			return Array.isArray(list) ? (list as unknown[]) : "combined-status response had no statuses array";
		},
		statusesState,
	);

	// Latest legacy status per context: the combined-status endpoint returns
	// statuses newest-first, so the first occurrence of each context wins.
	const seenContexts = new Set<string>();
	const latestStatuses: unknown[] = [];
	for (const status of statuses.items) {
		if (typeof status === "object" && status !== null) {
			const context = (status as Record<string, unknown>)["context"];
			if (typeof context === "string") {
				if (seenContexts.has(context)) continue;
				seenContexts.add(context);
			}
		}
		latestStatuses.push(status);
	}

	if (checks.error !== undefined) {
		isError = true;
		failureReason ??= checks.error.reason;
		metadata.push(["checks_error", checks.error.reason]);
	}
	if (statuses.error !== undefined) {
		isError = true;
		failureReason ??= statuses.error.reason;
		metadata.push(["statuses_error", statuses.error.reason]);
	}
	if (checks.stopReason !== undefined) {
		metadata.push(["checks_incomplete_reason", checks.stopReason]);
		notices.push(`check-runs source incomplete: ${checks.stopReason}`);
	}
	if (statuses.stopReason !== undefined) {
		metadata.push(["statuses_incomplete_reason", statuses.stopReason]);
		notices.push(`statuses source incomplete: ${statuses.stopReason}`);
	}
	metadata.push(
		["checks_complete", checks.done && checks.error === undefined],
		["check_runs_returned", checks.items.length],
		["statuses_complete", statuses.done && statuses.error === undefined],
		["statuses_returned", latestStatuses.length],
	);
	notices.push(
		"check results are mutable CI state, not a transactional snapshot; this tool does not infer mergeability or claim aggregate green. GitHub also bounds which check suites it returns for old commits (service-side limit), so local completion does not prove historical completeness",
	);

	// A continuation is needed whenever a source has an unfetched position or
	// an error to retry.
	let continuationToken: string | null = null;
	const needsContinuation = !checks.done || !statuses.done;
	if (needsContinuation) {
		const encoded = encodeContinuation({
			v: 1,
			op: "commit checks",
			repo,
			ref,
			sha,
			checks: { page: checks.page, done: checks.done },
			statuses: { page: statuses.page, done: statuses.done },
			...accountContinuationField(invocation.account),
		});
		if (encoded.ok) {
			continuationToken = encoded.token;
			metadata.push(["continuation", encoded.token]);
		} else {
			isError = true;
			failureReason ??= `continuation could not be encoded: ${encoded.reason}`;
			notices.push(`continuation could not be encoded: ${encoded.reason}`);
		}
	}

	const data = { check_runs: checks.items, statuses: latestStatuses };
	const result = await renderData(invocation, summary, metadata, data, notices, isError, requester, deps, { failureReason });
	if (continuationToken !== null && result.details["continuation"] === undefined) {
		result.details["continuation"] = continuationToken;
	}
	return result;
}

// ── Operation: exact advisory lookup ──────────────────────────────────────

async function opAdvisoryView(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const id = invocation.id!;
	const summary = `gh_read api: advisory view ${id}`;
	const metadata: Array<[string, string | number | boolean | null]> = [["id", id]];
	const notices: string[] = [];

	if (id.startsWith("GHSA-")) {
		// GHSAs are fetched directly as one object regardless of any type
		// parameter (type and continuation for GHSAs are rejected at validation).
		const outcome = await requester.request(advisoryEndpoint(id));
		if (!isResponse(outcome)) {
			return failedResult(summary, metadata, describeRequestFailure("advisory lookup", outcome));
		}
		const body = parseJsonObject(outcome.body);
		if (typeof body === "string") {
			return failedResult(summary, metadata, body);
		}
		metadata.push(["lookup", "direct GHSA object"], ["withdrawn", body["withdrawn"] === undefined || body["withdrawn"] === null ? "no" : String(body["withdrawn"])]);
		notices.push("advisory content is mutable and can be withdrawn or amended after this read");
		return await renderData(invocation, summary, metadata, body, notices, false, requester, deps);
	}

	// CVE: query as an array search with an explicit reviewed default.
	const type = invocation.type ?? "reviewed";
	metadata.push(["searched_type", type]);
	let page = 1;
	if (invocation.continuation !== undefined) {
		const payload = decodeContinuation(invocation.continuation);
		if (payload === null || payload.op !== "advisory view" || payload.id !== id || payload.type !== type || !continuationAccountMatches(payload.account, invocation.account)) {
			return failedResult(summary, metadata, "continuation does not match this invocation (id, type, or account differ)");
		}
		page = payload.advisories.page;
		if (payload.advisories.done) {
			return renderResult(summary, metadata, "", {
				isError: false,
				notices: ["this CVE search already completed in the earlier invocation"],
			});
		}
		metadata.push(["resumed", true]);
	}

	const query: ReadonlyArray<readonly [string, string | number]> = [
		["cve_id", id],
		["type", type],
		["per_page", PAGE_SIZE],
		["page", page],
	];
	const result = await fetchPagedSource(
		requester,
		(p) => ({ endpoint: cveAdvisoriesEndpoint(id, type, p), query }),
		(body) => {
			// The advisories search returns a JSON array body.
			return Array.isArray(body) ? (body as unknown[]) : "advisories response was not a JSON array";
		},
		{ page, done: false },
	);
	if (result.error !== undefined) {
		return failedResult(summary, metadata, result.error.reason);
	}
	if (result.stopReason !== undefined) {
		metadata.push(["incomplete_reason", result.stopReason]);
		notices.push(`CVE search incomplete: ${result.stopReason}`);
	}
	const done = result.done;
	if (!done) {
		const encoded = encodeContinuation({ v: 1, op: "advisory view", id, type, advisories: { page: result.page, done: false }, ...accountContinuationField(invocation.account) });
		if (encoded.ok) metadata.push(["continuation", encoded.token]);
		else {
			notices.push(`continuation could not be encoded: ${encoded.reason}`);
		}
	}
	if (result.items.length === 0) {
		notices.push(`no advisories found for ${id} with type '${type}': an empty result for this type is not proof of global absence`);
	}
	notices.push("advisory content is mutable and can be withdrawn or amended after this read");
	return await renderData(invocation, summary, metadata, result.items, notices, false, requester, deps);
}

/** Reasons the deadline wrapper returns instead of spawning a child. */
const DEADLINE_BETWEEN_RESPONSES = "shared deadline exceeded between responses";
const DEADLINE_BEFORE_REQUEST = "shared deadline exceeded before request";

/**
 * Wraps a requester so every call is refused once the shared deadline has
 * passed, instead of spawning a child that cannot finish. The three paged
 * operations that check the deadline between responses share this; they used
 * to build the same requester literal each, so every new ApiRequester member
 * had to be added in three places. Nothing else changes: the runner's own
 * interrupted-response errors and the other operations' paging behavior are
 * untouched, and every remaining member delegates.
 */
function deadlineCheckedRequester(requester: ApiRequester, clock: ApiClock): ApiRequester {
	const expired = (): boolean => clock.now() >= requester.deadline();
	return {
		request: async (path) => (expired() ? { kind: "stop", reason: DEADLINE_BETWEEN_RESPONSES } : await requester.request(path)),
		graphql: async (query, variables) =>
			expired() ? { kind: "stop", reason: DEADLINE_BETWEEN_RESPONSES } : await requester.graphql(query, variables),
		plain: async (argv, env) =>
			expired() ? { exitCode: null, stdout: "", stderr: DEADLINE_BEFORE_REQUEST } : await requester.plain(argv, env),
		capturedBytes: () => requester.capturedBytes(),
		budgetExhausted: () => requester.budgetExhausted(),
		deadline: () => requester.deadline(),
		useEnv: (env) => requester.useEnv(env),
	};
}

// ── Operations: PR inline comments and reviews, issue conversation comments ─

/**
 * Shared bounded-pagination handler for the three discussion reads. The
 * operation selects its endpoint, numeric target, target metadata field,
 * summary label, notices, and continuation payload explicitly; nothing here
 * infers the target from a shared field, so an issue read can never route to
 * the PR endpoint.
 */
async function opDiscussionRead(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const op = invocation.op as PrReadOperation | "issue comments";
	const isIssue = op === "issue comments";
	const repo = invocation.repo!;
	const number = isIssue ? invocation.issue! : invocation.pr!;
	const targetField = isIssue ? "issue" : "pr";
	const targetLabel = isIssue ? "issue" : "PR";
	const endpoint = op === "pr comments" ? prCommentsEndpoint : op === "pr reviews" ? prReviewsEndpoint : issueCommentsEndpoint;
	const summary = `gh_read api: ${op} ${repo} ${targetLabel} ${number}`;
	const metadata: Array<[string, string | number | boolean | null]> = [["repo", repo], [targetField, number]];
	// The distinction and mutability notices are initialized before any
	// continuation matching so they survive handler errors, jq-empty/scalar/
	// error output, and display clipping.
	const notices = isIssue
		? [
			"issue comments returns conversation comments for both issues and pull requests; inline PR review comments and replies require the 'pr comments' operation",
			"issue comments are mutable reads, not commit-pinned or transactional snapshots; offset paging may miss or duplicate items, and completion describes the observed traversal, not a historical snapshot",
		]
		: [
			"PR comments/reviews are mutable reads, not commit-pinned or transactional snapshots; completion describes traversal, not historical completeness",
			"REST responses do not provide resolved/outdated review-thread state",
		];
	let page = 1;
	if (invocation.continuation !== undefined) {
		const payload = decodeContinuation(invocation.continuation);
		let matchedPage: number | null = null;
		if (payload !== null && payload.op === op && payload.repo === repo && continuationAccountMatches(payload.account, invocation.account)) {
			if (payload.op === "issue comments") {
				if (payload.issue === number) matchedPage = payload.source.page;
			} else if (payload.pr === number) {
				matchedPage = payload.source.page;
			}
		}
		if (matchedPage === null) {
			return failedResult(summary, metadata, `continuation does not match this invocation (operation, repo, ${targetLabel}, account, or page invariants differ)`, { notices });
		}
		page = matchedPage;
		metadata.push(["resumed", true]);
		notices.push("a resumed result contains only the newly fetched batch, not items returned by earlier invocations");
	}
	// Check the deadline between responses without changing the runner's
	// interrupted-response errors or the other operations' paging behavior.
	const pagedRequester = deadlineCheckedRequester(requester, deps?.clock ?? defaultClock);
	const result = await fetchPagedSource(
		pagedRequester,
		(p) => ({ endpoint: endpoint(repo, number, p), query: [["per_page", PAGE_SIZE], ["page", p]] }),
		(body) => Array.isArray(body) ? body : `${op} response was not a JSON array`,
		{ page, done: false },
	);
	let isError = result.error !== undefined;
	let failureReason = result.error?.reason;
	metadata.push(["source_complete", result.done], ["items_returned", result.items.length], ["pages_fetched", result.pagesFetched]);
	if (result.error !== undefined) metadata.push(["source_error", result.error.reason]);
	if (result.stopReason !== undefined) metadata.push(["incomplete_reason", result.stopReason]);
	if (!result.done) {
		const encoded = isIssue
			? encodeContinuation({ v: 1, op: "issue comments", repo, issue: number, perPage: PAGE_SIZE, source: { page: result.page, done: false }, ...accountContinuationField(invocation.account) })
			: encodeContinuation({ v: 1, op: op as PrReadOperation, repo, pr: number, perPage: PAGE_SIZE, source: { page: result.page, done: false }, ...accountContinuationField(invocation.account) });
		if (encoded.ok) metadata.push(["continuation", encoded.token]);
		else {
			isError = true;
			failureReason ??= `continuation could not be encoded: ${encoded.reason}`;
			notices.push(`continuation could not be encoded: ${encoded.reason}`);
		}
	}
	return await renderData(invocation, summary, metadata, result.items, notices, isError, requester, deps, { failureReason });
}

// ── Operation: issue timeline ──────────────────────────────────────────────

/**
 * Inventory of the distinct `event` values in a fetched timeline batch,
 * computed BEFORE jq so a narrowing filter cannot hide it. Sorted by count
 * descending then name ascending, capped at 12 entries with a `+N more`
 * remainder; null (metadata omitted) when the batch has no event-named
 * string values.
 */
function eventInventory(items: unknown[]): string | null {
	const counts = new Map<string, number>();
	for (const item of items) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const event = (item as Record<string, unknown>)["event"];
		if (typeof event !== "string" || event.length === 0) continue;
		counts.set(event, (counts.get(event) ?? 0) + 1);
	}
	if (counts.size === 0) return null;
	const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
	const shown = sorted.slice(0, 12).map(([name, count]) => `${name}: ${count}`);
	const remaining = sorted.length - shown.length;
	if (remaining > 0) shown.push(`+${remaining} more`);
	return shown.join(", ");
}

/**
 * Conversation-adjacent timeline read for an issue OR a PR number (a PR
 * number reads that PR's timeline through the same issue field). Offset
 * paging over one tool-authored endpoint; the two standing notices are
 * pushed before any continuation matching so they survive handler errors,
 * jq-empty/scalar/error output, and display clipping.
 */
async function opIssueTimeline(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const issue = invocation.issue!;
	const summary = `gh_read api: issue timeline ${repo} issue ${issue}`;
	const metadata: Array<[string, string | number | boolean | null]> = [["repo", repo], ["issue", issue]];
	// Standing notices BEFORE any continuation matching.
	const notices: string[] = [
		"timeline items overlap other reads: 'commented' items repeat comments returned by 'issue comments', 'reviewed' items repeat review bodies from 'pr reviews', and 'committed' items carry commit messages no other operation exposes; on a pull request the review, review-request, and commit events appear only here",
		"the timeline is a mutable read, not a commit-pinned or transactional snapshot; offset paging may miss or duplicate items, and completion describes the observed traversal, not a historical snapshot",
	];
	let page = 1;
	if (invocation.continuation !== undefined) {
		const payload = decodeContinuation(invocation.continuation);
		if (payload === null || payload.op !== "issue timeline" || payload.repo !== repo || payload.issue !== issue || !continuationAccountMatches(payload.account, invocation.account)) {
			return failedResult(summary, metadata, "continuation does not match this invocation (operation, repo, issue, account, or page invariants differ)", { notices });
		}
		page = payload.source.page;
		metadata.push(["resumed", true]);
		notices.push("a resumed result contains only the newly fetched batch, not items returned by earlier invocations");
	}
	// Check the deadline between responses without changing the runner's
	// interrupted-response errors or the other operations' paging behavior.
	const pagedRequester = deadlineCheckedRequester(requester, deps?.clock ?? defaultClock);
	const result = await fetchPagedSource(
		pagedRequester,
		(p) => ({ endpoint: issueTimelineEndpoint(repo, issue, p), query: [["per_page", PAGE_SIZE], ["page", p]] }),
		(body) => Array.isArray(body) ? body : "issue timeline response was not a JSON array",
		{ page, done: false },
	);
	let isError = result.error !== undefined;
	let failureReason = result.error?.reason;
	metadata.push(["source_complete", result.done], ["items_returned", result.items.length], ["pages_fetched", result.pagesFetched]);
	if (result.error !== undefined) metadata.push(["source_error", result.error.reason]);
	if (result.stopReason !== undefined) metadata.push(["incomplete_reason", result.stopReason]);
	// Computed from the fetched batch BEFORE jq, so a narrowing filter cannot
	// suppress the inventory.
	const events = eventInventory(result.items);
	if (events !== null) metadata.push(["events", events]);
	if (!result.done) {
		const encoded = encodeContinuation({ v: 1, op: "issue timeline", repo, issue, perPage: PAGE_SIZE, source: { page: result.page, done: false }, ...accountContinuationField(invocation.account) });
		if (encoded.ok) metadata.push(["continuation", encoded.token]);
		else {
			isError = true;
			failureReason ??= `continuation could not be encoded: ${encoded.reason}`;
			notices.push(`continuation could not be encoded: ${encoded.reason}`);
		}
	}
	return await renderData(invocation, summary, metadata, result.items, notices, isError, requester, deps, {
		clipNotice: "display truncated at 50 KiB; narrow with jq before re-reading, e.g. filter on .event (see the events inventory above)",
		failureReason,
	});
}

// ── Operation: PR review threads (tool-authored GraphQL) ─────────────────

/**
 * One parsed review-thread page. A malformed shape is an error; a well-formed
 * page whose `pageInfo.hasNextPage` is true but whose `endCursor` is missing
 * or unusable is a NON-error incomplete stop: its nodes are still returned,
 * but `cannotContinue` records that the traversal stops there (so no
 * continuation is emitted).
 */
type PrThreadsPage =
	| { kind: "page"; nodes: unknown[]; hasNextPage: boolean; endCursor: string | null; totalCount: number | undefined; url: string | undefined; cannotContinue?: string }
	| { kind: "error"; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Applies the one shape rule to the GraphQL data envelope of one page. */
function parseReviewThreadsPage(raw: unknown): PrThreadsPage {
	if (!isPlainObject(raw)) return { kind: "error", reason: "reviewThreads response was not a JSON object" };
	const data = raw["data"];
	if (!isPlainObject(data)) return { kind: "error", reason: "GraphQL response had no data object" };
	const repository = data["repository"];
	if (!isPlainObject(repository)) return { kind: "error", reason: "GraphQL response had no repository object" };
	const pullRequest = repository["pullRequest"];
	if (!isPlainObject(pullRequest)) return { kind: "error", reason: "GraphQL response had no pullRequest object" };
	const reviewThreads = pullRequest["reviewThreads"];
	if (!isPlainObject(reviewThreads)) return { kind: "error", reason: "GraphQL response had no reviewThreads object" };
	const nodes = reviewThreads["nodes"];
	if (!Array.isArray(nodes)) return { kind: "error", reason: "reviewThreads had no nodes array" };
	const pageInfo = reviewThreads["pageInfo"];
	const hasNextPage = isPlainObject(pageInfo) ? pageInfo["hasNextPage"] : undefined;
	if (typeof hasNextPage !== "boolean") return { kind: "error", reason: "reviewThreads pageInfo had no boolean hasNextPage" };
	const rawTotal = reviewThreads["totalCount"];
	const totalCount = typeof rawTotal === "number" && Number.isFinite(rawTotal) ? rawTotal : undefined;
	const url = typeof pullRequest["url"] === "string" ? sanitizeHeadText(pullRequest["url"]) : undefined;
	if (!hasNextPage) return { kind: "page", nodes: nodes as unknown[], hasNextPage: false, endCursor: null, totalCount, url };
	const endCursor = isPlainObject(pageInfo) ? pageInfo["endCursor"] : undefined;
	if (typeof endCursor !== "string" || !GRAPHQL_CURSOR_RE.test(endCursor)) {
		return {
			kind: "page",
			nodes: nodes as unknown[],
			hasNextPage: true,
			endCursor: null,
			totalCount,
			url,
			cannotContinue: "reviewThreads reported hasNextPage true but no usable endCursor; the traversal cannot continue from this page",
		};
	}
	return { kind: "page", nodes: nodes as unknown[], hasNextPage: true, endCursor, totalCount, url };
}

/** Threads whose comments.totalCount exceeds the returned comments.nodes. */
function countThreadsWithTruncatedComments(nodes: unknown[]): number {
	let count = 0;
	for (const node of nodes) {
		if (!isPlainObject(node)) continue;
		const comments = node["comments"];
		if (!isPlainObject(comments)) continue;
		const total = comments["totalCount"];
		const commentNodes = comments["nodes"];
		if (typeof total === "number" && Number.isSafeInteger(total) && Array.isArray(commentNodes) && total > commentNodes.length) count += 1;
	}
	return count;
}

/**
 * Cursor-paged GraphQL review-thread read. The three standing notices are
 * pushed before any continuation matching so they survive mismatch errors,
 * jq errors, and display clipping. A continuation is emitted whenever the
 * traversal is not done, including on the error path (retrying the failed
 * page), except for the non-continuable incomplete stop above.
 */
async function opPrThreads(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const pr = invocation.pr!;
	const [owner, name] = splitRepo(repo);
	const summary = `gh_read api: pr threads ${repo} PR ${pr}`;
	const metadata: Array<[string, string | number | boolean | null]> = [["repo", repo], ["pr", pr]];
	// Standing notices BEFORE any continuation matching.
	const notices: string[] = [
		"resolved and outdated threads are included with nothing filtered; every reviewThreads node is returned verbatim",
		"threads and comments are mutable reads, not commit-pinned or transactional snapshots; cursor paging can miss or duplicate threads that change between pages, so completion describes the observed traversal",
		"each thread carries at most its first 100 comments, and deeper per-thread comment paging is unsupported in this version; threads_with_truncated_comments counts threads whose comments.totalCount exceeds their returned comments, and comments restart at their first page on resume",
	];
	let cursor: string | null = null;
	if (invocation.continuation !== undefined) {
		const payload = decodeContinuation(invocation.continuation);
		if (payload === null || payload.op !== "pr threads" || payload.repo !== repo || payload.pr !== pr || !continuationAccountMatches(payload.account, invocation.account)) {
			const field =
				payload === null
					? "continuation token"
					: payload.op !== "pr threads"
						? "operation"
						: payload.repo !== repo
							? "repo"
							: payload.pr !== pr
								? "pr"
								: "account";
			return failedResult(summary, metadata, `continuation does not match this invocation (${field} differs)`, { notices });
		}
		cursor = payload.cursor;
		metadata.push(["resumed", true]);
		notices.push("a resumed result contains only the newly fetched threads, not threads returned by earlier invocations");
	}

	// Check the deadline between responses without changing the runner's
	// interrupted-response errors.
	const pagedRequester = deadlineCheckedRequester(requester, deps?.clock ?? defaultClock);

	const nodes: unknown[] = [];
	// Sanitized messages from every page, deduped and capped once at the end
	// (see extractGraphqlMessages) so the 10-line bound is per invocation.
	const graphqlMessages: string[] = [];
	let pagesFetched = 0;
	let done = false;
	let error: string | undefined;
	let stopReason: string | undefined;
	let nonContinuable = false;
	let continuationCursor: string | null = cursor;
	let threadsTotal: number | undefined;
	let prUrl: string | undefined;
	let threadsWithTruncatedComments = 0;

	while (pagesFetched < MAX_PAGES_PER_SOURCE) {
		if (pagedRequester.budgetExhausted()) {
			stopReason = `captured-output budget of ${API_STDOUT_BUDGET} bytes exhausted between responses`;
			break;
		}
		const requestCursor = cursor;
		const variables: Array<readonly [string, string | number]> = [["owner", owner], ["repo", name], ["pr", pr]];
		if (cursor !== null) variables.push(["cursor", cursor]);
		const outcome = await pagedRequester.graphql(REVIEW_THREADS_QUERY, variables);
		if (isGhApiStop(outcome)) {
			stopReason = outcome.reason;
			break;
		}
		if (isGhApiError(outcome)) {
			error = describeRequestFailure("GraphQL review-thread read", outcome);
			continuationCursor = requestCursor;
			break;
		}
		pagesFetched += 1;
		let parsedBody: unknown;
		try {
			parsedBody = JSON.parse(outcome.body) as unknown;
		} catch {
			error = "reviewThreads response body was not valid JSON";
			continuationCursor = requestCursor;
			break;
		}
		// Append messages before the shape check so a shape error still shows
		// the GraphQL cause.
		graphqlMessages.push(...extractGraphqlMessages(parsedBody));
		const page = parseReviewThreadsPage(parsedBody);
		if (page.kind === "error") {
			error = page.reason;
			continuationCursor = requestCursor;
			break;
		}
		nodes.push(...page.nodes);
		if (page.totalCount !== undefined) threadsTotal = page.totalCount;
		if (page.url !== undefined) prUrl = page.url;
		threadsWithTruncatedComments += countThreadsWithTruncatedComments(page.nodes);
		if (page.cannotContinue !== undefined) {
			stopReason = page.cannotContinue;
			nonContinuable = true;
			break;
		}
		if (!page.hasNextPage || page.endCursor === null) {
			done = true;
			break;
		}
		cursor = page.endCursor;
		continuationCursor = page.endCursor;
	}
	if (!done && error === undefined && stopReason === undefined) {
		stopReason = `page limit reached (${MAX_PAGES_PER_SOURCE} pages x ${PAGE_SIZE} threads per invocation)`;
	}

	if (prUrl !== undefined) metadata.push(["pr_url", prUrl]);
	if (threadsTotal !== undefined) metadata.push(["threads_total", threadsTotal]);
	metadata.push(
		["source_complete", done],
		["threads_returned", nodes.length],
		["pages_fetched", pagesFetched],
		["threads_with_truncated_comments", threadsWithTruncatedComments],
	);
	let isError = error !== undefined;
	let failureReason = error;
	if (error !== undefined) metadata.push(["source_error", error]);
	if (stopReason !== undefined) metadata.push(["incomplete_reason", stopReason]);
	if (!done && !nonContinuable) {
		const encoded = encodeContinuation({ v: 1, op: "pr threads", repo, pr, first: PAGE_SIZE, cursor: continuationCursor, ...accountContinuationField(invocation.account) });
		if (encoded.ok) metadata.push(["continuation", encoded.token]);
		else {
			isError = true;
			failureReason ??= `continuation could not be encoded: ${encoded.reason}`;
			notices.push(`continuation could not be encoded: ${encoded.reason}`);
		}
	}
	notices.push(...boundGraphqlMessages(graphqlMessages));
	return await renderData(invocation, summary, metadata, nodes, notices, isError, requester, deps, { failureReason });
}

// ── Operation: check-run annotations ──────────────────────────────────────

async function opCheckAnnotations(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const checkRunId = invocation.checkRunId!;
	const summary = `gh_read api: check annotations ${repo}`;
	const metadata: Array<[string, string | number | boolean | null]> = [["repo", repo], ["check_run_id", checkRunId]];

	// Exactly one tool-authored GET; 404/403 outcomes pass through verbatim.
	const outcome = await requester.request(annotationsEndpoint(repo, checkRunId));
	if (!isResponse(outcome)) {
		return failedResult(summary, metadata, describeRequestFailure("annotations read", outcome));
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(outcome.body) as unknown;
	} catch {
		return failedResult(summary, metadata, "check annotations response was not valid JSON");
	}
	if (!Array.isArray(parsed)) {
		return failedResult(summary, metadata, "check annotations response was not a JSON array");
	}
	// Incompleteness is computed from the ORIGINAL response array BEFORE jq,
	// then carried through renderData, whose jq path preserves notices (and
	// renderResult renders them in the metadata head, which is always
	// complete even when the data block is display-truncated).
	const notices: string[] = [];
	if (parsed.length === PAGE_SIZE) {
		notices.push("only the first page was fetched; the listing may be incomplete");
	}
	return await renderData(invocation, summary, metadata, parsed, notices, false, requester, deps);
}

// ── Operation: repository metadata ────────────────────────────────────────

/**
 * One tool-authored GET of the flat REST repository object: no ref
 * resolution, no pagination, no Link parsing, no continuation, exactly ONE
 * request ever. The response passes through verbatim (viewer-specific
 * .permissions included and labeled in metadata, never rewritten).
 */
async function opRepoMetadata(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const summary = `gh_read api: repo metadata ${repo}`;
	const metadata: Array<[string, string | number | boolean | null]> = [
		["repo", repo],
		["endpoint", "repos (single object; no pagination)"],
		["viewer_specific", "permissions reflect the authenticated token"],
	];

	const outcome = await requester.request(`repos/${splitRepo(repo)[0]}/${splitRepo(repo)[1]}`);
	if (!isResponse(outcome)) {
		return failedResult(summary, metadata, describeRequestFailure("metadata read", outcome));
	}
	const body = parseJsonObject(outcome.body);
	if (typeof body === "string") {
		return failedResult(summary, metadata, body);
	}
	return await renderData(invocation, summary, metadata, body, [], false, requester, deps);
}

// ── Operation: organization team ──────────────────────────────────────────

/**
 * One tool-authored GET of one organization team object: no pagination, no
 * Link parsing, no continuation, exactly ONE request ever. The response
 * passes through verbatim. A 404 is an ordinary error result covering both a
 * nonexistent team and a team the active token cannot see; there is no
 * not-found-as-data path and no body sniffing.
 */
async function opOrgTeam(invocation: ValidApiInvocation, requester: ApiRequester, deps?: ApiOperationDeps): Promise<ApiToolResult> {
	const org = invocation.org!;
	const slug = invocation.slug!;
	const summary = `gh_read api: org team ${org}/${slug}`;
	const metadata: Array<[string, string | number | boolean | null]> = [
		["org", org],
		["slug", slug],
		["endpoint", `orgs/${org}/teams/${slug} (single object; no pagination)`],
	];

	const outcome = await requester.request(teamEndpoint(org, slug));
	if (!isResponse(outcome)) {
		return failedResult(summary, metadata, describeRequestFailure("org team read", outcome));
	}
	const body = parseJsonObject(outcome.body);
	if (typeof body === "string") {
		return failedResult(summary, metadata, body);
	}
	return await renderData(invocation, summary, metadata, body, [], false, requester, deps);
}

// ── Operation: pr batch ──────────────────────────────────────────────────────

/** gh's own wording for a `--json` field name its decoder does not know. */
const PR_BATCH_UNKNOWN_FIELD_RE = /unknown JSON field/i;

/**
 * Removes a resolved account token from externally sourced text before it is
 * rendered. The token is injected only into the child environment; this is
 * the last guard against a child echoing it into stderr.
 */
function scrubSecret(text: string, secret: string | undefined): string {
	if (secret === undefined || secret.length === 0) return text;
	return text.split(secret).join("[redacted]");
}

/** Bound on a gh diagnostic folded into a failure reason, so it cannot dominate the head. */
const ACCOUNT_DIAGNOSTIC_MAX_CHARS = 512;

/** Token shapes gh prints in its own output, redacted here by shape. */
const TOKEN_SHAPE_RE = /(?:gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;

/** Environment variables this process may hold a token in. */
const TOKEN_ENV_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

/**
 * gh's stderr for one resolution child, trimmed, scrubbed, and bounded; a
 * placeholder when empty. Resolution failed, so there is no resolved token for
 * `hideAccountToken` to match: token shapes gh prints and any token this
 * process's own environment holds are redacted here instead. Redaction runs
 * before the trim and the bound, so a token cannot survive as a truncated
 * remnant that no longer matches.
 */
function accountDiagnostic(stderr: string): string {
	let text = stderr.replace(TOKEN_SHAPE_RE, "[redacted]");
	for (const name of TOKEN_ENV_VARS) text = scrubSecret(text, process.env[name]);
	text = text.trim();
	if (text.length === 0) return "no diagnostic";
	if (text.length <= ACCOUNT_DIAGNOSTIC_MAX_CHARS) return text;
	return `${text.slice(0, ACCOUNT_DIAGNOSTIC_MAX_CHARS)}... (diagnostic truncated)`;
}

/** One github.com host entry from `gh auth status --json hosts`. */
interface GithubHostEntry {
	login: string;
	/** gh's per-entry state; "error" marks an unusable credential. */
	state: string | undefined;
}

/**
 * The github.com host entries `gh auth status --json hosts` reports, in gh's
 * own order, each carrying its login and gh's per-entry state. gh's JSON mode
 * exits 0 even when logged out, so an empty or malformed hosts map is "no
 * entries" rather than a child failure. An entry gh marks `state: "error"` is
 * returned like any other and callers decide whether it counts as
 * authenticated. A valid environment token appears with its `login` filled and
 * `tokenSource` GH_TOKEN or GITHUB_TOKEN (verified on gh 2.104.0), while an
 * unusable one has an empty `login` and is skipped here. A nonempty login from
 * an environment token can therefore pass membership for an account gh's
 * credential store does not hold, and the following token resolution then
 * fails with gh's diagnostic.
 */
function parseGithubLogins(stdout: string): GithubHostEntry[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return [];
	}
	if (!isPlainObject(parsed)) return [];
	const hosts = parsed["hosts"];
	if (!isPlainObject(hosts)) return [];
	const entries = hosts["github.com"];
	if (!Array.isArray(entries)) return [];
	const found: GithubHostEntry[] = [];
	for (const entry of entries) {
		if (!isPlainObject(entry)) continue;
		const login = entry["login"];
		if (typeof login !== "string" || login.length === 0) continue;
		const state = entry["state"];
		found.push({ login, state: typeof state === "string" ? state : undefined });
	}
	return found;
}

/**
 * The configured github.com login matching a caller-supplied `account`, or
 * null. Comparison is case-insensitive because GitHub logins are, while the
 * lookup the value feeds (`gh auth token --user`) is case-sensitive on gh
 * 2.104.0; gh's own canonical spelling is what gets returned and used.
 */
function canonicalAccountLogin(stdout: string, account: string): string | null {
	const wanted = account.toLowerCase();
	return parseGithubLogins(stdout).find((entry) => entry.login.toLowerCase() === wanted)?.login ?? null;
}

/**
 * Resolves the `account` parameter to that account's token through gh's own
 * credential store: membership is decided by gh's host list, then gh resolves
 * the token for the canonical login it reported. Both children run with the
 * requester's unmodified environment: verified on gh 2.104.0 that
 * `gh auth token --user` reads hosts.yml even when GH_TOKEN or GITHUB_TOKEN is
 * set, so no environment stripping is needed. The token is returned to the
 * caller only and never rendered; `hideAccountToken` removes it from the
 * result if a child echoes it.
 */
async function resolveAccountToken(
	requester: ApiRequester,
	account: string,
): Promise<{ ok: true; login: string; token: string } | { ok: false; reason: string }> {
	const status = await requester.plain(["auth", "status", "--json", "hosts"]);
	if (status.exitCode !== 0) {
		return { ok: false, reason: `gh auth status failed for account '${account}': ${accountDiagnostic(status.stderr)}` };
	}
	const login = canonicalAccountLogin(status.stdout, account);
	if (login === null) {
		const known = parseGithubLogins(status.stdout).filter((entry) => entry.state !== "error").map((entry) => entry.login);
		return { ok: false, reason: `account '${account}' is not an authenticated github.com login (authenticated: ${known.length > 0 ? known.join(", ") : "none"})` };
	}
	const attempt = await requester.plain(["auth", "token", "--user", login]);
	if (attempt.exitCode !== 0 || attempt.stdout.trim().length === 0) {
		return { ok: false, reason: `could not resolve a token for account '${login}': ${accountDiagnostic(attempt.stderr)}` };
	}
	return { ok: true, login, token: attempt.stdout.trim() };
}

/** Splits an already-validated `OWNER/REPO#N` target into repo and number. */
function splitBatchTarget(target: string): { repo: string; number: string } {
	const at = target.lastIndexOf("#");
	return { repo: target.slice(0, at), number: target.slice(at + 1) };
}

/**
 * Reads N pull requests across repositories in one call: one plain
 * `gh pr view --json <fields> -R <repo> <n>` child per target, sequentially,
 * sharing the deadline, captured-output budget, and stderr cap. Each target
 * yields one envelope in input order; a failed target never fails the call.
 * There is no completeness field and no continuation: gh owns its own list
 * caps (for example the silent 100-file cap behind `files`). `accountLogin` is
 * the canonical login the caller's `account` was resolved to, so the metadata
 * head reports the account the read was actually made with.
 */
async function opPrBatch(
	invocation: ValidApiInvocation,
	requester: ApiRequester,
	deps?: ApiOperationDeps,
	accountLogin?: string,
): Promise<ApiToolResult> {
	const targets = invocation.targets ?? [];
	const fields = invocation.fields ?? [];
	const summary = "gh_read api: pr batch";
	const metadata: Array<[string, string | number | boolean | null]> = [
		["targets", targets.length],
		["account", accountLogin ?? "(active)"],
	];

	const envelopes: Array<Record<string, unknown>> = [];
	let succeeded = 0;
	for (let index = 0; index < targets.length; index += 1) {
		const target = targets[index]!;
		const { repo, number } = splitBatchTarget(target);
		const attempt = await requester.plain(["pr", "view", "--json", fields.join(","), "-R", repo, number]);
		if (attempt.exitCode === 0) {
			let data: unknown;
			try {
				data = JSON.parse(attempt.stdout);
			} catch {
				envelopes.push({ target, ok: false, error: { exitCode: null, message: "gh pr view did not return JSON" } });
				continue;
			}
			envelopes.push({ target, ok: true, data });
			succeeded += 1;
			continue;
		}
		const message = attempt.stderr.length > 0 ? attempt.stderr : "gh exited without a message";
		envelopes.push({ target, ok: false, error: { exitCode: attempt.exitCode, message } });
		if (PR_BATCH_UNKNOWN_FIELD_RE.test(message)) {
			for (const remaining of targets.slice(index + 1)) {
				envelopes.push({
					target: remaining,
					ok: false,
					error: { exitCode: null, message: "not attempted: an earlier target failed with an unknown --json field" },
				});
			}
			break;
		}
	}
	const failed = envelopes.length - succeeded;
	const failuresLine = `${failed} of ${targets.length} targets failed`;
	if (failed > 0) metadata.push(["failures", failuresLine]);
	return await renderData(invocation, summary, metadata, envelopes, [], succeeded === 0, requester, deps, {
		failureReason: succeeded === 0 && failed > 0 ? failuresLine : undefined,
	});
}

// ── Entry point ──────────────────────────────────────────────────────────────

export async function runApiOperation(
	invocation: ValidApiInvocation,
	cwd: string,
	signal: AbortSignal | undefined,
	deps?: ApiOperationDeps,
): Promise<ApiToolResult> {
	const clock = deps?.clock ?? defaultClock;
	const requester = deps?.requester ?? new GhApiRunner({ cwd, clock, signal });
	if (invocation.account === undefined) return await dispatchOperation(invocation, requester, deps);
	// The account is resolved before the operation runs. Resolution shares this
	// requester: its 30 s deadline and the captured-output budget cover the
	// `gh auth status --json hosts` child (itself an API call) and the
	// `gh auth token --user` child, so an unknown login still fails before any
	// operation child spawns. Every child the operation spawns then carries
	// that account's token.
	const resolved = await resolveAccountToken(requester, invocation.account);
	if (!resolved.ok) {
		// No token was resolved on this path, so the refusal is gh's own
		// diagnostic: `accountDiagnostic` redacts token shapes and any token this
		// process's environment holds, because there is no resolved token for
		// `hideAccountToken` to match. The caller's account is shape-validated and
		// non-secret. The resolved-token scrub runs on the success path below,
		// where the tool itself injected a token into the child environment.
		const summary = `gh_read api: ${invocation.op}`;
		return failedResult(summary, [["operation", invocation.op], ["account", invocation.account]], resolved.reason);
	}
	const result = await dispatchOperation(invocation, requester.useEnv({ GH_TOKEN: resolved.token }), deps, resolved.login);
	return hideAccountToken(result, resolved.token, resolved.login);
}

/**
 * The last guard before rendering: no externally sourced text may echo the
 * token the tool injected into the child environment, and the result reports
 * the canonical login it actually used. The token value itself never enters
 * the result. `details` is flat by construction (`renderResult` builds a
 * scalar map and this adds the one `account` string), so this top-level string
 * walk covers every value; there is no nested structure to descend into. The
 * call row's `[account]` tag is rendered from the raw tool-call arguments
 * before this result exists, so it shows the caller's spelling, not this
 * canonical login.
 */
function hideAccountToken(result: ApiToolResult, token: string, login: string): ApiToolResult {
	const details: Record<string, unknown> = { ...result.details };
	for (const [key, value] of Object.entries(details)) {
		if (typeof value === "string") details[key] = scrubSecret(value, token);
	}
	details["account"] = login;
	return {
		...result,
		content: [{ type: "text", text: scrubSecret(result.content[0].text, token) }],
		details,
	};
}

async function opJobLogs(invocation: ValidApiInvocation, requester: ApiRequester): Promise<ApiToolResult> {
	const repo = invocation.repo!;
	const jobId = invocation.jobId!;
	const summary = `gh_read api: job logs ${repo} ${jobId}`;
	const standing = "one job's raw log with runner timestamps; unlike run view --log, lines carry no job or step name prefixes";
	const outcome = await requester.request(jobLogsEndpoint(repo, jobId), { retention: "window" });
	const win = outcome.kind === "stop" ? undefined : outcome.window;
	const httpStatus = outcome.kind === "stop" ? null : (outcome.httpStatus ?? null);
	const metadata: Array<[string, string | number | boolean | null]> = [
		["repo", repo],
		["job_id", jobId],
		["http_status", httpStatus],
		["body_bytes", win?.bodyBytes ?? null],
		["retained_bytes", win?.retainedBytes ?? null],
		["omitted_bytes", win?.omittedBytes ?? null],
		["windowed", win?.windowed ?? null],
	];
	if (outcome.kind !== "response") {
		const reason = describeRequestFailure("job logs read", outcome);
		return renderLogResult(summary, metadata, win?.text ?? "", {
			isError: true,
			notices: [standing, reason],
			failureReason: reason,
		});
	}
	const notices = [standing];
	if ((win?.bodyBytes ?? outcome.bodyBytes) === 0) notices.push("no log output for this job");
	return renderLogResult(summary, metadata, win?.text ?? outcome.body, {
		isError: false,
		notices,
	});
}

async function dispatchOperation(
	invocation: ValidApiInvocation,
	requester: ApiRequester,
	deps?: ApiOperationDeps,
	accountLogin?: string,
): Promise<ApiToolResult> {
	switch (invocation.op) {
		case "repo contents":
			return await opRepoContents(invocation, requester, deps);
		case "repo tree":
			return await opRepoTree(invocation, requester, deps);
		case "commit checks":
			return await opCommitChecks(invocation, requester, deps);
		case "advisory view":
			return await opAdvisoryView(invocation, requester, deps);
		case "check annotations":
			return await opCheckAnnotations(invocation, requester, deps);
		case "repo metadata":
			return await opRepoMetadata(invocation, requester, deps);
		case "pr comments":
		case "pr reviews":
		case "issue comments":
			return await opDiscussionRead(invocation, requester, deps);
		case "issue timeline":
			return await opIssueTimeline(invocation, requester, deps);
		case "pr threads":
			return await opPrThreads(invocation, requester, deps);
		case "org team":
			return await opOrgTeam(invocation, requester, deps);
		case "pr batch":
			return await opPrBatch(invocation, requester, deps, accountLogin);
		case "job logs":
			return await opJobLogs(invocation, requester);
	}
}
