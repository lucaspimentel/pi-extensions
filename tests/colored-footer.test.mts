// Test harness that runs the ACTUAL colored-footer extension code.
//
// It imports the real default export, drives it with mock pi/ctx/tui/theme/
// footerData objects, captures the footer factory registered via
// ctx.ui.setFooter, and asserts on the rendered output.
//
// Each test case gets a fresh harness and its own agent dir (via the
// PI_CODING_AGENT_DIR env var, which pi's getAgentDir() respects) so the
// colored-footer.json config can be varied per case.
//
// Run: node tests/colored-footer.test.mts
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "timers/promises";
import coloredFooter from "../extensions/colored-footer.ts";

// The mock theme renders tokens and custom colors as REAL ANSI escapes
// (zero-width for visibleWidth, like the actual renderer) with per-source
// codes so assertions can tell which path a segment took. colorToHex
// normalizes parsed Color objects back to "#rrggbb" for the truecolor code.
import { backgroundAnsi, colorToHex, colorToOkhsl, foregroundAnsi, indexedColor, mixColors, okhslColor, rgbColor, visibleWidth, type Color } from "@earendil-works/pi-tui";

const TOKEN_CODES: Record<string, string> = {
	dim: "2",
	accent: "90",
	mdLinkUrl: "94",
	success: "92",
	warning: "93",
	error: "91",
};

function hexToAnsi(hex: string): string {
	const h = hex.replace("#", "");
	return `\x1b[38;2;${parseInt(h.slice(0, 2), 16)};${parseInt(h.slice(2, 4), 16)};${parseInt(h.slice(4, 6), 16)}m`;
}

// The pill fill the extension computes for a status color on a dark theme: the
// color mixed toward black with its lightness held at the token level (0.24), as
// the caps' foreground and the body's background.
function pillFill(color: Color, mode: "truecolor" | "256color" = "truecolor"): { fg: string; bg: string } {
	const mixed = colorToOkhsl(mixColors(color, rgbColor(0, 0, 0), 0.8));
	const fill = okhslColor(mixed.h, mixed.s, Math.max(mixed.l, 0.24));
	return { fg: foregroundAnsi(fill, mode), bg: backgroundAnsi(fill, mode) };
}

const theme: any = {
	appearance: "dark",
	// Default depth, so pill assertions are deterministic; makeCase overrides it for the 256-color cases.
	getColorMode: () => "truecolor",
	fg(role: string, text: string) {
		return `\x1b[${TOKEN_CODES[role] ?? "0"}m${text}\x1b[0m`;
	},
	style(text: string, opts: { fg?: unknown }) {
		const fg = opts?.fg;
		if (fg && typeof fg === "object") return `${hexToAnsi(colorToHex(fg as any))}${text}\x1b[0m`;
		if (typeof fg === "string") return this.fg(fg, text);
		return text;
	},
};

const tui: any = { requestRender() {} };

// Read the real branch so the live PR/repo lookups have something to work with.
const cwd = process.cwd();
let CURRENT_BRANCH = "main";
try {
	CURRENT_BRANCH = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd })
		.toString()
		.trim();
} catch { /* keep default */ }

// Two assistant messages from the same model; the responseModel only reformats
// the requested id (org prefix added), so under the default dedupe mode the
// routed-model arrow is hidden. Also drives the switched-model case.
const ALIAS_BRANCH = [
	{
		type: "message",
		message: {
			role: "assistant",
			model: "claude-sonnet-4",
			responseModel: "anthropic/claude-sonnet-4",
			usage: { input: 8000, output: 3200, cost: { total: 0.18 } },
		},
	},
	{
		type: "message",
		message: {
			role: "assistant",
			model: "claude-sonnet-4",
			responseModel: "anthropic/claude-sonnet-4",
			usage: { input: 2234, output: 2221, cost: { total: 0.105 } },
		},
	},
];

// A router that genuinely picks a different model: the served id is not a
// reformatted form of the requested one.
const GENUINE_ROUTE_BRANCH = [
	{
		type: "message",
		message: {
			role: "assistant",
			model: "openrouter/auto",
			responseModel: "anthropic/claude-sonnet-4",
			usage: { input: 1000, output: 500, cost: { total: 0.01 } },
		},
	},
];

