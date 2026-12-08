// Tests for gh-read API operation orchestration (extensions/gh-read/api.ts).
// Network-free: the requester seam is stubbed with scripted GitHub-shaped
// responses, so no gh child or network is involved. Real-jq filtering has
// its own suite (tests/gh-read-jq.test.mts); jq here uses the injected seam.
//
// Design: docs/gh-read-design.md ("GitHub API operations").
//
// Run: node --test tests/gh-read-api.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { GhApiRunner, setApiSpawnOverride } from "../extensions/gh-read/api-spawn.ts";

import {
	API_DISPLAY_CAP,
	MAX_PAGES_PER_SOURCE,
	PAGE_SIZE,
	REVIEW_THREADS_QUERY,
	type ApiOperationDeps,
	type ApiToolResult,
	runApiOperation,
} from "../extensions/gh-read/api.ts";
import type { ApiRequestOptions, ApiRequester, ApiRequestOutcome, BodyWindow, GhApiResponse, GhPlainResult } from "../extensions/gh-read/api-spawn.ts";
import { validateToolParams } from "../extensions/gh-read/validate.ts";

// ── Harness ──────────────────────────────────────────────────────────────────

function response(body: string, headers = ""): Extract<ApiRequestOutcome, { kind: "response" }> {
	return {
		kind: "response",
		httpStatus: 200,
		headers: `HTTP/1.1 200 OK\r\n${headers}\r\n`,
		body,
		bodyBytes: Buffer.byteLength(body, "utf8"),
	} satisfies GhApiResponse;
}

function logResponse(text: string, window: BodyWindow): Extract<ApiRequestOutcome, { kind: "response" }> {
	return {
		kind: "response",
		httpStatus: 200,
		headers: "HTTP/1.1 200 OK\r\n\r\n",
		body: text,
		bodyBytes: window.bodyBytes,
		window,
	} satisfies GhApiResponse;
}

function error(reason: string, httpStatus?: number): ApiRequestOutcome {
	return { kind: "error", reason, ...(httpStatus !== undefined ? { httpStatus } : {}), interrupted: httpStatus !== undefined };
}

interface ScriptedRequester extends ApiRequester {
	requests: string[];
	requestOptions: Array<ApiRequestOptions | undefined>;
	/** Separate record so every REST test also proves it makes no GraphQL call. */
	graphqlCalls: Array<{ query: string; variables: Array<readonly [string, string | number]> }>;
	/** Plain-child calls, in order, with the env override each one received. */
	plainCalls: Array<{ argv: readonly string[]; env: Record<string, string | undefined> }>;
	plainScript: Array<(argv: readonly string[]) => GhPlainResult>;
	script: Array<(pathAndQuery: string) => ApiRequestOutcome>;
	/**
	 * Env attached through `useEnv`, merged into every plain call after it: the
	 * runner applies the same overrides to its REST and GraphQL children.
	 */
	attachedEnv: Record<string, string | undefined>;
}

function requester(script: Array<(pathAndQuery: string) => ApiRequestOutcome>): ScriptedRequester {
	const self: ScriptedRequester = {
		requests: [],
		requestOptions: [],
		graphqlCalls: [],
		plainCalls: [],
		plainScript: [],
		script,
		attachedEnv: {},
		async request(pathAndQuery: string, options?: ApiRequestOptions) {
			self.requests.push(pathAndQuery);
			self.requestOptions.push(options);
			const next = self.script.shift();
			if (next === undefined) throw new Error(`unexpected request: ${pathAndQuery}`);
			return next(pathAndQuery);
		},
		async graphql(query, variables) {
			self.graphqlCalls.push({ query, variables: variables.map((pair) => [pair[0], pair[1]] as const) });
			const next = self.script.shift();
			if (next === undefined) throw new Error(`unexpected graphql call: ${query.slice(0, 40)}`);
			const cursor = variables.find(([name]) => name === "cursor");
			return next(cursor !== undefined ? String(cursor[1]) : "");
		},
		async plain(argv, env) {
			self.plainCalls.push({ argv: [...argv], env: { ...self.attachedEnv, ...(env ?? {}) } });
			const next = self.plainScript.shift();
			if (next === undefined) throw new Error(`unexpected plain call: ${argv.join(" ")}`);
			return next([...argv]);
		},
		useEnv(env) {
			self.attachedEnv = { ...self.attachedEnv, ...env };
			return self;
		},
		capturedBytes: () => 0,
		budgetExhausted: () => false,
		deadline: () => Date.now() + 30_000,
	};
	return self;
}

function jsonScript(entries: Array<[string, unknown]>, headers = ""): ScriptedRequester {
	return requester(entries.map(([, value]) => () => response(JSON.stringify(value), headers)));
}

async function run(params: Record<string, unknown>, apiRequester: ApiRequester, deps?: Omit<ApiOperationDeps, "requester">): Promise<ApiToolResult> {
	const checked = validateToolParams(params);
	if (!checked.ok || checked.kind !== "api") throw new Error(`unexpected validation outcome: ${JSON.stringify(checked)}`);
	const result = await runApiOperation(checked.api, "/repo", undefined, { requester: apiRequester, ...deps });
	// Invariant, checked here rather than per test so that every scripted failure
	// has to satisfy it: a failed API result carries a nonempty prefix-free
	// reason for compact result rows (the row title already names the tool), and
	// a successful one carries none.
	const reason = result.details["failureReason"];
	if (result.isError === true) {
		assert.equal(typeof reason, "string", `failed API result without a failureReason: ${JSON.stringify(result.details)}`);
		assert.ok((reason as string).trim().length > 0, "failureReason must be nonempty");
		assert.ok(!(reason as string).startsWith("gh_read"), `failureReason must be prefix-free: ${reason}`);
	} else {
		assert.equal(reason, undefined, `successful API result carries a failureReason: ${String(reason)}`);
	}
	return result;
}

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

function linkHeader(nextPage: number, endpoint: string, query: string): string {
	return `Link: <https://api.github.com/${endpoint}?${query}&page=${nextPage}>; rel="next"\r\n`;
}

/**
 * Canonical next-link form: GitHub serves some paged repo-scoped collections
 * from /repositories/<numeric-id>/<tail> instead of /repos/{owner}/{repo}/...
 * The id is never read or verified, so the tests build the canonical path from
 * the captured id and tail while keeping the tool-owned query.
 */
function canonicalLinkHeader(nextPage: number, repoId: string, tail: string, query: string): string {
	return `Link: <https://api.github.com/repositories/${repoId}/${tail}?${query}&page=${nextPage}>; rel="next"\r\n`;
}

// ── Captured Link headers (verbatim) ─────────────────────────────────────────
// Captured 2026-11-02 with gh 2.103.3 against api.github.com using
// `curl -s -D - -o /dev/null <url>` for the raw headers (gh api --include is
// not in this session's host allow rules). Source requests and the canonical
// targets GitHub returned:
//   issues comments     repos/DataDog/dd-trace-dotnet/issues/3744/comments?per_page=100&page=1
//   pulls comments      repos/DataDog/dd-trace-dotnet/pulls/3744/comments?per_page=100&page=1
//   pulls reviews       repos/DataDog/dd-trace-dotnet/pulls/9397/reviews?per_page=1&page=1
//   timeline            repos/DataDog/dd-trace-dotnet/issues/3744/timeline?per_page=100&page=1
//   commits check-runs  repos/DataDog/dd-trace-js/commits/1b569333e5792aec156de3149f3ca344810e58b2/check-runs?filter=latest&per_page=100&page=1
//   commit status       repos/DataDog/dd-trace-dotnet/commits/338ed6edbe86a70fb9c944244c932f1653b18365/status?per_page=1&page=1
// The commit-status capture is the one that shows the differing tail: the
// legacy commits/<sha>/status source is served from status/<sha>.
// pullReviews was captured at per_page=1 because no public target with more
// than 100 reviews was found; its canonical path and id come from the capture
// and the accepted query is the tool's per_page=100.
const CAPTURED_LINKS = {
	issueComments: `link: <https://api.github.com/repositories/101895131/issues/3744/comments?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/101895131/issues/3744/comments?per_page=100&page=2>; rel="last"`,
	pullComments: `link: <https://api.github.com/repositories/101895131/pulls/3744/comments?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/101895131/pulls/3744/comments?per_page=100&page=2>; rel="last"`,
	pullReviews: `link: <https://api.github.com/repositories/101895131/pulls/9397/reviews?per_page=1&page=2>; rel="next", <https://api.github.com/repositories/101895131/pulls/9397/reviews?per_page=1&page=15>; rel="last"`,
	timeline: `link: <https://api.github.com/repositories/101895131/issues/3744/timeline?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/101895131/issues/3744/timeline?per_page=100&page=4>; rel="last"`,
	checkRuns: `link: <https://api.github.com/repositories/117877090/commits/1b569333e5792aec156de3149f3ca344810e58b2/check-runs?filter=latest&per_page=100&page=2>; rel="next", <https://api.github.com/repositories/117877090/commits/1b569333e5792aec156de3149f3ca344810e58b2/check-runs?filter=latest&per_page=100&page=7>; rel="last"`,
	commitStatus: `link: <https://api.github.com/repositories/101895131/status/338ed6edbe86a70fb9c944244c932f1653b18365?per_page=1&page=2>; rel="next", <https://api.github.com/repositories/101895131/status/338ed6edbe86a70fb9c944244c932f1653b18365?per_page=1&page=132>; rel="last"`,
} as const;

/** Commit whose check-runs Link header was captured at per_page=100. */
const CHECK_RUNS_CAPTURED_SHA = "1b569333e5792aec156de3149f3ca344810e58b2";
/** Commit whose combined-status Link header was captured (tail status/<sha>). */
const STATUS_CAPTURED_SHA = "338ed6edbe86a70fb9c944244c932f1653b18365";

/** Asserts a captured Link header's canonical target path is exactly this one. */
function assertCanonicalCapture(capture: string, pathname: string): void {
	const match = /<(https:\/\/api\.github\.com\/[^>]+)>/.exec(capture);
	assert.ok(match, `no URL in captured Link header: ${capture}`);
	const parsed = new URL(match[1]!);
	assert.equal(parsed.origin, "https://api.github.com");
	assert.equal(parsed.pathname, pathname);
}

for (const subcommand of ["pr comments", "pr reviews"] as const) {
	const endpoint = `repos/OWNER/REPO/pulls/123/${subcommand.split(" ")[1]}`;
	const params = { subcommand, repo: "OWNER/REPO", pr: 123 };
	test(`${subcommand}: empty and verbatim arrays without ref resolution`, async () => {
		for (const data of [[], [{ id: 42, body: "review", state: "CHANGES_REQUESTED", in_reply_to_id: 12, unknown: { nested: [1, null] } }]]) {
			const api = requester([() => response(JSON.stringify(data))]);
			const result = await run(params, api);
			assert.equal(result.isError, undefined);
			assert.deepEqual(api.requests, [`${endpoint}?per_page=100&page=1`]);
			assert.ok(result.content[0].text.endsWith(JSON.stringify(data)));
			assert.equal(result.details.source_complete, true);
			assert.equal(result.details.items_returned, data.length);
		}
	});
	test(`${subcommand}: sequential pages preserve order and duplicates`, async () => {
		const item = { id: 1, in_reply_to_id: 7, nested: { extra: true } };
		const api = requester([
			() => response(JSON.stringify([item]), linkHeader(2, endpoint, "per_page=100")),
			() => response(JSON.stringify([item])),
		]);
		const result = await run(params, api);
		assert.deepEqual(api.requests, [1, 2].map(page => `${endpoint}?per_page=100&page=${page}`));
		assert.ok(result.content[0].text.endsWith(JSON.stringify([item, item])));
		assert.equal(result.details.pages_fetched, 2);
	});
}

for (const subcommand of ["pr comments", "pr reviews"] as const) {
	const params = { subcommand, repo: "OWNER/REPO", pr: 123 };
	const endpoint = `repos/OWNER/REPO/pulls/123/${subcommand.split(" ")[1]}`;
	const token = (overrides: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ v: 1, op: subcommand, repo: params.repo, pr: params.pr, perPage: PAGE_SIZE, source: { page: 11, done: false }, ...overrides })).toString("base64url");
	const data = (result: ApiToolResult) => JSON.parse(result.content[0].text.split("\ndata:\n")[1]!);
	const position = (result: ApiToolResult) => JSON.parse(Buffer.from(result.details.continuation as string, "base64url").toString("utf8"));

	test(`${subcommand}: ten-page bound and independent continuation, newly fetched batch only`, async () => {
		const api = requester(Array.from({ length: MAX_PAGES_PER_SOURCE }, (_, i) => () => response(JSON.stringify([{ id: i + 1 }]), linkHeader(i + 2, endpoint, "per_page=100"))));
		const first = await run(params, api);
		assert.equal(first.isError, undefined);
		assert.equal(first.details.source_complete, false);
		assert.equal(first.details.pages_fetched, 10);
		assert.equal(first.details.items_returned, 10);
		assert.match(first.details.incomplete_reason as string, /page limit/);
		assert.equal(position(first).source.page, 11);
		assert.equal(position(first).op, subcommand);
		assert.equal(first.content[0].text.match(/^continuation:/gm)?.length, 1);
		const next = requester([() => response('[{"id":11}]')]);
		const resumed = await run({ ...params, continuation: first.details.continuation }, next);
		assert.deepEqual(next.requests, [`${endpoint}?per_page=100&page=11`]);
		assert.deepEqual(data(resumed), [{ id: 11 }]);
		assert.equal(resumed.details.resumed, true);
		assert.equal(resumed.details.source_complete, true);
		assert.equal(resumed.details.continuation, undefined);
		assert.match(resumed.content[0].text, /only the newly fetched batch/);
	});

	test(`${subcommand}: invalid token target and page invariants reject before any request`, async () => {
		const variants = [
			{ op: subcommand === "pr comments" ? "pr reviews" : "pr comments" },
			{ repo: "other/repo" }, { pr: 124 }, { pr: "123" }, { pr: 0 },
			{ perPage: 99 }, { perPage: "100" }, { source: null }, { source: [] }, { source: {} },
			...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null, true].map(page => ({ source: { page, done: false } })),
			{ source: { page: 2, done: true } }, { source: { page: 2, done: "false" } },
		];
		for (const variant of variants) {
			const api = requester([]);
			const result = await run({ ...params, continuation: token(variant) }, api);
			assert.equal(result.isError, true, JSON.stringify(variant));
			assert.equal(api.requests.length, 0);
		}
	});

	test(`${subcommand}: unsafe next links never requested and accepted items survive`, async () => {
		for (const url of [
			`https://evil.example/${endpoint}?per_page=100&page=2`,
			`https://api.github.com/${endpoint.replace("123", "124")}?per_page=100&page=2`,
			`https://api.github.com/${endpoint}/extra?per_page=100&page=2`,
			`https://api.github.com/${endpoint}?per_page=50&page=2`,
			`https://api.github.com/${endpoint}?page=2`,
			`https://api.github.com/${endpoint}?per_page=100&page=2&extra=1`,
			...[1, 3].map(page => `https://api.github.com/${endpoint}?per_page=100&page=${page}`),
		]) {
			const api = requester([() => response('[{"id":1}]', `Link: <${url}>; rel="next"\r\n`)]);
			const result = await run(params, api);
			assert.equal(result.isError, true, url);
			assert.equal(api.requests.length, 1);
			assert.equal(api.requests[0], `${endpoint}?per_page=100&page=1`);
			assert.deepEqual(data(result), [{ id: 1 }]);
			assert.equal(position(result).source.page, 2);
			assert.match(result.details.source_error as string, /next-link validation failed/);
		}
	});

	test(`${subcommand}: exactly 100 without next Link is complete; display clipping is separate`, async () => {
		for (const items of [Array.from({ length: 100 }, (_, id) => ({ id })), [{ body: "界🙂".repeat(API_DISPLAY_CAP) }]]) {
			const result = await run(params, requester([() => response(JSON.stringify(items))]));
			assert.equal(result.isError, undefined);
			assert.equal(result.details.source_complete, true);
			assert.equal(result.details.items_returned, items.length);
			assert.equal(result.details.continuation, undefined);
			assert.ok(Buffer.byteLength(result.content[0].text, "utf8") <= API_DISPLAY_CAP);
			if (items.length === 1) {
				assert.equal(result.details.output_truncated, true);
				assert.match(result.content[0].text, /^output_truncated: true$/m, "the head states the clip before the data boundary");
				assert.match(result.content[0].text, /NOT the complete result/);
				assert.ok(!result.content[0].text.includes("\uFFFD"));
				assert.ok(Buffer.byteLength(JSON.stringify(result.details)) < 1000, "no hidden full payload");
			}
		}
	});

	test(`${subcommand}: budget and deadline stops retain partial batch without errors`, async () => {
		for (const stop of ["budget", "deadline"]) {
			let now = 0;
			const api = requester([() => {
				now = 2;
				return response('[{"id":1}]', linkHeader(2, endpoint, "per_page=100"));
			}]);
			if (stop === "budget") api.budgetExhausted = () => api.requests.length > 0;
			else api.deadline = () => 1;
			const result = await run(params, api, { clock: { now: () => now, setTimeout, clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) } });
			assert.equal(result.isError, undefined);
			assert.deepEqual(data(result), [{ id: 1 }]);
			assert.equal(result.details.source_complete, false);
			assert.equal(result.details.pages_fetched, 1);
			assert.equal(position(result).source.page, 2);
			assert.match(result.details.incomplete_reason as string, stop === "budget" ? /budget/ : /deadline/);
		}
	});

	test(`${subcommand}: real runner deadline between responses is a nonerror stop`, async () => {
		let now = 1_000_000;
		let spawns = 0;
		const clock = { now: () => now, setTimeout, clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout) };
		const runner = new GhApiRunner({ clock });
		setApiSpawnOverride(((_command: string, args: string[]) => {
			spawns++;
			assert.equal(args.at(-1), `${endpoint}?per_page=100&page=1`);
			const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
			queueMicrotask(() => {
				child.stdout.emit("data", Buffer.from(`HTTP/1.1 200 OK\r\n${linkHeader(2, endpoint, "per_page=100")}\r\n[{"id":1}]`));
				child.emit("close", 0, null);
				now += 30_000;
			});
			return child;
		}) as never);
		try {
			const result = await run(params, runner, { clock });
			assert.equal(result.isError, undefined);
			assert.deepEqual(data(result), [{ id: 1 }]);
			assert.equal(result.details.source_complete, false);
			assert.equal(position(result).source.page, 2);
			assert.match(result.details.incomplete_reason as string, /deadline/);
			assert.equal(spawns, 1);
		} finally {
			setApiSpawnOverride(null);
		}
	});

	test(`${subcommand}: HTTP, interrupted, JSON and extraction failures retain retry positions`, async () => {
		for (const failure of [error("forbidden diagnostic", 403), error("not found diagnostic", 404), error("response interrupted", 200), response("invalid json"), response('{"not":"array"}')]) {
			for (const partial of [false, true]) {
				const api = requester([
					...(partial ? [() => response('[{"id":1}]', linkHeader(2, endpoint, "per_page=100"))] : []),
					() => failure,
				]);
				const result = await run(params, api);
				assert.equal(result.isError, true);
				assert.deepEqual(data(result), partial ? [{ id: 1 }] : []);
				assert.equal(api.requests.length, partial ? 2 : 1, "no retry");
				assert.equal(position(result).source.page, partial ? 2 : 1);
				if (failure.kind === "error") {
					assert.ok((result.details.source_error as string).includes(failure.reason));
					assert.ok((result.details.source_error as string).includes(String(failure.httpStatus)));
				}
				const retry = requester([() => response("[]")]);
				await run({ ...params, continuation: result.details.continuation }, retry);
				assert.deepEqual(retry.requests, [`${endpoint}?per_page=100&page=${partial ? 2 : 1}`]);
			}
		}
	});

	test(`${subcommand}: jq once on assembled arrays, counts and continuation are unfiltered`, async () => {
		for (const partial of [false, true]) {
			for (const output of ["2", ""]) {
				const api = requester([
					() => response('[{"id":1}]', linkHeader(2, endpoint, "per_page=100")),
					() => partial ? error("forbidden", 403) : response('[{"id":2}]'),
				]);
				let calls = 0;
				const result = await run({ ...params, jq: "length", ...(partial ? { continuation: token({ source: { page: 1, done: false } }) } : {}) }, api, {
					jqRun: async (expression, document) => {
						calls++;
						assert.equal(expression, "length");
						assert.deepEqual(JSON.parse(document), partial ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }]);
						return { kind: "result", output, outputTruncated: false, outputBytes: output.length };
					},
				});
				assert.equal(calls, 1);
				assert.equal(result.details.items_returned, partial ? 1 : 2);
				assert.equal(result.details.source_complete, !partial);
				assert.equal(typeof result.details.continuation, partial ? "string" : "undefined");
				assert.match(result.content[0].text, /mutable reads/);
				assert.match(result.content[0].text, /resolved\/outdated/);
				if (partial) assert.equal(result.details.resumed, true);
				if (partial) assert.match(String(result.details.failureReason), /forbidden/, "a partial source failure is the reason");
			}
		}
		const api = requester([() => response('[{"id":1}]', linkHeader(2, endpoint, "per_page=100")), () => error("forbidden", 403)]);
		const failed = await run({ ...params, jq: "bad" }, api, { jqRun: async () => ({ kind: "error", reason: "compile error" }) });
		assert.equal(failed.isError, true);
		assert.equal(failed.details.items_returned, 1);
		assert.equal(failed.details.source_complete, false);
		assert.equal(typeof failed.details.continuation, "string");
		// A jq failure describes the filtering failure, not the source's reason.
		assert.equal(failed.details.failureReason, "jq filtering failed: compile error");
		assert.match(failed.content[0].text, /jq filtering failed/);
	});
}

