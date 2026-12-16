// Adapter-level tests for the guard hideable dialog overlay
// (extensions/guard/ask-overlay.ts). Fake-host tests cover the native
// fallback, the overlay-mode mount and blocked status, ctrl+] toggle
// semantics, bounded rendering, settlement, and the cancellation contract.
// Real pi-tui tests over a controlled terminal boundary cover layout,
// hide/show, selection survival, and the foreign-overlay ownership guarantee.
// Wiring through the registered guard handlers is covered in
// tests/guard-dialogs.test.mts.
// Run: node --test tests/guard-ask-overlay.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";

import { ExtensionSelectorComponent, initTheme } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	stripTerminalSequences,
	Text,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { createGuardAskSelect } from "../extensions/guard/ask-overlay.ts";
import { stageMountCustom, stageMountHandle, stageMountTick, type StageMountTui } from "./guard-stage-host.mts";

initTheme("dark", false);

const THEME = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const CTRL_BRACKET = "\x1d"; // ctrl+] control byte
const KITTY_PRESS = "\x1b[93;5u";
const KITTY_REPEAT = "\x1b[93;5:2u";
const KITTY_RELEASE = "\x1b[93;5:3u";
const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const HIDE_HINT = "hide/show";

const askSelect = createGuardAskSelect({ matchesKey, isKeyRelease, isKeyRepeat, ExtensionSelectorComponent });

const tick = stageMountTick;

function longTitle(lines: number): string {
	return ["guard: bash", "ask rule matched", ...Array.from({ length: lines }, (_, i) => `detail line ${i + 1}`)].join("\n");
}

// ── Fake host scaffolding ─────────────────────────────────────────────────────

/** A fake TUI whose terminal rows can be mutated mid-dialog (resize tests). */
function makeFakeTui(rows?: { value: number }, opts: { failShowOverlay?: Error; mode?: string } = {}) {
	const terminal = { columns: 80, get rows() { return rows?.value ?? 24; } };
	let hideOverlayCalls = 0;
	const tui: any = {
		terminal,
		mode: opts.mode ?? "regular",
		// These tests cover the overlay presentation, which the inline factory
		// yields to whenever an overlay is already on screen (the inline editor
		// slot itself is covered in tests/guard-ask-inline.test.mts).
		hasOverlay: () => true,
		requestRender() {},
		showOverlay: () => {
			if (opts.failShowOverlay) throw opts.failShowOverlay;
			return stageMountHandle();
		},
		hideOverlay() { hideOverlayCalls++; },
	};
	return { tui, hideOverlayCount: () => hideOverlayCalls };
}

function makeFakeUI(tui: unknown, opts: { custom?: boolean; onTerminalInput?: boolean; selectResult?: string | undefined } = {}) {
	const { custom, calls: mountCalls, mounts } = stageMountCustom(tui as StageMountTui, THEME);
	const selectCalls: Array<{ title: string; options: string[]; opts: unknown }> = [];
	const inputHandlers: Array<(data: string) => unknown> = [];
	const removedHandlers: string[] = [];
	const notifications: string[] = [];
	const ui: Record<string, unknown> = {
		notify: (message: string) => notifications.push(message),
		select: async (title: string, options: string[], selectOpts?: unknown) => {
			selectCalls.push({ title, options, opts: selectOpts });
			return opts.selectResult;
		},
	};
	if (opts.custom !== false) ui.custom = custom;
	if (opts.onTerminalInput !== false) {
		ui.onTerminalInput = (handler: (data: string) => unknown) => {
			inputHandlers.push(handler);
			return () => {
				const index = inputHandlers.indexOf(handler);
				if (index >= 0) inputHandlers.splice(index, 1);
				removedHandlers.push("removed");
			};
		};
	}
	return {
		ui,
		mountCalls,
		mounts,
		selectCalls,
		inputHandlers,
		removedHandlers,
		notifications,
		// A lifecycle reset (Pi's resetExtensionUI) drops the mount it owns
		// without calling the completion callback.
		dropMounted: () => { for (const mount of mounts) mount.handle?.hide(); },
	};
}

/** Invoke the adapter without awaiting. The mount completes before the
 * returned promise is awaited. */
