// Integration tests for Guard v2 built-in bash, read, and grep/ffgrep
// enforcement via tool_call / tool_result / before_agent_start hooks.
//
// Run: env -u PI_GUARD_INHERIT node --test tests/guard-builtin-bash-read.test.mts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import guard from "../extensions/guard/index.ts";
import { GUARD_GUIDELINES_SECTION, GUARD_STATE_SECTION } from "../extensions/guard/policy/mode-line.ts";
import type { Profile } from "../extensions/guard/policy/profiles.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";

initTheme("dark", false);

interface HarnessOptions {
	sandbox?: boolean;
	userConfig?: Record<string, unknown>;
	projectConfig?: Record<string, unknown>;
	hasUI?: boolean;
}

async function withGuardHarness(
	opts: HarnessOptions,
	fn: (h: {
		cwd: string;
		home: string;
		outsideDir: string;
		registeredTools: string[];
		setProfile: (profile: Profile) => Promise<void>;
		beforeAgentStart: () => Record<string, string>;
		callTool: (toolName: string, input: Record<string, unknown>, answers?: string[]) => Promise<any>;
		toolResult: (toolName: string, text: string) => any;
		promptCalls: () => number;
	}) => Promise<void>,
) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "guard-v2-home-")));
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "guard-v2-cwd-")));
	const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "guard-v2-out-")));

	if (opts.userConfig) {
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(join(home, ".pi", "agent", "guard.json"), JSON.stringify(opts.userConfig), "utf8");
	}
	if (opts.projectConfig) {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify(opts.projectConfig), "utf8");
	}

	const oldHome = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	const oldSandbox = process.env.PI_GUARD_SANDBOX;
	const oldYolo = process.env.PI_YOLO;
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;
	if (opts.sandbox) process.env.PI_GUARD_SANDBOX = "1";
	else delete process.env.PI_GUARD_SANDBOX;
	delete process.env.PI_YOLO;

	const handlers: Record<string, Function[]> = {};
	const registeredTools: string[] = [];
	const commands = new Map<string, Function>();
	const answers: string[] = [];
	let selectCount = 0;

	const api: any = {
		on(name: string, fnHandler: Function) {
			(handlers[name] ??= []).push(fnHandler);
		},
		registerTool(def: { name: string }) {
			registeredTools.push(def.name);
		},
		registerCommand(name: string, def: { handler: Function }) {
			commands.set(name, def.handler);
		},
		registerShortcut() {},
		registerFlag() {},
		appendEntry() {},
		sendUserMessage() {},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		events: {
			on() {},
			emit() {},
		},
	};

	guard(api);

	const ctx: any = {
		cwd,
		hasUI: opts.hasUI ?? true,
		mode: "rpc",
		sessionManager: {
			getBranch: () => [],
			getHeader: () => null,
			getEntries: () => [],
		},
		modelRegistry: { getAvailable: () => [], hasConfiguredAuth: () => false, find: () => undefined },
		ui: {
			notify() {},
			setStatus() {},
			theme: { fg: (_: string, s: string) => s, bold: (s: string) => s },
			select: async () => {
				selectCount++;
				return answers.shift();
			},
			input: async () => undefined,
			custom: async () => undefined,
		},
	};

	try {
		for (const fnHandler of handlers.session_start ?? []) {
			await fnHandler({}, ctx);
		}
		const setProfile = async (profile: Profile) => {
			const guardCmd = commands.get("guard");
			assert.ok(guardCmd, "guard command should be registered");
			await guardCmd(`profile ${profile}`, ctx);
		};
		const beforeAgentStart = () => {
			const sections: Record<string, string> = {};
			for (const fnHandler of handlers.before_agent_start ?? []) {
				fnHandler({ systemPromptOptions: { sections } }, ctx);
			}
			return sections;
		};
		let callCounter = 0;
		const callTool = async (toolName: string, input: Record<string, unknown>, nextAnswers: string[] = []) => {
			answers.length = 0;
			answers.push(...nextAnswers);
			const id = `call-${++callCounter}`;
			for (const fnHandler of handlers.tool_call ?? []) {
				const res = await fnHandler({ toolName, toolCallId: id, input }, ctx);
				if (res !== undefined) return res;
			}
			return undefined;
		};
		const toolResult = (toolName: string, text: string) => {
			for (const fnHandler of handlers.tool_result ?? []) {
				const res = fnHandler(
					{ toolName, toolCallId: "res-1", input: {}, content: [{ type: "text", text }], isError: false },
					ctx,
				);
				if (res !== undefined) return res;
			}
			return undefined;
		};

		await fn({
			cwd,
			home,
			outsideDir,
			registeredTools,
			setProfile,
			beforeAgentStart,
			callTool,
			toolResult,
			promptCalls: () => selectCount,
		});
	} finally {
		for (const fnHandler of handlers.session_shutdown ?? []) {
			await fnHandler({}, ctx);
		}
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		if (oldUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = oldUserProfile;
		if (oldSandbox === undefined) delete process.env.PI_GUARD_SANDBOX;
		else process.env.PI_GUARD_SANDBOX = oldSandbox;
		if (oldYolo === undefined) delete process.env.PI_YOLO;
		else process.env.PI_YOLO = oldYolo;
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
	}
}

