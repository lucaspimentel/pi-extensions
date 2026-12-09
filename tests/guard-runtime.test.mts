import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { GuardRuntime } from "../extensions/guard/runtime.ts";
import { validateReadGrant } from "../extensions/guard/policy/read-grants.ts";
import { mergeConfig } from "../extensions/guard/policy/config.ts";
import type { PolicyState } from "../extensions/guard/policy/decision.ts";

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}
function setup(t: TestContext) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "guard-runtime-test-")));
	const policy: PolicyState = { cwd, config: mergeConfig({}, {}, cwd), profile: "default", interactive: true, inherited: false };
	const runtime = new GuardRuntime({ policy });
	t.after(async () => { await runtime.dispose().catch(() => {}); rmSync(cwd, { recursive: true, force: true }); });
	return { cwd, policy, runtime };
}
const allow = async () => true;

test("permission dialogs never hold the execution queue and stale tokens do not run", async (t) => {
	const { runtime, policy } = setup(t);
	const dialog = deferred<boolean>();
	let ran = false;
	const waiting = runtime.run(async () => dialog.promise, async () => { ran = true; });
	await runtime.run(allow, async () => {});
	await runtime.transition({ ...policy, profile: "research" });
	dialog.resolve(true);
	await assert.rejects(waiting, /expired|changed/);
	assert.equal(ran, false);
});


test("queued calls revalidate when policy changes", async (t) => {
	const { runtime, policy } = setup(t);
	const started = deferred();
	const finish = deferred();
	const active = runtime.run(allow, async () => { started.resolve(); await finish.promise; });
	await started.promise;
	let ran = false;
	const waiting = runtime.run(allow, async () => { ran = true; });
	const denial = assert.rejects(waiting, /transition|expired/);
	const transition = runtime.transition({ ...policy, profile: "research" });
	finish.resolve();
	await active;
	await transition;
	await denial;
	assert.equal(ran, false);
});


test("tightening waits for actual teardown before publishing", async (t) => {
	const { runtime, policy } = setup(t);
	const started = deferred();
	const stopped = deferred();
	const exit = deferred();
	let published = false;
	const active = runtime.run(allow, async (ctx) => {
		ctx.setTeardown(async () => { stopped.resolve(); await exit.promise; });
		started.resolve();
		await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
	});
	await started.promise;
	const transition = runtime.transition({ ...policy, profile: "research" }, () => { published = true; });
	await stopped.promise;
	assert.equal(published, false);
	assert.equal(runtime.policy.profile, "default");
	exit.resolve();
	await active;
	await transition;
	assert.equal(published, true);
	assert.equal(runtime.policy.profile, "research");
});


test("persistence waits for teardown and cancels without saving if a later transition supersedes approval", async (t) => {
	const { runtime, policy } = setup(t);
	const started = deferred();
	const stopped = deferred();
	const exited = deferred();
	const active = runtime.run(allow, async (ctx) => {
		ctx.setTeardown(async () => { stopped.resolve(); await exited.promise; });
		started.resolve();
		await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
	});
	await started.promise;
	let saved = false;
	const epoch = runtime.epoch;
	const saving = runtime.transition(policy, undefined, undefined, { preempt: true, expectedEpoch: epoch, beforeCommit: () => { saved = true; } });
	void saving.catch(() => {});
	await stopped.promise;
	assert.equal(saved, false);
	const research = runtime.transition({ ...policy, profile: "research" });
	exited.resolve();
	await active;
	await assert.rejects(saving, /approval expired/);
	await research;
	assert.equal(saved, false);
	assert.equal(runtime.policy.profile, "research");
});


test("host-rule tightening preempts active host execution", async (t) => {
	const { runtime, policy } = setup(t);
	const started = deferred();
	const stopped = deferred();
	const active = runtime.run(allow, async (ctx) => {
		ctx.setTeardown(async () => { stopped.resolve(); });
		started.resolve();
		await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
	});
	await started.promise;
	const tightened = runtime.transition({ ...policy, config: mergeConfig({ hostBash: { deny: ["HostBash(*)"] } }, {}, policy.cwd) });
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([stopped.promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("host execution was not preempted")), 200); })]);
	} finally { if (timer) clearTimeout(timer); }
	await active;
	await tightened;
});


test("known failed teardown is sticky and later transitions cannot override it", async (t) => {
	const { runtime, policy } = setup(t);
	const started = deferred();
	const active = runtime.run(allow, async (ctx) => {
		ctx.setTeardown(async () => { throw new Error("kill failed"); });
		started.resolve();
		await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
	});
	await started.promise;
	const rejectedActive = assert.rejects(active, /unresolved teardown/);
	await assert.rejects(runtime.transition({ ...policy, profile: "research" }), /unresolved teardown/);
	await rejectedActive;
	await assert.rejects(runtime.transition({ ...policy }), /unresolved teardown/);
	await assert.rejects(runtime.run(allow, async () => {}), /unresolved teardown/);
});