function open(ui: Record<string, unknown>, title: string, options: string[], signal: AbortSignal) {
	const promise = (askSelect as (ui: unknown, title: string, options: string[], signal: AbortSignal) => Promise<string | undefined>)(ui, title, options, signal);
	// A pending promise must never surface as an unhandled rejection; every
	// test settles its dialog explicitly.
	promise.catch(() => {});
	return { promise, raw: promise };
}

// ── Native fallback (before anything is mounted) ──────────────────────────────

test("a host without ui.custom falls back to the signal-aware native selector", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui, { custom: false });
	const controller = new AbortController();
	const { promise } = open(host.ui, "t", ["a", "b"], controller.signal);
	assert.equal(await promise, undefined, "the fallback resolves through ui.select");
	assert.equal(host.selectCalls.length, 1);
	assert.equal((host.selectCalls[0].opts as { signal?: AbortSignal }).signal, controller.signal, "the native selector receives the dialog signal");
	assert.equal((host.selectCalls[0].opts as { blockedKind?: string }).blockedKind, "permission", "the native selector receives blockedKind: permission");
	assert.equal(host.inputHandlers.length, 0, "no raw listener is registered for a fallback");
	assert.equal(host.mounts.length, 0, "no overlay is mounted for a fallback");
});

test("a host without onTerminalInput falls back to the native selector", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui, { onTerminalInput: false });
	const controller = new AbortController();
	await open(host.ui, "t", ["a"], controller.signal).promise;
	assert.equal(host.mountCalls.length, 1, "the inline slot was tried before the overlay");
	assert.equal(host.mountCalls[0].overlay, false, "the inline attempt never asks for overlay mode");
	assert.equal(host.selectCalls.length, 1);
	assert.equal(host.mounts.length, 0, "a stage that cannot stack above the open overlay never mounts");
});

test("a selector construction failure removes the raw listener and propagates", async () => {
	const constructionFailure = new Error("probe construction failed");
	const failingAsk = createGuardAskSelect({
		matchesKey, isKeyRelease, isKeyRepeat,
		ExtensionSelectorComponent: function () {
			throw constructionFailure;
		} as unknown as typeof ExtensionSelectorComponent,
	});
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	await assert.rejects((failingAsk as (ui: unknown, title: string, options: string[], signal: AbortSignal) => Promise<string | undefined>)(host.ui, "t", ["a"], controller.signal), (error: unknown) => error === constructionFailure);
	assert.equal(host.inputHandlers.length, 0, "the raw listener was removed");
	assert.equal(host.mounts.length, 0, "the overlay never mounted");
});

test("a contract-conforming selector without SDK internals renders through the recomposition fallback", async () => {
	class MinimalSelector {
		onSelect: (option: string) => void;
		onCancel: () => void;
		constructor(_title: string, _options: string[], onSelect: (option: string) => void, onCancel: () => void) {
			this.onSelect = onSelect;
			this.onCancel = onCancel;
		}
		render() { return ["Allow once", "Deny"]; }
		handleInput(data: string) { if (data === ESC) this.onCancel(); if (data === ENTER) this.onSelect("Allow once"); }
		dispose() {}
		invalidate() {}
	}
	const minimalAsk = createGuardAskSelect({
		matchesKey, isKeyRelease, isKeyRepeat,
		ExtensionSelectorComponent: MinimalSelector as unknown as typeof ExtensionSelectorComponent,
	});
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const promise = (minimalAsk as (ui: unknown, title: string, options: string[], signal: AbortSignal) => Promise<string | undefined>)(host.ui, longTitle(20), ["Allow once", "Deny"], controller.signal);
	promise.catch(() => {});
	await tick();
	assert.doesNotThrow(() => host.mounts[0].component.render(80), "a selector without the standard output shape renders through the fallback");
	assert.doesNotThrow(() => host.mounts[0].component.handleInput(DOWN), "input works without SDK internals");
	host.mounts[0].component.handleInput(ESC);
	assert.equal(await promise, undefined);
});

test("a pre-aborted signal rejects before any host interaction", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(open(host.ui, "t", ["a"], controller.signal).raw);
	assert.equal(host.selectCalls.length, 0);
	assert.equal(host.mountCalls.length, 0);
	assert.equal(host.inputHandlers.length, 0);
});

// ── Overlay-mode mount ──────────────────────────────────────────────

