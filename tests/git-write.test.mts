import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import gitReadExtension from "../extensions/git-read/index.ts";
import {
	buildGitWriteArgv,
	gitReadAdapter,
	gitWriteAdapter,
	normalizeGitWrite,
} from "../extensions/git-read/adapters.ts";
import { buildWriteEnv } from "../extensions/git-read/spawn.ts";
import guard from "../extensions/guard/index.ts";
import { structuredPromptTitle } from "../extensions/guard/prompt-flow.ts";

async function gitHarness(fn: (h: {
	cwd: string;
	home: string;
	ctx: any;
	answers: string[];
	handlers: Record<string, Function[]>;
	run: (tool: "git_read" | "git_write", params: unknown) => Promise<any>;
}) => Promise<void>) {
	const home = mkdtempSync(join(tmpdir(), "git-write-home-"));
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "git-write-work-")));
	const oldHome = process.env.HOME;
	const oldUserProfile = process.env.USERPROFILE;
	const oldGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
	process.env.HOME = home;
	if (process.platform === "win32") process.env.USERPROFILE = home;
	const globalCfg = join(home, ".gitconfig");
	writeFileSync(globalCfg, "[user]\n\tname = Test User\n\temail = test@example.com\n");
	process.env.GIT_CONFIG_GLOBAL = globalCfg;

	execFileSync("git", ["init", "-q", "-b", "main"], { cwd });

	const handlers: Record<string, Function[]> = {};
	const answers: string[] = [];
	const registered = new Map<string, any>();
	const bus = new Map<string, Function[]>();
	const api = {
		on(name: string, fn: Function) { (handlers[name] ??= []).push(fn); },
		registerTool(def: any) { registered.set(def.name, def); },
		registerCommand() {},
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
	gitReadExtension(api as any);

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
		const run = async (toolName: "git_read" | "git_write", params: unknown) => {
			try {
				return await registered.get(toolName).execute("id", params, undefined, undefined, ctx);
			} catch (err) {
				return { block: true, reason: String(err) };
			}
		};
		await fn({ cwd, home, ctx, answers, handlers, run });
	} finally {
		for (const shutdown of handlers.session_shutdown ?? []) await shutdown({}, ctx);
		if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
		if (oldUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldUserProfile;
		if (oldGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = oldGitConfigGlobal;
		rmSync(cwd, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
}

test("gitWriteAdapter and gitReadAdapter compute deterministic subjects and resolve cwd", () => {
	const cwd = resolve("/work/repo");
	const sub = resolve("/work/repo/sub");
	assert.deepEqual(gitReadAdapter({ subcommand: "status", cwd: "sub" }, cwd).effects, [
		{ kind: "local-read", path: sub, subject: `status:${sub}`, label: "git status" },
	]);
	assert.deepEqual(gitReadAdapter({ subcommand: "status", cwd: "~/other" }, cwd).effects, [
		{ kind: "local-read", path: join(homedir(), "other"), subject: `status:${join(homedir(), "other")}`, label: "git status" },
	]);

	assert.deepEqual(gitReadAdapter({ subcommand: "config", args: ["--global", "--list"] }, cwd).effects, [
		{ kind: "local-read", path: cwd, subject: `config:${cwd}`, label: "git config" },
		{ kind: "local-read", path: join(homedir(), ".gitconfig"), subject: `config:${join(homedir(), ".gitconfig")}`, label: "read global config" },
	]);

	assert.deepEqual(gitWriteAdapter({ action: "stage", all: true }, cwd).effects, [
		{ kind: "local-write-reversible", path: cwd, subject: `stage:${cwd}`, label: "stage" },
	]);
	assert.deepEqual(gitWriteAdapter({ action: "stage", paths: ["a.ts"] }, cwd).effects, [
		{ kind: "local-write-reversible", path: cwd, subject: `stage:${cwd}`, label: "stage" },
		{ kind: "local-write-reversible", path: resolve(cwd, "a.ts"), subject: `stage:${resolve(cwd, "a.ts")}`, label: "stage" },
	]);
	assert.deepEqual(gitWriteAdapter({ action: "commit", message: "m", amend: true }, cwd).effects, [
		{ kind: "local-write-destructive", path: cwd, subject: `commit-amend:${cwd}`, label: "amend" },
	]);
	assert.deepEqual(gitWriteAdapter({ action: "stash", operation: "drop" }, cwd).effects, [
		{ kind: "local-write-destructive", path: cwd, subject: `stash-drop:${cwd}`, label: "stash" },
	]);
	assert.deepEqual(gitWriteAdapter({ action: "restore", paths: ["a.ts"], staged: true }, cwd).effects, [
		{ kind: "local-write-destructive", path: cwd, subject: `restore-staged:${cwd}`, label: "update repository" },
		{ kind: "local-write-destructive", path: resolve(cwd, "a.ts"), subject: `restore-staged:${resolve(cwd, "a.ts")}`, label: "unstage" },
	]);
	assert.deepEqual(gitWriteAdapter({ action: "push", remote: "origin", ref: "main" }, cwd).effects, [
		{ kind: "local-write-reversible", path: cwd, subject: `push:${cwd}`, label: "update refs" },
		{ kind: "remote-write", subject: `push:${cwd}:origin:main`, label: "push main to origin", targets: ["origin", "main"] },
	]);
	assert.deepEqual(
		gitWriteAdapter({ action: "push", remote: "origin", ref: "main", forceWithLease: true }, cwd).effects,
		[
			{ kind: "local-write-reversible", path: cwd, subject: `push:${cwd}`, label: "update refs" },
			{ kind: "remote-write", subject: `push-force-with-lease:${cwd}:origin:main`, label: "force-push main to origin (with lease)", targets: ["origin", "main"] },
		],
	);
	const wt = resolve("/work/wt");
	assert.deepEqual(gitWriteAdapter({ action: "worktree_add", path: "../wt", branch: "feat" }, cwd).effects, [
		{ kind: "local-write-destructive", path: cwd, subject: `worktree_add:${cwd}`, label: "update repository" },
		{ kind: "local-write-destructive", path: wt, subject: `worktree_add:target:${wt}`, label: "create worktree" },
	]);
	assert.deepEqual(gitWriteAdapter({ action: "worktree_remove", path: "../wt" }, cwd).effects, [
		{ kind: "local-write-destructive", path: cwd, subject: `worktree_remove:${cwd}`, label: "update repository" },
		{ kind: "local-write-destructive", path: wt, subject: `worktree_remove:target:${wt}`, label: "remove worktree" },
	]);
	assert.deepEqual(gitWriteAdapter({ action: "worktree_remove", path: "../wt", force: true }, cwd).effects, [
		{ kind: "local-write-destructive", path: cwd, subject: `worktree_remove-force:${cwd}`, label: "update repository" },
		{ kind: "local-write-destructive", path: wt, subject: `worktree_remove-force:target:${wt}`, label: "remove worktree" },
	]);
	assert.deepEqual(
		gitWriteAdapter({ action: "branch", operation: "delete", branch: "old" }, cwd).effects,
		[{ kind: "local-write-destructive", path: cwd, subject: `branch-delete:${cwd}`, label: "delete branch" }],
	);
	assert.deepEqual(
		gitWriteAdapter({ action: "branch", operation: "delete", branch: "old", force: true }, cwd).effects,
		[{ kind: "local-write-destructive", path: cwd, subject: `branch-delete-force:${cwd}`, label: "delete branch" }],
	);
});

test("normalizeGitWrite rejects unsafe remotes, refs, branches, pathspecs, and invalid combinations", () => {
	const cwd = resolve("/work/repo");
	for (const remote of ["ext::sh -c x", "fd::3", "--upload-pack=x", "https://u@h/x"]) {
		assert.throws(() => normalizeGitWrite({ action: "push", remote, ref: "main" }, cwd));
	}
	for (const ref of ["-c", "+main", ":main"]) {
		assert.throws(() => normalizeGitWrite({ action: "push", remote: "origin", ref }, cwd));
	}
	assert.throws(() => normalizeGitWrite({ action: "switch", branch: "--exec-path=/x" }, cwd));
	for (const paths of [["../x"], [":(top)x"], ["-f"], ["/abs"]]) {
		assert.throws(() => normalizeGitWrite({ action: "stage", paths }, cwd));
	}
	assert.throws(() => normalizeGitWrite({ action: "stage", all: true, extra: 1 }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "stage" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "stage", all: true, paths: ["a"] }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "fetch", remote: "origin", all: true }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "pull", branch: "main" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "rebase", operation: "start" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "rebase", operation: "abort", upstream: "main" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "stash", operation: "push", stashRef: "stash@{0}" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "stash", operation: "pop", message: "x" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "switch", branch: "feat", startPoint: "main" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "branch", operation: "rename", branch: "a" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "branch", operation: "delete", branch: "a", startPoint: "HEAD" }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "branch", operation: "create", branch: "a", force: true }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "branch", operation: "rename", branch: "a", newName: "b", force: true }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "push" }, cwd), /push requires both 'remote' and 'ref'/);
	assert.throws(() => normalizeGitWrite({ action: "push", remote: "origin" }, cwd), /'ref' must be a non-empty string/);
	assert.throws(() => normalizeGitWrite({ action: "push", ref: "main" }, cwd), /'remote' must be a non-empty string/);
	assert.throws(() => normalizeGitWrite({ action: "push", remote: "origin", ref: "main", force: true }, cwd));
	assert.throws(() => normalizeGitWrite({ action: "worktree_remove", path: "../wt", force: "yes" }, cwd));
});

