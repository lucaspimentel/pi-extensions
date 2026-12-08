/**
 * gh-read API child-process layer.
 *
 * A dedicated runner for tool-authored `gh api` requests, separate from the
 * legacy native-command executor in spawn.ts (which keeps its 15 s / 50 KiB
 * contract unchanged). One runner instance spans one tool invocation and owns
 * a shared monotonic 30-second deadline across resolution requests, all
 * paged children, and external jq, plus a cumulative 8 MiB captured gh
 * response stdout budget (headers included). The budget is a bound on what
 * this tool captures, not on network transfer or gh's internal memory use.
 *
 * Every request is a fixed tool-authored argv: no shell, no caller flags,
 * no field arguments, no --paginate. Endpoint/query strings arrive from
 * api.ts fully encoded. Streams are drained continuously so the child never
 * blocks on backpressure; on deadline, cancellation, or budget overflow the
 * child is killed (SIGTERM, then SIGKILL after TEARDOWN_GRACE_MS) and reaped
 * before the promise resolves. A response whose bytes were dropped mid-body
 * is rejected as interrupted even if the retained prefix would parse.
 *
 * Unlike the native commands, API requests name an explicit github.com
 * repository, so no git worktree gate runs anywhere in this module. Two
 * transports share one runner: `request` issues a REST GET (in either `"full"`
 * retention mode or `"window"` retention mode for `job logs`, which keeps the
 * first and last 50 KiB of the body without tripping the 8 MiB budget), and
 * `graphql` issues a tool-authored GraphQL POST (validated before any spawn,
 * with the same deadline, budget, and teardown).
 *
 * Injectable seams (spawn function, clock) keep the whole module testable
 * network-free.
 */

import { spawn } from "node:child_process";
import { OUTPUT_CAP } from "../shared/bounded-spawn.ts";
import { buildGhEnv } from "./spawn.ts";

export const API_DEADLINE_MS = 30_000;
export const API_STDOUT_BUDGET = 8 * 1024 * 1024;
/** Dual-window cap per edge (first and last 50 KiB) for window retention mode. */
export const API_WINDOW_BYTES = OUTPUT_CAP;
/** Per-response retained header block cap (headers count against the budget). */
export const API_HEADERS_CAP = 64 * 1024;
/** Cumulative retained stderr diagnostics cap across all children. */
export const API_STDERR_CAP = 16 * 1024;
/** SIGTERM -> SIGKILL escalation delay during teardown. */
export const TEARDOWN_GRACE_MS = 5_000;

/** Removes trailing bytes of an incomplete multibyte UTF-8 sequence. */
export function trimTrailingIncomplete(buf: Buffer): Buffer {
	if (buf.length === 0) return buf;
	let start = buf.length - 1;
	const limit = Math.max(0, buf.length - 4);
	while (start > limit && (buf[start]! & 0xc0) === 0x80) start -= 1;
	const lead = buf[start]!;
	if ((lead & 0xc0) === 0xc0) {
		const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
		if (buf.length - start < expected) return buf.subarray(0, start);
	}
	return buf;
}

/** Removes leading continuation bytes of a character split at the window edge. */
export function trimLeadingContinuation(buf: Buffer): Buffer {
	let start = 0;
	while (start < buf.length && start < 3 && (buf[start]! & 0xc0) === 0x80) start += 1;
	return buf.subarray(start);
}

/** Shared omission notice inserted between dual-window head and tail. */
export function windowOmissionNotice(omitted: number): string {
	return `[gh_read: ${omitted} bytes omitted, showing first and last 50 KiB]`;
}