test("the stage mounts through Pi's overlay mode with the blocked status and no widget writes", async () => {
	const { tui, hideOverlayCount } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, longTitle(3), ["a", "b"], controller.signal);
	await tick();
	assert.equal(host.mountCalls.length, 2, "the inline slot yields once, then the overlay mounts");
	assert.equal(host.mountCalls[0].overlay, false, "the first attempt uses the inline editor slot");
	const overlayMount = host.mountCalls[1];
	assert.equal(overlayMount.overlay, true, "the stage remounts through Pi's overlay mode");
	assert.deepEqual(overlayMount.overlayOptions, { anchor: "bottom-center", width: "100%", maxHeight: "100%", margin: { left: 0, right: 0, bottom: 0 } }, "full-width bottom-anchored geometry");
	assert.deepEqual(overlayMount.blocked, { kind: "permission", message: "guard: bash" }, "the blocked status carries the dialog title's first line");
	assert.equal(host.mounts.length, 1, "the dialog mounted through TUI.showOverlay");
	assert.deepEqual(host.mounts[0].options.overlayOptions, { anchor: "bottom-center", width: "100%", maxHeight: "100%", margin: { left: 0, right: 0, bottom: 0 } }, "the geometry reaches the renderer");
	assert.equal(hideOverlayCount(), 0, "TUI.hideOverlay is never used");
	host.mounts[0].component.handleInput(ESC);
	assert.equal(await promise, undefined);
});

// ── Selector semantics ────────────────────────────────────────────────────────

test("enter resolves the highlighted label and arrow keys move the selection", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, "guard: pick", ["Allow once", "Deny"], controller.signal);
	await tick();
	host.mounts[0].component.handleInput(DOWN);
	host.mounts[0].component.handleInput(ENTER);
	assert.equal(await promise, "Deny", "the selection state is preserved and enter resolves the highlighted label");
});

test("esc resolves undefined", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, "guard: pick", ["Allow once", "Deny"], controller.signal);
	await tick();
	host.mounts[0].component.handleInput(ESC);
	assert.equal(await promise, undefined, "cancel keeps the native selector contract");
});

// ── ctrl+] toggle semantics ───────────────────────────────────────────────────

test("ctrl+] toggles hidden, notifies once, and consumes the key", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, "t", ["a", "b"], controller.signal);
	await tick();
	const toggle = host.inputHandlers[0] as (data: string) => { consume?: boolean } | undefined;
	assert.equal(toggle("x"), undefined, "unrelated keys pass through untouched");
	assert.deepEqual(toggle(CTRL_BRACKET), { consume: true }, "the press is consumed");
	assert.equal(host.mounts[0].handle.hidden, true, "the dialog is hidden");
	assert.equal(host.notifications.filter((n) => /hidden/.test(n)).length, 1, "exactly one hidden notification");
	assert.deepEqual(toggle(CTRL_BRACKET), { consume: true }, "the second press is consumed");
	assert.equal(host.mounts[0].handle.hidden, false, "the dialog is shown again");
	assert.equal(host.notifications.filter((n) => /hidden/.test(n)).length, 1, "the notification is not repeated");
	host.mounts[0].component.handleInput(ESC);
	await promise;
});

test("kitty repeat and release events consume without toggling", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, "t", ["a", "b"], controller.signal);
	await tick();
	const toggle = host.inputHandlers[0] as (data: string) => { consume?: boolean } | undefined;
	assert.deepEqual(toggle(KITTY_PRESS), { consume: true }, "the kitty press toggles");
	assert.equal(host.mounts[0].handle.hidden, true);
	assert.deepEqual(toggle(KITTY_REPEAT), { consume: true }, "the repeat is consumed");
	assert.deepEqual(toggle(KITTY_RELEASE), { consume: true }, "the release is consumed");
	assert.equal(host.mounts[0].handle.hidden, true, "repeat and release never toggle");
	assert.deepEqual(toggle(CTRL_BRACKET), { consume: true }, "the control-byte press toggles back");
	assert.equal(host.mounts[0].handle.hidden, false);
	host.mounts[0].component.handleInput(ESC);
	await promise;
});

test("a visible but unfocused overlay passes ctrl+] through untouched", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, "t", ["a", "b"], controller.signal);
	await tick();
	host.mounts[0].handle.focused = false; // another overlay owns input
	assert.equal(host.inputHandlers[0](CTRL_BRACKET), undefined, "the toggle passes through");
	assert.equal(host.mounts[0].handle.hidden, false, "no toggle happened");
	host.mounts[0].component.handleInput(ESC);
	await promise;
});

