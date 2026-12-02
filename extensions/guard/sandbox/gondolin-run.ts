/**
 * Opt-in Gondolin VM execution for guard's `bash` tool on Darwin arm64.
 *
 * One fresh VM per call:
 *   - Stages a bounded, filtered workspace copy under `/tmp/workspace`, mounted
 *     writable (writes are discarded with the copy) or read-only per policy
 *   - Boots `krun` with virtio-net (`netEnabled: true`, disabling `libkrun` TSI)
 *     plus deny-all HTTP hooks, WebSockets disabled, synthetic DNS, `rootfs: { mode: "readonly" }`,
 *     minimal sanitized env, and native guest `/tmp` scratch
 *   - Registers teardown BEFORE staging starts; bounds `vm.close()` and
 *     verifies runner exit before returning on success, failure, cancellation,
 *     timeout, or policy preemption; timeout cleanup can add a PID wait
 *   - Fails closed on any launch or teardown failure; never falls back to host
 */

import { ChildProcess } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import type { GondolinAssets } from "./gondolin-assets.ts";
import { formatStagingNotice, stageWorkspaceSnapshot, type StageOptions, type StagedSnapshot } from "./gondolin-stage.ts";
import { isWithin } from "./host-paths.ts";
import type { ExecutionContext } from "../runtime.ts";

export const GUEST_WORKSPACE_MOUNT = "/tmp/workspace";
const TEARDOWN_TIMEOUT_MS = 5_000;

/**
 * How one call mounts the staged workspace copy: `overlay` is a writable copy
 * whose writes are discarded with it (the bwrap overlay semantics), `ro` is the
 * read-only snapshot. Any other value fails closed to `ro`.
 */
export type GondolinWorkspaceMode = "overlay" | "ro";

/** The provider surface this file needs, so a test can pass a fake module. */
export interface GondolinProviderModule {
	RealFSProvider: new (rootPath: string) => unknown;
	ReadonlyProvider: new (backend: unknown) => unknown;
}

/**
 * The mount provider for one call. Only an explicit `overlay` gets the writable
 * provider, so a missing or unexpected mode can never mount the copy writable.
 */
export function createGondolinWorkspaceProvider(mod: GondolinProviderModule, stagedDir: string, workspaceMode: GondolinWorkspaceMode): unknown {
	const base = new mod.RealFSProvider(stagedDir);
	return workspaceMode === "overlay" ? base : new mod.ReadonlyProvider(base);
}

const PID_POLL_INTERVAL_MS = 25;
const PID_EXIT_WAIT_MS = 2_000;
const MAX_STREAM_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface GondolinVmExecProcess extends PromiseLike<{ exitCode: number; signal?: number }> {}

export interface GondolinVmLike {
	start(): Promise<void>;
	close(): Promise<void>;
	getHostPid(): number | null;
	exec(command: string[], options?: Record<string, unknown>): GondolinVmExecProcess;
}

export interface GondolinExecDeps {
	stage?: (options: StageOptions) => Promise<StagedSnapshot>;
	createVm?: (options: {
		stagedDir: string;
		assets: GondolinAssets;
		env: Record<string, string>;
		workspaceMode: GondolinWorkspaceMode;
	}) => Promise<GondolinVmLike>;
	isPidAlive?: (pid: number) => boolean;
	killPid?: (pid: number, signal: NodeJS.Signals) => void;
	teardownTimeoutMs?: number;
	pidWaitMs?: number;
}

export interface GondolinExecRequest {
	command: string;
	cwd: string;
	timeout?: number;
	onData: (data: Buffer) => void;
	ctx: ExecutionContext;
	assets: GondolinAssets;
	/** Defaults to `ro`, so an omitted mode can never mount the copy writable. */
	workspaceMode?: GondolinWorkspaceMode;
	deps?: GondolinExecDeps;
}

function getRunnerChild(vm: GondolinVmLike): ChildProcess | null {
	// Gondolin 0.14.0 does not expose its runner handle publicly.
	const child = (vm as unknown as { server?: { controller?: { child?: unknown } } }).server?.controller?.child;
	return child instanceof ChildProcess ? child : null;
}