/** Monotonic-enough clock seam: tests inject a controllable implementation. */
export interface ApiClock {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export const defaultClock: ApiClock = {
	now: () => Date.now(),
	setTimeout,
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

type SpawnFunction = typeof spawn;
let spawnOverride: SpawnFunction | null = null;

/** Test seam: capture child argv/env/options and control spawn timing. */
export function setApiSpawnOverride(fn: SpawnFunction | null): void {
	spawnOverride = fn;
}

export type RetentionMode = "full" | "window";

export interface ApiRequestOptions {
	retention?: RetentionMode;
}

export interface BodyWindow {
	text: string;
	bodyBytes: number;
	retainedBytes: number;
	omittedBytes: number;
	windowed: boolean;
}

/** A successfully captured response. Headers are the retained header block. */
export interface GhApiResponse {
	kind: "response";
	/** HTTP status parsed from the final status line (redirect blocks skipped). */
	httpStatus: number;
	headers: string;
	body: string;
	bodyBytes: number;
	window?: BodyWindow;
}

/** A failed request. `interrupted` marks bytes dropped mid-response. */
export interface GhApiError {
	kind: "error";
	reason: string;
	httpStatus?: number;
	stderr?: string;
	/** True when the response was cut off (budget, deadline, or cancel). */
	interrupted?: boolean;
	/** False when refused/failed before a child spawned; true once spawned. */
	dispatched?: boolean;
	/** True when aborted due to the shared request deadline. */
	timedOut?: boolean;
	window?: BodyWindow;
}

export type GhApiOutcome = GhApiResponse | GhApiError;

export function isGhApiError(outcome: GhApiOutcome): outcome is GhApiError {
	return (outcome as GhApiError).kind === "error";
}

/** Budget state refused before a spawn: a stop between complete responses. */
export interface GhApiStop {
	kind: "stop";
	reason: string;
}

export type ApiRequestOutcome = GhApiOutcome | GhApiStop;

export function isGhApiStop(outcome: ApiRequestOutcome): outcome is GhApiStop {
	return (outcome as GhApiStop).kind === "stop";
}

/**
 * Outcome of one plain `gh` command: no `--include`, so stdout is the whole
 * captured body and there is no HTTP status to parse. `stdout` is empty on
 * every failure, and `stderr` carries the verbatim child stderr or a tool
 * reason when no child ran.
 */
export interface GhPlainResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

/** Dual-window body collector for `retention: "window"`. */
class BodyWindowCollector {
	private readonly headChunks: Buffer[] = [];
	private headBytes = 0;
	private readonly tailChunks: Buffer[] = [];
	private tailBytes = 0;
	private total = 0;

	push(chunk: Buffer): void {
		if (chunk.length === 0) return;
		this.total += chunk.length;
		if (this.headBytes < API_WINDOW_BYTES) {
			const keep = chunk.subarray(0, API_WINDOW_BYTES - this.headBytes);
			this.headChunks.push(keep);
			this.headBytes += keep.length;
		}
		this.tailChunks.push(chunk);
		this.tailBytes += chunk.length;
		while (this.tailBytes > API_WINDOW_BYTES) {
			const first = this.tailChunks[0]!;
			const excess = this.tailBytes - API_WINDOW_BYTES;
			if (first.length <= excess) {
				this.tailChunks.shift();
				this.tailBytes -= first.length;
			} else {
				this.tailChunks[0] = first.subarray(excess);
				this.tailBytes = API_WINDOW_BYTES;
			}
		}
	}