// ── Settlement and cancellation ───────────────────────────────────────────────

test("settling removes only owned resources and ignores late callbacks", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise, raw } = open(host.ui, "t", ["a", "b"], controller.signal);
	await tick();
	const overlay = host.mounts[0];
	const toggle = host.inputHandlers[0] as (data: string) => unknown;
	overlay.component.handleInput(ENTER);
	assert.equal(await promise, "a", "enter resolves the highlighted label");
	assert.equal(overlay.handle.hideCalls, 1, "the mount's handle removed the overlay exactly once");
	assert.equal(host.removedHandlers.length, 1, "the raw listener was removed");
	assert.equal(host.inputHandlers.length, 0);
	assert.equal(toggle(CTRL_BRACKET), undefined, "the removed listener no longer toggles");
	assert.doesNotThrow(() => overlay.component.handleInput(ENTER), "a late callback after settlement is ignored");
	assert.doesNotThrow(() => overlay.component.dispose(), "dispose stays idempotent");
	void raw;
});

test("aborting while open rejects, removes the overlay, and ignores late callbacks", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { raw } = open(host.ui, "t", ["a", "b"], controller.signal);
	await tick();
	const overlay = host.mounts[0];
	controller.abort();
	await assert.rejects(raw, /abort|cancel/, "the caller receives the cancellation");
	assert.equal(overlay.handle.hideCalls, 1, "the mount's handle removed the overlay");
	assert.equal(host.inputHandlers.length, 0, "the raw listener was removed");
	assert.doesNotThrow(() => overlay.component.handleInput(ENTER), "a late selection after abort is ignored");
	await tick();
});

test("a mount the host drops without settling still settles from the dialog signal", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { raw } = open(host.ui, "t", ["a", "b"], controller.signal);
	await tick();
	assert.equal(host.mounts.length, 1, "the stage mounted");
	host.dropMounted();
	controller.abort();
	await assert.rejects(raw, /abort|cancel/, "the dialog settles from its own signal, not from the mount");
	assert.equal(host.inputHandlers.length, 0, "the raw listener was removed");
});

test("aborting while hidden also cleans up", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { raw } = open(host.ui, "t", ["a", "b"], controller.signal);
	await tick();
	(host.inputHandlers[0] as (data: string) => unknown)(CTRL_BRACKET); // hide
	assert.equal(host.mounts[0].handle.hidden, true);
	controller.abort();
	await assert.rejects(raw);
	assert.equal(host.mounts[0].handle.hideCalls, 1, "hide() removes a hidden overlay");
	assert.equal(host.inputHandlers.length, 0);
	await tick();
});

test("a genuine mount failure propagates and is not retried", async () => {
	const failure = new Error("overlay mount failed");
	const { tui, hideOverlayCount } = makeFakeTui(undefined, { failShowOverlay: failure });
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	await assert.rejects(open(host.ui, "t", ["a"], controller.signal).raw, (error: unknown) => error === failure, "the original error propagates");
	assert.equal(host.selectCalls.length, 0, "a failed display is never retried through the native selector");
	assert.equal(host.inputHandlers.length, 0, "the raw listener was removed after the failure");
	assert.equal(hideOverlayCount(), 0);
});

// ── Bounded rendering (real selector over a controlled terminal) ──────────────

test("a tall dialog is bounded so the decision controls stay visible", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, longTitle(40), ["Allow once", "Deny"], controller.signal);
	await tick();
	const lines = host.mounts[0].component.render(80);
	assert.ok(lines.length <= 24, `the overlay fits the terminal (${lines.length} lines)`);
	const plain = lines.map(stripTerminalSequences);
	assert.ok(plain.some((line) => line.includes("Allow once")), "Allow once is visible");
	assert.ok(plain.some((line) => line.includes("Deny")), "Deny is visible");
	assert.ok(plain.some((line) => line.includes(HIDE_HINT)), "the hide hint is visible");
	assert.ok(plain.some((line) => line.includes("PgUp/PgDn")), "the overflow indicator is visible");
	host.mounts[0].component.handleInput(ESC);
	await promise;
});

