/**
 * Header and result rendering for guard's shell tools. Presentation only; execution lives in shell.ts.
 *
 * `wrapToolDefinition` drops the native definition's renderers, and guard re-registers the shell
 * tools under new names, so the call header is rebuilt here and the native result renderer is
 * reused: without it, tools whose name has no built-in renderer entry (the guard `bash` registration) fall back to
 * plain-text output and never show the Elapsed/Took duration line.
 */
import { createBashToolDefinition, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component, type Keybinding } from "@earendil-works/pi-tui";

/** Shape of the shell tools' arguments relevant to call rendering. */
interface ShellArgs {
	command?: string;
	timeout?: number;
}

/**
 * Structural copy of the SDK's tool renderer context (ToolRenderContext is not exported from the
 * package index). Required so the context can be forwarded to the native renderer unchanged.
 */
interface ShellRenderContext {
	args: ShellArgs;
	toolCallId: string;
	invalidate: () => void;
	lastComponent: Component | undefined;
	state: Record<string, unknown>;
	cwd: string;
	executionStarted: boolean;
	argsComplete: boolean;
	isPartial: boolean;
	expanded: boolean;
	showImages: boolean;
	isError: boolean;
	/** Horizontal padding configured by the outputPad setting. Renderers with `renderShell: "self"` apply it themselves. */
	outputPad: number;
	/** Milliseconds the tool's execution took, from the final result; `undefined` while it runs. */
	durationMs: number | undefined;
	/** Configured keys for a keybinding id, for example `"ctrl+o"`. Empty when the id has no keys. */
	keyText: (keybinding: Keybinding) => string;
	/** Configured keys followed by a description, styled as a hint. */
	keyHint: (keybinding: Keybinding, description: string) => string;
}

/**
 * Per-tool-call renderer state. The SDK scopes state to one tool row, so rows stay isolated. The
 * startedAt/endedAt/interval fields belong to the native renderer, which writes them into the
 * same shared state object; they are declared here so the forwarded context typechecks.
 */
interface ShellCallState {
	container?: Container;
	title?: Text;
	command?: Component;
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
}

// Native bash's own renderers, obtained through the public definition factory so command
// formatting ($ prompt, timeout suffix, wrapping, missing and invalid argument handling) and
// result presentation (output preview, truncation warnings, Elapsed/Took timer) are delegated
// rather than copied. The definition is never executed; only the renderers are used.
const nativeBashDefinition = createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false });
const nativeBashRenderCall = nativeBashDefinition.renderCall!;
export const nativeBashRenderResult = nativeBashDefinition.renderResult!;

/**
 * Build a renderCall for one guard shell tool. The header shows the tool name on its own line,
 * then the command exactly as native bash presents it. The outer container is never forwarded to
 * the native renderer as lastComponent: the native text child is retained separately so repeated
 * renders reuse it without mixing guard's title into the native render slot.
 */
export function createShellRenderCall(toolName: string) {
	return (args: ShellArgs, theme: Theme, context: ShellRenderContext): Component => {
		const state = context.state as unknown as ShellCallState;
		// Mirror the native startToolTimer so the reused native result renderer can show its
		// Elapsed/Took line: the timer helpers live in render-utils, which the package index
		// does not export. The native renderCall normally does this; guard replaces it.
		if (context.executionStarted && state.startedAt === undefined) {
			state.startedAt = Date.now();
			state.endedAt = undefined;
		}
		const container = state.container ?? new Container();
		const title = state.title ?? new Text("", 0, 0);
		title.setText(theme.fg("toolTitle", theme.bold(toolName)));
		// The native signature declares command as required; at render time the arguments can still
		// be incomplete while streaming, and the native formatter handles the missing cases itself.
		const command = nativeBashRenderCall(args as { command: string; timeout?: number }, theme, {
			...context,
			args: args as { command: string; timeout?: number },
			lastComponent: state.command,
			state,
		});
		state.container = container;
		state.title = title;
		state.command = command;
		container.clear();
		container.addChild(title);
		container.addChild(command);
		return container;
	};
}