async function waitForPidExit(
	pid: number | null,
	isAlive: (pid: number) => boolean,
	killPid: (pid: number, sig: NodeJS.Signals) => void,
	waitMs: number,
	killImmediately = false,
): Promise<void> {
	if (pid === null || !Number.isInteger(pid) || pid <= 0) return;
	if (!isAlive(pid)) return;
	const deadline = Date.now() + waitMs;
	let sentKill = false;
	if (killImmediately) {
		sentKill = true;
		try { killPid(pid, "SIGKILL"); } catch { /* rechecked below */ }
	}
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, PID_POLL_INTERVAL_MS));
		if (!isAlive(pid)) return;
		if (!sentKill) {
			sentKill = true;
			try { killPid(pid, "SIGKILL"); } catch { /* rechecked below */ }
		}
	}
	if (isAlive(pid)) {
		throw new Error(`Gondolin runner PID ${pid} did not exit after vm.close()`);
	}
}

export function buildGondolinVmOptions(options: {
	assets: GondolinAssets;
	env: Record<string, string>;
	provider: unknown;
	httpHooks: unknown;
}) {
	// netEnabled: true attaches a virtio-net unixstream device so libkrun does
	// NOT enable its implicit TSI host-network passthrough, while the deny-all
	// hooks, disabled WebSockets, and synthetic DNS block all outbound traffic.
	return {
		sandbox: {
			vmm: "krun" as const,
			netEnabled: true,
			imagePath: options.assets.imageDir,
			krunRunnerPath: options.assets.runnerPath,
		},
		httpHooks: options.httpHooks,
		allowWebSockets: false,
		dns: { mode: "synthetic" as const },
		rootfs: { mode: "readonly" as const },
		vfs: {
			mounts: {
				[GUEST_WORKSPACE_MOUNT]: options.provider,
			},
		},
		env: options.env,
	};
}

async function defaultCreateVm(options: {
	stagedDir: string;
	assets: GondolinAssets;
	env: Record<string, string>;
	workspaceMode: GondolinWorkspaceMode;
}): Promise<GondolinVmLike> {
	// Dynamic import keeps Linux and default macOS runs free of gondolin loading.
	const mod = await import("@earendil-works/gondolin");
	const provider = createGondolinWorkspaceProvider(mod, options.stagedDir, options.workspaceMode);
	const { httpHooks } = mod.createHttpHooks({
		allowedHosts: [],
		isRequestAllowed: () => false,
		isIpAllowed: () => false,
	});
	const vmOptions = buildGondolinVmOptions({
		assets: options.assets,
		env: options.env,
		provider,
		httpHooks,
	});
	return new mod.VM(vmOptions as unknown as ConstructorParameters<typeof mod.VM>[0]) as unknown as GondolinVmLike;
}

export function buildGuestEnv(): Record<string, string> {
	return {
		PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		HOME: "/tmp",
		TMPDIR: "/tmp",
		LANG: "C.UTF-8",
		TERM: "dumb",
	};
}

export function resolveGuestCwd(workspace: string, cwd: string): { workspaceReal: string; relCwd: string; guestCwd: string } {
	const workspaceReal = realpathSync(workspace);
	const cwdReal = realpathSync(cwd);
	if (!isWithin(cwdReal, workspaceReal)) {
		throw new Error(`guard: cwd (${cwdReal}) is outside the workspace (${workspaceReal}); Gondolin snapshots only mount the workspace`);
	}
	const relCwd = path.relative(workspaceReal, cwdReal);
	const guestCwd = relCwd
		? path.posix.join(GUEST_WORKSPACE_MOUNT, ...relCwd.split(path.sep))
		: GUEST_WORKSPACE_MOUNT;
	return { workspaceReal, relCwd, guestCwd };
}

