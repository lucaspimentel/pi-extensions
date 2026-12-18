// Network-free tests for gh_write (extensions/gh-read/write.ts, adapters.ts,
// account.ts, and api-spawn.ts write transports) plus Guard integration.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import guardExtension from "../extensions/guard/index.ts";
import { ALL_PROFILES } from "../extensions/guard/policy/profiles.ts";
import { structuredPromptTitle } from "../extensions/guard/prompt-flow.ts";
import ghReadExtension from "../extensions/gh-read/index.ts";
import {
	ghWriteAdapter,
	ghWriteQueueKey,
	ghWriteSubject,
	normalizeGhWrite,
} from "../extensions/gh-read/adapters.ts";
import { GhApiRunner, setApiSpawnOverride } from "../extensions/gh-read/api-spawn.ts";
import { GhWriteQueue, runGhWriteTool } from "../extensions/gh-read/write.ts";

interface FakeChild extends EventEmitter {
	stdin: PassThrough;
	stdout: EventEmitter;
	stderr: EventEmitter;
	signals: string[];
	stdinText: string;
	kill(signal?: NodeJS.Signals): boolean;
}

function makeFakeChild(): FakeChild {
	const child = new EventEmitter() as FakeChild;
	child.stdin = new PassThrough();
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.signals = [];
	child.stdinText = "";
	const chunks: Buffer[] = [];
	child.stdin.on("data", (chunk: Buffer) => {
		chunks.push(chunk);
		child.stdinText = Buffer.concat(chunks).toString("utf8");
	});
	child.kill = (sig = "SIGTERM") => {
		child.signals.push(sig);
		return true;
	};
	return child;
}

function httpReply(child: FakeChild, status: number, body: string, code = 0, stderr = ""): void {
	if (stderr.length > 0) child.stderr.emit("data", Buffer.from(stderr));
	child.stdout.emit("data", Buffer.from(`HTTP/1.1 ${status} Status\r\n\r\n${body}`));
	child.emit("close", code, null);
}

function plainReply(child: FakeChild, stdout: string, code = 0, stderr = ""): void {
	if (stderr.length > 0) child.stderr.emit("data", Buffer.from(stderr));
	if (stdout.length > 0) child.stdout.emit("data", Buffer.from(stdout));
	child.emit("close", code, null);
}

interface RecordedSpawn {
	cmd: string;
	argv: string[];
	env: Record<string, string | undefined>;
	stdinText: () => string;
}

async function withMockSpawns(
	handler: (child: FakeChild, info: { cmd: string; argv: string[]; env: Record<string, string | undefined> }, index: number) => void,
	fn: (spawns: RecordedSpawn[]) => Promise<void>,
): Promise<void> {
	const spawns: RecordedSpawn[] = [];
	setApiSpawnOverride(((cmd: string, argv: string[], options: { env?: Record<string, string | undefined> }) => {
		const child = makeFakeChild();
		const index = spawns.length;
		const env = { ...(options?.env ?? {}) };
		spawns.push({ cmd, argv: [...argv], env, stdinText: () => child.stdinText });
		queueMicrotask(() => handler(child, { cmd, argv: [...argv], env }, index));
		return child as never;
	}) as never);
	try {
		await fn(spawns);
	} finally {
		setApiSpawnOverride(null);
	}
}

