// Component tests for the guard editor and checkbox picker stages
// (ask-components.ts) over the shared overlay-stage runner: text preservation,
// empty submission, toggle semantics, occurrence identity, blocked layouts,
// abort settlement, and ctrl+] hide/show with state preservation. Real
// wiring through the registered guard handlers is covered in
// tests/guard-prompt-flow.test.mts and tests/guard-dialogs.test.mts.
// Run: node --test tests/guard-ask-components.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";

import { createGuardEditorStage, createGuardPickerStage, type GuardPickerStep } from "../extensions/guard/ask-components.ts";
import { supportsOverlayStages } from "../extensions/guard/ask-overlay.ts";
import { stageMountCustom, stageMountHandle, stageMountTick } from "./guard-stage-host.mts";
import { matchesKey } from "@earendil-works/pi-tui";

const CTRL_BRACKET = "\x1d";
const ENTER = "\r";
const ESC = "\x1b";
const SPACE = " ";
const DOWN = "\x1b[B";

const FAKE_THEME = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

function makeFakeHost(rows = 24) {
	const terminal = { columns: 80, get rows() { return rows; } };
	const tui: any = {
		terminal,
		mode: "regular",
		// These stages stack through Pi's overlay mode here; the inline editor
		// slot presentation is covered in tests/guard-ask-inline.test.mts.
		hasOverlay: () => true,
		requestRender() {},
		showOverlay: () => stageMountHandle(),
	};
	const { custom, mounts } = stageMountCustom(tui, FAKE_THEME);
	const inputHandlers: Array<(data: string) => unknown> = [];
	const ui: Record<string, unknown> = {
		notify: () => {},
		select: async () => undefined,
		custom,
		onTerminalInput: (handler: (data: string) => unknown) => {
			inputHandlers.push(handler);
			return () => {
				const index = inputHandlers.indexOf(handler);
				if (index >= 0) inputHandlers.splice(index, 1);
			};
		},
	};
	const dispatchRaw = (data: string): void => {
		for (const handler of [...inputHandlers]) handler(data);
	};
	return { ui, mounts, inputHandlers, dispatchRaw, tui };
}

const tick = stageMountTick;

const strip = (lines: string[]): string[] => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

const editorStage = createGuardEditorStage();
const pickerStage = createGuardPickerStage();

// ── Editor stage ─────────────────────────────────────────────────────────────

test("editor: prefill renders and submit resolves the edited text", async () => {
	const host = makeFakeHost();
	const promise = editorStage(host.ui as never, new AbortController().signal, { title: "guard: save allow rule", prefill: "HostBash(/^echo hi$/)" });
	await tick();
	const overlay = host.mounts[0].component;
	const rendered = strip(overlay.render(80)).join("\n");
	assert.ok(rendered.includes("HostBash(/^echo hi$/)"), "the prefill is rendered");
	// Type a character and submit through the editor's own input handling.
	overlay.handleInput("x");
	overlay.handleInput(ENTER);
	assert.equal(await promise, "HostBash(/^echo hi$/)x", "the edited text is submitted");
	assert.equal(host.inputHandlers.length, 0, "the raw toggle listener was removed");
});

test("editor: empty submission resolves empty, not cancellation", async () => {
	const host = makeFakeHost();
	const promise = editorStage(host.ui as never, new AbortController().signal, { title: "guard: manual deny rule" });
	await tick();
	host.mounts[0].component.handleInput(ENTER);
	assert.equal(await promise, "");
});

test("editor: esc cancels and the stage cleans up", async () => {
	const host = makeFakeHost();
	const promise = editorStage(host.ui as never, new AbortController().signal, { title: "t", prefill: "abc" });
	await tick();
	host.mounts[0].component.handleInput(ESC);
	assert.equal(await promise, undefined);
	assert.equal(host.inputHandlers.length, 0, "the raw toggle listener was removed");
});

test("editor: abort while open rejects and cleans up", async () => {
	const host = makeFakeHost();
	const controller = new AbortController();
	const promise = editorStage(host.ui as never, controller.signal, { title: "t", prefill: "abc" });
	await tick();
	promise.catch(() => {});
	controller.abort();
	await assert.rejects(promise, /abort|cancel/);
	assert.equal(host.inputHandlers.length, 0);
});

