// Tests for the gh-read API child runner (extensions/gh-read/api-spawn.ts).
// Network-free: everything runs through the setApiSpawnOverride seam with a
// fake clock, so no real gh spawns. Spawn 0 is always the `gh api` child
// itself: API operations name an explicit github.com repository and never
// run the git worktree gate.
//
// Design: docs/gh-read-design.md ("GitHub API operations", "API runner").
//
// Run: node --test tests/gh-read-api-spawn.test.mts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, test } from "node:test";

import {
	API_DEADLINE_MS,
	API_HEADERS_CAP,
	API_STDERR_CAP,
	API_STDOUT_BUDGET,
	API_WINDOW_BYTES,
	GhApiRunner,
	TEARDOWN_GRACE_MS,
	defaultClock,
	setApiSpawnOverride,
} from "../extensions/gh-read/api-spawn.ts";
import { INJECTED_ENV, STRIPPED_ENV, buildGhEnv } from "../extensions/gh-read/spawn.ts";
import { REVIEW_THREADS_QUERY } from "../extensions/gh-read/api.ts";

// ── Harness ──────────────────────────────────────────────────────────────────

interface FakeChild extends EventEmitter {
	stdout: EventEmitter;
	stderr: EventEmitter;
	signals: string[];
	kill(signal?: NodeJS.Signals): boolean;
}

function fakeChild(): FakeChild {
	const child = new EventEmitter() as FakeChild;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.signals = [];
	child.kill = (signal?: NodeJS.Signals) => {
		child.signals.push(signal ?? "SIGTERM");
		return true;
	};
	return child;
}

interface CapturedSpawn {
	command: string;
	args: string[];
	options: Record<string, unknown>;
	child: FakeChild;
}

type SpawnScript = (spawn: CapturedSpawn, index: number) => void;

function harness(script: SpawnScript): CapturedSpawn[] {
	const spawns: CapturedSpawn[] = [];
	setApiSpawnOverride((command, args, options) => {
		const child = fakeChild();
		const index = spawns.length;
		spawns.push({ command, args: [...args], options: options as Record<string, unknown>, child });
		queueMicrotask(() => script(spawns[index]!, index));
		return child;
	});
	return spawns;
}

async function untilSpawn(spawns: CapturedSpawn[], count: number): Promise<void> {
	while (spawns.length < count) await new Promise((resolveTick) => setImmediate(resolveTick));
}

/** Controllable clock implementing ApiClock. */
class FakeClock {
	private current = 1_000_000;
	private nextId = 1;
	private timers = new Map<number, { at: number; fn: () => void }>();

	now(): number {
		return this.current;
	}

	setTimeout(fn: () => void, ms: number): unknown {
		const id = this.nextId++;
		this.timers.set(id, { at: this.current + Math.max(0, ms), fn });
		return id;
	}

	clearTimeout(handle: unknown): void {
		this.timers.delete(handle as number);
	}

	/** Advances time, firing due timers in schedule order. */
	advance(ms: number): void {
		this.current += ms;
		for (const [, timer] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
			if (timer.at <= this.current) {
				this.timers.delete([...this.timers].find(([id, t]) => t === timer)![0]);
				timer.fn();
			}
		}
	}
}

/** Emits a complete response: optional extra header blocks, headers, body, close code. */
function emitResponse(child: FakeChild, body: string, code = 0, status = 200, extraHeaderBlocks = 0): void {
	const blocks: string[] = [];
	for (let i = 0; i < extraHeaderBlocks; i++) {
		blocks.push(`HTTP/1.1 302 Found\r\nLocation: https://api.github.com/elsewhere\r\n\r\n`);
	}
	blocks.push(`HTTP/1.1 ${status} ${status === 200 ? "OK" : "Status"}\r\nX-Test: 1\r\n\r\n`);
	child.stdout.emit("data", Buffer.from(blocks.join("") + body));
	child.emit("close", code, null);
}

afterEach(() => {
	setApiSpawnOverride(null);
});

// ── Unit: the `account` env seam ─────────────────────────────────────────────

test("useEnv: attached overrides reach every child of every transport", async () => {
	const spawns = harness((spawn) => emitResponse(spawn.child, "{}"));
	const runner = new GhApiRunner({ cwd: "/anywhere", clock: defaultClock });
	runner.useEnv({ GH_TOKEN: "account-token" });
	await runner.request("repos/owner/name");
	await runner.graphql(REVIEW_THREADS_QUERY, [
		["owner", "owner"],
		["repo", "name"],
		["pr", 1],
	]);
	await runner.plain(["api", "user"]);
	assert.equal(spawns.length, 3);
	for (const spawn of spawns) {
		const env = spawn.options.env as Record<string, string | undefined>;
		assert.equal(env["GH_TOKEN"], "account-token");
	}
});

test("useEnv: a per-call env argument still wins over the attached override", async () => {
	const spawns = harness((spawn) => emitResponse(spawn.child, ""));
	const runner = new GhApiRunner({ cwd: "/anywhere", clock: defaultClock });
	runner.useEnv({ GH_TOKEN: "account-token" });
	await runner.plain(["api", "user"], { GH_TOKEN: "explicit" });
	const env = spawns[0]!.options.env as Record<string, string | undefined>;
	assert.equal(env["GH_TOKEN"], "explicit");
});