// ── issue comments: conversation comments on issues and PRs ──────────────────

const ISSUE_ENDPOINT = "repos/OWNER/REPO/issues/123/comments";
const issueParams = { subcommand: "issue comments", repo: "OWNER/REPO", issue: 123 } as const;
// Literal v1 fixtures: these exact strings must keep decoding, and the PR one
// must never be accepted by the issue operation (or vice versa).
const LITERAL_PR_TOKEN = "eyJ2IjoxLCJvcCI6InByIGNvbW1lbnRzIiwicmVwbyI6Ik9XTkVSL1JFUE8iLCJwciI6MTIzLCJwZXJQYWdlIjoxMDAsInNvdXJjZSI6eyJwYWdlIjoyLCJkb25lIjpmYWxzZX19";
const LITERAL_ISSUE_TOKEN = "eyJ2IjoxLCJvcCI6Imlzc3VlIGNvbW1lbnRzIiwicmVwbyI6Ik9XTkVSL1JFUE8iLCJpc3N1ZSI6MTIzLCJwZXJQYWdlIjoxMDAsInNvdXJjZSI6eyJwYWdlIjoyLCJkb25lIjpmYWxzZX19";
const issueToken = (overrides: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ v: 1, op: "issue comments", repo: issueParams.repo, issue: issueParams.issue, perPage: PAGE_SIZE, source: { page: 11, done: false }, ...overrides })).toString("base64url");
const issueData = (result: ApiToolResult) => JSON.parse(result.content[0].text.split("\ndata:\n")[1]!);
const issuePosition = (result: ApiToolResult) => JSON.parse(Buffer.from(result.details.continuation as string, "base64url").toString("utf8"));

const SAMPLE_COMMENT = {
	id: 42,
	user: { login: "lucaspimentel", id: 7, type: "User" },
	created_at: "2026-10-01T12:00:00Z",
	updated_at: "2026-10-02T12:00:00Z",
	body: "conversation comment",
	html_url: "https://github.com/OWNER/REPO/issues/123#issuecomment-42",
	unknown: { nested: [1, null] },
};

test("issue comments: empty and verbatim arrays from the issues endpoint without ref resolution", async () => {
	for (const data of [[], [SAMPLE_COMMENT]]) {
		const api = requester([() => response(JSON.stringify(data))]);
		const result = await run(issueParams, api);
		assert.equal(result.isError, undefined);
		assert.deepEqual(api.requests, [`${ISSUE_ENDPOINT}?per_page=100&page=1`]);
		assert.ok(result.content[0].text.endsWith(JSON.stringify(data)));
		assert.equal(result.details.source_complete, true);
		assert.equal(result.details.items_returned, data.length);
		assert.equal(result.details.repo, "OWNER/REPO");
		assert.equal(result.details.issue, 123);
		assert.equal(result.details.pr, undefined, "issue reads never emit pr metadata");
		assert.ok(!api.requests.some((path) => path.includes("/pulls/")));
	}
});

test("issue comments: sequential pages preserve order and duplicates", async () => {
	const item = { id: 1, body: "dup" };
	const api = requester([
		() => response(JSON.stringify([item]), linkHeader(2, ISSUE_ENDPOINT, "per_page=100")),
		() => response(JSON.stringify([item])),
	]);
	const result = await run(issueParams, api);
	assert.deepEqual(api.requests, [1, 2].map(page => `${ISSUE_ENDPOINT}?per_page=100&page=${page}`));
	assert.ok(result.content[0].text.endsWith(JSON.stringify([item, item])));
	assert.equal(result.details.pages_fetched, 2);
	assert.equal(result.details.source_complete, true);
});

test("issue comments: ten-page bound, exact token shape, and resume returning only the new batch", async () => {
	const api = requester(Array.from({ length: MAX_PAGES_PER_SOURCE }, (_, i) => () => response(JSON.stringify([{ id: i + 1 }]), linkHeader(i + 2, ISSUE_ENDPOINT, "per_page=100"))));
	const first = await run(issueParams, api);
	assert.equal(first.isError, undefined);
	assert.equal(first.details.source_complete, false);
	assert.equal(first.details.pages_fetched, 10);
	assert.equal(first.details.items_returned, 10);
	assert.match(first.details.incomplete_reason as string, /page limit/);
	assert.deepEqual(issuePosition(first), { v: 1, op: "issue comments", repo: "OWNER/REPO", issue: 123, perPage: PAGE_SIZE, source: { page: 11, done: false } });
	assert.equal(first.content[0].text.match(/^continuation:/gm)?.length, 1);
	const next = requester([() => response('[{"id":11}]')]);
	const resumed = await run({ ...issueParams, continuation: first.details.continuation }, next);
	assert.deepEqual(next.requests, [`${ISSUE_ENDPOINT}?per_page=100&page=11`]);
	assert.deepEqual(issueData(resumed), [{ id: 11 }]);
	assert.equal(resumed.details.resumed, true);
	assert.equal(resumed.details.source_complete, true);
	assert.equal(resumed.details.continuation, undefined);
	assert.match(resumed.content[0].text, /only the newly fetched batch/);
});

test("issue comments: literal v1 tokens resume; cross-operation tokens reject before any request", async () => {
	const resumed = await run({ ...issueParams, continuation: LITERAL_ISSUE_TOKEN }, requester([() => response("[]")]));
	assert.deepEqual(resumed.details.resumed, true);

	// The issue operation rejects a PR token, and the PR operation rejects an issue token.
	const issueApi = requester([]);
	const crossIn = await run({ ...issueParams, continuation: LITERAL_PR_TOKEN }, issueApi);
	assert.equal(crossIn.isError, true);
	assert.equal(issueApi.requests.length, 0);
	assert.match(crossIn.content[0].text, /continuation does not match this invocation/);
	const prApi = requester([]);
	const crossOut = await run({ subcommand: "pr comments", repo: "OWNER/REPO", pr: 123, continuation: LITERAL_ISSUE_TOKEN }, prApi);
	assert.equal(crossOut.isError, true);
	assert.equal(prApi.requests.length, 0);
	assert.match(crossOut.content[0].text, /continuation does not match this invocation/);
});

test("issue comments: invalid token target and page invariants reject before any request", async () => {
	const variants = [
		{ op: "pr comments" }, { op: "issue comments " }, { op: 1 },
		{ repo: "other/repo" }, { repo: "owner/repo" }, { repo: 123 },
		{ issue: 124 }, { issue: "123" }, { issue: 0 }, { issue: -1 }, { issue: 1.5 }, { issue: Number.MAX_SAFE_INTEGER + 1 },
		{ issue: undefined },
		{ perPage: 99 }, { perPage: "100" },
		{ source: null }, { source: [] }, { source: {} }, { source: { page: 1 } }, { source: { done: false } },
		...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null, true].map(page => ({ source: { page, done: false } })),
		{ source: { page: 2, done: true } }, { source: { page: 2, done: "false" } },
	];
	for (const variant of variants) {
		const api = requester([]);
		const result = await run({ ...issueParams, continuation: issueToken(variant) }, api);
		assert.equal(result.isError, true, JSON.stringify(variant));
		assert.equal(api.requests.length, 0, JSON.stringify(variant));
	}
});

test("issue comments: unsafe next links never requested and accepted items survive", async () => {
	for (const url of [
		`https://evil.example/${ISSUE_ENDPOINT}?per_page=100&page=2`,
		`https://api.github.com/${ISSUE_ENDPOINT.replace("123", "124")}?per_page=100&page=2`,
		`https://api.github.com/${ISSUE_ENDPOINT}/extra?per_page=100&page=2`,
		`https://api.github.com/${ISSUE_ENDPOINT}?per_page=50&page=2`,
		`https://api.github.com/${ISSUE_ENDPOINT}?page=2`,
		`https://api.github.com/${ISSUE_ENDPOINT}?per_page=100&page=2&extra=1`,
		...[1, 3].map(page => `https://api.github.com/${ISSUE_ENDPOINT}?per_page=100&page=${page}`),
	]) {
		const api = requester([() => response('[{"id":1}]', `Link: <${url}>; rel="next"\r\n`)]);
		const result = await run(issueParams, api);
		assert.equal(result.isError, true, url);
		assert.equal(api.requests.length, 1, url);
		assert.equal(api.requests[0], `${ISSUE_ENDPOINT}?per_page=100&page=1`);
		assert.deepEqual(issueData(result), [{ id: 1 }]);
		assert.equal(issuePosition(result).source.page, 2);
		assert.match(result.details.source_error as string, /next-link validation failed/);
	}
});

test("issue comments: exactly 100 without next Link is complete; display clipping is separate", async () => {
	for (const items of [Array.from({ length: 100 }, (_, id) => ({ id })), [{ body: "界🙂".repeat(API_DISPLAY_CAP) }]]) {
		const result = await run(issueParams, requester([() => response(JSON.stringify(items))]));
		assert.equal(result.isError, undefined);
		assert.equal(result.details.source_complete, true);
		assert.equal(result.details.items_returned, items.length);
		assert.equal(result.details.continuation, undefined, "clipping must not create a continuation");
		assert.ok(Buffer.byteLength(result.content[0].text, "utf8") <= API_DISPLAY_CAP);
		if (items.length === 1) {
			assert.equal(result.details.output_truncated, true);
			assert.match(result.content[0].text, /^output_truncated: true$/m, "the head states the clip before the data boundary");
			assert.match(result.content[0].text, /NOT the complete result/);
			assert.ok(!result.content[0].text.includes("\uFFFD"));
			assert.ok(Buffer.byteLength(JSON.stringify(result.details)) < 1000, "no hidden full payload");
		}
	}
});

test("issue comments: budget and deadline stops retain partial batch without errors", async () => {
	for (const stop of ["budget", "deadline"]) {
		let now = 0;
		const api = requester([() => {
			now = 2;
			return response('[{"id":1}]', linkHeader(2, ISSUE_ENDPOINT, "per_page=100"));
		}]);
		if (stop === "budget") api.budgetExhausted = () => api.requests.length > 0;
		else api.deadline = () => 1;
		const result = await run(issueParams, api, { clock: { now: () => now, setTimeout, clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) } });
		assert.equal(result.isError, undefined);
		assert.deepEqual(issueData(result), [{ id: 1 }]);
		assert.equal(result.details.source_complete, false);
		assert.equal(result.details.pages_fetched, 1);
		assert.equal(issuePosition(result).source.page, 2);
		assert.match(result.details.incomplete_reason as string, stop === "budget" ? /budget/ : /deadline/);
	}
});

test("issue comments: HTTP, interrupted, JSON and extraction failures retain retry positions", async () => {
	for (const failure of [error("forbidden diagnostic", 403), error("not found diagnostic", 404), error("response interrupted", 200), response("invalid json"), response('{"not":"array"}')]) {
		for (const partial of [false, true]) {
			const api = requester([
				...(partial ? [() => response('[{"id":1}]', linkHeader(2, ISSUE_ENDPOINT, "per_page=100"))] : []),
				() => failure,
			]);
			const result = await run(issueParams, api);
			assert.equal(result.isError, true);
			assert.deepEqual(issueData(result), partial ? [{ id: 1 }] : []);
			assert.equal(api.requests.length, partial ? 2 : 1, "no retry");
			assert.equal(issuePosition(result).source.page, partial ? 2 : 1);
			if (failure.kind === "error") {
				assert.ok((result.details.source_error as string).includes(failure.reason));
				assert.ok((result.details.source_error as string).includes(String(failure.httpStatus)));
			}
			const retry = requester([() => response("[]")]);
			await run({ ...issueParams, continuation: result.details.continuation }, retry);
			assert.deepEqual(retry.requests, [`${ISSUE_ENDPOINT}?per_page=100&page=${partial ? 2 : 1}`]);
		}
	}
});

test("issue comments: jq once on the assembled new array; counts and continuation stay unfiltered", async () => {
	for (const partial of [false, true]) {
		for (const output of ["1", ""]) {
			const api = requester([
				() => response('[{"id":1}]', linkHeader(2, ISSUE_ENDPOINT, "per_page=100")),
				() => partial ? error("forbidden", 403) : response('[{"id":2}]'),
			]);
			let calls = 0;
			const result = await run({ ...issueParams, jq: "length", ...(partial ? { continuation: issueToken({ source: { page: 1, done: false } }) } : {}) }, api, {
				jqRun: async (expression, document) => {
					calls++;
					assert.equal(expression, "length");
					assert.deepEqual(JSON.parse(document), partial ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }]);
					return { kind: "result", output, outputTruncated: false, outputBytes: output.length };
				},
			});
			assert.equal(calls, 1);
			assert.equal(result.details.items_returned, partial ? 1 : 2);
			assert.equal(result.details.source_complete, !partial);
			assert.equal(typeof result.details.continuation, partial ? "string" : "undefined");
			assert.match(result.content[0].text, /conversation comments/);
			assert.match(result.content[0].text, /'pr comments' operation/);
			if (partial) assert.equal(result.details.resumed, true);
		}
	}
	const api = requester([() => response('[{"id":1}]', linkHeader(2, ISSUE_ENDPOINT, "per_page=100")), () => error("forbidden", 403)]);
	const failed = await run({ ...issueParams, jq: "bad" }, api, { jqRun: async () => ({ kind: "error", reason: "compile error" }) });
	assert.equal(failed.isError, true);
	assert.equal(failed.details.items_returned, 1);
	assert.equal(failed.details.source_complete, false);
	assert.equal(typeof failed.details.continuation, "string");
	assert.match(failed.content[0].text, /jq filtering failed/);
});

test("issue comments: distinction and mutability notices survive scalar, empty, invalid-continuation, and clipped output", async () => {
	const expectNotices = (result: ApiToolResult) => {
		assert.match(result.content[0].text, /conversation comments for both issues and pull requests/);
		assert.match(result.content[0].text, /inline PR review comments and replies require the 'pr comments' operation/);
		assert.match(result.content[0].text, /offset paging may miss or duplicate items/);
		assert.match(result.content[0].text, /observed traversal, not a historical snapshot/);
		assert.ok(!/resolved\/outdated/.test(result.content[0].text), "review-only caveats stay out of issue reads");
	};
	// Scalar and empty data values from jq, still rendered with notices.
	for (const output of ["42\n", ""]) {
		const result = await run({ ...issueParams, jq: "length" }, requester([() => response("[]")]), {
			jqRun: async () => ({ kind: "result", output, outputTruncated: false, outputBytes: output.length }),
		});
		expectNotices(result);
	}
	// Handler error from an invalid continuation still carries the notices.
	const badContinuation = await run({ ...issueParams, continuation: issueToken({ issue: 999 }) }, requester([]));
	assert.equal(badContinuation.isError, true);
	expectNotices(badContinuation);
	// A clipped 50 KiB result still carries the notices.
	const clipped = await run(issueParams, requester([() => response(JSON.stringify([{ body: "界🙂".repeat(API_DISPLAY_CAP) }]))]));
	assert.equal(clipped.details.output_truncated, true);
	expectNotices(clipped);
});

test("issue comments: captured canonical next link is accepted; legacy repo path still accepted", async () => {
	assertCanonicalCapture(CAPTURED_LINKS.issueComments, "/repositories/101895131/issues/3744/comments");
	const endpoint = "repos/OWNER/REPO/issues/3744/comments";
	const params = { subcommand: "issue comments", repo: "OWNER/REPO", issue: 3744 } as const;
	// The captured canonical next link is the literal input; page 2 is fetched
	// from the tool template, never from the canonical URL.
	const canonical = requester([
		() => response('[{"id":1}]', CAPTURED_LINKS.issueComments),
		() => response('[{"id":2}]'),
	]);
	const result = await run(params, canonical);
	assert.deepEqual(canonical.requests, [1, 2].map((page) => `${endpoint}?per_page=100&page=${page}`));
	assert.ok(!canonical.requests.some((path) => path.includes("/repositories/")), "the canonical URL is never requested verbatim");
	assert.deepEqual(issueData(result), [{ id: 1 }, { id: 2 }]);
	assert.equal(result.details.source_complete, true);
	assert.equal(result.details.pages_fetched, 2);

	// The legacy /repos/{owner}/{repo}/... form is still accepted.
	const legacy = requester([
		() => response('[{"id":1}]', linkHeader(2, endpoint, "per_page=100")),
		() => response('[{"id":2}]'),
	]);
	const legacyResult = await run(params, legacy);
	assert.deepEqual(legacy.requests, [1, 2].map((page) => `${endpoint}?per_page=100&page=${page}`));
	assert.equal(legacyResult.details.source_complete, true);
});