test("normalizeGhWrite and ghWriteAdapter validate every action and compute subjects and queue keys", () => {
	const reply = normalizeGhWrite({ action: "reply", repo: "DataDog/dd-trace-dotnet", pr: 42, comment_id: "PRRC_kwDO1234", body: "Fixed", account: "Lucas-Pimentel_ddog" });
	assert.equal(ghWriteSubject(reply), "reply:datadog/dd-trace-dotnet#42:lucas-pimentel_ddog");

	const resolve = normalizeGhWrite({ action: "resolve", repo: "DataDog/dd-trace-dotnet", pr: 42, thread_id: "PRRT_kwDO5678" });
	assert.equal(ghWriteSubject(resolve), "resolve:datadog/dd-trace-dotnet#42");
	// Same remote PR across two accounts shares the queue key.
	assert.equal(ghWriteQueueKey(reply), ghWriteQueueKey(resolve));

	const review = normalizeGhWrite({ action: "submit_review", repo: "o/r", pr: 7, event: "APPROVE", commit_id: "abcdef1" });
	assert.equal(review.body, undefined);
	assert.equal(ghWriteSubject(review), "submit_review:o/r#7");

	const create = normalizeGhWrite({ action: "pr_create", repo: "DataDog/Repo", title: "Add feature", head: "Feat/X", base: "main", draft: true, account: "LucasPimentel" });
	assert.equal(ghWriteSubject(create), "pr_create:datadog/repo:Feat/X->main:lucaspimentel");
	assert.equal(ghWriteQueueKey(create), "datadog/repo|create:Feat/X->main");

	const rerun = normalizeGhWrite({ action: "run_rerun", repo: "o/r", run_id: "9007199254740993", failed_only: true });
	assert.equal(rerun.runId, "9007199254740993");
	assert.equal(ghWriteSubject(rerun), "run_rerun:o/r#run-9007199254740993");

	const call = ghWriteAdapter({ action: "pr_merge", repo: "o/r", pr: 9, merge_method: "squash", sha: "1234567" }, "/tmp");
	assert.deepEqual(call.effects, [{ kind: "remote-write", subject: "pr_merge:o/r#9", label: "merge PR", targets: ["o/r#9"] }]);
	assert.match(call.identity, /squash/);
});

test("normalizeGhWrite rejects malformed, missing, no-op, and unexpected parameters", () => {
	const cases: Array<[unknown, RegExp]> = [
		["not-an-object", /must be an object/],
		[{ action: "unknown", repo: "o/r" }, /unknown action/],
		[{ action: "pr_comment", repo: "github.com/o/r", pr: 1, body: "x" }, /OWNER\/REPO/],
		[{ action: "pr_comment", repo: "o/..", pr: 1, body: "x" }, /invalid repository name/],
		[{ action: "pr_comment", repo: "o/r", pr: 1, body: "x", account: "-bad" }, /account/],
		[{ action: "pr_comment", repo: "o/r", pr: 0, body: "x" }, /positive safe integer/],
		[{ action: "pr_comment", repo: "o/r", pr: 1, body: "   " }, /non-empty/],
		[{ action: "pr_comment", repo: "o/r", pr: 1, body: "ok", extra: 1 }, /unexpected parameter/],
		[{ action: "reply", repo: "o/r", pr: 1, comment_id: "123", body: "ok" }, /comment_id/],
		[{ action: "resolve", repo: "o/r", pr: 1, thread_id: "PRRC_kwDO1234" }, /PRRT_/],
		[{ action: "submit_review", repo: "o/r", pr: 1, event: "COMMENT" }, /body.*required/],
		[{ action: "submit_review", repo: "o/r", pr: 1, event: "APPROVE", body: "" }, /non-empty/],
		[{ action: "submit_review", repo: "o/r", pr: 1, event: "APPROVE", commit_id: "xyz" }, /hexadecimal SHA/],
		[{ action: "pr_edit", repo: "o/r", pr: 1 }, /requires at least one/],
		[{ action: "pr_edit", repo: "o/r", pr: 1, state: "merged" }, /open.*closed/],
		[{ action: "pr_create", repo: "o/r", title: "T", head: "bad ref", base: "main" }, /whitespace/],
		[{ action: "pr_merge", repo: "o/r", pr: 1, merge_method: "fast-forward" }, /merge, squash, or rebase/],
		[{ action: "run_rerun", repo: "o/r", run_id: "012" }, /run_id/],
	];
	for (const [input, pattern] of cases) {
		assert.throws(() => normalizeGhWrite(input), pattern);
	}
});

test("GhApiRunner mutate and graphqlJson transport JSON over stdin, omit --input on bodiless POST, and survive EPIPE", async () => {
	const longBody = "a".repeat(700);
	await withMockSpawns(
		(child, info, idx) => {
			if (idx === 0) {
				assert.ok(info.argv.includes("--method"));
				assert.equal(info.argv[info.argv.indexOf("--method") + 1], "POST");
				assert.ok(info.argv.includes("--input"));
				assert.equal(info.argv[info.argv.indexOf("--input") + 1], "-");
				assert.equal(JSON.parse(child.stdinText).body, longBody);
				httpReply(child, 201, JSON.stringify({ id: 99 }));
			} else if (idx === 1) {
				assert.ok(!info.argv.includes("--input"), "bodiless POST omits --input -");
				httpReply(child, 204, "");
			} else {
				// Simulate child closing immediately before stdin finishes draining (EPIPE-safe).
				child.stdin.destroy();
				httpReply(child, 422, JSON.stringify({ message: "Validation Failed" }), 1, "gh: Validation Failed");
			}
		},
		async () => {
			const runner = new GhApiRunner();
			const post = await runner.mutate("POST", "repos/o/r/issues/1/comments", { body: longBody });
			assert.equal(post.kind, "response");
			const bodiless = await runner.mutate("POST", "repos/o/r/actions/runs/5/rerun");
			assert.equal(bodiless.kind, "response");
			const epiped = await runner.mutate("PATCH", "repos/o/r/pulls/1", { title: "X" });
			assert.equal(epiped.kind, "error");
			if (epiped.kind === "error") assert.equal(epiped.httpStatus, 422);
		},
	);
});