test("editor: ctrl+] hide/show preserves the typed text", async () => {
	const host = makeFakeHost();
	const controller = new AbortController();
	const promise = editorStage(host.ui as never, controller.signal, { title: "t", prefill: "HostBash(ls)" });
	await tick();
	const { component, handle } = host.mounts[0];
	assert.ok(supportsOverlayStages(host.ui as never));
	host.dispatchRaw(CTRL_BRACKET);
	assert.equal(handle.isHidden(), true, "the dialog hid");
	host.dispatchRaw(CTRL_BRACKET);
	assert.equal(handle.isHidden(), false, "the dialog re-showed");
	component.handleInput("X");
	component.handleInput(ENTER);
	assert.equal(await promise, "HostBash(ls)X", "the text survived the toggle");
});

test("editor: a terminal too short for the editor blocks submission but keeps esc", async () => {
	const host = makeFakeHost(4);
	const promise = editorStage(host.ui as never, new AbortController().signal, { title: "guard: save allow rule", prefill: "HostBash(ls)" });
	await tick();
	const overlay = host.mounts[0].component;
	const rendered = strip(overlay.render(80)).join("\n");
	assert.ok(rendered.includes("too short"), "the blocked warning renders");
	overlay.handleInput("\r");
	assert.equal(host.mounts.length, 1, "enter does not submit a blocked editor");
	overlay.handleInput(ESC);
	assert.equal(await promise, undefined);
});

const ADVISORY = "Note: this rule is not limited to the exact command shown; it may match other commands and combinations.";

test("editor: the advisory follows the live editor text and clears again", async () => {
	const host = makeFakeHost();
	const promise = editorStage(host.ui as never, new AbortController().signal, {
		title: "guard: save allow rule",
		prefill: "HostBash(git log)",
		noteFor: (text) => (text.includes("*") ? ADVISORY : undefined),
	});
	await tick();
	const overlay = host.mounts[0].component;
	assert.ok(!strip(overlay.render(80)).join("\n").includes("not limited to the exact command shown"), "no advisory for the exact prefill");
	overlay.handleInput("*");
	assert.ok(strip(overlay.render(80)).join("\n").includes("not limited to the exact command shown"), "the advisory appears after widening the rule");
	overlay.handleInput("\x7f"); // backspace
	assert.ok(!strip(overlay.render(80)).join("\n").includes("not limited to the exact command shown"), "the advisory clears when the rule narrows again");
	overlay.handleInput(ENTER);
	assert.equal(await promise, "HostBash(git log)", "the text survives the advisory appearing and clearing");
});

test("editor: a tight row budget drops the advisory instead of blocking submission", async () => {
	// Baseline: the note-less layout at a comfortable budget.
	const base = makeFakeHost(64);
	const basePromise = editorStage(base.ui as never, new AbortController().signal, { title: "t", prefill: "HostBash(ls)" });
	await tick();
	const baseRows = strip(base.mounts[0].component.render(80)).length;
	base.mounts[0].component.handleInput(ESC);
	assert.equal(await basePromise, undefined);
	// A budget that holds the note-less layout but not the advisory: the
	// advisory is dropped and submission still works.
	const host = makeFakeHost(baseRows + 1);
	const promise = editorStage(host.ui as never, new AbortController().signal, { title: "t", prefill: "HostBash(ls)", noteFor: () => ADVISORY });
	await tick();
	const overlay = host.mounts[0].component;
	const rendered = strip(overlay.render(80)).join("\n");
	assert.ok(!rendered.includes("too short"), "the advisory never triggers the blocked state");
	assert.ok(!rendered.includes("not limited to the exact command shown"), "the advisory was dropped for want of rows");
	overlay.handleInput(ENTER);
	assert.equal(await promise, "HostBash(ls)", "submission still works with the advisory dropped");
});

// ── Picker stage ─────────────────────────────────────────────────────────────

const steps: GuardPickerStep[] = [
	{ occurrenceId: 0, label: "echo a", detail: "allow (read-only tier)" },
	{ occurrenceId: 1, label: "curl https://example.com", detail: "prompt (host shell cell)" },
	{ occurrenceId: 2, label: "curl https://example.com", detail: "prompt (host shell cell)" },
];

test("picker: nothing is preselected and space toggles the highlighted step", async () => {
	const host = makeFakeHost();
	const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "guard: save deny rules", steps });
	await tick();
	const overlay = host.mounts[0].component;
	let rendered = strip(overlay.render(80)).join("\n");
	assert.ok(rendered.split("○").length - 1 >= 3, "all steps render unchecked");
	overlay.handleInput(SPACE);
	rendered = strip(overlay.render(80)).join("\n");
	assert.ok(rendered.includes("◉ echo a"), "the highlighted step toggled to checked");
	assert.ok(rendered.split("○").length - 1 >= 2, "the others stay unchecked");
	overlay.handleInput(ENTER);
	assert.deepEqual(await promise, [0], "enter continues with the selected occurrence ID");
});