test("Guard does not register bash, registers request_read_access, and injects guard_state + guard_guidelines", async () => {
	await withGuardHarness({}, async ({ registeredTools, beforeAgentStart }) => {
		assert.equal(registeredTools.includes("bash"), false, "Guard v2 must not register bash");
		assert.equal(registeredTools.includes("request_read_access"), true, "Guard v2 must register request_read_access");
		const sections = beforeAgentStart();
		assert.ok(typeof sections[GUARD_STATE_SECTION] === "string" && sections[GUARD_STATE_SECTION].length > 0);
		assert.ok(typeof sections[GUARD_GUIDELINES_SECTION] === "string" && sections[GUARD_GUIDELINES_SECTION].length > 0);
	});
});

test("built-in bash enforcement across readonly, work (solo), work [sandbox], and yolo", async () => {
	const config = { version: 2, deny: ["bash(echo *)"] };

	// Non-sandbox profiles: readonly, work (solo), yolo
	await withGuardHarness({ sandbox: false, userConfig: config }, async ({ cwd, setProfile, callTool, promptCalls }) => {
		writeFileSync(join(cwd, "README.md"), "hello\n", "utf8");
		writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");

		// readonly: read-only tier allowed, mutating denied, deny rule & secret-mask blocked
		await setProfile("readonly");
		assert.equal(await callTool("bash", { command: "ls -la" }), undefined);
		assert.equal(await callTool("bash", { command: "cat README.md" }), undefined);
		const roMutate = await callTool("bash", { command: "touch a.txt" });
		assert.equal(roMutate?.block, true);
		const roDeny = await callTool("bash", { command: "echo secret-token" });
		assert.equal(roDeny?.block, true);
		const roSecret = await callTool("bash", { command: "cat .env" });
		assert.equal(roSecret?.block, true);

		// work (solo): read-only tier allowed, mutating prompts, deny rule & secret-mask blocked
		await setProfile("work");
		assert.equal(await callTool("bash", { command: "ls -la" }), undefined);
		const promptsBefore = promptCalls();
		const workMutateDenied = await callTool("bash", { command: "touch a.txt" }, ["Deny"]);
		assert.equal(promptCalls(), promptsBefore + 1, "mutating bash in work solo should prompt");
		assert.equal(workMutateDenied?.block, true);
		const workMutateAllowed = await callTool("bash", { command: "touch a.txt" }, ["Allow once"]);
		assert.equal(workMutateAllowed, undefined);
		assert.equal((await callTool("bash", { command: "echo secret-token" }))?.block, true);
		assert.equal((await callTool("bash", { command: "cat .env" }))?.block, true);

		// yolo: mutating allowed without prompt, deny rule & secret-mask still blocked
		await setProfile("yolo");
		const yoloPromptsBefore = promptCalls();
		assert.equal(await callTool("bash", { command: "touch a.txt" }), undefined);
		assert.equal(promptCalls(), yoloPromptsBefore, "yolo should not prompt for mutating bash");
		assert.equal((await callTool("bash", { command: "echo secret-token" }))?.block, true);
		assert.equal((await callTool("bash", { command: "cat .env" }))?.block, true);
	});

	// work [sandbox]: mutating bash allowed without prompt, deny rule & secret-mask still blocked
	await withGuardHarness({ sandbox: true, userConfig: config }, async ({ cwd, setProfile, callTool, promptCalls }) => {
		writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");
		await setProfile("work");
		const promptsBefore = promptCalls();
		assert.equal(await callTool("bash", { command: "touch a.txt" }), undefined);
		assert.equal(promptCalls(), promptsBefore, "work [sandbox] should allow mutating bash without prompting");
		assert.equal((await callTool("bash", { command: "echo secret-token" }))?.block, true);
		assert.equal((await callTool("bash", { command: "cat .env" }))?.block, true);
	});
});