test("issue comments: canonical links with a wrong tail, non-digit id, or extra segment are rejected", async () => {
	for (const url of [
		`https://api.github.com/repositories/101895131/issues/3745/comments?per_page=100&page=2`,
		`https://api.github.com/repositories/abc/issues/3744/comments?per_page=100&page=2`,
		`https://api.github.com/repositories/101895131/issues/3744/comments/extra?per_page=100&page=2`,
	]) {
		const api = requester([() => response('[{"id":1}]', `Link: <${url}>; rel="next"\r\n`)]);
		const result = await run({ subcommand: "issue comments", repo: "OWNER/REPO", issue: 3744 }, api);
		assert.equal(result.isError, true, url);
		assert.equal(api.requests.length, 1, url);
		assert.equal(api.requests[0], `repos/OWNER/REPO/issues/3744/comments?per_page=100&page=1`);
		assert.match(result.details.source_error as string, /next-link validation failed/);
	}
});

const CANONICAL_PR_READS = [
	{ subcommand: "pr comments", pr: 3744, capture: CAPTURED_LINKS.pullComments, pathname: "/repositories/101895131/pulls/3744/comments" },
	{ subcommand: "pr reviews", pr: 9397, capture: CAPTURED_LINKS.pullReviews, pathname: "/repositories/101895131/pulls/9397/reviews" },
] as const;

for (const { subcommand, pr, capture, pathname } of CANONICAL_PR_READS) {
	test(`${subcommand}: captured canonical next link is accepted`, async () => {
		assertCanonicalCapture(capture, pathname);
		const endpoint = `repos/OWNER/REPO/pulls/${pr}/${subcommand.split(" ")[1]}`;
		// pullComments was captured at the tool's per_page=100; pullReviews was
		// captured at per_page=1, so its canonical id and tail come from the
		// capture while the accepted query is the tool's.
		const link = subcommand === "pr comments" ? capture : canonicalLinkHeader(2, "101895131", `pulls/${pr}/reviews`, "per_page=100");
		const api = requester([
			() => response('[{"id":1}]', link),
			() => response('[{"id":2}]'),
		]);
		const result = await run({ subcommand, repo: "OWNER/REPO", pr }, api);
		assert.deepEqual(api.requests, [1, 2].map((page) => `${endpoint}?per_page=100&page=${page}`));
		assert.ok(!api.requests.some((path) => path.includes("/repositories/")));
		assert.equal(result.details.source_complete, true);
		assert.equal(result.details.items_returned, 2);
	});
}

// ── issue timeline: conversation-adjacent events on issues and PRs ───────────

const TIMELINE_ENDPOINT = "repos/OWNER/REPO/issues/123/timeline";
const timelineParams = { subcommand: "issue timeline", repo: "OWNER/REPO", issue: 123 } as const;
const timelineData = (result: ApiToolResult) => JSON.parse(result.content[0].text.split("\ndata:\n")[1]!);
const timelineToken = (overrides: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ v: 1, op: "issue timeline", repo: timelineParams.repo, issue: timelineParams.issue, perPage: PAGE_SIZE, source: { page: 11, done: false }, ...overrides })).toString("base64url");
const timelinePosition = (result: ApiToolResult) => JSON.parse(Buffer.from(result.details.continuation as string, "base64url").toString("utf8"));

// Literal v1 fixture: this exact string must keep decoding.
const LITERAL_TIMELINE_TOKEN = "eyJ2IjoxLCJvcCI6Imlzc3VlIHRpbWVsaW5lIiwicmVwbyI6Ik9XTkVSL1JFUE8iLCJpc3N1ZSI6MTIzLCJwZXJQYWdlIjoxMDAsInNvdXJjZSI6eyJwYWdlIjoyLCJkb25lIjpmYWxzZX19";

const TIMELINE_EVENTS = [
	{ id: 1, event: "commented", actor: { login: "alice" }, created_at: "2026-01-01T00:00:00Z", body: "conversation" },
	{ id: 2, event: "reviewed", user: { login: "bob" }, created_at: "2026-01-02T00:00:00Z", state: "APPROVED", body: "lgtm" },
	{ id: 3, event: "committed", created_at: "2026-01-03T00:00:00Z", message: "fix the thing", sha: SHA },
];

test("issue timeline: empty and verbatim arrays from the timeline endpoint without ref resolution or PR requests", async () => {
	for (const data of [[], TIMELINE_EVENTS]) {
		const api = requester([() => response(JSON.stringify(data))]);
		const result = await run(timelineParams, api);
		assert.equal(result.isError, undefined);
		assert.deepEqual(api.requests, [`${TIMELINE_ENDPOINT}?per_page=100&page=1`]);
		assert.ok(result.content[0].text.endsWith(JSON.stringify(data)));
		assert.equal(result.details.source_complete, true);
		assert.equal(result.details.items_returned, data.length);
		assert.equal(result.details.repo, "OWNER/REPO");
		assert.equal(result.details.issue, 123);
		assert.equal(result.details.pr, undefined, "timeline reads never emit pr metadata");
		assert.ok(!api.requests.some((path) => path.includes("/pulls/")));
	}
});

test("issue timeline: sequential pages preserve order and duplicates over a captured canonical link", async () => {
	assertCanonicalCapture(CAPTURED_LINKS.timeline, "/repositories/101895131/issues/3744/timeline");
	const endpoint = "repos/OWNER/REPO/issues/3744/timeline";
	const item = { id: 1, event: "commented", body: "dup" };
	const api = requester([
		() => response(JSON.stringify([item]), CAPTURED_LINKS.timeline),
		() => response(JSON.stringify([item])),
	]);
	const result = await run({ subcommand: "issue timeline", repo: "OWNER/REPO", issue: 3744 }, api);
	assert.deepEqual(api.requests, [1, 2].map((page) => `${endpoint}?per_page=100&page=${page}`));
	assert.deepEqual(timelineData(result), [item, item]);
	assert.equal(result.details.pages_fetched, 2);
	assert.equal(result.details.source_complete, true);
	assert.ok(!api.requests.some((path) => path.includes("/repositories/")));
});

test("issue timeline: ten-page bound, exact token shape, and resume returning only the new batch", async () => {
	const api = requester(Array.from({ length: MAX_PAGES_PER_SOURCE }, (_, i) => () => response(JSON.stringify([{ id: i + 1, event: "commented" }]), linkHeader(i + 2, TIMELINE_ENDPOINT, "per_page=100"))));
	const first = await run(timelineParams, api);
	assert.equal(first.isError, undefined);
	assert.equal(first.details.source_complete, false);
	assert.equal(first.details.pages_fetched, 10);
	assert.equal(first.details.items_returned, 10);
	assert.match(first.details.incomplete_reason as string, /page limit/);
	assert.deepEqual(timelinePosition(first), { v: 1, op: "issue timeline", repo: "OWNER/REPO", issue: 123, perPage: PAGE_SIZE, source: { page: 11, done: false } });
	assert.equal(first.content[0].text.match(/^continuation:/gm)?.length, 1);
	const next = requester([() => response('[{"id":11,"event":"closed"}]')]);
	const resumed = await run({ ...timelineParams, continuation: first.details.continuation }, next);
	assert.deepEqual(next.requests, [`${TIMELINE_ENDPOINT}?per_page=100&page=11`]);
	assert.deepEqual(timelineData(resumed), [{ id: 11, event: "closed" }]);
	assert.equal(resumed.details.resumed, true);
	assert.equal(resumed.details.source_complete, true);
	assert.equal(resumed.details.continuation, undefined);
	assert.match(resumed.content[0].text, /only the newly fetched batch/);
});

test("issue timeline: literal v1 tokens resume; cross-operation and cross-target tokens reject before any request", async () => {
	const resumed = await run({ ...timelineParams, continuation: LITERAL_TIMELINE_TOKEN }, requester([() => response("[]")]));
	assert.equal(resumed.details.resumed, true);
	assert.equal(resumed.details.items_returned, 0);

	for (const continuation of [LITERAL_ISSUE_TOKEN, LITERAL_PR_TOKEN, timelineToken({ op: "issue comments" }), timelineToken({ issue: 999 }), timelineToken({ repo: "OTHER/REPO" })]) {
		const api = requester([]);
		const result = await run({ ...timelineParams, continuation }, api);
		assert.equal(result.isError, true, continuation);
		assert.equal(api.requests.length, 0, continuation);
		assert.match(result.content[0].text, /continuation does not match this invocation/);
	}
	// The issue-comments operation rejects a timeline token.
	const cross = requester([]);
	const crossResult = await run({ ...issueParams, continuation: LITERAL_TIMELINE_TOKEN }, cross);
	assert.equal(crossResult.isError, true);
	assert.equal(cross.requests.length, 0);
});

test("issue timeline: invalid continuation target and page invariants reject with zero requests", async () => {
	const variants: Array<Record<string, unknown>> = [
		{ op: "pr comments" }, { op: "issue timeline " }, { op: 1 },
		{ repo: "other/repo" }, { repo: 123 },
		{ issue: 124 }, { issue: "123" }, { issue: 0 }, { issue: -1 }, { issue: 1.5 }, { issue: Number.MAX_SAFE_INTEGER + 1 }, { issue: undefined },
		{ perPage: 99 }, { perPage: "100" },
		{ source: null }, { source: [] }, { source: {} }, { source: { page: 1 } }, { source: { done: false } },
		...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null, true].map((page) => ({ source: { page, done: false } })),
		{ source: { page: 2, done: true } }, { source: { page: 2, done: "false" } },
	];
	for (const variant of variants) {
		const api = requester([]);
		const result = await run({ ...timelineParams, continuation: timelineToken(variant) }, api);
		assert.equal(result.isError, true, JSON.stringify(variant));
		assert.equal(api.requests.length, 0, JSON.stringify(variant));
	}
});

test("issue timeline: unsafe next links never requested and accepted items survive", async () => {
	for (const url of [
		`https://evil.example/${TIMELINE_ENDPOINT}?per_page=100&page=2`,
		`https://api.github.com/${TIMELINE_ENDPOINT.replace("123", "124")}?per_page=100&page=2`,
		`https://api.github.com/repositories/abc/issues/123/timeline?per_page=100&page=2`,
		`https://api.github.com/repositories/101895131/issues/124/timeline?per_page=100&page=2`,
		`https://api.github.com/repositories/101895131/issues/123/timeline?per_page=100&page=2&extra=1`,
		`https://api.github.com/repositories/101895131/issues/123/timeline?per_page=50&page=2`,
		...[1, 3].map((page) => `https://api.github.com/repositories/101895131/issues/123/timeline?per_page=100&page=${page}`),
	]) {
		const api = requester([() => response('[{"id":1,"event":"commented"}]', `Link: <${url}>; rel="next"\r\n`)]);
		const result = await run(timelineParams, api);
		assert.equal(result.isError, true, url);
		assert.equal(api.requests.length, 1, url);
		assert.equal(api.requests[0], `${TIMELINE_ENDPOINT}?per_page=100&page=1`);
		assert.deepEqual(timelineData(result), [{ id: 1, event: "commented" }]);
		assert.equal(timelinePosition(result).source.page, 2);
		assert.match(result.details.source_error as string, /next-link validation failed/);
	}
});

test("issue timeline: events inventory is sorted, capped at 12, and omitted when the batch is empty", async () => {
	const batch = [
		...Array.from({ length: 3 }, (_, i) => ({ id: i + 1, event: "commented" })),
		...Array.from({ length: 2 }, (_, i) => ({ id: 10 + i, event: "labeled" })),
		{ id: 20, event: "closed" },
		{ id: 21, event: "assigned" },
		{ id: 22, event: "referenced" },
		{ id: 23, event: "reviewed" },
		{ id: 24, event: "committed" },
		{ id: 25, event: "mentioned" },
		{ id: 26, event: "unlabeled" },
		{ id: 27, event: "renamed" },
		{ id: 28, event: "milestoned" },
		{ id: 29, event: "demilestoned" },
		{ id: 30, event: "cross-referenced" },
		{ id: 31, event: "review_requested" },
		{ id: 32, event: "review_dismissed" },
		{ id: 33, note: "no event field" },
	];
	const result = await run(timelineParams, requester([() => response(JSON.stringify(batch))]));
	const events = result.details.events as string;
	assert.match(events, /^commented: 3, labeled: 2, /);
	const entries = events.split(", ");
	assert.equal(entries.length, 13, "12 distinct events plus the remainder marker");
	assert.equal(entries.at(-1), "+3 more");
	assert.match(result.content[0].text, /^events: commented: 3, labeled: 2, /m, "the head line and details render identically");

	const empty = await run(timelineParams, requester([() => response("[]")]));
	assert.equal(empty.details.events, undefined);
});

test("issue timeline: the events inventory is computed before jq, so a narrowing filter still shows it", async () => {
	const batch = [{ id: 1, event: "commented" }, { id: 2, event: "committed" }];
	const result = await run({ ...timelineParams, jq: '.[] | select(.event == "commented")' }, requester([() => response(JSON.stringify(batch))]), {
		jqRun: async (expression, document) => {
			assert.equal(expression, '.[] | select(.event == "commented")');
			assert.deepEqual(JSON.parse(document), batch);
			return { kind: "result", output: '{"id":1,"event":"commented"}\n', outputTruncated: false, outputBytes: 30 };
		},
	});
	assert.equal(result.details.items_returned, 2);
	assert.equal(result.details.events, "commented: 1, committed: 1");
	assert.match(result.content[0].text, /^events: commented: 1, committed: 1$/m);
});

test("issue timeline: the two standing notices survive scalar, empty, invalid-continuation, failed-jq, and clipped output", async () => {
	const expectNotices = (result: ApiToolResult) => {
		assert.match(result.content[0].text, /'commented' items repeat comments returned by 'issue comments'/);
		assert.match(result.content[0].text, /review, review-request, and commit events appear only here/);
		assert.match(result.content[0].text, /offset paging may miss or duplicate items/);
		assert.match(result.content[0].text, /observed traversal, not a historical snapshot/);
	};
	for (const output of ["42\n", ""]) {
		const result = await run({ ...timelineParams, jq: "length" }, requester([() => response("[]")]), {
			jqRun: async () => ({ kind: "result", output, outputTruncated: false, outputBytes: output.length }),
		});
		expectNotices(result);
	}
	const badContinuation = await run({ ...timelineParams, continuation: timelineToken({ issue: 999 }) }, requester([]));
	assert.equal(badContinuation.isError, true);
	expectNotices(badContinuation);
	const failedJq = await run({ ...timelineParams, jq: "bad" }, requester([() => response("[]")]), { jqRun: async () => ({ kind: "error", reason: "compile error" }) });
	assert.equal(failedJq.isError, true);
	expectNotices(failedJq);
	const clipped = await run(timelineParams, requester([() => response(JSON.stringify([{ id: 1, event: "commented", body: "界🙂".repeat(API_DISPLAY_CAP) }]))]));
	assert.equal(clipped.details.output_truncated, true);
	expectNotices(clipped);
});

test("issue timeline: the clip pointer appears only when the display was clipped", async () => {
	const huge = await run(timelineParams, requester([() => response(JSON.stringify([{ id: 1, event: "commented", body: "界🙂".repeat(API_DISPLAY_CAP) }]))]));
	assert.equal(huge.details.output_truncated, true);
	assert.match(huge.content[0].text, /notice: display truncated at 50 KiB; narrow with jq before re-reading, e\.g\. filter on \.event \(see the events inventory above\)/);
	assert.ok(Buffer.byteLength(huge.content[0].text, "utf8") <= API_DISPLAY_CAP);

	const normal = await run(timelineParams, requester([() => response('[{"id":1,"event":"commented"}]')]));
	assert.equal(normal.details.output_truncated, false);
	assert.ok(!normal.content[0].text.includes("display truncated at 50 KiB"));
});

test("issue timeline: jq applies once to the assembled new array; metadata and counts stay unfiltered", async () => {
	for (const partial of [false, true]) {
		const api = requester([
			() => response('[{"id":1,"event":"commented"}]', linkHeader(2, TIMELINE_ENDPOINT, "per_page=100")),
			() => partial ? error("forbidden", 403) : response('[{"id":2,"event":"reviewed"}]'),
		]);
		let calls = 0;
		const result = await run({ ...timelineParams, jq: "length" }, api, {
			jqRun: async (expression, document) => {
				calls++;
				assert.equal(expression, "length");
				assert.deepEqual(JSON.parse(document), partial ? [{ id: 1, event: "commented" }] : [{ id: 1, event: "commented" }, { id: 2, event: "reviewed" }]);
				return { kind: "result", output: "1\n", outputTruncated: false, outputBytes: 2 };
			},
		});
		assert.equal(calls, 1);
		assert.equal(result.details.items_returned, partial ? 1 : 2);
		assert.equal(result.details.source_complete, !partial);
		assert.equal(typeof result.details.continuation, partial ? "string" : "undefined");
		assert.equal(result.details.events, partial ? "commented: 1" : "commented: 1, reviewed: 1");
	}
});

test("issue timeline: a PR number reads the PR timeline through the same issue endpoint", async () => {
	const api = requester([() => response('[{"id":1,"event":"review_requested"}]')]);
	const result = await run({ subcommand: "issue timeline", repo: "OWNER/REPO", issue: 9397 }, api);
	assert.deepEqual(api.requests, ["repos/OWNER/REPO/issues/9397/timeline?per_page=100&page=1"]);
	assert.ok(!api.requests.some((path) => path.includes("/pulls/")));
	assert.equal(result.details.issue, 9397);
	assert.equal(result.details.pr, undefined);
	assert.equal(result.details.events, "review_requested: 1");
});

// ── Contents: ref resolution and pinning ─────────────────────────────────────

test("contents: omitted ref resolves default branch then a full SHA, and pins the read", async () => {
	const apiRequester = jsonScript([
		["repos/o/r", { default_branch: "main" }],
		["commits", { sha: SHA }],
		["contents", { type: "file", path: "README.md", encoding: "base64", size: 5, content: Buffer.from("hello").toString("base64") }],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "README.md" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.deepEqual(apiRequester.requests, [
		"repos/o/r",
		"repos/o/r/commits/main",
		`repos/o/r/contents/README.md?ref=${SHA}`,
	]);
	assert.ok(result.content[0].text.includes("target: default branch 'main'"));
	assert.ok(result.content[0].text.includes(`resolved_sha: ${SHA}`));
	assert.ok(result.content[0].text.includes("hello"));
});

test("contents: explicit ref resolves once; complete lowercase SHAs skip resolution", async () => {
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "file", encoding: "base64", size: 1, content: Buffer.from("x").toString("base64") }],
	]);
	await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "v1.2.3" }, apiRequester);
	assert.deepEqual(apiRequester.requests, [
		"repos/o/r/commits/v1.2.3",
		`repos/o/r/contents/f.txt?ref=${SHA}`,
	]);

	const direct = jsonScript([
		["contents", { type: "file", encoding: "base64", size: 1, content: Buffer.from("x").toString("base64") }],
	]);
	await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: SHA }, direct);
	assert.deepEqual(direct.requests, [`repos/o/r/contents/f.txt?ref=${SHA}`]);
});

