/**
 * Guard dialog presentation for TUI mode: an inline editor-slot stage by
 * default, with a hideable overlay as the stacking fallback.
 *
 * Inline presentation (the default): the stage mounts through
 * `ui.custom(..., { overlay: false })` in Pi's editor slot, the same place
 * Pi's own selectors mount, so the transcript above stays visible and
 * scrolling while a prompt is open (the reason the overlay existed was to
 * guarantee visibility; inline achieves it without covering anything). The
 * inline stage caps its layout at `max(12, floor(rows * 0.7))` rows because
 * the host clips the editor slot from the bottom; stage components receive
 * that budget through the stage context's `rowsFor()` instead of reading the
 * terminal directly. ctrl+] collapses the prompt to a one-line hint (the
 * component keeps focus, so the same key re-expands; Esc still cancels while
 * collapsed).
 *
 * When an overlay is already on screen at mount time, an inline prompt would
 * paint underneath it (focus would reach a question the user cannot see), so
 * the inline factory yields and the stage re-mounts through Pi's own overlay
 * mode below, stacking on top of the foreign overlay.
 *
 * Overlay presentation (the fallback): the stage mounts through
 * `ui.custom(..., { overlay: true, overlayOptions, onHandle, blocked })`, so
 * Pi owns the mount (including stacking above foreign overlays, removal, and
 * the blocked program status) and hands guard the `OverlayHandle` through
 * `onHandle`. A full-width, bottom-anchored overlay with a ctrl+] hide/show
 * toggle (owned by this adapter) is what lets a long approval prompt be
 * hidden temporarily while the pending decision stays open underneath.
 *
 * The shared stage lifecycle (raw ctrl+] toggle listener, settle machinery,
 * abort settlement, error propagation) is extracted in `runOverlayStage` so
 * every stage (rule editor, step picker, steering; see ask-components.ts)
 * reuses it. Stage components built by the caller receive the
 * renderer/theme, the presentation, `rowsFor()`, and `settle()`; a setup
 * error is thrown from the factory, which rejects the mount. Inline mounts
 * share the same stage components through `runDialogStage`, which tries the
 * inline editor slot first and falls back to `runOverlayStage` when it
 * yields.
 *
 * The selector's details body (everything past the first title line) is
 * bounded to the terminal height so the choice list, key hints, and the hide
 * hint always stay visible; overflow stays reachable with the presentation's
 * page keys at any title budget, including a one-line window. The keys are
 * not always PgUp/PgDn: a fullscreen host consumes plain pageUp/pageDown for
 * transcript scrolling before any focused component that is not an overlay,
 * so an inline stage there advertises ctrl+u/ctrl+d instead (see
 * guardPageKeys). The bounded title is rendered by this adapter with public
 * API only: the selector is constructed once
 * with the full title and never mutated; each render measures the real
 * rendered controls at the current width (wrapped option labels and key
 * hints included) through a one-line-title twin instance, verifies that
 * measurement against the computed title wrap, and recomposes the selector's
 * public render output with the windowed title lines. When the controls
 * alone cannot fit the terminal, approval is disabled (only Esc passes) and
 * a warning renders; eligibility is recomputed from the live terminal
 * dimensions on every input, never from a previous paint. If the measurement
 * cannot be verified against the twin (a selector that does not match the
 * standard component's output shape), the adapter falls back to rendering
 * the selector's own output unchanged and applies the same fit check.
 *
 * The toggle is registered at the raw terminal level (`ui.onTerminalInput`)
 * because pi-tui does not deliver input to a hidden overlay's handleInput, so
 * a handler inside the component could hide but never re-show. The raw
 * listener only acts while the overlay is focused or hidden, so other
 * overlays keep their keystrokes, and it consumes the key so pi's default
 * ctrl+] editor binding never fires while the dialog is up.
 *
 * The runner observes only the supplied dialog signal: it never aborts a
 * caller-owned controller, settlement and cleanup are idempotent, and late
 * stage callbacks are ignored. Only guard-owned resources are removed (the
 * raw listener); Pi removes and disposes the mount. Every setup failure
 * propagates the genuine error; the display is never retried. Hosts missing
 * the required capabilities must fall back to signal-aware native dialogs
 * BEFORE calling the runner (see supportsOverlayStages); the runner itself
 * fails closed.
 *
 * Every stage mount also carries a blocked program status (OSC 7501) for the
 * dialog's whole lifetime: a terminal or app that tracks pane attention
 * (Herdr's app, for one) reads that report and nothing else, and Pi core
 * emits it only for a dialog that asks, using the dialog title's first line
 * as the message (see dialogBlockedStatus). Stages mount one at a time, so a
 * multi-stage interaction can briefly report working between two blocked
 * mounts, like the accepted flash between back-to-back dialogs.
 */