test("built-in read enforcement across readonly, work, work [sandbox], and yolo", async () => {
	const userConfig = { version: 2, secretMaskExceptions: [".env.custom"] };

	for (const sandbox of [false, true]) {
		await withGuardHarness({ sandbox, userConfig }, async ({ cwd, outsideDir, setProfile, callTool, promptCalls }) => {
			writeFileSync(join(cwd, "README.md"), "hello\n", "utf8");
			writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");
			writeFileSync(join(cwd, ".env.custom"), "PUBLIC=1\n", "utf8");
			writeFileSync(join(outsideDir, "note.txt"), "outside\n", "utf8");

			for (const profile of ["readonly", "work", "yolo"] as const) {
				await setProfile(profile);
				// In-root normal file allowed
				assert.equal(await callTool("read", { path: join(cwd, "README.md") }), undefined, `${profile} sandbox=${sandbox} in-root`);
				// Secret-masked path denied in ALL profiles including yolo
				const secretRes = await callTool("read", { path: join(cwd, ".env") });
				assert.equal(secretRes?.block, true, `${profile} sandbox=${sandbox} secret-masked`);
				// secretMaskExceptions honored
				assert.equal(await callTool("read", { path: join(cwd, ".env.custom") }), undefined, `${profile} sandbox=${sandbox} exception`);

				// Out-of-root: prompts in readonly & work, allowed in yolo
				const promptsBefore = promptCalls();
				if (profile === "yolo") {
					assert.equal(await callTool("read", { path: join(outsideDir, "note.txt") }), undefined, `yolo sandbox=${sandbox} out-of-root`);
					assert.equal(promptCalls(), promptsBefore);
				} else {
					const denied = await callTool("read", { path: join(outsideDir, "note.txt") }, ["Deny"]);
					assert.equal(promptCalls(), promptsBefore + 1, `${profile} sandbox=${sandbox} out-of-root should prompt`);
					assert.equal(denied?.block, true);
				}
			}
		});
	}
});

test("grep and ffgrep tool_result strips secret-masked files across all profiles", async () => {
	for (const sandbox of [false, true]) {
		await withGuardHarness({ sandbox }, async ({ setProfile, toolResult }) => {
			const grepOutput = [
				"src/index.ts:1: const ok = true;",
				".env:1: API_KEY=supersecret",
				"src/app.ts:2: export default ok;",
			].join("\n");
			const ffgrepOutput = [
				"src/index.ts",
				" 1: const ok = true;",
				"",
				".env",
				" 1: API_KEY=supersecret",
				"",
				"src/app.ts",
				" 2: export default ok;",
			].join("\n");

			for (const profile of ["readonly", "work", "yolo"] as const) {
				await setProfile(profile);
				for (const [toolName, rawOutput] of [["grep", grepOutput], ["ffgrep", ffgrepOutput]] as const) {
					const res = toolResult(toolName, rawOutput);
					assert.ok(res, `${toolName} in ${profile} sandbox=${sandbox} should return filtered result`);
					const text = res.content.map((c: any) => c.text).join("\n");
					assert.equal(text.includes("API_KEY=supersecret"), false, `${toolName} in ${profile} must strip .env match`);
					assert.equal(text.includes("const ok = true;"), true, `${toolName} in ${profile} must keep non-secret match`);
				}
			}
		});
	}
});

test("bash redirects to/from secret-masked files are hard-denied across all profiles and sandbox", async () => {
	for (const sandbox of [false, true]) {
		await withGuardHarness({ sandbox }, async ({ cwd, setProfile, callTool }) => {
			writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");
			for (const profile of ["readonly", "work", "yolo"] as const) {
				await setProfile(profile);
				assert.equal((await callTool("bash", { command: "cat < .env" }))?.block, true, `${profile} sandbox=${sandbox} input redirect`);
				assert.equal((await callTool("bash", { command: "echo x > .env" }))?.block, true, `${profile} sandbox=${sandbox} output redirect`);
			}
		});
	}
});

test("subshell, block, compound, and flag=value bash commands referencing masked files are hard-denied in work [sandbox] and yolo", async () => {
	const commands = ["(cat .env)", "{ cat .env; }", "ls && cat .env", "cat --file=.env"];
	for (const [sandbox, profile] of [[true, "work"], [false, "yolo"]] as const) {
		await withGuardHarness({ sandbox }, async ({ cwd, setProfile, callTool }) => {
			writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");
			await setProfile(profile);
			for (const command of commands) {
				const res = await callTool("bash", { command });
				assert.equal(res?.block, true, `${profile} sandbox=${sandbox} should hard-deny: ${command}`);
			}
		});
	}
});

