/**
 * compact-tool-view: compact collapsed tool rows by suppressing low-value
 * success gists, inlining single-line success gists and `hide` expand hints
 * onto line 1 of the call header when they fit, and falling back to
 * `renderResult` below when they do not.
 *
 * Exactly one `pi.registerToolRenderer` resolver is registered. It never
 * re-registers a tool (that replaces the definition and loses prompt
 * metadata); it returns a spread copy of the base renderers with `renderCall`
 * and `renderResult` wrapped, preserving `renderShell`. Names the mode table
 * does not resolve (or that resolve to `stock`) pass through unchanged. The
 * table is resolved with `resolveMode`, where a file exact entry beats a file
 * prefix pattern and a file pattern beats a code default. The wrap is
 * collapsed-only: expanded and streaming views delegate to the base renderer
 * when one exists, and otherwise synthesize the body pi's own fallback would
 * have drawn (see `fallbackBodyText`), so expanding is never a no-op.
 * Display-only: the model-facing content and `structuredContent` are never
 * changed, and neither guard policy nor session history is touched.
 */

import {
	getAgentDir,
	type ExtensionAPI,
	type Theme,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
	replaceControlCharacters,
	stripTerminalSequences,
	Text,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { join } from "node:path";
import { loadModes, resolveMode } from "./config.ts";
import { gistFor, isFailureResult, textBlocks, type GistLine } from "./gist.ts";

const CONFIG_FILE = "compact-tool-view.json";
const EXPAND_KEYBINDING = "app.tools.expand";
/** Preview cap for the synthesized streaming body; pi's own fallback previews 10 lines. */
const PREVIEW_LINES = 5;
/** Collapsed arg preview cap, matching pi's `formatToolCallWithArgs`. */
const COLLAPSED_ARGS_CHARS = 100;
const STATE_KEY = Symbol("compact-tool-view");

/** Structural view of the renderer context fields this extension reads. */
interface RenderContextLike {
	args?: unknown;
	state?: Record<PropertyKey, unknown>;
	expanded?: boolean;
	/** Present on pi 1.5+; absent from the declared 1.3 types. */
	keyHint?: (keybinding: string, description: string) => string;
	/** The error flag, carried on the context because pi forwards only content/details. */
	isError?: boolean;
}

interface InlineRenderState {
	lastInnerCall?: Component;
	lastInnerResult?: Component;
	inlineSuffix?: string;
	inlined: boolean;
}

const getInlineState = (context: RenderContextLike): InlineRenderState => {
	const bag = (context.state ??= {});
	let entry = bag[STATE_KEY] as InlineRenderState | undefined;
	if (entry === undefined) {
		entry = { inlined: false };
		bag[STATE_KEY] = entry;
	}
	return entry;
};

/** One line per gist line, each styled from its own dim flag. */
const gistText = (lines: GistLine[], theme: Theme): string =>
	lines.map((line) => theme.fg(line.dim ? "muted" : "toolOutput", line.text)).join("\n");

const expandHint = (context: RenderContextLike): string =>
	context.keyHint?.(EXPAND_KEYBINDING, "to expand") ?? "ctrl+o to expand";

const hideText = (theme: Theme, context: RenderContextLike): string => theme.fg("muted", expandHint(context));

/**
 * One result line with its control characters blanked. `replaceControlCharacters`
 * is pi-tui's public API, but it would collapse a tab run to a single space, so
 * the line is split on tabs and rejoined with a real tab, which pi-tui's `Text`
 * expands to three spaces the way pi's fallback body does.
 */
const sanitizeLine = (line: string): string =>
	line.split("\t").map((segment) => replaceControlCharacters(segment)).join("\t");

/**
 * Sanitized result body as lines: the model-facing text blocks joined by
 * newlines, then terminal sequences removed, CRs dropped, and every line run
 * through `sanitizeLine` (per line, because `replaceControlCharacters` also
 * matches newlines). An empty result is no lines, not one empty line.
 */
const bodyLines = (content: unknown): string[] => {
	const text = stripTerminalSequences(textBlocks(content).join("\n")).replace(/\r/g, "");
	if (text === "") return [];
	return text.split("\n").map(sanitizeLine);
};

/**
 * The body pi would have drawn for a tool whose base renderer has none
 * (`createResultFallback` in `tool-execution.js`), which installing any
 * `renderResult` suppresses: every line when expanded, else the first
 * `PREVIEW_LINES` lines plus the same dimmed `... (N more lines, <key> to
 * expand)` tail pi appends. No lines means no body, and the caller keeps the
 * gist; the design doc covers the image placeholders this does not reproduce.
 */
const fallbackBodyText = (content: unknown, expanded: boolean, theme: Theme, context: RenderContextLike): string => {
	const lines = bodyLines(content);
	if (lines.length === 0) return "";
	const shown = expanded ? lines : lines.slice(0, PREVIEW_LINES);
	let text = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
	const remaining = lines.length - shown.length;
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${expandHint(context)}${theme.fg("muted", ")")}`;
	}
	return text;
};

/**
 * Local equivalent of pi's `formatToolCallWithArgs` (not exported from the
 * `@earendil-works/pi-coding-agent` package entry point) for tools without a
 * `base.renderCall`.
 */
const formatCallFallback = (title: string, args: unknown, theme: Theme, expanded: boolean): string => {
	const header = theme.fg("toolTitle", theme.bold(title));
	if (args === null || args === undefined) return header;
	const entries: Array<[string, unknown]> =
		typeof args === "object" && !Array.isArray(args) ? Object.entries(args as Record<string, unknown>) : [["args", args]];
	if (entries.length === 0) return header;
	if (expanded) {
		const formatted = entries
			.map(([key, value]) => {
				const raw = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
				const normalized = raw.replace(/\t/g, "   ").replace(/\r/g, "").split("\n").join("\n    ");
				return `  ${key}: ${normalized}`;
			})
			.join("\n");
		return `${header}\n${theme.fg("muted", formatted)}`;
	}
	const compact = entries
		.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`)
		.join(" ");
	const preview = compact.length > COLLAPSED_ARGS_CHARS ? `${compact.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : compact;
	return `${header} ${theme.fg("muted", preview)}`;
};

/**
 * True when an SGR sequence in `line` sets a background color (`40..47`, `48`,
 * `100..107`). Skips extended color parameters after `38` / `58` (`5;n` or
 * `2;r;g;b`) so truecolor foregrounds do not false-positive.
 */
const hasBackgroundAnsi = (line: string): boolean => {
	const sgr = /\x1b\[([0-9;]*)m/g;
	for (const match of line.matchAll(sgr)) {
		const raw = match[1];
		if (!raw) continue;
		const params = raw.split(";").map((part) => (part === "" ? 0 : Number(part)));
		for (let i = 0; i < params.length; i++) {
			const code = params[i];
			if (code === 38 || code === 58) {
				const mode = params[i + 1];
				if (mode === 5) i += 2;
				else if (mode === 2) i += 4;
				continue;
			}
			if (code === 48 || (code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
				return true;
			}
		}
	}
	return false;
};

/**
 * Wraps the base call component so a single-line collapsed gist (or `hide`
 * expand hint) can be appended to line 1 in `muted` when it fits within
 * `width`. Records `inlineState.inlined` for the matching result wrapper in
 * the same `Box.render(width)` pass; never mutates the inner component's
 * returned array.
 */
const createInlineCallWrapper = (inner: Component, inlineState: InlineRenderState, theme: Theme): Component => ({
	render(width: number): readonly string[] {
		const lines = inner.render(width);
		inlineState.inlined = false;
		if (inlineState.inlineSuffix === undefined || lines.length === 0) return lines;
		const header = lines[0];
		if (stripTerminalSequences(header).trim() === "") return lines;
		const trimmed = header.replace(/ +$/, "");
		if (hasBackgroundAnsi(trimmed)) return lines;
		const styledSuffix = theme.fg("muted", ` \u00b7 ${inlineState.inlineSuffix}`);
		const combinedWidth = visibleWidth(trimmed) + visibleWidth(styledSuffix);
		if (combinedWidth > width) return lines;
		inlineState.inlined = true;
		return [trimmed + styledSuffix + " ".repeat(width - combinedWidth), ...lines.slice(1)];
	},
	invalidate(): void {
		inner.invalidate();
	},
	handleMouse(event: TuiMouseEvent) {
		return inner.handleMouse?.(event);
	},
});

/**
 * Renders `inlinedText` (empty or `extraLines` only) when `createInlineCallWrapper`
 * succeeded in inlining the primary line in the current render pass, or
 * `fallbackText` when it did not.
 */
const createInlineResultWrapper = (inlineState: InlineRenderState, fallbackText: string, inlinedText: string): Component => {
	const fallbackComponent = new Text(fallbackText, 0, 0);
	const inlinedComponent = inlinedText !== "" ? new Text(inlinedText, 0, 0) : undefined;
	return {
		render(width: number): readonly string[] {
			if (inlineState.inlined) return inlinedComponent ? inlinedComponent.render(width) : [];
			return fallbackComponent.render(width);
		},
		invalidate(): void {
			fallbackComponent.invalidate();
			inlinedComponent?.invalidate();
		},
	};
};

export default function compactToolViewExtension(pi: ExtensionAPI): void {
	const { table, warning } = loadModes(join(getAgentDir(), CONFIG_FILE));
	if (warning) {
		// Notified once per factory run (a /reload re-runs the factory); the
		// first session_start is the earliest point with a UI context.
		let reported = false;
		pi.on("session_start", (_event, ctx) => {
			if (reported) return;
			reported = true;
			ctx.ui.notify(`compact-tool-view: ${warning}`, "warning");
		});
	}

	const resolver: ToolRendererResolver = (toolName, next) => {
		const mode = resolveMode(table, toolName);
		if (mode === undefined) return next();
		const base = next();
		const renderCall: NonNullable<ToolRenderers["renderCall"]> = (args, theme, context) => {
			const view = context as RenderContextLike;
			const inlineState = getInlineState(view);
			inlineState.inlineSuffix = undefined;
			inlineState.inlined = false;
			const inner = base?.renderCall
				? base.renderCall(args, theme, { ...context, lastComponent: inlineState.lastInnerCall })
				: new Text(formatCallFallback(toolName, args, theme, Boolean(view.expanded)), 0, 0);
			inlineState.lastInnerCall = inner;
			return createInlineCallWrapper(inner, inlineState, theme);
		};
		const renderResult: NonNullable<ToolRenderers["renderResult"]> = (result, options, theme, context) => {
			const view = context as RenderContextLike;
			const inlineState = getInlineState(view);
			inlineState.inlineSuffix = undefined;
			inlineState.inlined = false;
			// Expanded and streaming views keep the stock rendering when the base has
			// one; the gist is collapsed-only and lands on the final result.
			if (options.expanded || options.isPartial) {
				if (base?.renderResult) {
					const comp = base.renderResult(result, options, theme, {
						...context,
						lastComponent: inlineState.lastInnerResult,
					});
					inlineState.lastInnerResult = comp;
					return comp;
				}
				const body = fallbackBodyText(result.content, options.expanded, theme, view);
				if (body !== "") return new Text(body, 0, 0);
				// Empty body while expanded or partial: fall through without inlining.
				const isError = Boolean(view.isError || result.isError);
				if (mode === "hide" && !isError) return new Text(hideText(theme, view), 0, 0);
				const gistResult = isError === Boolean(result.isError) ? result : { ...result, isError };
				return new Text(gistText(gistFor(toolName, gistResult, view.args), theme), 0, 0);
			}
			// pi forwards only { content, details } to a result renderer; the error flag
			// is on the context, so seed it into the result shape the gist reads.
			const isError = Boolean(view.isError || result.isError);
			const gistResult = isError === Boolean(result.isError) ? result : { ...result, isError };
			// Failures always surface below the call, ignoring hide and never inlined.
			if (isFailureResult(toolName, gistResult)) {
				return new Text(gistText(gistFor(toolName, gistResult, view.args), theme), 0, 0);
			}
			if (mode === "hide") {
				inlineState.inlineSuffix = expandHint(view);
				return createInlineResultWrapper(inlineState, hideText(theme, view), "");
			}
			const lines = gistFor(toolName, gistResult, view.args);
			const primary = lines.filter((line) => !line.dim);
			const extra = lines.filter((line) => line.dim);
			if (primary.length === 1) {
				inlineState.inlineSuffix = primary[0].text;
				return createInlineResultWrapper(inlineState, gistText(lines, theme), gistText(extra, theme));
			}
			return new Text(gistText(lines, theme), 0, 0);
		};
		return { ...(base ?? {}), renderCall, renderResult };
	};

	pi.registerToolRenderer(resolver);
}