test("buildGitWriteArgv emits exact protocol-hardened argv for every action", () => {
	const cwd = resolve("/work/repo");
	const prefix = ["--no-pager", "-c", "protocol.ext.allow=never", "-c", "protocol.fd.allow=never"];
	const cases: Array<[unknown, string[]]> = [
		[{ action: "stage", paths: ["a.ts"] }, ["add", "--", "a.ts"]],
		[{ action: "stage", all: true }, ["add", "--all"]],
		[{ action: "commit", message: "msg", amend: true }, ["commit", "--message=msg", "--amend"]],
		[{ action: "push", remote: "origin", ref: "main", setUpstream: true, forceWithLease: true }, ["push", "--set-upstream", "--force-with-lease", "origin", "main"]],
		[{ action: "fetch", all: true, prune: true }, ["fetch", "--prune", "--all"]],
		[{ action: "pull", remote: "origin", branch: "main", rebase: true }, ["pull", "--rebase", "origin", "main"]],
		[{ action: "rebase", upstream: "origin/main", onto: "HEAD~1" }, ["rebase", "--onto", "HEAD~1", "origin/main"]],
		[{ action: "rebase", operation: "continue" }, ["rebase", "--continue"]],
		[{ action: "stash", operation: "push", includeUntracked: true, message: "wip" }, ["stash", "push", "--include-untracked", "--message=wip"]],
		[{ action: "stash", operation: "pop", stashRef: "stash@{0}" }, ["stash", "pop", "stash@{0}"]],
		[{ action: "restore", paths: ["a.ts"], staged: true, source: "HEAD" }, ["restore", "--staged", "--source=HEAD", "--", "a.ts"]],
		[{ action: "rm", paths: ["dir"], cached: true, recursive: true }, ["rm", "--cached", "-r", "--", "dir"]],
		[{ action: "switch", branch: "feat", create: true, startPoint: "main" }, ["switch", "--create", "feat", "main"]],
		[{ action: "branch", operation: "delete", branch: "old" }, ["branch", "--delete", "old"]],
		[{ action: "branch", operation: "delete", branch: "old", force: true }, ["branch", "-D", "old"]],
		[{ action: "branch", operation: "rename", branch: "a", newName: "b" }, ["branch", "--move", "a", "b"]],
		[{ action: "worktree_add", path: "../wt", branch: "feat", commitish: "HEAD" }, ["worktree", "add", "-b", "feat", resolve("/work/wt"), "HEAD"]],
		[{ action: "worktree_remove", path: "../wt" }, ["worktree", "remove", resolve("/work/wt")]],
		[{ action: "worktree_remove", path: "../wt", force: true }, ["worktree", "remove", "--force", resolve("/work/wt")]],
	];
	for (const [input, tail] of cases) {
		assert.deepEqual(buildGitWriteArgv(normalizeGitWrite(input, cwd)), [...prefix, ...tail]);
	}
});