test("reply verifies PRRC_ and numeric comment membership against repo + pr before mutating", async () => {
	// PRRC_ belonging to matching repo (case-insensitive) + pr succeeds.
	await withMockSpawns(
		(child, info, idx) => {
			if (idx === 0) {
				assert.ok(info.argv.includes("graphql"));
				httpReply(child, 200, JSON.stringify({
					data: {
						node: {
							__typename: "PullRequestReviewComment",
							fullDatabaseId: "2500000000",
							pullRequest: { number: 12, repository: { nameWithOwner: "datadog/dd-trace-dotnet" } },
						},
					},
				}));
			} else {
				assert.equal(info.argv.at(-1), "repos/DataDog/dd-trace-dotnet/pulls/12/comments");
				assert.deepEqual(JSON.parse(child.stdinText), { body: "Done", in_reply_to: 2500000000 });
				httpReply(child, 201, JSON.stringify({ id: 777, node_id: "PRRC_new", html_url: "https://github.com/DataDog/dd-trace-dotnet/pull/12#discussion_r777" }));
			}
		},
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "reply", repo: "DataDog/dd-trace-dotnet", pr: 12, comment_id: "PRRC_kwDO1234", body: "Done" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, undefined);
			assert.equal(res.details.outcome, "applied");
			assert.equal(spawns.length, 2);
			assert.match(res.content[0].text, /"commentId":777/);
		},
	);

	// Numeric comment_id belonging to matching repo + pr succeeds.
	await withMockSpawns(
		(child, info, idx) => {
			if (idx === 0) {
				assert.equal(info.argv.at(-1), "repos/o/r/pulls/comments/2500000001");
				httpReply(child, 200, JSON.stringify({
					id: 2500000001,
					pull_request_url: "https://api.github.com/repos/o/r/pulls/12",
				}));
			} else {
				assert.deepEqual(JSON.parse(child.stdinText), { body: "Ack", in_reply_to: 2500000001 });
				httpReply(child, 201, JSON.stringify({ id: 778, node_id: "PRRC_num", html_url: "https://github.com/o/r/pull/12#discussion_r778" }));
			}
		},
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "reply", repo: "o/r", pr: 12, comment_id: 2500000001, body: "Ack" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, undefined);
			assert.equal(res.details.outcome, "applied");
			assert.equal(spawns.length, 2);
		},
	);

	// PRRC_ belonging to a different PR fails with not_applied and zero POST spawns.
	await withMockSpawns(
		(child) => {
			httpReply(child, 200, JSON.stringify({
				data: {
					node: {
						__typename: "PullRequestReviewComment",
						databaseId: 555,
						pullRequest: { number: 99, repository: { nameWithOwner: "DataDog/dd-trace-dotnet" } },
					},
				},
			}));
		},
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "reply", repo: "DataDog/dd-trace-dotnet", pr: 12, comment_id: "PRRC_kwDO1234", body: "Done" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "not_applied");
			assert.equal(spawns.length, 1);
			assert.match(res.content[0].text, /belongs to DataDog\/dd-trace-dotnet#99/);
		},
	);

	// Numeric comment_id belonging to another PR fails via GET precheck with zero POST spawns.
	await withMockSpawns(
		(child) => {
			httpReply(child, 200, JSON.stringify({
				id: 555,
				pull_request_url: "https://api.github.com/repos/o/r/pulls/88",
			}));
		},
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "reply", repo: "o/r", pr: 12, comment_id: 555, body: "Done" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "not_applied");
			assert.equal(spawns.length, 1);
			assert.match(res.content[0].text, /belongs to o\/r#88/);
		},
	);
});

