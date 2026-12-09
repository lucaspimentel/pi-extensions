/** Serialized ownership of guard's host executions and policy transitions. */
import type { PolicyState } from "./policy/decision.ts";

/**
 * The readiness gate refused: the runtime is disposed, still tearing down, or
 * mid transition. Typed so a recording catch reads staleness instead of prose;
 * the name stays the inherited "Error" for `String(err)` call sites.
 */
export class RuntimeNotReadyError extends Error {}

export interface RuntimeOptions {
	policy: PolicyState;
	onWarning?: (message: string) => void;
}
export interface TransitionOptions {
	/** Privileged persistence must wait until no execution is active. */
	preempt?: boolean;
	expectedEpoch?: number;
	beforeCommit?: () => PolicyState | void;
}
export interface ExecutionContext {
	policy: PolicyState;
	signal: AbortSignal;
	/** Installed before spawn; tightening awaits this actual teardown. */
	setTeardown: (stop: () => Promise<void>) => void;
	revalidate: () => Promise<void>;
	/** Synchronous final check, with no await between this and spawn. */
	assertCurrent: () => void;
	teardownFailed: (error: unknown) => never;
}

export class GuardRuntime {
	private revision = 0;
	private tail: Promise<unknown> = Promise.resolve();
	private active?: { abort: AbortController; stop?: () => Promise<void>; stopping?: Promise<void> };
	private failure: string | null = null;
	private closed = false;
	private transitioning = 0;
	private currentPolicy: PolicyState;

	private readonly options: RuntimeOptions;
	constructor(options: RuntimeOptions) {
		this.options = options;
		this.currentPolicy = options.policy;
	}
	get epoch(): number { return this.revision; }
	get policy(): PolicyState { return this.currentPolicy; }
	get teardownFailure(): string | null { return this.failure; }
	assertAvailable(): void { this.assertReady(); }

	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const result = this.tail.then(fn);
		this.tail = result.catch(() => {});
		return result;
	}
	private assertReady(): void {
		if (this.failure) throw new RuntimeNotReadyError(`guard: unresolved teardown: ${this.failure}`);
		if (this.closed) throw new RuntimeNotReadyError("guard: runtime disposed");
		if (this.transitioning) throw new RuntimeNotReadyError("guard: policy transition in progress; retry the call");
	}
	private sticky(err: unknown): Error {
		if (!this.failure) {
			this.failure = err instanceof Error ? err.message : String(err);
			try { this.options.onWarning?.(`guard: unresolved teardown blocks every guarded executor and cannot be acknowledged: ${this.failure}`); } catch { /* best effort */ }
		}
		return new RuntimeNotReadyError(`guard: unresolved teardown: ${this.failure}`);
	}
	private stopActive(): Promise<void> {
		const active = this.active;
		if (!active) return Promise.resolve();
		active.abort.abort();
		if (active.stop && !active.stopping) {
			active.stopping = active.stop().catch((err) => { throw this.sticky(err); });
		}
		return active.stopping ?? Promise.resolve();
	}

	/** Dialogs happen before taking the queue. Tokens belong to one epoch only. */
	async run<T>(authorize: (policy: PolicyState, phase: "prompt" | "check") => Promise<boolean>, execute: (ctx: ExecutionContext) => Promise<T>, signal?: AbortSignal): Promise<T> {
		this.assertReady();
		const epoch = this.revision;
		if (!await authorize(this.currentPolicy, "prompt")) throw new Error("guard: execution denied");
		return this.enqueue(async () => {
			this.assertReady();
			const assertCurrent = () => {
				this.assertReady();
				if (epoch !== this.revision) throw new Error("guard: approval expired after a policy change; retry the call");
				if (signal?.aborted || abort.signal.aborted) throw new Error("aborted");
			};
			const check = async () => {
				assertCurrent();
				if (!await authorize(this.currentPolicy, "check")) throw new Error("guard: execution no longer authorized");
				assertCurrent();
			};
			const abort = new AbortController();
			const onAbort = () => { abort.abort(); void this.stopActive().catch(() => {}); };
			signal?.addEventListener("abort", onAbort, { once: true });
			this.active = { abort };
			try {
				await check();
				return await execute({ policy: this.currentPolicy, signal: abort.signal, setTeardown: (stop) => { if (this.active) this.active.stop = stop; }, revalidate: check, assertCurrent, teardownFailed: (err) => { throw this.sticky(err); } });
			} finally {
				try { if (this.active?.stopping) await this.active.stopping; }
				finally {
					this.active = undefined;
					signal?.removeEventListener("abort", onAbort);
				}
			}
		});
	}

	/** Invalidate approvals immediately, then preempt, teardown, mutate and publish. */
	transition(policy: PolicyState, commit?: () => void, validate?: () => void, options: TransitionOptions = {}): Promise<void> {
		if (options.expectedEpoch !== undefined && options.expectedEpoch !== this.revision) return Promise.reject(new Error("guard: approval expired; nothing saved or executed"));
		this.revision++;
		const transactionEpoch = this.revision;
		const checkApproval = () => {
			if (options.expectedEpoch !== undefined && transactionEpoch !== this.revision) throw new Error("guard: approval expired; nothing saved or executed");
		};
		this.transitioning++;
		// Strictness ranking mirrors the ladder order: moving up the ladder (or to
		// unrestricted) is loosening; moving down is tightening and stops active
		// host execution. allow-edits sits between default and auto: looser than
		// default (in-root writes allowed), tighter than nothing else in practice
		// but ranked by ladder position for consistency.
		const strictness = ["research", "default", "allow-edits", "auto", "trusted", "yolo", "unrestricted"];
		const tighter = strictness.indexOf(policy.profile) < strictness.indexOf(this.currentPolicy.profile);
		const hostPolicyChanged = this.hostPolicyKey(policy) !== this.hostPolicyKey(this.currentPolicy);
		const stopped = options.preempt || tighter || hostPolicyChanged ? this.stopActive() : Promise.resolve();
		// Attach now: teardown can reject before the queue becomes available.
		void stopped.catch(() => {});
		const queued = this.enqueue(async () => {
			try {
				await stopped;
				if (this.failure) throw this.sticky(this.failure);
				if (this.closed) throw new RuntimeNotReadyError("guard: runtime disposed");
				checkApproval();
				validate?.();
				checkApproval();
				const prepared = options.beforeCommit?.();
				if (prepared) policy = prepared;
				this.currentPolicy = policy;
				commit?.();
			} finally { this.transitioning--; }
		});
		// A known failed kill cannot wait behind an execution that never exits.
		const failedStop = stopped.then(() => new Promise<never>(() => {}));
		return Promise.race([queued, failedStop]);
	}

	private hostPolicyKey(policy: PolicyState): string {
		const config = policy.config;
		return JSON.stringify([config.hostBash, config.bashValidators, config.writeRoots, config.model, config.classifierEnvironment, config.classifierAllow, config.classifierSoftDeny, config.classifierHardDeny]);
	}

	/** Stops the active execution; the runtime refuses further work afterwards. */
	dispose(_reason = "session shutdown"): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (this.failure) return Promise.reject(this.sticky(this.failure));
		this.revision++;
		this.transitioning++;
		const stopped = this.stopActive();
		void stopped.catch(() => {});
		return this.enqueue(async () => {
			try {
				await stopped;
				if (this.failure) throw this.sticky(this.failure);
				this.closed = true;
			} finally { this.transitioning--; }
		});
	}
}
