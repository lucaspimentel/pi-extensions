import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import execExtension from "../extensions/exec/index.ts";
import { execAdapter } from "../extensions/exec/adapters.ts";
import {
	checkEscapeHatch,
	DEFAULT_TIMEOUT_SEC,
	filterExecOutput,
	MAX_TIMEOUT_SEC,
	normalizeExecInput,
	normalizeExecutableName,
} from "../extensions/exec/validate.ts";
import { setSpawnOverride } from "../extensions/shared/bounded-spawn.ts";
import guard from "../extensions/guard/index.ts";
import { projectConfigPath } from "../extensions/guard/policy/config.ts";
import { formatExactToolRule, isExactStructuredRule } from "../extensions/guard/policy/rules.ts";
import { STRUCTURED_ADAPTERS } from "../extensions/guard/policy/structured.ts";
import { DEFAULT_MODES } from "../extensions/compact-tool-view/config.ts";
import { gistFor } from "../extensions/compact-tool-view/gist.ts";

initTheme("dark", false);

interface RegisteredTool {
	name: string;
	renderCall?: (args: unknown, theme: unknown, context: unknown) => { render(width: number): string[] };
	execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) => Promise<any>;
}

function fakeChild(result: { stdout?: string; stderr?: string; code?: number | null; signal?: NodeJS.Signals | null }) {
	const child = new EventEmitter() as any;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.pid = 12345;
	child.kill = () => true;
	queueMicrotask(() => {
		if (result.stdout) child.stdout.emit("data", Buffer.from(result.stdout, "utf8"));
		if (result.stderr) child.stderr.emit("data", Buffer.from(result.stderr, "utf8"));
		child.emit("close", result.code ?? 0, result.signal ?? null);
	});
	return child;
}

function registerExecTool(): RegisteredTool {
	let captured: RegisteredTool | undefined;
	execExtension({
		registerTool(tool: RegisteredTool) {
			if (tool.name === "exec") captured = tool;
		},
		events: { emit() {} },
	} as never);
	assert.ok(captured, "exec tool must be registered");
	return captured!;
}

