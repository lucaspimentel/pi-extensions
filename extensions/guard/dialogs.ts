/**
 * FIFO gate that serializes every dialog guard owns: execution approvals,
 * read-grant prompts, the /guard profile picker, and /guard migrate
 * confirmation. Pi's TUI keeps at most one extension selector alive; a second
 * concurrent `ctx.ui.select` orphans the first and its promise never settles.
 * Unlike a plain promise-chain mutex, the gate removes aborted queued requests
 * promptly and cancels the open dialog through the selector's AbortSignal.
 *
 * The gate is deliberately independent of tool execution:
 * dialogs never hold an execution queue, and already-authorized work proceeds
 * while another call awaits a dialog. Scope is guard-local: unrelated
 * extensions can still open competing selectors, and RPC clients decide
 * whether a cancelled dialog's display closes on their side.
 */

interface Entry {
	/** Private cancellation signal handed to the dialog body. */
	controller: AbortController;
	/** "queued" until the gate starts the body, then "open" until it settles. */
	state: "queued" | "open";
	/** True once the caller's promise has settled (early or normally). */
	settled: boolean;
	/** Optional burst coalescing key. */
	burstKey?: string;
	/** Settles the caller's promise early with a rejection while the request is still queued. */
	settleEarly: ((error: unknown) => void) | null;
	/** Settles the caller's promise early with a value while the request is still queued. */
	resolveEarly: ((value: unknown) => void) | null;
	/** Removes listeners and gate ownership; idempotent. */
	release: () => void;
}

/**
 * A dialog cancelled rather than answered: the gate raises it for a caller
 * abort or an invalidating lifecycle boundary, and the selector adapters raise
 * it when a dialog closes with no answer. Typed so a recording catch classifies
 * it without parsing prose. The name stays the inherited "Error": call sites
 * render `String(err)` into user-visible reasons, and those strings must not
 * change.
 */
export class DialogCancelledError extends Error {}

/**
 * Raised only for still-queued entries by `invalidate(reason, { reevaluateQueued: true })`:
 * nothing was displayed, so the caller may re-evaluate under the new policy.
 */
export class DialogReevaluateError extends DialogCancelledError {}

/** Reason passed to AbortSignal when the caller's own signal aborted. */
function callerAbortReason(signal: AbortSignal): unknown {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	return new DialogCancelledError("guard: dialog cancelled: call aborted");
}

export function formatBurstKey(tool: string, subjects: readonly string[], reason: string): string {
	return JSON.stringify([tool, [...subjects], reason]);
}

export interface DialogBurstContext {
	/** Number of currently queued unsettled requests with the same burstKey. */
	matchingCount(): number;
	/** Early-resolve up to maxCount (or all, when omitted) currently queued unsettled requests with the same burstKey. */
	resolveMatchingQueued<U>(value: U, maxCount?: number): number;
}

export interface DialogGateOptions {
	/**
	 * The owning operation's signal. The gate never aborts this controller;
	 * it only listens. Aborting it cancels the request, promptly while queued
	 * and through the dialog signal while open.
	 */
	signal?: AbortSignal;
	/** Optional key for coalescing identical queued prompts. */
	burstKey?: string;
}

export class DialogGate {
	/** Tail of the FIFO chain; every turn settles before the next body runs. */
	private tail: Promise<void> = Promise.resolve();
	/** Queued and open requests, so invalidation can cancel all of them. */
	private readonly pending = new Set<Entry>();

	/**
	 * Cancel every queued request and abort the open dialog's signal,
	 * synchronously. Called at policy and lifecycle boundaries. Safe to call
	 * repeatedly and when nothing is pending. Does not wait for bodies to
	 * settle: an open body that observes its signal settles on its own, and
	 * the lease is held until it does. When `opts.reevaluateQueued` is true,
	 * still-queued entries reject with `DialogReevaluateError` instead of a
	 * plain `DialogCancelledError` so callers can re-evaluate under the new
	 * policy; open dialogs still receive a plain `DialogCancelledError`.
	 */
	invalidate(reason: string, opts: { reevaluateQueued?: boolean } = {}): void {
		const error = new DialogCancelledError(`guard: dialog cancelled: ${reason}`);
		const queuedError = opts.reevaluateQueued ? new DialogReevaluateError(error.message) : error;
		for (const entry of [...this.pending]) {
			if (entry.state === "queued" && !entry.settled) {
				entry.settled = true;
				entry.release();
				entry.settleEarly?.(queuedError);
			} else {
				entry.controller.abort(error);
			}
		}
	}