import {
	getKeybindings,
	isKeyRepeat,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type KeyId,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
} from "@earendil-works/pi-tui";

import { DialogCancelledError } from "./dialogs.ts";

const HIDE_KEY = "ctrl+]";
const HINT_LABEL = `1-9 quick-select \u00b7 ${HIDE_KEY} hide/show`;

/** Structural subset of the host theme used by guard's overlay stages. */
export interface GuardAskTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** Minimal component contract for a mounted stage (Component + dispose). */
export interface GuardSelectorLike {
	render(width: number): readonly string[];
	handleInput(data: string): void;
	dispose(): void;
}

/**
 * Blocked program status (OSC 7501) reported to the terminal while a guard
 * dialog waits for input. Herdr's app derives a pane's attention state from
 * exactly this report, so every stage mount must carry one.
 */
export interface GuardBlockedStatus {
	kind: "permission" | "question" | "auth";
	message: string;
}

/**
 * The blocked status for one guard dialog: pi's own convention, mirrored from
 * its `dialogBlockedStatus`, is a permission block whose message is the first
 * line of the dialog title (later lines hold paths, rules, and reasons).
 */
export function dialogBlockedStatus(title: string): GuardBlockedStatus {
	return { kind: "permission", message: title.split(/\r?\n/, 1)[0] };
}

/** Subset of ExtensionContext.ui the adapter needs (structurally satisfied by
 * the real TUI context). `custom` carries both presentations (Pi's editor slot
 * and Pi's overlay mode) and is what gates the inline-first presentation;
 * `onTerminalInput` is what the overlay's raw hide/show toggle needs. */
export interface GuardAskUI {
	select(title: string, options: string[], opts?: { signal?: AbortSignal; blockedKind?: "permission" | "question" | "auth" }): Promise<string | undefined>;
	custom<T>(
		factory: (
			tui: TUI,
			theme: GuardAskTheme,
			keybindings: unknown,
			done: (result: T) => void,
		) => Component & { dispose?(): void },
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions;
			onHandle?: (handle: OverlayHandle) => void;
			blocked?: GuardBlockedStatus;
		},
	): Promise<T>;
	onTerminalInput(handler: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

/** Host implementations injected by index.ts so tests can substitute them. */
export interface GuardAskOverlayDeps {
	matchesKey(data: string, key: string): boolean;
	isKeyRelease(data: string): boolean;
	isKeyRepeat(data: string): boolean;
	ExtensionSelectorComponent: new (
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: { tui?: TUI },
	) => GuardSelectorLike;
}

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new DialogCancelledError("guard: dialog cancelled: call aborted");
}

function terminalMetric(tui: TUI, metric: "rows" | "columns"): number {
	const value = (tui as unknown as { terminal?: { rows?: unknown; columns?: unknown } }).terminal?.[metric];
	return typeof value === "number" && Number.isFinite(value) && value >= 1 ? value : Number.POSITIVE_INFINITY;
}

/** Text component padding math, mirrored from the public pi-tui Text so the
 * computed title wrap matches the selector's own rendering exactly. */
export function textContentWidth(width: number): number {
	const padX = Math.min(1, Math.max(0, Math.floor((width - 1) / 2)));
	return Math.max(1, width - padX * 2);
}