test("PgUp/PgDn scrolls the overflow and every detail line stays reachable", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, `${longTitle(40)}\nexact rule: echo asked`, ["Allow once", "Deny"], controller.signal);
	await tick();
	const overlay = host.mounts[0].component;
	const first = overlay.render(80).map(stripTerminalSequences);
	assert.ok(first.some((line) => line.includes("detail line 1")), "the window starts at the top");
	assert.ok(!first.some((line) => line.includes("exact rule")), "the tail is initially out of view");
	overlay.handleInput(PAGE_DOWN);
	const second = overlay.render(80).map(stripTerminalSequences);
	assert.ok(second.some((line) => line.includes("above")), "the indicator reports scrolled-away lines");
	for (let i = 0; i < 10; i++) overlay.handleInput(PAGE_DOWN);
	const bottom = overlay.render(80).map(stripTerminalSequences);
	assert.ok(bottom.some((line) => line.includes("exact rule")), "the tail is reachable by keyboard");
	assert.ok(!bottom.some((line) => line.includes("detail line 1")), "the head scrolled out of view");
	for (let i = 0; i < 10; i++) overlay.handleInput(PAGE_UP);
	const top = overlay.render(80).map(stripTerminalSequences);
	assert.ok(top.some((line) => line.includes("detail line 1")), "paging back returns to the top");
	overlay.handleInput(ESC);
	await promise;
});

test("a terminal too short for the decision controls disables approval but keeps cancel", async () => {
	const rows = { value: 5 };
	const { tui } = makeFakeTui(rows);
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise, raw } = open(host.ui, longTitle(10), ["Allow once", "Deny"], controller.signal);
	await tick();
	const overlay = host.mounts[0].component;
	const lines = overlay.render(80).map(stripTerminalSequences);
	assert.ok(lines.some((line) => line.includes("too short")), "the warning replaces the dialog");
	overlay.handleInput(ENTER);
	overlay.handleInput(DOWN);
	const stillPending = await Promise.race([
		promise.then(() => "settled"),
		tick().then(() => "pending"),
	]);
	assert.equal(stillPending, "pending", "enter and navigation never settle a too-short dialog");
	rows.value = 30; // resize: the dialog re-enables without remounting
	const grown = overlay.render(80).map(stripTerminalSequences);
	assert.ok(grown.some((line) => line.includes("Allow once")), "the decision controls are visible again");
	overlay.handleInput(ENTER);
	assert.equal(await raw, "Allow once", "approval works again after the resize");
	void promise;
});

test("enter before the first render stays pending in a too-short terminal", async () => {
	const rows = { value: 5 };
	const { tui } = makeFakeTui(rows);
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise, raw } = open(host.ui, longTitle(10), ["Allow once", "Deny"], controller.signal);
	await tick();
	// No render has happened; the input path must evaluate the live geometry.
	host.mounts[0].component.handleInput(ENTER);
	const stillPending = await Promise.race([
		promise.then(() => "settled"),
		tick().then(() => "pending"),
	]);
	assert.equal(stillPending, "pending", "confirmation is disabled before the first paint in a five-row terminal");
	host.mounts[0].component.handleInput(ESC);
	assert.equal(await raw, undefined, "esc still cancels");
	void promise;
});

test("shrinking without a repaint disables confirmation on the next input", async () => {
	const rows = { value: 24 };
	const { tui } = makeFakeTui(rows);
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise, raw } = open(host.ui, longTitle(10), ["Allow once", "Deny"], controller.signal);
	await tick();
	host.mounts[0].component.render(80); // painted at 24 rows
	rows.value = 5; // shrink without a repaint
	host.mounts[0].component.handleInput(ENTER);
	const stillPending = await Promise.race([
		promise.then(() => "settled"),
		tick().then(() => "pending"),
	]);
	assert.equal(stillPending, "pending", "confirmation must not use the previous render's safety flag");
	host.mounts[0].component.handleInput(ESC);
	assert.equal(await raw, undefined);
	void promise;
});