test("powershell and pwsh enforcement via tool_call including Get-Content .env hard-denied in yolo", async () => {
	await withGuardHarness({ sandbox: false }, async ({ cwd, setProfile, callTool, promptCalls }) => {
		writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");
		for (const toolName of ["powershell", "pwsh"] as const) {
			await setProfile("readonly");
			assert.equal((await callTool(toolName, { command: "Get-ChildItem" }))?.block, true, `${toolName} denied in readonly`);

			await setProfile("work");
			const promptsBefore = promptCalls();
			const workDenied = await callTool(toolName, { command: "Get-ChildItem" }, ["Deny"]);
			assert.equal(promptCalls(), promptsBefore + 1, `${toolName} prompts in work solo`);
			assert.equal(workDenied?.block, true);
			assert.equal(await callTool(toolName, { command: "Get-ChildItem" }, ["Allow once"]), undefined);

			await setProfile("yolo");
			assert.equal(await callTool(toolName, { command: "Get-ChildItem" }), undefined, `${toolName} allowed in yolo`);
			assert.equal((await callTool(toolName, { command: "Get-Content .env" }))?.block, true, `${toolName} Get-Content .env hard-denied in yolo`);
		}
	});
});

test("read on symlink to .env is hard-denied even in yolo and symlink to out-of-root prompts in readonly/work", async () => {
	await withGuardHarness({ sandbox: false }, async ({ cwd, outsideDir, setProfile, callTool, promptCalls }) => {
		writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");
		writeFileSync(join(outsideDir, "secret-outside.txt"), "outside\n", "utf8");
		const envLink = join(cwd, "env-link.txt");
		const outLink = join(cwd, "outside-link.txt");
		symlinkSync(join(cwd, ".env"), envLink);
		symlinkSync(join(outsideDir, "secret-outside.txt"), outLink);

		for (const profile of ["readonly", "work", "yolo"] as const) {
			await setProfile(profile);
			const envRes = await callTool("read", { path: envLink });
			assert.equal(envRes?.block, true, `${profile} must hard-deny symlink to .env`);
		}

		for (const profile of ["readonly", "work"] as const) {
			await setProfile(profile);
			const promptsBefore = promptCalls();
			const outRes = await callTool("read", { path: outLink }, ["Deny"]);
			assert.equal(promptCalls(), promptsBefore + 1, `${profile} must prompt on symlink to out-of-root file`);
			assert.equal(outRes?.block, true);
		}
	});
});

