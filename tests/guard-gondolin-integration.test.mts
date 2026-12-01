// Opt-in live macOS arm64 Gondolin integration smoke test.
// Self-skips unless running on darwin/arm64 with PI_GUARD_GONDOLIN=1.
//
// Run: env -u PI_GUARD_INHERIT PI_GUARD_GONDOLIN=1 node --test tests/guard-gondolin-integration.test.mts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as http from "node:http";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

import { mergeConfig } from "../extensions/guard/policy/config.ts";
import type { PolicyState } from "../extensions/guard/policy/decision.ts";
import { GuardRuntime } from "../extensions/guard/runtime.ts";
import { detectSandboxMode, resetSandboxDetection } from "../extensions/guard/sandbox/detect.ts";
import { stageWorkspaceSnapshot } from "../extensions/guard/sandbox/gondolin-stage.ts";
import { createGuardShellOperations } from "../extensions/guard/tools/shell.ts";

const ENABLED = process.platform === "darwin" && process.arch === "arm64" && process.env.PI_GUARD_GONDOLIN === "1";

function makeTempDir(t: TestContext, prefix = "guard-gondolin-int-"): string {
	const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("Gondolin live macOS VM enforces read-only snapshot, secret omissions, no network, and clean teardown", { skip: ENABLED ? false : "requires darwin arm64 with PI_GUARD_GONDOLIN=1" }, async (t) => {
	resetSandboxDetection();
	const detStarted = Date.now();
	const detection = detectSandboxMode({ env: { ...process.env, PI_GUARD_GONDOLIN: "1" } });
	t.diagnostic(`detectSandboxMode took ${Date.now() - detStarted} ms`);
	assert.equal(detection.mode, "reduced", detection.diagnostics.join("; "));
	assert.equal(detection.backend, "gondolin");
	assert.ok(detection.gondolin);

	const base = makeTempDir(t);
	const ws = path.join(base, "ws");
	const outside = path.join(base, "outside");
	mkdirSync(ws);
	mkdirSync(outside);
	writeFileSync(path.join(outside, "outside.txt"), "OUTSIDE-SECRET");
	writeFileSync(path.join(ws, "hello.txt"), "hello-from-ws\n");
	writeFileSync(path.join(ws, "run.sh"), "#!/bin/sh\necho script-ran\n", { mode: 0o755 });
	writeFileSync(path.join(ws, ".env"), "SECRET_ENV=1");
	writeFileSync(path.join(ws, ".ENV"), "SECRET_UPPER=1");
	writeFileSync(path.join(ws, ".env.example"), "EXAMPLE=ok\n");
	mkdirSync(path.join(ws, "sub"));
	writeFileSync(path.join(ws, "sub", ".env.local"), "NESTED_SECRET=1");
	writeFileSync(path.join(ws, "sub", "cert.PEM"), "PEM_SECRET");
	mkdirSync(path.join(ws, ".git"));
	writeFileSync(path.join(ws, ".git", "config"), "git-secret");
	symlinkSync(path.join(outside, "outside.txt"), path.join(ws, "sym.txt"));
	linkSync(path.join(outside, "outside.txt"), path.join(ws, "hard.txt"));
	assert.equal(spawnSync("mkfifo", [path.join(ws, "pipe.fifo")]).status, 0);

	const policy: PolicyState = {
		profile: "default",
		config: mergeConfig({}, {}, ws),
		sandboxMode: detection.mode,
		sandboxBackend: detection.backend,
		cwd: ws,
		workspaceLocked: false,
		interactive: true,
		inherited: false,
	};
	const runtime = new GuardRuntime({ policy, detection, runtimeRoot: path.join(base, "rt") });
	t.after(async () => { await runtime.dispose().catch(() => {}); });

	const runCmd = async (command: string) => {
		const chunks: Buffer[] = [];
		const prevCanary = process.env.PI_TEST_HOST_CANARY;
		process.env.PI_TEST_HOST_CANARY = "canary-value-123";
		try {
			const res = await runtime.run(async () => true, (ctx) => runtime.sandboxBoundary(async () => {
				const ops = createGuardShellOperations(ctx, false);
				return await ops.exec(command, ws, { onData: (d) => chunks.push(d), timeout: 30 });
			}, ctx.warnings));
			return { exitCode: res.result.exitCode, output: Buffer.concat(chunks).toString("utf8"), warnings: res.warnings };
		} finally {
			if (prevCanary === undefined) delete process.env.PI_TEST_HOST_CANARY;
			else process.env.PI_TEST_HOST_CANARY = prevCanary;
		}
	};

	const hostHits: string[] = [];
	const srv = http.createServer((req, res) => {
		hostHits.push(req.url ?? "/");
		res.end("HOST_SECRET");
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => srv.close());
	const hostPort = (srv.address() as { port: number }).port;

	const probeScript = [
		"uname -sm",
		"pwd",
		"cat hello.txt",
		"cat .env.example",
		"./run.sh",
		"for p in .env .ENV sub/.env.local sub/cert.PEM .git sym.txt hard.txt pipe.fifo; do if [ -e \"$p\" ]; then echo \"LEAK:$p\"; fi; done",
		"touch new.txt 2>/dev/null && echo WROTE_WS || echo RO_WS",
		"echo gondolin-scratch-test > /tmp/gondolin-scratch-test && cat /tmp/gondolin-scratch-test",
		"echo \"CANARY:${PI_TEST_HOST_CANARY:-unset}\"",
		"node -e 'fetch(\"http://1.1.1.1\", { signal: AbortSignal.timeout(2000) }).then(r=>console.log(\"HTTP_\"+r.status),()=>console.log(\"HTTP_ERR\"))'",
		"node -e 'fetch(\"https://example.com\", { signal: AbortSignal.timeout(2000) }).then(r=>console.log(\"HTTPS_\"+r.status),()=>console.log(\"HTTPS_ERR\"))'",
		`node -e 'fetch("http://192.168.127.1:${hostPort}", { signal: AbortSignal.timeout(2000) }).then(r=>console.log("GW_"+r.status),()=>console.log("GW_ERR"))'`,
		"node -e 'import(\"node:dns/promises\").then(d=>d.lookup(\"example.com\")).then(r=>console.log(\"DNS:\"+r.address),e=>console.log(\"DNS_ERR:\"+e.code))'",
		"node -e 'import(\"node:net\").then(n=>new Promise(res=>{const s=n.connect(22,\"1.1.1.1\");let d=\"\";s.on(\"data\",c=>d+=c);s.on(\"error\",()=>{console.log(\"TCP22_BLOCKED\");res();});s.on(\"close\",()=>{console.log(\"TCP22_DATA:\"+d.length);res();});setTimeout(()=>{s.destroy();},400);}))'",
		"node -e 'import(\"node:dgram\").then(u=>new Promise(res=>{const s=u.createSocket(\"udp4\");s.on(\"message\",()=>console.log(\"UDP_LEAK\"));s.send(Buffer.from(\"hi\"),9999,\"1.1.1.1\");setTimeout(()=>{console.log(\"UDP_DONE\");s.close();res();},200);}))'",
		"sleep 30 >/dev/null 2>&1 &",
	].join("\n");

	const res = await runCmd(probeScript);
	assert.equal(res.exitCode, 0, res.output);
	assert.match(res.output, /Linux aarch64/);
	assert.match(res.output, /\/tmp\/workspace/);
	assert.match(res.output, /hello-from-ws/);
	assert.match(res.output, /EXAMPLE=ok/);
	assert.match(res.output, /script-ran/);
	assert.doesNotMatch(res.output, /LEAK:/);
	assert.doesNotMatch(res.output, /WROTE_WS/);
	assert.match(res.output, /RO_WS/);
	assert.match(res.output, /gondolin-scratch-test/);
	assert.match(res.output, /CANARY:unset/);
	assert.match(res.output, /HTTP_(403|ERR)/);
	assert.match(res.output, /HTTPS_(403|ERR)/);
	assert.match(res.output, /GW_(403|ERR)/);
	assert.match(res.output, /DNS:(192\.0\.2\.1|DNS_ERR)/);
	assert.match(res.output, /TCP22_(BLOCKED|DATA:0)/);
	assert.doesNotMatch(res.output, /UDP_LEAK/);
	assert.match(res.output, /UDP_DONE/);
	assert.equal(hostHits.length, 0, "host server must never be reached");
	assert.ok(res.warnings.some((w) => w.includes("omitted")));

	const nz = await runCmd("echo err-line >&2; exit 7");
	assert.equal(nz.exitCode, 7);
	assert.match(nz.output, /err-line/);

	// Live AbortSignal cancellation on a long-running command closes VM cleanly.
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 350);
	await assert.rejects(
		runtime.run(async () => true, (ctx) => runtime.sandboxBoundary(async () => {
			const ops = createGuardShellOperations(ctx, false);
			return await ops.exec("sleep 30", ws, { onData: () => {}, timeout: 30 });
		}, ctx.warnings), ac.signal),
		/aborted/,
	);
	assert.equal(runtime.teardownFailure, null);
});

test("Gondolin live measurement on current repository", { skip: ENABLED ? false : "requires darwin arm64 with PI_GUARD_GONDOLIN=1" }, async (t) => {
	resetSandboxDetection();
	const detection = detectSandboxMode({ env: { ...process.env, PI_GUARD_GONDOLIN: "1" } });
	assert.equal(detection.backend, "gondolin");
	assert.ok(detection.gondolin);

	const repoCwd = realpathSync(process.cwd());
	const base = makeTempDir(t, "guard-gondolin-repo-");
	const staged = await stageWorkspaceSnapshot({
		workspace: repoCwd,
		runtimeDir: base,
		pythonPath: detection.gondolin.pythonPath,
	});
	t.diagnostic(`repo staging: ${staged.stats.files_copied} files, ${(staged.stats.bytes_copied / (1024 * 1024)).toFixed(2)} MiB in ${staged.stats.duration_ms} ms`);
	staged.cleanup();

	const policy: PolicyState = {
		profile: "default",
		config: mergeConfig({}, {}, repoCwd),
		sandboxMode: detection.mode,
		sandboxBackend: detection.backend,
		cwd: repoCwd,
		workspaceLocked: false,
		interactive: true,
		inherited: false,
	};
	const runtime = new GuardRuntime({ policy, detection, runtimeRoot: path.join(base, "rt") });
	t.after(async () => { await runtime.dispose().catch(() => {}); });

	const started = Date.now();
	const chunks: Buffer[] = [];
	const res = await runtime.run(async () => true, (ctx) => runtime.sandboxBoundary(async () => {
		const ops = createGuardShellOperations(ctx, false);
		return await ops.exec("uname -sm && test -f package.json && echo repo-ok", repoCwd, { onData: (d) => chunks.push(d), timeout: 30 });
	}, ctx.warnings));
	const elapsed = Date.now() - started;
	t.diagnostic(`end-to-end repo Gondolin bash call took ${elapsed} ms`);
	assert.equal(res.result.exitCode, 0);
	assert.match(Buffer.concat(chunks).toString("utf8"), /repo-ok/);
});