test("a one-row title budget pages to the hidden tail", async () => {
	const rows = { value: 11 };
	const { tui } = makeFakeTui(rows);
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, `${longTitle(40)}\nexact rule: echo asked`, ["Allow once", "Deny"], controller.signal);
	await tick();
	const overlay = host.mounts[0].component;
	const first = overlay.render(80).map(stripTerminalSequences);
	assert.ok(first.length <= 11, `the dialog fits eleven rows (${first.length})`);
	assert.ok(!first.some((line) => line.includes("exact rule")), "the tail starts out of view");
	for (let i = 0; i < 50; i++) {
		overlay.handleInput(PAGE_DOWN);
		overlay.render(80);
	}
	const paged = overlay.render(80).map(stripTerminalSequences);
	assert.ok(paged.some((line) => line.includes("exact rule")), "fifty page-downs reach the exact-rule tail through the one-line window");
	overlay.handleInput(ESC);
	await promise;
});

test("an 18-column viewport keeps every control and the hide hint within 24 rows", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, longTitle(40), ["Allow once", "Deny"], controller.signal);
	await tick();
	const lines = host.mounts[0].component.render(18).map(stripTerminalSequences);
	assert.ok(lines.length <= 24, `the measured budget fits the viewport (${lines.length} rows)`);
	assert.ok(lines.some((line) => line.includes("Allow once")), "Allow once is visible");
	assert.ok(lines.some((line) => line.includes("Deny")), "Deny is visible");
	assert.ok(lines.some((line) => line.includes(HIDE_HINT)), "the hide hint survived the narrow viewport");
	host.mounts[0].component.handleInput(ESC);
	await promise;
});

test("a fullscreen host keeps PgUp/PgDn on the overlay path", async () => {
	// The fullscreen viewport defers its page shortcuts to a focused overlay, so
	// the overlay presentation never needs the inline path's ctrl+u/ctrl+d fallback.
	const { tui } = makeFakeTui(undefined, { mode: "fullscreen" });
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, longTitle(40), ["Allow once", "Deny"], controller.signal);
	await tick();
	const overlay = host.mounts[0].component;
	const first = overlay.render(80).map(stripTerminalSequences);
	assert.ok(first.some((line) => line.includes("PgUp/PgDn to scroll")), "the conventional keys are advertised");
	assert.ok(!first.some((line) => line.includes("ctrl+u/ctrl+d")), "no fallback keys on the overlay path");
	overlay.handleInput(PAGE_DOWN);
	assert.ok(overlay.render(80).map(stripTerminalSequences).some((line) => line.includes("above")), "PgDn scrolls the overflow");
	overlay.handleInput(PAGE_UP);
	assert.ok(overlay.render(80).map(stripTerminalSequences).some((line) => line.includes("detail line 1")), "PgUp returns to the top");
	overlay.handleInput(ESC);
	await promise;
});

test("shrinking the terminal re-bounds the window on the next render", async () => {
	const rows = { value: 40 };
	const { tui } = makeFakeTui(rows);
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, longTitle(20), ["Allow once", "Deny"], controller.signal);
	await tick();
	const overlay = host.mounts[0].component;
	const tall = overlay.render(80).map(stripTerminalSequences);
	assert.ok(tall.some((line) => line.includes("detail line 20")), "everything fits in 40 rows");
	assert.ok(!tall.some((line) => line.includes("PgUp/PgDn")), "no indicator while everything fits");
	rows.value = 12;
	const shrunk = overlay.render(80);
	assert.ok(shrunk.length <= 12, `the overlay re-bounds to the shrunk terminal (${shrunk.length} lines)`);
	assert.ok(shrunk.map(stripTerminalSequences).some((line) => line.includes("Deny")), "the choices stay visible after shrinking");
	overlay.handleInput(ESC);
	await promise;
});

// ── Real pi-tui: layout, hide/show, focus, and ownership ─────────────────────

function makeRealTui(rows = 24, columns = 80) {
	const terminal = {
		columns, rows, kittyProtocolActive: false,
		// Capture the public Terminal.start input/resize callbacks so tests
		// dispatch keys exactly the way the terminal loop does, without touching
		// SDK-private methods.
		start(onInput: (data: string) => void, onResize: () => void) {
			terminalInputSink.push(onInput);
			resizeSink.push(onResize);
		},
		stop() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
		clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {},
	};
	return new TuiMainScreen(terminal as never);
}

/** Captured public Terminal.start callbacks of the most recent real TUI. */
const terminalInputSink: Array<(data: string) => void> = [];
const resizeSink: Array<() => void> = [];