test("buildWriteEnv strips dangerous vars, keeps global config, and disables prompts", () => {
	const old = {
		GIT_DIR: process.env.GIT_DIR,
		GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
		GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
		GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
	};
	process.env.GIT_DIR = "/bad";
	process.env.GIT_CONFIG_PARAMETERS = "bad=1";
	process.env.GIT_EXEC_PATH = "/bad/exec";
	process.env.GIT_CONFIG_GLOBAL = "/tmp/my-gitconfig";
	try {
		const env = buildWriteEnv();
		assert.equal(env.GIT_DIR, undefined);
		assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
		assert.equal(env.GIT_EXEC_PATH, undefined);
		assert.equal(env.GIT_CONFIG_GLOBAL, "/tmp/my-gitconfig");
		assert.equal(env.GIT_TERMINAL_PROMPT, "0");
		assert.equal(env.GIT_PAGER, "cat");
		assert.equal(env.GIT_EDITOR, "true");
		assert.equal(env.SSH_ASKPASS_REQUIRE, "never");
	} finally {
		for (const [k, v] of Object.entries(old)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});

test("git_write integration: stage, commit, headless deny, push, symlink escape, protected path, and git_read cwd", async () => {
	await gitHarness(async ({ cwd, answers, ctx, run }) => {
		writeFileSync(join(cwd, "a.txt"), "hello\n");

		const staged = await run("git_write", { action: "stage", paths: ["a.txt"] });
		assert.equal(staged.isError, undefined);

		const committed = await run("git_write", { action: "commit", message: "initial" });
		assert.equal(committed.isError, undefined);
		const author = execFileSync("git", ["log", "-1", "--format=%an"], { cwd, encoding: "utf8" }).trim();
		assert.equal(author, "Test User");

		// Headless deny on destructive local write (commit --amend)
		ctx.hasUI = false;
		const headless = await run("git_write", { action: "commit", message: "blocked", amend: true });
		assert.equal(headless.block, true);
		assert.match(headless.reason, /headless structured prompts deny/);
		ctx.hasUI = true;

		// Push to local bare remote
		const bare = mkdtempSync(join(tmpdir(), "git-write-bare-"));
		try {
			execFileSync("git", ["init", "--bare", "-q"], { cwd: bare });
			execFileSync("git", ["remote", "add", "origin", bare], { cwd });
			answers.push("Allow once");
			const pushed = await run("git_write", { action: "push", remote: "origin", ref: "HEAD:refs/heads/main" });
			assert.equal(pushed.isError, undefined);
			const remoteHead = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: bare, encoding: "utf8" }).trim();
			assert.ok(remoteHead.length === 40);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}

		// Symlink escape on worktree_add
		const outside = mkdtempSync(join(tmpdir(), "git-write-outside-"));
		try {
			symlinkSync(outside, join(cwd, "link"));
			answers.push("Allow once");
			const escaped = await run("git_write", { action: "worktree_add", path: "link/wt" });
			assert.equal(escaped.isError, true);
			assert.match(escaped.content[0].text, /resolves outside cwd and every write root/);
			assert.equal(existsSync(join(outside, "wt")), false);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}

		// Protected path on worktree_add (.git/wt)
		answers.push("Allow once");
		const protectedRes = await run("git_write", { action: "worktree_add", path: ".git/wt" });
		assert.equal(protectedRes.isError, true);
		assert.match(protectedRes.content[0].text, /resolves to a protected path/);

		// git_read with cwd in a subdirectory auto-allows with no prompt
		mkdirSync(join(cwd, "sub"), { recursive: true });
		writeFileSync(join(cwd, "sub", "b.txt"), "hi\n");
		assert.equal(answers.length, 0);
		const readSub = await run("git_read", { subcommand: "rev-parse", cwd: "sub", args: ["--show-prefix"] });
		assert.equal(readSub.isError, undefined);
		assert.equal(answers.length, 0);
		assert.equal(readSub.content[0].text.trim(), "sub/");

		// git_read config --list redacts credentialed URLs and drops credential.helper
		execFileSync("git", ["config", "--local", "credential.helper", "store"], { cwd });
		execFileSync("git", ["config", "--local", "remote.secret.url", "https://u:tok@example.com/r.git"], { cwd });
		const cfg = await run("git_read", { subcommand: "config", args: ["--list"] });
		assert.equal(cfg.isError, undefined);
		assert.ok(!cfg.content[0].text.includes("tok"));
		assert.ok(!cfg.content[0].text.includes("credential.helper"));
		assert.ok(cfg.content[0].text.includes("https://<redacted>@example.com/r.git"));

		// Protected path on restore/rm (AGENTS.md, .pi/guard.json) and masked path on stage (.env)
		writeFileSync(join(cwd, "AGENTS.md"), "rules\n");
		writeFileSync(join(cwd, ".env"), "SECRET=1\n");
		answers.push("Allow once");
		const restoreProtected = await run("git_write", { action: "restore", paths: ["AGENTS.md"] });
		assert.equal(restoreProtected.isError, true);
		assert.match(restoreProtected.content[0].text, /resolves to a protected path/);
		answers.push("Allow once");
		const rmProtected = await run("git_write", { action: "rm", paths: [".pi/guard.json"] });
		assert.equal(rmProtected.isError, true);
		assert.match(rmProtected.content[0].text, /resolves to a protected path/);
		answers.push("Allow once");
		const stageMasked = await run("git_write", { action: "stage", paths: [".env"] });
		assert.equal(stageMasked.isError, true);
		assert.match(stageMasked.content[0].text, /resolves to a secret-masked path/);

		// git_read config --global --show-scope --show-origin works and still drops blocked keys
		execFileSync("git", ["config", "--global", "credential.helper", "store"], { cwd });
		execFileSync("git", ["config", "--global", "http.extraHeader", "Authorization: secret"], { cwd });
		answers.push("Allow once");
		const globalGet = await run("git_read", { subcommand: "config", args: ["--global", "--get", "user.name"] });
		assert.equal(globalGet.isError, undefined);
		assert.equal(globalGet.content[0].text.trim(), "Test User");
		answers.push("Allow once");
		const globalList = await run("git_read", { subcommand: "config", args: ["--show-scope", "--show-origin", "--global", "--list"] });
		assert.equal(globalList.isError, undefined);
		assert.match(globalList.content[0].text, /^global\tfile:[^\n]+\tuser\.name=Test User/m);
		assert.ok(!/credential\.helper/i.test(globalList.content[0].text));
		assert.ok(!/extraheader/i.test(globalList.content[0].text));
	});
});