test("useEnv: without it, no GH_TOKEN key is added to the child environment", async () => {
	const original = process.env["GH_TOKEN"];
	try {
		delete process.env["GH_TOKEN"];
		const spawns = harness((spawn) => emitResponse(spawn.child, "{}"));
		const runner = new GhApiRunner({ cwd: "/anywhere", clock: defaultClock });
		await runner.request("repos/owner/name");
		const env = spawns[0]!.options.env as Record<string, string | undefined>;
		assert.equal("GH_TOKEN" in env, false, "the ambient path must not inject a token key");
	} finally {
		if (original !== undefined) process.env["GH_TOKEN"] = original;
	}
});

// ── Unit: argv, environment, no git gate ─────────────────────────────────────

test("API request: one gh spawn, tool-authored argv, sanitized gh environment, no git gate", async () => {
	const spawns = harness((spawn) => emitResponse(spawn.child, "{}"));
	const runner = new GhApiRunner({ cwd: "/anywhere", clock: defaultClock });
	const outcome = await runner.request("repos/owner/name/contents?ref=x");
	assert.equal(spawns.length, 1, "no rev-parse gate spawn: explicit API targets skip the worktree gate");
	assert.equal(spawns[0]!.command, "gh");
	assert.deepEqual(spawns[0]!.args, [
		"api",
		"--hostname",
		"github.com",
		"--method",
		"GET",
		"--header",
		"Accept: application/vnd.github+json",
		"--header",
		"X-GitHub-Api-Version: 2022-11-28",
		"--include",
		"repos/owner/name/contents?ref=x",
	]);
	const options = spawns[0]!.options;
	assert.equal(options.shell, false);
	assert.equal(options.windowsHide, true);
	assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
	assert.equal(options.cwd, "/anywhere");
	const env = options.env as Record<string, string | undefined>;
	for (const key of STRIPPED_ENV) assert.equal(env[key], undefined, `${key} must be stripped`);
	for (const [key, value] of Object.entries(INJECTED_ENV)) assert.equal(env[key], value);
	assert.equal(outcome.kind, "response");
});

// ── Unit: response framing ───────────────────────────────────────────────────

test("ok response: status parsed, header block split from body", async () => {
	harness((spawn) => emitResponse(spawn.child, '{"a":1}'));
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "response");
	if (outcome.kind === "response") {
		assert.equal(outcome.httpStatus, 200);
		assert.ok(outcome.headers.includes("HTTP/1.1 200 OK"));
		assert.ok(outcome.headers.includes("X-Test: 1"));
		assert.equal(outcome.body, '{"a":1}');
	}
});

test("redirect blocks are skipped: final status line and headers win", async () => {
	harness((spawn) => emitResponse(spawn.child, '{"ok":true}', 0, 200, 1));
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "response");
	if (outcome.kind === "response") {
		assert.equal(outcome.httpStatus, 200);
		assert.ok(!outcome.headers.includes("302"));
		assert.equal(outcome.body, '{"ok":true}');
	}
});

test("nonzero exit with 4xx/5xx status: error carries httpStatus and stderr", async () => {
	harness((spawn, index) => {
		if (index === 0) {
			spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n"));
			spawn.child.stderr.emit("data", Buffer.from("gh: Not Found (HTTP 404)\n"));
			spawn.child.emit("close", 1, null);
		}
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r/contents/nope");
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.equal(outcome.httpStatus, 404);
		assert.ok(outcome.stderr!.includes("Not Found"));
		assert.equal(outcome.interrupted, undefined);
	}
});

test("malformed UTF-8 body rejects the response instead of substituting replacement characters", async () => {
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.concat([
			Buffer.from("HTTP/1.1 200 OK\r\n\r\n", "utf8"),
			Buffer.from([0xff, 0xfe, 0x7b, 0x7d]),
		]));
		spawn.child.emit("close", 0, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.ok(outcome.reason.includes("malformed UTF-8"));
		assert.equal(outcome.interrupted, true);
	}
});

// ── Unit: cumulative captured-output budget ──────────────────────────────────

test("budget: exact cumulative boundary succeeds", async () => {
	const headers = "HTTP/1.1 200 OK\r\n\r\n";
	const headerBytes = Buffer.byteLength(headers, "utf8");
	const bodyBytes = API_STDOUT_BUDGET - headerBytes;
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from(headers));
		spawn.child.stdout.emit("data", Buffer.alloc(bodyBytes, 0x61));
		spawn.child.emit("close", 0, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "response", JSON.stringify(outcome).slice(0, 200));
	if (outcome.kind === "response") {
		assert.equal(outcome.bodyBytes, bodyBytes);
	}
	assert.equal(runner.capturedBytes(), API_STDOUT_BUDGET);
});