export async function executeGondolinBash(req: GondolinExecRequest): Promise<{ exitCode: number }> {
	const { command, cwd, timeout, onData, ctx, assets, deps, workspaceMode = "ro" } = req;
	const stageFn = deps?.stage ?? stageWorkspaceSnapshot;
	const createVmFn = deps?.createVm ?? defaultCreateVm;
	const teardownTimeoutMs = deps?.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS;
	const pidWaitMs = deps?.pidWaitMs ?? PID_EXIT_WAIT_MS;

	await ctx.revalidate();
	ctx.assertCurrent();

	const { relCwd, guestCwd } = resolveGuestCwd(ctx.policy.cwd, cwd);

	const stageAbort = new AbortController();
	let staged: StagedSnapshot | null = null;
	let vm: GondolinVmLike | null = null;
	let vmStarted = false;
	let capturedHostPid: number | null = null;
	let child: ChildProcess | null = null;
	let childExited = false;
	let childError: Error | undefined;
	const captureChild = (): ChildProcess | null => {
		if (child || !vm) return child;
		child = getRunnerChild(vm);
		if (child) {
			child.once("exit", () => { childExited = true; });
			child.on("error", (err) => { childError = err; });
		}
		return child;
	};
	let stopRequested = false;
	let stagingPromise: Promise<StagedSnapshot> | null = null;
	let vmCreationPromise: Promise<GondolinVmLike> | null = null;

	let rejectTeardown!: (error: unknown) => void;
	const teardownFailure = new Promise<never>((_resolve, reject) => { rejectTeardown = reject; });
	void teardownFailure.catch(() => {});

	let stopping: Promise<void> | undefined;
	const stop = (): Promise<void> => {
		if (stopping) return stopping;
		stopRequested = true;
		stageAbort.abort();
		stopping = (async () => {
			let deadline: ReturnType<typeof setTimeout> | undefined;
			let deadlineExpired = false;
			let pidCleanup: Promise<void> | undefined;
			const cleanPid = (pid: number | null, immediate = false) => {
				if (pidCleanup) return pidCleanup;
				if (pid === null) return vmStarted
					? Promise.reject(new Error("Gondolin started without a verifiable runner PID"))
					: Promise.resolve();
				if (deps?.isPidAlive && deps.killPid) {
					return pidCleanup = waitForPidExit(pid, deps.isPidAlive, deps.killPid, pidWaitMs, immediate);
				}
				if (!child || child.pid !== pid) return Promise.reject(new Error(`Gondolin runner PID ${pid} has no verifiable child handle`));
				const runner = child;
				return pidCleanup = waitForPidExit(pid,
					() => !childExited && runner.exitCode === null && runner.signalCode === null,
					(_pid, signal) => {
						try { runner.kill(signal); }
						catch (err) { childError = err instanceof Error ? err : new Error(String(err)); throw err; }
					}, pidWaitMs, immediate)
					.catch((err) => { throw childError ? new Error(`${String(err)}; child error: ${childError.message}`) : err; });
			};
			try {
				await Promise.race([
					(async () => {
						if (stagingPromise) {
							try {
								const s = await stagingPromise;
								if (!staged) staged = s;
							} catch { /* staging aborted or failed */ }
						}
						if (vmCreationPromise) {
							try { vm ??= await vmCreationPromise; } catch { /* creation failed */ }
						}
						if (vm) {
							const runner = captureChild();
							const pid = vm.getHostPid() ?? capturedHostPid ?? runner?.pid ?? null;
							if (deadlineExpired) {
								void vm.close().catch(() => {});
								await cleanPid(pid, true);
							} else {
								try {
									await vm.close();
								} finally {
									if (!deadlineExpired) await cleanPid(pid);
								}
							}
						}
						if (!deadlineExpired || !vm) {
							staged?.cleanup();
							staged = null;
						}
					})(),
					new Promise<never>((_resolve, reject) => {
						deadline = setTimeout(() => {
							deadlineExpired = true;
							reject(new Error("Gondolin VM teardown did not finish"));
						}, teardownTimeoutMs);
					}),
				]);
			} catch (err) {
				if (deadlineExpired && vm) {
					try {
						const runner = captureChild();
						await cleanPid(vm.getHostPid() ?? capturedHostPid ?? runner?.pid ?? null, true);
					} catch (pidErr) {
						err = new Error(`${String(err)}; runner cleanup: ${String(pidErr)}`);
					}
				}
				ctx.teardownFailed(err);
			} finally {
				if (deadline) clearTimeout(deadline);
			}
		})();
		void stopping.catch(rejectTeardown);
		return stopping;
	};

	ctx.setTeardown(stop);

	let timedOut = false;
	let outputOverflow = false;
	const timer = timeout === undefined ? undefined : setTimeout(() => { timedOut = true; void stop(); }, timeout * 1000);
	const onAbort = () => { void stop(); };
	ctx.signal.addEventListener("abort", onAbort, { once: true });
	if (ctx.signal.aborted) onAbort();

	try {
		ctx.assertCurrent();
		stagingPromise = stageFn({
			workspace: ctx.policy.cwd,
			runtimeDir: ctx.runtimeDir,
			pythonPath: assets.pythonPath,
			maskPatterns: ctx.policy.config.maskPatterns,
			maskExceptions: ctx.policy.config.maskExceptions,
			pruneNames: ctx.policy.config.discoveryPruneNames,
			signal: stageAbort.signal,
		});
		staged = await Promise.race([stagingPromise, teardownFailure]);
		if (stopRequested || ctx.signal.aborted) throw new Error("aborted");

		ctx.assertCurrent();

		const stagedCwd = relCwd ? path.join(staged.stagedDir, relCwd) : staged.stagedDir;
		if (!existsSync(stagedCwd) || !statSync(stagedCwd).isDirectory()) {
			throw new Error(`guard: cwd (${cwd}) was omitted from the Gondolin workspace copy (pruned or non-regular directory)`);
		}

		const notice = formatStagingNotice(staged.stats, workspaceMode);
		if (notice) ctx.warnings.push(notice);

		const guestEnv = buildGuestEnv();
		vmCreationPromise = createVmFn({ stagedDir: staged.stagedDir, assets, env: guestEnv, workspaceMode });
		vm = await Promise.race([vmCreationPromise, teardownFailure]);
		if (stopRequested || ctx.signal.aborted) throw new Error("aborted");

		ctx.assertCurrent();
		await Promise.race([vm.start(), teardownFailure]);
		vmStarted = true;
		capturedHostPid = vm.getHostPid();
		const runner = captureChild();
		if (!(deps?.isPidAlive && deps.killPid) && (!runner || !capturedHostPid || runner.pid !== capturedHostPid)) {
			throw new Error(`Gondolin runner PID ${capturedHostPid} has no verifiable child handle`);
		}
		if (stopRequested || ctx.signal.aborted) throw new Error("aborted");

		ctx.assertCurrent();

		let totalBytes = 0;
		const makeSink = () => new Writable({
			write(chunk, _encoding, cb) {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				totalBytes += buf.length;
				if (totalBytes > MAX_STREAM_OUTPUT_BYTES) {
					outputOverflow = true;
					void stop();
					cb();
					return;
				}
				onData(buf);
				cb();
			},
		});

		const proc = vm.exec(["/bin/bash", "-c", command], {
			cwd: guestCwd,
			env: guestEnv,
			stdout: makeSink(),
			stderr: makeSink(),
			signal: stageAbort.signal,
		});
		const execResult = await Promise.race([Promise.resolve(proc), teardownFailure]);

		// Always close the VM and verify runner exit before returning so any
		// background child spawned during a successful command cannot linger.
		await stop();

		if (ctx.signal.aborted) throw new Error("aborted");
		if (timedOut) throw new Error(`timeout:${timeout}`);
		if (outputOverflow) throw new Error(`Gondolin command output exceeded ${MAX_STREAM_OUTPUT_BYTES} bytes`);

		return { exitCode: execResult.exitCode ?? (execResult.signal ? 128 + execResult.signal : 1) };
	} catch (err) {
		await stop();
		if (ctx.signal.aborted) throw new Error("aborted");
		if (timedOut) throw new Error(`timeout:${timeout}`);
		throw err;
	} finally {
		if (timer) clearTimeout(timer);
		ctx.signal.removeEventListener("abort", onAbort);
	}
}