test("contents: root path hits the bare contents endpoint and returns a directory array", async () => {
	const entries = [{ type: "file", path: "a.txt" }, { type: "dir", path: "src" }];
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", entries],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "", ref: "main" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.equal(apiRequester.requests[1], `repos/o/r/contents?ref=${SHA}`);
	assert.ok(result.content[0].text.includes(JSON.stringify(entries)));
});

// ── Contents: text, ranges, and unsupported content ─────────────────────────

function fileEntry(content: string, size?: number): Record<string, unknown> {
	return {
		type: "file",
		path: "f.txt",
		encoding: "base64",
		size: size ?? Buffer.byteLength(content, "utf8"),
		content: Buffer.from(content, "utf8").toString("base64"),
	};
}

test("contents: line ranges are 1-based inclusive, preserve CRLF and trailing-newline behavior", async () => {
	// "l1\r\nl2\r\nl3\n": splitLines -> ["l1\r\n","l2\r\n","l3\n"]; range 2..3.
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry("l1\r\nl2\r\nl3\n")],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main", start_line: 2, end_line: 3 }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.ok(result.content[0].text.endsWith("l2\r\nl3\n"));
	assert.ok(result.content[0].text.includes("line_range: 2-3"));
});

test("contents: end alone means 1..end; omitted end means EOF; start past EOF yields empty text", async () => {
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry("a\nb\nc\n")],
	]);
	const head = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main", end_line: 2 }, apiRequester);
	assert.ok(head.content[0].text.includes("a\nb\n"));

	const eof = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry("a\nb\nc\n")],
	]);
	const tail = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main", start_line: 2 }, eof);
	assert.ok(tail.content[0].text.includes("b\nc\n"));

	const past = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry("a\n")],
	]);
	const empty = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main", start_line: 5 }, past);
	assert.equal(empty.isError, undefined);
});

test("contents: binary, non-UTF-8, and oversized content return metadata with reasons, not errors", async () => {
	// NUL bytes: binary heuristic.
	const binary = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "file", encoding: "base64", size: 4, content: Buffer.from([0x61, 0x00, 0x62, 0x63]).toString("base64") }],
	]);
	const binaryResult = await run({ subcommand: "repo contents", repo: "o/r", path: "f.bin", ref: "main" }, binary);
	assert.equal(binaryResult.isError, undefined);
	assert.ok(binaryResult.content[0].text.includes("binary content"));
	assert.ok(binaryResult.content[0].text.includes("NUL"));

	// Invalid UTF-8.
	const bad = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "file", encoding: "base64", size: 2, content: Buffer.from([0xff, 0xfe]).toString("base64") }],
	]);
	const badResult = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main" }, bad);
	assert.equal(badResult.isError, undefined);
	assert.ok(badResult.content[0].text.includes("not valid UTF-8"));

	// GitHub serves large files without inline content.
	const big = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "file", encoding: "base64", size: 5 * 1024 * 1024, content: "" }],
	]);
	const bigResult = await run({ subcommand: "repo contents", repo: "o/r", path: "f.bin", ref: "main" }, big);
	assert.equal(bigResult.isError, undefined);
	assert.ok(bigResult.content[0].text.includes("oversized file"));

	// Malformed base64 from upstream is an error.
	const corrupt = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "file", encoding: "base64", size: 4, content: "!!!not-base64!!!" }],
	]);
	const corruptResult = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main" }, corrupt);
	assert.equal(corruptResult.isError, true);
});

test("contents: 1000-entry directories are flagged possibly incomplete; ranges/jq on directories rejected", async () => {
	const entries = Array.from({ length: 1000 }, (_, i) => ({ type: "file", path: `f${i}.txt` }));
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", entries],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "", ref: "main" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.ok(result.content[0].text.includes("may be incomplete"));
	assert.ok(result.content[0].text.includes("tree read"));

	const range = jsonScript([
		["commits", { sha: SHA }],
		["contents", entries],
	]);
	const ranged = await run({ subcommand: "repo contents", repo: "o/r", path: "", ref: "main", start_line: 1 }, range);
	assert.equal(ranged.isError, true);
	assert.ok(ranged.content[0].text.includes("line ranges apply only to text files"));

	const jqDir = jsonScript([
		["commits", { sha: SHA }],
		["contents", entries],
	]);
	const jqResult = await run({ subcommand: "repo contents", repo: "o/r", path: "", ref: "main", jq: "length" }, jqDir, {
		jqRun: async () => ({ kind: "result", output: "1000", outputTruncated: false, outputBytes: 4 }),
	});
	assert.equal(jqResult.isError, undefined);
	assert.ok(jqResult.content[0].text.trimEnd().endsWith("1000"));
});

test("contents: jq on file text is rejected with an explicit reason", async () => {
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry("text")],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main", jq: "." }, apiRequester);
	assert.equal(result.isError, true);
	assert.ok(result.content[0].text.includes("jq is supported only for directory JSON"));
});

// ── Contents: symlinks and submodules ───────────────────────────────────────

test("contents: in-repository symlink to an ordinary file is followed exactly one level", async () => {
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "symlink", path: "link", encoding: "base64", size: 6, content: Buffer.from("docs/f.txt").toString("base64") }],
		["contents", fileEntry("real content")],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "link", ref: "main" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.equal(apiRequester.requests[2], `repos/o/r/contents/docs/f.txt?ref=${SHA}`);
	assert.ok(result.content[0].text.includes("real content"));
	assert.ok(result.content[0].text.includes("followed_symlink: docs/f.txt"));
});

test("contents: broken or non-file symlink targets return metadata without following", async () => {
	// Broken: 404 on the target.
	const broken = requester([
		() => response(JSON.stringify({ sha: SHA })),
		() => response(JSON.stringify({ type: "symlink", path: "link", encoding: "base64", content: Buffer.from("gone.txt").toString("base64") })),
		() => error("Not Found", 404),
	]);
	const brokenResult = await run({ subcommand: "repo contents", repo: "o/r", path: "link", ref: "main" }, broken);
	assert.equal(brokenResult.isError, undefined);
	assert.ok(brokenResult.content[0].text.includes("not followed"));

	// Target is a directory.
	const dir = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "symlink", path: "link", encoding: "base64", content: Buffer.from("src").toString("base64") }],
		["contents", [{ type: "file", path: "src/a" }]],
	]);
	const dirResult = await run({ subcommand: "repo contents", repo: "o/r", path: "link", ref: "main" }, dir);
	assert.equal(dirResult.isError, undefined);
	assert.ok(dirResult.content[0].text.includes("is not an ordinary file"));

	// Target escapes the repository root: no request at all.
	const escape = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "symlink", path: "link", encoding: "base64", content: Buffer.from("../../../etc/passwd").toString("base64") }],
	]);
	const escapeResult = await run({ subcommand: "repo contents", repo: "o/r", path: "link", ref: "main" }, escape);
	assert.equal(escapeResult.isError, undefined);
	assert.ok(escapeResult.content[0].text.includes("escapes the repository root"));
	assert.equal(escape.requests.length, 2, "no target request for a root-escaping symlink");
});

test("contents: submodule entries return metadata and are never traversed", async () => {
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", { type: "commit", path: "vendor/lib", sha: SHA2, size: 0 }],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "vendor/lib", ref: "main" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.ok(result.content[0].text.includes("submodule"));
	assert.ok(result.content[0].text.includes("never traversed"));
});

// ── Trees ────────────────────────────────────────────────────────────────────

test("tree: recursive default includes recursive=1; shallow omits the parameter entirely", async () => {
	const treeBody = { sha: "t".repeat(40), tree: [{ path: "a", type: "blob", mode: "100644", sha: SHA2 }], truncated: false };

	const recursive = jsonScript([
		["commits", { sha: SHA }],
		["git/commits", { tree: { sha: "t".repeat(40) } }],
		["git/trees", treeBody],
	]);
	const recursiveResult = await run({ subcommand: "repo tree", repo: "o/r", ref: "main" }, recursive);
	assert.equal(recursiveResult.isError, undefined);
	assert.ok(recursive.requests[2]!.startsWith(`repos/o/r/git/trees/${"t".repeat(40)}?recursive=1`));
	assert.ok(recursiveResult.content[0].text.includes('"mode":"100644"'));
	assert.ok(recursiveResult.content[0].text.includes("recursive: true"));

	const shallow = jsonScript([
		["commits", { sha: SHA }],
		["git/commits", { tree: { sha: "t".repeat(40) } }],
		["git/trees", treeBody],
	]);
	const shallowResult = await run({ subcommand: "repo tree", repo: "o/r", ref: "main", recursive: false }, shallow);
	assert.equal(shallowResult.isError, undefined);
	assert.ok(!shallow.requests[2]!.includes("recursive"), "shallow mode omits the recursive query parameter");
	assert.ok(shallow.requests[2]!.endsWith(`repos/o/r/git/trees/${"t".repeat(40)}`));
	assert.ok(shallowResult.content[0].text.includes("recursive: false"));
});

test("tree: subtree filter keeps exact and child entries; upstream truncation is preserved, not repaired", async () => {
	const treeBody = {
		sha: "t".repeat(40),
		truncated: true,
		tree: [
			{ path: "src", type: "tree" },
			{ path: "src/a.ts", type: "blob" },
			{ path: "srcx.ts", type: "blob" },
			{ path: "docs/b.md", type: "blob" },
		],
	};
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["git/commits", { tree: { sha: "t".repeat(40) } }],
		["git/trees", treeBody],
	]);
	const result = await run({ subcommand: "repo tree", repo: "o/r", ref: "main", path: "src" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.ok(result.content[0].text.includes('"src/a.ts"'));
	assert.ok(!result.content[0].text.includes("srcx.ts"));
	assert.ok(!result.content[0].text.includes("docs/b.md"));
	assert.ok(result.content[0].text.includes("upstream_truncated: true"));
	assert.ok(result.content[0].text.includes("does not repair truncation"));
});

// ── Combined commit checks ───────────────────────────────────────────────────

const CHECK_RUN = { id: 1, name: "build", status: "completed", conclusion: "success" };
const STATUS = { context: "ci/legacy", state: "success" };

test("commit checks: both sources fetched against the pinned SHA; statuses deduped per context", async () => {
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["check-runs", { check_runs: [CHECK_RUN], total_count: 1 }],
		["status", { state: "success", statuses: [{ ...STATUS }, { ...STATUS, state: "pending" }] }],
	]);
	const result = await run({ subcommand: "commit checks", repo: "o/r", ref: "main" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.ok(apiRequester.requests[1]!.startsWith(`repos/o/r/commits/${SHA}/check-runs?filter=latest&per_page=${PAGE_SIZE}`));
	assert.ok(apiRequester.requests[2]!.startsWith(`repos/o/r/commits/${SHA}/status?per_page=${PAGE_SIZE}`));
	const dataLine = result.content[0].text.split("data:\n")[1]!;
	const data = JSON.parse(dataLine.trimEnd()) as { check_runs: unknown[]; statuses: Array<Record<string, unknown>> };
	assert.equal(data.check_runs.length, 1);
	assert.equal(data.statuses.length, 1, "duplicate contexts collapse to the newest entry");
	assert.equal(data.statuses[0]!.state, "success");
	assert.ok(result.content[0].text.includes("not a transactional snapshot"));
});

test("commit checks: valid Link headers auto-page sequentially and reconstruct requests internally", async () => {
	const script = requester([
		() => response(JSON.stringify({ check_runs: [CHECK_RUN] }), linkHeader(2, `repos/o/r/commits/${SHA}/check-runs`, `filter=latest&per_page=${PAGE_SIZE}`)),
		() => response(JSON.stringify({ check_runs: [{ ...CHECK_RUN, id: 2 }] })),
		() => response(JSON.stringify({ statuses: [STATUS] })),
	]);
	const result = await run({ subcommand: "commit checks", repo: "o/r", ref: SHA }, script);
	assert.equal(result.isError, undefined);
	assert.equal(script.requests[0]!.endsWith(`page=1`), true);
	assert.equal(script.requests[1]!.endsWith(`page=2`), true);
	assert.ok(script.requests[2]!.includes("/status?"), "statuses source fetched after check runs");
	const dataLine = result.content[0].text.split("data:\n")[1]!;
	const data = JSON.parse(dataLine.trimEnd()) as { check_runs: unknown[] };
	assert.equal(data.check_runs.length, 2);
});

test("commit checks: malicious, foreign, and parameter-mutating next links are rejected as source errors", async () => {
	for (const badLink of [
		`Link: <https://evil.example.com/repos/o/r/commits/${SHA}/check-runs?filter=latest&per_page=${PAGE_SIZE}&page=2>; rel="next"\r\n`,
		`Link: <https://api.github.com/repos/o/r/other?filter=latest&per_page=${PAGE_SIZE}&page=2>; rel="next"\r\n`,
		`Link: <https://api.github.com/repos/o/r/commits/${SHA}/check-runs?filter=all&per_page=${PAGE_SIZE}&page=2>; rel="next"\r\n`,
		`Link: <https://api.github.com/repos/o/r/commits/${SHA}/check-runs?filter=latest&per_page=${PAGE_SIZE}&injected=1&page=2>; rel="next"\r\n`,
		`Link: <https://api.github.com/repos/o/r/commits/${SHA}/check-runs?filter=latest&per_page=${PAGE_SIZE}&page=5>; rel="next"\r\n`,
	]) {
		const script = requester([
			() => response(JSON.stringify({ check_runs: [CHECK_RUN] }), badLink),
			() => response(JSON.stringify({ statuses: [STATUS] })),
		]);
		const result = await run({ subcommand: "commit checks", repo: "o/r", ref: SHA }, script);
		assert.equal(result.isError, true, badLink);
		assert.ok(result.content[0].text.includes("next-link validation failed"), badLink);
		// The malicious URL is never fetched: page 2 is reconstructed or rejected.
		assert.ok(!script.requests.some((requestPath) => requestPath.includes("evil") || requestPath.includes("injected=1") || requestPath.includes("filter=all")));
	}
});

test("commit checks: page-limit stop is nonerror incompleteness with a continuation", async () => {
	const script = requester([
		...Array.from({ length: MAX_PAGES_PER_SOURCE }, (_, i) =>
			() => response(JSON.stringify({ check_runs: [CHECK_RUN] }), linkHeader(i + 2, `repos/o/r/commits/${SHA}/check-runs`, `filter=latest&per_page=${PAGE_SIZE}`)),
		),
		() => response(JSON.stringify({ statuses: [] })),
	]);
	const result = await run({ subcommand: "commit checks", repo: "o/r", ref: SHA }, script);
	assert.equal(result.isError, undefined, "a stop between complete responses is not an error");
	assert.ok(result.content[0].text.includes("page limit reached"));
	assert.ok(typeof result.details["continuation"] === "string");
});

test("commit checks: failed source preserves completed-source data and reports a per-source error", async () => {
	const script = requester([
		() => response(JSON.stringify({ check_runs: [CHECK_RUN] })),
		() => error("boom", 500),
	]);
	const result = await run({ subcommand: "commit checks", repo: "o/r", ref: SHA }, script);
	assert.equal(result.isError, true);
	const dataLine = result.content[0].text.split("data:\n")[1]!;
	const data = JSON.parse(dataLine.trimEnd()) as { check_runs: unknown[]; statuses: unknown[] };
	assert.equal(data.check_runs.length, 1, "completed source data is preserved");
	assert.equal(data.statuses.length, 0);
	assert.ok(result.content[0].text.includes("statuses_error"));
});

test("commit checks: continuation resumes at the saved positions without re-resolving refs", async () => {
	// First run: checks completes, statuses fails on page 1.
	const first = requester([
		() => response(JSON.stringify({ sha: SHA })),
		() => response(JSON.stringify({ check_runs: [CHECK_RUN] })),
		() => error("boom", 500),
	]);
	const firstResult = await run({ subcommand: "commit checks", repo: "o/r", ref: "main" }, first);
	const continuation = firstResult.details["continuation"];
	assert.ok(typeof continuation === "string");

	// Resume: the pinned SHA is reused, no repos/o/r/commits/main resolution
	// request is issued, and only the failed source is retried.
	const second = requester([
		() => response(JSON.stringify({ statuses: [STATUS] })),
	]);
	const secondResult = await run({ subcommand: "commit checks", repo: "o/r", ref: "main", continuation }, second);
	assert.equal(secondResult.isError, undefined);
	assert.deepEqual(second.requests, [`repos/o/r/commits/${SHA}/status?per_page=${PAGE_SIZE}&page=1`]);
	assert.ok(secondResult.content[0].text.includes("statuses source completed in the earlier invocation") === false);
	assert.ok(secondResult.content[0].text.includes("resumed: true"));
	const dataLine = secondResult.content[0].text.split("data:\n")[1]!;
	const data = JSON.parse(dataLine.trimEnd()) as { check_runs: unknown[] };
	assert.equal(data.check_runs.length, 0, "completed sources are not refetched on resume");
});

test("commit checks: continuation mismatched to the invocation is rejected", async () => {
	const first = requester([
		() => response(JSON.stringify({ sha: SHA })),
		() => response(JSON.stringify({ check_runs: [] })),
		() => error("boom", 500),
	]);
	const firstResult = await run({ subcommand: "commit checks", repo: "o/r", ref: "main" }, first);
	const continuation = firstResult.details["continuation"] as string;
	const mismatched = requester([]);
	const result = await run({ subcommand: "commit checks", repo: "o/r", ref: "other-branch", continuation }, mismatched);
	assert.equal(result.isError, true);
	assert.ok(result.content[0].text.includes("does not match this invocation"));
	assert.equal(mismatched.requests.length, 0, "mismatched continuations never spawn requests");
});

test("commit checks: the captured canonical check-runs link and the statuses tail alias are accepted", async () => {
	assertCanonicalCapture(CAPTURED_LINKS.checkRuns, `/repositories/117877090/commits/${CHECK_RUNS_CAPTURED_SHA}/check-runs`);
	const checkScript = requester([
		() => response(JSON.stringify({ check_runs: [CHECK_RUN] }), CAPTURED_LINKS.checkRuns),
		() => response(JSON.stringify({ check_runs: [{ ...CHECK_RUN, id: 2 }] })),
		() => response(JSON.stringify({ statuses: [STATUS] })),
	]);
	const checked = await run({ subcommand: "commit checks", repo: "o/r", ref: CHECK_RUNS_CAPTURED_SHA }, checkScript);
	assert.equal(checked.isError, undefined);
	assert.equal(checkScript.requests[0]!.endsWith("page=1"), true);
	assert.equal(checkScript.requests[1]!.endsWith("page=2"), true);
	assert.ok(!checkScript.requests.some((path) => path.includes("/repositories/")), "the canonical URL is never requested verbatim");

	// The legacy commits/<sha>/status source is served from status/<sha>.
	assertCanonicalCapture(CAPTURED_LINKS.commitStatus, `/repositories/101895131/status/${STATUS_CAPTURED_SHA}`);
	const statusScript = requester([
		() => response(JSON.stringify({ check_runs: [] })),
		() => response(JSON.stringify({ statuses: [STATUS] }), canonicalLinkHeader(2, "101895131", `status/${SHA}`, `per_page=${PAGE_SIZE}`)),
		() => response(JSON.stringify({ statuses: [{ ...STATUS, id: 2 }] })),
	]);
	const statusResult = await run({ subcommand: "commit checks", repo: "o/r", ref: SHA }, statusScript);
	assert.equal(statusResult.isError, undefined);
	assert.ok(statusScript.requests[2]!.includes(`/status?per_page=${PAGE_SIZE}&page=2`), statusScript.requests.join(", "));
	assert.ok(!statusScript.requests.some((path) => path.includes("/repositories/")));
});