	assemble(interrupted: boolean): BodyWindow | null {
		const cap = Math.min(this.total, API_WINDOW_BYTES);
		const headBuf = Buffer.concat(this.headChunks);
		const tailBuf = Buffer.concat(this.tailChunks);
		const strict = new TextDecoder("utf-8", { fatal: true });
		try {
			if (this.total <= 2 * cap) {
				const overlap = 2 * cap - this.total;
				const full = Buffer.concat([headBuf.subarray(0, cap), tailBuf.subarray(overlap)]);
				const text = strict.decode(interrupted ? trimTrailingIncomplete(full) : full);
				return {
					text,
					bodyBytes: this.total,
					retainedBytes: this.total,
					omittedBytes: 0,
					windowed: false,
				};
			}
			const omitted = this.total - 2 * cap;
			const headText = strict.decode(trimTrailingIncomplete(headBuf.subarray(0, cap)));
			let tailSlice = trimLeadingContinuation(tailBuf.subarray(tailBuf.length - cap));
			if (interrupted) tailSlice = trimTrailingIncomplete(tailSlice);
			const tailText = strict.decode(tailSlice);
			return {
				text: `${headText}\n${windowOmissionNotice(omitted)}\n${tailText}`,
				bodyBytes: this.total,
				retainedBytes: 2 * cap,
				omittedBytes: omitted,
				windowed: true,
			};
		} catch {
			return null;
		}
	}
}

/** Raw result of one bounded child, before any transport interpretation. */
interface ChildCapture {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: string;
	childSpawned?: boolean;
	timedOut: boolean;
	cancelled: boolean;
	overflow: boolean;
	headerChunks: Buffer[];
	bodyChunks: Buffer[];
	window?: BodyWindowCollector;
	stderr: string;
}

export interface ApiRequester {
	/**
	 * Issues one REST GET against github.com; pathAndQuery is already encoded.
	 * Pass `{ retention: "window" }` for dual-window raw log retention.
	 * `graphql` issues a tool-authored GraphQL POST instead; both share the
	 * same deadline, captured-output budget, and teardown behavior.
	 */
	request(pathAndQuery: string, options?: ApiRequestOptions): Promise<ApiRequestOutcome>;
	/**
	 * Issues a tool-authored GraphQL POST. The query and variables are
	 * validated before any spawn; variables are transported as `-f`
	 * (string) or `-F` (number) pairs in caller order.
	 */
	graphql(query: string, variables: ReadonlyArray<readonly [string, string | number]>): Promise<ApiRequestOutcome>;
	/**
	 * Runs one plain `gh` command through the shared bounded child: no
	 * `--include`, no header or HTTP-status parsing, so stdout is the whole
	 * captured body. `env` entries override buildGhEnv().
	 */
	plain(argv: readonly string[], env?: Record<string, string | undefined>): Promise<GhPlainResult>;
	/**
	 * Attaches environment overrides to every child this requester spawns
	 * afterwards, and returns the requester. Used for the one credential the
	 * tool injects (`account` resolves to that account's token); `plain`'s own
	 * `env` argument still wins over it. A requester serves exactly one
	 * invocation, so this mutates in place: the captured-output budget, the
	 * shared deadline, and the poisoned state must stay shared with the
	 * children already spawned.
	 */
	useEnv(env: Record<string, string | undefined>): ApiRequester;
	/** Cumulative captured response bytes (headers included) so far. */
	capturedBytes(): number;
	/** True once the budget has been exhausted mid-response or up front. */
	budgetExhausted(): boolean;
	/** Absolute shared deadline (ms since the clock epoch). */
	deadline(): number;
}

export type WriteHttpMethod = "POST" | "PATCH" | "PUT";

export interface WriteApiRequester extends ApiRequester {
	/**
	 * Issues one non-retried REST mutation (`POST`, `PATCH`, `PUT`) against
	 * github.com. When `body` is defined, it is serialized as JSON on stdin via
	 * `--input -`; when `body` is undefined, `--input -` is omitted.
	 */
	mutate(method: WriteHttpMethod, pathAndQuery: string, body?: unknown): Promise<ApiRequestOutcome>;
	/**
	 * Issues one non-retried GraphQL POST via `--input -` JSON stdin
	 * (`{"query", "variables?"}`). Avoids argv size/exposure and the 512-char
	 * `-f` limit.
	 */
	graphqlJson(query: string, variables?: Record<string, unknown>): Promise<ApiRequestOutcome>;
	useEnv(env: Record<string, string | undefined>): WriteApiRequester;
}

const COMMON_ARGV = [
	"api",
	"--hostname",
	"github.com",
	"--method",
	"GET",
	"--header",
	"Accept: application/vnd.github+json",
	"--header",
	"X-GitHub-Api-Version: 2022-11-28",
	// Headers land in stdout so Link pagination can be parsed from the same
	// captured stream; they count against the cumulative budget.
	"--include",
] as const;

export interface ApiRunnerOptions {
	cwd?: string;
	clock?: ApiClock;
	signal?: AbortSignal;
	/** Deadline override (ms since clock epoch); tests only. */
	deadlineAt?: number;
}

/**
 * One runner per tool invocation. Implements ApiRequester. After a
 * mid-response truncation the runner is poisoned: further requests are
 * refused as stops because no later response could be parsed reliably.
 */
/** GraphQL variable names: the GraphQL name production. */
const GRAPHQL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Control characters rejected in the query and in string variable values. */
const GRAPHQL_CONTROL_RE = /[\u0000-\u001F\u007F]/;
/** Caller string values ride `-f`, so they are bounded to keep argv sane. */
const GRAPHQL_VALUE_MAX_CHARS = 512;

/**
 * Validates a tool-authored GraphQL request before any spawn: the query must
 * be a non-empty string without control characters, every variable name must
 * be a GraphQL name other than `query`, and every value must be either a
 * string without control characters of at most 512 characters or a safe
 * integer. Returns a rejection reason, or null when the request is valid.
 */
function graphqlArgError(query: string, variables: ReadonlyArray<readonly [string, string | number]>): string | null {
	if (typeof query !== "string" || query.length === 0) return "graphql query must be a non-empty string";
	if (GRAPHQL_CONTROL_RE.test(query)) return "graphql query must not contain control characters";
	for (const [name, value] of variables) {
		if (!GRAPHQL_NAME_RE.test(name)) return `graphql variable name '${name}' is not a valid GraphQL name`;
		if (name === "query") return "graphql variable name must not be 'query'";
		if (typeof value === "number") {
			if (!Number.isSafeInteger(value)) return `graphql variable '${name}' must be a safe integer`;
			continue;
		}
		if (typeof value !== "string") return `graphql variable '${name}' must be a string or a safe integer`;
		if (value.length > GRAPHQL_VALUE_MAX_CHARS) return `graphql variable '${name}' must be at most ${GRAPHQL_VALUE_MAX_CHARS} characters`;
		if (GRAPHQL_CONTROL_RE.test(value)) return `graphql variable '${name}' must not contain control characters`;
	}
	return null;
}

/** True when a decoded body is a JSON object (arrays and null are not). */
function isJsonObject(text: string): boolean {
	try {
		const parsed = JSON.parse(text) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
	} catch {
		return false;
	}
}

export class GhApiRunner implements WriteApiRequester {
	readonly deadlineAt: number;
	private bytes = 0;
	private stderrRetained: string[] = [];
	private stderrBytes = 0;
	private poisoned = false;
	private readonly clock: ApiClock;
	private readonly signal: AbortSignal | undefined;
	private readonly cwd: string;
	/** Overrides attached by `useEnv`, applied to every child after that call. */
	private env: Record<string, string | undefined> = {};