test("picker: enter with no selection does not settle; esc cancels", async () => {
	const host = makeFakeHost();
	const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps });
	await tick();
	const overlay = host.mounts[0].component;
	overlay.render(80);
	overlay.handleInput(ENTER);
	assert.equal(host.mounts.length, 1, "enter with no selection keeps the dialog open");
	overlay.handleInput(ESC);
	assert.equal(await promise, undefined);
});

test("picker: duplicate command text keeps distinct identities", async () => {
	const host = makeFakeHost();
	const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps });
	await tick();
	const overlay = host.mounts[0].component;
	overlay.render(80);
	overlay.handleInput(DOWN); // highlight occurrence 1
	overlay.handleInput(SPACE);
	overlay.handleInput(ENTER);
	assert.deepEqual(await promise, [1], "only the second duplicate is selected");
});

test("picker: multi-selection returns every selected occurrence ID", async () => {
	const host = makeFakeHost();
	const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps });
	await tick();
	const overlay = host.mounts[0].component;
	overlay.render(80);
	overlay.handleInput(SPACE); // check 0
	overlay.handleInput(DOWN);
	overlay.handleInput(SPACE); // check 1
	overlay.handleInput(DOWN);
	overlay.handleInput(SPACE); // check 2
	overlay.handleInput(ENTER);
	assert.deepEqual(await promise, [0, 1, 2]);
});

test("picker: ctrl+] hide/show preserves selections", async () => {
	const host = makeFakeHost();
	const controller = new AbortController();
	const promise = pickerStage(host.ui as never, controller.signal, { title: "t", steps });
	await tick();
	const { component, handle } = host.mounts[0];
	component.render(80);
	component.handleInput(SPACE);
	host.dispatchRaw(CTRL_BRACKET);
	assert.equal(handle.isHidden(), true);
	host.dispatchRaw(CTRL_BRACKET);
	assert.equal(handle.isHidden(), false);
	component.handleInput(ENTER);
	assert.deepEqual(await promise, [0], "the selection survived the toggle");
});

test("picker: a terminal too short blocks selection but keeps esc", async () => {
	const host = makeFakeHost(4);
	const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "guard: save deny rules", steps });
	await tick();
	const overlay = host.mounts[0].component;
	const rendered = strip(overlay.render(80)).join("\n");
	assert.ok(rendered.includes("too short"));
	overlay.handleInput(SPACE);
	overlay.handleInput(ENTER);
	assert.equal(host.mounts.length, 1, "selection does not settle a blocked picker");
	overlay.handleInput(ESC);
	assert.equal(await promise, undefined);
});

test("picker: exact height boundary with wrapped step label", async () => {
	const wrappedSteps: GuardPickerStep[] = [
		{ occurrenceId: 0, label: "x".repeat(100), detail: "prompt" },
	];
	// At rows = 5 (title 1 + detail 1 + indicator 1 + list 1 + hint 1), availableForList = 2: fits with indicator.
	{
		const host = makeFakeHost(5);
		const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps: wrappedSteps });
		await tick();
		const overlay = host.mounts[0].component;
		const rendered = strip(overlay.render(80)).join("\n");
		assert.ok(!rendered.includes("too short"), "rows = 5 fits wrapped detail indicator");
		assert.ok(rendered.includes("\u2026 0/"), "wrapped detail indicator is displayed");
		overlay.handleInput(SPACE);
		overlay.handleInput(ENTER);
		assert.deepEqual(await promise, [0]);
	}
	// At rows = 4, availableForList = 1: fallback renders and rejects Space/Enter while keeping Esc.
	{
		const host = makeFakeHost(4);
		let settled = false;
		const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps: wrappedSteps });
		promise.then(() => { settled = true; });
		await tick();
		const overlay = host.mounts[0].component;
		const rendered = strip(overlay.render(80)).join("\n");
		assert.ok(rendered.includes("too short"), "rows = 4 shows terminal-too-short fallback");
		overlay.handleInput(SPACE);
		overlay.handleInput(ENTER);
		await tick();
		assert.equal(settled, false, "selection does not settle at rows = 4");
		assert.equal(host.mounts.length, 1);
		overlay.handleInput(ESC);
		assert.equal(await promise, undefined);
	}
});