test("commit checks: canonical links with a wrong tail, non-digit id, extra parameter, wrong page, or a cycle are rejected", async () => {
	const tail = `commits/${SHA}/check-runs`;
	for (const badLink of [
		canonicalLinkHeader(2, "101895131", `commits/${SHA2}/check-runs`, `filter=latest&per_page=${PAGE_SIZE}`),
		canonicalLinkHeader(2, "abc", tail, `filter=latest&per_page=${PAGE_SIZE}`),
		`Link: <https://api.github.com/repositories/101895131/${tail}?filter=latest&per_page=${PAGE_SIZE}&injected=1&page=2>; rel="next"\r\n`,
		canonicalLinkHeader(3, "101895131", tail, `filter=latest&per_page=${PAGE_SIZE}`),
		canonicalLinkHeader(1, "101895131", tail, `filter=latest&per_page=${PAGE_SIZE}`),
	]) {
		const script = requester([
			() => response(JSON.stringify({ check_runs: [CHECK_RUN] }), badLink),
			() => response(JSON.stringify({ statuses: [STATUS] })),
		]);
		const result = await run({ subcommand: "commit checks", repo: "o/r", ref: SHA }, script);
		assert.equal(result.isError, true, badLink);
		assert.ok(result.content[0].text.includes("next-link validation failed"), badLink);
		assert.ok(!script.requests.some((requestPath) => requestPath.includes("/repositories/") || requestPath.includes("injected=1")), badLink);
	}

	// A canonical statuses tail for a different SHA is not the declared alias.
	const statusesBadLink = canonicalLinkHeader(2, "101895131", `status/${SHA2}`, `per_page=${PAGE_SIZE}`);
	const script = requester([
		() => response(JSON.stringify({ check_runs: [] })),
		() => response(JSON.stringify({ statuses: [STATUS] }), statusesBadLink),
	]);
	const result = await run({ subcommand: "commit checks", repo: "o/r", ref: SHA }, script);
	assert.equal(result.isError, true, statusesBadLink);
	assert.ok(result.content[0].text.includes("next-link validation failed"));
});

// ── Advisory view ────────────────────────────────────────────────────────────

test("advisory view: GHSA is fetched directly as one object; withdrawn field surfaced", async () => {
	const apiRequester = jsonScript([["advisories", { ghsa_id: "GHSA-2345-6789-cfgh", withdrawn: "2026-01-01T00:00:00Z" }]]);
	const result = await run({ subcommand: "advisory view", id: "GHSA-2345-6789-cfgh" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.deepEqual(apiRequester.requests, ["advisories/GHSA-2345-6789-cfgh"]);
	assert.ok(result.content[0].text.includes("withdrawn: 2026-01-01T00:00:00Z"));
});

test("advisory view: CVE searches send an explicit reviewed default and report the searched type", async () => {
	const apiRequester = jsonScript([["advisories", [{ ghsa_id: "GHSA-2345-6789-cfgh" }]]]);
	const result = await run({ subcommand: "advisory view", id: "CVE-2026-111943" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.equal(apiRequester.requests[0], `advisories?cve_id=CVE-2026-111943&type=reviewed&per_page=${PAGE_SIZE}&page=1`);
	assert.ok(result.content[0].text.includes("searched_type: reviewed"));
});

test("advisory view: empty CVE results are successful searches, not proof of global absence", async () => {
	const apiRequester = jsonScript([["advisories", []]]);
	const result = await run({ subcommand: "advisory view", id: "CVE-2026-999999" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.ok(result.content[0].text.includes("not proof of global absence"));
});

test("advisory view: CVE pagination continuation matches id and type on resume", async () => {
	// Ten linked pages reach the per-invocation page limit and produce a
	// continuation positioned at the next unfetched page.
	const apiRequester = requester(
		Array.from({ length: MAX_PAGES_PER_SOURCE }, (_, i) =>
			() => response(JSON.stringify([{ ghsa_id: "GHSA-2345-6789-cfgh" }]), linkHeader(i + 2, "advisories", `cve_id=CVE-2026-111943&type=reviewed&per_page=${PAGE_SIZE}`)),
		),
	);
	const first = await run({ subcommand: "advisory view", id: "CVE-2026-111943" }, apiRequester);
	const continuation = first.details["continuation"];
	assert.ok(typeof continuation === "string", "page-limit stop yields a continuation");
	assert.equal(first.isError, undefined);

	const second = requester([
		() => response(JSON.stringify([])),
	]);
	const secondResult = await run({ subcommand: "advisory view", id: "CVE-2026-111943", continuation }, second);
	assert.equal(secondResult.isError, undefined);
	assert.equal(second.requests[0], `advisories?cve_id=CVE-2026-111943&type=reviewed&per_page=${PAGE_SIZE}&page=${MAX_PAGES_PER_SOURCE + 1}`);

	const wrongType = requester([]);
	const wrongTypeResult = await run({ subcommand: "advisory view", id: "CVE-2026-111943", type: "malware", continuation }, wrongType);
	assert.equal(wrongTypeResult.isError, true);
	assert.ok(wrongTypeResult.content[0].text.includes("does not match this invocation"));
});

// ── jq wiring and result bounds ──────────────────────────────────────────────

test("jq: applied once to the final fetched batch, never to metadata; failures become errors", async () => {
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["check-runs", { check_runs: [CHECK_RUN] }],
		["status", { statuses: [] }],
	]);
	const documents: string[] = [];
	const result = await run({ subcommand: "commit checks", repo: "o/r", ref: "main", jq: "[.check_runs[].name]" }, apiRequester, {
		jqRun: async (expression, document) => {
			documents.push(document);
			assert.equal(expression, "[.check_runs[].name]");
			return { kind: "result", output: '"build"', outputTruncated: false, outputBytes: 7 };
		},
	});
	assert.equal(result.isError, undefined);
	assert.equal(documents.length, 1);
	const parsed = JSON.parse(documents[0]!) as { check_runs: unknown[] };
	assert.ok(Array.isArray(parsed.check_runs), "the document is the data batch, not the rendered result");
	assert.ok(!documents[0]!.includes("resolved_sha"), "tool metadata is outside filtered data");
	assert.ok(result.content[0].text.trimEnd().endsWith('"build"'));

	const failing = jsonScript([
		["commits", { sha: SHA }],
		["check-runs", { check_runs: [] }],
		["status", { statuses: [] }],
	]);
	const failed = await run({ subcommand: "commit checks", repo: "o/r", ref: "main", jq: "." }, failing, {
		jqRun: async () => ({ kind: "error", reason: "jq exploded" }),
	});
	assert.equal(failed.isError, true);
	assert.ok(failed.content[0].text.includes("jq filtering failed"));
});

test("display cap: oversized results render an explicitly incomplete UTF-8-safe prefix under 50 KiB", async () => {
	const bigEntry = { type: "file", path: "x".repeat(50), size: 10 };
	const entries = Array.from({ length: 2000 }, () => bigEntry);
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", entries],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "", ref: "main" }, apiRequester);
	assert.ok(Buffer.byteLength(result.content[0].text, "utf8") <= API_DISPLAY_CAP + 1024, "display text stays near the cap");
	assert.ok(result.content[0].text.includes("incomplete UTF-8-safe prefix of the payload, NOT the complete result"));
	assert.ok(result.content[0].text.includes("Narrow the request"));
	assert.equal(result.details["output_truncated"], true);
	// No hidden full payload: details must not contain the data.
	assert.ok(!JSON.stringify(result.details).includes('"path": "' + "x".repeat(50) + '"'));
});

/** The documented head rule: everything before the FIRST line whose content is exactly "data:". */
function headOf(text: string): string {
	const lines = text.split("\n");
	const boundary = lines.indexOf("data:");
	assert.ok(boundary > 0, "every API result carries the data: boundary");
	return lines.slice(0, boundary).join("\n");
}

function dataBlockOf(text: string): string {
	return text.slice(text.indexOf("\ndata:\n") + "\ndata:\n".length);
}

test("display cap: a clipped file-text read flags the clip in the head and keeps the notice payload-neutral", async () => {
	const lines = Array.from({ length: 1000 }, (_, i) => `public static final String CONST_${i} = "${"v".repeat(60)}";`);
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry(lines.join("\n"))],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main" }, apiRequester);
	assert.equal(result.details.output_truncated, true);
	assert.ok(Buffer.byteLength(result.content[0].text, "utf8") <= API_DISPLAY_CAP);

	// The clip is detectable from the head alone, before the data boundary.
	const head = headOf(result.content[0].text);
	assert.ok(head.includes("output_truncated: true"), "head states the clip");
	assert.ok(head.includes("total_lines: 1000"), "the complete head survives clipping");

	// The notice is about a clipped payload, not about JSON.
	assert.ok(result.content[0].text.includes("incomplete UTF-8-safe prefix of the payload, NOT the complete result"));
	assert.ok(!result.content[0].text.includes("NOT complete JSON"), "text reads are not labeled as JSON");
	assert.ok(!result.content[0].text.includes("\uFFFD"), "no torn multibyte character");

	// The prefix is a byte prefix: it may end mid-line, which is why the flag matters.
	assert.ok(!dataBlockOf(result.content[0].text).includes(lines[999]!), "the tail is not shown");
});

test("display cap: a complete read states output_truncated: false and carries no overflow notice", async () => {
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry("a\nb\nc\n")],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main" }, apiRequester);
	assert.equal(result.details.output_truncated, false);
	const head = headOf(result.content[0].text);
	assert.ok(head.includes("output_truncated: false"), "completeness is stated, not implied by absence");
	assert.ok(!result.content[0].text.includes("clipped at 50 KiB"), "no overflow notice on a complete read");
	assert.equal(dataBlockOf(result.content[0].text), "a\nb\nc\n");
});

test("display cap: a ranged read of an oversized file is not flagged as clipped", async () => {
	const lines = Array.from({ length: 1000 }, (_, i) => `line ${i} ${"v".repeat(70)}`);
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry(lines.join("\n"))],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main", start_line: 875, end_line: 884 }, apiRequester);
	assert.equal(result.details.output_truncated, false);
	const head = headOf(result.content[0].text);
	assert.ok(head.includes("output_truncated: false"));
	assert.ok(head.includes("total_lines: 1000"), "the full line count is still reported");
	assert.ok(head.includes("line_range: 875-884"));
	assert.ok(!result.content[0].text.includes("clipped at 50 KiB"));
	assert.equal(dataBlockOf(result.content[0].text), lines.slice(874, 884).map((line) => `${line}\n`).join(""));
});

test("display cap: the flag agrees with the rendered block across the clipping boundary", async () => {
	// A payload size sweep around the transition: the flag must never claim a
	// complete block was clipped, nor a clipped block complete.
	for (let count = 40; count <= 70; count += 1) {
		const entries = Array.from({ length: count }, (_, i) => ({ type: "file", path: `p${i}-${"x".repeat(900)}`, size: 10 }));
		const apiRequester = jsonScript([
			["commits", { sha: SHA }],
			["contents", entries],
		]);
		const result = await run({ subcommand: "repo contents", repo: "o/r", path: "", ref: "main" }, apiRequester);
		const text = result.content[0].text;
		const flag = headOf(text).includes("output_truncated: true");
		assert.equal(flag, result.details.output_truncated, `details and head agree at ${count} entries`);
		assert.ok(Buffer.byteLength(text, "utf8") <= API_DISPLAY_CAP, `display stays under the cap at ${count} entries`);
		if (flag) {
			assert.ok(text.includes("clipped at 50 KiB"), "a clipped result carries the overflow notice");
		} else {
			assert.ok(!text.includes("clipped at 50 KiB"), "a complete result carries no overflow notice");
			assert.deepEqual(JSON.parse(dataBlockOf(text)), entries, "an unclipped block is the complete payload");
		}
	}
});

test("display cap: a one-byte payload growth is the only difference at the clipping flip point", async () => {
	// The tail notice's bytes are reserved even when nothing is clipped, so a
	// complete result is never exactly API_DISPLAY_CAP bytes long; the
	// meaningful boundary is the flip itself. Binary-search the payload padding
	// at which one extra byte of data turns a complete block into a clipped one.
	const render = async (padding: number): Promise<ApiToolResult> => {
		const entries = [{ type: "file", path: `p-${'x'.repeat(padding)}`, size: 10 }];
		return await run({ subcommand: "repo contents", repo: "o/r", path: "", ref: "main" }, jsonScript([
			["commits", { sha: SHA }],
			["contents", entries],
		]));
	};
	let low = 0;
	let high = 200000;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if ((await render(mid)).details.output_truncated === true) high = mid;
		else low = mid + 1;
	}
	assert.ok(low > 0 && low < 200000, `a flip point exists (found padding ${low})`);

	const clipped = await render(low);
	const clippedText = clipped.content[0].text;
	assert.equal(clipped.details.output_truncated, true);
	assert.ok(headOf(clippedText).includes("output_truncated: true"), "the clipped side states the flag");
	assert.ok(clippedText.includes("clipped at 50 KiB"), "the clipped side carries the notice");
	assert.ok(Buffer.byteLength(clippedText, "utf8") <= API_DISPLAY_CAP, "the clipped side stays under the cap");

	const complete = await render(low - 1);
	const completeText = complete.content[0].text;
	assert.equal(complete.details.output_truncated, false, "one byte less is complete");
	assert.ok(headOf(completeText).includes("output_truncated: false"));
	assert.ok(!completeText.includes("clipped at 50 KiB"));
	assert.ok(Buffer.byteLength(completeText, "utf8") <= API_DISPLAY_CAP);
	// The untruncated block is the full payload, and the two payloads differ by exactly one byte.
	const body = dataBlockOf(completeText);
	assert.deepEqual(JSON.parse(body), [{ type: "file", path: `p-${'x'.repeat(low - 1)}`, size: 10 }]);
	assert.equal(Buffer.byteLength(body, "utf8") + 1, Buffer.byteLength(JSON.stringify([{ type: "file", path: `p-${'x'.repeat(low)}`, size: 10 }]), "utf8"));
});

test("display cap: a multibyte character straddling the cut is dropped whole, never torn", async () => {
	// ASCII padding puts the budget boundary inside the emoji run, so a naive
	// byte cut would split a 4-byte sequence.
	const content = `${'a'.repeat(API_DISPLAY_CAP - 110)}${'\u{1F642}'.repeat(1000)}`;
	const apiRequester = jsonScript([
		["commits", { sha: SHA }],
		["contents", fileEntry(content)],
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "f.txt", ref: "main" }, apiRequester);
	assert.equal(result.details.output_truncated, true);
	const text = result.content[0].text;
	assert.ok(Buffer.byteLength(text, "utf8") <= API_DISPLAY_CAP);
	assert.ok(!text.includes("\uFFFD"), "no replacement character from a torn sequence");
	assert.equal(Buffer.from(text, "utf8").toString("utf8"), text, "the text is valid UTF-8");
	assert.ok(headOf(text).includes("output_truncated: true"));
});

test("auth errors surface as errors with the HTTP status", async () => {
	const apiRequester = jsonScript([
		["repos", { message: "Bad credentials" }],
	]);
	const forced = requester([
		() => error("Bad credentials", 401),
	]);
	const result = await run({ subcommand: "repo contents", repo: "o/r", path: "f", ref: "main" }, forced);
	void apiRequester;
	assert.equal(result.isError, true);
	assert.ok(result.content[0].text.includes("HTTP 401"));
});

// ── Check-run annotations ─────────────────────────────────────────────────────

function annotation(i: number): Record<string, unknown> {
	return { id: i, path: `src/f${i}.ts`, message: `annotation ${i}`, annotation_level: "warning" };
}

test("check annotations: 0, 99, and 100 items; the notice appears ONLY at exactly 100", async () => {
	for (const count of [0, 99, 100]) {
		const apiRequester = requester([() => response(JSON.stringify(Array.from({ length: count }, (_, i) => annotation(i))))]);
		const result = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42 }, apiRequester);
		assert.equal(result.isError, undefined, `count=${count}`);
		const hasNotice = result.content[0].text.includes("only the first page was fetched; the listing may be incomplete");
		assert.equal(hasNotice, count === 100, `count=${count} notice presence`);
		assert.ok(result.content[0].text.includes("check_run_id: 42"));
	}
});

test("check annotations: endpoint is exact and exactly ONE request is made even at 100 items", async () => {
	const apiRequester = requester([() => response(JSON.stringify(Array.from({ length: 100 }, (_, i) => annotation(i))))]);
	const result = await run({ subcommand: "check annotations", repo: "owner/repo", check_run_id: 42 }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.deepEqual(apiRequester.requests, ["repos/owner/repo/check-runs/42/annotations?per_page=100"]);
	assert.ok(!result.details["continuation"], "no continuation machinery for a single-page read");
});

test("check annotations: the incompleteness notice survives jq scalar output and jq-empty output", async () => {
	// jq scalar result.
	const scalar = requester([() => response(JSON.stringify(Array.from({ length: 100 }, (_, i) => annotation(i))))]);
	const scalarResult = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42, jq: ".[0]" }, scalar, {
		jqRun: async (expression, document) => {
			assert.equal(expression, ".[0]");
			const parsed = JSON.parse(document) as unknown[];
			assert.equal(parsed.length, 100, "jq sees the ORIGINAL 100-item array");
			return { kind: "result", output: '{"id":0}', outputTruncated: false, outputBytes: 9 };
		},
	});
	assert.equal(scalarResult.isError, undefined);
	assert.ok(scalarResult.content[0].text.includes("only the first page was fetched; the listing may be incomplete"));
	assert.ok(scalarResult.content[0].text.trimEnd().endsWith('{"id":0}'));

	// jq-empty result.
	const empty = requester([() => response(JSON.stringify(Array.from({ length: 100 }, (_, i) => annotation(i))))]);
	const emptyResult = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42, jq: ".[]" }, empty, {
		jqRun: async () => ({ kind: "result", output: "", outputTruncated: false, outputBytes: 0 }),
	});
	assert.equal(emptyResult.isError, undefined);
	assert.ok(emptyResult.content[0].text.includes("only the first page was fetched; the listing may be incomplete"));
	assert.ok(emptyResult.content[0].text.includes("jq produced no output values"));
});

test("check annotations: jq is applied exactly once via the jqRun seam", async () => {
	const apiRequester = requester([() => response(JSON.stringify([annotation(1), annotation(2)]))]);
	let jqCalls = 0;
	const result = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42, jq: "length" }, apiRequester, {
		jqRun: async () => {
			jqCalls += 1;
			return { kind: "result", output: "2", outputTruncated: false, outputBytes: 1 };
		},
	});
	assert.equal(result.isError, undefined);
	assert.equal(jqCalls, 1);
});