	constructor(options: ApiRunnerOptions = {}) {
		this.clock = options.clock ?? defaultClock;
		this.deadlineAt = options.deadlineAt ?? this.clock.now() + API_DEADLINE_MS;
		this.signal = options.signal;
		this.cwd = options.cwd ?? process.cwd();
	}

	capturedBytes(): number {
		return this.bytes;
	}

	deadline(): number {
		return this.deadlineAt;
	}

	budgetExhausted(): boolean {
		return this.poisoned || this.bytes >= API_STDOUT_BUDGET;
	}

	/** Milliseconds left on the shared deadline; never negative. */
	remainingMs(): number {
		return Math.max(0, this.deadlineAt - this.clock.now());
	}

	/** Attaches the overrides to every later child; see the interface comment. */
	useEnv(env: Record<string, string | undefined>): WriteApiRequester {
		this.env = { ...this.env, ...env };
		return this;
	}

	/**
	 * Refusals shared by every transport before a spawn: a poisoned runner, an
	 * exhausted up-front budget, an aborted signal, and an already-expired
	 * deadline. Returns null when a request may proceed.
	 */
	private preflightOutcome(): ApiRequestOutcome | null {
		if (this.poisoned) {
			return { kind: "stop", reason: "captured-output budget exceeded on an earlier response; later requests refused" };
		}
		if (this.bytes >= API_STDOUT_BUDGET) {
			return { kind: "stop", reason: `captured-output budget of ${API_STDOUT_BUDGET} bytes exhausted` };
		}
		if (this.signal?.aborted) {
			return { kind: "error", reason: "cancelled before request", interrupted: true, dispatched: false };
		}
		if (this.remainingMs() <= 0) {
			return { kind: "error", reason: `shared ${API_DEADLINE_MS} ms deadline exceeded before request`, interrupted: true, dispatched: false, timedOut: true };
		}
		return null;
	}

	async request(pathAndQuery: string, options?: ApiRequestOptions): Promise<ApiRequestOutcome> {
		return await this.executeArgv([...COMMON_ARGV, pathAndQuery], "rest", options?.retention ?? "full");
	}

	/**
	 * Non-retried REST mutation (`POST`, `PATCH`, `PUT`). Never uses `-f`/`-F`
	 * placeholder expansion and never writes temp files; sends JSON over stdin
	 * when `body` is defined.
	 */
	async mutate(method: WriteHttpMethod, pathAndQuery: string, body?: unknown): Promise<ApiRequestOutcome> {
		let stdinText: string | undefined;
		if (body !== undefined) {
			try {
				stdinText = JSON.stringify(body);
			} catch (err) {
				return {
					kind: "error",
					reason: `failed to serialize request body: ${err instanceof Error ? err.message : String(err)}`,
					dispatched: false,
				};
			}
		}
		const argv: string[] = [
			"api",
			"--hostname",
			"github.com",
			"--method",
			method,
			"--header",
			"Accept: application/vnd.github+json",
			"--header",
			"X-GitHub-Api-Version: 2022-11-28",
			"--include",
		];
		if (stdinText !== undefined) argv.push("--input", "-");
		argv.push(pathAndQuery);
		return await this.executeArgv(argv, "rest", "full", stdinText);
	}