test("resolve verifies PRRT_ ownership, treats already-resolved as no-op, and handles GraphQL partial results", async () => {
	// Already resolved -> already_resolved with only 1 spawn.
	await withMockSpawns(
		(child) => {
			httpReply(child, 200, JSON.stringify({
				data: {
					node: {
						__typename: "PullRequestReviewThread",
						id: "PRRT_kwDO1",
						isResolved: true,
						pullRequest: { number: 5, repository: { nameWithOwner: "o/r" } },
					},
				},
			}));
		},
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "resolve", repo: "o/r", pr: 5, thread_id: "PRRT_kwDO1" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, undefined);
			assert.equal(res.details.outcome, "already_resolved");
			assert.equal(spawns.length, 1);
		},
	);

	// GraphQL mutation exit 1 with populated thread alongside errors -> applied.
	await withMockSpawns(
		(child, _info, idx) => {
			if (idx === 0) {
				httpReply(child, 200, JSON.stringify({
					data: {
						node: {
							__typename: "PullRequestReviewThread",
							id: "PRRT_kwDO1",
							isResolved: false,
							pullRequest: { number: 5, repository: { nameWithOwner: "o/r" } },
						},
					},
				}));
			} else {
				httpReply(
					child,
					200,
					JSON.stringify({
						data: { resolveReviewThread: { thread: { id: "PRRT_kwDO1", isResolved: true } } },
						errors: [{ message: "non-fatal warning" }],
					}),
					1,
				);
			}
		},
		async () => {
			const res = await runGhWriteTool(
				{ action: "resolve", repo: "o/r", pr: 5, thread_id: "PRRT_kwDO1" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, undefined);
			assert.equal(res.details.outcome, "applied");
		},
	);

	// GraphQL errors with null mutation payload -> not_applied.
	await withMockSpawns(
		(child, _info, idx) => {
			if (idx === 0) {
				httpReply(child, 200, JSON.stringify({
					data: {
						node: {
							__typename: "PullRequestReviewThread",
							id: "PRRT_kwDO1",
							isResolved: false,
							pullRequest: { number: 5, repository: { nameWithOwner: "o/r" } },
						},
					},
				}));
			} else {
				httpReply(child, 200, JSON.stringify({ data: { resolveReviewThread: null }, errors: [{ message: "locked" }] }), 1);
			}
		},
		async () => {
			const res = await runGhWriteTool(
				{ action: "resolve", repo: "o/r", pr: 5, thread_id: "PRRT_kwDO1" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "not_applied");
			assert.match(res.content[0].text, /locked/);
		},
	);
});