test("check annotations: the notice coexists with the 50 KiB display-truncation overflow notice", async () => {
	// 100 annotations with large paths push the rendered data past the cap.
	const entries = Array.from({ length: 100 }, (_, i) => ({
		...annotation(i),
		message: "x".repeat(1200),
	}));
	const apiRequester = requester([() => response(JSON.stringify(entries))]);
	const result = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42 }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.ok(result.content[0].text.includes("only the first page was fetched; the listing may be incomplete"), "incompleteness notice in the metadata head");
	assert.ok(result.content[0].text.includes("incomplete UTF-8-safe prefix of the payload, NOT the complete result"), "overflow notice present");
	assert.ok(result.content[0].text.includes("Narrow the request"));
	assert.equal(result.details["output_truncated"], true);
});

test("check annotations: non-array bodies (object, string, invalid JSON) are errors", async () => {
	const asObject = requester([() => response(JSON.stringify({ message: "not an array" }))]);
	const objectResult = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42 }, asObject);
	assert.equal(objectResult.isError, true);
	assert.ok(objectResult.content[0].text.includes("check annotations response was not a JSON array"));

	const asString = requester([() => response('"just a string"')]);
	const stringResult = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42 }, asString);
	assert.equal(stringResult.isError, true);
	assert.ok(stringResult.content[0].text.includes("check annotations response was not a JSON array"));

	const asGarbage = requester([() => response("<html>gateway error</html>")]);
	const garbageResult = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42 }, asGarbage);
	assert.equal(garbageResult.isError, true);
	assert.ok(garbageResult.content[0].text.includes("check annotations response was not valid JSON"));
});

test("check annotations: HTTP 404 and 403 outcomes pass through verbatim with no retry", async () => {
	const notFound = requester([() => error("Not Found", 404)]);
	const notFoundResult = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 999999 }, notFound);
	assert.equal(notFoundResult.isError, true);
	assert.ok(notFoundResult.content[0].text.includes("annotations read failed: Not Found (HTTP 404)"), notFoundResult.content[0].text);
	assert.equal(notFound.requests.length, 1, "no retry after an HTTP error outcome");

	const forbidden = requester([() => error("Forbidden", 403)]);
	const forbiddenResult = await run({ subcommand: "check annotations", repo: "o/r", check_run_id: 42 }, forbidden);
	assert.equal(forbiddenResult.isError, true);
	assert.ok(forbiddenResult.content[0].text.includes("HTTP 403"));
	assert.equal(forbidden.requests.length, 1);
});

// ── Repository metadata ──────────────────────────────────────────────────────

test("repo metadata: one request, full flat object passed through verbatim", async () => {
	const repoObject = {
		default_branch: "main",
		description: "d",
		visibility: "public",
		pushed_at: "2026-10-21T20:09:23Z",
		html_url: "https://github.com/o/r",
		clone_url: "https://github.com/o/r.git",
		ssh_url: "git@github.com:o/r.git",
		license: { spdx_id: "MIT" },
		language: "TypeScript",
		archived: false,
		fork: false,
		is_template: false,
		topics: [],
		permissions: { admin: true, push: true, pull: true },
	};
	const apiRequester = requester([() => response(JSON.stringify(repoObject))]);
	const result = await run({ subcommand: "repo metadata", repo: "owner/repo" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.deepEqual(apiRequester.requests, ["repos/owner/repo"], "exactly one unpaged request");
	const dataLine = result.content[0].text.split("data:\n")[1]!;
	assert.deepEqual(JSON.parse(dataLine.trimEnd()), repoObject, "response passes through unmodified");
	assert.ok(!result.details["continuation"], "no continuation machinery");
	assert.ok(result.content[0].text.includes("permissions reflect the authenticated token"), "viewer-specific fact labeled");
});

test("repo metadata: jq narrows the object; applied exactly once", async () => {
	const apiRequester = requester([() => response(JSON.stringify({ default_branch: "main", description: "d" }))]);
	let jqCalls = 0;
	const result = await run({ subcommand: "repo metadata", repo: "o/r", jq: ".default_branch" }, apiRequester, {
		jqRun: async (expression, document) => {
			assert.equal(expression, ".default_branch");
			JSON.parse(document);
			jqCalls += 1;
			return { kind: "result", output: '"main"', outputTruncated: false, outputBytes: 6 };
		},
	});
	assert.equal(result.isError, undefined);
	assert.equal(jqCalls, 1);
	assert.ok(result.content[0].text.trimEnd().endsWith('"main"'));
});

test("repo metadata: non-object bodies (array, string, invalid JSON) are errors", async () => {
	const asArray = requester([() => response(JSON.stringify([{ id: 1 }]))]);
	const arrayResult = await run({ subcommand: "repo metadata", repo: "o/r" }, asArray);
	assert.equal(arrayResult.isError, true);
	assert.ok(arrayResult.content[0].text.includes("response body was not a JSON object"));

	const asString = requester([() => response('"just a string"')]);
	const stringResult = await run({ subcommand: "repo metadata", repo: "o/r" }, asString);
	assert.equal(stringResult.isError, true);
	assert.ok(stringResult.content[0].text.includes("not a JSON object"));

	const asGarbage = requester([() => response("<html>gateway error</html>")]);
	const garbageResult = await run({ subcommand: "repo metadata", repo: "o/r" }, asGarbage);
	assert.equal(garbageResult.isError, true);
	assert.ok(garbageResult.content[0].text.includes("not valid JSON"));
});

test("repo metadata: HTTP 404 and 403 pass through verbatim with no retry", async () => {
	const notFound = requester([() => error("Not Found", 404)]);
	const notFoundResult = await run({ subcommand: "repo metadata", repo: "o/missing" }, notFound);
	assert.equal(notFoundResult.isError, true);
	assert.ok(notFoundResult.content[0].text.includes("metadata read failed: Not Found (HTTP 404)"), notFoundResult.content[0].text);
	assert.equal(notFound.requests.length, 1);

	const forbidden = requester([() => error("Forbidden", 403)]);
	const forbiddenResult = await run({ subcommand: "repo metadata", repo: "o/private" }, forbidden);
	assert.equal(forbiddenResult.isError, true);
	assert.ok(forbiddenResult.content[0].text.includes("HTTP 403"));
	assert.equal(forbidden.requests.length, 1);
});

// ── Organization team ───────────────────────────────────────────────────────

test("org team: one request, full object passed through verbatim", async () => {
	const teamObject = {
		id: 12345,
		node_id: "T_abc",
		url: "https://api.github.com/teams/12345",
		html_url: "https://github.com/orgs/DataDog/teams/serverless-azure-and-gcp",
		name: "Serverless Azure and GCP",
		slug: "serverless-azure-and-gcp",
		description: "d",
		privacy: "closed",
		permission: "push",
		organization: { login: "DataDog" },
	};
	const apiRequester = requester([() => response(JSON.stringify(teamObject))]);
	const result = await run({ subcommand: "org team", org: "DataDog", slug: "serverless-azure-and-gcp" }, apiRequester);
	assert.equal(result.isError, undefined);
	assert.ok(
		result.content[0].text.startsWith("gh_read api: org team DataDog/serverless-azure-and-gcp"),
		result.content[0].text,
	);
	assert.equal(result.details["org"], "DataDog");
	assert.equal(result.details["slug"], "serverless-azure-and-gcp");
	assert.deepEqual(apiRequester.requests, ["orgs/DataDog/teams/serverless-azure-and-gcp"], "exactly one unpaged request");
	assert.ok(
		result.content[0].text.includes("orgs/DataDog/teams/serverless-azure-and-gcp (single object; no pagination)"),
		result.content[0].text,
	);
	const dataLine = result.content[0].text.split("data:\n")[1]!;
	assert.deepEqual(JSON.parse(dataLine.trimEnd()), teamObject, "response passes through unmodified");
	assert.ok(!result.details["continuation"], "no continuation machinery");
});

test("org team: jq narrows the object; applied exactly once", async () => {
	const apiRequester = requester([() => response(JSON.stringify({ name: "Serverless Azure and GCP", slug: "serverless-azure-and-gcp" }))]);
	let jqCalls = 0;
	const result = await run({ subcommand: "org team", org: "DataDog", slug: "serverless-azure-and-gcp", jq: ".name" }, apiRequester, {
		jqRun: async (expression, document) => {
			assert.equal(expression, ".name");
			JSON.parse(document);
			jqCalls += 1;
			return { kind: "result", output: '"Serverless Azure and GCP"', outputTruncated: false, outputBytes: 24 };
		},
	});
	assert.equal(result.isError, undefined);
	assert.equal(jqCalls, 1);
	assert.deepEqual(apiRequester.requests, ["orgs/DataDog/teams/serverless-azure-and-gcp"], "jq does not add a request");
	assert.ok(result.content[0].text.trimEnd().endsWith('"Serverless Azure and GCP"'));
});

test("org team: non-object bodies (array, string, invalid JSON) are errors", async () => {
	const asArray = requester([() => response(JSON.stringify([{ id: 1 }]))]);
	const arrayResult = await run({ subcommand: "org team", org: "o", slug: "s" }, asArray);
	assert.equal(arrayResult.isError, true);
	assert.ok(arrayResult.content[0].text.includes("response body was not a JSON object"));

	const asString = requester([() => response('"just a string"')]);
	const stringResult = await run({ subcommand: "org team", org: "o", slug: "s" }, asString);
	assert.equal(stringResult.isError, true);
	assert.ok(stringResult.content[0].text.includes("not a JSON object"));

	const asGarbage = requester([() => response("<html>gateway error</html>")]);
	const garbageResult = await run({ subcommand: "org team", org: "o", slug: "s" }, asGarbage);
	assert.equal(garbageResult.isError, true);
	assert.ok(garbageResult.content[0].text.includes("not valid JSON"));
});

test("org team: 404 is an ordinary error result with exactly one request", async () => {
	const notFound = requester([() => error("Not Found", 404)]);
	const result = await run({ subcommand: "org team", org: "DataDog", slug: "gh-read-plan-nonexistent-slug" }, notFound);
	assert.equal(result.isError, true);
	assert.ok(result.content[0].text.includes("org team read failed: Not Found (HTTP 404)"), result.content[0].text);
	assert.deepEqual(notFound.requests, ["orgs/DataDog/teams/gh-read-plan-nonexistent-slug"], "exactly one request, no retry");
});

test("org team: 403 passthrough is an ordinary error result with exactly one request", async () => {
	const forbidden = requester([() => error("Forbidden", 403)]);
	const result = await run({ subcommand: "org team", org: "DataDog", slug: "private-team" }, forbidden);
	assert.equal(result.isError, true);
	assert.ok(result.content[0].text.includes("org team read failed: Forbidden (HTTP 403)"), result.content[0].text);
	assert.deepEqual(forbidden.requests, ["orgs/DataDog/teams/private-team"], "exactly one request, no retry");
});

// ── pr threads: GraphQL review threads with resolved/outdated state ──────────

const threadsParams = { subcommand: "pr threads", repo: "OWNER/REPO", pr: 123 } as const;

function thread(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: `PRRT_${id}`,
		isResolved: false,
		isOutdated: false,
		path: "src/x.ts",
		line: 10,
		startLine: 8,
		comments: {
			totalCount: 1,
			pageInfo: { hasNextPage: false, endCursor: null },
			nodes: [{ id: `PRRC_${id}`, databaseId: id, author: { login: "alice", __typename: "User" }, body: "hi", createdAt: "2026-01-01T00:00:00Z", url: "https://github.com/OWNER/REPO/pull/123#discussion_r1" }],
		},
		...overrides,
	};
}

function threadsPage(nodes: unknown[], hasNextPage: boolean, endCursor: string | null): string {
	return JSON.stringify({
		data: {
			repository: {
				pullRequest: {
					url: "https://github.com/OWNER/REPO/pull/123",
					reviewThreads: { totalCount: nodes.length, pageInfo: { hasNextPage, endCursor }, nodes },
				},
			},
		},
	});
}

const threadsToken = (overrides: Record<string, unknown> = {}) =>
	Buffer.from(JSON.stringify({ v: 1, op: "pr threads", repo: threadsParams.repo, pr: threadsParams.pr, first: PAGE_SIZE, cursor: null, ...overrides })).toString("base64url");
const threadsData = (result: ApiToolResult) => JSON.parse(result.content[0].text.split("\ndata:\n")[1]!);
const threadsContinuation = (result: ApiToolResult) => JSON.parse(Buffer.from(result.details.continuation as string, "base64url").toString("utf8"));
const threadsCursor = (result: ApiToolResult) => threadsContinuation(result).cursor;
const graphqlVariables = (api: ScriptedRequester) => api.graphqlCalls.at(-1)!.variables;

test("pr threads: happy path issues one GraphQL call, no REST request, and verbatim nodes", async () => {
	const nodes = [thread(1), thread(2, { isResolved: true, isOutdated: true })];
	const api = requester([() => response(threadsPage(nodes, false, null))]);
	const result = await run(threadsParams, api);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.equal(api.graphqlCalls.length, 1);
	assert.equal(api.requests.length, 0, "no REST request on the GraphQL path");
	assert.equal(api.graphqlCalls[0]!.query, REVIEW_THREADS_QUERY);
	assert.deepEqual(api.graphqlCalls[0]!.variables, [["owner", "OWNER"], ["repo", "REPO"], ["pr", 123]], "no cursor key on a first page");
	assert.deepEqual(threadsData(result), nodes, "nodes returned verbatim, resolved and outdated included");
	assert.equal(result.details.pr_url, "https://github.com/OWNER/REPO/pull/123");
	assert.equal(result.details.threads_total, 2);
	assert.equal(result.details.source_complete, true);
	assert.equal(result.details.threads_returned, 2);
	assert.equal(result.details.pages_fetched, 1);
	assert.equal(result.details.threads_with_truncated_comments, 0);
	assert.equal(result.details.continuation, undefined);
	assert.match(result.content[0].text, /resolved and outdated threads are included/);
	assert.match(result.content[0].text, /mutable reads, not commit-pinned/);
	assert.match(result.content[0].text, /first 100 comments/);
	const head = result.content[0].text.split("\ndata:\n")[0]!;
	assert.deepEqual(
		head.split("\n").slice(1).filter((line) => !line.startsWith("notice:")).map((line) => line.split(":")[0]),
		["repo", "pr", "pr_url", "threads_total", "source_complete", "threads_returned", "pages_fetched", "threads_with_truncated_comments", "output_truncated"],
	);
});

test("pr threads: two pages in one invocation, then a resume that returns only the new batch", async () => {
	const both = requester([() => response(threadsPage([thread(1)], true, "CURSOR_A")), () => response(threadsPage([thread(2)], false, null))]);
	const all = await run(threadsParams, both);
	assert.equal(all.isError, undefined, all.content[0].text);
	assert.equal(all.details.pages_fetched, 2);
	assert.equal(all.details.threads_returned, 2);
	assert.equal(all.details.continuation, undefined);
	assert.deepEqual(graphqlVariables(both), [["owner", "OWNER"], ["repo", "REPO"], ["pr", 123], ["cursor", "CURSOR_A"]]);

	// Stop after the first page, then resume from the emitted cursor.
	const first = requester([() => response(threadsPage([thread(1)], true, "CURSOR_A"))]);
	first.budgetExhausted = () => first.graphqlCalls.length > 0;
	const partial = await run(threadsParams, first);
	assert.equal(partial.details.source_complete, false);
	assert.equal(threadsCursor(partial), "CURSOR_A");
	const next = requester([() => response(threadsPage([thread(2)], false, null))]);
	const resumed = await run({ ...threadsParams, continuation: partial.details.continuation }, next);
	assert.deepEqual(graphqlVariables(next), [["owner", "OWNER"], ["repo", "REPO"], ["pr", 123], ["cursor", "CURSOR_A"]]);
	assert.deepEqual(threadsData(resumed), [thread(2)], "a resume returns only the newly fetched batch");
	assert.equal(resumed.details.resumed, true);
	assert.equal(resumed.details.source_complete, true);
	assert.equal(resumed.details.continuation, undefined);
	assert.match(resumed.content[0].text, /only the newly fetched threads/);
});

test("pr threads: a resume token with cursor null restarts at the first page", async () => {
	const api = requester([() => response(threadsPage([], false, null))]);
	const resumed = await run({ ...threadsParams, continuation: threadsToken({ cursor: null }) }, api);
	assert.equal(resumed.isError, undefined);
	assert.equal(resumed.details.resumed, true);
	assert.deepEqual(graphqlVariables(api), [["owner", "OWNER"], ["repo", "REPO"], ["pr", 123]]);
});

test("pr threads: page limit is non-error incompleteness carrying the tenth endCursor", async () => {
	const api = requester(Array.from({ length: MAX_PAGES_PER_SOURCE }, (_, i) => () => response(threadsPage([thread(i + 1)], true, `CURSOR_${i + 1}`))));
	const result = await run(threadsParams, api);
	assert.equal(result.isError, undefined);
	assert.equal(result.details.source_complete, false);
	assert.equal(result.details.pages_fetched, MAX_PAGES_PER_SOURCE);
	assert.equal(result.details.threads_returned, MAX_PAGES_PER_SOURCE);
	assert.match(result.details.incomplete_reason as string, /page limit/);
	assert.equal(threadsCursor(result), "CURSOR_10");
	assert.equal(result.content[0].text.match(/^continuation:/gm)?.length, 1);
});

test("pr threads: invalid token target and cursor invariants reject before any request", async () => {
	const variants = [
		{ op: "pr comments" }, { op: "issue comments" }, { op: "pr threads " },
		{ repo: "other/repo" }, { repo: 123 },
		{ pr: 124 }, { pr: "123" }, { pr: 0 }, { pr: -1 }, { pr: 1.5 }, { pr: Number.MAX_SAFE_INTEGER + 1 },
		{ first: 99 }, { first: "100" },
		{ cursor: "" }, { cursor: "a".repeat(513) }, { cursor: 123 }, { cursor: [] }, { cursor: {} }, { cursor: "bad\ncursor" },
	];
	for (const variant of variants) {
		const api = requester([]);
		const result = await run({ ...threadsParams, continuation: threadsToken(variant) }, api);
		assert.equal(result.isError, true, JSON.stringify(variant));
		assert.equal(api.graphqlCalls.length, 0, JSON.stringify(variant));
		assert.equal(api.requests.length, 0, JSON.stringify(variant));
		assert.match(result.content[0].text, /continuation does not match this invocation/);
	}
	// Cross-operation tokens rejected in both directions.
	const threadsTokenValue = threadsToken();
	const prCommentsToken = Buffer.from(JSON.stringify({ v: 1, op: "pr comments", repo: "OWNER/REPO", pr: 123, perPage: PAGE_SIZE, source: { page: 2, done: false } })).toString("base64url");
	const issueToken = Buffer.from(JSON.stringify({ v: 1, op: "issue comments", repo: "OWNER/REPO", issue: 123, perPage: PAGE_SIZE, source: { page: 2, done: false } })).toString("base64url");
	const intoComments = requester([]);
	const commentsResult = await run({ subcommand: "pr comments", repo: "OWNER/REPO", pr: 123, continuation: threadsTokenValue }, intoComments);
	assert.equal(commentsResult.isError, true);
	assert.equal(intoComments.requests.length, 0);
	const intoThreads = requester([]);
	const threadsResult = await run({ ...threadsParams, continuation: issueToken }, intoThreads);
	assert.equal(threadsResult.isError, true);
	assert.equal(intoThreads.graphqlCalls.length, 0);
});

test("pr threads: a later-page error retains earlier threads and retries the failed cursor", async () => {
	const api = requester([() => response(threadsPage([thread(1)], true, "CURSOR_A")), () => error("server exploded", 500)]);
	const result = await run(threadsParams, api);
	assert.equal(result.isError, true);
	assert.deepEqual(threadsData(result), [thread(1)]);
	assert.equal(result.details.pages_fetched, 1);
	assert.equal(result.details.source_complete, false);
	assert.match(result.details.source_error as string, /GraphQL review-thread read failed/);
	assert.match(result.details.source_error as string, /500/);
	assert.equal(threadsCursor(result), "CURSOR_A");
	const retry = requester([() => response(threadsPage([thread(2)], false, null))]);
	await run({ ...threadsParams, continuation: result.details.continuation }, retry);
	assert.deepEqual(graphqlVariables(retry), [["owner", "OWNER"], ["repo", "REPO"], ["pr", 123], ["cursor", "CURSOR_A"]]);
});

test("pr threads: a first-page error emits a continuation with a null retry cursor", async () => {
	const api = requester([() => error("forbidden", 403)]);
	const result = await run(threadsParams, api);
	assert.equal(result.isError, true);
	assert.deepEqual(threadsData(result), []);
	assert.equal(result.details.pages_fetched, 0);
	assert.equal(threadsCursor(result), null);
});

test("pr threads: budget and between-response deadline stops are non-error incompleteness with a continuation", async () => {
	for (const stop of ["budget", "deadline"]) {
		let now = 0;
		const api = requester([() => {
			now = 2;
			return response(threadsPage([thread(1)], true, "CURSOR_A"));
		}]);
		if (stop === "budget") api.budgetExhausted = () => api.graphqlCalls.length > 0;
		else api.deadline = () => 1;
		const result = await run(threadsParams, api, { clock: { now: () => now, setTimeout, clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) } });
		assert.equal(result.isError, undefined, stop);
		assert.deepEqual(threadsData(result), [thread(1)]);
		assert.equal(result.details.source_complete, false);
		assert.equal(threadsCursor(result), "CURSOR_A");
		assert.match(result.details.incomplete_reason as string, stop === "budget" ? /budget/ : /deadline/);
	}
});

