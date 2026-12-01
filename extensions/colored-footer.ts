/**
 * Colored footer extension for pi
 *
 * Line 0 (blank):    spacer
 * Line 1 (colored):   cwd • session name (name omitted when not set)
 * Line 2 (colored):   branch [PR icon + number]
 * Line 3 (stats):     model • thinking   ↑10 ↓5.4k $0.285   ctx-icon X% context used        
 * Line 4+:            extension status pills (see "Status pills" below)
 *
 * Colors: configurable via `<agent dir>/colored-footer.json`. By default every
 * colored segment uses the pi theme (accent/success/warning/error/...), so it
 * adapts to the active theme and terminal color depth. A custom palette of hex
 * colors can be set per role (cwd, branch, model, ctxOk, ctxWarn, ctxError);
 * roles without an override fall back to their theme token. The previous
 * hardcoded Campbell scheme is preserved as a config file example below.
 *
 * Routed model: when the provider reports the id it actually served and it
 * differs from the configured model only in formatting (case, org prefix,
 * separators), the footer shows a single name. The top-level "routedModel"
 * key in colored-footer.json controls this: "dedupe" (default), "always",
 * or "never".
 *
 * Status pills: extension statuses (guard, ponytail, session-cost, ...) render
 * as pills with rounded Nerd Font caps (U+E0B6/U+E0B4) filled with a tint of
 * each status's own foreground color, so a row of widgets reads as separate
 * chips. A status whose text sets no foreground color renders unchanged, and
 * every status keeps the colors its own extension chose.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, colorToOkhsl, foregroundAnsi, indexedColor, mixColors, okhslColor, parseColor, rgbColor, truncateToWidth, visibleWidth, type Color } from "@earendil-works/pi-tui";
import { execFile } from "child_process";
import { readFileSync } from "node:fs";
import * as os from "os";
import { join } from "node:path";

// ── Configurable colors ──────────────────────────────────────────────────────
// Each role renders with the user's custom hex color when colored-footer.json
// provides one, otherwise with the mapped pi theme token.
const CONFIG_FILE = "colored-footer.json";

type ColorRole = "cwd" | "branch" | "model" | "ctxOk" | "ctxWarn" | "ctxError";

const ROLE_THEME_TOKENS = {
	cwd: "accent",
	branch: "mdLinkUrl",
	model: "accent",
	ctxOk: "success",
	ctxWarn: "warning",
	ctxError: "error",
} as const;

const CAMPBELL_EXAMPLE = `{
	"colors": {
		"cwd": "#61D6D6",
		"branch": "#FF7FFF",
		"model": "#3B78FF",
		"ctxOk": "#16C60C",
		"ctxWarn": "#F9F1A5",
		"ctxError": "#E74856"
	}
}`;

type RoutedModelMode = "dedupe" | "always" | "never";
const ROUTED_MODEL_MODES: readonly RoutedModelMode[] = ["dedupe", "always", "never"];

// Parsed once per session start: the color palette and the routedModel mode.
function readFooterConfig(notify: (msg: string) => void): {
	palette: Partial<Record<ColorRole, string>>;
	routedModel: RoutedModelMode;
} {
	let raw: string;
	try {
		raw = readFileSync(join(getAgentDir(), CONFIG_FILE), "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
			notify(`colored-footer: could not read ${CONFIG_FILE}; using theme colors`);
		}
		return { palette: {}, routedModel: "dedupe" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		notify(`colored-footer: ${CONFIG_FILE} is not valid JSON; using theme colors. Example: ${CAMPBELL_EXAMPLE}`);
		return { palette: {}, routedModel: "dedupe" };
	}
	return { palette: readPalette(parsed, notify), routedModel: readRoutedModelMode(parsed, notify) };
}

function readPalette(parsed: unknown, notify: (msg: string) => void): Partial<Record<ColorRole, string>> {
	const colors = (parsed as { colors?: unknown } | null)?.colors;
	if (colors === undefined || colors === "theme") return {};
	if (typeof colors !== "object" || colors === null || Array.isArray(colors)) {
		notify(`colored-footer: "colors" in ${CONFIG_FILE} must be an object or "theme"; using theme colors`);
		return {};
	}
	const palette: Partial<Record<ColorRole, string>> = {};
	for (const role of Object.keys(ROLE_THEME_TOKENS) as ColorRole[]) {
		const value = (colors as Record<string, unknown>)[role];
		if (value === undefined) continue;
		if (typeof value !== "string") {
			notify(`colored-footer: colors.${role} in ${CONFIG_FILE} must be a hex color string; using the theme color`);
			continue;
		}
		try {
			parseColor(value);
			palette[role] = value;
		} catch {
			notify(`colored-footer: colors.${role} "${value}" in ${CONFIG_FILE} is not a valid color; using the theme color`);
		}
	}
	return palette;
}

function readRoutedModelMode(parsed: unknown, notify: (msg: string) => void): RoutedModelMode {
	const value = (parsed as { routedModel?: unknown } | null)?.routedModel;
	if (value === undefined) return "dedupe";
	if (typeof value === "string" && (ROUTED_MODEL_MODES as readonly string[]).includes(value)) {
		return value as RoutedModelMode;
	}
	notify(`colored-footer: "routedModel" in ${CONFIG_FILE} must be one of "dedupe", "always", "never"; using "dedupe"`);
	return "dedupe";
}

// ── Nerd Font icons ─────────────────────────────────────────────────────────────
const ICON_FOLDER   = "\uF07C";  // nf-fa-folder_open
const ICON_BRANCH   = "\uE725";  // nf-dev-git_branch
const ICON_REPO     = "\uE65B";  // nf-seti-github (repo)
const ICON_MODEL    = "\uEE0D";  // nf-md-robot
const ICON_PR_OPEN   = "\uEA64";  // nf-cod-git_pull_request
const ICON_PR_CLOSED = "\uEBDA";  // nf-cod-git_pull_request_closed
const ICON_PR_DRAFT  = "\uEBDB";  // nf-cod-git_pull_request_draft

// ── Helpers ─────────────────────────────────────────────────────────────────────
function formatTokens(n: number): string {
	if (n < 1000)      return `${n}`;
	if (n < 10_000)    return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	return `${Math.round(n / 1_000_000)}M`;
}

function sanitize(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

// ── Status pills ────────────────────────────────────────────────────────────────
// Each extension status renders as a pill, so a row of unrelated widgets reads as
// separate chips instead of one run-on line: rounded caps and a fill, both in a
// tint of the status's own foreground color, with the caps drawn on the terminal
// background. The status text is passed through untouched, so every widget keeps
// its own colors.
const PILL_CAP_LEFT  = "\uE0B6";  // nf-pl-left_half_circle_thick
const PILL_CAP_RIGHT = "\uE0B4";  // nf-pl-right_half_circle_thick

// How far the fill moves from the status color toward the background.
const PILL_TINT = 0.8;

// The fill's lightness is held in this band, at the level pi's own dark
// background tokens use. Left alone it follows the status color's, and a bright
// status color mixes to a fill that lands on the terminal background: session-cost's
// near-white #dee0e1 mixed to #121212, one thousandth of lightness away from a
// #0f1217 background, so its pill was invisible. Holding the level also keeps the
// fill off black at 256-color depth, where a deeper mix quantizes to index 16.
const PILL_LIGHTNESS_DARK = 0.24;
const PILL_LIGHTNESS_LIGHT = 0.76;

// How many parameters an SGR code carries, so an extended color's arguments are
// never read as codes of their own: "38;2;r;g;b" carries four after the 38, which
// otherwise makes a trailing 0 look like a reset.
function sgrArgs(codes: number[], i: number): number {
	if (codes[i] !== 38 && codes[i] !== 48) return 0;
	return codes[i + 1] === 2 ? 4 : codes[i + 1] === 5 ? 2 : 0;
}

// The first foreground color set by a status text. pi's styling helpers emit
// truecolor, 256-color, or basic SGR codes depending on the terminal depth, and
// combine a color with other attributes in the same sequence.
function firstForeground(text: string): Color | undefined {
	for (const [, params] of text.matchAll(/\x1b\[([0-9;]*)m/g)) {
		const codes = params.split(";").map(Number);
		for (let i = 0; i < codes.length; i++) {
			const code = codes[i];
			if (code === 38 && codes[i + 1] === 2) return rgbColor(codes[i + 2], codes[i + 3], codes[i + 4]);
			if (code === 38 && codes[i + 1] === 5) return indexedColor(codes[i + 2]);
			if (code >= 30 && code <= 37) return indexedColor(code - 30);
			if (code >= 90 && code <= 97) return indexedColor(code - 82);
			i += sgrArgs(codes, i);
		}
	}
	return undefined;
}

// A status text can reset colors part way through (a full reset such as "\x1b[0m"
// or "\x1b[0;1m", or a background reset), which would drop the fill for the rest
// of the pill.
function rearmFill(text: string, bg: string): string {
	return text.replace(/\x1b\[([0-9;]*)m/g, (seq, params: string) => {
		const codes = params.split(";").map(Number);
		let resets = false;
		for (let i = 0; i < codes.length; i++) {
			if (codes[i] === 0 || codes[i] === 49) resets = true;
			i += sgrArgs(codes, i);
		}
		return resets ? `${seq}${bg}` : seq;
	});
}

// A status that sets no foreground color has nothing to tint, so it renders as
// before rather than in an arbitrary pill color.
function renderStatusPill(text: string, theme: Theme): string {
	const statusColor = firstForeground(text);
	if (!statusColor) return text;

	const dark = theme.appearance === "dark";
	const mixed = mixColors(statusColor, dark ? rgbColor(0, 0, 0) : rgbColor(255, 255, 255), PILL_TINT);
	// Keep the status color's hue, hold its lightness (see PILL_LIGHTNESS_*).
	const channels = colorToOkhsl(mixed);
	const lightness = dark ? Math.max(channels.l, PILL_LIGHTNESS_DARK) : Math.min(channels.l, PILL_LIGHTNESS_LIGHT);
	const fill = okhslColor(channels.h, channels.s, lightness);

	const mode = theme.getColorMode();
	const fg = foregroundAnsi(fill, mode);
	const bg = backgroundAnsi(fill, mode);

	// The caps sit on the terminal background: the fill starts after the left cap
	// and ends before the right one, both caps drawn in the fill color.
	return `${fg}${PILL_CAP_LEFT}\x1b[39m${bg} ${rearmFill(text, bg)} \x1b[49m${fg}${PILL_CAP_RIGHT}\x1b[39m`;
}

// Providers echo model ids back in their own canonical form ("zai-org/GLM-5.3-Flash"
// vs "glm-5.3-flash"): case, org prefix, and separators vary. Compare the stripped
// forms so an alias of the configured model is not displayed as a routing.
function isSameModelAlias(a: string, b: string): boolean {
	const norm = (id: string) => id.toLowerCase().replace(/^.*\//, "").replace(/[^a-z0-9]/g, "");
	return norm(a) === norm(b);
}

function renderLineWithRightItem(left: string, right: string, width: number, edgePadding = 2): string {
	const contentWidth = Math.max(0, width - edgePadding);
	const rightWidth = visibleWidth(right);
	const minPadding = left ? 2 : 0;
	const availableForLeft = Math.max(0, contentWidth - rightWidth - minPadding);
	const truncatedLeft = truncateToWidth(left, availableForLeft);
	const padding = " ".repeat(Math.max(0, contentWidth - visibleWidth(truncatedLeft) - rightWidth));

	return truncatedLeft + padding + right;
}

// ── PR info cache (branch → PrInfo | null) ──────────────────────────────────────
interface PrInfo { number: number; icon: string; }

const prCache = new Map<string, PrInfo | null>();

// ── Repo name cache (cwd → "owner/repo" | null) ─────────────────────────────────
const repoCache = new Map<string, string | null>();

function fetchRepoName(cwd: string): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(
			"git", ["remote", "get-url", "origin"],
			{ cwd, timeout: 5000 },
			(err, stdout) => {
				if (err || !stdout.trim()) {
					resolve(null);
					return;
				}
				const url = stdout.trim();
				// Match owner/repo from git@host:owner/repo.git or https://host/owner/repo.git
				const m = url.match(/[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
				resolve(m ? m[1] : null);
			},
		);
	});
}

function fetchPrInfo(cwd: string, branch: string): Promise<PrInfo | null> {
	return new Promise((resolve) => {
		execFile(
			"gh", ["pr", "view", "--json", "number,state,isDraft"],
			{ cwd, timeout: 5000 },
			(err, stdout) => {
				if (err || !stdout.trim()) {
					resolve(null);
				} else {
					try {
						const { number, state, isDraft } = JSON.parse(stdout);
						const icon = isDraft ? ICON_PR_DRAFT
							: state === "CLOSED" ? ICON_PR_CLOSED
							: ICON_PR_OPEN;
						resolve({ number, icon });
					} catch {
						resolve(null);
					}
				}
			},
		);
	});
}

export default function (pi: ExtensionAPI) {
	// Config read once at registration; the palette (possibly empty = theme mode)
	// is captured by the footer factory below.
	let palette: Partial<Record<ColorRole, string>> = {};
	let routedModelMode: RoutedModelMode = "dedupe";

	pi.on("session_start", (_event, ctx) => {
		const config = readFooterConfig((msg) => ctx.ui.notify?.(msg, "warning"));
		palette = config.palette;
		routedModelMode = config.routedModel;
		ctx.ui.setFooter((tui, theme, footerData) => {
			let lastLookedUpBranch: string | undefined;

			function maybeFetchPr(branch: string) {
				if (branch === lastLookedUpBranch) return;
				lastLookedUpBranch = branch;
				if (!prCache.has(branch)) {
					fetchPrInfo(ctx.cwd ?? ".", branch).then((info) => {
						prCache.set(branch, info);
						tui.requestRender();
					});
				}
			}

			function maybeFetchRepo() {
				const cwd = ctx.cwd ?? ".";
				if (!repoCache.has(cwd)) {
					repoCache.set(cwd, null);
					fetchRepoName(cwd).then((name) => {
						repoCache.set(cwd, name);
						tui.requestRender();
					});
				}
			}

			const unsub = footerData.onBranchChange(() => {
				const b = footerData.getGitBranch();
				if (b) maybeFetchPr(b);
				tui.requestRender();
			});

			// Resolve each role once per factory invocation: custom hexes are
			// parsed once (outside render), theme tokens go straight to theme.fg.
			const customColors = new Map<ColorRole, Color>();
			for (const [role, hex] of Object.entries(palette) as [ColorRole, string][]) {
				customColors.set(role, parseColor(hex));
			}
			const paint = (role: ColorRole, text: string): string => {
				const color = customColors.get(role);
				return color ? theme.style(text, { fg: color }) : theme.fg(ROLE_THEME_TOKENS[role], text);
			};

			return {
				dispose: unsub,
				invalidate() {},
				render(width: number): string[] {
					// ── Accumulate token/cost stats from current branch ─────────────
					let totalInput = 0, totalOutput = 0, totalCost = 0;

					// Routed model for the most recent turn (e.g. OpenRouter auto router picks one each turn).
					// Take it from the last assistant message so it clears when the latest turn had none.
					let routedModel: string | undefined;
					// The model id the last turn actually requested. When this matches the current model,
					// routedModel is a routing/gateway-alias of the current model; when it differs, the user
					// has switched models and routedModel is stale context from the previous model.
					let lastRequestedModel: string | undefined;
					// Pi thinking level the agent loop requested for the latest assistant
					// response (shown for virtual models, which have no fixed thinking level).
					let lastThinkingLevel: string | undefined;

					for (const e of ctx.sessionManager.getBranch() as SessionEntry[]) {
						if (e.type === "message" && e.message.role === "assistant") {
							const m = e.message as AssistantMessage;
							totalInput  += m.usage.input;
							totalOutput += m.usage.output;
							totalCost   += m.usage.cost.total;
							routedModel = m.responseModel;
							lastRequestedModel = m.model;
							lastThinkingLevel = m.thinkingLevel;
						}
					}

					// ── Context usage ───────────────────────────────────────────────
					const usage = ctx.getContextUsage();
					const ctxPercentNum = usage?.percent ?? 0;

					// ── CWD (normalise separators, shorten home to ~) ───────────────
					const rawCwd  = (ctx.cwd ?? "").replace(/\\/g, "/");
					const home    = os.homedir().replace(/\\/g, "/");
					const shortCwd = rawCwd.toLowerCase().startsWith(home.toLowerCase())
						? "~" + rawCwd.slice(home.length)
						: rawCwd;

					// ── Session name (appended to the cwd segment, built-in parity) ─
					// Read at render time: pi re-renders on session_info_changed, and
					// getSessionName() returns undefined for an empty or whitespace name.
					const sessionName = ctx.sessionManager.getSessionName();

					// ── Context circle icon ─────────────────────────────────────────
					let ctxIcon: string, ctxRole: ColorRole;
					if      (ctxPercentNum <  13) { ctxIcon = "󰝦"; ctxRole = "ctxOk";    }
					else if (ctxPercentNum <  38) { ctxIcon = "󰪟"; ctxRole = "ctxOk";    }
					else if (ctxPercentNum <  63) { ctxIcon = "󰪡"; ctxRole = "ctxWarn"; }
					else if (ctxPercentNum <  88) { ctxIcon = "󰪣"; ctxRole = "ctxError"; }
					else if (ctxPercentNum <  98) { ctxIcon = "󰪥"; ctxRole = "ctxError"; }
					else                          { ctxIcon = "󰝥"; ctxRole = "ctxError"; }

					// ─────────────────────────────────────────────────────────────────
					// LINE 1 — directory: cwd • session name
					// ─────────────────────────────────────────────────────────────────
					const nameSuffix = sessionName ? ` \u2022 ${sessionName}` : "";
					const line1Parts: string[] = [
						paint("cwd", `${ICON_FOLDER}  ${shortCwd}${nameSuffix}`),
					];

					// LINE 2 — git: branch [PR icon + number]
					// ─────────────────────────────────────────────────────────────────
					const line2Parts: string[] = [];

					const branch = footerData.getGitBranch();
					if (branch) {
						maybeFetchPr(branch);
						maybeFetchRepo();
						const pr = prCache.get(branch);
						const prSuffix = pr != null ? `  ${pr.icon} ${pr.number}` : "";
						const repo = repoCache.get(ctx.cwd ?? ".");
						const repoPrefix = repo ? `${ICON_REPO}  ${repo}  ` : "";
						line2Parts.push(paint("branch", `${repoPrefix}${ICON_BRANCH} ${branch}${prSuffix}`));
					}

					// ─────────────────────────────────────────────────────────────────
					// LINE 3 — session stats: model  tokens  cost  ctx
					// ─────────────────────────────────────────────────────────────────
					const line3Parts: string[] = [];

					const model = ctx.model;
					if (model) {
						// Virtual models (api "pi-virtual") route to a physical model per
						// turn: ctx.model.id is the virtual id while every assistant message
						// records the physical model it actually ran on. Show that routing
						// (and the thinking level pi requested) from the latest assistant
						// message, matching the built-in footer; the "last turn:" dim
						// segment below must never fire for a virtual model since its
						// m.model never equals the virtual id.
						const isVirtual = (model.api as string) === "pi-virtual";
						const label = (model as any).name ?? model.id ?? "?";
						let modelLabel = label;
						if (isVirtual) {
							if (lastRequestedModel !== undefined) {
								modelLabel += ` \u2192 ${lastRequestedModel}`;
								if (lastThinkingLevel !== undefined) {
									modelLabel += ` \u2022 ${lastThinkingLevel}`;
								}
							}
						} else {
							if (model.reasoning) {
								const lvl = (pi as any).getThinkingLevel?.() ?? "off";
								modelLabel += ` \u2022 ${lvl} effort`;
							}
							if (routedModel && lastRequestedModel === model.id && routedModelMode !== "never"
								&& (routedModelMode === "always" || !isSameModelAlias(model.id, routedModel))) {
								// Last turn used the current model and the provider reported the model id
								// it actually served. "always" shows every served id; "dedupe" (default)
								// hides ids that merely reformat the configured id (case, org prefix,
								// separators); "never" shows none. The dim "last turn" segment below is
								// unaffected by this setting.
								modelLabel += ` \u2192 ${routedModel}`;
							}
						}
						line3Parts.push(paint("model", `${ICON_MODEL}  ${modelLabel}`));
						if (!isVirtual && routedModel && lastRequestedModel !== model.id) {
							// Last turn ran on a different model than the current one (user switched).
							// Show it as a separate dim segment so it is not read as a routing of the current model.
							line3Parts.push(theme.fg("dim", `last turn: ${routedModel}`));
						}
					}

					const statsParts: string[] = [];
					if (totalInput)    statsParts.push(`\u2191${formatTokens(totalInput)}`);
					if (totalOutput)   statsParts.push(`\u2193${formatTokens(totalOutput)}`);
					if (totalCost > 0) statsParts.push(`$${totalCost.toFixed(3)}`);
					if (statsParts.length > 0) {
						line3Parts.push(theme.fg("dim", statsParts.join(" ")));
					}

					if (usage?.percent != null) {
						line3Parts.push(paint(ctxRole, `${ctxIcon} ${Math.round(ctxPercentNum)}% context used`));
					}

					const lines = ["", truncateToWidth(line1Parts.join("  "), width)];
					if (line2Parts.length > 0) {
						lines.push(truncateToWidth(line2Parts.join("  "), width));
					}
					lines.push(renderLineWithRightItem(line3Parts.join("  "), "", width));

					// LINE 3+ — extension status pills, sorted by key like the built-in footer
					const statuses = footerData.getExtensionStatuses();
					if (statuses.size > 0) {
						const statusLine = Array.from(statuses.entries())
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([, t]) => renderStatusPill(sanitize(t), theme))
							.join(" ");
						lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "...")));
					}

					return lines;
				},
			};
		});
	});
}