test("git adapters name each action for the approval dialog without leaking messages", () => {
	const cwd = resolve("/work/repo");
	const wt = resolve("/work/wt");
	const dialog = (input: Record<string, unknown>) => {
		const call = gitWriteAdapter(input, cwd);
		return [call.summary, call.showEffectRows !== true, call.directory];
	};
	assert.deepEqual(dialog({ action: "stage", all: true }), ["stage all changes", true, cwd]);
	assert.deepEqual(dialog({ action: "stage", paths: ["a.ts", "b.ts"] }), ["stage 2 paths", true, cwd]);
	assert.deepEqual(dialog({ action: "stage", paths: ["a.ts"] }), ["stage a.ts", true, cwd]);
	assert.deepEqual(dialog({ action: "commit", message: "secret message" }), ["commit staged changes", true, cwd]);
	assert.deepEqual(dialog({ action: "commit", message: "secret message", amend: true }), ["amend the last commit", true, cwd]);
	assert.deepEqual(dialog({ action: "push", remote: "origin", ref: "main" }), ["push main to origin", true, cwd]);
	assert.deepEqual(
		dialog({ action: "push", remote: "origin", ref: "main", forceWithLease: true, setUpstream: true }),
		["push main to origin, force with lease, set upstream", true, cwd],
	);
	assert.deepEqual(dialog({ action: "fetch", remote: "origin", prune: true }), ["fetch origin with prune", true, cwd]);
	assert.deepEqual(dialog({ action: "fetch", all: true }), ["fetch all remotes", true, cwd]);
	assert.deepEqual(dialog({ action: "fetch" }), ["fetch the default remote", true, cwd]);
	assert.deepEqual(dialog({ action: "pull", remote: "origin", branch: "main", rebase: true }), ["pull origin main (rebase)", true, cwd]);
	assert.deepEqual(dialog({ action: "pull" }), ["pull the upstream (fast-forward only)", true, cwd]);
	assert.deepEqual(dialog({ action: "rebase", upstream: "main" }), ["rebase onto main", true, cwd]);
	assert.deepEqual(dialog({ action: "rebase", upstream: "main", onto: "base" }), ["rebase onto base from main", true, cwd]);
	assert.deepEqual(dialog({ action: "rebase", operation: "continue" }), ["continue the rebase", true, cwd]);
	assert.deepEqual(dialog({ action: "stash", operation: "push", includeUntracked: true }), ["stash changes including untracked files", true, cwd]);
	assert.deepEqual(dialog({ action: "stash", operation: "pop", stashRef: "stash@{0}" }), ["pop stash@{0}", true, cwd]);
	assert.deepEqual(dialog({ action: "restore", paths: ["a.ts"], staged: true }), ["restore a.ts (staged)", true, cwd]);
	assert.deepEqual(dialog({ action: "restore", paths: ["a.ts"], source: "HEAD~1" }), ["restore a.ts from HEAD~1", true, cwd]);
	assert.deepEqual(dialog({ action: "restore", paths: ["a.ts", "b.ts"], staged: true }), ["restore 2 paths (staged)", true, cwd]);
	assert.deepEqual(dialog({ action: "rm", paths: ["a.ts"], cached: true }), ["remove a.ts (index only)", true, cwd]);
	assert.deepEqual(dialog({ action: "rm", paths: ["a.ts", "b.ts"], cached: true, recursive: true }), ["remove 2 paths (index only) recursively", true, cwd]);
	assert.deepEqual(dialog({ action: "switch", branch: "feat" }), ["switch to feat", true, cwd]);
	assert.deepEqual(dialog({ action: "switch", branch: "feat", create: true, startPoint: "main" }), ["create and switch to feat from main", true, cwd]);
	assert.deepEqual(dialog({ action: "branch", operation: "create", branch: "feat", startPoint: "main" }), ["create branch feat at main", true, cwd]);
	assert.deepEqual(dialog({ action: "branch", operation: "delete", branch: "old", force: true }), ["delete branch old (force)", true, cwd]);
	assert.deepEqual(dialog({ action: "branch", operation: "rename", branch: "a", newName: "b" }), ["rename branch a to b", true, cwd]);
	assert.deepEqual(dialog({ action: "worktree_add", path: "../wt", branch: "feat", commitish: "main" }), [`add worktree ${wt} on new branch feat at main`, false, cwd]);
	assert.deepEqual(dialog({ action: "worktree_remove", path: "../wt", force: true }), [`remove worktree ${wt} (force)`, true, cwd]);
	// The message never reaches the dialog, in any action.
	for (const input of [{ action: "commit", message: "leaked" }, { action: "stash", operation: "push", message: "leaked" }]) {
		assert.doesNotMatch(gitWriteAdapter(input, cwd).summary, /leaked/);
	}
	// git_read names its subcommand and sets directory.
	const read = gitReadAdapter({ subcommand: "log", cwd: "sub" }, cwd);
	assert.equal(read.summary, "git log");
	assert.equal(read.directory, join(cwd, "sub"));
	assert.equal(read.showEffectRows, undefined);
	const global = gitReadAdapter({ subcommand: "config", args: ["--global", "--list"] }, cwd);
	assert.equal(global.showEffectRows, undefined);
	assert.equal(global.directory, cwd);
	assert.deepEqual(global.effects.map((effect) => effect.label), ["git config", "read global config"]);

	// End-to-end structuredPromptTitle spot checks.
	assert.equal(
		structuredPromptTitle({ tool: "git_write", headline: "requires approval", call: gitWriteAdapter({ action: "stage", paths: ["a.ts"] }, cwd), cwd }),
		"Allow git_write?\n  stage a.ts",
	);
	assert.equal(
		structuredPromptTitle({ tool: "git_write", headline: "requires approval", call: gitWriteAdapter({ action: "stage", paths: ["a.ts", "b.ts"] }, cwd), cwd }),
		"Allow git_write?\n  stage 2 paths\n  stage a.ts\n  stage b.ts",
	);
	assert.equal(
		structuredPromptTitle({ tool: "git_write", headline: "requires approval", call: gitWriteAdapter({ action: "push", remote: "origin", ref: "main" }, cwd), cwd }),
		"Allow git_write?\n  push main to origin",
	);
	assert.equal(
		structuredPromptTitle({ tool: "git_write", headline: "requires approval", call: gitWriteAdapter({ action: "worktree_add", path: "../wt", branch: "feat" }, cwd), cwd }),
		`Allow git_write?\n  add worktree ${wt} on new branch feat\n  update repository . (destructive)\n  create worktree ${wt} (destructive)`,
	);
	assert.equal(
		structuredPromptTitle({ tool: "git_read", headline: "requires approval", call: read, cwd }),
		`Allow git_read?\n  git log\n\nDirectory: .${sep}sub`,
	);
});

test("top-level allow rule git_write(commit:*) authorizes commit in default without allowing commit-amend", async () => {
	await gitHarness(async ({ cwd, ctx, answers, handlers, run }) => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "guard.local.json"), JSON.stringify({ allow: ["git_write(commit:*)"] }));
		await handlers.session_start[0]({}, ctx);

		writeFileSync(join(cwd, "a.txt"), "hello\n");
		answers.push("Allow once");
		const staged = await run("git_write", { action: "stage", paths: ["a.txt"] });
		assert.equal(staged.isError, undefined);

		let prompted = 0;
		ctx.ui.select = async () => { prompted++; return "Allow once"; };
		const committed = await run("git_write", { action: "commit", message: "allowed by glob" });
		assert.equal(committed.isError, undefined);
		assert.equal(prompted, 0);

		const amended = await run("git_write", { action: "commit", message: "amend still prompts", amend: true });
		assert.equal(amended.isError, undefined);
		assert.equal(prompted, 1);
	});
});