test("picker: live shrink across height boundary blocks hidden toggles", async () => {
	const wrappedSteps: GuardPickerStep[] = [
		{ occurrenceId: 0, label: "x".repeat(100), detail: "prompt" },
	];
	let currentRows = 5;
	const host = makeFakeHost(currentRows);
	Object.defineProperty(host.tui.terminal, "rows", { get: () => currentRows, configurable: true });
	let settled = false;
	const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps: wrappedSteps });
	promise.then(() => { settled = true; });
	await tick();
	const overlay = host.mounts[0].component;
	assert.ok(!strip(overlay.render(80)).join("\n").includes("too short"));
	// Shrink below fit boundary after list is constructed.
	currentRows = 4;
	assert.ok(strip(overlay.render(80)).join("\n").includes("too short"));
	overlay.handleInput(SPACE);
	overlay.handleInput(ENTER);
	await tick();
	assert.equal(settled, false, "Space/Enter ignored after shrinking below fit boundary");
	// Restore fitting height and confirm Space did not toggle hidden state.
	currentRows = 5;
	const restored = strip(overlay.render(80)).join("\n");
	assert.ok(restored.includes("\u25cb "), "hidden Space did not toggle selection");
	assert.ok(!restored.includes("\u25c9 "));
	overlay.handleInput(ESC);
	assert.equal(await promise, undefined);
});

test("picker: reject construction with no steps", () => {
	const host = makeFakeHost();
	assert.rejects(pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps: [] }), /at least one step/);
});

test("both stages fail closed on a host without owned-stage capabilities", async () => {
	const ui = { select: async () => undefined } as never;
	const controller = new AbortController();
	await assert.rejects(editorStage(ui, controller.signal, { title: "t" }), /capabilities/);
	await assert.rejects(pickerStage(ui, controller.signal, { title: "t", steps }), /capabilities/);
});

test("picker: preselection renders checked and never checks an unselectable row", async () => {
	const host = makeFakeHost();
	const rows: GuardPickerStep[] = [
		{ occurrenceId: 0, label: "echo a", detail: "allow (read-only tier)", selectable: false },
		{ occurrenceId: 1, label: "curl https://example.com", detail: "prompt (host shell cell)" },
	];
	const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps: rows, preselectedOccurrenceIds: [0, 1, 9] });
	await tick();
	const rendered = strip(host.mounts[0].component.render(80)).join("\n");
	assert.ok(rendered.includes("\u25cb echo a"), "the unselectable row is never preselected");
	assert.ok(rendered.includes("\u25c9 curl https://example.com"), "the prompting row starts checked");
	host.mounts[0].component.handleInput(ENTER);
	assert.deepEqual(await promise, [1], "missing IDs (9) are ignored");
});

test("picker: space on an unselectable row is a no-op", async () => {
	const host = makeFakeHost();
	const rows: GuardPickerStep[] = [
		{ occurrenceId: 0, label: "echo a", detail: "allow (read-only tier)", selectable: false },
		{ occurrenceId: 1, label: "curl https://example.com", detail: "prompt (host shell cell)" },
	];
	const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps: rows, preselectedOccurrenceIds: [1] });
	await tick();
	const overlay = host.mounts[0].component;
	overlay.render(80);
	overlay.handleInput(SPACE); // highlighted row 0 is unselectable: no toggle
	const rendered = strip(overlay.render(80)).join("\n");
	assert.ok(!rendered.includes("\u25c9 echo a"), "the unselectable row stays unchecked");
	overlay.handleInput(ENTER);
	assert.deepEqual(await promise, [1], "the preselected prompting row survives the no-op toggle");
});

test("picker: requireSelection false settles an empty selection on enter; default ignores it", async () => {
	{
		const host = makeFakeHost();
		const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps, requireSelection: false });
		await tick();
		const overlay = host.mounts[0].component;
		overlay.render(80);
		overlay.handleInput(ENTER);
		assert.deepEqual(await promise, [], "the allow picker may confirm zero selections");
	}
	{
		const host = makeFakeHost();
		const promise = pickerStage(host.ui as never, new AbortController().signal, { title: "t", steps });
		await tick();
		const overlay = host.mounts[0].component;
		overlay.render(80);
		overlay.handleInput(ENTER);
		assert.equal(host.mounts.length, 1, "the deny default still requires a selection");
		overlay.handleInput(ESC);
		assert.equal(await promise, undefined);
	}
});

test("space key matching sanity for the picker toggle", () => {
	assert.ok(matchesKey(SPACE, "space"));
});

// ── Runner ──────────────────────────────────────────────────────────────────────────