	/**
	 * Non-retried GraphQL POST via `--input -` JSON stdin. Validated before
	 * any spawn so invalid queries/variables never reach a child process.
	 */
	async graphqlJson(query: string, variables?: Record<string, unknown>): Promise<ApiRequestOutcome> {
		if (typeof query !== "string" || query.length === 0) {
			return { kind: "error", reason: "graphql query must be a non-empty string", dispatched: false };
		}
		if (GRAPHQL_CONTROL_RE.test(query)) {
			return { kind: "error", reason: "graphql query must not contain control characters", dispatched: false };
		}
		if (variables !== undefined) {
			for (const name of Object.keys(variables)) {
				if (!GRAPHQL_NAME_RE.test(name) || name === "query") {
					return { kind: "error", reason: `graphql variable name '${name}' is not valid`, dispatched: false };
				}
			}
		}
		let stdinText: string;
		try {
			stdinText = JSON.stringify(variables !== undefined ? { query, variables } : { query });
		} catch (err) {
			return {
				kind: "error",
				reason: `failed to serialize graphql payload: ${err instanceof Error ? err.message : String(err)}`,
				dispatched: false,
			};
		}
		const argv: string[] = [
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
			"--input",
			"-",
		];
		return await this.executeArgv(argv, "graphql", "full", stdinText);
	}

	/**
	 * Tool-authored GraphQL POST. GitHub's `-f` does NOT expand `{placeholder}`
	 * values while `-F` does, so every caller-derived string rides `-f` and
	 * only the validated integer uses `-F`; a `{` or `%` in a repo name can
	 * never be expanded or reinterpreted.
	 */
	async graphql(query: string, variables: ReadonlyArray<readonly [string, string | number]>): Promise<ApiRequestOutcome> {
		const argumentError = graphqlArgError(query, variables);
		if (argumentError !== null) return { kind: "error", reason: argumentError };
		const preflight = this.preflightOutcome();
		if (preflight !== null) return preflight;
		const argv: string[] = [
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
			`query=${query}`,
		];
		for (const [name, value] of variables) {
			argv.push(typeof value === "number" ? "-F" : "-f", `${name}=${value}`);
		}
		return await this.executeArgv(argv, "graphql");
	}

	/**
	 * Runs one plain `gh` command through the shared bounded child: no
	 * `--include`, no header or HTTP-status parsing, so stdout is the whole
	 * captured body. `env` entries override buildGhEnv().
	 */
	async plain(argv: readonly string[], env?: Record<string, string | undefined>): Promise<GhPlainResult> {
		const preflight = this.preflightOutcome();
		if (preflight !== null) {
			const reason = preflight.kind === "response" ? "request refused before spawn" : preflight.reason;
			return { exitCode: null, stdout: "", stderr: reason };
		}
		return this.interpretPlain(await this.runChild([...argv], env, false));
	}

	private async executeArgv(
		argv: string[],
		mode: "rest" | "graphql",
		retention: RetentionMode = "full",
		stdin?: string,
	): Promise<ApiRequestOutcome> {
		const preflight = this.preflightOutcome();
		if (preflight !== null) return preflight;
		const capture = await this.runChild(argv, undefined, true, retention, stdin);
		return retention === "window" ? this.interpretWindowed(capture) : this.interpretApi(capture, mode);
	}