test("budget: overflow mid-response interrupts, kills, poisons the runner, and refuses later requests", async () => {
	const spawns = harness((spawn, index) => {
		if (index === 0) {
			spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
			spawn.child.stdout.emit("data", Buffer.alloc(API_STDOUT_BUDGET, 0x61));
			spawn.child.stdout.emit("data", Buffer.from("tail"));
			spawn.child.emit("close", 0, null);
		}
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.ok(outcome.reason.includes("budget"));
		assert.equal(outcome.interrupted, true);
	}
	assert.ok(spawns[0]!.child.signals.includes("SIGTERM"));
	assert.equal(runner.budgetExhausted(), true);
	// A later request on the same runner is refused before spawn.
	const spawnsBefore = spawns.length;
	const refused = await runner.request("repos/o/r");
	assert.equal(refused.kind, "stop");
	assert.equal(spawns.length, spawnsBefore, "no child spawned for the refused request");
});

test("budget: a first request refused up front yields a stop, not an error", async () => {
	const spawns = harness(() => {
		throw new Error("no child may spawn when the budget is already exhausted");
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	// Simulate an exhausted budget without a mid-response truncation.
	(runner as unknown as { bytes: number }).bytes = API_STDOUT_BUDGET;
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "stop");
	if (outcome.kind === "stop") assert.ok(outcome.reason.includes("budget"));
	assert.equal(spawns.length, 0);
});

// ── Unit: headers and stderr caps ────────────────────────────────────────────

test("headers larger than the cap are treated as interrupted", async () => {
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from(`HTTP/1.1 200 OK\r\nX-Big: ${"x".repeat(API_HEADERS_CAP)}\r\n\r\nbody`));
		spawn.child.emit("close", 0, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.equal(outcome.interrupted, true);
	}
});

test("stderr diagnostics are capped cumulatively across requests", async () => {
	harness((spawn, index) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n"));
		spawn.child.stderr.emit("data", Buffer.alloc(API_STDERR_CAP, 0x78));
		spawn.child.stderr.emit("data", Buffer.alloc(API_STDERR_CAP, 0x79));
		spawn.child.emit("close", 1, null);
		void index;
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const first = await runner.request("repos/o/r/a");
	const second = await runner.request("repos/o/r/b");
	for (const outcome of [first, second]) {
		assert.equal(outcome.kind, "error");
		if (outcome.kind === "error") {
			assert.ok((outcome.stderr ?? "").length <= API_STDERR_CAP, "retained stderr must respect the cumulative cap");
		}
	}
});

// ── Unit: deadline and cancellation ──────────────────────────────────────────

test("deadline: SIGTERM at the shared deadline, SIGKILL after the grace, reaped before resolve", async () => {
	const clock = new FakeClock();
	const spawns = harness(() => {
		// Child never closes on its own.
	});
	const runner = new GhApiRunner({ clock: clock as unknown as typeof defaultClock });
	const promise = runner.request("repos/o/r");
	await untilSpawn(spawns, 1);
	assert.deepEqual(spawns[0]!.child.signals, []);

	clock.advance(API_DEADLINE_MS);
	assert.deepEqual(spawns[0]!.child.signals, ["SIGTERM"]);
	clock.advance(TEARDOWN_GRACE_MS);
	assert.deepEqual(spawns[0]!.child.signals, ["SIGTERM", "SIGKILL"]);

	spawns[0]!.child.emit("close", null, "SIGKILL");
	const outcome = await promise;
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.ok(outcome.reason.includes("deadline"));
		assert.equal(outcome.interrupted, true);
	}
});

test("deadline exhausted up front: error before any spawn", async () => {
	const clock = new FakeClock();
	const spawns = harness(() => {
		throw new Error("no child may spawn past the deadline");
	});
	const runner = new GhApiRunner({ clock: clock as unknown as typeof defaultClock, deadlineAt: clock.now() - 1 });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "error");
	assert.equal(spawns.length, 0);
});

test("cancellation mid-request tears the child down and resolves with a cancelled error", async () => {
	const controller = new AbortController();
	const spawns = harness(() => {
		// Child held open; the test aborts below.
	});
	const runner = new GhApiRunner({ clock: defaultClock, signal: controller.signal });
	const promise = runner.request("repos/o/r");
	await untilSpawn(spawns, 1);
	controller.abort();
	await untilSpawn(spawns, 1);
	await new Promise((resolveTick) => setImmediate(resolveTick));
	assert.ok(spawns[0]!.child.signals.includes("SIGTERM"));
	spawns[0]!.child.emit("close", null, "SIGTERM");
	const outcome = await promise;
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.ok(outcome.reason.includes("cancelled"));
		assert.equal(outcome.interrupted, true);
	}
});

test("cancellation before the request: error without spawning", async () => {
	const controller = new AbortController();
	controller.abort();
	const spawns = harness(() => {
		throw new Error("no child may spawn after cancellation");
	});
	const runner = new GhApiRunner({ clock: defaultClock, signal: controller.signal });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "error");
	assert.equal(spawns.length, 0);
});

// ── Unit: spawn failure and reaping ──────────────────────────────────────────