test("outcome classification: 4xx/spawn/pre-abort yield not_applied; 5xx/interrupt/bad-json yield unknown without retry", async () => {
	// 409/422 -> not_applied, single spawn.
	await withMockSpawns(
		(child) => httpReply(child, 409, JSON.stringify({ message: "Head branch was modified" }), 1, "gh: Head branch was modified"),
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "pr_merge", repo: "o/r", pr: 3, merge_method: "squash", sha: "1234567" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "not_applied");
			assert.equal(res.details.httpStatus, 409);
			assert.equal(spawns.length, 1);
		},
	);

	// 502 -> unknown with verification guidance and single spawn (no retry).
	await withMockSpawns(
		(child) => httpReply(child, 502, "Bad Gateway", 1, "gh: HTTP 502"),
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "submit_review", repo: "o/r", pr: 3, event: "APPROVE" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "unknown");
			assert.equal(res.details.httpStatus, 502);
			assert.equal(spawns.length, 1);
			assert.match(res.content[0].text, /Verify with gh_read \(subcommand 'pr reviews'/);
		},
	);

	// Async ENOENT spawn error -> not_applied.
	await withMockSpawns(
		(child) => child.emit("error", new Error("spawn gh ENOENT")),
		async () => {
			const res = await runGhWriteTool(
				{ action: "pr_comment", repo: "o/r", pr: 3, body: "hi" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "not_applied");
			assert.match(res.content[0].text, /ENOENT/);
		},
	);

	// Unparseable 2xx body -> unknown.
	await withMockSpawns(
		(child) => {
			child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\nnot-json"));
			child.emit("close", 0, null);
		},
		async () => {
			const res = await runGhWriteTool(
				{ action: "pr_edit", repo: "o/r", pr: 3, title: "Updated" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "unknown");
			assert.match(res.content[0].text, /Verify with gh_read \(subcommand 'pr view'/);
		},
	);

	// Signal kill (without prior abort) -> unknown.
	await withMockSpawns(
		(child) => {
			child.emit("close", null, "SIGKILL");
		},
		async () => {
			const res = await runGhWriteTool(
				{ action: "pr_edit", repo: "o/r", pr: 3, title: "Killed" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "unknown");
			assert.match(res.content[0].text, /SIGKILL/);
		},
	);

	// REST 2xx status with nonzero gh exit -> unknown (never silently applied).
	await withMockSpawns(
		(child) => httpReply(child, 200, JSON.stringify({ id: 1 }), 1, "gh exited 1"),
		async () => {
			const res = await runGhWriteTool(
				{ action: "pr_comment", repo: "o/r", pr: 3, body: "hi" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "unknown");
		},
	);

	// Pre-aborted signal on entry -> not_applied with zero spawns.
	const preAborted = new AbortController();
	preAborted.abort();
	await withMockSpawns(
		() => {
			assert.fail("must not spawn on pre-aborted signal");
		},
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "pr_comment", repo: "o/r", pr: 3, body: "hi" },
				"/tmp",
				preAborted.signal,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "not_applied");
			assert.equal(spawns.length, 0);
		},
	);

	// Deadline timeout -> unknown with details.timedOut === true, and fork pr_create strips owner: in verify hint.
	let timeoutCallback: (() => void) | undefined;
	const fakeClock = {
		now: () => 1_000,
		setTimeout(fn: () => void, ms: number) {
			if (ms > 5_000) timeoutCallback = fn;
			return 1;
		},
		clearTimeout() {},
	};
	await withMockSpawns(
		(child) => {
			timeoutCallback?.();
			queueMicrotask(() => child.emit("close", null, "SIGTERM"));
		},
		async () => {
			const res = await runGhWriteTool(
				{ action: "pr_create", repo: "o/r", title: "T", head: "forkowner:feat", base: "main" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue(), clock: fakeClock },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "unknown");
			assert.equal(res.details.timedOut, true);
			assert.match(res.content[0].text, /'--head', 'feat'/);
		},
	);

	// Post-dispatch abort -> unknown.
	const ac = new AbortController();
	await withMockSpawns(
		(child) => {
			ac.abort();
			queueMicrotask(() => child.emit("close", null, "SIGTERM"));
		},
		async () => {
			const res = await runGhWriteTool(
				{ action: "pr_create", repo: "o/r", title: "T", head: "h", base: "main" },
				"/tmp",
				ac.signal,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "unknown");
			assert.match(res.content[0].text, /Verify with gh_read \(subcommand 'pr list'/);
		},
	);
});

test("account resolves GH_TOKEN in env (never argv), scrubs token across outcomes, and blocks unknown account", async () => {
	const secret = "ghp_superSecretTokenValue1234567890";
	await withMockSpawns(
		(child, info, idx) => {
			assert.ok(!info.argv.some((a) => a.includes(secret)), "token must never appear in argv");
			if (idx === 0) {
				plainReply(child, JSON.stringify({ hosts: { "github.com": [{ login: "Lucas-Pimentel_ddog", state: "success" }] } }));
			} else if (idx === 1) {
				plainReply(child, `${secret}\n`);
			} else {
				assert.equal(info.env["GH_TOKEN"], secret);
				httpReply(child, 500, "err", 1, `upstream error echoing ${secret}`);
			}
		},
		async () => {
			const res = await runGhWriteTool(
				{ action: "run_rerun", repo: "o/r", run_id: 42, failed_only: true, account: "lucas-pimentel_ddog" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "unknown");
			assert.equal(res.details.account, "Lucas-Pimentel_ddog");
			assert.ok(!res.content[0].text.includes(secret));
			assert.ok(!String(res.details.failureReason).includes(secret));
			assert.match(res.content[0].text, /\[redacted\]/);
		},
	);

	// Unknown account fails before any mutation spawn.
	await withMockSpawns(
		(child) => plainReply(child, JSON.stringify({ hosts: { "github.com": [{ login: "lucaspimentel", state: "success" }] } })),
		async (spawns) => {
			const res = await runGhWriteTool(
				{ action: "pr_comment", repo: "o/r", pr: 1, body: "hi", account: "missing_acct" },
				"/tmp",
				undefined,
				{ queue: new GhWriteQueue() },
			);
			assert.equal(res.isError, true);
			assert.equal(res.details.outcome, "not_applied");
			assert.equal(spawns.length, 1);
			assert.match(res.content[0].text, /not an authenticated github\.com login/);
		},
	);
});

test("GhWriteQueue serializes same-PR writes across accounts and drops cancelled queued writes before dispatch", async () => {
	const queue = new GhWriteQueue();
	const order: string[] = [];
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});

	let spawnCount = 0;
	setApiSpawnOverride(((cmd: string, argv: string[]) => {
		void cmd;
		const child = makeFakeChild();
		spawnCount += 1;
		const idx = spawnCount;
		queueMicrotask(async () => {
			if (idx === 1) {
				order.push("first-start");
				await firstGate;
				order.push("first-end");
				httpReply(child, 201, JSON.stringify({ id: 1, html_url: "u1" }));
			} else {
				order.push(`spawn-${idx}:${argv.at(-1)}`);
				httpReply(child, 201, JSON.stringify({ id: idx, html_url: `u${idx}` }));
			}
		});
		return child as never;
	}) as never);

	try {
		const p1 = runGhWriteTool({ action: "pr_comment", repo: "o/r", pr: 10, body: "one" }, "/tmp", undefined, { queue });
		const ac2 = new AbortController();
		const p2 = runGhWriteTool({ action: "pr_comment", repo: "o/r", pr: 10, body: "two" }, "/tmp", ac2.signal, { queue });
		const p3 = runGhWriteTool({ action: "pr_comment", repo: "o/r", pr: 10, body: "three" }, "/tmp", undefined, { queue });

		// Cancel queued p2 while p1 is still in flight; p2 resolves immediately as not_applied.
		ac2.abort();
		const r2 = await p2;
		assert.equal(r2.isError, true);
		assert.equal(r2.details.outcome, "not_applied");
		assert.match(r2.content[0].text, /cancelled while queued/);
		assert.deepEqual(order, ["first-start"]);

		releaseFirst();
		const [r1, r3] = await Promise.all([p1, p3]);
		assert.equal(r1.details.outcome, "applied");
		assert.equal(r3.details.outcome, "applied");
		assert.deepEqual(order, ["first-start", "first-end", "spawn-2:repos/o/r/issues/10/comments"]);
	} finally {
		setApiSpawnOverride(null);
	}
});