	/**
	 * One bounded child, shared by every transport: continuous drain, the
	 * cumulative captured-output budget, the per-response stderr cap, the
	 * shared deadline, abort handling, SIGTERM-then-SIGKILL teardown, and
	 * reaping before the promise resolves. Interpretation belongs to the
	 * caller. `splitHeaders` retains the `--include` header block separately;
	 * plain mode keeps every stdout byte as the body.
	 */
	private async runChild(
		argv: string[],
		env: Record<string, string | undefined> | undefined,
		splitHeaders: boolean,
		retention: RetentionMode = "full",
		stdin?: string,
	): Promise<ChildCapture> {
		const spawnFn = spawnOverride ?? spawn;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawnFn("gh", argv, {
				cwd: this.cwd,
				shell: false,
				stdio: [stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
				env: { ...buildGhEnv(), ...this.env, ...(env ?? {}) },
				windowsHide: true,
			});
		} catch (err) {
			return {
				code: null,
				signal: null,
				spawnError: err instanceof Error ? err.message : String(err),
				timedOut: false,
				cancelled: false,
				overflow: false,
				headerChunks: [],
				bodyChunks: [],
				stderr: "",
			};
		}

		if (stdin !== undefined && child.stdin) {
			// Attach the error listener before writing so an early exit / EPIPE
			// never crashes the process or masks the child's exit code/stderr.
			child.stdin.on("error", () => {});
			child.stdin.end(stdin);
		}

		return await new Promise<ChildCapture>((resolvePromise) => {
			const headerChunks: Buffer[] = [];
			const bodyChunks: Buffer[] = [];
			const windowCollector = retention === "window" ? new BodyWindowCollector() : undefined;
			let headerBytes = 0;
			let headersDone = false;
			let overflow = false;
			let timedOut = false;
			let cancelled = false;
			let settled = false;
			let childSpawned = typeof child.pid === "number";
			child.once("spawn", () => {
				childSpawned = true;
			});

			const teardown = (hard: boolean): void => {
				try {
					child.kill(hard ? "SIGKILL" : "SIGTERM");
				} catch {
					// ESRCH: already exited.
				}
			};

			let escalation: unknown;
			let deadlineHandle: unknown;
			const schedule = (fn: () => void, ms: number): unknown => {
				return this.clock.setTimeout(fn, Math.max(0, ms));
			};

			deadlineHandle = schedule(() => {
				timedOut = true;
				teardown(false);
				escalation = schedule(() => teardown(true), TEARDOWN_GRACE_MS);
			}, this.remainingMs());

			const onAbort = (): void => {
				cancelled = true;
				teardown(false);
				escalation = schedule(() => teardown(true), TEARDOWN_GRACE_MS);
			};
			this.signal?.addEventListener("abort", onAbort, { once: true });

			const retainStderr = (chunk: Buffer): void => {
				if (this.stderrBytes >= API_STDERR_CAP) return;
				const keep = chunk.subarray(0, API_STDERR_CAP - this.stderrBytes);
				this.stderrBytes += keep.length;
				this.stderrRetained.push(keep.toString("utf8"));
			};

			const tripOverflow = (): void => {
				overflow = true;
				teardown(false);
				escalation = schedule(() => teardown(true), TEARDOWN_GRACE_MS);
			};

			const pushBody = (buf: Buffer): void => {
				if (windowCollector) windowCollector.push(buf);
				else bodyChunks.push(buf);
			};

			child.stdout?.on("data", (chunk: Buffer) => {
				childSpawned = true;
				// Count every byte against the cumulative budget, then retain
				// only what fits. In full mode, bytes past the budget are
				// dropped and mark the response interrupted.
				this.bytes += chunk.length;
				if (overflow) return;
				if (retention === "full" && this.bytes > API_STDOUT_BUDGET) {
					tripOverflow();
					return;
				}
				if (splitHeaders && !headersDone) {
					// Split header block from body on the first blank line once
					// both halves are visible; headers capped independently.
					headerChunks.push(chunk);
					headerBytes += chunk.length;
					const joined = Buffer.concat(headerChunks);
					const sep = joined.indexOf("\r\n\r\n");
					const alt = sep === -1 ? joined.indexOf("\n\n") : -1;
					const at = sep !== -1 ? sep + 4 : alt !== -1 ? alt + 2 : -1;
					if (at !== -1) {
						const headerCheck = retention === "window" ? at : headerBytes;
						if (headerCheck > API_HEADERS_CAP) {
							// Header block larger than its cap cannot carry a
							// trustworthy Link header; treat as interrupted.
							tripOverflow();
							return;
						}
						headersDone = true;
						const headerPart = joined.subarray(0, at);
						const bodyPart = joined.subarray(at);
						headerChunks.length = 0;
						headerChunks.push(headerPart);
						if (bodyPart.length > 0) pushBody(bodyPart);
					} else if (retention === "window" && headerBytes > API_HEADERS_CAP) {
						tripOverflow();
					}
					return;
				}
				pushBody(chunk);
			});
			child.stderr?.on("data", retainStderr);

			const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: string): void => {
				if (settled) return;
				settled = true;
				if (deadlineHandle !== undefined) this.clock.clearTimeout(deadlineHandle);
				if (escalation !== undefined) this.clock.clearTimeout(escalation);
				this.signal?.removeEventListener("abort", onAbort);

				const stderr = this.stderrRetained.join("").trim();
				const base = { headerChunks, bodyChunks, window: windowCollector, stderr, childSpawned };
				if (cancelled || timedOut) {
					resolvePromise({ code: null, signal: null, timedOut, cancelled, overflow, ...base });
					return;
				}
				if (spawnError !== undefined) {
					this.poisoned = true;
					resolvePromise({ code: null, signal: null, spawnError, timedOut, cancelled, overflow, ...base });
					return;
				}
				if (overflow) {
					if (retention === "full") this.poisoned = true;
					resolvePromise({ code: null, signal: null, timedOut, cancelled, overflow, ...base });
					return;
				}
				resolvePromise({ code, signal, timedOut, cancelled, overflow, ...base });
			};

			child.on("error", (err: Error) => {
				finish(null, null, err.message);
			});
			child.on("close", (code, sig) => {
				finish(code, sig);
			});
		});
	}