test("spawn error: error event resolves with a failed-to-run message and poisons the runner", async () => {
	harness((spawn) => {
		spawn.child.emit("error", Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }));
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.ok(outcome.reason.includes("ENOENT"));
	}
	const refused = await runner.request("repos/o/r");
	assert.equal(refused.kind, "stop");
});

test("sync spawn throw resolves as an error result, never throws", async () => {
	setApiSpawnOverride(() => {
		throw new Error("boom");
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") assert.ok(outcome.reason.includes("boom"));
});

// ── GraphQL transport (tool-authored POST) ───────────────────────────────

/** The fixed GraphQL prefix every tool-authored review-thread POST carries. */
const GRAPHQL_ARGV_PREFIX = [
	"api",
	"graphql",
	"--hostname",
	"github.com",
	"--method",
	"POST",
	"--header",
	"Accept: application/vnd.github+json",
	"--header",
	"X-GitHub-Api-Version: 2022-11-28",
	"--include",
	"-f",
	`query=${REVIEW_THREADS_QUERY}`,
];

function graphqlVariables(cursor?: string): ReadonlyArray<readonly [string, string | number]> {
	const variables: Array<readonly [string, string | number]> = [["owner", "OWNER"], ["repo", "REPO"], ["pr", 123]];
	if (cursor !== undefined) variables.push(["cursor", cursor]);
	return variables;
}

test("graphql: exact argv for a first call and for a resume call, options identical to REST", async () => {
	const spawns = harness((spawn, index) => {
		emitResponse(spawn.child, index === 0 ? '{"data":{}}' : '{"data":{"page":2}}');
	});
	const runner = new GhApiRunner({ cwd: "/anywhere", clock: defaultClock });
	const first = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	const second = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables("CURSOR1"));
	assert.equal(first.kind, "response");
	assert.equal(second.kind, "response");
	assert.equal(spawns.length, 2);
	for (const spawn of spawns) assert.equal(spawn.command, "gh");
	assert.deepEqual(spawns[0]!.args, [
		...GRAPHQL_ARGV_PREFIX,
		"-f",
		"owner=OWNER",
		"-f",
		"repo=REPO",
		"-F",
		"pr=123",
	]);
	assert.deepEqual(spawns[1]!.args, [
		...GRAPHQL_ARGV_PREFIX,
		"-f",
		"owner=OWNER",
		"-f",
		"repo=REPO",
		"-F",
		"pr=123",
		"-f",
		"cursor=CURSOR1",
	]);
	assert.ok(spawns[0]!.args.includes("-f"), "caller strings ride -f (never placeholder-expanded)");
	assert.ok(!spawns[0]!.args.includes("-F") || spawns[0]!.args[spawns[0]!.args.indexOf("-F") + 1] === "pr=123", "only the integer uses -F");
	assert.ok(!spawns[0]!.args.some((arg) => arg.startsWith("cursor=")), "no cursor pair on a first page");
	assert.deepEqual(spawns[0]!.options, spawns[1]!.options, "one runner: identical spawn options across transports");
	const options = spawns[0]!.options;
	assert.equal(options.shell, false);
	assert.equal(options.windowsHide, true);
	assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
	assert.equal(options.cwd, "/anywhere");
	const env = options.env as Record<string, string | undefined>;
	for (const key of STRIPPED_ENV) assert.equal(env[key], undefined, `${key} must be stripped`);
	for (const [key, value] of Object.entries(INJECTED_ENV)) assert.equal(env[key], value);
});

test("graphql: exit 0 with a JSON object is accepted", async () => {
	harness((spawn) => emitResponse(spawn.child, '{"data":{"repository":null}}', 0, 200));
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	assert.equal(outcome.kind, "response");
	if (outcome.kind === "response") assert.equal(outcome.httpStatus, 200);
});

test("graphql: exit 1 with a 2xx JSON object is tolerated (errors beside usable data)", async () => {
	harness((spawn) => {
		emitResponse(spawn.child, JSON.stringify({ data: { ok: true }, errors: [{ message: "partial failure" }] }), 1, 200);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	assert.equal(outcome.kind, "response");
	if (outcome.kind === "response") assert.ok(outcome.body.includes("partial failure"));
});

test("graphql: exit 1 with a non-JSON, array, or null body is rejected", async () => {
	for (const body of ["not json at all", "[{\"id\":1}]", "null", "\"a string\""]) {
		harness((spawn) => emitResponse(spawn.child, body, 1, 200));
		const runner = new GhApiRunner({ clock: defaultClock });
		const outcome = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
		assert.equal(outcome.kind, "error", body);
		if (outcome.kind === "error") assert.ok(outcome.reason.includes("exited with code 1"), body);
	}
});

test("graphql: exit 2 with a JSON object body stays an error", async () => {
	harness((spawn) => emitResponse(spawn.child, '{"data":{}}', 2, 200));
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") assert.ok(outcome.reason.includes("exited with code 2"));
});

test("graphql: exit 1 with a 401 JSON body is rejected with httpStatus", async () => {
	harness((spawn) => {
		emitResponse(spawn.child, JSON.stringify({ message: "Bad credentials" }), 1, 401);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.equal(outcome.httpStatus, 401);
		assert.ok(outcome.reason.includes("exited with code 1"));
	}
});

test("REST regression: exit 1 with a 200 JSON object body is still rejected", async () => {
	harness((spawn) => emitResponse(spawn.child, '{"a":1}', 1, 200));
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r");
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") assert.ok(outcome.reason.includes("exited with code 1"));
});

test("graphql and REST share one captured-output budget; a poisoned runner refuses a later graphql call", async () => {
	const spawns = harness((spawn, index) => {
		if (index === 0) {
			spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n{}"));
			spawn.child.emit("close", 0, null);
			return;
		}
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
		spawn.child.stdout.emit("data", Buffer.alloc(API_STDOUT_BUDGET, 0x61));
		spawn.child.stdout.emit("data", Buffer.from("tail"));
		spawn.child.emit("close", 1, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	assert.equal((await runner.request("repos/o/r")).kind, "response");
	const overflowed = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	assert.equal(overflowed.kind, "error");
	if (overflowed.kind === "error") assert.ok(overflowed.reason.includes("budget"));
	assert.ok(runner.capturedBytes() > API_STDOUT_BUDGET - 1, "REST and GraphQL bytes share one counter");
	assert.equal(runner.budgetExhausted(), true);
	const spawnsBefore = spawns.length;
	const refused = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	assert.equal(refused.kind, "stop");
	assert.equal(spawns.length, spawnsBefore, "the poisoned runner spawns nothing for the later call");
});

test("graphql: an exhausted deadline is refused before any spawn", async () => {
	const clock = new FakeClock();
	const spawns = harness(() => {
		throw new Error("no child may spawn past the deadline");
	});
	const runner = new GhApiRunner({ clock: clock as unknown as typeof defaultClock, deadlineAt: clock.now() - 1 });
	const outcome = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") assert.ok(outcome.reason.includes("deadline"));
	assert.equal(spawns.length, 0);
});

test("graphql: an aborted signal is refused before any spawn", async () => {
	const controller = new AbortController();
	controller.abort();
	const spawns = harness(() => {
		throw new Error("no child may spawn after cancellation");
	});
	const runner = new GhApiRunner({ clock: defaultClock, signal: controller.signal });
	const outcome = await runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") assert.ok(outcome.reason.includes("cancelled"));
	assert.equal(spawns.length, 0);
});

test("graphql: deadline SIGTERM then SIGKILL on the injected clock, reaped before resolve", async () => {
	const clock = new FakeClock();
	const spawns = harness(() => {
		// Child never closes on its own.
	});
	const runner = new GhApiRunner({ clock: clock as unknown as typeof defaultClock });
	const promise = runner.graphql(REVIEW_THREADS_QUERY, graphqlVariables());
	await untilSpawn(spawns, 1);
	assert.deepEqual(spawns[0]!.child.signals, []);
	clock.advance(API_DEADLINE_MS);
	assert.deepEqual(spawns[0]!.child.signals, ["SIGTERM"]);
	clock.advance(TEARDOWN_GRACE_MS);
	assert.deepEqual(spawns[0]!.child.signals, ["SIGTERM", "SIGKILL"]);
	spawns[0]!.child.emit("close", null, "SIGKILL");
	const outcome = await promise;
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.ok(outcome.reason.includes("deadline"));
		assert.equal(outcome.interrupted, true);
	}
});

test("graphql: invalid queries and variables each fail with zero spawns", async () => {
	let spawns = 0;
	setApiSpawnOverride(() => {
		spawns += 1;
		return fakeChild();
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const cases: Array<[string, ReadonlyArray<readonly [string, string | number]>]> = [
		["", []] as never,
		["query { a\u0000b }", graphqlVariables()] as never,
		[REVIEW_THREADS_QUERY, [["bad-name", "x"]] as never],
		[REVIEW_THREADS_QUERY, [["query", "x"]] as never],
		[REVIEW_THREADS_QUERY, [["owner", true]] as never],
		[REVIEW_THREADS_QUERY, [["pr", 1.5]] as never],
		[REVIEW_THREADS_QUERY, [["pr", Number.MAX_SAFE_INTEGER + 1]] as never],
		[REVIEW_THREADS_QUERY, [["cursor", "a".repeat(513)]] as never],
		[REVIEW_THREADS_QUERY, [["repo", "o\nr"]] as never],
	];
	for (const [query, variables] of cases) {
		const outcome = await runner.graphql(query, variables);
		assert.equal(outcome.kind, "error", `${query.slice(0, 20)} / ${JSON.stringify(variables)}`);
	}
	assert.equal(spawns, 0, "validation runs before any spawn");
});

test("reaping: the promise resolves only after the child reports close", async () => {
	const spawns = harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n{}"));
		// No close yet.
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	let settled = false;
	const promise = runner.request("repos/o/r").then((outcome) => {
		settled = true;
		return outcome;
	});
	await untilSpawn(spawns, 1);
	await new Promise((resolveTick) => setImmediate(resolveTick));
	assert.equal(settled, false, "must not resolve before close");
	spawns[0]!.child.emit("close", 0, null);
	const outcome = await promise;
	assert.equal(outcome.kind, "response");
});

// ── Plain child mode (the pr batch transport) ─────────────────────────────

/** Emits a plain child result: stdout, optional stderr, then close. */
function emitPlain(child: FakeChild, stdout: string, code = 0, stderr = ""): void {
	if (stdout.length > 0) child.stdout.emit("data", Buffer.from(stdout));
	if (stderr.length > 0) child.stderr.emit("data", Buffer.from(stderr));
	child.emit("close", code, null);
}

test("plain: one gh child with no --include, sanitized env merged with the caller override, no git gate", async () => {
	const spawns = harness((spawn) => emitPlain(spawn.child, "verbatim-body"));
	const runner = new GhApiRunner({ cwd: "/anywhere", clock: defaultClock });
	const result = await runner.plain(["pr", "view", "--json", "number", "-R", "owner/name", "1"], { GH_TOKEN: "tok" });
	assert.equal(spawns.length, 1, "no rev-parse gate spawn");
	assert.equal(spawns[0]!.command, "gh");
	assert.deepEqual(spawns[0]!.args, ["pr", "view", "--json", "number", "-R", "owner/name", "1"]);
	const options = spawns[0]!.options;
	assert.equal(options.shell, false);
	assert.equal(options.windowsHide, true);
	assert.equal(options.cwd, "/anywhere");
	const env = options.env as Record<string, string | undefined>;
	assert.equal(env["GH_TOKEN"], "tok");
	for (const key of STRIPPED_ENV) assert.equal(env[key], undefined, `${key} must stay stripped`);
	for (const [key, value] of Object.entries(INJECTED_ENV)) assert.equal(env[key], value);
	assert.deepEqual(result, { exitCode: 0, stdout: "verbatim-body", stderr: "" });
});

test("plain: stdout is relayed verbatim and never parsed as an --include header block", async () => {
	harness((spawn) => emitPlain(spawn.child, "HTTP/1.1 200 OK\r\n\r\nbody-after-headers"));
	const runner = new GhApiRunner({ clock: defaultClock });
	const result = await runner.plain(["pr", "view", "--json", "number"]);
	assert.equal(result.exitCode, 0);
	assert.equal(result.stdout, "HTTP/1.1 200 OK\r\n\r\nbody-after-headers");
});

test("plain: a nonzero exit returns the code and verbatim stderr with empty stdout", async () => {
	harness((spawn) => emitPlain(spawn.child, "partial", 1, "boom: bad credentials\n"));
	const runner = new GhApiRunner({ clock: defaultClock });
	const result = await runner.plain(["pr", "view", "--json", "number"]);
	assert.deepEqual(result, { exitCode: 1, stdout: "", stderr: "boom: bad credentials" });
});

test("plain: malformed UTF-8 in stdout is an error", async () => {
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from([0xff, 0xfe]));
		spawn.child.emit("close", 0, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const result = await runner.plain(["pr", "view", "--json", "number"]);
	assert.deepEqual(result, { exitCode: null, stdout: "", stderr: "gh output contained malformed UTF-8" });
});

test("plain: an expired deadline refuses the spawn", async () => {
	const clock = new FakeClock();
	const spawns = harness((spawn) => emitPlain(spawn.child, "body"));
	const runner = new GhApiRunner({ clock, deadlineAt: clock.now() - 1 });
	const result = await runner.plain(["pr", "view", "--json", "number"]);
	assert.equal(spawns.length, 0, "no spawn after the deadline");
	assert.equal(result.exitCode, null);
	assert.match(result.stderr, /deadline exceeded before request/);
});

// ── Window retention mode (job logs) ─────────────────────────────────────────

test("window mode: identical REST argv and exact small body", async () => {
	const spawns = harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\nhello log\n"));
		spawn.child.emit("close", 0, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(spawns.length, 1);
	assert.deepEqual(spawns[0]!.args.slice(0, -1), [
		"api",
		"--hostname",
		"github.com",
		"--method",
		"GET",
		"--header",
		"Accept: application/vnd.github+json",
		"--header",
		"X-GitHub-Api-Version: 2022-11-28",
		"--include",
	]);
	assert.equal(spawns[0]!.args.at(-1), "repos/o/r/actions/jobs/1/logs");
	assert.equal(outcome.kind, "response");
	if (outcome.kind === "response") {
		assert.deepEqual(outcome.window, {
			text: "hello log\n",
			bodyBytes: 10,
			retainedBytes: 10,
			omittedBytes: 0,
			windowed: false,
		});
	}
});

test("window mode: 300 KiB body keeps first and last 50 KiB even when headers + 200 KiB arrive together", async () => {
	const headMarker = "HEAD_MARKER_";
	const tailMarker = "_TAIL_MARKER";
	const body = Buffer.concat([
		Buffer.from(headMarker),
		Buffer.alloc(300 * 1024 - headMarker.length - tailMarker.length, "x"),
		Buffer.from(tailMarker),
	]);
	harness((spawn) => {
		const headerAnd200K = Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\n\r\n"), body.subarray(0, 200 * 1024)]);
		spawn.child.stdout.emit("data", headerAnd200K);
		spawn.child.stdout.emit("data", body.subarray(200 * 1024, 250 * 1024));
		spawn.child.stdout.emit("data", body.subarray(250 * 1024));
		spawn.child.emit("close", 0, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(outcome.kind, "response");
	assert.ok(outcome.window);
	const expectedOmitted = body.length - 2 * API_WINDOW_BYTES;
	assert.equal(outcome.window.windowed, true);
	assert.equal(outcome.window.bodyBytes, body.length);
	assert.equal(outcome.window.retainedBytes, 2 * API_WINDOW_BYTES);
	assert.equal(outcome.window.omittedBytes, expectedOmitted);
	assert.equal(outcome.window.retainedBytes + outcome.window.omittedBytes, outcome.window.bodyBytes);
	assert.ok(outcome.window.text.startsWith(headMarker));
	assert.ok(outcome.window.text.endsWith(tailMarker));
	assert.ok(outcome.window.text.includes(`[gh_read: ${expectedOmitted} bytes omitted, showing first and last 50 KiB]`));
});

test("window mode: body exceeding 8 MiB budget neither kills nor poisons the runner", async () => {
	const totalBody = API_STDOUT_BUDGET + 1024 * 1024;
	let killed = false;
	harness((spawn) => {
		const origKill = spawn.child.kill.bind(spawn.child);
		spawn.child.kill = ((sig?: NodeJS.Signals | number) => {
			killed = true;
			return origKill(sig);
		}) as typeof spawn.child.kill;
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
		const chunk = Buffer.alloc(1024 * 1024, "a");
		for (let sent = 0; sent < totalBody; sent += chunk.length) {
			spawn.child.stdout.emit("data", chunk);
		}
		spawn.child.emit("close", 0, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(killed, false);
	assert.equal((runner as unknown as { poisoned: boolean }).poisoned, false);
	assert.equal(outcome.kind, "response");
	assert.ok(outcome.window);
	assert.equal(outcome.window.bodyBytes, totalBody);
	assert.equal(outcome.window.windowed, true);
});

test("window mode: deadline mid-body kills child and preserves retained window", async () => {
	const clock = new FakeClock();
	const spawns = harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\nHEAD_BEFORE_TIMEOUT"));
	});
	const runner = new GhApiRunner({ clock });
	const promise = runner.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	await untilSpawn(spawns, 1);
	await Promise.resolve();
	clock.advance(API_DEADLINE_MS);
	assert.deepEqual(spawns[0]!.child.signals, ["SIGTERM"]);
	spawns[0]!.child.emit("close", null, "SIGTERM");
	const outcome = await promise;
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.equal(outcome.interrupted, true);
		assert.ok(outcome.window?.text.includes("HEAD_BEFORE_TIMEOUT"));
	}
});

test("window mode: cancellation mid-body preserves retained window", async () => {
	const ac = new AbortController();
	const spawns = harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\nHEAD_BEFORE_ABORT"));
	});
	const runner = new GhApiRunner({ clock: defaultClock, signal: ac.signal });
	const promise = runner.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	await Promise.resolve();
	ac.abort();
	spawns[0]!.child.emit("close", null, "SIGTERM");
	const outcome = await promise;
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.equal(outcome.interrupted, true);
		assert.ok(outcome.window?.text.includes("HEAD_BEFORE_ABORT"));
	}
});

test("window mode: malformed UTF-8 in retained head fails, while dropped middle succeeds", async () => {
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\n\r\n"), Buffer.from([0xff, 0xfe])]));
		spawn.child.emit("close", 0, null);
	});
	const runner1 = new GhApiRunner({ clock: defaultClock });
	const bad = await runner1.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(bad.kind, "error");
	if (bad.kind === "error") assert.match(bad.reason, /malformed UTF-8/);

	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
		spawn.child.stdout.emit("data", Buffer.alloc(API_WINDOW_BYTES, "a"));
		spawn.child.stdout.emit("data", Buffer.from([0xff, 0xfe, 0xff])); // dropped middle
		spawn.child.stdout.emit("data", Buffer.alloc(API_WINDOW_BYTES, "z"));
		spawn.child.emit("close", 0, null);
	});
	const runner2 = new GhApiRunner({ clock: defaultClock });
	const good = await runner2.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(good.kind, "response");
});

test("window mode: multibyte characters split at window edges produce no U+FFFD and count source bytes", async () => {
	const twoByte = Buffer.from("é", "utf8"); // 2 bytes: 0xc3 0xa9
	const head = Buffer.concat([Buffer.alloc(API_WINDOW_BYTES - 1, "a"), twoByte.subarray(0, 1)]);
	const middle = Buffer.concat([twoByte.subarray(1), Buffer.alloc(10, "m"), twoByte.subarray(0, 1)]);
	const tail = Buffer.concat([twoByte.subarray(1), Buffer.alloc(API_WINDOW_BYTES - 1, "z")]);
	const total = head.length + middle.length + tail.length;
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
		spawn.child.stdout.emit("data", head);
		spawn.child.stdout.emit("data", middle);
		spawn.child.stdout.emit("data", tail);
		spawn.child.emit("close", 0, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(outcome.kind, "response");
	assert.ok(outcome.window);
	assert.equal(outcome.window.text.includes("\uFFFD"), false);
	assert.equal(outcome.window.omittedBytes, total - 2 * API_WINDOW_BYTES);
});

test("window mode: exact 100 KiB is unwindowed and 100 KiB + 1 omits 1 byte", async () => {
	const exactBody = Buffer.alloc(2 * API_WINDOW_BYTES, "a");
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
		spawn.child.stdout.emit("data", exactBody);
		spawn.child.emit("close", 0, null);
	});
	const exact = await new GhApiRunner({ clock: defaultClock }).request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(exact.kind, "response");
	assert.ok(exact.window);
	assert.equal(exact.window.windowed, false);
	assert.equal(exact.window.omittedBytes, 0);
	assert.equal(exact.window.bodyBytes, 2 * API_WINDOW_BYTES);

	const plusOneBody = Buffer.alloc(2 * API_WINDOW_BYTES + 1, "b");
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
		spawn.child.stdout.emit("data", plusOneBody);
		spawn.child.emit("close", 0, null);
	});
	const plusOne = await new GhApiRunner({ clock: defaultClock }).request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(plusOne.kind, "response");
	assert.ok(plusOne.window);
	assert.equal(plusOne.window.windowed, true);
	assert.equal(plusOne.window.omittedBytes, 1);
	assert.equal(plusOne.window.bodyBytes, 2 * API_WINDOW_BYTES + 1);
});

test("window mode: BOM is stripped from decoded text while bodyBytes counts raw bytes", async () => {
	const bom = Buffer.from([0xef, 0xbb, 0xbf]);
	const content = Buffer.from("2026-10-26T00:00:00Z hi\n", "utf8");
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\n\r\n"), bom, content]));
		spawn.child.emit("close", 0, null);
	});
	const outcome = await new GhApiRunner({ clock: defaultClock }).request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(outcome.kind, "response");
	assert.ok(outcome.window);
	assert.equal(outcome.window.text, "2026-10-26T00:00:00Z hi\n");
	assert.equal(outcome.window.bodyBytes, bom.length + content.length);
});