// Gateway alias matching the real-world Baseten case: same model, provider
// echoes its own canonical id format.
const GLM_ALIAS_BRANCH = [
	{
		type: "message",
		message: {
			role: "assistant",
			model: "zai-org/GLM-5.3-Flash",
			responseModel: "glm-5.3-flash",
			usage: { input: 1000, output: 500, cost: { total: 0.01 } },
		},
	},
];

interface CaseResult {
	footer: { render(width: number): string[]; dispose?(): void };
	rendered: string[];
	notifications: { msg: string; level: string }[];
	cleanup: () => void;
}

// The extension reads its config at session_start, and getAgentDir() resolves
// via PI_CODING_AGENT_DIR, so each case points the env at a fresh temp dir.
async function makeCase(options: {
	config?: string | Record<string, unknown> | null;
	branch?: unknown[];
	model?: unknown;
	agentDir?: string;
	ctxPercent?: number;
	sessionName?: string;
	statuses?: Record<string, string>;
	// Terminal depth the pill fill and caps are emitted at; truecolor by default.
	colorMode?: "truecolor" | "256color";
}): Promise<CaseResult> {
	const { config, branch = ALIAS_BRANCH, model, ctxPercent = 24, sessionName, statuses, colorMode } = options;

	let agentDir = options.agentDir;
	let createdDir: string | undefined;
	if (!agentDir) {
		// Always isolate the agent dir: the user's real ~/.pi/agent may contain
		// a personal colored-footer.json that would leak into the case.
		createdDir = mkdtempSync(join(tmpdir(), "pi-colored-footer-test-"));
		agentDir = createdDir;
	}
	const prevEnv = process.env.PI_CODING_AGENT_DIR;
	if (agentDir) process.env.PI_CODING_AGENT_DIR = agentDir;
	else delete process.env.PI_CODING_AGENT_DIR;

	if (config != null) {
		writeFileSync(
			join(agentDir!, "colored-footer.json"),
			typeof config === "string" ? config : JSON.stringify(config, null, "\t"),
		);
	}

	const notifications: { msg: string; level: string }[] = [];
	let footerFactory: ((tui: any, theme: any, footerData: any) => any) | undefined;
	let sessionStartHandler: ((event: any, ctx: any) => void) | undefined;

	const pi: any = {
		on(eventName: string, handler: any) {
			if (eventName === "session_start") sessionStartHandler = handler;
		},
		getThinkingLevel: () => "high",
	};

	const ctx: any = {
		cwd,
		sessionManager: { getBranch: () => branch, getSessionName: () => sessionName },
		getContextUsage: () => ({ percent: ctxPercent }),
		model: model ?? { id: "claude-sonnet-4", name: "claude-sonnet-4", reasoning: true },
		ui: {
			setFooter(factory: any) { footerFactory = factory; },
			notify(msg: string, level: string) { notifications.push({ msg, level }); },
		},
	};

	const footerData: any = {
		getGitBranch: () => CURRENT_BRANCH,
		onBranchChange(_cb: () => void) {
			return () => {};
		},
		getExtensionStatuses: () => new Map<string, string>(Object.entries(statuses ?? {})),
	};

	coloredFooter(pi);
	assert.ok(sessionStartHandler, "extension did not register session_start");
	sessionStartHandler({}, ctx);
	assert.ok(footerFactory, "extension did not call ctx.ui.setFooter");
	const footer = footerFactory(tui, { ...theme, getColorMode: () => colorMode ?? "truecolor" }, footerData);

	// Let async PR/repo lookups settle so renders are deterministic.
	await delay(50);
	const rendered = footer.render(120).join("\n");

	const cleanup = () => {
		if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevEnv;
		if (createdDir) rmSync(createdDir, { recursive: true, force: true });
	};

	return { footer, rendered, notifications, cleanup };
}