/** A ui whose `custom` mirrors the host over the real renderer: the factory
 * runs first, then Pi mounts the component (overlay mode, since every test in
 * this section starts with an overlay already on screen) and hands guard the
 * handle Pi owns; on settle removal and disposal go through that handle. Raw
 * input registers through the real TUI input-listener path, so tests dispatch
 * keys exactly the way the terminal loop does. Real host behavior is verified
 * separately by the offline TUI acceptance run, not by private method calls
 * here. */
function makeHostedUI(tuiInstance: TuiMainScreen) {
	const inputHandlers: Array<(data: string) => unknown> = [];
	const ui: Record<string, unknown> = {
		notify: () => {},
		select: async () => undefined,
		custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => { dispose?(): void }, options?: { overlay?: boolean; overlayOptions?: unknown; onHandle?: (handle: { hide(): void }) => void }) => {
			let done: (result: unknown) => void = () => {};
			let component: { dispose?(): void } | undefined;
			let handle: { hide(): void } | undefined;
			const result = new Promise((resolve) => { done = resolve; });
			// Pi hides the mount it created and disposes the component on settle.
			const removal = result.then(() => {
				handle?.hide();
				component?.dispose?.();
			});
			return Promise.resolve(factory(tuiInstance, THEME, {}, done)).then((mounted) => {
				component = mounted;
				if (options?.overlay) {
					handle = tuiInstance.showOverlay(mounted as never, options.overlayOptions as never);
					options.onHandle?.(handle);
				}
				return removal.then(() => result);
			});
		},
		onTerminalInput: (handler: (data: string) => unknown) => {
			inputHandlers.push(handler);
			return tuiInstance.addInputListener(handler as never);
		},
	};
	const dispatch = (data: string): void => {
		const onInput = terminalInputSink[terminalInputSink.length - 1];
		if (!onInput) throw new Error("terminal.start was never called; start the TUI before dispatching");
		onInput(data);
	};
	return { ui, inputHandlers, dispatch };
}

/** Put an overlay on screen before a stage opens, so the inline factory yields
 * and the stage takes Pi's overlay mode (the presentation these tests cover). */
function mountBackdrop(tuiInstance: TuiMainScreen) {
	tuiInstance.start();
	return tuiInstance.showOverlay(new Text("", 0, 0));
}

test("real TUI: a tall dialog keeps the decision controls visible in 24 rows", async () => {
	const tuiInstance = makeRealTui();
	const { ui, dispatch } = makeHostedUI(tuiInstance);
	const backdrop = mountBackdrop(tuiInstance);
	const controller = new AbortController();
	const { promise } = open(ui, longTitle(40), ["Allow once", "Deny"], controller.signal);
	try {
		await tick();
		tuiInstance.renderNow(true);
		const plain = tuiInstance.captureRenderState().previousLines.map(stripTerminalSequences);
		assert.ok(plain.some((line) => line.includes("Allow once")), "Allow once survived the terminal height");
		assert.ok(plain.some((line) => line.includes("Deny")), "Deny survived the terminal height");
		assert.ok(plain.some((line) => line.includes(HIDE_HINT)), "the hide hint is rendered");
		assert.equal(tuiInstance.hasOverlayEntries, true, "the dialog is mounted as an overlay");
	} finally {
		dispatch(ESC);
	}
	assert.equal(await promise, undefined, "the dialog settled through the real input path");
	backdrop.hide();
});

test("real TUI: ctrl+] hides and re-shows the dialog", async () => {
	const tuiInstance = makeRealTui();
	const { ui, dispatch } = makeHostedUI(tuiInstance);
	const backdrop = mountBackdrop(tuiInstance);
	const controller = new AbortController();
	const { promise } = open(ui, longTitle(40), ["Allow once", "Deny"], controller.signal);
	try {
		await tick();
		tuiInstance.renderNow(true);
		dispatch(CTRL_BRACKET);
		tuiInstance.renderNow(true);
		let plain = tuiInstance.captureRenderState().previousLines.map(stripTerminalSequences);
		assert.ok(!plain.some((line) => line.includes("Allow once")), "the hidden dialog is not rendered");
		dispatch(CTRL_BRACKET);
		tuiInstance.renderNow(true);
		plain = tuiInstance.captureRenderState().previousLines.map(stripTerminalSequences);
		assert.ok(plain.some((line) => line.includes("Allow once")), "the dialog is rendered again");
	} finally {
		dispatch(ESC);
	}
	assert.equal(await promise, undefined);
	backdrop.hide();
});