	/**
	 * Interprets one captured `--include` child for the REST and GraphQL
	 * transports: skips leading redirect blocks, parses the final status line,
	 * applies the strict UTF-8 decode, and tolerates GraphQL's exit 1 when a
	 * 2xx body still carries usable data beside an `errors` array.
	 */
	private interpretApi(capture: ChildCapture, mode: "rest" | "graphql"): ApiRequestOutcome {
		const { code, signal, spawnError, childSpawned, timedOut, cancelled, overflow, headerChunks, bodyChunks, stderr } = capture;
		if (cancelled) return { kind: "error", reason: "cancelled mid-request", stderr, interrupted: true, dispatched: true };
		if (timedOut) {
			return { kind: "error", reason: `shared ${API_DEADLINE_MS} ms deadline exceeded mid-request`, stderr, interrupted: true, dispatched: true, timedOut: true };
		}
		if (spawnError !== undefined) {
			this.poisoned = true;
			return { kind: "error", reason: `failed to run gh api: ${spawnError}`, stderr, dispatched: Boolean(childSpawned) };
		}
		if (overflow) {
			this.poisoned = true;
			return {
				kind: "error",
				reason: `cumulative captured-output budget of ${API_STDOUT_BUDGET} bytes exceeded mid-response`,
				stderr,
				interrupted: true,
				dispatched: true,
			};
		}

		// Split the (possibly multi-block, redirect) header stream from the
		// body: skip leading HTTP blocks until the body does not start with
		// another status line.
		const raw = Buffer.concat([...headerChunks, ...bodyChunks]);
		let headers = "";
		let bodyBuf = raw;
		for (;;) {
			const sep = bodyBuf.indexOf("\r\n\r\n");
			const alt = sep === -1 ? bodyBuf.indexOf("\n\n") : -1;
			const at = sep !== -1 ? sep + 4 : alt !== -1 ? alt + 2 : -1;
			if (at === -1) break;
			const blockStart = bodyBuf.subarray(0, at).toString("utf8");
			const rest = bodyBuf.subarray(at);
			const nextIsStatus = /^HTTP\/[\d.]+ \d{3}/.test(rest.subarray(0, 32).toString("utf8").trimStart());
			headers = blockStart;
			bodyBuf = rest;
			if (!nextIsStatus) break;
		}
		const statusMatch = /HTTP\/[\d.]+ (\d{3})/.exec(headers);
		const httpStatus = statusMatch !== null ? Number(statusMatch[1]) : 0;

		// A body is only trustworthy if the child exited cleanly and the full
		// stream arrived; interrupted responses are rejected even when the
		// retained bytes would parse.
		if (signal !== null && signal !== undefined) {
			return { kind: "error", reason: `gh api terminated by signal ${signal}`, stderr, interrupted: true, dispatched: true };
		}
		let bodyText: string;
		try {
			// Strict decode: malformed UTF-8 in the body rejects the response
			// rather than silently substituting replacement characters into JSON.
			bodyText = new TextDecoder("utf-8", { fatal: true }).decode(bodyBuf);
		} catch {
			return { kind: "error", reason: "response body contained malformed UTF-8", stderr, interrupted: true, dispatched: true };
		}
		// GraphQL tolerance: GitHub's `api graphql` exits 1 even when the
		// response carries usable data beside an `errors` array. Accept that
		// exit only with a 2xx status AND a JSON object body; every other
		// nonzero code (REST always) keeps the error path below.
		const graphqlAccepted =
			mode === "graphql" && code === 1 && httpStatus >= 200 && httpStatus < 300 && isJsonObject(bodyText);
		if (code !== 0 && !graphqlAccepted) {
			if (httpStatus >= 400) {
				return {
					kind: "error",
					reason: `gh api exited with code ${code}`,
					httpStatus,
					stderr: stderr.length > 0 ? stderr : bodyText.slice(0, 512),
					dispatched: true,
				};
			}
			return { kind: "error", reason: `gh api exited with code ${code}`, stderr: stderr || bodyText.slice(0, 512), dispatched: true };
		}
		if (httpStatus < 200 || httpStatus >= 300) {
			return { kind: "error", reason: `unexpected HTTP status ${httpStatus}`, httpStatus, stderr, dispatched: true };
		}
		return {
			kind: "response",
			httpStatus,
			headers,
			body: bodyText,
			bodyBytes: bodyBuf.length,
		};
	}