async function main() {
	let pass = 0;
	let fail = 0;
	function test(name: string, ok: boolean, detail?: string) {
		if (ok) {
			pass++;
			console.log(`  ✓ ${name}`);
		} else {
			fail++;
			console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`);
		}
	}

	// ── No config file: everything renders via theme tokens ────────────────────
	{
		const { rendered, notifications, cleanup } = await makeCase({});
		test("token mode: cwd uses the accent token", rendered.includes("\x1b[90m"), rendered);
		test("token mode: no custom-color markers", !rendered.includes("\x1b[38;2;"), rendered);
		test("token mode: ctx circle uses success at 24%", rendered.includes("\x1b[92m"), rendered);
		test("token mode: no warnings", notifications.length === 0, JSON.stringify(notifications));
		cleanup();
	}

	// ── Full Campbell palette: every role renders with its custom hex ──────────
	{
		const campbell = {
			colors: {
				cwd: "#61D6D6",
				branch: "#FF7FFF",
				model: "#3B78FF",
				ctxOk: "#16C60C",
				ctxWarn: "#F9F1A5",
				ctxError: "#E74856",
			},
		};
		const { rendered, notifications, cleanup } = await makeCase({ config: campbell });
		// ctx percent 24 exercises ctxOk; the other two ctx roles are covered by
		// the dedicated cases below (one render shows exactly one ctx role).
		for (const role of ["cwd", "branch", "model", "ctxOk"] as const) {
			const hex = (campbell.colors as Record<string, string>)[role];
			test(
				`campbell palette: ${role} renders with ${hex}`,
				rendered.includes(hexToAnsi(hex.toLowerCase())),
				rendered,
			);
		}
		test("campbell palette: no token markers", !rendered.includes("\x1b[9"), rendered);
		test("campbell palette: no warnings", notifications.length === 0, JSON.stringify(notifications));
		cleanup();
	}

	// ── Campbell palette: ctxWarn/ctxError roles at higher context usage ─────
	{
		const campbell = {
			colors: {
				ctxWarn: "#F9F1A5",
				ctxError: "#E74856",
			},
		};
		const warn = await makeCase({ config: campbell, ctxPercent: 50 });
		test(
			"campbell palette: ctxWarn renders with #F9F1A5 at 50%",
			warn.rendered.includes("\x1b[38;2;249;241;165m"),
			warn.rendered,
		);
		warn.cleanup();
		const err = await makeCase({ config: campbell, ctxPercent: 95 });
		test(
			"campbell palette: ctxError renders with #E74856 at 95%",
			err.rendered.includes("\x1b[38;2;231;72;86m"),
			err.rendered,
		);
		err.cleanup();
	}

	// ── Partial palette: overridden roles custom, the rest theme tokens ───────
	{
		const { rendered, cleanup } = await makeCase({
			config: { colors: { cwd: "#61D6D6" } },
		});
		test("partial palette: cwd renders custom", rendered.includes("\x1b[38;2;97;214;214m"), rendered);
		test("partial palette: branch stays a token", rendered.includes("\x1b[94m"), rendered);
		test("partial palette: model stays a token", rendered.includes("\x1b[90m"), rendered);
		cleanup();
	}

	// ── Invalid hex for one role: that role falls back, warning fires ─────────
	{
		const { rendered, notifications, cleanup } = await makeCase({
			config: { colors: { cwd: "not-a-color", model: "#3B78FF" } },
		});
		test("invalid hex: cwd falls back to the accent token", rendered.includes("\x1b[90m"), rendered);
		test("invalid hex: model still renders custom", rendered.includes("\x1b[38;2;59;120;255m"), rendered);
		test(
			"invalid hex: a warning notification fires",
			notifications.some((n) => n.level === "warning" && n.msg.includes("colors.cwd")),
			JSON.stringify(notifications),
		);
		cleanup();
	}

	// ── Invalid JSON: warning + full theme mode ────────────────────────────────
	{
		const { rendered, notifications, cleanup } = await makeCase({ config: "{ not json" });
		test("invalid JSON: renders via tokens", rendered.includes("\x1b[90m") && !rendered.includes("\x1b[38;2;"), rendered);
		test(
			"invalid JSON: warning fires",
			notifications.some((n) => n.level === "warning" && n.msg.includes("not valid JSON")),
			JSON.stringify(notifications),
		);
		cleanup();
	}

	// ── colors: "theme" is the explicit opt-in to token mode ───────────────────
	{
		const { rendered, notifications, cleanup } = await makeCase({
			config: { colors: "theme" },
		});
		test("colors:'theme' renders via tokens", rendered.includes("\x1b[90m") && !rendered.includes("\x1b[38;2;"), rendered);
		test("colors:'theme': no warnings", notifications.length === 0, JSON.stringify(notifications));
		cleanup();
	}

	// ── Virtual model: routes via the physical model from the last turn ────────
	{
		const virtualBranch = [
			{
				type: "message",
				message: {
					role: "assistant",
					api: "pi-virtual",
					provider: "pi",
					model: "openai/gpt-5.6",
					thinkingLevel: "high",
					usage: { input: 1000, output: 500, cost: { total: 0 } },
				},
			},
		];
		const { rendered, cleanup } = await makeCase({
			branch: virtualBranch,
			model: { id: "pi/auto", name: "Auto", api: "pi-virtual", reasoning: true },
		});
		test("virtual: shows the physical model after an arrow", rendered.includes("→ openai/gpt-5.6"), rendered);
		test("virtual: shows the thinking level from the last message", rendered.includes("• high"), rendered);
		test("virtual: never shows the last-turn segment", !rendered.includes("last turn:"), rendered);
		cleanup();
	}

	// ── Virtual model with no assistant message yet: bare label ────────────────
	{
		const { rendered, cleanup } = await makeCase({
			branch: [],
			model: { id: "pi/auto", name: "Auto", api: "pi-virtual", reasoning: true },
		});
		test("virtual, no turns: bare model label", rendered.includes("Auto") && !rendered.includes("→"), rendered);
		test("virtual, no turns: no last-turn segment", !rendered.includes("last turn:"), rendered);
		cleanup();
	}

	// ── Non-virtual alias, default mode: redundant arrow is hidden ─────────────
	{
		const { rendered, cleanup } = await makeCase({});
		test("dedupe default: hides the alias arrow", !rendered.includes("→"), rendered);
		test("dedupe default: no last-turn segment (same model)", !rendered.includes("last turn:"), rendered);
		cleanup();
	}

	// ── Real-world gateway alias: zai-org/GLM-5.3-Flash vs glm-5.3-flash ──────
	{
		const { rendered, cleanup } = await makeCase({
			branch: GLM_ALIAS_BRANCH,
			model: { id: "zai-org/GLM-5.3-Flash", name: "GLM 5.3 Flash", reasoning: true },
		});
		test("glm alias: display name still renders", rendered.includes("GLM 5.3 Flash"), rendered);
		test("glm alias: no arrow", !rendered.includes("→"), rendered);
		cleanup();
	}

	// ── Non-virtual genuine router: responseModel arrow, no last-turn segment ─
	{
		const { rendered, cleanup } = await makeCase({
			branch: GENUINE_ROUTE_BRANCH,
			model: { id: "openrouter/auto", name: "OpenRouter Auto", reasoning: true },
		});
		test("genuine router: shows the routed model after an arrow", rendered.includes("→ anthropic/claude-sonnet-4"), rendered);
		test("genuine router: no last-turn segment (same model)", !rendered.includes("last turn:"), rendered);
		cleanup();
	}

	// ── routedModel: "always" restores the arrow for aliases ──────────────────
	{
		const { rendered, notifications, cleanup } = await makeCase({ config: { routedModel: "always" } });
		test("always: shows the alias arrow", rendered.includes("→ anthropic/claude-sonnet-4"), rendered);
		test("always: no warnings", notifications.length === 0, JSON.stringify(notifications));
		cleanup();
	}

	// ── routedModel: "never" hides even genuine routings, keeps last turn ─────
	{
		const hidden = await makeCase({
			config: { routedModel: "never" },
			branch: GENUINE_ROUTE_BRANCH,
			model: { id: "openrouter/auto", name: "OpenRouter Auto", reasoning: true },
		});
		test("never: hides the genuine routing arrow", !hidden.rendered.includes("→"), hidden.rendered);
		hidden.cleanup();
		const switched = await makeCase({
			config: { routedModel: "never" },
			model: { id: "claude-opus-5", name: "Claude Opus 5", reasoning: true },
		});
		test("never: last-turn segment still shows after a model switch", switched.rendered.includes("last turn: anthropic/claude-sonnet-4"), switched.rendered);
		switched.cleanup();
	}

	// ── routedModel: invalid value warns and falls back to dedupe ─────────────
	{
		const { rendered, notifications, cleanup } = await makeCase({ config: { routedModel: "sometimes" } });
		test("invalid routedModel: falls back to dedupe (arrow hidden)", !rendered.includes("→"), rendered);
		test("invalid routedModel: warning fires", notifications.some((n) => n.level === "warning" && n.msg.includes("routedModel")), JSON.stringify(notifications));
		cleanup();
	}

	// ── Non-virtual switched model: last-turn dim segment fires ────────────────
	{
		const { rendered, cleanup } = await makeCase({
			model: { id: "claude-opus-5", name: "Claude Opus 5 (AI Gateway, 1M)", reasoning: true },
		});
		test("switched model: shows the dim last-turn segment", rendered.includes("\x1b[2mlast turn: anthropic/claude-sonnet-4"), rendered);
		test("switched model: does not show the arrow", !rendered.includes("→ anthropic/claude-sonnet-4"), rendered);
		cleanup();
	}

	// ── Session name: appended inside the cwd segment, omitted when unset ──────
	{
		const { rendered, cleanup } = await makeCase({ sessionName: "refine-footer-name" });
		const line1 = rendered.split("\n")[1];
		test("session name: appended to the cwd line", line1.includes("• refine-footer-name"), rendered);
		test("session name: renders with the cwd color", line1.includes("\x1b[90m"), rendered);
		cleanup();
	}

	// ── No session name: the cwd line stays bare ───────────────────────────────
	{
		const { rendered, cleanup } = await makeCase({});
		test("no session name: no separator on the cwd line", !rendered.split("\n")[1].includes("•"), rendered);
		cleanup();
	}

	// ── A name wider than the line: the existing truncation clips it ───────────
	// The width is derived from the rendered cwd line so the case does not depend
	// on the length of the checkout path, only on the last 4 cells being cut.
	{
		const name = "a-name-long-enough-to-overflow-the-line";
		const { footer, cleanup } = await makeCase({ sessionName: name });
		const wide = footer.render(200);
		const width = visibleWidth(wide[1]) - 4;
		const narrow = footer.render(width);
		test("long name: the overflowing tail is clipped", !narrow.join("\n").includes(name), narrow.join("\n"));
		test("long name: the visible prefix survives", narrow[1].includes(name.slice(0, 4)), narrow.join("\n"));
		test("long name: every line fits the width", narrow.every((line) => visibleWidth(line) <= width), narrow.join("\n"));
		cleanup();
	}

	// ── Status pills: fill tinted from each status's own foreground color ──────
	{
		const { rendered, cleanup } = await makeCase({
			statuses: {
				guard: "\x1b[38;2;255;255;0mguard: no sandbox\x1b[39m",
				ponytail: "\x1b[94m🐴 ponytail: FULL\x1b[39m",
				plain: "no color at all",
			},
		});
		const line = rendered.split("\n").at(-1)!;
		const guard = pillFill(rgbColor(255, 255, 0));
		test(
			"pill: truecolor status is filled with a tint of its own color",
			line.includes(`${guard.fg}\uE0B6\x1b[39m${guard.bg} \x1b[38;2;255;255;0mguard: no sandbox`),
			line,
		);
		test(
			"pill: the fill closes before the right cap",
			line.includes(`\x1b[49m${guard.fg}\uE0B4`),
			line,
		);
		const pony = pillFill(indexedColor(12));
		test(
			"pill: a 16-color status is tinted from its palette color",
			line.includes(`${pony.bg} \x1b[94m🐴 ponytail: FULL`),
			line,
		);
		test(
			"pill: the fill closes before the right cap of every pill",
			line.includes(`\x1b[49m${pony.fg}\uE0B4`) && line.includes(`\x1b[49m${guard.fg}\uE0B4`),
			line,
		);
		const plainAt = line.indexOf("no color at all");
		test(
			"pill: a status with no color of its own renders unchanged",
			plainAt > 0 && !line.slice(plainAt - 1, plainAt + 16).includes("\x1b"),
			line,
		);
		cleanup();
	}

	// ── Status pills: 256-color statuses and resets inside the text ────────────
	{
		const { rendered, cleanup } = await makeCase({
			statuses: {
				bold: "\x1b[1;38;2;255;255;0mguard: bold and colored\x1b[22;39m",
				cost: "\x1b[38;5;208m💸 pup not authenticated\x1b[0m \x1b[2m(dim)\x1b[0;1m \x1b[49m end\x1b[22m",
			},
		});
		const line = rendered.split("\n").at(-1)!;
		const cost = pillFill(indexedColor(208));
		test(
			"pill: a 256-color status is tinted from its palette color",
			line.includes(`${cost.bg} \x1b[38;5;208m💸 pup not authenticated`),
			line,
		);
		test(
			"pill: the fill is re-armed after full, compound, and background resets",
			line.includes(`\x1b[0m${cost.bg} \x1b[2m(dim)`)
				&& line.includes(`\x1b[0;1m${cost.bg} `)
				&& line.includes(`\x1b[49m${cost.bg} end`),
			line,
		);
		test(
			"pill: a color combined with another attribute in one sequence still tints",
			line.includes(`${pillFill(rgbColor(255, 255, 0)).bg} \x1b[1;38;2;255;255;0mguard: bold and colored`),
			line,
		);
		cleanup();
	}

	// ── Status pills: a truncated status line leaves no fill open ──────────────
	{
		const { footer, cleanup } = await makeCase({
			statuses: { guard: "\x1b[38;2;255;255;0mguard: no sandbox, long enough to be cut\x1b[39m" },
		});
		const line = footer.render(20).at(-1)!;
		const lastOpen = line.lastIndexOf("\x1b[48;2;");
		test(
			"pill: a cut pill closes its fill before the ellipsis",
			line.includes("...") && lastOpen !== -1 && /(\x1b\[49m|\x1b\[0m)/.test(line.slice(lastOpen)),
			line,
		);
		cleanup();
	}

	// ── Status pills: 256-color terminal depth ─────────────────────────────────
	// The held lightness also keeps the fill off black here, where a mix as deep
	// as the truecolor one would quantize to index 16 and hide the pill.
	{
		const { rendered, cleanup } = await makeCase({
			colorMode: "256color",
			statuses: { guard: "\x1b[38;5;226mguard: no sandbox\x1b[39m" },
		});
		const line = rendered.split("\n").at(-1)!;
		const fill = pillFill(indexedColor(226), "256color");
		test(
			"pill: at 256-color depth the fill is a real color, not black",
			line.includes(`${fill.bg} \x1b[38;5;226mguard: no sandbox`) && !line.includes("\x1b[48;5;16m"),
			line,
		);
		test(
			"pill: the caps use the same 256-color fill",
			line.includes(`${fill.fg}\uE0B6`) && line.includes(`${fill.fg}\uE0B4`),
			line,
		);
		cleanup();
	}

	// ── Status pills: a bright status color still gets a visible fill ─────────
	// Mixing a near-white status color toward black lands the fill on the terminal
	// background (#121212 against the #0f1217 this terminal reports), so the fill's
	// lightness is held at the token level instead of following the status color's.
	{
		const bright = rgbColor(222, 224, 225);
		const { rendered, cleanup } = await makeCase({
			statuses: { cost: "\x1b[38;2;222;224;225m$0.47 session\x1b[39m" },
		});
		const line = rendered.split("\n").at(-1)!;
		test(
			"pill: a bright status color gets a fill lifted off the background",
			line.includes(`${pillFill(bright).bg} \x1b[38;2;222;224;225m$0.47 session`),
			line,
		);
		test(
			"pill: the fill is not the plain mix, which would land on the background",
			!line.includes(backgroundAnsi(mixColors(bright, rgbColor(0, 0, 0), 0.8), "truecolor")),
			line,
		);
		cleanup();
	}

	// ── Status pills: caps count as one column, so the width math holds ────────
	{
		const { footer, cleanup } = await makeCase({
			statuses: { aaa: "\x1b[94mAAAA\x1b[39m", bbb: "\x1b[94mBBBB\x1b[39m" },
		});
		const statusLine = footer.render(200).at(-1)!;
		const exact = footer.render(visibleWidth(statusLine));
		test("pill: each cap is one column", visibleWidth("\uE0B6") === 1 && visibleWidth("\uE0B4") === 1);
		test(
			"pill: one pill per status",
			(statusLine.match(/\uE0B6/g) ?? []).length === 2 && (statusLine.match(/\uE0B4/g) ?? []).length === 2,
			statusLine,
		);
		test(
			"pill: a status line that exactly fits the width is not truncated",
			exact.at(-1) === statusLine,
			`${visibleWidth(statusLine)} | ${exact.at(-1)}`,
		);
		cleanup();
	}

	console.log(`\n  ${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
	console.log("All colored-footer tests passed.");
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