async function withGuardHarness(
	fn: (h: {
		cwd: string;
		home: string;
		tool: RegisteredTool;
		ctx: any;
		answers: string[];
		inputAnswers: string[];
		setProfile: (profile: string, sandbox?: boolean) => Promise<void>;
	}) => Promise<void>,
) {
	const home = mkdtempSync(join(tmpdir(), "exec-guard-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "exec-guard-work-"));
	const oldHome = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	const oldSandbox = process.env.PI_GUARD_SANDBOX;
	const oldYolo = process.env.PI_YOLO;
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;
	delete process.env.PI_GUARD_SANDBOX;
	delete process.env.PI_YOLO;

	const handlers: Record<string, Function[]> = {};
	const answers: string[] = [];
	const inputAnswers: string[] = [];
	const bus = new Map<string, Function[]>();
	let tool: RegisteredTool | undefined;
	const commands = new Map<string, Function>();

	const api = {
		on(name: string, handler: Function) {
			(handlers[name] ??= []).push(handler);
		},
		registerTool(def: RegisteredTool) {
			if (def.name === "exec") tool = def;
		},
		registerCommand(name: string, command: any) {
			commands.set(name, command.handler);
		},
		registerShortcut() {},
		registerFlag() {},
		appendEntry() {},
		sendUserMessage() {},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		events: {
			on(name: string, handler: Function) {
				const list = bus.get(name) ?? [];
				list.push(handler);
				bus.set(name, list);
			},
			emit(name: string, data: unknown) {
				for (const handler of bus.get(name) ?? []) handler(data);
			},
		},
	};

	guard(api as any, STRUCTURED_ADAPTERS);
	execExtension(api as any);
	assert.ok(tool, "exec tool must be registered");

	const ctx: any = {
		cwd,
		hasUI: true,
		mode: "rpc",
		modelRegistry: { getAvailable: () => [], hasConfiguredAuth: () => false, find: () => undefined },
		ui: {
			notify() {},
			setStatus() {},
			theme: { fg: (_: string, s: string) => s, bold: (s: string) => s },
			select: async () => answers.shift(),
			input: async () => inputAnswers.shift(),
		},
	};

	const startSession = async () => {
		for (const h of handlers.session_start ?? []) {
			await h({}, ctx);
		}
	};

	await startSession();

	const setProfile = async (profile: string, sandbox = false) => {
		if (sandbox) process.env.PI_GUARD_SANDBOX = "1";
		else delete process.env.PI_GUARD_SANDBOX;
		await startSession();
		const guardCmd = commands.get("guard");
		assert.ok(guardCmd, "/guard command must be registered");
		await guardCmd!(`profile ${profile}`, ctx);
	};

	try {
		await fn({ cwd, home, tool: tool!, ctx, answers, inputAnswers, setProfile });
	} finally {
		setSpawnOverride(null);
		process.env.HOME = oldHome;
		if (process.platform === "win32") process.env.USERPROFILE = oldUserProfile;
		if (oldSandbox === undefined) delete process.env.PI_GUARD_SANDBOX;
		else process.env.PI_GUARD_SANDBOX = oldSandbox;
		if (oldYolo === undefined) delete process.env.PI_YOLO;
		else process.env.PI_YOLO = oldYolo;
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
}

test("normalizeExecutableName strips directories, casing, and Windows suffixes", () => {
	assert.equal(normalizeExecutableName("bash"), "bash");
	assert.equal(normalizeExecutableName("/usr/bin/BASH"), "bash");
	assert.equal(normalizeExecutableName("C:\\Windows\\System32\\cmd.EXE"), "cmd");
	assert.equal(normalizeExecutableName("C:\\Tools\\python3.12.exe"), "python3.12");
	assert.equal(normalizeExecutableName("scripts\\build.cmd"), "build");
	assert.equal(normalizeExecutableName("run.bat"), "run");
});

test("escape-hatch rejection blocks shells, wrappers, inline eval flags, and deno eval while allowing benign calls", () => {
	for (const shell of ["bash", "/bin/sh", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "pwsh.exe", "C:\\Windows\\System32\\powershell.exe", "cmd.exe", "busybox"]) {
		assert.throws(() => checkEscapeHatch(shell, ["-c", "echo hi"]), /use the bash tool/);
	}
	for (const wrapper of ["env", "/usr/bin/env", "eval", "exec", "xargs", "nohup"]) {
		assert.throws(() => checkEscapeHatch(wrapper, ["echo"]), /use the bash tool/);
	}

	// Node/Bun/Deno inline eval
	assert.throws(() => checkEscapeHatch("node", ["-e", "console.log(1)"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("node", ["-p", "1+1"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("node", ["--eval=1"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("node", ["--print", "1"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("bun", ["-pe", "1"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("deno", ["eval", "console.log(1)"]), /deno eval/);
	assert.throws(() => checkEscapeHatch("deno", ["--quiet", "eval", "1"]), /deno eval/);
	assert.throws(() => checkEscapeHatch("deno", ["--log-level", "info", "eval", "1"]), /deno eval/);
	assert.throws(() => checkEscapeHatch("node", ["-r", "dotenv/config", "-e", "1"]), /inline evaluation/);

	// Python (including versioned)
	assert.throws(() => checkEscapeHatch("python", ["-c", "print(1)"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("python3.12.exe", ["-cprint(1)"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("python3", ["-uc'import os'"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("python3", ["-W", "ignore", "-c", "print(1)"]), /inline evaluation/);

	// Ruby/Perl/PHP
	assert.throws(() => checkEscapeHatch("ruby", ["-e", "puts 1"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("ruby", ["-ne'puts 1'"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("perl", ["-ne", "print"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("perl", ["-ne'system(\"id\")'"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("perl", ["-E", "say 1"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("php", ["-r", "echo 1;"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("php", ["-nr'echo 1;'"]), /inline evaluation/);
	assert.throws(() => checkEscapeHatch("php", ["--run=echo 1;"]), /inline evaluation/);

	// Benign calls must succeed
	assert.doesNotThrow(() => checkEscapeHatch("node", ["--test", "tests/exec.test.mts"]));
	assert.doesNotThrow(() => checkEscapeHatch("node", ["script.js", "--", "-e", "not-eval"]));
	assert.doesNotThrow(() => checkEscapeHatch("node", ["script.js", "-e", "dev"]));
	assert.doesNotThrow(() => checkEscapeHatch("node", ["script.js", "-p", "3000"]));
	assert.doesNotThrow(() => checkEscapeHatch("python3", ["-Wonce", "-Xutf8", "script.py"]));
	assert.doesNotThrow(() => checkEscapeHatch("python3", ["script.py", "-c", "config.toml"]));
	assert.doesNotThrow(() => checkEscapeHatch("python3", ["-m", "pytest"]));
	assert.doesNotThrow(() => checkEscapeHatch("python3", ["-m", "unittest"]));
	assert.doesNotThrow(() => checkEscapeHatch("python3", ["-m", "mypy", "-c", "mypy.ini"]));
	assert.doesNotThrow(() => checkEscapeHatch("py", ["-um", "pytest"]));
	assert.doesNotThrow(() => checkEscapeHatch("ruby", ["script.rb", "-e", "production"]));
	assert.doesNotThrow(() => checkEscapeHatch("ruby", ["-E", "utf-8", "script.rb"]));
	assert.doesNotThrow(() => checkEscapeHatch("php", ["artisan", "serve", "-r"]));
	assert.doesNotThrow(() => checkEscapeHatch("deno", ["test", "--allow-read"]));
	assert.doesNotThrow(() => checkEscapeHatch("deno", ["run", "script.ts", "eval"]));
	assert.doesNotThrow(() => checkEscapeHatch("cargo", ["test", "--", "--nocapture"]));
});

test("normalizeExecInput rejects escape hatches, unknown keys, bad timeouts, and invalid regex before authorization", () => {
	assert.throws(() => normalizeExecInput({ command: "bash", args: ["-c", "ls"] }, "/work"), /use the bash tool/);
	assert.throws(() => normalizeExecInput({ command: "git", args: ["status"], extra: true }, "/work"), /unexpected parameter/);
	assert.throws(() => normalizeExecInput({ command: "git", timeout: 0 }, "/work"), /timeout/);
	assert.throws(() => normalizeExecInput({ command: "git", timeout: 0.5 }, "/work"), /timeout/);
	assert.throws(() => normalizeExecInput({ command: "git", timeout: MAX_TIMEOUT_SEC + 1 }, "/work"), /timeout/);
	assert.throws(() => normalizeExecInput({ command: "git", grep: "[unclosed" }, "/work"), /invalid 'grep' regex/);
	assert.throws(() => normalizeExecInput({ command: "git", unsetEnv: ["BAD=VAR"] }, "/work"), /invalid environment variable name/);

	const ok = normalizeExecInput({ command: "git", args: ["status"] }, "/work");
	assert.equal(ok.timeoutMs, DEFAULT_TIMEOUT_SEC * 1000);
	assert.equal(ok.cwd, resolve("/work"));
});

test("Guard-absent passthrough executes exec without Guard authorizer", async () => {
	const standalone = registerExecTool();
	const standaloneCwd = mkdtempSync(join(tmpdir(), "exec-standalone-"));
	setSpawnOverride((() => fakeChild({ stdout: "direct\n", code: 0 })) as any);
	try {
		const res = await standalone.execute("tc-pass", { command: "git", args: ["status"] }, undefined, undefined, { cwd: standaloneCwd });
		assert.equal(res.content[0].text, "direct\n");
	} finally {
		setSpawnOverride(null);
		rmSync(standaloneCwd, { recursive: true, force: true });
	}
});

test("unsetEnv removes listed variables and preserves others in spawned child", async () => {
	const tool = registerExecTool();
	const cwd = mkdtempSync(join(tmpdir(), "exec-env-"));
	let capturedEnv: Record<string, string | undefined> | undefined;
	process.env.PI_EXEC_TEST_REMOVE = "secret-val";
	process.env.PI_EXEC_TEST_KEEP = "keep-val";

	setSpawnOverride(((_cmd: string, _args: readonly string[], opts: any) => {
		capturedEnv = opts.env;
		return fakeChild({ stdout: "ok\n", code: 0 });
	}) as any);

	try {
		const res = await tool.execute(
			"tc-env",
			{ command: "git", args: ["status"], unsetEnv: ["PI_EXEC_TEST_REMOVE"] },
			undefined,
			undefined,
			{ cwd },
		);
		assert.equal(res.isError, undefined);
		assert.ok(capturedEnv);
		assert.equal("PI_EXEC_TEST_REMOVE" in capturedEnv!, false);
		assert.equal(capturedEnv!.PI_EXEC_TEST_KEEP, "keep-val");
	} finally {
		setSpawnOverride(null);
		delete process.env.PI_EXEC_TEST_REMOVE;
		delete process.env.PI_EXEC_TEST_KEEP;
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("escape-hatch rejection occurs before Guard authorization prompt", async () => {
	await withGuardHarness(async ({ tool, answers }) => {
		// If Guard prompted, answers is empty and headless/empty select would deny differently or prompt;
		// pre-authorization validation rejects before executeStructured is reached.
		let prompted = false;
		const res = await tool.execute("tc-1", { command: "bash", args: ["-c", "echo hi"] }, undefined, undefined, {
			cwd: "/work",
			hasUI: true,
			ui: {
				select: async () => {
					prompted = true;
					return "allow-once";
				},
			},
		});
		assert.equal(prompted, false);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /use the bash tool/);
		assert.equal(answers.length, 0);
	});
});

test("filterExecOutput handles grep, headLines, tailLines, combined, invalid regex, and UTF-8 safe byte cap", () => {
	const sample = "alpha\nbeta 1\nbeta 2\nbeta 3\ngamma";
	assert.deepEqual(filterExecOutput(sample, { grep: "^beta" }), { text: "beta 1\nbeta 2\nbeta 3", truncated: false });
	assert.deepEqual(filterExecOutput(sample, { headLines: 2 }), { text: "alpha\nbeta 1", truncated: false });
	assert.deepEqual(filterExecOutput(sample, { tailLines: 2 }), { text: "beta 3\ngamma", truncated: false });
	assert.deepEqual(filterExecOutput(sample, { grep: "^beta", headLines: 2, tailLines: 1 }), { text: "beta 2", truncated: false });
	assert.deepEqual(filterExecOutput("a\nb\nc\n", { tailLines: 1 }), { text: "c", truncated: false });
	assert.deepEqual(filterExecOutput("a\r\nb\r\nc\r\n", { tailLines: 1 }), { text: "c", truncated: false });
	assert.deepEqual(filterExecOutput("alpha\r\nbeta 1\r\ngamma\r\n", { grep: "^beta 1$" }), { text: "beta 1", truncated: false });
	assert.throws(() => filterExecOutput(sample, { grep: "(" }));

	// Multibyte UTF-8 truncation: "é" is 2 bytes; cap at 3 bytes must not emit replacement char
	const utf8 = filterExecOutput("aéé", { maxBytes: 2 });
	assert.equal(utf8.truncated, true);
	assert.equal(utf8.text, "a");
	assert.equal(utf8.text.includes("\uFFFD"), false);
});

test("Guard STRUCTURED_ADAPTERS enforces readonly, work solo/sandbox, yolo, out-of-roots cwd, and secret masks", async () => {
	await withGuardHarness(async ({ cwd, tool, ctx, answers, setProfile }) => {
		setSpawnOverride((() => fakeChild({ stdout: "ok\n", code: 0 })) as any);

		// 1. readonly denies
		await setProfile("readonly");
		await assert.rejects(
			() => tool.execute("tc-ro", { command: "git", args: ["status"] }, undefined, undefined, ctx),
			/exec denied in readonly/,
		);

		// 2. work (solo): prompts; allow-once succeeds
		await setProfile("work", false);
		answers.push("Allow once");
		const soloOk = await tool.execute("tc-solo", { command: "git", args: ["status"] }, undefined, undefined, ctx);
		assert.equal(soloOk.content[0].text, "ok\n");

		// 3. work (solo): save allow rule persists to project config and auto-allows subsequent calls
		const prevMode = ctx.mode;
		const prevCustom = ctx.ui.custom;
		const prevSetWorkingVisible = ctx.ui.setWorkingVisible;
		const prevOnTerminalInput = ctx.ui.onTerminalInput;
		const fakeTui = { terminal: { columns: 120, rows: 40 }, requestRender() {}, hasOverlay: () => false };
		const stages: any[] = [];
		ctx.mode = "tui";
		ctx.ui.setWorkingVisible = () => {};
		ctx.ui.onTerminalInput = () => () => {};
		ctx.ui.custom = (factory: any) => new Promise((resolve) => {
			const component = factory(fakeTui, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
			stages.push(component);
		});
		const savedPromise = tool.execute("tc-save", { command: "git", args: ["status"] }, undefined, undefined, ctx);
		for (let i = 0; i < 200 && stages.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
		for (let i = 0; i < 2; i++) stages[0].handleInput("\u001b[B");
		stages[0].handleInput("\r");
		for (let i = 0; i < 200 && stages.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		stages[1].handleInput("\r");
		const savedRes = await savedPromise;
		ctx.mode = prevMode;
		ctx.ui.custom = prevCustom;
		ctx.ui.setWorkingVisible = prevSetWorkingVisible;
		ctx.ui.onTerminalInput = prevOnTerminalInput;
		assert.equal(savedRes.content[0].text, "ok\n");
		const cfg = JSON.parse(readFileSync(projectConfigPath(cwd), "utf8"));
		assert.ok(Array.isArray(cfg.allow) && cfg.allow.includes("exec(git status)"));

		// Subsequent call in work solo is auto-allowed without prompt
		const autoRes = await tool.execute("tc-auto", { command: "git", args: ["status"] }, undefined, undefined, ctx);
		assert.equal(autoRes.content[0].text, "ok\n");

		// 4. Out-of-roots cwd still prompts even when exec(...) allow rule matches
		const outside = mkdtempSync(join(tmpdir(), "exec-outside-"));
		try {
			await assert.rejects(
				() => tool.execute("tc-out", { command: "git", args: ["status"], cwd: outside }, undefined, undefined, { ...ctx, hasUI: false }),
				/headless structured prompts deny/,
			);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}

		// 5. work (solo): Deny (steer) blocks, and configured deny rule blocks
		answers.push("Deny (steer)");
		await assert.rejects(
			() => tool.execute("tc-deny-save", { command: "cargo", args: ["build"] }, undefined, undefined, ctx),
			/structured call denied/,
		);
		writeFileSync(projectConfigPath(cwd), JSON.stringify({ allow: ["exec(git status)"], deny: ["exec(cargo build)"] }));
		await assert.rejects(
			() => tool.execute("tc-deny-hit", { command: "cargo", args: ["build"] }, undefined, undefined, ctx),
			/denied by rule/,
		);

		// 6. work [sandbox]: allows unruled in-root exec
		await setProfile("work", true);
		const sbRes = await tool.execute("tc-sb", { command: "npm", args: ["test"] }, undefined, undefined, ctx);
		assert.equal(sbRes.content[0].text, "ok\n");

		// 7. yolo: allows unruled exec, but secret-mask arg still hard-denies in ALL profiles including yolo
		await setProfile("yolo", false);
		const yoloRes = await tool.execute("tc-yolo", { command: "npm", args: ["test"] }, undefined, undefined, ctx);
		assert.equal(yoloRes.content[0].text, "ok\n");

		for (const profile of ["readonly", "work", "yolo"]) {
			await setProfile(profile, false);
			await assert.rejects(
				() => tool.execute("tc-secret", { command: "cat", args: [".env"] }, undefined, undefined, ctx),
				/secret mask/,
			);
		}
	});
});

test("execAdapter produces local-exec effect with normalized subject and cwd", () => {
	const repoCwd = resolve("/work/repo");
	const call = execAdapter({ command: "cargo", args: ["test", "--workspace"] }, repoCwd);
	assert.equal(call.summary, "cargo test --workspace");
	assert.equal(call.directory, repoCwd);
	assert.equal(call.summaryCoversEffects, true);
	assert.deepEqual(call.effects, [
		{
			kind: "local-exec",
			path: repoCwd,
			subject: "cargo test --workspace",
			label: "exec",
			args: ["cargo", "test", "--workspace"],
		},
	]);
});

test("exec renderCall and compact-tool-view gist format collapsed, expanded, and result states", () => {
	const tool = registerExecTool();
	const theme = {
		fg: (role: string, text: string): string => `<${role}>${text}</${role}>`,
		bold: (text: string): string => `**${text}**`,
	};

	const collapsed = tool.renderCall!({ command: "cargo", args: ["test", "foo bar"] }, theme, { expanded: false })
		.render(1000)
		.join("\n")
		.trimEnd();
	assert.equal(collapsed, '<toolTitle>**exec**</toolTitle> <accent>cargo</accent> <toolOutput>test "foo bar"</toolOutput>');

	const expanded = tool.renderCall!({ command: "cargo", args: ["test"], cwd: "/work" }, theme, { expanded: true })
		.render(1000)
		.join("\n")
		.trimEnd();
	assert.match(expanded, /<toolTitle>\*\*exec\*\*<\/toolTitle>/);
	assert.match(expanded, /command: cargo/);

	assert.equal(DEFAULT_MODES.exec, "gist");
	assert.deepEqual(gistFor("exec", { content: [{ type: "text", text: "a\nb\nc" }], details: { exitCode: 0, timedOut: false, truncated: false } }, {}), [{ text: "3 lines" }]);
	assert.deepEqual(gistFor("exec", { content: [{ type: "text", text: "a\nb" }], details: { exitCode: 0, timedOut: false, truncated: true } }, {}), [{ text: "2 lines, truncated" }]);
	assert.deepEqual(gistFor("exec", { content: [{ type: "text", text: "" }], details: { exitCode: 0, timedOut: false, truncated: false } }, {}), [{ text: "done (0 lines)" }]);
	assert.deepEqual(gistFor("exec", { content: [{ type: "text", text: "err" }], details: { exitCode: 2, timedOut: false, truncated: false }, isError: true }, {}), [{ text: "exit 2" }]);
	assert.deepEqual(gistFor("exec", { content: [{ type: "text", text: "exec: timed out" }], details: { exitCode: null, timedOut: true, truncated: false }, isError: true }, {}), [{ text: "timed out" }]);
});

test("isExactStructuredRule recognizes exact exec(...) rules including regex-wrapped subjects with *", () => {
	assert.equal(isExactStructuredRule("exec(git status)", ["git status"]), true);
	assert.equal(isExactStructuredRule(formatExactToolRule("exec", "echo a*b"), ["echo a*b"]), true);
	assert.equal(isExactStructuredRule("exec(git *)", ["git status"]), false);
	assert.equal(isExactStructuredRule("exec", ["git status"]), false);
});