	/**
	 * Run one dialog body under the gate. The body receives the gate's private
	 * cancellation signal (already combined with the caller's signal) and must
	 * pass it to UI calls and honor it around its own awaits. The lease is
	 * held until the body settles; a body that ignores cancellation keeps the
	 * gate blocked, so a second selector can never replace it. A body that
	 * resolves after cancellation has an obsolete answer: the caller gets the
	 * cancellation error instead.
	 */
	run<T>(options: DialogGateOptions = {}, body: (signal: AbortSignal, burst: DialogBurstContext) => Promise<T>): Promise<T> {
		const caller = options.signal;
		if (caller?.aborted) return Promise.reject(callerAbortReason(caller));
		const entry: Entry = {
			controller: new AbortController(),
			state: "queued",
			settled: false,
			burstKey: options.burstKey,
			settleEarly: null,
			resolveEarly: null,
			release: () => {},
		};
		let resolveCaller!: (value: T) => void;
		let rejectCaller!: (error: unknown) => void;
		const result = new Promise<T>((resolve, reject) => { resolveCaller = resolve; rejectCaller = reject; });
		const release = (): void => {
			caller?.removeEventListener("abort", onCallerAbort);
			this.pending.delete(entry);
		};
		entry.release = release;
		// Invalidation uses this to settle a still-queued caller promptly.
		entry.settleEarly = (error) => rejectCaller(error);
		// Burst coalescing uses this to early-resolve a still-queued matching caller.
		entry.resolveEarly = (value) => resolveCaller(value as T);
		const onCallerAbort = (): void => {
			// Never touch the caller-owned controller; only our private one.
			const reason = callerAbortReason(caller as AbortSignal);
			if (entry.state === "queued" && !entry.settled) {
				entry.settled = true;
				release();
				rejectCaller(reason);
			} else {
				entry.controller.abort(reason);
			}
		};
		caller?.addEventListener("abort", onCallerAbort, { once: true });
		this.pending.add(entry);
		const burst: DialogBurstContext = {
			matchingCount: (): number => {
				if (entry.burstKey === undefined) return 0;
				let count = 0;
				for (const candidate of this.pending) {
					if (candidate !== entry && candidate.state === "queued" && !candidate.settled && candidate.burstKey === entry.burstKey) {
						count++;
					}
				}
				return count;
			},
			resolveMatchingQueued: <U>(value: U, maxCount?: number): number => {
				if (entry.burstKey === undefined) return 0;
				if (maxCount !== undefined && maxCount <= 0) return 0;
				let count = 0;
				for (const candidate of [...this.pending]) {
					if (maxCount !== undefined && count >= maxCount) break;
					if (candidate !== entry && candidate.state === "queued" && !candidate.settled && candidate.burstKey === entry.burstKey) {
						candidate.settled = true;
						candidate.release();
						candidate.resolveEarly?.(value);
						count++;
					}
				}
				return count;
			},
		};
		const turn = this.tail.then(async () => {
			if (entry.settled) return; // cancelled or resolved while queued: caller already settled
			entry.state = "open";
			try {
				const value = await body(entry.controller.signal, burst);
				// An answer arriving after cancellation is obsolete; reject it.
				if (entry.controller.signal.aborted) throw entry.controller.signal.reason;
				resolveCaller(value);
			} catch (error) {
				rejectCaller(error);
			} finally {
				entry.settled = true;
				release();
			}
		});
		// A failed turn must not poison the chain: later requests still run.
		this.tail = turn.then(() => undefined, () => undefined);
		return result;
	}
}