/** One rendered title/hint line, padded to the full width like Text does. */
export function paddedLine(line: string, width: number): string {
	const padX = Math.min(1, Math.max(0, Math.floor((width - 1) / 2)));
	const text = " ".repeat(padX) + line;
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

/** True when the host can stack a stage as an overlay with the raw hide/show
 * toggle: Pi's overlay mode (any host with `ui.custom`) plus raw terminal
 * input for the toggle. */
export function supportsOverlayStages(ui: GuardAskUI): boolean {
	return typeof ui.custom === "function" && typeof ui.onTerminalInput === "function";
}

/** How a stage is mounted. The two paths do not receive the same keys: only
 * the overlay path is deferred to by the fullscreen viewport's page shortcuts. */
export type GuardStagePresentation = "inline" | "overlay";

/** Page keys for one stage, plus the label to advertise in its hints. */
export interface GuardPageKeys {
	up: KeyId;
	down: KeyId;
	label: string;
}

/**
 * Resolve the page keys a stage can actually receive. A fullscreen host
 * (TuiAltScreen) registers its transcript-scroll shortcuts on raw terminal
 * input before any extension or component listener and defers only to a
 * focused overlay, so plain pageUp/pageDown never reach a component mounted
 * inline in Pi's editor slot; that presentation pages with ctrl+u/ctrl+d
 * (control bytes no terminal intercepts) instead. Overlays and regular-mode
 * inline stages keep the conventional PgUp/PgDn, and an unknown mode is
 * treated as regular so a host that omits the metric keeps today's keys.
 */
export function guardPageKeys(presentation: GuardStagePresentation, mode: string | undefined): GuardPageKeys {
	if (presentation === "inline" && mode === "fullscreen") {
		return { up: "ctrl+u", down: "ctrl+d", label: "ctrl+u/ctrl+d" };
	}
	return { up: "pageUp", down: "pageDown", label: "PgUp/PgDn" };
}

/** Context handed to a stage component factory by runDialogStage. */
export interface GuardStageContext<T> {
	tui: TUI;
	theme: GuardAskTheme;
	/** Inline editor-slot mount or overlay (see guardPageKeys). */
	presentation: GuardStagePresentation;
	/** Rows the stage may lay out in: the full terminal (overlay) or the
	 * budgeted editor-slot window (inline). Stages must never read the
	 * terminal's rows directly. */
	rowsFor(): number;
	/** Settle the stage with a value (idempotent; the first settle wins). */
	settle(value: T): void;
}

// ── Inline presentation ───────────────────────────────────────────────

/** Inline row budget. A component in Pi's editor slot only receives a width,
 * and the host clips the slot from the bottom when the dock outgrows the
 * screen, so the inline stage caps itself at the same idiom rpiv-ask-user-
 * question uses: `max(12, floor(rows * 0.7))`. Past the cap, the stage's own
 * degraded/blocked modes take over. */
const INLINE_ROW_RATIO = 0.7;
const INLINE_MIN_ROWS = 12;

/** Map the terminal's row count to the rows an inline stage may render. */
export function inlineRowBudget(terminalRows: number): number {
	return Math.min(terminalRows, Math.max(INLINE_MIN_ROWS, Math.floor(terminalRows * INLINE_ROW_RATIO)));
}

/** Sentinel resolved by an inline mount that found an overlay already on
 * screen: the caller remounts the stage through Pi's overlay mode. */
const YIELD_TO_OVERLAY = Symbol("guard: inline slot yields to an open overlay");

/** Inert component returned by an inline mount that resolved before mounting
 * (pi discards it unmounted). */
const INERT_INLINE: Component & { dispose(): void } = {
	render: () => [] as string[],
	invalidate: () => {},
	handleInput: () => {},
	dispose: () => {},
};

/** Wrap a stage component with the inline ctrl+] collapse behavior: collapsed
 * renders one dim hint line; ctrl+] (press only) toggles; Esc while collapsed
 * still cancels; every other key reaches the stage only while expanded. */
function withInlineCollapse<T>(
	inner: Component & { dispose?(): void; invalidate?(): void },
	stage: { theme: GuardAskTheme; settle(value: T | undefined): void },
): Component & { dispose(): void; invalidate(): void } {
	let collapsed = false;
	return {
		render(width: number): readonly string[] {
			if (!collapsed) return inner.render(width);
			const text = `guard: prompt collapsed \u00b7 ${HIDE_KEY} expand \u00b7 esc cancel`;
			return [paddedLine(stage.theme.fg("dim", truncateToWidth(text, Math.max(1, width))), width)];
		},
		handleInput(data: string): void {
			if (matchesKey(data, HIDE_KEY)) {
				// Kitty-protocol terminals report press, repeat, and release
				// separately; toggle only on the initial press.
				if (!isKeyRelease(data) && !isKeyRepeat(data)) collapsed = !collapsed;
				return;
			}
			if (collapsed) {
				// Cancel still works while collapsed (fail open for user control).
				if (getKeybindings().matches(data, "tui.select.cancel")) stage.settle(undefined);
				return;
			}
			inner.handleInput?.(data);
		},
		dispose: () => inner.dispose?.(),
		invalidate: () => inner.invalidate?.(),
	};
}

/**
 * Run one host mount under the shared dialog settlement contract. The mount
 * captures the host's completion callback, so an abort settles the mount
 * first (the host restores its editor slot or removes its overlay only then)
 * and rejects with the same cancellation error in both presentations. `done`
 * is captured by `mount`; the first settle wins, `release` (guard-owned
 * listeners) runs once on every path, and a synchronous throw or a rejected
 * mount propagates unchanged: the display is never retried.
 */
function runHostMount<T>(
	signal: AbortSignal,
	mount: (captureDone: (done: (result: T) => void) => void) => Promise<T>,
	release: () => void = () => {},
): Promise<T> {
	let aborted = false;
	let done: ((result: T) => void) | undefined;
	const onAbort = (): void => {
		aborted = true;
		// A second abort-settle is a no-op (the stage's own settle already ran or
		// the host is gone).
		try { done?.(undefined as T); } catch { /* host already settled */ }
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const finish = (): void => {
		try { signal.removeEventListener("abort", onAbort); } catch { /* never throws on standard signals */ }
		try { release(); } catch { /* unsubscribing guard's listener is best effort */ }
	};
	let host: Promise<T>;
	try {
		host = mount((hostDone) => { done = hostDone; });
	} catch (error) {
		finish();
		return Promise.reject(error);
	}
	return host.then(
		(value) => {
			finish();
			if (aborted) throw abortReason(signal);
			return value;
		},
		(error) => {
			finish();
			throw error;
		},
	);
}

/**
 * Mount one stage inline in Pi's editor slot via `ui.custom({ overlay: false,
 * blocked })`. Resolves with the stage value, or the YIELD sentinel when an
 * overlay was already on screen at mount (the caller then remounts through
 * Pi's overlay mode). Pi reports the blocked status for the whole inline
 * mount, since the stage stays visible until it settles.
 */
function runInlineStage<T>(
	ui: GuardAskUI,
	signal: AbortSignal,
	build: (ctx: GuardStageContext<T>) => Component & { dispose?(): void; invalidate?(): void },
	blocked?: GuardBlockedStatus,
): Promise<T | typeof YIELD_TO_OVERLAY> {
	return runHostMount<T | typeof YIELD_TO_OVERLAY>(signal, (captureDone) => ui.custom<T | typeof YIELD_TO_OVERLAY>((tui, theme, _keybindings, hostDone) => {
		captureDone(hostDone);
		const overlayTui = tui as unknown as { hasOverlay?: () => boolean };
		if (typeof overlayTui.hasOverlay === "function" && overlayTui.hasOverlay()) {
			// An overlay owns the screen: an inline prompt would paint under it
			// while input reaches a question the user cannot see.
			hostDone(YIELD_TO_OVERLAY);
			return INERT_INLINE;
		}
		const rowsFor = (): number => {
			const rows = terminalMetric(tui, "rows");
			return Math.min(rows, inlineRowBudget(rows));
		};
		const ctx: GuardStageContext<T> = {
			tui,
			theme,
			presentation: "inline",
			rowsFor,
			settle: (value) => hostDone(value),
		};
		return withInlineCollapse(build(ctx), { theme, settle: (value) => hostDone(value as T) });
	}, { overlay: false, ...(blocked ? { blocked } : {}) }));
}

/** Options for runDialogStage. */
export interface DialogStageOptions<T> {
	build(ctx: GuardStageContext<T>): Component & { dispose?(): void; invalidate?(): void };
	/** Blocked status (OSC 7501) reported while this stage waits for input. */
	blocked?: GuardBlockedStatus;
	/** Called when the host cannot render the stage at all (no `ui.custom`, or
	 * an open overlay on a host that cannot stack one). Selector dialogs keep
	 * the signal-aware native fallback; stages that REQUIRE guard delivery omit
	 * this and the runner fails closed. */
	fallbackWhenUnusable?: (ui: GuardAskUI, signal: AbortSignal) => Promise<T>;
}

/**
 * Run one guard prompt stage with the inline-first presentation: mount in
 * Pi's editor slot when the host provides `ui.custom`; when an overlay is
 * already on screen at mount (the inline factory yields), remount through
 * Pi's overlay mode. Genuine setup errors propagate; the display is never
 * retried.
 */
export async function runDialogStage<T>(ui: GuardAskUI, signal: AbortSignal, options: DialogStageOptions<T>): Promise<T> {
	if (signal.aborted) return Promise.reject(abortReason(signal));
	if (typeof ui.custom === "function") {
		const inline = await runInlineStage<T>(ui, signal, options.build, options.blocked);
		if (inline !== YIELD_TO_OVERLAY) return inline;
		// An overlay owns the screen, so the stage must stack above it: only Pi's
		// overlay mode can, and the hide/show toggle needs raw terminal input.
		if (supportsOverlayStages(ui)) return runOverlayStage<T>(ui, signal, options.build, options.blocked);
	}
	if (options.fallbackWhenUnusable) return options.fallbackWhenUnusable(ui, signal);
	throw new Error("guard: dialog stages require ui.custom and onTerminalInput capabilities");
}

/** Overlay geometry for every stage: full width, bottom-anchored, no margin,
 * so a long approval prompt never covers the transcript's tail. */
const OVERLAY_OPTIONS: OverlayOptions = {
	anchor: "bottom-center",
	width: "100%",
	maxHeight: "100%",
	margin: { left: 0, right: 0, bottom: 0 },
};

/**
 * Run one guard overlay stage through Pi's overlay mode. The factory receives
 * the renderer/theme plus the stage context and returns the overlay component;
 * the runner owns the ctrl+] toggle, abort settlement, and removal of the raw
 * listener only, because Pi owns the mount, the handle, and the component's
 * disposal. A setup error thrown from the factory rejects the mount and
 * propagates; the display is never retried.
 */
function runOverlayStage<T>(
	ui: GuardAskUI,
	signal: AbortSignal,
	build: (ctx: GuardStageContext<T>) => Component & { dispose?(): void },
	blocked?: GuardBlockedStatus,
): Promise<T> {
	if (signal.aborted) return Promise.reject(abortReason(signal));
	if (!supportsOverlayStages(ui)) {
		return Promise.reject(new Error("guard: overlay stages require ui.custom and onTerminalInput capabilities"));
	}

	// Operation-scoped raw toggle listener. Registered before the mount so
	// ctrl+] during setup is handled consistently (no handle yet: pass
	// through). Acts only while the overlay is focused or hidden.
	let handle: OverlayHandle | undefined;
	let announcedHide = false;
	const removeToggle = ui.onTerminalInput((data) => {
		if (!handle) return undefined;
		// Never toggle a dialog from underneath a different overlay that owns input.
		if (!handle.isHidden() && !handle.isFocused()) return undefined;
		if (!matchesKey(data, HIDE_KEY)) return undefined;
		// Kitty-protocol terminals report press, repeat, and release as
		// separate events; toggle only on the initial press.
		if (isKeyRelease(data) || isKeyRepeat(data)) return { consume: true };
		const hidden = !handle.isHidden();
		handle.setHidden(hidden);
		if (hidden && !announcedHide) {
			announcedHide = true;
			try { ui.notify(`guard: prompt hidden; press ${HIDE_KEY} to reopen`, "info"); } catch { /* cosmetic */ }
		}
		return { consume: true };
	});

	return runHostMount<T>(signal, (captureDone) => ui.custom<T>((tui, theme, _keybindings, hostDone) => {
		captureDone(hostDone);
		return build({
			tui,
			theme,
			presentation: "overlay",
			rowsFor: () => terminalMetric(tui, "rows"),
			settle: (value: T) => hostDone(value),
		});
	}, {
		overlay: true,
		overlayOptions: OVERLAY_OPTIONS,
		onHandle: (overlayHandle) => { handle = overlayHandle; },
		...(blocked ? { blocked } : {}),
	}), removeToggle);
}

// The runner's key predicates come from pi-tui directly (the same public
// functions index.ts injects into the selector adapter).

/**
 * Build one guard selector stage component: the ExtensionSelectorComponent
 * plus guard's bounded-title window, fit checks, and key hints. Shared by the
 * inline and overlay presentations; `rowsFor` supplies the layout budget (the
 * full terminal for the overlay, the budgeted editor-slot window inline).
 */
function buildSelectorStage(
	deps: GuardAskOverlayDeps,
	tui: TUI,
	theme: GuardAskTheme,
	title: string,
	options: string[],
	stage: { settle(value: string | undefined): void; rowsFor(): number; presentation: GuardStagePresentation },
): Component & { dispose(): void; invalidate(): void } {
	const { matchesKey, isKeyRelease, isKeyRepeat, ExtensionSelectorComponent } = deps;
	// Resolved live from the presentation and the current mode: a host that
	// swaps its renderer must not keep advertising keys the new one swallows.
	const pageKeys = (): GuardPageKeys => guardPageKeys(stage.presentation, tui.mode);

	// Scrolling state for the details window; clamped against the current
	// layout budget on every layout computation.
	let detailOffset = 0;
	let pageLines = 1;
	// Fail closed until a layout computation proves the decision controls fit.
	let approvalDisabled = true;

	// One-entry wrap cache: the title wrap depends only on the width.
	let wrappedCacheWidth = -1;
	let wrappedCache: string[] = [];
	const wrappedTitle = (width: number): string[] => {
		if (width !== wrappedCacheWidth) {
			wrappedCache = wrapTextWithAnsi(title.replace(/\t/g, "   "), textContentWidth(width));
			wrappedCacheWidth = width;
		}
		return wrappedCache;
	};

	const hintLines = (theme: GuardAskTheme, width: number): string[] => {
		return wrapTextWithAnsi(HINT_LABEL, Math.max(1, width)).map((line) => {
			const pad = Math.max(0, Math.floor((width - visibleWidth(line)) / 2));
			return " ".repeat(pad) + theme.fg("dim", line);
		});
	};

	const selector = new ExtensionSelectorComponent(title, options, (option) => stage.settle(option), () => stage.settle(undefined), { tui });
	const twin = new ExtensionSelectorComponent("x", options, () => {}, () => {}, { tui });

	/**
	 * Compute the layout state at the given width from live measurements.
	 * Shared by render and input handling so eligibility never depends on
	 * an earlier paint.
	 */
	const planLayout = (width: number): { mode: "full" | "degraded" | "fallback"; maxTitle: number; titleLines: number } | "blocked" => {
		const rows = stage.rowsFor();
		const hint = hintLines(theme, width);
		const titleLines = wrappedTitle(width).length;
		const fullCount = selector.render(width).length;
		const twinCount = twin.render(width).length;
		if (fullCount - twinCount === titleLines - 1 && fullCount >= titleLines + 2) {
			// Verified standard shape: [border, spacer, title..., spacer, ...].
			// Recompose the public render output with the bounded title.
			const chrome = fullCount - titleLines;
			const maxTitle = rows - chrome - hint.length;
			if (maxTitle >= 1) return { mode: "full", maxTitle, titleLines };
			// No room for even one title line: keep the controls visible
			// without the details and disable approval.
			if (chrome + hint.length <= rows) return { mode: "degraded", maxTitle: 0, titleLines };
			return "blocked";
		}
		// Unverifiable shape: render the selector's own output unchanged and
		// apply the same fit check.
		if (fullCount + hint.length <= rows) return { mode: "fallback", maxTitle: titleLines, titleLines };
		return "blocked";
	};

	const windowLines = (wrapped: string[], maxTitle: number, width: number): { body: string[]; indicator: string | null } => {
		if (wrapped.length <= maxTitle) {
			detailOffset = 0;
			pageLines = Math.max(1, wrapped.length);
			return { body: wrapped, indicator: null };
		}
		// Scrollable: reserve one row for the indicator when there is room;
		// a one-line window pages through the details without an indicator.
		const contentCount = maxTitle >= 2 ? maxTitle - 1 : 1;
		detailOffset = Math.min(Math.max(0, detailOffset), wrapped.length - contentCount);
		pageLines = contentCount;
		const body = [...wrapped.slice(detailOffset, detailOffset + contentCount)];
		const indicator = maxTitle >= 2
			? truncateToWidth(theme.fg("dim", `… ${detailOffset} above, ${wrapped.length - detailOffset - contentCount} below (${pageKeys().label} to scroll)`), textContentWidth(width))
			: null;
		return { body, indicator };
	};

	const blockedLines = (width: number, rows: number): string[] => {
		const message = "guard: terminal too short for this dialog; enlarge the terminal or press esc to cancel";
		return wrapTextWithAnsi(message, Math.max(1, width))
			.slice(0, Math.max(1, rows))
			.map((line) => theme.fg("error", line));
	};

	const overlay: Component & { dispose(): void; invalidate(): void } = {
		render: (width: number): string[] => {
			const plan = planLayout(width);
			const rows = stage.rowsFor();
			let lines: string[];
			if (plan === "blocked") {
				approvalDisabled = true;
				return blockedLines(width, rows);
			}
			const hint = hintLines(theme, width);
			const fullRendered = selector.render(width);
			if (plan.mode === "full") {
				approvalDisabled = false;
				const window = windowLines(wrappedTitle(width), plan.maxTitle, width);
				const windowBlock = [...window.body.map((line) => paddedLine(theme.fg("accent", theme.bold(line)), width))];
				if (window.indicator !== null) windowBlock.push(paddedLine(window.indicator, width));
				lines = [...fullRendered.slice(0, 2), ...windowBlock, ...fullRendered.slice(2 + plan.titleLines), ...hint];
			} else if (plan.mode === "degraded") {
				// Controls fit, details do not: no title window, approval disabled.
				approvalDisabled = true;
				lines = [...fullRendered.slice(0, 2), ...fullRendered.slice(2 + plan.titleLines), ...hint];
			} else {
				approvalDisabled = false;
				lines = [...fullRendered, ...hint];
			}
			if (lines.length > rows) {
				// Belt and suspenders: never emit more lines than the layout allows.
				approvalDisabled = true;
				return blockedLines(width, rows);
			}
			return lines;
		},
		handleInput: (data: string): void => {
			// Recompute eligibility from the live dimensions; never trust a cached
			// flag from a previous paint.
			const livePlan = planLayout(terminalMetric(tui, "columns"));
			approvalDisabled = livePlan === "blocked" || livePlan.mode === "degraded";
			if (approvalDisabled) {
				// Fail closed: cancel still works, selection and confirm do not.
				if (getKeybindings().matches(data, "tui.select.cancel")) selector.handleInput(data);
				return;
			}
			const keys = pageKeys();
			if (matchesKey(data, keys.up)) {
				detailOffset = Math.max(0, detailOffset - pageLines);
				return;
			}
			if (matchesKey(data, keys.down)) {
				detailOffset = Math.max(0, detailOffset + pageLines);
				return;
			}
			if (/^[1-9]$/.test(data) && !isKeyRelease(data) && !isKeyRepeat(data)) {
				const idx = Number(data) - 1;
				if (idx < options.length) {
					stage.settle(options[idx]);
					return;
				}
			}
			selector.handleInput(data);
		},
		dispose: (): void => {
			selector.dispose();
			twin.dispose();
		},
		invalidate: (): void => {
			// The title window is recomputed per render; only the selectors cache.
			(selector as { invalidate?: () => void }).invalidate?.();
			(twin as { invalidate?: () => void }).invalidate?.();
		},
	};
	return overlay;
}

/**
 * Build the guardAskSelect helper. TUI hosts mount the selector inline in
 * Pi's editor slot (the transcript stays visible and scrolling); when an
 * overlay is already on screen at mount, the stage stacks through Pi's
 * overlay mode instead. Hosts without the required capabilities fall
 * back to the plain signal-aware `ui.select` before anything is mounted.
 */
export function createGuardAskSelect(deps: GuardAskOverlayDeps) {
	return function guardAskSelect(ui: GuardAskUI, title: string, options: string[], signal: AbortSignal): Promise<string | undefined> {
		return runDialogStage<string | undefined>(ui, signal, {
			build: (ctx) => buildSelectorStage(deps, ctx.tui, ctx.theme, title, options, ctx),
			blocked: dialogBlockedStatus(title),
			// Missing renderer capability: signal-aware native selector (the
			// pre-existing fallback; never retried after a failure).
			fallbackWhenUnusable: (fallbackUi, fallbackSignal) => fallbackUi.select(title, options, { signal: fallbackSignal, blockedKind: "permission" }),
		});
	};
}