test("real TUI: selection survives hide/show", async () => {
	const tuiInstance = makeRealTui();
	const { ui, dispatch } = makeHostedUI(tuiInstance);
	const backdrop = mountBackdrop(tuiInstance);
	const controller = new AbortController();
	const { raw } = open(ui, "guard: pick", ["Allow once", "Save for project", "Deny"], controller.signal);
	try {
		await tick();
		dispatch(DOWN);
		dispatch(CTRL_BRACKET); // hide with the second option selected
		dispatch(CTRL_BRACKET); // re-show
		dispatch(ENTER);
	} catch (error) {
		controller.abort();
		throw error;
	}
	assert.equal(await raw, "Save for project", "the selection made before hiding survived the toggle");
	backdrop.hide();
});

test("real TUI: settling under a foreign overlay removes only the guard overlay", async () => {
	const tuiInstance = makeRealTui();
	const { ui } = makeHostedUI(tuiInstance);
	const controller = new AbortController();
	const { raw } = open(ui, "guard: pick", ["Allow once", "Deny"], controller.signal);
	tuiInstance.start();
	const foreign = tuiInstance.showOverlay(new Text("foreign overlay", 0, 0));
	await tick();
	controller.abort(); // settle the guard dialog from outside while the foreign overlay is up
	await assert.rejects(raw, /abort|cancel/, "the guard dialog settled without touching the foreign overlay");
	assert.equal(foreign.isFocused(), true, "the foreign overlay takes the focus back");
	assert.equal(foreign.isHidden(), false, "the foreign overlay is untouched");
	assert.equal(tuiInstance.hasOverlayEntries, true, "the foreign overlay is still mounted");
	foreign.hide();
	assert.equal(tuiInstance.hasOverlayEntries, false, "only guard's overlay was removed");
});

test("1-keypress quick-select settles options[idx] and ignores release/repeat or out-of-range digits", async () => {
	const { tui } = makeFakeTui();
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, "guard: pick", ["Allow once", "Allow for this session", "Deny (steer)"], controller.signal);
	await tick();
	const rendered = host.mounts[0].component.render(80).join("\n");
	assert.ok(rendered.includes(HIDE_HINT));
	// Out-of-range digit does not settle.
	host.mounts[0].component.handleInput("9");
	// Digit 2 settles "Allow for this session".
	host.mounts[0].component.handleInput("2");
	assert.equal(await promise, "Allow for this session");
});

test("1-keypress quick-select is ignored when approvalDisabled (degraded/blocked) and for kitty release/repeat", async () => {
	const rows = { value: 4 };
	const { tui } = makeFakeTui(rows);
	const host = makeFakeUI(tui);
	const controller = new AbortController();
	const { promise } = open(host.ui, longTitle(10), ["Allow once", "Deny (steer)"], controller.signal);
	await tick();
	// Terminal too short -> approvalDisabled: digit 1 must not settle.
	host.mounts[0].component.handleInput("1");
	host.mounts[0].component.handleInput(ESC);
	assert.equal(await promise, undefined);

	// Also verify kitty release/repeat are ignored even when approval is enabled.
	const { tui: normalTui } = makeFakeTui({ value: 24 });
	let keyMode: "release" | "repeat" | "press" = "release";
	const stubAsk = createGuardAskSelect({
		matchesKey,
		isKeyRelease: () => keyMode === "release",
		isKeyRepeat: () => keyMode === "repeat",
		ExtensionSelectorComponent,
	});

	const host3 = makeFakeUI(normalTui);
	const c3 = new AbortController();
	const p3 = (stubAsk as (ui: unknown, title: string, options: string[], signal: AbortSignal) => Promise<string | undefined>)(
		host3.ui,
		"guard: pick",
		["Allow once", "Deny (steer)"],
		c3.signal,
	);
	await tick();
	keyMode = "release";
	host3.mounts[0].component.handleInput("1");
	keyMode = "repeat";
	host3.mounts[0].component.handleInput("1");
	keyMode = "press";
	host3.mounts[0].component.handleInput("2");
	assert.equal(await p3, "Deny (steer)");
});
