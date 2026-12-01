/**
 * Opt-in Gondolin VM execution for guard's `bash` tool on Darwin arm64.
 *
 * One fresh VM per call:
 *   - Stages a bounded, filtered, read-only workspace snapshot under `/tmp/workspace`
 *   - Boots `krun` with virtio-net (`netEnabled: true`, disabling `libkrun` TSI)
 *     plus deny-all HTTP hooks, WebSockets disabled, synthetic DNS, `rootfs: { mode: "readonly" }`,
 *     minimal sanitized env, and native guest `/tmp` scratch
 *   - Registers teardown BEFORE staging starts; awaits `vm.close()` and
 *     verifies the runner host PID exited before returning on success,
 *     failure, cancellation, timeout, or policy preemption
 *   - Fails closed on any launch or teardown failure; never falls back to host
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import type { GondolinAssets } from "./gondolin-assets.ts";
import { formatStagingNotice, stageWorkspaceSnapshot, type StageOptions, type StagedSnapshot } from "./gondolin-stage.ts";
import { isWithin } from "./host-paths.ts";
import type { ExecutionContext } from "../runtime.ts";

export const GUEST_WORKSPACE_MOUNT = "/tmp/workspace";
const TEARDOWN_TIMEOUT_MS = 5_000;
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
	deps?: GondolinExecDeps;
}

function defaultIsPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

function defaultKillPid(pid: number, signal: NodeJS.Signals): void {
	if (!Number.isInteger(pid) || pid <= 0) return;
	try {
		process.kill(pid, signal);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
	}
}

async function waitForPidExit(
	pid: number | null,
	isAlive: (pid: number) => boolean,
	killPid: (pid: number, sig: NodeJS.Signals) => void,
	waitMs: number,
): Promise<void> {
	if (pid === null || !Number.isInteger(pid) || pid <= 0) return;
	if (!isAlive(pid)) return;
	const deadline = Date.now() + waitMs;
	let sentKill = false;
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
}): Promise<GondolinVmLike> {
	// Dynamic import keeps Linux and default macOS runs free of gondolin loading.
	const mod = await import("@earendil-works/gondolin");
	const provider = new mod.ReadonlyProvider(new mod.RealFSProvider(options.stagedDir));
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
	const { command, cwd, timeout, onData, ctx, assets, deps } = req;
	const stageFn = deps?.stage ?? stageWorkspaceSnapshot;
	const createVmFn = deps?.createVm ?? defaultCreateVm;
	const isPidAlive = deps?.isPidAlive ?? defaultIsPidAlive;
	const killPid = deps?.killPid ?? defaultKillPid;
	const teardownTimeoutMs = deps?.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS;
	const pidWaitMs = deps?.pidWaitMs ?? PID_EXIT_WAIT_MS;

	await ctx.revalidate();
	ctx.assertCurrent();

	const { relCwd, guestCwd } = resolveGuestCwd(ctx.policy.cwd, cwd);

	const stageAbort = new AbortController();
	let staged: StagedSnapshot | null = null;
	let vm: GondolinVmLike | null = null;
	let capturedHostPid: number | null = null;
	let stopRequested = false;
	let stagingPromise: Promise<StagedSnapshot> | null = null;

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
			try {
				await Promise.race([
					(async () => {
						if (stagingPromise) {
							try {
								const s = await stagingPromise;
								if (!staged) staged = s;
							} catch { /* staging aborted or failed */ }
						}
						if (vm) {
							const pid = vm.getHostPid() ?? capturedHostPid;
							try {
								await vm.close();
							} finally {
								await waitForPidExit(pid, isPidAlive, killPid, pidWaitMs);
							}
						}
						staged?.cleanup();
						staged = null;
					})(),
					new Promise<never>((_resolve, reject) => {
						deadline = setTimeout(() => reject(new Error("Gondolin VM teardown did not finish")), teardownTimeoutMs);
					}),
				]);
			} catch (err) {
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
			throw new Error(`guard: cwd (${cwd}) was omitted from the Gondolin snapshot (pruned or non-regular directory)`);
		}

		const notice = formatStagingNotice(staged.stats);
		if (notice) ctx.warnings.push(notice);

		const guestEnv = buildGuestEnv();
		vm = await createVmFn({ stagedDir: staged.stagedDir, assets, env: guestEnv });
		if (stopRequested || ctx.signal.aborted) throw new Error("aborted");

		ctx.assertCurrent();
		await Promise.race([vm.start(), teardownFailure]);
		capturedHostPid = vm.getHostPid();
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