test("known kill failure rejects the transition even if execution never settles", async (t) => {
	const { runtime, policy } = setup(t);
	const started = deferred();
	void runtime.run(allow, async (ctx) => {
		ctx.setTeardown(async () => { throw new Error("cannot kill active process"); });
		started.resolve();
		await new Promise<void>(() => {});
	}).catch(() => {});
	await started.promise;
	await assert.rejects(runtime.transition({ ...policy, profile: "research" }), /unresolved teardown/);
	await assert.rejects(runtime.run(allow, async () => {}), /unresolved teardown/);
	assert.equal(runtime.policy.profile, "default");
});


test("read grants reject hard exclusions and their covering directories", (t) => {
	const { cwd } = setup(t);
	const home = join(cwd, "home");
	mkdirSync(join(home, ".ssh"), { recursive: true });
	const readable = join(cwd, "readable");
	mkdirSync(readable);
	assert.throws(() => validateReadGrant(home, "/different-workspace", home), /hard-excluded/);
	assert.throws(() => validateReadGrant(join(home, ".ssh"), "/different-workspace", home), /hard-excluded/);
	// A reserved location is refused end to end.
	if (process.platform !== "win32") assert.throws(() => validateReadGrant("/usr/share", "/different-workspace", home), /reserved sandbox mount/);
	const external = realpathSync(mkdtempSync(join(homedir(), ".guard-grant-test-")));
	t.after(() => rmSync(external, { recursive: true, force: true }));
	// Read grants use POSIX paths and are not supported on Windows.
	if (process.platform !== "win32") assert.equal(validateReadGrant(external, "/different-workspace", home), external);
});

// ── Command cancellation through final commit ────────────────────────────────
// The profile picker and migrate confirmation capture the initiating command
// operation's signal and recheck it inside the runtime queue through a
// command-only beforeCommit guard: cancellation that lands while teardown is
// pending must prevent the commit, without touching genuine failure paths.


// ── Command cancellation through final commit ────────────────────────────────
// The profile picker and migrate confirmation capture the initiating command
// operation's signal and recheck it inside the runtime queue through a
// command-only beforeCommit guard: cancellation that lands while teardown is
// pending must prevent the commit, without touching genuine failure paths.

test("a command cancellation guard runs after teardown and before policy assignment", async (t) => {
	const { runtime, policy } = setup(t);
	const started = deferred();
	const stopped = deferred();
	const exited = deferred();
	const active = runtime.run(allow, async (ctx) => {
		ctx.setTeardown(async () => { stopped.resolve(); await exited.promise; });
		started.resolve();
		await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
	});
	await started.promise;
	const owner = new AbortController();
	const cancelled = new Error("guard: command cancelled; nothing was changed.");
	let published = false;
	// Same shape guard's picker passes for picker-originated transitions:
	// expectedEpoch plus a command-only beforeCommit guard.
	const saving = runtime.transition({ ...policy, profile: "research" }, () => { published = true; }, undefined, {
		expectedEpoch: runtime.epoch,
		beforeCommit: () => { if (owner.signal.aborted) throw cancelled; },
	});
	void saving.catch(() => {});
	await stopped.promise;
	owner.abort();
	exited.resolve();
	await active;
	const failure = await saving.catch((err: unknown) => err);
	assert.equal(failure, cancelled, "the owner's cancellation marker surfaces only after teardown finished");
	assert.equal(published, false, "the commit callback never ran");
	assert.equal(runtime.policy.profile, "default", "policy was never assigned");
	// Started teardown finished; the runtime is usable and nothing was resurrected.
	await runtime.run(allow, async () => {});
	assert.equal(runtime.policy.profile, "default");
});

test("a teardown failure stays sticky even when the command owner is cancelled", async (t) => {
	const { runtime, policy } = setup(t);
	const started = deferred();
	const released = deferred();
	const active = runtime.run(allow, async (ctx) => {
		ctx.setTeardown(async () => { throw new Error("kill failed"); });
		started.resolve();
		await released.promise;
	}).catch(() => {});
	await started.promise;
	try {
		const owner = new AbortController();
		const cancelled = new Error("guard: command cancelled; nothing was changed.");
		const saving = runtime.transition({ ...policy, profile: "research" }, undefined, undefined, {
			expectedEpoch: runtime.epoch,
			beforeCommit: () => { if (owner.signal.aborted) throw cancelled; },
		});
		owner.abort();
		const failure = await saving.catch((err: unknown) => err);
		assert.notEqual(failure, cancelled, "cancellation must not swallow a genuine teardown failure");
		assert.match(String(failure), /unresolved teardown/, "the sticky teardown diagnostic is preserved");
		assert.equal(runtime.policy.profile, "default");
		} finally {
		released.resolve();
		await active;
	}
});

test("aborting the owner after a completed commit leaves the committed policy in place", async (t) => {
	const { runtime, policy } = setup(t);
	const owner = new AbortController();
	await runtime.transition({ ...policy, profile: "research" });
	owner.abort();
	assert.equal(runtime.policy.profile, "research", "the completed synchronous commit is not rolled back");
	// The runtime stays usable.
	await runtime.run(allow, async () => {});
});