test("pr threads: hasNextPage true with an unusable endCursor is a non-continuable incomplete stop", async () => {
	const cases = [
		JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: { totalCount: 1, pageInfo: { hasNextPage: true }, nodes: [thread(1)] } } } } }),
		JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: { totalCount: 1, pageInfo: { hasNextPage: true, endCursor: "" }, nodes: [thread(1)] } } } } }),
		JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: { totalCount: 1, pageInfo: { hasNextPage: true, endCursor: 42 }, nodes: [thread(1)] } } } } }),
		JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: { totalCount: 1, pageInfo: { hasNextPage: true, endCursor: "a".repeat(513) }, nodes: [thread(1)] } } } } }),
	];
	for (const body of cases) {
		const api = requester([() => response(body)]);
		const result = await run(threadsParams, api);
		assert.equal(result.isError, undefined, body);
		assert.equal(result.details.source_complete, false);
		assert.match(result.details.incomplete_reason as string, /endCursor/);
		assert.equal(result.details.continuation, undefined, "a non-continuable incomplete stop emits no continuation");
		assert.equal(result.details.pages_fetched, 1);
		assert.deepEqual(threadsData(result), [thread(1)]);
		assert.equal(api.graphqlCalls.length, 1, "no second request");
	}
});

test("pr threads: malformed shapes are errors, never a zero-thread success", async () => {
	const nodes = [thread(1)];
	const bodies: Array<[string, string]> = [
		["[]", "not a JSON object"],
		[JSON.stringify({ errors: [{ message: "boom" }] }), "no data object"],
		[JSON.stringify({ data: null }), "no data object"],
		[JSON.stringify({ data: { repository: null } }), "no repository object"],
		[JSON.stringify({ data: { repository: {} } }), "no pullRequest object"],
		[JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: null } } } }), "no reviewThreads object"],
		[JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: {} } } } }), "no nodes array"],
		[JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: { nodes: {} } } } } }), "no nodes array"],
		[JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: { nodes, pageInfo: {} } } } } }), "boolean hasNextPage"],
		[JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: { nodes, pageInfo: { hasNextPage: null } } } } } }), "boolean hasNextPage"],
		[JSON.stringify({ data: { repository: { pullRequest: { url: "u", reviewThreads: { nodes, pageInfo: { hasNextPage: "true" } } } } } }), "boolean hasNextPage"],
	];
	for (const [body, expected] of bodies) {
		const api = requester([() => response(body)]);
		const result = await run(threadsParams, api);
		assert.equal(result.isError, true, body);
		assert.deepEqual(threadsData(result), [], body);
		assert.ok((result.details.source_error as string).includes(expected), `${body} -> ${result.details.source_error as string}`);
	}
	// A shape error still surfaces the GraphQL messages.
	const api = requester([() => response(JSON.stringify({ data: null, errors: [{ message: "Cannot query field" }] }))]);
	const result = await run(threadsParams, api);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /GraphQL error: Cannot query field/);
	assert.match(result.details.source_error as string, /no data object/);
});

test("pr threads: threads_with_truncated_comments counts only threads whose comments are cut", async () => {
	const truncated = thread(1, { comments: { totalCount: 150, pageInfo: { hasNextPage: true, endCursor: "C" }, nodes: Array.from({ length: 100 }, (_, i) => ({ id: i })) } });
	const exact = thread(2, { comments: { totalCount: 100, pageInfo: { hasNextPage: false, endCursor: null }, nodes: Array.from({ length: 100 }, (_, i) => ({ id: i })) } });
	const api = requester([() => response(threadsPage([truncated, exact, null], false, null))]);
	const result = await run(threadsParams, api);
	assert.equal(result.details.threads_with_truncated_comments, 1);
	assert.deepEqual(threadsData(result), [truncated, exact, null], "a null node is returned verbatim and skipped by the counter");
});

test("pr threads: GraphQL messages dedupe, sanitize, and bound to 10 plus an omission notice", async () => {
	const base = JSON.parse(threadsPage([thread(1)], false, null)) as Record<string, unknown>;
	const errors = [
		...Array.from({ length: 10 }, (_, i) => ({ message: `msg ${i}` })),
		{ message: "bad\u0000line" },
		{ message: "badline" },
		{ message: "msg 0" },
		{ message: 42 },
		null,
	];
	const api = requester([() => response(JSON.stringify({ ...base, errors }))]);
	const result = await run(threadsParams, api);
	assert.equal(result.content[0].text.match(/^notice: GraphQL error: /gm)?.length, 10, "at most 10 message lines");
	assert.match(result.content[0].text, /GraphQL error: msg 0/);
	assert.match(result.content[0].text, /1 more GraphQL error messages omitted/);
	assert.ok(!result.content[0].text.includes("badline"), "the 11th distinct message is omitted, not the sanitized duplicate");
	assert.ok(!result.content[0].text.includes("\u0000"), "control characters are stripped");
});

test("pr threads: the GraphQL message bound is per invocation, not per page", async () => {
	const withErrors = (nodes: unknown[], hasNextPage: boolean, endCursor: string | null, messages: string[]) =>
		JSON.stringify({ ...(JSON.parse(threadsPage(nodes, hasNextPage, endCursor)) as Record<string, unknown>), errors: messages.map((message) => ({ message })) });
	const api = requester([
		() => response(withErrors([thread(1)], true, "CURSOR_A", Array.from({ length: 10 }, (_, i) => `msg ${i}`))),
		() => response(withErrors([thread(2)], false, null, [
			...Array.from({ length: 5 }, (_, i) => `msg ${i + 5}`),
			...Array.from({ length: 5 }, (_, i) => `msg ${i + 10}`),
		])),
	]);
	const result = await run(threadsParams, api);
	assert.equal(result.details.pages_fetched, 2);
	assert.equal(result.content[0].text.match(/^notice: GraphQL error: /gm)?.length, 10, "at most 10 message lines across both pages");
	assert.equal(result.content[0].text.match(/more GraphQL error messages omitted/g)?.length, 1, "exactly one omission notice for the invocation");
	assert.match(result.content[0].text, /GraphQL error: msg 0/);
	assert.equal(result.content[0].text.match(/GraphQL error: msg 5$/gm)?.length, 1, "a message repeated on a later page is not re-shown");
	assert.ok(!result.content[0].text.includes("GraphQL error: msg 10"), "the 11th distinct message is omitted");
	assert.match(result.content[0].text, /5 more GraphQL error messages omitted/);
});

test("pr threads: jq applies once to the node array; metadata and notices stay unfiltered", async () => {
	const api = requester([() => response(threadsPage([thread(1)], false, null))]);
	let calls = 0;
	const result = await run({ ...threadsParams, jq: "length" }, api, {
		jqRun: async (expression, document) => {
			calls += 1;
			assert.equal(expression, "length");
			assert.deepEqual(JSON.parse(document), [thread(1)]);
			return { kind: "result", output: "1", outputTruncated: false, outputBytes: 1 };
		},
	});
	assert.equal(calls, 1);
	assert.equal(result.details.threads_returned, 1);
	assert.equal(result.details.source_complete, true);
	assert.match(result.content[0].text, /resolved and outdated threads are included/);

	const failing = await run({ ...threadsParams, jq: "bad" }, requester([() => response(threadsPage([thread(1)], false, null))]), {
		jqRun: async () => ({ kind: "error", reason: "compile error" }),
	});
	assert.equal(failing.isError, true);
	assert.match(failing.content[0].text, /jq filtering failed/);
	assert.match(failing.content[0].text, /resolved and outdated threads are included/);

	const empty = await run({ ...threadsParams, jq: "length" }, requester([() => response(threadsPage([], false, null))]), {
		jqRun: async () => ({ kind: "result", output: "", outputTruncated: false, outputBytes: 0 }),
	});
	assert.match(empty.content[0].text, /empty filtered result/);
	assert.match(empty.content[0].text, /resolved and outdated threads are included/);
});

test("pr threads: display clipping keeps metadata and notices complete", async () => {
	const huge = thread(1, { comments: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 1, body: "界🙂".repeat(API_DISPLAY_CAP) }] } });
	const result = await run(threadsParams, requester([() => response(threadsPage([huge], false, null))]));
	assert.equal(result.details.output_truncated, true);
	assert.match(result.content[0].text, /^output_truncated: true$/m);
	assert.match(result.content[0].text, /NOT the complete result/);
	assert.match(result.content[0].text, /source_complete: true/);
	assert.match(result.content[0].text, /notice: resolved and outdated threads are included/);
	assert.ok(!result.content[0].text.includes("\uFFFD"));
});

test("pr threads: a continuation that cannot be encoded is an error with a notice", async () => {
	const longRepo = `${"a".repeat(4000)}/r`;
	const api = requester(Array.from({ length: MAX_PAGES_PER_SOURCE }, (_, i) => () => response(threadsPage([thread(i + 1)], true, `CURSOR_${i + 1}`))));
	const result = await run({ subcommand: "pr threads", repo: longRepo, pr: 123 }, api);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /continuation could not be encoded/);
	assert.equal(result.details.continuation, undefined);
});

// ── pr batch (multi-target PR read) ────────────────────────────────────────

/** The envelope array is the data block; split at the stable `data:` line. */
function batchEnvelopes(result: ApiToolResult): unknown {
	const at = result.content[0].text.indexOf("\ndata:\n");
	assert.ok(at !== -1, "expected a data boundary");
	return JSON.parse(result.content[0].text.slice(at + "\ndata:\n".length));
}

function plainOk(value: unknown): () => GhPlainResult {
	return () => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
}

function plainFail(exitCode: number | null, stderr: string): () => GhPlainResult {
	return () => ({ exitCode, stdout: "", stderr });
}

/** A `gh auth status --json hosts` payload reporting exactly these logins. */
const statusFor = (logins: string[]): (() => GhPlainResult) => () => ({
	exitCode: 0,
	stdout: JSON.stringify({ hosts: { "github.com": logins.map((login) => ({ login, active: false })) } }),
	stderr: "",
});

/** A `gh auth status --json hosts` payload preserving each entry's `state`. */
const statusEntriesFor = (entries: Array<{ login: string; state?: string }>): (() => GhPlainResult) => () => ({
	exitCode: 0,
	stdout: JSON.stringify({ hosts: { "github.com": entries.map((entry) => ({ active: false, ...entry })) } }),
	stderr: "",
});

/** A `gh auth token --user <login>` payload. */
const tokenFor = (token: string): (() => GhPlainResult) => () => ({ exitCode: 0, stdout: `${token}\n`, stderr: "" });

const BATCH_DEFAULT_FIELDS =
	"number,title,state,isDraft,url,updatedAt,headRefName,reviewDecision,mergeStateStatus,mergeable";

test("pr batch: one plain gh pr view per target, envelopes in input order, default fields", async () => {
	const api = requester([]);
	api.plainScript = [plainOk({ number: 123, title: "a" }), plainOk({ number: 45, title: "b" })];
	const result = await run({ subcommand: "pr batch", targets: ["owner/repo#123", "other/repo#45"] }, api);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.deepEqual(api.requests, [], "no REST request");
	assert.deepEqual(api.graphqlCalls, [], "no GraphQL request");
	assert.deepEqual(api.plainCalls.map((call) => call.argv), [
		["pr", "view", "--json", BATCH_DEFAULT_FIELDS, "-R", "owner/repo", "123"],
		["pr", "view", "--json", BATCH_DEFAULT_FIELDS, "-R", "other/repo", "45"],
	]);
	assert.deepEqual(batchEnvelopes(result), [
		{ target: "owner/repo#123", ok: true, data: { number: 123, title: "a" } },
		{ target: "other/repo#45", ok: true, data: { number: 45, title: "b" } },
	]);
	assert.match(result.content[0].text, /targets: 2/);
	assert.equal(result.details["account"], "(active)");
	assert.equal(result.details["failures"], undefined);
});

test("pr batch: caller fields are joined in order and passed verbatim", async () => {
	const api = requester([]);
	api.plainScript = [plainOk({ number: 1 })];
	await run({ subcommand: "pr batch", targets: ["owner/repo#1"], fields: ["number", "state", "files"] }, api);
	assert.deepEqual(api.plainCalls[0]!.argv, ["pr", "view", "--json", "number,state,files", "-R", "owner/repo", "1"]);
});

test("pr batch: a failed target keeps its siblings and does not fail the call", async () => {
	const message = "GraphQL: Could not resolve to a PullRequest with the number of 2. (repository.pullRequest)";
	const api = requester([]);
	api.plainScript = [plainOk({ number: 1 }), plainFail(1, message), plainOk({ number: 3 })];
	const result = await run({ subcommand: "pr batch", targets: ["o/r#1", "o/r#2", "o/r#3"] }, api);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.deepEqual(batchEnvelopes(result), [
		{ target: "o/r#1", ok: true, data: { number: 1 } },
		{ target: "o/r#2", ok: false, error: { exitCode: 1, message } },
		{ target: "o/r#3", ok: true, data: { number: 3 } },
	]);
	assert.equal(result.details["failures"], "1 of 3 targets failed");
});

test("pr batch: every target failing sets isError", async () => {
	const api = requester([]);
	api.plainScript = [plainFail(1, "boom"), plainFail(1, "boom")];
	const result = await run({ subcommand: "pr batch", targets: ["o/r#1", "o/r#2"] }, api);
	assert.equal(result.isError, true);
	assert.equal(result.details["failures"], "2 of 2 targets failed");
});

test("pr batch: a non-JSON success body becomes a per-target error", async () => {
	const api = requester([]);
	api.plainScript = [() => ({ exitCode: 0, stdout: "not json", stderr: "" })];
	const result = await run({ subcommand: "pr batch", targets: ["o/r#1"] }, api);
	assert.equal(result.isError, true);
	assert.deepEqual(batchEnvelopes(result), [
		{ target: "o/r#1", ok: false, error: { exitCode: null, message: "gh pr view did not return JSON" } },
	]);
});

test("pr batch: a tool-level stop on one target does not stop the batch", async () => {
	const api = requester([]);
	api.plainScript = [
		() => ({ exitCode: null, stdout: "", stderr: "shared 30000 ms deadline exceeded before request" }),
		plainOk({ number: 2 }),
	];
	const result = await run({ subcommand: "pr batch", targets: ["o/r#1", "o/r#2"] }, api);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.deepEqual(batchEnvelopes(result), [
		{ target: "o/r#1", ok: false, error: { exitCode: null, message: "shared 30000 ms deadline exceeded before request" } },
		{ target: "o/r#2", ok: true, data: { number: 2 } },
	]);
});

test("pr batch: an unknown --json field aborts the remaining targets as not attempted", async () => {
	const message = "unknown JSON field: \"nope\"";
	const api = requester([]);
	api.plainScript = [plainFail(1, message)];
	const result = await run({ subcommand: "pr batch", targets: ["o/r#1", "o/r#2", "o/r#3"] }, api);
	assert.equal(api.plainCalls.length, 1, "the abort stops later children");
	assert.deepEqual(batchEnvelopes(result), [
		{ target: "o/r#1", ok: false, error: { exitCode: 1, message } },
		{ target: "o/r#2", ok: false, error: { exitCode: null, message: "not attempted: an earlier target failed with an unknown --json field" } },
		{ target: "o/r#3", ok: false, error: { exitCode: null, message: "not attempted: an earlier target failed with an unknown --json field" } },
	]);
});

test("pr batch: jq applies once to the envelope array", async () => {
	const api = requester([]);
	api.plainScript = [plainOk({ number: 1, title: "x" }), plainOk({ number: 2, title: "y" })];
	const result = await run(
		{ subcommand: "pr batch", targets: ["o/r#1", "o/r#2"], jq: "[.[] | select(.ok) | .target] | length" },
		api,
		{ jqRun: async () => ({ kind: "result", output: "2", outputTruncated: false, outputBytes: 1 }) },
	);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.match(result.content[0].text, /\ndata:\n2$/);
});