test("tool_call fails closed before session_start and under invalid PI_GUARD_INHERIT", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "guard-v2-failclosed-")));
	const oldInherit = process.env.PI_GUARD_INHERIT;
	try {
		// 1. Before session_start
		delete process.env.PI_GUARD_INHERIT;
		const handlers1: Record<string, Function[]> = {};
		guard({
			on(name: string, fnHandler: Function) { (handlers1[name] ??= []).push(fnHandler); },
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			registerFlag() {},
			appendEntry() {},
			sendUserMessage() {},
			getCommands: () => [],
			getAllTools: () => [],
			getActiveTools: () => [],
			events: { on() {}, emit() {} },
		} as any);
		const ctx1: any = { cwd, hasUI: false, mode: "rpc", ui: { notify() {}, setStatus() {} } };
		for (const toolName of ["bash", "read", "write", "edit"]) {
			const res = await handlers1.tool_call[0]({ toolName, toolCallId: "pre-1", input: { command: "ls", path: "a.txt" } }, ctx1);
			assert.equal(res?.block, true, `${toolName} before session_start must fail closed`);
		}

		// 2. Under invalid PI_GUARD_INHERIT
		process.env.PI_GUARD_INHERIT = "{invalid-json";
		const handlers2: Record<string, Function[]> = {};
		guard({
			on(name: string, fnHandler: Function) { (handlers2[name] ??= []).push(fnHandler); },
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			registerFlag() {},
			appendEntry() {},
			sendUserMessage() {},
			getCommands: () => [],
			getAllTools: () => [],
			getActiveTools: () => [],
			events: { on() {}, emit() {} },
		} as any);
		for (const fnHandler of handlers2.session_start ?? []) await fnHandler({}, ctx1);
		for (const toolName of ["bash", "read", "write", "edit"]) {
			const res = await handlers2.tool_call[0]({ toolName, toolCallId: "inv-1", input: { command: "ls", path: "a.txt" } }, ctx1);
			assert.equal(res?.block, true, `${toolName} under invalid PI_GUARD_INHERIT must fail closed`);
		}
	} finally {
		if (oldInherit === undefined) delete process.env.PI_GUARD_INHERIT;
		else process.env.PI_GUARD_INHERIT = oldInherit;
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("write and edit with missing or empty path fail closed in readonly and prompt in work", async () => {
	for (const sandbox of [false, true]) {
		await withGuardHarness({ sandbox }, async ({ setProfile, callTool, promptCalls }) => {
			await setProfile("readonly");
			for (const toolName of ["write", "edit"] as const) {
				assert.equal((await callTool(toolName, { content: "hello" }))?.block, true, `${toolName} without path must be denied in readonly`);
				assert.equal((await callTool(toolName, { path: "", content: "hello" }))?.block, true, `${toolName} with empty path must be denied in readonly`);
			}

			await setProfile("work");
			for (const toolName of ["write", "edit"] as const) {
				for (const input of [{ content: "hello" }, { path: "", content: "hello" }, { path: "   ", content: "hello" }]) {
					const before = promptCalls();
					const res = await callTool(toolName, input, ["Deny"]);
					assert.equal(promptCalls(), before + 1, `${toolName} sandbox=${sandbox} missing/empty path must prompt in work`);
					assert.equal(res?.block, true);
				}
			}

			await setProfile("yolo");
			for (const toolName of ["write", "edit"] as const) {
				assert.equal(await callTool(toolName, { content: "hello" }), undefined, `${toolName} without path allowed in yolo`);
			}
		});
	}
});

test("write and edit on symlinks to protected, secret, or out-of-root targets prompt in work and work [sandbox]", async () => {
	for (const sandbox of [false, true]) {
		await withGuardHarness({ sandbox }, async ({ cwd, outsideDir, setProfile, callTool, promptCalls }) => {
			mkdirSync(join(cwd, ".git", "hooks"), { recursive: true });
			writeFileSync(join(cwd, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", "utf8");
			writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");
			writeFileSync(join(cwd, "AGENTS.md"), "# agents\n", "utf8");
			writeFileSync(join(outsideDir, "outside-write.txt"), "out\n", "utf8");

			const links = [
				{ name: "hook-link", target: join(cwd, ".git", "hooks", "pre-commit") },
				{ name: "env-link.txt", target: join(cwd, ".env") },
				{ name: "agents-link.md", target: join(cwd, "AGENTS.md") },
				{ name: "outside-link.txt", target: join(outsideDir, "outside-write.txt") },
				{ name: "broken-outside-link.txt", target: join(outsideDir, "nonexistent-dir", "new.txt") },
			];
			for (const { name, target } of links) {
				symlinkSync(target, join(cwd, name));
			}

			await setProfile("work");
			for (const { name } of links) {
				for (const toolName of ["write", "edit"] as const) {
					const before = promptCalls();
					const res = await callTool(toolName, { path: join(cwd, name), content: "pwned" }, ["Deny"]);
					assert.equal(promptCalls(), before + 1, `${toolName} sandbox=${sandbox} symlink ${name} must prompt in work`);
					assert.equal(res?.block, true, `${toolName} sandbox=${sandbox} symlink ${name} must block on Deny`);
				}
			}
		});
	}
});

test("globbed secret arguments in bash are hard-denied in work [sandbox] and yolo while jq bracket filters stay allowed", async () => {
	const secretGlobs = ["cat .env*", "head *.key", "grep foo *.pem", "cat id_rsa?", "cat .env.[a-z]"];
	const safeJq = ["jq '.items[]' data.json", "jq '.[0]' data.json", "jq -r '.[].key' data.json"];
	for (const [sandbox, profile] of [[true, "work"], [false, "yolo"]] as const) {
		await withGuardHarness({ sandbox }, async ({ cwd, setProfile, callTool }) => {
			writeFileSync(join(cwd, "data.json"), "{\"items\":[{\"key\":\"k\"}]}\n", "utf8");
			await setProfile(profile);
			for (const cmd of secretGlobs) {
				const res = await callTool("bash", { command: cmd });
				assert.equal(res?.block, true, `${profile} sandbox=${sandbox} must hard-deny '${cmd}'`);
			}
			for (const cmd of safeJq) {
				const res = await callTool("bash", { command: cmd });
				assert.equal(res, undefined, `${profile} sandbox=${sandbox} must allow '${cmd}'`);
			}
		});
	}
});