	/**
	 * Interprets one captured `--include` child in window retention mode.
	 * Preserves the retained dual-window body on deadline, cancel, and HTTP
	 * error outcomes without tripping the 8 MiB budget or poisoning the runner.
	 */
	private interpretWindowed(capture: ChildCapture): ApiRequestOutcome {
		const { code, signal, spawnError, timedOut, cancelled, overflow, headerChunks, window: collector, stderr } = capture;
		if (spawnError !== undefined) {
			this.poisoned = true;
			return { kind: "error", reason: `failed to run gh api: ${spawnError}`, stderr };
		}
		const interrupted = cancelled || timedOut || signal !== null;
		const window = collector?.assemble(interrupted) ?? null;
		if (cancelled) {
			return { kind: "error", reason: "cancelled mid-request", stderr, interrupted: true, ...(window ? { window } : {}) };
		}
		if (timedOut) {
			return {
				kind: "error",
				reason: `shared ${API_DEADLINE_MS} ms deadline exceeded mid-request`,
				stderr,
				interrupted: true,
				...(window ? { window } : {}),
			};
		}
		if (overflow) {
			return {
				kind: "error",
				reason: `response header block exceeded ${API_HEADERS_CAP} bytes`,
				stderr,
				interrupted: true,
			};
		}
		const headers = Buffer.concat(headerChunks).toString("utf8");
		const statusMatch = /HTTP\/[\d.]+ (\d{3})/.exec(headers);
		const httpStatus = statusMatch !== null ? Number(statusMatch[1]) : 0;
		if (signal !== null && signal !== undefined) {
			return {
				kind: "error",
				reason: `gh api terminated by signal ${signal}`,
				stderr,
				interrupted: true,
				...(window ? { window } : {}),
			};
		}
		if (window === null) {
			return { kind: "error", reason: "response body contained malformed UTF-8", stderr, interrupted: true };
		}
		if (code !== 0) {
			return {
				kind: "error",
				reason: `gh api exited with code ${code}`,
				...(httpStatus >= 400 ? { httpStatus } : {}),
				stderr: stderr.length > 0 ? stderr : window.text.slice(0, 512),
				window,
			};
		}
		if (httpStatus < 200 || httpStatus >= 300) {
			return { kind: "error", reason: `unexpected HTTP status ${httpStatus}`, httpStatus, stderr, window };
		}
		return {
			kind: "response",
			httpStatus,
			headers,
			body: window.text,
			bodyBytes: window.bodyBytes,
			window,
		};
	}

	/**
	 * Interprets one captured plain child. stdout is the whole body, decoded
	 * strictly; every failure returns an empty stdout plus either the verbatim
	 * child stderr or a tool reason when no child ran.
	 */
	private interpretPlain(capture: ChildCapture): GhPlainResult {
		const { code, signal, spawnError, timedOut, cancelled, overflow, bodyChunks, stderr } = capture;
		if (spawnError !== undefined) {
			this.poisoned = true;
			return { exitCode: null, stdout: "", stderr: `failed to run gh: ${spawnError}` };
		}
		if (cancelled) return { exitCode: null, stdout: "", stderr: "cancelled mid-request" };
		if (timedOut) return { exitCode: null, stdout: "", stderr: `shared ${API_DEADLINE_MS} ms deadline exceeded mid-request` };
		if (overflow) {
			this.poisoned = true;
			return { exitCode: null, stdout: "", stderr: `cumulative captured-output budget of ${API_STDOUT_BUDGET} bytes exceeded mid-response` };
		}
		if (signal !== null && signal !== undefined) {
			return { exitCode: null, stdout: "", stderr: stderr.length > 0 ? stderr : `gh terminated by signal ${signal}` };
		}
		let bodyText: string;
		try {
			bodyText = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bodyChunks));
		} catch {
			return { exitCode: null, stdout: "", stderr: stderr.length > 0 ? stderr : "gh output contained malformed UTF-8" };
		}
		if (code !== 0) return { exitCode: code, stdout: "", stderr };
		return { exitCode: 0, stdout: bodyText, stderr };
	}
}