test("pr batch: a named account is resolved for its targets, which carry the token and never leak it", async () => {
	const secret = "ghp_secrettokenvalue";
	const api = requester([]);
	api.plainScript = [statusFor(["lucaspimentel"]), tokenFor(secret), plainFail(1, `bad credentials: ${secret}`)];
	// Requested in a different case: gh's own spelling is what the token is
	// resolved for and what the head and the details both report.
	const result = await run({ subcommand: "pr batch", targets: ["o/r#1"], account: "LucasPimentel" }, api);
	assert.deepEqual(api.plainCalls[0]!.argv, ["auth", "status", "--json", "hosts"]);
	assert.deepEqual(api.plainCalls[1]!.argv, ["auth", "token", "--user", "lucaspimentel"]);
	for (const call of api.plainCalls.slice(2)) assert.deepEqual(call.env, { GH_TOKEN: secret });
	assert.match(result.content[0].text, /^account: lucaspimentel$/m);
	assert.equal(result.details["account"], "lucaspimentel");
	assert.ok(!result.content[0].text.includes(secret), "the token never reaches the rendered result");
	assert.match(result.content[0].text, /\[redacted\]/);
	// No value in `details` carries the token today, so this pins the invariant
	// rather than exercising the redaction branch.
	assert.ok(!JSON.stringify(result.details).includes(secret), "the token never reaches the details");
});

// ── account on every API operation (one shared resolution) ──────────────────

test("account: any operation resolves it once and its children carry the token", async () => {
	const secret = "ghp_secrettokenvalue";
	const api = jsonScript([["repos/o/r", { full_name: "o/r" }]]);
	api.plainScript = [statusFor(["lucaspimentel"]), tokenFor(secret)];
	const result = await run({ subcommand: "repo metadata", repo: "o/r", account: "lucaspimentel" }, api);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.deepEqual(
		api.plainCalls.map((call) => call.argv),
		[
			["auth", "status", "--json", "hosts"],
			["auth", "token", "--user", "lucaspimentel"],
		],
	);
	// The runner applies these overrides to its REST and GraphQL children too
	// (tests/gh-read-api-spawn.test.mts covers the child env itself).
	assert.deepEqual(api.attachedEnv, { GH_TOKEN: secret });
	assert.equal(result.details["account"], "lucaspimentel");
	assert.ok(!result.content[0].text.includes(secret), "the token never reaches the rendered result");
	assert.ok(!JSON.stringify(result.details).includes(secret), "the token never reaches the details");
});

test("account: an EMU login validates, resolves, and reports gh's canonical spelling", async () => {
	const api = jsonScript([["repos/o/r", { full_name: "o/r" }]]);
	api.plainScript = [statusFor(["lucas-pimentel_ddog"]), tokenFor("ghp_emu")];
	const result = await run({ subcommand: "repo metadata", repo: "o/r", account: "Lucas-Pimentel_DDOG" }, api);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.deepEqual(api.plainCalls[1]!.argv, ["auth", "token", "--user", "lucas-pimentel_ddog"]);
	assert.equal(result.details["account"], "lucas-pimentel_ddog");
});

test("account: omitted means no resolution child and no injected token", async () => {
	const api = jsonScript([["repos/o/r", { full_name: "o/r" }]]);
	const result = await run({ subcommand: "repo metadata", repo: "o/r" }, api);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.deepEqual(api.plainCalls, []);
	assert.deepEqual(api.attachedEnv, {});
	assert.equal(result.details["account"], undefined);
});

test("account: an unknown login fails before any operation child, listing what gh holds", async () => {
	for (const params of [
		{ subcommand: "pr threads", repo: "o/r", pr: 1, account: "someone" },
		{ subcommand: "pr batch", targets: ["o/r#1"], account: "someone" },
	]) {
		const api = requester([]);
		api.plainScript = [statusFor(["lucaspimentel", "lucas-pimentel_ddog"])];
		const result = await run(params, api);
		assert.equal(result.isError, true);
		assert.match(
			result.content[0].text,
			/account 'someone' is not an authenticated github.com login \(authenticated: lucaspimentel, lucas-pimentel_ddog\)/,
		);
		assert.equal(api.plainCalls.length, 1, "only the auth status child runs");
		assert.deepEqual(api.graphqlCalls, [], "no operation child runs");
		assert.deepEqual(api.requests, [], "no operation child runs");
	}
});

test("account: gh auth status failing passes its diagnostic through", async () => {
	const api = requester([]);
	api.plainScript = [() => ({ exitCode: 1, stdout: "", stderr: "auth status exploded" })];
	const result = await run({ subcommand: "pr threads", repo: "o/r", pr: 1, account: "lucaspimentel" }, api);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /gh auth status failed for account 'lucaspimentel': auth status exploded/);
});

test("account: a login gh marks state error is matchable but not listed as authenticated", async () => {
	const api = requester([]);
	api.plainScript = [statusEntriesFor([{ login: "lucaspimentel", state: "success" }, { login: "broken", state: "error" }])];
	const result = await run({ subcommand: "pr threads", repo: "o/r", pr: 1, account: "someone" }, api);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /authenticated: lucaspimentel\)/);
	assert.ok(!result.content[0].text.includes("broken"), "the error-state login is not offered as authenticated");
});

test("account: token resolution failure surfaces gh's bounded diagnostic", async () => {
	const api = requester([]);
	api.plainScript = [statusFor(["lucaspimentel"]), plainFail(1, "no oauth token found for github.com account lucaspimentel")];
	const result = await run({ subcommand: "repo metadata", repo: "o/r", account: "lucaspimentel" }, api);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /could not resolve a token for account 'lucaspimentel': no oauth token found/);
	assert.equal(api.plainCalls.length, 2, "the token-resolution child runs");
	assert.deepEqual(api.requests, [], "no operation child runs");
});

test("account: an oversized resolution diagnostic is truncated", async () => {
	const api = requester([]);
	api.plainScript = [statusFor(["lucaspimentel"]), plainFail(1, "e".repeat(600))];
	const result = await run({ subcommand: "repo metadata", repo: "o/r", account: "lucaspimentel" }, api);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /diagnostic truncated/);
	assert.ok(!result.content[0].text.includes("e".repeat(513)), "the diagnostic is bounded");
	assert.deepEqual(api.requests, [], "no operation child runs");
});

test("account: an error-state login gh still holds a token for proceeds to the operation", async () => {
	const stale = `gho_${"b".repeat(36)}`;
	const api = requester([() => response(JSON.stringify({ full_name: "o/r" }))]);
	api.plainScript = [statusEntriesFor([{ login: "lucaspimentel", state: "error" }]), tokenFor(stale)];
	const result = await run({ subcommand: "repo metadata", repo: "o/r", account: "lucaspimentel" }, api);
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.equal(api.requests.length, 1, "resolution succeeds and the operation's own request runs");
	assert.ok(!result.content[0].text.includes(stale), "the token never reaches the rendered result");
});

test("account: a failing resolution diagnostic is redacted by shape and by ambient token", async () => {
	const shape = `gho_${"a".repeat(36)}`;
	const ambient = "ambient-secret-token-value";
	const previous = process.env["GH_TOKEN"];
	process.env["GH_TOKEN"] = ambient;
	try {
		const api = requester([]);
		api.plainScript = [plainFail(1, `auth status is unhappy with ${shape} and ${ambient}`)];
		const result = await run({ subcommand: "repo metadata", repo: "o/r", account: "lucaspimentel" }, api);
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /\[redacted\]/);
		assert.ok(!result.content[0].text.includes(shape), "the token shape is redacted");
		assert.ok(!result.content[0].text.includes(ambient), "an ambient token is redacted");
		assert.ok(!JSON.stringify(result.details).includes(ambient), "the token never reaches the details");
	} finally {
		if (previous === undefined) delete process.env["GH_TOKEN"];
		else process.env["GH_TOKEN"] = previous;
	}
});

test("account: a non-string account in a continuation payload is rejected by every operation", async () => {
	const source = { page: 11, done: false };
	const crafted: Array<[Record<string, unknown>, Record<string, unknown>]> = [
		[{ subcommand: "issue comments", repo: "OWNER/REPO", issue: 123 }, { v: 1, op: "issue comments", repo: "OWNER/REPO", issue: 123, perPage: PAGE_SIZE, source, account: 123 }],
		[{ subcommand: "issue timeline", repo: "OWNER/REPO", issue: 123 }, { v: 1, op: "issue timeline", repo: "OWNER/REPO", issue: 123, perPage: PAGE_SIZE, source, account: 123 }],
		[{ subcommand: "pr comments", repo: "OWNER/REPO", pr: 123 }, { v: 1, op: "pr comments", repo: "OWNER/REPO", pr: 123, perPage: PAGE_SIZE, source, account: 123 }],
		[{ subcommand: "pr threads", repo: "OWNER/REPO", pr: 123 }, { v: 1, op: "pr threads", repo: "OWNER/REPO", pr: 123, first: PAGE_SIZE, cursor: null, account: 123 }],
		[{ subcommand: "commit checks", repo: "o/r", ref: "main" }, { v: 1, op: "commit checks", repo: "o/r", ref: "main", sha: "a".repeat(40), checks: source, statuses: source, account: 123 }],
		[{ subcommand: "advisory view", id: "CVE-2026-111943" }, { v: 1, op: "advisory view", id: "CVE-2026-111943", type: "reviewed", advisories: source, account: 123 }],
	];
	for (const [params, payload] of crafted) {
		const api = requester([]);
		const continuation = Buffer.from(JSON.stringify(payload)).toString("base64url");
		const result = await run({ ...params, continuation }, api);
		assert.equal(result.isError, true, `${String(params["subcommand"])} must reject a non-string account`);
		assert.match(result.content[0].text, /continuation/, `${String(params["subcommand"])} reports a continuation mismatch`);
		assert.deepEqual(api.requests, [], `${String(params["subcommand"])} must not spawn a request`);
	}
});

test("account: a continuation binds the account it was started under", async () => {
	const secret = "ghp_secrettokenvalue";
	// (a) A ten-page run under an account records that account in its token.
	const api = requester(Array.from({ length: MAX_PAGES_PER_SOURCE }, (_, i) => () => response(JSON.stringify([{ id: i + 1 }]), linkHeader(i + 2, ISSUE_ENDPOINT, "per_page=100"))));
	api.plainScript = [statusFor(["lucaspimentel"]), tokenFor(secret)];
	const first = await run({ ...issueParams, account: "lucaspimentel" }, api);
	assert.equal(first.isError, undefined, first.content[0].text);
	assert.equal(first.details.account, "lucaspimentel");
	assert.equal(issuePosition(first).account, "lucaspimentel");

	// (b) The same token resumes under a case-different spelling of that account.
	const sameAccount = requester([() => response('[{"id":11}]')]);
	sameAccount.plainScript = [statusFor(["lucaspimentel"]), tokenFor(secret)];
	const resumed = await run({ ...issueParams, account: "LucasPimentel", continuation: first.details.continuation }, sameAccount);
	assert.equal(resumed.isError, undefined, resumed.content[0].text);
	assert.deepEqual(sameAccount.requests, [`${ISSUE_ENDPOINT}?per_page=100&page=11`]);

	// (c) A different account is rejected before any operation request.
	const otherAccount = requester([]);
	otherAccount.plainScript = [statusFor(["lucas-pimentel_ddog"]), tokenFor(secret)];
	const mismatch = await run({ ...issueParams, account: "lucas-pimentel_ddog", continuation: first.details.continuation }, otherAccount);
	assert.equal(mismatch.isError, true);
	assert.match(mismatch.content[0].text, /continuation does not match this invocation/);
	assert.deepEqual(otherAccount.requests, [], "no operation request runs");

	// (d) Absent binds absent: an account-less token rejects an account, and an
	// account-scoped token rejects an account-less call.
	const literalWithAccount = requester([]);
	literalWithAccount.plainScript = [statusFor(["lucaspimentel"]), tokenFor(secret)];
	const literalRejected = await run({ ...issueParams, account: "lucaspimentel", continuation: LITERAL_ISSUE_TOKEN }, literalWithAccount);
	assert.equal(literalRejected.isError, true);
	assert.match(literalRejected.content[0].text, /continuation does not match this invocation/);
	assert.deepEqual(literalWithAccount.requests, [], "no operation request runs");

	const scopedWithoutAccount = requester([]);
	const scopedRejected = await run({ ...issueParams, continuation: first.details.continuation }, scopedWithoutAccount);
	assert.equal(scopedRejected.isError, true);
	assert.match(scopedRejected.content[0].text, /continuation does not match this invocation/);
	assert.deepEqual(scopedWithoutAccount.requests, [], "no operation request runs");
});

// ── Structured failure reasons (compact result rows) ─────────────────────────

test("failure reason: the diagnostic, not the summary line, becomes failureReason", async () => {
	const result = await run({ subcommand: "repo metadata", repo: "o/r" }, requester([() => error("Not Found", 404)]));
	assert.equal(result.isError, true);
	assert.equal(result.details["failureReason"], "metadata read failed: Not Found (HTTP 404)");
	// The model-facing text is unchanged: the summary is still the first line and
	// the diagnostic is still the notice line, so only a collapsed row changes.
	assert.ok(result.content[0].text.startsWith("gh_read api: repo metadata o/r\n"), result.content[0].text);
	assert.ok(result.content[0].text.includes("notice: metadata read failed: Not Found (HTTP 404)"), result.content[0].text);
});

test("failure reason: an all-failed pr batch reports its failure count", async () => {
	const api = requester([]);
	api.plainScript = [
		() => ({ exitCode: 1, stdout: "", stderr: "gh: could not resolve host\n" }),
		() => ({ exitCode: 1, stdout: "", stderr: "gh: could not resolve host\n" }),
	];
	const result = await run({ subcommand: "pr batch", targets: ["o/r#1", "o/r#2"] }, api);
	assert.equal(result.isError, true);
	assert.equal(result.details["failureReason"], "2 of 2 targets failed");
	assert.ok(result.content[0].text.includes("2 of 2 targets failed"), result.content[0].text);
});

// ── job logs ─────────────────────────────────────────────────────────────────

test("job logs: single windowed request, head metadata, standing notice, no output_truncated", async () => {
	const api = requester([
		() => logResponse("line1\nline2\n", { text: "line1\nline2\n", bodyBytes: 12, retainedBytes: 12, omittedBytes: 0, windowed: false }),
	]);
	const result = await run({ subcommand: "job logs", repo: "o/r", job_id: "121616708699" }, api);
	assert.equal(result.isError, undefined);
	assert.deepEqual(api.requests, ["repos/o/r/actions/jobs/121616708699/logs"]);
	assert.deepEqual(api.requestOptions, [{ retention: "window" }]);
	assert.equal(api.graphqlCalls.length, 0);
	assert.equal(api.plainCalls.length, 0);
	const text = result.content[0].text;
	assert.ok(text.startsWith("gh_read api: job logs o/r 121616708699\nrepo: o/r\njob_id: 121616708699\nhttp_status: 200\nbody_bytes: 12\nretained_bytes: 12\nomitted_bytes: 0\nwindowed: false\n"));
	assert.ok(text.includes("notice: one job's raw log with runner timestamps; unlike run view --log, lines carry no job or step name prefixes\n"));
	assert.ok(text.endsWith("\ndata:\nline1\nline2\n"));
	assert.equal(text.includes("output_truncated"), false);
	assert.equal("output_truncated" in result.details, false);
});

test("job logs: windowed response surfaces windowed and omitted_bytes", async () => {
	const body = "HEAD\n[gh_read: 500 bytes omitted, showing first and last 50 KiB]\nTAIL";
	const api = requester([
		() => logResponse(body, { text: body, bodyBytes: 102900, retainedBytes: 102400, omittedBytes: 500, windowed: true }),
	]);
	const result = await run({ subcommand: "job logs", repo: "o/r", job_id: "42" }, api);
	assert.equal(result.isError, undefined);
	assert.equal(result.details["windowed"], true);
	assert.equal(result.details["omitted_bytes"], 500);
	assert.ok(result.content[0].text.endsWith(`\ndata:\n${body}`));
});

test("job logs: empty 200 body succeeds with empty-log notice", async () => {
	const api = requester([
		() => logResponse("", { text: "", bodyBytes: 0, retainedBytes: 0, omittedBytes: 0, windowed: false }),
	]);
	const result = await run({ subcommand: "job logs", repo: "o/r", job_id: "42" }, api);
	assert.equal(result.isError, undefined);
	assert.ok(result.content[0].text.includes("notice: no log output for this job"));
});

test("job logs: 404 and 403 pass through verbatim with failureReason and retained XML/body", async () => {
	const xml = "<Error><Code>BlobNotFound</Code></Error>";
	const api404 = requester([
		() => ({
			kind: "error",
			reason: "gh api exited with code 1",
			httpStatus: 404,
			window: { text: xml, bodyBytes: xml.length, retainedBytes: xml.length, omittedBytes: 0, windowed: false },
		}),
	]);
	const r404 = await run({ subcommand: "job logs", repo: "o/r", job_id: "42" }, api404);
	assert.equal(r404.isError, true);
	assert.equal(api404.requests.length, 1);
	assert.equal(r404.details["http_status"], 404);
	assert.equal(r404.details["failureReason"], "job logs read failed: gh api exited with code 1 (HTTP 404)");
	assert.ok(r404.content[0].text.endsWith(`\ndata:\n${xml}`));

	const api403 = requester([
		() => ({
			kind: "error",
			reason: "gh api exited with code 1",
			httpStatus: 403,
			window: { text: "Forbidden", bodyBytes: 9, retainedBytes: 9, omittedBytes: 0, windowed: false },
		}),
	]);
	const r403 = await run({ subcommand: "job logs", repo: "o/r", job_id: "42" }, api403);
	assert.equal(r403.isError, true);
	assert.equal(api403.requests.length, 1);
	assert.equal(r403.details["http_status"], 403);
	assert.equal(r403.details["failureReason"], "job logs read failed: gh api exited with code 1 (HTTP 403)");
});

test("job logs: deadline and window-less errors preserve retained text when present", async () => {
	const api1 = requester([
		() => ({
			kind: "error",
			reason: "shared 30000 ms deadline exceeded mid-request",
			interrupted: true,
			window: { text: "partial-log", bodyBytes: 11, retainedBytes: 11, omittedBytes: 0, windowed: false },
		}),
	]);
	const r1 = await run({ subcommand: "job logs", repo: "o/r", job_id: "42" }, api1);
	assert.equal(r1.isError, true);
	assert.ok(r1.content[0].text.endsWith("\ndata:\npartial-log"));

	const api2 = requester([() => error("cancelled before request")]);
	const r2 = await run({ subcommand: "job logs", repo: "o/r", job_id: "42" }, api2);
	assert.equal(r2.isError, true);
	assert.ok(r2.content[0].text.endsWith("\ndata:\n"));
});

test("job logs: account resolves token once and scrubs it from log output", async () => {
	const secret = "ghp_secret_job_log_token_123456";
	const api = requester([
		() => logResponse(`token=${secret}`, { text: `token=${secret}`, bodyBytes: 6 + secret.length, retainedBytes: 6 + secret.length, omittedBytes: 0, windowed: false }),
	]);
	api.plainScript = [
		() => ({ exitCode: 0, stdout: JSON.stringify({ hosts: { "github.com": [{ login: "lucaspimentel", state: "success", active: true }] } }), stderr: "" }),
		() => ({ exitCode: 0, stdout: `${secret}\n`, stderr: "" }),
	];
	const result = await run({ subcommand: "job logs", repo: "o/r", job_id: "42", account: "lucaspimentel" }, api);
	assert.equal(result.isError, undefined);
	assert.equal(result.content[0].text.includes(secret), false);
	assert.ok(result.content[0].text.includes("token=[redacted]"));
});