test("window mode: 4-byte UTF-8 character split at window edges produces no U+FFFD", async () => {
	const fourByte = Buffer.from("🚀", "utf8"); // 4 bytes
	const head = Buffer.concat([Buffer.alloc(API_WINDOW_BYTES - 2, "a"), fourByte.subarray(0, 2)]);
	const middle = Buffer.concat([fourByte.subarray(2), Buffer.alloc(10, "m"), fourByte.subarray(0, 2)]);
	const tail = Buffer.concat([fourByte.subarray(2), Buffer.alloc(API_WINDOW_BYTES - 2, "z")]);
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
		spawn.child.stdout.emit("data", head);
		spawn.child.stdout.emit("data", middle);
		spawn.child.stdout.emit("data", tail);
		spawn.child.emit("close", 0, null);
	});
	const outcome = await new GhApiRunner({ clock: defaultClock }).request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(outcome.kind, "response");
	assert.ok(outcome.window);
	assert.equal(outcome.window.text.includes("\uFFFD"), false);
});

test("window mode: terminated header block over API_HEADERS_CAP is rejected as interrupted", async () => {
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from(`HTTP/1.1 200 OK\r\nX-Big: ${"H".repeat(API_HEADERS_CAP)}\r\n\r\nbody`));
		spawn.child.emit("close", null, "SIGTERM");
	});
	const outcome = await new GhApiRunner({ clock: defaultClock }).request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.equal(outcome.interrupted, true);
		assert.match(outcome.reason, /header block exceeded/);
	}
});

test("window mode: exit 1 with 404 preserves httpStatus and body window", async () => {
	const xml = "<Error><Code>BlobNotFound</Code></Error>";
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.from(`HTTP/1.1 404 Not Found\r\n\r\n${xml}`));
		spawn.child.emit("close", 1, null);
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.equal(outcome.httpStatus, 404);
		assert.equal(outcome.window?.text, xml);
	}
});

test("window mode: unterminated header block over API_HEADERS_CAP is rejected as interrupted", async () => {
	harness((spawn) => {
		spawn.child.stdout.emit("data", Buffer.alloc(API_HEADERS_CAP + 16, "H"));
		spawn.child.emit("close", null, "SIGTERM");
	});
	const runner = new GhApiRunner({ clock: defaultClock });
	const outcome = await runner.request("repos/o/r/actions/jobs/1/logs", { retention: "window" });
	assert.equal(outcome.kind, "error");
	if (outcome.kind === "error") {
		assert.equal(outcome.interrupted, true);
		assert.match(outcome.reason, /header block exceeded/);
	}
});
