import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import fsExtension, { WC_MAX_BYTES } from "../extensions/fs/index.ts";
import { chmodMode, fsListAdapter, fsManageAdapter } from "../extensions/fs/adapters.ts";
import guard from "../extensions/guard/index.ts";

async function fsHarness(fn: (h: {
	cwd: string;
	home: string;
	ctx: any;
	answers: string[];
	commands: Map<string, Function>;
	handlers: Record<string, Function[]>;
	run: (tool: "fs_list" | "fs_manage", params: unknown) => Promise<any>;
	tool: (name: "fs_list" | "fs_manage") => any;
}) => Promise<void>) {
	const home = mkdtempSync(join(tmpdir(), "fs-tools-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "fs-tools-work-"));
	const oldHome = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;

	const handlers: Record<string, Function[]> = {};
	const answers: string[] = [];
	const commands = new Map<string, Function>();
	const registered = new Map<string, any>();
	const bus = new Map<string, Function[]>();
	const api = {
		on(name: string, fn: Function) { (handlers[name] ??= []).push(fn); },
		registerTool(def: any) { registered.set(def.name, def); },
		registerCommand(name: string, command: any) { commands.set(name, command.handler); },
		registerShortcut() {},
		registerFlag() {},
		appendEntry() {},
		sendUserMessage() {},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		events: {
			on(name: string, fn: Function) {
				const listeners = bus.get(name) ?? [];
				listeners.push(fn);
				bus.set(name, listeners);
			},
			emit(name: string, data: any) {
				for (const fn of bus.get(name) ?? []) fn(data);
			},
		},
	};
	guard(api as any);
	fsExtension(api as any);

	const ctx: any = {
		cwd,
		hasUI: true,
		mode: "rpc",
		modelRegistry: { getAvailable: () => [], hasConfiguredAuth: () => false, find: () => undefined },
		ui: {
			notify() {},
			setStatus() {},
			theme: { fg: (_: string, s: string) => s },
			select: async () => answers.shift(),
			input: async () => undefined,
		},
	};
	try {
		await handlers.session_start[0]({}, ctx);
		const run = async (toolName: "fs_list" | "fs_manage", params: unknown) => {
			try {
				return await registered.get(toolName).execute("id", params, undefined, undefined, ctx);
			} catch (err) {
				return { block: true, reason: String(err) };
			}
		};
		await fn({ cwd, home, ctx, answers, commands, handlers, run, tool: (n) => registered.get(n) });
	} finally {
		for (const shutdown of handlers.session_shutdown ?? []) await shutdown({}, ctx);
		if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
		if (oldUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldUserProfile;
		rmSync(cwd, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
}

test("fs adapters normalize paths, encode subjects, and reject invalid inputs", () => {
	const cwd = resolve("/work/repo");
	assert.deepEqual(fsListAdapter({ action: "ls" }, cwd).effects, [
		{ kind: "local-read", path: cwd, subject: `ls:${cwd}`, label: "list" },
	]);
	assert.deepEqual(fsListAdapter({ action: "stat", path: "src/../README.md" }, cwd).effects, [
		{ kind: "local-read", path: resolve(cwd, "README.md"), subject: `stat:${resolve(cwd, "README.md")}`, label: "stat" },
	]);
	assert.deepEqual(fsListAdapter({ action: "wc", path: "~/notes.txt" }, cwd).effects, [
		{ kind: "local-read", path: resolve(homedir(), "notes.txt"), subject: `wc:${resolve(homedir(), "notes.txt")}`, label: "count" },
	]);

	assert.deepEqual(fsManageAdapter({ action: "mkdir", path: "out" }, cwd).effects, [
		{ kind: "local-write", path: resolve(cwd, "out"), subject: `mkdir:${resolve(cwd, "out")}`, label: "create directory" },
	]);
	assert.deepEqual(fsManageAdapter({ action: "move", source: "a", destination: "b" }, cwd).effects, [
		{ kind: "local-write", path: resolve(cwd, "a"), subject: `move:source:${resolve(cwd, "a")}`, label: "move from" },
		{ kind: "local-write", path: resolve(cwd, "b"), subject: `move:destination:${resolve(cwd, "b")}`, label: "move to" },
	]);
	assert.deepEqual(fsManageAdapter({ action: "copy", source: "a", destination: "b", recursive: true }, cwd).effects, [
		{ kind: "local-read", path: resolve(cwd, "a"), subject: `copy:read:${resolve(cwd, "a")}`, label: "read" },
		{ kind: "local-write", path: resolve(cwd, "b"), subject: `copy:write:${resolve(cwd, "b")}`, label: "write" },
	]);
	assert.deepEqual(fsManageAdapter({ action: "remove", path: "a" }, cwd).effects, [
		{ kind: "local-write", path: resolve(cwd, "a"), subject: `remove:${resolve(cwd, "a")}`, label: "remove" },
	]);
	assert.deepEqual(fsManageAdapter({ action: "chmod", path: "a", mode: "755" }, cwd).effects, [
		{ kind: "local-write", path: resolve(cwd, "a"), subject: `chmod:${resolve(cwd, "a")}`, label: "chmod 0755" },
	]);
	assert.deepEqual(fsManageAdapter({ action: "ln", target: "a", link: "b" }, cwd).effects, [
		{ kind: "local-read", path: resolve(cwd, "a"), subject: `ln:read:${resolve(cwd, "a")}`, label: "link target" },
		{ kind: "local-write", path: resolve(cwd, "b"), subject: `ln:write:${resolve(cwd, "b")}`, label: "create link" },
	]);

	for (const bad of [
		{ action: "unknown" },
		{ action: "ls", extra: 1 },
		{ action: "stat" },
		{ action: "wc", path: "f", limit: 10 },
		{ action: "ls", limit: 0 },
		{ action: "ls", limit: 5001 },
	]) {
		assert.throws(() => fsListAdapter(bad, cwd));
	}

	for (const bad of [
		{ action: "unknown" },
		{ action: "mkdir", path: "a", extra: true },
		{ action: "move", source: "a" },
		{ action: "chmod", path: "a", mode: "4755" },
		{ action: "chmod", path: "a", mode: "abc" },
		{ action: "ln", target: "a" },
	]) {
		assert.throws(() => fsManageAdapter(bad, cwd));
	}
});

test("fs_list and fs_manage declare expected annotations", async () => {
	await fsHarness(async ({ tool }) => {
		assert.deepEqual(tool("fs_list").annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
		assert.deepEqual(tool("fs_manage").annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
	});
});

test("fs_list lists, omits masked entries, truncates, stats, counts wc, and enforces realpath safeguards", async () => {
	await fsHarness(async ({ cwd, run }) => {
		mkdirSync(join(cwd, "sub"));
		writeFileSync(join(cwd, "alpha.txt"), "one two\nthree\n");
		writeFileSync(join(cwd, ".env"), "SECRET=1\n");
		writeFileSync(join(cwd, "server.pem"), "KEY\n");

		const lsRes = await run("fs_list", { action: "ls" });
		assert.equal(lsRes.isError, undefined);
		const lsText = lsRes.content[0].text;
		assert.match(lsText, /alpha\.txt/);
		assert.match(lsText, /sub\//);
		assert.doesNotMatch(lsText, /\.env|server\.pem/);
		assert.match(lsText, /2 masked entries omitted/);

		const limited = await run("fs_list", { action: "ls", limit: 1 });
		assert.match(limited.content[0].text, /1 more entries; raise limit/);
		assert.equal(limited.details.truncated, true);

		const wcRes = await run("fs_list", { action: "wc", path: "alpha.txt" });
		assert.equal(wcRes.content[0].text, `2 3 14 ${join(cwd, "alpha.txt")}`);

		const wcDir = await run("fs_list", { action: "wc", path: "sub" });
		assert.equal(wcDir.isError, true);
		assert.match(wcDir.content[0].text, /not a regular file/);

		const big = join(cwd, "big.bin");
		writeFileSync(big, "");
		truncateSync(big, WC_MAX_BYTES + 1);
		const wcBig = await run("fs_list", { action: "wc", path: "big.bin" });
		assert.equal(wcBig.isError, true);
		assert.match(wcBig.content[0].text, /16 MiB wc cap/);

		const maskedStat = await run("fs_list", { action: "stat", path: ".env" });
		assert.equal(maskedStat.block, true);
		const maskedWc = await run("fs_list", { action: "wc", path: ".env" });
		assert.equal(maskedWc.block, true);

		if (process.platform !== "win32") {
			const outsideDir = mkdtempSync(join(tmpdir(), "fs-tools-outside-"));
			try {
				writeFileSync(join(outsideDir, "secret.txt"), "outside\n");
				symlinkSync(outsideDir, join(cwd, "escape-dir"));
				symlinkSync(join(cwd, ".env"), join(cwd, "env-link"));

				for (const params of [
					{ action: "ls", path: "escape-dir" },
					{ action: "stat", path: "escape-dir/secret.txt" },
					{ action: "wc", path: "escape-dir/secret.txt" },
				]) {
					const escaped = await run("fs_list", params);
					assert.equal(escaped.isError, true);
					assert.match(escaped.content[0].text, /resolves outside/);
				}

				for (const action of ["stat", "wc"] as const) {
					const maskedLink = await run("fs_list", { action, path: "env-link" });
					assert.equal(maskedLink.isError, true);
					assert.match(maskedLink.content[0].text, /secret-masked path/);
				}
			} finally {
				rmSync(outsideDir, { recursive: true, force: true });
			}
		}
	});
});

test("fs_manage enforces prompts, allow rules, and filesystem safeguards", async () => {
	await fsHarness(async ({ cwd, ctx, answers, commands, handlers, run }) => {
		ctx.hasUI = false;
		const headless = await run("fs_manage", { action: "mkdir", path: "blocked-dir" });
		assert.equal(headless.block, true);
		assert.equal(existsSync(join(cwd, "blocked-dir")), false);

		ctx.hasUI = true;
		answers.push("Allow once");
		const created = await run("fs_manage", { action: "mkdir", path: "created-dir" });
		assert.equal(created.isError, undefined);
		assert.equal(existsSync(join(cwd, "created-dir")), true);

		// allow-edits with a configured glob allow rule executes without prompting.
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({
			toolRules: { allow: [{ tool: "fs_manage", subject: `mkdir:${join(cwd, "*")}`, match: "glob" }] },
		}));
		await handlers.session_start[0]({}, ctx);
		await commands.get("guard")("profile allow-edits", ctx);
		ctx.ui.select = async () => { throw new Error("should not prompt"); };
		const ruleAllowed = await run("fs_manage", { action: "mkdir", path: "auto-dir" });
		assert.equal(ruleAllowed.isError, undefined);
		assert.equal(existsSync(join(cwd, "auto-dir")), true);

		// Restore interactive select for remaining once-approved operations.
		ctx.ui.select = async () => "Allow once";
		writeFileSync(join(cwd, "created-dir", "inner.txt"), "hello");
		const nonEmptyErr = await run("fs_manage", { action: "remove", path: "created-dir" });
		assert.equal(nonEmptyErr.isError, true);
		assert.match(nonEmptyErr.content[0].text, /directory not empty/);

		const removedRec = await run("fs_manage", { action: "remove", path: "created-dir", recursive: true });
		assert.equal(removedRec.isError, undefined);
		assert.equal(existsSync(join(cwd, "created-dir")), false);

		const cwdErr = await run("fs_manage", { action: "remove", path: cwd });
		assert.equal(cwdErr.isError, true);
		assert.match(cwdErr.content[0].text, /refusing to remove cwd/);

		mkdirSync(join(cwd, "with-git", "nested", ".git"), { recursive: true });
		const nestedGitErr = await run("fs_manage", { action: "remove", path: "with-git", recursive: true });
		assert.equal(nestedGitErr.isError, true);
		assert.match(nestedGitErr.content[0].text, /protected entry 'nested\/\.git'/);

		const copyNestedGitErr = await run("fs_manage", { action: "copy", source: "with-git", destination: "with-git-copy", recursive: true });
		assert.equal(copyNestedGitErr.isError, true);
		assert.match(copyNestedGitErr.content[0].text, /protected entry 'nested\/\.git'/);

		// Moving a file out of a read-only root is denied/prompted as local-write even with a destination allow rule.
		const roRoot = mkdtempSync(join(tmpdir(), "fs-tools-ro-root-"));
		try {
			writeFileSync(join(roRoot, "ro.txt"), "read-only");
			writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({
				readRoots: [roRoot],
				toolRules: { allow: [{ tool: "fs_manage", subject: `move:destination:${join(cwd, "*")}`, match: "glob" }] },
			}));
			await handlers.session_start[0]({}, ctx);
			await commands.get("guard")("profile allow-edits", ctx);
			ctx.hasUI = false;
			const moveRoHeadless = await run("fs_manage", { action: "move", source: join(roRoot, "ro.txt"), destination: "from-ro.txt" });
			assert.equal(moveRoHeadless.block, true);
			assert.equal(existsSync(join(roRoot, "ro.txt")), true);
			ctx.hasUI = true;
			let prompted = 0;
			ctx.ui.select = async () => { prompted++; return "Allow once"; };
			const moveRoAllowed = await run("fs_manage", { action: "move", source: join(roRoot, "ro.txt"), destination: "from-ro.txt" });
			assert.equal(prompted, 1);
			assert.equal(moveRoAllowed.isError, undefined);
			assert.equal(existsSync(join(roRoot, "ro.txt")), false);
			assert.equal(readFileSync(join(cwd, "from-ro.txt"), "utf8"), "read-only");
		} finally {
			rmSync(roRoot, { recursive: true, force: true });
		}

		writeFileSync(join(cwd, ".env"), "SECRET=1");
		const moveMasked = await run("fs_manage", { action: "move", source: ".env", destination: "stolen.txt" });
		assert.equal(moveMasked.isError, true);
		assert.match(moveMasked.content[0].text, /secret-masked path/);

		mkdirSync(join(cwd, ".git"));
		const moveGit = await run("fs_manage", { action: "move", source: ".git", destination: "git-backup" });
		assert.equal(moveGit.isError, true);
		assert.match(moveGit.content[0].text, /protected path/);

		writeFileSync(join(cwd, "src.txt"), "data");
		writeFileSync(join(cwd, "existing.txt"), "keep");
		const destExists = await run("fs_manage", { action: "move", source: "src.txt", destination: "existing.txt" });
		assert.equal(destExists.isError, true);
		assert.match(destExists.content[0].text, /destination exists/);

		const copied = await run("fs_manage", { action: "copy", source: "src.txt", destination: "copied.txt" });
		assert.equal(copied.isError, undefined);
		assert.equal(readFileSync(join(cwd, "copied.txt"), "utf8"), "data");

		mkdirSync(join(cwd, "dir-src"));
		const copyDirErr = await run("fs_manage", { action: "copy", source: "dir-src", destination: "dir-dst" });
		assert.equal(copyDirErr.isError, true);
		assert.match(copyDirErr.content[0].text, /recursive: true/);

		if (process.platform !== "win32") {
			chmodSync(join(cwd, "src.txt"), 0o644);
			const chmodRes = await run("fs_manage", { action: "chmod", path: "src.txt", mode: "755" });
			assert.equal(chmodRes.isError, undefined);
			assert.equal(statSync(join(cwd, "src.txt")).mode & 0o777, 0o755);

			const lnRes = await run("fs_manage", { action: "ln", target: "src.txt", link: "src-link" });
			assert.equal(lnRes.isError, undefined);
			assert.equal(lstatSync(join(cwd, "src-link")).isSymbolicLink(), true);
			assert.equal(readlinkSync(join(cwd, "src-link")), realpathSync(join(cwd, "src.txt")));

			const chmodLink = await run("fs_manage", { action: "chmod", path: "src-link", mode: "644" });
			assert.equal(chmodLink.isError, true);
			assert.match(chmodLink.content[0].text, /symbolic link/);

			const lnMasked = await run("fs_manage", { action: "ln", target: ".env", link: "env-ln" });
			assert.equal(lnMasked.block, true);

			const lnProtected = await run("fs_manage", { action: "ln", target: ".git", link: "git-ln" });
			assert.equal(lnProtected.isError, true);
			assert.match(lnProtected.content[0].text, /protected path/);

			const outsideDir = mkdtempSync(join(tmpdir(), "fs-tools-write-outside-"));
			try {
				symlinkSync(outsideDir, join(cwd, "escape-write"));
				const escapedMkdir = await run("fs_manage", { action: "mkdir", path: "escape-write/nested" });
				assert.equal(escapedMkdir.isError, true);
				assert.match(escapedMkdir.content[0].text, /resolves outside/);

				writeFileSync(join(outsideDir, "dangling-target"), "x");
				symlinkSync(join(outsideDir, "missing"), join(cwd, "escape-dangling"));
				const danglingStat = await run("fs_list", { action: "stat", path: "escape-dangling" });
				assert.equal(danglingStat.isError, undefined);

				symlinkSync(join(outsideDir, "missing"), join(cwd, "escape-write", "dangling"));
				const escapedDangling = await run("fs_list", { action: "stat", path: "escape-write/dangling" });
				assert.equal(escapedDangling.isError, true);
				assert.match(escapedDangling.content[0].text, /resolves outside/);
			} finally {
				rmSync(outsideDir, { recursive: true, force: true });
			}
		}
	});
});

test("fs adapters name each action for the approval dialog", () => {
	const cwd = resolve("/work/repo");
	const dialog = (call: { summary: string; summaryCoversEffects?: boolean }) => [call.summary, call.summaryCoversEffects === true];
	assert.deepEqual(dialog(fsListAdapter({ action: "ls" }, cwd)), ["list .", true]);
	assert.deepEqual(dialog(fsListAdapter({ action: "ls", path: "src" }, cwd)), [`list .${sep}src`, true]);
	assert.deepEqual(dialog(fsListAdapter({ action: "stat", path: "a" }, cwd)), [`stat .${sep}a`, true]);
	assert.deepEqual(dialog(fsListAdapter({ action: "wc", path: "a" }, cwd)), [`count lines, words, and bytes in .${sep}a`, true]);
	assert.deepEqual(dialog(fsManageAdapter({ action: "mkdir", path: "out" }, cwd)), [`create directory .${sep}out`, true]);
	assert.deepEqual(dialog(fsManageAdapter({ action: "mkdir", path: "out", recursive: true }, cwd)), [`create directory .${sep}out and missing parents`, true]);
	assert.deepEqual(dialog(fsManageAdapter({ action: "remove", path: "a" }, cwd)), [`remove .${sep}a`, true]);
	assert.deepEqual(dialog(fsManageAdapter({ action: "remove", path: "a", recursive: true }, cwd)), [`remove .${sep}a recursively`, true]);
	assert.deepEqual(dialog(fsManageAdapter({ action: "chmod", path: "a", mode: "755" }, cwd)), [`chmod 0755 .${sep}a`, true]);
	assert.deepEqual(fsManageAdapter({ action: "chmod", path: "a", mode: "755" }, cwd).effects[0].label, "chmod 0755");
	assert.equal(chmodMode(0o1777), "1777");
	assert.equal(chmodMode(0o5), "0005");
	// Two-effect actions never claim their summary covers the effects.
	assert.deepEqual(dialog(fsManageAdapter({ action: "move", source: "a", destination: "b" }, cwd)), [`move .${sep}a to .${sep}b`, false]);
	assert.deepEqual(dialog(fsManageAdapter({ action: "copy", source: "a", destination: "b", recursive: true }, cwd)), [`copy .${sep}a to .${sep}b recursively`, false]);
	assert.deepEqual(dialog(fsManageAdapter({ action: "ln", target: "a", link: "b" }, cwd)), [`link .${sep}b to .${sep}a`, false]);
	// A path outside the cwd and home is printed absolute.
	const outside = resolve("/elsewhere/x");
	assert.equal(fsManageAdapter({ action: "remove", path: outside }, cwd).summary, `remove ${outside}`);
});