test("gh_write integrates with Guard remote-write policy across profiles and never offers saves", async () => {
	const home = mkdtempSync(join(tmpdir(), "gh-write-guard-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "gh-write-guard-"));
	const oldHome = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;
	try {
		const handlers = new Map<string, any[]>();
		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const api = {
			on(name: string, fn: any) {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
			registerTool(def: any) { tools.set(def.name, def); },
			registerCommand(name: string, def: any) { commands.set(name, def.handler); },
			registerShortcut() {},
			registerFlag() {},
			appendEntry() {},
			sendUserMessage() {},
			getCommands: () => [],
			getAllTools: () => [],
			getActiveTools: () => [],
			events: {
				listeners: new Map<string, any[]>(),
				on(name: string, fn: any) {
					const list = this.listeners.get(name) ?? [];
					list.push(fn);
					this.listeners.set(name, list);
				},
				emit(name: string, payload: any) {
					for (const fn of this.listeners.get(name) ?? []) fn(payload);
				},
			},
		};
		guardExtension(api as any);
		ghReadExtension(api as any);
		const ghWrite = tools.get("gh_write");
		assert.ok(ghWrite, "ghReadExtension must register gh_write");
		assert.equal(ghWrite.annotations.readOnlyHint, false);
		assert.equal(ghWrite.annotations.destructiveHint, true);

		const ctx: any = {
			cwd,
			hasUI: true,
			sessionManager: { getEntries: () => [], getSessionFile: () => undefined, getLeafId: () => undefined },
			modelRegistry: { getAvailable: () => [], getApiKey: async () => undefined },
			ui: {
				notify() {},
				setStatus() {},
				select: async () => "Allow once",
				input: async () => undefined,
			},
		};
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "guard.local.json"),
			JSON.stringify({
				allow: ["gh_write(pr_comment:o/r#5)"],
				ask: ["gh_write(pr_comment:o/r#7)"],
				deny: ["gh_write(pr_comment:o/r#8)"],
			}),
		);
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

		await withMockSpawns(
			(child) => httpReply(child, 201, JSON.stringify({ id: 101, html_url: "https://github.com/o/r/pull/5#issuecomment-101" })),
			async () => {
				for (const profile of ALL_PROFILES) {
					await commands.get("guard")(`profile ${profile}`, ctx);
					let seenOptions: string[] = [];
					ctx.ui.select = async (_title: string, options: string[]) => {
						seenOptions = options;
						return "Allow once";
					};
					const params = { action: "pr_comment", repo: "o/r", pr: 5, body: "hi" };
					if (profile === "readonly") {
						await assert.rejects(ghWrite.execute("call-1", params, undefined, undefined, ctx), /denied in readonly/i);
					} else {
						const res = await ghWrite.execute("call-1", params, undefined, undefined, ctx);
						assert.equal(res.details.outcome, "applied", profile);
					}
					assert.deepEqual(seenOptions, [], profile);
					if (profile === "work") {
						const unruled = await ghWrite.execute("call-1b", { action: "pr_comment", repo: "o/r", pr: 6, body: "hi" }, undefined, undefined, ctx);
						assert.equal(unruled.details.outcome, "applied", profile);
						assert.deepEqual(seenOptions, ["Allow once", "Deny (steer)"], profile);
					} else if (profile === "yolo") {
						const unruled = await ghWrite.execute("call-1b", { action: "pr_comment", repo: "o/r", pr: 6, body: "hi" }, undefined, undefined, ctx);
						assert.equal(unruled.details.outcome, "applied", profile);
						assert.deepEqual(seenOptions, [], profile);
					}
				}
				// An un-allowlisted subject still prompts once in work; ask rule prompts in work; deny rule blocks without prompting even in work/yolo.
				await commands.get("guard")("profile work", ctx);
				let otherOptions: string[] = [];
				ctx.ui.select = async (_title: string, options: string[]) => {
					otherOptions = options;
					return "Allow once";
				};
				const unruled = await ghWrite.execute("call-2", { action: "pr_comment", repo: "o/r", pr: 6, body: "hi" }, undefined, undefined, ctx);
				assert.equal(unruled.details.outcome, "applied");
				assert.deepEqual(otherOptions, ["Allow once", "Deny (steer)"]);

				let askOptions: string[] = [];
				ctx.ui.select = async (_title: string, options: string[]) => {
					askOptions = options;
					return "Allow once";
				};
				const asked = await ghWrite.execute("call-2b", { action: "pr_comment", repo: "o/r", pr: 7, body: "hi" }, undefined, undefined, ctx);
				assert.equal(asked.details.outcome, "applied");
				assert.deepEqual(askOptions, ["Allow once", "Deny (steer)"]);

				ctx.ui.select = async () => {
					assert.fail("deny rule must block without opening a dialog");
				};
				await assert.rejects(
					ghWrite.execute("call-2c", { action: "pr_comment", repo: "O/R", pr: 8, body: "hi" }, undefined, undefined, ctx),
					/tool rule denies/i,
				);

				// Headless contexts (such as subagents) allow allowlisted calls and deny unruled prompts in work.
				await commands.get("guard")("profile work", ctx);
				ctx.hasUI = false;
				const headlessAllowed = await ghWrite.execute("call-3a", { action: "pr_comment", repo: "o/r", pr: 5, body: "hi" }, undefined, undefined, ctx);
				assert.equal(headlessAllowed.details.outcome, "applied");
				await assert.rejects(
					ghWrite.execute("call-3", { action: "pr_comment", repo: "o/r", pr: 6, body: "hi" }, undefined, undefined, ctx),
					/headless structured prompts deny/i,
				);
			},
		);
	} finally {
		if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
		if (oldUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldUserProfile;
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("gh_write names each action for the approval dialog without leaking content", () => {
	const dialog = (input: Record<string, unknown>) => {
		const call = ghWriteAdapter(input, "/work/repo");
		return [call.summary, call.effects[0].label, call.effects[0].kind];
	};
	const base = { repo: "DataDog/dd-trace-dotnet", pr: 123 };
	assert.deepEqual(dialog({ ...base, action: "reply", comment_id: 456, body: "leaked body" }), [
		"reply to review comment 456 on DataDog/dd-trace-dotnet#123", "reply", "remote-write",
	]);
	assert.deepEqual(dialog({ ...base, action: "resolve", thread_id: "PRRT_kwDO1234" }), [
		"resolve a review thread on DataDog/dd-trace-dotnet#123", "resolve thread", "remote-write",
	]);
	assert.deepEqual(dialog({ ...base, action: "submit_review", event: "APPROVE" }), [
		"submit APPROVE review on DataDog/dd-trace-dotnet#123", "submit review", "remote-write",
	]);
	assert.deepEqual(dialog({ ...base, action: "pr_comment", body: "leaked body" }), [
		"comment on DataDog/dd-trace-dotnet#123", "comment", "remote-write",
	]);
	assert.deepEqual(dialog({ repo: "o/r", pr: 7, action: "pr_edit", title: "leaked title", body: "leaked body", state: "closed", base: "next", maintainer_can_modify: false }), [
		"edit o/r#7: title, body, state closed, base next, maintainer edits off", "edit PR", "remote-write",
	]);
	assert.deepEqual(dialog({ action: "pr_create", repo: "o/r", title: "leaked title", head: "feat", base: "main", draft: true, body: "leaked body" }), [
		"create PR feat -> main on o/r (draft)", "create PR", "remote-write",
	]);
	assert.deepEqual(dialog({ ...base, action: "pr_merge", merge_method: "squash", sha: "1234567", commit_title: "leaked title", commit_message: "leaked message" }), [
		"merge DataDog/dd-trace-dotnet#123 (squash) at 1234567", "merge PR", "remote-write",
	]);
	assert.deepEqual(dialog({ action: "run_rerun", repo: "o/r", run_id: "42", failed_only: true, enable_debug_logging: true }), [
		"rerun failed jobs of run 42 on o/r with debug logging", "rerun", "remote-write",
	]);
	assert.deepEqual(dialog({ action: "run_rerun", repo: "o/r", run_id: "42" }), ["rerun run 42 on o/r", "rerun", "remote-write"]);
	// The account is named, and no body, title, or commit message reaches the dialog.
	const account = ghWriteAdapter({ ...base, action: "pr_comment", body: "leaked body", account: "lucas-pimentel_ddog" }, "/work/repo");
	assert.equal(account.summary, "comment on DataDog/dd-trace-dotnet#123 as lucas-pimentel_ddog");
	for (const input of [
		{ ...base, action: "pr_comment", body: "leaked body" },
		{ repo: "o/r", action: "pr_create", title: "leaked title", head: "feat", base: "main", body: "leaked body" },
		{ ...base, action: "pr_merge", commit_title: "leaked title", commit_message: "leaked message" },
	]) {
		assert.doesNotMatch(ghWriteAdapter(input, "/work/repo").summary, /leaked/);
	}
	assert.equal(ghWriteAdapter({ ...base, action: "pr_comment", body: "x" }, "/work/repo").showEffectRows, undefined);

	// Every gh_write action collapses cleanly in structuredPromptTitle, with and without account.
	for (const input of [
		{ ...base, action: "reply", comment_id: 456, body: "x" },
		{ ...base, action: "resolve", thread_id: "PRRT_kwDO1234" },
		{ ...base, action: "submit_review", event: "APPROVE" },
		{ ...base, action: "pr_comment", body: "x" },
		{ repo: "o/r", pr: 7, action: "pr_edit", title: "x" },
		{ action: "pr_create", repo: "o/r", title: "x", head: "feat", base: "main" },
		{ ...base, action: "pr_merge", merge_method: "squash" },
		{ action: "run_rerun", repo: "o/r", run_id: "42" },
		{ ...base, action: "pr_comment", body: "x", account: "lucas-pimentel_ddog" },
	]) {
		const call = ghWriteAdapter(input, "/work/repo");
		const title = structuredPromptTitle({ tool: "gh_write", headline: "requires approval", call, cwd: "/work/repo" });
		assert.equal(title, `Allow gh_write?\n  ${call.summary}`);
	}

	// Omitting the account from a spoofed summary prevents collapse.
	const withAccount = ghWriteAdapter({ ...base, action: "pr_comment", body: "x", account: "lucas-pimentel_ddog" }, "/work/repo");
	const spoofedTitle = structuredPromptTitle({
		tool: "gh_write",
		headline: "requires approval",
		call: { ...withAccount, summary: "comment on DataDog/dd-trace-dotnet#123" },
		cwd: "/work/repo",
	});
	assert.match(spoofedTitle, /\(pr_comment:datadog\/dd-trace-dotnet#123:lucas-pimentel_ddog\)/);
});
