// Shared fake of Pi's `ui.custom` mount contract for the guard dialog suites
// (guard-ask-overlay, guard-ask-inline, guard-ask-components, guard-dialogs).
// Not a test file: it exports no tests, and each suite keeps its own fake TUI
// (rows, mode, hasOverlay) plus its own extra ui surface (select, notify,
// onTerminalInput). What lives here is the part every suite used to copy: run
// the factory, mount the returned component in overlay mode, hand guard the
// handle Pi owns, and on settle remove that mount and dispose the component.
import { setTimeout as sleep } from "node:timers/promises";

/** The handle Pi returns for an overlay mount (the subset guard uses). */
export interface StageMountHandle {
	hidden: boolean;
	focused: boolean;
	hideCalls: number;
	isHidden(): boolean;
	setHidden(hidden: boolean): void;
	isFocused(): boolean;
	focus(): void;
	hide(): void;
}

/** The mount options the dialog adapter passes to `ui.custom`. */
export interface StageMountOptions {
	overlay?: boolean;
	overlayOptions?: unknown;
	onHandle?: (handle: StageMountHandle) => void;
	blocked?: { kind?: string; message?: string };
}

/** One mount the host created: the component, the options it was mounted
 * with, and (overlay mounts only) the handle guard received. */
export interface StageMount {
	options: StageMountOptions;
	component: StageMountComponent;
	handle: StageMountHandle | undefined;
}

export interface StageMountComponent {
	render(width: number): readonly string[];
	handleInput?(data: string): void;
	dispose?(): void;
	invalidate?(): void;
}

/** The host TUI surface a mount needs. */
export interface StageMountTui {
	showOverlay(component: StageMountComponent, options?: unknown): StageMountHandle;
}

/** A fresh overlay handle, as Pi hands it back: visible and focused until
 * guard hides it, counting the removals it performs on settle. */
export function stageMountHandle(): StageMountHandle {
	const handle: StageMountHandle = {
		hidden: false,
		focused: true,
		hideCalls: 0,
		isHidden: () => handle.hidden,
		setHidden: (hidden: boolean) => { handle.hidden = hidden; },
		isFocused: () => handle.focused && !handle.hidden,
		focus: () => { handle.focused = true; },
		// The host removes the mount: it is gone from the overlay stack, so it is
		// no longer focused (a stale guard toggle then passes the key through).
		hide: () => { handle.hideCalls += 1; handle.focused = false; handle.hidden = false; },
	};
	return handle;
}

/** Wait for the asynchronous mount the host performs inside `ui.custom`. */
export const stageMountTick = (): Promise<void> => sleep(0);

/**
 * Build the fake `ui.custom`, plus every call it received and every mount that
 * landed, both in order, so a suite can assert on either leg: an inline mount
 * is recorded without a handle, an overlay mount with the handle Pi handed
 * back. A call whose dialog settled from inside the factory is never mounted
 * (the inline slot yielding to an open overlay), so it appears in `calls`
 * only; `onMount` runs for every mount that did land (per-suite assertions
 * such as the blocked status).
 */
export function stageMountCustom(
	tui: StageMountTui,
	theme: unknown,
	hooks: { onMount?(mount: StageMount): void } = {},
) {
	/** Every `ui.custom` invocation, including the ones the host never mounts. */
	const calls: StageMountOptions[] = [];
	const mounts: StageMount[] = [];
	const custom = (
		factory: (
			tui: unknown,
			theme: unknown,
			keybindings: unknown,
			done: (result: unknown) => void,
		) => StageMountComponent,
		options: StageMountOptions = {},
	) => {
		let settled = false;
		let done: (result: unknown) => void = () => {};
		const result = new Promise((resolve) => {
			done = (value) => { settled = true; resolve(value); };
		});
		calls.push(options);
		let mount: StageMount | undefined;
		// Pi removes the mount it created, and disposes the component, as soon
		// as the completion callback settles the dialog.
		const removal = result.then(() => {
			if (!mount) return;
			mount.handle?.hide();
			mount.component.dispose?.();
		});
		return Promise.resolve(factory(tui, theme, {}, done)).then((component) => {
			// A dialog that already settled inside the factory is never mounted:
			// that is how the inline slot yields to an overlay already on screen.
			if (settled) return result;
			mount = { options, component, handle: undefined };
			mounts.push(mount);
			if (options.overlay) {
				mount.handle = tui.showOverlay(component, options.overlayOptions);
				options.onHandle?.(mount.handle);
			}
			hooks.onMount?.(mount);
			return removal.then(() => result);
		});
	};
	return { custom, calls, mounts };
}
