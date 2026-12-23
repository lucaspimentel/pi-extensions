// Registered-tool tests for the subagent extension (extensions/subagent/index.ts):
// agent discovery surfaced to the model (the per-request `subagent` description)
// and the no-spawn `subagent_list` tool.
//
// Fully hermetic: the fake pi API, the discovery isolation, and the spawn modes
// all come from ./subagent-harness.mts, which installs a throwing spawn override
// at import so any accidental child dispatch fails the test loudly. The
// recording mode there is what future panel tests use to assert child argv.
//
// Run: node --test tests/subagent-tool.test.mts
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { test } from "node:test";

import {
	getFailureEvidence,
	getFailureSummary,
	isBunVirtualScript,
	setAgentListCwd,
	setBootstrapPathOverride,
	truncateModelOutput,
} from "../extensions/subagent/index.ts";
import { setDiagnosticSink } from "../extensions/subagent/agents.ts";
import { SUBAGENT_SNAPSHOT_REQUEST } from "../extensions/guard/policy/handshake.ts";
import { INHERIT_ENV } from "../extensions/guard/policy/inheritance.ts";
import {
	cleanupHarness,
	installControlledSpawn,
	installRecordingSpawn,
	makeHarness,
	runList,
	runSubagent,
	spawnCount,
	toolCtx,
	waitFor,
	withIsolatedAgents,
	writeAgent,
	type CapturedSpawn,
	type Harness,
	type TestCtx,
} from "./subagent-harness.mts";

// The fixed panel child timeout and the SIGTERM-to-SIGKILL grace period, spelled
// out so these tests assert the settled values rather than importing them.
const TEN_MINUTES_MS = 10 * 60 * 1000;
const KILL_GRACE_MS = 5 * 1000;

const BUNDLED = ["judge", "judge-review", "panelist", "planner", "researcher", "reviewer", "scout", "worker"];
const DISPATCHABLE = BUNDLED.filter((name) => name !== "judge" && name !== "judge-review");
const BASE_OPENING = "Delegate tasks to specialized subagents with isolated context.";

function assertSortedAppearance(text: string, names: string[]): void {
	let last = -1;
	for (const name of names) {
		const idx = text.indexOf(name);
		assert.ok(idx > last, `${name} must appear after the previous name in sorted order`);
		last = idx;
	}
}

/** Reads a prompt template shipped by this extension, by file name. */
function readPromptTemplate(name: string): string {
	return fs.readFileSync(new URL(`../extensions/subagent/prompts/${name}`, import.meta.url), "utf8");
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test("both tools are registered with the intended declarations", () => {
	const h = makeHarness();
	const subagent = h.tools.get("subagent");
	const list = h.tools.get("subagent_list");
	assert.ok(subagent, "subagent registered");
	assert.ok(list, "subagent_list registered");
	assert.equal(list.outputSchema === undefined, false, "subagent_list declares an outputSchema");
	// The spawn tool must not declare outputSchema: codemode would then resolve
	// nested single/parallel/chain calls to structuredContent (which they never
	// return), changing their return contract.
	assert.equal("outputSchema" in subagent, false, "subagent declares no outputSchema");
	assert.equal(list.annotations?.readOnlyHint, true, "subagent_list is read-only");
	assert.equal(typeof list.prepareLoadout, "undefined", "subagent_list rewrites no loadout");
});

test("subagent_list lists the bundled agents sorted, with schema-shaped structuredContent", async () => {
	await withIsolatedAgents(
		async (cwd) => {
			const h = makeHarness();
			const result = await runList(h, cwd);
			const text = result.content.map((c) => c.text).join("\n");
			assertSortedAppearance(text, BUNDLED.map((name) => `${name} (bundled)`));
			for (const name of BUNDLED) assert.ok(text.includes(name), `text lists ${name}`);

			const sc = result.structuredContent;
			assert.ok(sc, "structuredContent present");
			assert.equal(sc.agentScope, "user");
			assert.equal(sc.projectAgentsDir, null, "no project agents dir");
			assert.equal(sc.agents.length, BUNDLED.length, "all bundled agents");
			for (const agent of sc.agents) {
				assert.equal(typeof agent.name, "string");
				assert.equal(agent.source, "bundled");
				assert.equal(typeof agent.description, "string");
				assert.ok(agent.model === null || typeof agent.model === "string");
				assert.ok(Array.isArray(agent.tools));
			}
			assert.equal(spawnCount, 0, "no spawn");
			assert.equal(h.emitted.includes("guard:subagent-snapshot-request"), false, "no guard snapshot request");
		},
		{ project: false },
	);
});

test("user agents override bundled agents by name and are reported as user", async () => {
	await withIsolatedAgents(
		async (cwd, agentDir) => {
			const agentsDir = path.join(agentDir, "agents");
			writeAgent(agentsDir, "userbot", "A user-provided agent.");
			writeAgent(agentsDir, "scout", "A user override of scout.");
			const h = makeHarness();
			const result = await runList(h, cwd);
			const sc = result.structuredContent;
			assert.ok(sc, "structuredContent present");
			const userbot = sc.agents.find((a) => a.name === "userbot");
			assert.ok(userbot, "userbot discovered");
			assert.equal(userbot.source, "user");
			const scouts = sc.agents.filter((a) => a.name === "scout");
			assert.equal(scouts.length, 1, "exactly one scout");
			assert.equal(scouts[0].source, "user", "user scout overrides the bundled one");
		},
		{ project: false },
	);
});

test("malformed user YAML does not block project listing, dispatch, or user-scope judging", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		const userDir = path.join(agentDir, "agents");
		fs.mkdirSync(userDir, { recursive: true });
		fs.writeFileSync(path.join(userDir, "broken.md"), '---\nname: [SECRET_TEST_TOKEN\n---\n');
		declaredAgent(path.join(cwd, ".pi", "agents"), "localbot", "read");
		declaredAgent(userDir, "custom-judge", "read", "role: internal\n");
		panelConfig(agentDir, { panelists: [{ agent: "localbot", model: "p/a" }], judge: { agent: "custom-judge", model: "p/judge" } });
		const warnings: string[] = [];
		setDiagnosticSink((reason) => warnings.push(reason));
		const recording = installRecordingSpawn((spawn) => emitAnswer(spawn, "answer"));
		try {
			const h = makeHarness({ guard: true, tools: ["read"] });
			const listing = await runList(h, cwd, { agentScope: "project" });
			assert.ok(listing.structuredContent?.agents.some((a) => a.name === "localbot"));
			const single = await runSubagent(h, cwd, { agent: "localbot", task: "x", agentScope: "project" });
			assert.notEqual(single.isError, true);
			const panel = await runSubagent(h, cwd, { panel: "pair", task: "x", agentScope: "project" });
			assert.equal(panel.isError, false);
			assert.equal((panel.details as any).mergedOutput, "answer");
			assert.equal(recording.spawns.length, 3, "single, panelist, and user-scope judge dispatch");
			assert.ok(warnings.some((reason) => reason.includes("broken.md")));
			assert.equal(warnings.some((reason) => reason.includes("SECRET_TEST_TOKEN")), false);
		} finally {
			recording.restore();
			setDiagnosticSink(null);
		}
	});
});

test("project agents appear only when the scope includes them", async () => {
	await withIsolatedAgents(async (cwd) => {
		writeAgent(path.join(cwd, ".pi", "agents"), "localbot", "A project-local agent.");
		const h = makeHarness();

		const userResult = await runList(h, cwd, { agentScope: "user" });
		assert.ok(userResult.structuredContent, "structuredContent present");
		assert.equal(
			userResult.structuredContent.agents.some((a) => a.name === "localbot"),
			false,
			"user scope omits project agents",
		);

		const bothResult = await runList(h, cwd, { agentScope: "both" });
		assert.ok(bothResult.structuredContent, "structuredContent present");
		assert.notEqual(bothResult.structuredContent.projectAgentsDir, null, "project dir resolved");
		const localbot = bothResult.structuredContent.agents.find((a) => a.name === "localbot");
		assert.ok(localbot, "both scope includes the project agent");
		assert.equal(localbot.source, "project");
	});
});

test("the subagent description is rewritten per request and is byte-stable", async () => {
	await withIsolatedAgents(async (cwd) => {
		writeAgent(path.join(cwd, ".pi", "agents"), "localbot", "A project-local agent.");
		const h = makeHarness();
		const subagent = h.tools.get("subagent");
		assert.ok(subagent?.prepareLoadout, "subagent declares prepareLoadout");

		for (const handler of h.handlers["session_start"] ?? []) await handler({ reason: "startup" }, toolCtx(cwd));

		const first = subagent.prepareLoadout({});
		assert.ok(first, "prepareLoadout returns changes");
		const description = first.descriptions?.subagent;
		assert.ok(description, "rewrites the subagent description");
		assert.ok(description.includes(BASE_OPENING), "keeps the static base text");
		for (const name of DISPATCHABLE) assert.ok(description.includes(name), `lists ${name}`);
		assert.equal(description.includes("judge"), false, "internal judge excluded");
		assert.ok(
			description.includes('agentScope: "both" to subagent or subagent_list'),
			"adds the project agents notice",
		);
		assert.equal(description.includes("localbot"), false, "does not name project agents");

		const second = subagent.prepareLoadout({});
		assert.equal(second?.descriptions?.subagent, description, "byte-identical across calls");
	});
});

test("prepareLoadout fails open without a cwd and with no project agents dir", async () => {
	const h = makeHarness();
	const subagent = h.tools.get("subagent");
	assert.ok(subagent?.prepareLoadout, "subagent declares prepareLoadout");

	setAgentListCwd(null);
	assert.equal(subagent.prepareLoadout({}), undefined, "no cwd -> undefined, no throw");

	await withIsolatedAgents(
		(cwd) => {
			setAgentListCwd(cwd);
			const changes = subagent.prepareLoadout({});
			assert.ok(changes?.descriptions?.subagent, "still describes agents without a project dir");
		},
		{ project: false },
	);
	setAgentListCwd(null);
});

test("an unknown agent reports the available agents without spawning", async () => {
	await withIsolatedAgents(
		async (cwd) => {
			const h = makeHarness();
			const result = await runSubagent(h, cwd, { agent: "nope", task: "x" });
			const text = result.content.map((c) => c.text).join("\n");
			assert.ok(text.includes("Available agents:"), "reports available agents");
			for (const name of DISPATCHABLE) assert.ok(text.includes(name), `lists ${name}`);
			assert.equal(text.includes("judge"), false, "internal judge excluded");
			assert.equal(spawnCount, 0, "no spawn");
		},
		{ project: false },
	);
});

test("invalid parameters report the available agents without spawning", async () => {
	await withIsolatedAgents(
		async (cwd) => {
			const h = makeHarness();
			const result = await runSubagent(h, cwd, {});
			const text = result.content.map((c) => c.text).join("\n");
			assert.ok(text.includes("Invalid parameters. Provide exactly one mode."), "invalid-parameters text");
			for (const name of DISPATCHABLE) assert.ok(text.includes(name), `lists ${name}`);
			assert.equal(text.includes("judge"), false, "internal judge excluded");
			assert.equal(spawnCount, 0, "no spawn");
		},
		{ project: false },
	);
});

function configure(agentDir: string, value: unknown): void {
	fs.writeFileSync(path.join(agentDir, "subagent.json"), JSON.stringify(value));
}

function declaredAgent(dir: string, name: string, tools?: string, extra = ""): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\ndescription: Test ${name}\n${tools === undefined ? "" : `tools: ${tools}\n`}${extra}---\nTest prompt.\n`);
}

/** An agent file with a distinctive body, to tell one directory's agent from another's. */
function distinctiveAgent(dir: string, name: string, body: string, tools = "read"): string {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${name}.md`);
	fs.writeFileSync(file, `---\nname: ${name}\ndescription: Test ${name}\ntools: ${tools}\n---\n${body}\n`);
	return file;
}

const scopedModels = ["p/a", "p/org/b", "p/judge"].map((id) => ({ model: { provider: "p", id: id.slice(2) } }));

test("panel and per-child schemas, listing arrays, and panel guideline are declared", () => {
	const h = makeHarness();
	const subagent = h.tools.get("subagent")!;
	const schema = subagent.parameters as any;
	for (const key of ["panel", "panelists", "judge", "model", "thinking"]) assert.ok(schema.properties[key], key);
	for (const key of ["tasks", "chain"]) {
		assert.ok(schema.properties[key].items.properties.model, key);
		assert.ok(schema.properties[key].items.properties.thinking, key);
	}
	assert.equal(schema.properties.panelists.items.required.includes("model"), true);
	assert.ok(schema.properties.panelists.items.properties.agent);
	assert.ok(schema.properties.panelists.items.properties.thinking);
	assert.ok(schema.properties.judge.anyOf.some((s: any) => s.type === "null"));
	assert.ok(schema.properties.judge.anyOf.some((s: any) => s.properties?.model));
	assert.ok(schema.properties.judge.anyOf.some((s: any) => s.properties?.thinking));
	assert.equal("outputSchema" in subagent, false);
	assert.ok(subagent.promptGuidelines?.some((s) => s.includes("panel") && s.includes("tasks[]") && s.includes("model")));
	const output = h.tools.get("subagent_list")!.outputSchema as any;
	for (const key of ["panels", "ignoredPanels"]) assert.ok(output.required.includes(key));
	assert.deepEqual(output.properties.agents.items.properties.role.enum, ["delegate", "internal"]);
	assert.ok(output.properties.agents.items.properties.thinking);
	assert.ok(output.properties.panels.items.properties.panelists.items.properties.model);
	assert.ok(output.properties.panels.items.properties.panelists.items.properties.thinking);
	assert.deepEqual(output.properties.panels.items.properties.judge.anyOf.length, 2);
});

test("mode, model, and agent preflight errors are actionable and spawn nothing with a working guard", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }] }, internal: { panelists: [{ agent: "judge", model: "p/a" }] } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installRecordingSpawn();
		try {
			const cases: Array<[Record<string, unknown>, RegExp, string]> = [
				[{}, /Invalid parameters\. Provide exactly one mode/, "single"],
				[{ panel: "pair" }, /panel requires task/, "panel"],
				[{ panel: "pair", task: "x", tasks: [{ agent: "scout", task: "x" }] }, /panel.*tasks\/chain/, "panel"],
				[{ panel: "pair", task: "x", chain: [{ agent: "scout", task: "x" }] }, /panel.*tasks\/chain/, "panel"],
				[{ agent: "scout", task: "x", tasks: [{ agent: "scout", task: "x" }] }, /exactly one mode/, "parallel"],
				[{ tasks: [{ agent: "scout", task: "x" }], chain: [{ agent: "scout", task: "x" }] }, /exactly one mode/, "chain"],
				[{ agent: "scout", task: "x", panelists: [{ model: "p/a" }], judge: null }, /panelists, judge require panel/, "single"],
				[{ agent: "scout", task: "x", judge: null }, /judge require panel/, "single"],
				[{ agent: "scout", task: "x", models: ["p/a"] }, /Parameter models is no longer accepted\. Pass panelists/, "single"],
				[{ panel: "pair", task: "x", models: ["p/a"] }, /Parameter models is no longer accepted\. Pass panelists/, "panel"],
				[{ panel: "pair", task: "x", agent: "scout" }, /Parameter agent is only valid in single mode; name each panelist's agent in panelists/, "panel"],
				[{ panel: "pair", task: "x", panelists: [{ model: "p/a" }, { model: "p/a" }, { model: "p/unknown" }] }, /panelists\[2\]\.model.*Usable models/, "panel"],
				[{ panel: "pair", task: "x", model: "p/a" }, /use panelists for panel/, "panel"],
				[{ panel: "missing", task: "x" }, /Unknown panel.*Configured presets: internal, pair/, "panel"],
				[{ panel: "pair", task: "x", panelists: [] }, /panelists must contain 1 to 4 entries/, "panel"],
				[{ panel: "pair", task: "x", panelists: ["p/a"] }, /panelists\[0\] must be an object with a model/, "panel"],
				[{ panel: "pair", task: "x", panelists: [{}] }, /panelists\[0\]\.model must be a nonblank model ID/, "panel"],
				[{ panel: "pair", task: "x", panelists: [{ model: " " }] }, /panelists\[0\]\.model must be a nonblank model ID/, "panel"],
				[{ panel: "pair", task: "x", panelists: [{ model: "p/a", agent: " " }] }, /panelists\[0\]\.agent must be a nonblank agent name/, "panel"],
				[{ panel: "pair", task: "x", panelists: ["a", "b", "c", "d", "e"].map((model) => ({ model })) }, /panelists must contain 1 to 4 entries/, "panel"],
				[{ panel: "pair", task: "x", panelists: [{ model: "p/a" }, { agent: "absent", model: "p/a" }] }, /Unknown agent: "absent" in panelists\[1\]\.agent/, "panel"],
				[{ panel: "pair", task: "x", panelists: [{ model: "p/a" }, { model: "p/unknown" }] }, /panelists\[1\]\.model.*Usable models: p\/a, p\/judge, p\/org\/b/, "panel"],
				[{ panel: "pair", task: "x", judge: "p/none" }, /judge must be an object with optional agent, model, and thinking, or null/, "panel"],
				[{ panel: "pair", task: "x", judge: { agent: "" } }, /judge\.agent must be a nonblank agent name/, "panel"],
				[{ panel: "pair", task: "x", judge: { model: " " } }, /judge\.model must be a nonblank model ID/, "panel"],
				[{ panel: "pair", task: "x", judge: { thinking: "low" } }, /judge\.thinking requires model/, "panel"],
				[{ panel: "pair", task: "x", judge: { agent: "judge-review", thinking: "low" } }, /judge\.thinking requires model/, "panel"],
				[{ panel: "pair", task: "x", judge: { model: "p/judge", thinking: "bogus" } }, /Invalid thinking level.*judge\.thinking/, "panel"],
				[{ panel: "pair", task: "x", panelists: [{ model: "p/a", thinking: "bogus" }] }, /Invalid thinking level.*panelists\[0\]\.thinking/, "panel"],
				[{ panel: "pair", task: "x", thinking: "high" }, /Parameter thinking is only valid in single mode/, "panel"],
				[{ tasks: [{ agent: "scout", task: "x" }], thinking: "high" }, /Parameter thinking is only valid in single mode/, "parallel"],
				[{ chain: [{ agent: "scout", task: "x" }], thinking: "high" }, /Parameter thinking is only valid in single mode/, "chain"],
				[{ agent: "scout", task: "x", thinking: "high" }, /single\.thinking requires model/, "single"],
				[{ agent: "scout", task: "x", model: "p/a", thinking: "bogus" }, /Invalid thinking level.*single\.thinking/, "single"],
				[{ tasks: [{ agent: "scout", task: "x", thinking: "high" }] }, /tasks\[0\]\.thinking requires model/, "parallel"],
				[{ tasks: [{ agent: "scout", task: "x", model: "p/a", thinking: "bogus" }] }, /Invalid thinking level.*tasks\[0\]\.thinking/, "parallel"],
				[{ chain: [{ agent: "scout", task: "x", thinking: "high" }] }, /chain\[0\]\.thinking requires model/, "chain"],
				[{ chain: [{ agent: "scout", task: "x", model: "p/a", thinking: "bogus" }] }, /Invalid thinking level.*chain\[0\]\.thinking/, "chain"],
				[{ panel: "pair", task: "x", judge: { agent: "absent" } }, /Unknown agent: "absent" in judge\.agent/, "panel"],
				[{ panel: "pair", task: "x", judge: { agent: "worker" } }, /"worker" in judge\.agent is not internal/, "panel"],
				[{ panel: "pair", task: "x", judge: { model: "p/unknown" } }, /judge\.model.*Usable models:/, "panel"],
				[{ panel: "internal", task: "x" }, /"judge".*internal.*subagent\(\{panel, task\}\)/, "panel"],
				[{ agent: "judge", task: "x" }, /"judge".*internal.*subagent\(\{panel, task\}\)/, "single"],
				[{ tasks: [{ agent: "scout", task: "x" }, { agent: "judge", task: "x" }] }, /tasks\[1\].agent.*internal/, "parallel"],
				[{ chain: [{ agent: "scout", task: "x" }, { agent: "judge", task: "x" }] }, /chain\[1\].agent.*internal/, "chain"],
				[{ tasks: [{ agent: "scout", task: "x" }, { agent: "missing", task: "x" }] }, /"missing" in tasks\[1\].agent/, "parallel"],
				[{ chain: [{ agent: "scout", task: "x" }, { agent: "missing", task: "x" }] }, /"missing" in chain\[1\].agent/, "chain"],
				[{ agent: "scout", task: "x", model: "p/unknown" }, /single.model.*Usable models:/, "single"],
				[{ tasks: [{ agent: "scout", task: "x" }, { agent: "scout", task: "x", model: "p/unknown" }] }, /tasks\[1\].model.*Usable models:/, "parallel"],
				[{ chain: [{ agent: "scout", task: "x" }, { agent: "scout", task: "x", model: "p/unknown" }] }, /chain\[1\].model.*Usable models:/, "chain"],
				[{ agent: "scout", task: "x", model: " " }, /single.model.*nonblank/, "single"],
			];
			for (const [params, expected, mode] of cases) {
				const result = await runSubagent(h, cwd, params, { scopedModels });
				assert.equal(result.isError, true, JSON.stringify(params));
				assert.match(result.content[0].text, expected);
				assert.match(result.content[0].text, /Available agents:.*panelist.*scout/);
				assert.equal(result.details?.mode, mode);
				assert.deepEqual(result.details?.results, []);
				assert.equal(recording.spawns.length, 0);
			}
			assert.equal(h.emitted.length, 0, "validation precedes guard snapshots");
		} finally { recording.restore(); }
	});
});

test("session start routes every panel diagnostic to the UI once, never to the console", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		// A preset the parser refuses is the shortest path to a diagnostic.
		configure(agentDir, { panels: { pair: { panelists: [] } } });
		const notified: Array<[string, string | undefined]> = [];
		const h = makeHarness({ guard: true, tools: ["read"] });
		for (const handler of h.handlers["session_start"] ?? []) {
			await handler(
				{ reason: "startup" },
				toolCtx(cwd, { hasUI: true, ui: { confirm: async () => true, notify: (message, type) => notified.push([message, type]) } }),
			);
		}
		const warnings: unknown[][] = [];
		const originalWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(args);
		};
		try {
			// Two requests: the per-request catalog rebuild reports the same reason.
			await runSubagent(h, cwd, { panel: "pair", task: "x" });
			await runSubagent(h, cwd, { panel: "pair", task: "x" });
		} finally {
			console.warn = originalWarn;
			setDiagnosticSink(null);
		}
		assert.equal(notified.length, 1, "one notification per reason per session");
		assert.equal(notified[0][1], "warning");
		assert.match(notified[0][0], /panelists" should contain 1 to 4 entries/);
		assert.deepEqual(warnings, [], "nothing reaches the console while a UI sink is installed");

		// A `/new`, `/resume`, or `/fork` runs `session_start` again in the same
		// process, and the new session reports the reasons for itself.
		for (const handler of h.handlers["session_start"] ?? []) {
			await handler(
				{ reason: "new_session" },
				toolCtx(cwd, { hasUI: true, ui: { confirm: async () => true, notify: (message, type) => notified.push([message, type]) } }),
			);
		}
		await runSubagent(h, cwd, { panel: "pair", task: "x" });
		try {
			assert.equal(notified.length, 2, "the reported set is cleared with the session");
		} finally {
			setDiagnosticSink(null);
		}
	});
});

test("a judge agent outside the request scope keeps its override and reports no missing-agent warning", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		// The judge always resolves at user scope, so a project-scoped request must
		// still see the user-scope agent and its `agents` override.
		declaredAgent(path.join(agentDir, "agents"), "judge-review", "read", "role: internal\n");
		configure(agentDir, {
			agents: { "judge-review": { model: "review/id" } },
			panels: { pair: { panelists: [{ model: "p/a" }], judge: { agent: "judge-review" } } },
		});
		const notified: string[] = [];
		const h = makeHarness({ guard: true, tools: ["read"] });
		for (const handler of h.handlers["session_start"] ?? []) {
			await handler(
				{ reason: "startup" },
				toolCtx(cwd, { hasUI: true, ui: { confirm: async () => true, notify: (message) => notified.push(message) } }),
			);
		}
		const recording = installRecordingSpawn((spawn) => {
			spawn.child.stdout.emit("data", assistantLine(isJudgeSpawn(spawn) ? "merged review" : "answer"));
		});
		try {
			const result = await runSubagent(h, cwd, { panel: "pair", task: "x", agentScope: "project" }, { model: { provider: "session", id: "id" } });
			assert.equal(result.isError, false);
			assert.deepEqual((result.details?.panel as any).judge, { agent: "judge-review", model: "review/id" });
			assert.equal(flag(recording.spawns.find(isJudgeSpawn)!.args, "--model"), "review/id");
			assert.deepEqual(notified, [], "the user-scope judge agent is not reported as missing");
		} finally {
			recording.restore();
			setDiagnosticSink(null);
		}
	});
});

test("panelist declarations refuse write, edit, bash, and implicit default tools before confirmation", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }] } } });
		const h = makeHarness({ guard: true, tools: ["read", "write", "edit", "bash"] });
		const recording = installRecordingSpawn();
		try {
			for (const tools of ["read, write", "read, edit", "read, bash", "write, edit, bash", undefined, "[]"]) {
				declaredAgent(path.join(cwd, ".pi", "agents"), "unsafe", tools);
				const result = await runSubagent(h, cwd, { panel: "pair", task: "x", panelists: [{ agent: "unsafe", model: "p/a" }], agentScope: "both" }, {
					hasUI: true, isProjectTrusted: () => false, ui: { confirm: async () => { assert.fail("must validate before confirmation"); } },
				});
				assert.equal(result.isError, true);
				assert.match(result.content[0].text, /Agent "unsafe" panel tools/);
				for (const tool of tools && tools !== "[]" ? tools.split(", ").filter((t) => t !== "read") : ["write", "edit", "bash"]) assert.ok(result.content[0].text.includes(tool));
				assert.equal(recording.spawns.length, 0);
			}
		} finally { recording.restore(); }
	});
});

function flag(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index < 0 ? undefined : args[index + 1];
}

/**
 * The judge receives the panelist blocks verbatim as one argv entry, pushed
 * before `--extension`, so it is not the final entry.
 */
function isJudgeSpawn(spawn: CapturedSpawn): boolean {
	return judgePromptOf(spawn) !== undefined;
}

function judgePromptOf(spawn: CapturedSpawn): string | undefined {
	return spawn.args.find((arg) => arg.startsWith("### PANELIST "));
}

/**
 * One `message_end` line. The reported model is deliberately different from the
 * requested one so tests can prove the effective configured label wins.
 */
function assistantLine(text: string, usage: Record<string, unknown> = { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } }): string {
	return `${JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			model: "reported/other",
			stopReason: "stop",
			usage,
		},
	})}\n`;
}

function emitAnswer(spawn: CapturedSpawn, text: string, usage?: Record<string, unknown>): void {
	spawn.child.stdout.emit("data", assistantLine(text, usage));
	spawn.child.emit("close", 0);
}

function failAnswer(spawn: CapturedSpawn, message = "panelist boom"): void {
	spawn.child.stderr.emit("data", message);
	spawn.child.emit("close", 1);
}

/**
 * A one- or two-panelist preset, optionally with an explicit judge. A string
 * judge is shorthand for `{ agent: "judge", model }`, the form most of these
 * cases need.
 */
function panelConfig(
	agentDir: string,
	options: { panelists?: Array<{ agent?: string; model: string }>; judge?: string | { agent?: string; model?: string } | null } = {},
): void {
	const panelists = options.panelists ?? [{ model: "p/a" }];
	const judge = typeof options.judge === "string" ? { agent: "judge", model: options.judge } : options.judge;
	configure(agentDir, {
		panels: { pair: { panelists, ...(judge === undefined ? {} : { judge }) } },
	});
}

interface PanelResultDetails {
	details: {
		mode: string;
		panel?: { name: string; panelists: Array<{ agent: string; model: string }>; judge: { agent: string; model?: string } | null };
		results: any[];
		judge: any;
		notices: Array<{ kind: string; reason: string }>;
		mergedOutput: string | null;
	};
	content: Array<{ type: string; text: string }>;
	isError?: boolean;
}

/** Run a one-panelist panel with a judge and answer both children. */
async function runAnsweredPanel(
	h: Harness,
	cwd: string,
	context: Partial<TestCtx> = {},
	answers: { panelist?: string; judge?: string } = {},
): Promise<{ result: PanelResultDetails; recording: ReturnType<typeof installControlledSpawn> }> {
	const recording = installControlledSpawn();
	const promise = runSubagent(h, cwd, { panel: "pair", task: "shared task" }, context);
	await waitFor(() => recording.spawns.length === 1, "panelist never spawned");
	emitAnswer(recording.spawns[0], answers.panelist ?? "panelist answer");
	await waitFor(() => recording.spawns.length === 2, "judge never spawned");
	emitAnswer(recording.spawns[1], answers.judge ?? "merged review");
	const result = (await promise) as unknown as PanelResultDetails;
	return { result, recording };
}

test("panel spawns N panelists then the judge with effective models, fixed tools, cwd, guard snapshots, and full results", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { agents: { judge: { model: "p/judge" } }, panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }] } } });
		declaredAgent(path.join(agentDir, "agents"), "panelist", "read, ffgrep, fffind, subagent", "model: legacy/pin\n");
		const h = makeHarness({ guard: true, tools: ["read", "grep", "find", "subagent"], settings: { modelThinkingLevels: { "p/a": "low" } } });
		const longOutput = "A".repeat(60 * 1024);
		const recording = installRecordingSpawn((spawn) => {
			spawn.child.stdout.emit("data", assistantLine(flag(spawn.args, "--model") === "p/a" ? longOutput : "judge merge"));
		});
		try {
			const task = "Exact task\n  keep spacing";
			const result = await runSubagent(h, cwd, { panel: "pair", task, cwd: agentDir }, {
				scopedModels, model: { provider: "p", id: "session" }, thinkingLevel: "high",
			});
			assert.equal(result.isError, false);
			assert.equal(recording.spawns.length, 3, "two panelists plus one judge attempt");
			const panelistSpawns = recording.spawns.filter((spawn) => !isJudgeSpawn(spawn));
			const judgeSpawns = recording.spawns.filter(isJudgeSpawn);
			assert.equal(panelistSpawns.length, 2);
			assert.deepEqual(panelistSpawns.map((s) => flag(s.args, "--model")).sort(), ["p/a", "p/org/b"]);
			for (const spawn of panelistSpawns) {
				assert.equal(flag(spawn.args, "--thinking"), flag(spawn.args, "--model") === "p/a" ? "low" : "high");
				assert.equal(flag(spawn.args, "--tools"), "read,grep,find");
				assert.equal(spawn.args.includes("--no-tools"), false);
				assert.ok(spawn.args.includes(`Task: ${task}`), "panelists keep the Task: prefix");
				assert.equal(spawn.options.cwd, agentDir);
				assert.ok(flag(spawn.args, "--extension")?.endsWith("guard-bootstrap.ts"));
				assert.ok(spawn.options.env?.PI_GUARD_INHERIT);
			}
			assert.equal(judgeSpawns.length, 1);
			assert.equal(flag(judgeSpawns[0].args, "--model"), "p/judge", "models.judge supplies the judge model");
			assert.equal(flag(judgeSpawns[0].args, "--thinking"), "high");
			assert.equal(flag(judgeSpawns[0].args, "--tools"), "read,grep,find");
			assert.equal(judgeSpawns[0].options.cwd, agentDir);
			assert.ok(judgePromptOf(judgeSpawns[0])!.startsWith("### PANELIST p/a"), "verbatim blocks, never a Task: prefix");
			assert.equal(judgeSpawns[0].args.includes("Task: "), false);
			assert.equal(new Set(recording.spawns.map((s) => s.options.env?.PI_GUARD_INHERIT)).size, 3, "fresh inheritance nonce per spawn");
			assert.equal(h.emitted.filter((c) => c === "guard:subagent-snapshot-request").length, 3);

			assert.equal(result.details?.mode, "panel");
			const details = result.details as any;
			assert.deepEqual(details.panel, {
				name: "pair",
				panelists: [{ agent: "panelist", model: "p/a" }, { agent: "panelist", model: "p/org/b" }],
				judge: { agent: "judge", model: "p/judge", thinkingLevel: "high", thinkingInherited: true },
			});
			assert.equal(details.results.length, 2);
			assert.equal(details.results[0].model, "p/a", "effective requested label wins over the reported model");
			assert.equal(details.results[0].output, longOutput);
			assert.equal(details.results[0].messages[0].content[0].text, longOutput, "full output kept in details");
			assert.equal(details.results[0].usage.input, 1);
			assert.equal("step" in details.results[0], false, "panelist records carry no step");
			assert.equal(details.mergedOutput, "judge merge");
			assert.equal(details.judge.attempts.length, 1);
			assert.equal(details.judge.model, "p/judge");
			assert.deepEqual(details.notices, []);
			const text = result.content[0].text;
			assert.ok(text.startsWith("Panel pair (2 models; judge: p/judge (high, inherited))\n"), text);
			assert.ok(text.includes("judge merge"));
			assert.ok(text.includes("- p/a (low): 1 turn ↑1 ↓1 $0.0001"));
			assert.ok(text.includes("- p/org/b (high, inherited): 1 turn ↑1 ↓1 $0.0001"));
			assert.ok(text.includes("- judge p/judge (high, inherited): 1 turn ↑1 ↓1 $0.0001"));
			assert.ok(text.includes("Total: 3 turns ↑3 ↓3 $0.0003"));
			const totalLine = text.split("\n").find((line) => line.startsWith("Total: "))!;
			assert.equal(/ctx:\d/.test(totalLine), false, "context tokens are never summed into the total");
		} finally { recording.restore(); }
	});
});

test("inline panel overrides normalize without mutating config and zero resolved tools use --no-tools", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		const config = { panels: { pair: { panelists: [{ agent: "panelist", model: "p/a" }], judge: { agent: "judge", model: "p/judge" } } } };
		configure(agentDir, config);
		declaredAgent(path.join(agentDir, "agents"), "empty", "unavailable, subagent");
		const h = makeHarness({ guard: true, tools: ["subagent"] });
		const recording = installRecordingSpawn();
		try {
			const panelists = [
				{ agent: "empty", model: " custom/org/id " },
				{ agent: "empty", model: "custom/org/id" },
				{ agent: "empty", model: "any/id" },
			];
			const result = await runSubagent(h, cwd, { panel: "pair", task: "x", panelists, judge: null });
			assert.equal(result.isError, false, "empty scope accepts any model ID");
			assert.deepEqual(result.details?.panel, {
				name: "pair",
				panelists: [{ agent: "empty", model: "custom/org/id" }, { agent: "empty", model: "any/id" }],
				judge: null,
			});
			assert.equal(recording.spawns.length, 2, "one spawn per deduplicated panelist, no judge");
			for (const spawn of recording.spawns) {
				assert.ok(spawn.args.includes("--no-tools"));
				assert.equal(spawn.args.includes("--tools"), false);
			}
			assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, "subagent.json"), "utf8")), config);
			assert.deepEqual((await runList(h, cwd)).structuredContent?.panels, [
				{
					name: "pair",
					panelists: [{ agent: "panelist", model: "p/a", thinking: null }],
					judge: { agent: "judge", model: "p/judge", thinking: null },
					diagnostics: [],
				},
			]);
		} finally { recording.restore(); }
	});
});

test("judge metadata precedence is inline, preset, configured override, session and scoped validation includes the judge", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		const h = makeHarness({ guard: true });
		const recording = installRecordingSpawn((spawn) => {
			if (isJudgeSpawn(spawn)) spawn.child.stdout.emit("data", assistantLine("judge answer"));
		});
		try {
			for (const [agents, presetJudge, inline, expectedAgent, expectedModel] of [
				[{ judge: { model: "pin/id" } }, { agent: "judge", model: "preset/id" }, { model: "inline/id" }, "judge", "inline/id"],
				[{ judge: { model: "pin/id" } }, { agent: "judge", model: "preset/id" }, undefined, "judge", "preset/id"],
				[{ judge: { model: "pin/id" } }, undefined, undefined, "judge", "pin/id"],
				[{}, undefined, undefined, "judge", "session/id"],
				// An inline judge merges field by field over the preset's, so naming only
				// the agent keeps the preset's judge model and vice versa.
				[{}, { agent: "judge-review", model: "preset/id" }, { agent: "judge" }, "judge", "preset/id"],
				[{}, { agent: "judge", model: "preset/id" }, { agent: "judge-review" }, "judge-review", "preset/id"],
			] as const) {
				configure(agentDir, {
					agents,
					panels: { pair: { panelists: [{ model: "p/a" }], ...(presetJudge === undefined ? {} : { judge: presetJudge }) } },
				});
				const before = recording.spawns.length;
				const result = await runSubagent(h, cwd, { panel: "pair", task: "x", judge: inline }, { model: { provider: "session", id: "id" } });
				assert.equal(result.isError, false);
				assert.deepEqual((result.details?.panel as any).judge, {
					agent: expectedAgent,
					model: expectedModel,
					...(expectedModel === "session/id" ? { modelInherited: true } : {}),
				});
				const judgeSpawn = recording.spawns.slice(before).find(isJudgeSpawn);
				assert.ok(judgeSpawn, `judge spawned for ${expectedModel}`);
				assert.equal(flag(judgeSpawn.args, "--model"), expectedModel);
			}
			assert.equal(recording.spawns.length, 12, "one panelist plus one judge attempt per case");
			// A named judge agent carries its own override key, exactly as the default
			// `judge` agent is pinned through `agents.judge`.
			configure(agentDir, {
				agents: { "judge-review": { model: "review/id" } },
				panels: { pair: { panelists: [{ model: "p/a" }], judge: { agent: "judge-review" } } },
			});
			const reviewBefore = recording.spawns.length;
			const review = await runSubagent(h, cwd, { panel: "pair", task: "x" }, { model: { provider: "session", id: "id" } });
			assert.equal(review.isError, false);
			assert.deepEqual((review.details?.panel as any).judge, { agent: "judge-review", model: "review/id" });
			assert.equal(flag(recording.spawns.slice(reviewBefore).find(isJudgeSpawn)!.args, "--model"), "review/id");
			assert.equal(recording.spawns.length, 14);
			configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }] } } });
			const rejected = await runSubagent(h, cwd, { panel: "pair", task: "x" }, { scopedModels, model: { provider: "unknown", id: "id" } });
			assert.equal(rejected.isError, true);
			assert.match(rejected.content[0].text, /judge\.model.*Usable models/);
			assert.equal(recording.spawns.length, 14);
		} finally { recording.restore(); }
	});
});

	test("panelists may name different read-only agents, each with its own model and resolved tool list", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ agent: "alpha", model: "p/a" }, { agent: "beta", model: "p/org/b" }] } } });
		declaredAgent(path.join(agentDir, "agents"), "alpha", "read, ffgrep");
		declaredAgent(path.join(agentDir, "agents"), "beta", "read, fffind, ls");
		const h = makeHarness({ guard: true, tools: ["read", "grep", "find", "ls"] });
		const recording = installRecordingSpawn((spawn) => {
			spawn.child.stdout.emit("data", assistantLine(isJudgeSpawn(spawn) ? "merged review" : "answer"));
		});
		try {
			const result = await runSubagent(h, cwd, { panel: "pair", task: "x" }, { scopedModels });
			assert.equal(result.isError, false);
			assert.equal(recording.spawns.length, 3, "two panelists plus one judge attempt");
			const panelistSpawns = recording.spawns.filter((spawn) => !isJudgeSpawn(spawn));
			assert.equal(flag(panelistSpawns.find((spawn) => flag(spawn.args, "--model") === "p/a")!.args, "--tools"), "read,grep");
			assert.equal(flag(panelistSpawns.find((spawn) => flag(spawn.args, "--model") === "p/org/b")!.args, "--tools"), "read,find,ls");
			assert.deepEqual(result.details?.results.map((panelist: any) => panelist.agent), ["alpha", "beta"]);
			assert.deepEqual(result.details?.results.map((panelist: any) => panelist.agentSource), ["user", "user"]);
			assert.deepEqual((result.details?.panel as any).panelists, [
				{ agent: "alpha", model: "p/a" },
				{ agent: "beta", model: "p/org/b" },
			]);
		} finally { recording.restore(); }
	});
});

test("a preset judge agent supplies the merge prompt and keeps the fixed judge tool list", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }], judge: { agent: "judge-review" } } } });
		const h = makeHarness({ guard: true, tools: ["read", "grep", "find", "ls", "fs_list", "git_read", "gh_read", "bash", "write"] });
		const bodies: string[] = [];
		const recording = installRecordingSpawn((spawn) => {
			if (!isJudgeSpawn(spawn)) { spawn.child.stdout.emit("data", assistantLine("answer")); return; }
			const promptPath = flag(spawn.args, "--append-system-prompt");
			if (promptPath) bodies.push(fs.readFileSync(promptPath, "utf8"));
			spawn.child.stdout.emit("data", assistantLine("merged review"));
		});
		try {
			const result = await runSubagent(h, cwd, { panel: "pair", task: "x" }, { model: { provider: "p", id: "judge" } });
			assert.equal(result.isError, false);
			const judgeSpawn = recording.spawns.find(isJudgeSpawn)!;
			assert.equal(flag(judgeSpawn.args, "--tools"), "read,grep,find,ls,fs_list,git_read,gh_read", "the judge tool list stays fixed");
			assert.equal(flag(judgeSpawn.args, "--model"), "p/judge", "the judge agent's own model key supplies the model");
			assert.deepEqual((result.details?.judge as any).agent, "judge-review");
			assert.ok(bodies.some((body) => body.includes("## Findings") && body.includes("_2 of 2 panelists answered._")), "the bundled review merge prompt is the system prompt");
		} finally { recording.restore(); }
	});
});

test("a delegate agent cannot be the judge, and a project agent cannot shadow the bundled review judge", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }], judge: { agent: "judge-review" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installRecordingSpawn();
		try {
			declaredAgent(path.join(agentDir, "agents"), "judge-review", "read", "role: delegate\n");
			const rejected = await runSubagent(h, cwd, { panel: "pair", task: "x" }, { scopedModels });
			assert.equal(rejected.isError, true);
			assert.match(rejected.content[0].text, /Agent "judge-review" in judge\.agent is not internal; declare "role: internal" in its frontmatter\./);
			assert.equal(recording.spawns.length, 0, "validation precedes every spawn");

			// A project agent of the same name is never consulted: the judge resolves at
			// user scope only, so the bundled contract survives.
			fs.rmSync(path.join(agentDir, "agents", "judge-review.md"));
			distinctiveAgent(path.join(cwd, ".pi", "agents"), "judge-review", "PROJECT REVIEW JUDGE PROMPT");
			const scoped = makeHarness({ guard: true, tools: ["read"] });
			const scopedRecording = installControlledSpawn();
			const promise = runSubagent(scoped, cwd, { panel: "pair", task: "t", agentScope: "both", confirmProjectAgents: false });
			await waitFor(() => scopedRecording.spawns.length === 1, "the panelist never spawned");
			emitAnswer(scopedRecording.spawns[0], "answer");
			await waitFor(() => scopedRecording.spawns.length === 2, "the judge never spawned");
			const judgePromptPath = flag(scopedRecording.spawns[1].args, "--append-system-prompt");
			const judgeBody = judgePromptPath ? fs.readFileSync(judgePromptPath, "utf8") : "";
			emitAnswer(scopedRecording.spawns[1], "merge");
			await promise;
			assert.ok(judgeBody.includes("## Findings"), "the bundled review judge supplies the prompt");
			assert.equal(judgeBody.includes("PROJECT REVIEW JUDGE PROMPT"), false, "the project judge is never used");
			scopedRecording.restore();
		} finally { recording.restore(); }
	});
});

test("partial panel failures preserve successful output and all-failed panels are errors; guard presence decides absent versus unresponsive", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: null } } });
		let failAll = false;
		const recording = installRecordingSpawn((spawn) => {
			if (failAll || flag(spawn.args, "--model") === "p/org/b") { spawn.child.stderr.emit("data", "failed panelist"); return 1; }
			spawn.child.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "survivor" }] } }) + "\n");
		});
		try {
			const h = makeHarness({ guard: true });
			const mixed = await runSubagent(h, cwd, { panel: "pair", task: "x" });
			assert.equal(mixed.isError, false);
			assert.match(mixed.content[0].text, /\[p\/a \(inherit\)\] completed\n\nsurvivor/);
			assert.match(mixed.content[0].text, /\[p\/org\/b \(inherit\)\] failed\n\nstderr: failed panelist/);
			assert.equal((mixed.details?.results as any[]).length, 2);
			failAll = true;
			assert.equal((await runSubagent(h, cwd, { panel: "pair", task: "x" })).isError, true);
			assert.equal(recording.spawns.length, 4);

			// A provably absent guard (no snapshot answer, no presence answer, no
			// guard-layout command) dispatches ungated rather than refusing.
			failAll = false;
			const ungated = await runSubagent(makeHarness(), cwd, { panel: "pair", task: "x" });
			assert.notEqual(ungated.isError, true, "an absent guard dispatches ungated");
			assert.equal(recording.spawns.length, 6);
			const ungatedSpawn = recording.spawns[4]!;
			assert.equal(flag(ungatedSpawn.args, "--extension"), undefined, "the ungated child carries no startup gate");
			assert.equal(ungatedSpawn.options.env?.[INHERIT_ENV], process.env[INHERIT_ENV], "the ambient contract passes through untouched");

			// A guard that is loaded but never answers the snapshot still refuses.
			const silent = await runSubagent(makeHarness({ guardPresence: true }), cwd, { panel: "pair", task: "x" });
			assert.equal(silent.isError, true);
			assert.match(silent.content[0].text, /guard refused subagent dispatch: a guard extension is loaded but did not answer the snapshot handshake/);
			assert.equal(recording.spawns.length, 6, "no child is spawned for the unresponsive guard");

			// A guard too old to answer the presence ping is caught by its command,
			// in both provenance shapes pi reports.
			for (const shape of ["cli", "package", "package-root", "windows"] as const) {
				const registered = await runSubagent(makeHarness({ guardCommand: shape }), cwd, { panel: "pair", task: "x" });
				assert.equal(registered.isError, true, shape);
				assert.match(registered.content[0].text, /guard refused subagent dispatch: a guard extension is loaded but did not answer the snapshot handshake/);
				assert.equal(recording.spawns.length, 6, "no child is spawned for a registered guard");
			}
		} finally { recording.restore(); }
	});
});

test("project panel participants respect scope, trust, UI, opt-out, and per-cwd confirmation", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ agent: "local", model: "p/a" }] } } });
		declaredAgent(path.join(cwd, ".pi", "agents"), "local", "read");
		declaredAgent(path.join(cwd, ".pi", "agents"), "judge", "read");
		declaredAgent(path.join(cwd, "other", ".pi", "agents"), "local", "read");
		const h = makeHarness({ guard: true });
		const recording = installRecordingSpawn((spawn) => {
			if (isJudgeSpawn(spawn)) spawn.child.stdout.emit("data", assistantLine("merge"));
		});
		let confirmations = 0;
		const ui = {
			confirm: async (_title: string, message: string) => {
				confirmations++;
				assert.equal(message, `Sources:\n- local: ${path.join(cwd, ".pi", "agents", "local.md")}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`);
				assert.equal(message.includes("judge"), false, "the internal judge is never part of the confirmation");
				return false;
			},
		};
		try {
			const unavailable = await runSubagent(h, cwd, { panel: "pair", task: "x" });
			assert.equal(unavailable.isError, true);
			assert.match(unavailable.content[0].text, /Unknown agent: "local"/);
			const params = { panel: "pair", task: "x", agentScope: "both" };
			const denied = await runSubagent(h, cwd, params, { hasUI: true, isProjectTrusted: () => false, ui });
			assert.equal(denied.details?.mode, "panel");
			assert.match(denied.content[0].text, /not approved/);
			assert.equal(recording.spawns.length, 0);
			const accepted = await runSubagent(h, cwd, params, { hasUI: true, isProjectTrusted: () => false, ui: { confirm: async () => { confirmations++; return true; } } });
			assert.equal(accepted.isError, false);
			// A trusted session project skips the prompt for its own `.pi/agents`, but
			// not for a project agent discovered from another task's cwd.
			const elsewhere = await runSubagent(h, cwd, { ...params, cwd: path.join(cwd, "other") }, { hasUI: true, isProjectTrusted: () => true, ui: { confirm: async () => { confirmations++; return true; } } });
			assert.equal(elsewhere.isError, false);
			for (const [extraParams, ctx] of [
				[{}, { hasUI: false, isProjectTrusted: () => false, ui }],
				[{}, { hasUI: true, isProjectTrusted: () => true, ui }],
				[{ confirmProjectAgents: false }, { hasUI: true, isProjectTrusted: () => false, ui }],
				[{ agentScope: "project" }, { hasUI: false }],
			] as const) assert.equal((await runSubagent(h, cwd, { ...params, ...extraParams }, ctx)).isError, false);
			assert.equal(confirmations, 3, "an untrusted session, an accepted prompt, and a trusted cross-cwd agent");
			assert.equal(recording.spawns.length, 12, "six runs, each one panelist plus one judge attempt");
		} finally { recording.restore(); }
	});
});

test("listing reports resolved panelists and judges, unresolved agents, roles, thinking, and whole-file rejection", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, {
			agents: { scout: { model: "p/scout", thinking: "off" } },
			panels: {
				z: { panelists: [{ agent: " missing ", model: " p/a " }, { agent: " missing ", model: " p/a " }] },
				a: { panelists: [{ model: "p/a", thinking: "high" }], judge: null },
				reviewish: { panelists: [{ agent: "judge-review", model: "p/a" }], judge: { agent: "judge-review", model: "p/judge", thinking: "low" } },
			},
		});
		const h = makeHarness();
		const result = await runList(h, cwd);
		const sc = result.structuredContent!;
		assert.deepEqual(sc.panels, [
			{
				name: "z",
				panelists: [{ agent: "missing", model: "p/a", thinking: null }],
				judge: { agent: "judge", model: null, thinking: null },
				// The discovery reasons travel with the panel: they are the same strings
				// the session reports, so the warning and this payload cannot drift.
				diagnostics: [
					'[subagent] panels."z": duplicate panelists removed; preset retained',
					'[subagent] panels."z": no agent named "missing"; preset retained',
				],
			},
			{ name: "a", panelists: [{ agent: "panelist", model: "p/a", thinking: "high" }], judge: null, diagnostics: [] },
			{
				name: "reviewish",
				panelists: [{ agent: "judge-review", model: "p/a", thinking: null }],
				judge: { agent: "judge-review", model: "p/judge", thinking: "low" },
				diagnostics: [],
			},
		]);
		assert.deepEqual(sc.ignoredPanels, []);
		assert.deepEqual(result.details, sc);
		const text = result.content[0].text;
		assert.match(text, /judge \(bundled\) \[internal\]/);
		assert.match(text, /scout \(bundled\): .* \| model: p\/scout \| thinking: off \| tools:/);
		assert.equal(sc.agents.find((a) => a.name === "judge")?.role, "internal");
		assert.equal(sc.agents.find((a) => a.name === "judge")?.thinking, null);
		assert.equal(sc.agents.find((a) => a.name === "scout")?.role, "delegate");
		assert.equal(sc.agents.find((a) => a.name === "scout")?.thinking, "off");
		assertSortedAppearance(text, ['{"name":"a"', '{"name":"reviewish"', '{"name":"z"']);
		for (const entry of sc.panels) assert.ok(text.includes(JSON.stringify(entry)));

		// A malformed preset rejects the whole subagent.json (falling back to {} overrides and [] panels).
		configure(agentDir, {
			agents: { scout: { model: "p/scout", thinking: "off" } },
			panels: {
				a: { panelists: [{ model: "p/a" }] },
				bad: false,
			},
		});
		const rejected = await runList(h, cwd);
		const rejectedSc = rejected.structuredContent!;
		assert.deepEqual(rejectedSc.panels, []);
		assert.equal(rejectedSc.agents.find((a) => a.name === "scout")?.model, null);
		assert.equal(rejectedSc.agents.find((a) => a.name === "scout")?.thinking, null);
		assert.equal(rejectedSc.ignoredPanels.length, 1);
		assert.equal(rejectedSc.ignoredPanels[0].name, "subagent.json");
		assert.match(rejectedSc.ignoredPanels[0].reason, /panels\."bad": preset should be an object/);
		assert.ok(rejected.content[0].text.includes(JSON.stringify(rejectedSc.ignoredPanels[0])));

		configure(agentDir, {});
		const empty = await runList(h, cwd);
		assert.deepEqual(empty.structuredContent?.panels, []);
		assert.deepEqual(empty.structuredContent?.ignoredPanels, []);
		assert.match(empty.content[0].text, /Panels: \[\]\nIgnored panels: \[\]/);
	});
});

test("each listing has its own deterministic text cap while structured arrays stay complete", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		const panels: Record<string, unknown> = {};
		for (let i = 104; i >= 0; i--) {
			const n = i.toString().padStart(3, "0");
			panels[`valid${n}`] = { panelists: [{ model: "p/a" }] };
			writeAgent(path.join(agentDir, "agents"), `agent${n}`, "Test");
		}
		configure(agentDir, { panels });
		const result = await runList(makeHarness(), cwd);
		assert.equal(result.structuredContent?.agents.length, 105 + BUNDLED.length);
		assert.equal(result.structuredContent?.panels.length, 105);
		assert.equal(result.structuredContent?.ignoredPanels.length, 0);
		const text = result.content[0].text;
		assert.equal(text.split("(+5 more)").length - 1, 1);
		assert.ok(text.includes(`(+${5 + BUNDLED.length} more)`));
		assert.equal(text.includes('"name":"valid100"'), false);
		assertSortedAppearance(text, ["agent000", "agent001", "agent099"]);
	});
});

test("description catalog is conditional, dispatchable-only, ordered, and absent/empty/ignored-only byte-identical", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		const h = makeHarness();
		setAgentListCwd(cwd);
		const description = () => h.tools.get("subagent")!.prepareLoadout!({})!.descriptions!.subagent;
		const baseline = description();
		assert.equal(baseline.includes("judge"), false);
		for (const value of [{}, { panels: {} }, { panels: { ignored: false } }]) {
			configure(agentDir, value);
			assert.equal(description(), baseline, "exact dispatchable-only baseline equality");
		}
		writeAgent(path.join(cwd, ".pi", "agents"), "projectOnly", "Project");
		configure(agentDir, { panels: {
			z: { panelists: [{ model: "p/a" }] },
			hidden: { panelists: [{ agent: "judge", model: "p/a" }] },
			missing: { panelists: [{ agent: "absent", model: "p/a" }] },
			project: { panelists: [{ agent: "projectOnly", model: "p/a" }] },
			a: { panelists: [{ model: "p/org/b" }] },
		} });
		const catalog = description();
		assert.ok(catalog.startsWith(baseline));
		assert.equal(catalog.slice(catalog.indexOf("Panels: ")), "Panels: a; z.", "the catalog lists usable preset names only");
		assert.equal(description(), catalog);
	});
});

test("legacy modes pass resolved thinking for pinned and unpinned agents and support explicit child model overrides without validating inherited pins", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		declaredAgent(path.join(agentDir, "agents"), "pinned", "read", "model: legacy/pin\n");
		declaredAgent(path.join(agentDir, "agents"), "unpinned", "read");
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installRecordingSpawn();
		try {
			for (const mode of ["single", "tasks", "chain"]) {
				for (const agent of ["pinned", "unpinned"]) {
					for (const model of [undefined, "p/org/b"]) {
						const item = { agent, task: "x", model };
						const params = mode === "single" ? item : { [mode]: [item] };
						const result = await runSubagent(h, cwd, params, { scopedModels, model: { provider: "session", id: "inherited" }, thinkingLevel: "high" });
						assert.notEqual(result.isError, true);
						const spawn = recording.spawns.at(-1)!;
						assert.equal(flag(spawn.args, "--model"), model ?? (agent === "pinned" ? "legacy/pin" : "session/inherited"));
						assert.equal(flag(spawn.args, "--thinking"), "high");
						assert.equal(flag(spawn.args, "--tools"), "read");
					}
				}
				const arbitrary = { agent: "unpinned", task: "x", model: "custom/org/arbitrary" };
				const result = await runSubagent(h, cwd, mode === "single" ? arbitrary : { [mode]: [arbitrary] });
				assert.notEqual(result.isError, true, "empty scope accepts arbitrary explicit model IDs in legacy modes");
				assert.equal(flag(recording.spawns.at(-1)!.args, "--model"), arbitrary.model);
			}
			assert.equal(recording.spawns.length, 15);
		} finally { recording.restore(); }
	});
});

// ── Judge dispatch, retry/fallback, salvage, usage, and child lifecycle ───────

test("the judge prompt is the verbatim panelist blocks, inspected during spawn before cleanup", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: { model: "p/judge" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const inspected: string[][] = [];
		const recording = installControlledSpawn((spawn) => {
			if (isJudgeSpawn(spawn)) inspected.push([...spawn.args]);
		});
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "Shared task" });
			await waitFor(() => recording.spawns.length === 2);
			for (const spawn of recording.spawns.slice(0, 2)) {
				emitAnswer(spawn, flag(spawn.args, "--model") === "p/a" ? "answer A" : "answer B");
			}
			await waitFor(() => recording.spawns.length === 3);
			assert.equal(inspected.length, 1, "the judge spawn was inspected while it was live");
			const args = inspected[0];
			const prompt = args.find((arg) => arg.startsWith("### PANELIST "))!;
			assert.equal(
				prompt,
				[
					"### PANELIST p/a",
					"agent: panelist",
					"thinking: inherit",
					"task: Shared task",
					"tools: (none)",
					"status: completed",
					"",
					"answer A",
					"",
					"### PANELIST p/org/b",
					"agent: panelist",
					"thinking: inherit",
					"task: Shared task",
					"tools: (none)",
					"status: completed",
					"",
					"answer B",
				].join("\n"),
			);
			assert.equal(prompt.includes("Task: "), false, "no Task: prefix");
			assert.equal(prompt.includes("Return these sections"), false, "no format restatement in the call");
			assert.ok(args.includes("--append-system-prompt"), "the judge agent body is the system prompt");
			const modeIndex = args.indexOf("--mode");
			assert.deepEqual(args.slice(modeIndex, modeIndex + 4), ["--mode", "json", "-p", "--no-session"]);
			assert.equal(args.includes("--extension"), true);
			emitAnswer(recording.spawns[2], "merged");
			assert.equal((await promise).isError, false);
		} finally { recording.restore(); }
	});
});

test("judge tools come from the panel path despite the override declaration, including --no-tools", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		for (const [declared, available, expected, noTools] of [
			["bash, write, web_search", ["read", "grep", "find", "ls", "git_read", "gh_read", "web_search", "subagent"], "read,grep,find,ls,git_read,gh_read", false],
			["", ["read"], "read", false],
			["read", [], undefined, true],
		] as const) {
			declaredAgent(path.join(agentDir, "agents"), "judge", declared === "" ? undefined : declared);
			panelConfig(agentDir, { judge: "p/judge" });
			const h = makeHarness({ guard: true, tools: [...available] });
			const recording = installControlledSpawn();
			try {
				const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
				await waitFor(() => recording.spawns.length === 1);
				emitAnswer(recording.spawns[0], "panelist answer");
				await waitFor(() => recording.spawns.length === 2);
				const judgeSpawn = recording.spawns[1];
				emitAnswer(judgeSpawn, "merged");
				const result = (await promise) as any;
				assert.equal(result.isError, false);
				if (noTools) {
					assert.equal(judgeSpawn.args.includes("--no-tools"), true);
					assert.equal(judgeSpawn.args.includes("--tools"), false);
				} else {
					assert.equal(flag(judgeSpawn.args, "--tools"), expected);
					assert.equal(judgeSpawn.args.includes("--no-tools"), false);
				}
				const tools = flag(judgeSpawn.args, "--tools") ?? "";
				assert.equal(tools.includes("subagent"), false);
				assert.equal(tools.includes("web_search"), false);
				assert.equal(tools.includes("bash"), false);
			} finally { recording.restore(); }
		}
	});
});

test("a judge frontmatter pin is not an extra precedence level", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		declaredAgent(path.join(agentDir, "agents"), "judge", "read", "model: frontmatter/judge\n");
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const { recording } = await runAnsweredPanel(h, cwd, { model: { provider: "session", id: "id" } });
		try {
			assert.equal(flag(recording.spawns.find(isJudgeSpawn)!.args, "--model"), "p/judge");
		} finally { recording.restore(); }
	});
	await withIsolatedAgents(async (cwd, agentDir) => {
		declaredAgent(path.join(agentDir, "agents"), "judge", "read", "model: frontmatter/judge\n");
		panelConfig(agentDir);
		const h = makeHarness({ guard: true, tools: ["read"] });
		const { recording } = await runAnsweredPanel(h, cwd, { model: { provider: "session", id: "id" } });
		try {
			assert.equal(flag(recording.spawns.find(isJudgeSpawn)!.args, "--model"), "session/id", "the frontmatter pin does not outrank the session fallback");
		} finally { recording.restore(); }
	});
});

test("failures are labeled as a partial merge and a one-answer merge as single-model", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: { model: "p/judge" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "shared" });
			await waitFor(() => recording.spawns.length === 2);
			const panelistA = recording.spawns.find((s) => flag(s.args, "--model") === "p/a")!;
			const panelistB = recording.spawns.find((s) => flag(s.args, "--model") === "p/org/b")!;
			emitAnswer(panelistA, "answer A");
			failAnswer(panelistB, "provider exploded");
			await waitFor(() => recording.spawns.length === 3);
			const judgeSpawn = recording.spawns[2];
			const judgePrompt = judgePromptOf(judgeSpawn)!;
			assert.ok(judgePrompt.includes("status: failed"), "the failed block is in the judge input");
			assert.ok(judgePrompt.includes("error: provider exploded"));
			assert.ok(judgePrompt.includes("[Incomplete partial answer:]"));
			emitAnswer(judgeSpawn, "merged review");
			const result = (await promise) as any;
			assert.equal(result.isError, false);
			assert.equal(result.details.mergedOutput, "merged review");
			assert.deepEqual(result.details.notices.map((n: any) => n.kind).sort(), ["partial-merge", "single-model-merge"]);
			const partial = result.details.notices.find((n: any) => n.kind === "partial-merge");
			assert.match(partial.reason, /1 of 2 panelists failed: p\/org\/b \(inherit\) \(provider exploded\)/);
			const text = result.content[0].text;
			assert.ok(text.includes("merged review"));
			assert.ok(text.includes("- p/org/b (inherit) failed: provider exploded"));
			assert.equal((text.match(/### \[/g) ?? []).length, 0, "no fallback sections when the merge succeeded");
			assert.equal(result.details.results.length, 2, "both panelists stay in configured order");
			assert.equal(result.details.results[1].model, "p/org/b");
			assert.equal(result.details.results[1].output, "");
		} finally { recording.restore(); }
	});
});

test("zero survivors skip the judge and return an error with every failure kept", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: { model: "p/judge" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "shared" });
			await waitFor(() => recording.spawns.length === 2);
			for (const spawn of recording.spawns) failAnswer(spawn, `${flag(spawn.args, "--model")} failed`);
			const result = (await promise) as any;
			assert.equal(result.isError, true);
			assert.equal(recording.spawns.length, 2, "no judge call");
			assert.equal(result.details.judge, null);
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["no-survivors"]);
			const text = result.content[0].text;
			assert.ok(text.includes("### [p/a (inherit)] failed"));
			assert.ok(text.includes("### [p/org/b (inherit)] failed"));
			assert.equal(text.includes("- judge"), false);
		} finally { recording.restore(); }
	});
});

test("a null judge skips the merge with no judge spawn, no judge usage line, and a null merge notice", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		{
			configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }], judge: { model: "p/judge" } } } });
			const h = makeHarness({ guard: true, tools: ["read"] });
			const recording = installControlledSpawn();
			try {
				const promise = runSubagent(h, cwd, { panel: "pair", task: "t", judge: null });
				await waitFor(() => recording.spawns.length === 1);
				emitAnswer(recording.spawns[0], "answer");
				const result = (await promise) as any;
				assert.equal(result.isError, false);
				assert.equal(recording.spawns.length, 1, "no judge spawn");
				assert.equal(result.details.judge, null);
				assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["merge-skipped"]);
				const text = result.content[0].text;
				assert.ok(text.includes("### [p/a (inherit)] completed\n\nanswer"));
				assert.equal(text.includes("- judge"), false);
			} finally { recording.restore(); }
		}
	});
});

test("the judge retries exactly once with identical input and a fresh snapshot", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer");
			await waitFor(() => recording.spawns.length === 2);
			const first = recording.spawns[1];
			failAnswer(first, "judge exploded");
			await waitFor(() => recording.spawns.length === 3);
			const second = recording.spawns[2];
			assert.equal(judgePromptOf(second), judgePromptOf(first), "identical prompt");
			assert.equal(flag(second.args, "--model"), flag(first.args, "--model"));
			assert.equal(flag(second.args, "--thinking"), flag(first.args, "--thinking"));
			assert.equal(flag(second.args, "--tools"), flag(first.args, "--tools"));
			assert.notEqual(second.options.env?.PI_GUARD_INHERIT, first.options.env?.PI_GUARD_INHERIT, "fresh snapshot per attempt");
			emitAnswer(second, "merged on retry");
			const result = (await promise) as any;
			assert.equal(result.isError, false);
			assert.equal(result.details.mergedOutput, "merged on retry");
			assert.equal(result.details.judge.attempts.length, 2);
			assert.equal(result.details.judge.attempts[0].stderr, "judge exploded");
			assert.equal(result.details.judge.attempts[0].output, "");
			assert.equal(result.details.judge.attempts[1].output, "merged on retry");
			const text = result.content[0].text;
			assert.ok(text.includes("(2 attempts)"));
			assert.ok(text.includes("Total: 2 turns"));
			assert.equal(h.emitted.filter((c) => c === "guard:subagent-snapshot-request").length, 3, "fresh snapshot per attempt");
		} finally { recording.restore(); }
	});
});

test("two failed judge attempts fall back to labeled sections and count both attempts", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer");
			await waitFor(() => recording.spawns.length === 2);
			failAnswer(recording.spawns[1], "first failure");
			await waitFor(() => recording.spawns.length === 3);
			failAnswer(recording.spawns[2], "second failure");
			const result = (await promise) as any;
			assert.equal(result.isError, false, "a survivor keeps the panel out of the error path");
			assert.equal(result.details.mergedOutput, null);
			assert.equal(result.details.judge.attempts.length, 2);
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["merge-failed"]);
			assert.equal(result.details.notices[0].reason, "second failure", "the notice carries the judge's failure reason");
			const text = result.content[0].text;
			assert.ok(text.includes("### [p/a (inherit)] completed\n\npanelist answer"));
			assert.ok(text.includes("- judge p/judge (inherit): no usage (2 attempts) failed: second failure"));
			assert.ok(text.includes("Total: 1 turn"));
		} finally { recording.restore(); }
	});
});

test("empty and whitespace-only exit-zero judge answers are failures that retry", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		for (const empty of ["", "   \n  "]) {
			panelConfig(agentDir, { judge: "p/judge" });
			const h = makeHarness({ guard: true, tools: ["read"] });
			const recording = installControlledSpawn();
			try {
				const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
				await waitFor(() => recording.spawns.length === 1);
				emitAnswer(recording.spawns[0], "panelist answer");
				await waitFor(() => recording.spawns.length === 2);
				emitAnswer(recording.spawns[1], empty);
				await waitFor(() => recording.spawns.length === 3);
				emitAnswer(recording.spawns[2], "real answer");
				const result = (await promise) as any;
				assert.equal(result.details.judge.attempts.length, 2);
				assert.equal(result.details.judge.attempts[0].output, empty, "raw attempt text is kept");
				assert.equal(result.details.mergedOutput, "real answer");
				assert.equal(result.content[0].text.includes("(no output)"), false, "empty is a failure, not a placeholder");
			} finally { recording.restore(); }
		}
	});
});

test("an emitted spawn error is a failed attempt and retries", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer");
			await waitFor(() => recording.spawns.length === 2);
			recording.spawns[1].child.emit("error", new Error("spawn ENOENT"));
			await waitFor(() => recording.spawns.length === 3);
			emitAnswer(recording.spawns[2], "merged after spawn error");
			const result = (await promise) as any;
			assert.equal(result.details.judge.attempts.length, 2);
			assert.equal(result.details.judge.attempts[0].errorMessage, "Failed to spawn subagent: spawn ENOENT");
			assert.equal(result.details.mergedOutput, "merged after spawn error");
		} finally { recording.restore(); }
	});
});

test("a synchronous spawn throw is a failed attempt and retries", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		let thrown = false;
		const recording = installControlledSpawn((spawn) => {
			if (!thrown && isJudgeSpawn(spawn)) {
				thrown = true;
				throw new Error("spawn threw synchronously");
			}
		});
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer");
			await waitFor(() => recording.spawns.length === 3, "the failed spawn plus the retry");
			emitAnswer(recording.spawns[2], "merged after throw");
			const result = (await promise) as any;
			assert.equal(result.details.judge.attempts.length, 2);
			assert.equal(result.details.judge.attempts[0].errorMessage, "Failed to spawn subagent: spawn threw synchronously");
			assert.equal(result.details.mergedOutput, "merged after throw");
		} finally { recording.restore(); }
	});
});

test("a guard refusal is a failed attempt that retries and then falls back", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer");
			setBootstrapPathOverride(path.join(agentDir, "missing-guard-bootstrap.ts"));
			const result = (await promise) as any;
			assert.equal(recording.spawns.length, 1, "a refused dispatch never spawns");
			assert.equal(result.details.judge.attempts.length, 2, "the refusal retries once");
			for (const attempt of result.details.judge.attempts) {
				assert.match(attempt.errorMessage, /^guard refused subagent dispatch: child startup gate not found/);
			}
			assert.equal(result.details.mergedOutput, null);
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["merge-failed"]);
			assert.ok(result.content[0].text.includes("### [p/a (inherit)] completed"));
		} finally {
			setBootstrapPathOverride(null);
			recording.restore();
		}
	});
});

test("a judge timeout is terminal, keeps partial output, and never retries", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer", { input: 7, output: 3, totalTokens: 10, cost: { total: 0.0002 } });
			await waitFor(() => recording.spawns.length === 2);
			const judgeChild = recording.spawns[1].child;
			judgeChild.stdout.emit("data", assistantLine("partial judge text", { input: 5, output: 1, totalTokens: 6, cost: { total: 0.0003 } }));
			t.mock.timers.tick(TEN_MINUTES_MS);
			assert.deepEqual(judgeChild.killedWith, ["SIGTERM"]);
			t.mock.timers.tick(KILL_GRACE_MS);
			assert.deepEqual(judgeChild.killedWith, ["SIGTERM", "SIGKILL"]);
			judgeChild.emit("close", null, "SIGKILL");
			const result = (await promise) as any;
			assert.equal(recording.spawns.length, 2, "a timeout never retries");
			assert.equal(result.details.judge.attempts.length, 1);
			assert.equal(result.details.judge.attempts[0].status, "failed");
			assert.equal(result.details.judge.attempts[0].terminationReason, "timeout");
			assert.equal(result.details.judge.attempts[0].exitCode, null);
			assert.equal(result.details.judge.attempts[0].terminationSignal, "SIGKILL");
			assert.equal(result.details.judge.attempts[0].errorMessage, "timed out after 10 minutes");
			assert.equal(result.details.judge.attempts[0].output, "partial judge text", "partial output is kept");
			assert.equal(result.details.judge.attempts[0].usage.input, 5);
			assert.equal(result.details.results[0].output, "panelist answer");
			assert.equal(result.details.mergedOutput, null);
			const text = result.content[0].text;
			assert.ok(text.includes("timed out after 10 minutes"));
			assert.ok(text.includes("### [p/a (inherit)] completed"));
			assert.ok(text.includes("- p/a (inherit): 1 turn ↑7 ↓3 $0.0002"));
			assert.equal(text.includes("(2 attempts)"), false);
		} finally { recording.restore(); }
	});
});

test("abort during the judge keeps panelists and the judge's partial output with a merge-aborted notice", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const controller = new AbortController();
			const promise = h.tools.get("subagent")!.execute("id", { panel: "pair", task: "t" }, controller.signal, undefined, toolCtx(cwd));
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer");
			await waitFor(() => recording.spawns.length === 2);
			recording.spawns[1].child.stdout.emit("data", assistantLine("partial judge text"));
			controller.abort();
			assert.deepEqual(recording.spawns[1].child.killedWith, ["SIGTERM"]);
			recording.spawns[1].child.emit("close", null, "SIGTERM");
			const result = (await promise) as any;
			assert.equal(result.isError, false);
			assert.equal(result.details.results[0].output, "panelist answer");
			assert.equal(result.details.judge.attempts.length, 1);
			assert.equal(result.details.judge.attempts[0].terminationReason, "aborted");
			assert.equal(result.details.judge.attempts[0].output, "partial judge text");
			assert.equal(result.details.mergedOutput, null);
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["merge-aborted"]);
			assert.ok(result.content[0].text.includes("### [p/a (inherit)] completed\n\npanelist answer"));
		} finally { recording.restore(); }
	});
});

test("an abort before the judge spawns preserves the answers", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const controller = new AbortController();
			const promise = h.tools.get("subagent")!.execute("id", { panel: "pair", task: "t" }, controller.signal, undefined, toolCtx(cwd));
			await waitFor(() => recording.spawns.length === 1);
			recording.spawns[0].child.stdout.emit("data", assistantLine("panelist answer"));
			recording.spawns[0].child.emit("close", 0);
			controller.abort();
			const result = (await promise) as any;
			assert.equal(recording.spawns.length, 1, "no judge spawn after the pre-spawn abort");
			assert.equal(result.details.results[0].output, "panelist answer");
			assert.equal(result.details.judge.attempts.length, 1);
			assert.equal(result.details.judge.attempts[0].terminationReason, "aborted");
			assert.equal(result.details.judge.attempts[0].errorMessage, "Subagent was aborted");
			assert.equal(result.details.mergedOutput, null);
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["merge-aborted"]);
		} finally { recording.restore(); }
	});
});

test("an abort after a failed judge attempt skips the retry and preserves the answers", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const controller = new AbortController();
			const promise = h.tools.get("subagent")!.execute("id", { panel: "pair", task: "t" }, controller.signal, undefined, toolCtx(cwd));
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer");
			await waitFor(() => recording.spawns.length === 2);
			recording.spawns[1].child.stderr.emit("data", "judge failed");
			recording.spawns[1].child.emit("close", 1);
			controller.abort();
			const result = (await promise) as any;
			assert.equal(recording.spawns.length, 2, "no retry after the abort");
			assert.equal(result.details.judge.attempts.length, 1);
			assert.equal(result.details.mergedOutput, null);
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["merge-aborted"]);
		} finally { recording.restore(); }
	});
});

test("totals include failed panelists and every attempt exactly once and never sum context tokens", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: { model: "p/judge" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 2);
			const a = recording.spawns.find((s) => flag(s.args, "--model") === "p/a")!;
			const b = recording.spawns.find((s) => flag(s.args, "--model") === "p/org/b")!;
			emitAnswer(a, "answer A", { input: 10, output: 1, totalTokens: 100, cost: { total: 0.001 } });
			b.child.stdout.emit("data", assistantLine("partial", { input: 5, output: 1, totalTokens: 50, cost: { total: 0.0005 } }));
			b.child.stderr.emit("data", "boom");
			b.child.emit("close", 1);
			await waitFor(() => recording.spawns.length === 3);
			failAnswer(recording.spawns[2], "judge first");
			await waitFor(() => recording.spawns.length === 4);
			emitAnswer(recording.spawns[3], "merged", { input: 2, output: 1, totalTokens: 20, cost: { total: 0.0002 } });
			const result = (await promise) as any;
			const text = result.content[0].text;
			assert.ok(text.includes("- p/a (inherit): 1 turn ↑10 ↓1 $0.0010"));
			assert.ok(text.includes("- p/org/b (inherit) failed: boom"));
			assert.ok(text.includes("usage: 1 turn ↑5 ↓1 $0.0005"));
			assert.ok(text.includes("- judge p/judge (inherit): 1 turn ↑2 ↓1 $0.0002 (2 attempts)"));
			assert.ok(text.includes("Total: 3 turns ↑17 ↓3 $0.0017"));
			const totalLine = text.split("\n").find((line) => line.startsWith("Total: "))!;
			assert.equal(/ctx:\d/.test(totalLine), false, "context tokens are never summed into the total");
		} finally { recording.restore(); }
	});
});

test("content caps the merged review while details keep it whole", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const big = "M".repeat(60 * 1024);
		const { result, recording } = await runAnsweredPanel(h, cwd, {}, { judge: big });
		try {
			assert.equal(result.details.mergedOutput, big, "details keep the full merged text");
			const text = result.content[0].text;
			assert.ok(text.includes("[Output truncated: 10240 bytes omitted."));
			assert.equal(text.includes(big), false);
		} finally { recording.restore(); }
	});
});

test("nonconforming but nonempty judge prose remains the merged content", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const { result, recording } = await runAnsweredPanel(h, cwd, {}, { judge: "Here is a plain prose merge with no section headings." });
		try {
			assert.equal(result.details.mergedOutput, "Here is a plain prose merge with no section headings.");
			assert.ok(result.content[0].text.includes("Here is a plain prose merge"));
		} finally { recording.restore(); }
	});
});

test("streaming updates keep panelists in results and put the judge at the top level", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const updates: any[] = [];
			const promise = h.tools.get("subagent")!.execute(
				"id",
				{ panel: "pair", task: "t" },
				undefined,
				(partial: any) => updates.push(partial),
				toolCtx(cwd),
			);
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "panelist answer");
			await waitFor(() => recording.spawns.length === 2);
			recording.spawns[1].child.stdout.emit("data", assistantLine("judge streaming"));
			emitAnswer(recording.spawns[1], "final merge");
			const result = (await promise) as any;
			assert.ok(updates.length > 0);
			for (const update of updates) {
				for (const panelist of update.details.results) assert.equal(panelist.model, "p/a", "results stay panelists");
				if (update.details.judge) assert.equal(update.details.judge.agent, "judge");
			}
			assert.ok(updates.some((update) => update.details.judge !== null), "judge updates reach the top-level judge");
			assert.equal(result.details.judge.output, "final merge");
			assert.equal(result.details.results.length, 1);
		} finally { recording.restore(); }
	});
});

// ── Panel renderer (display of the finished and running result) ────────────
// The theme stub makes every role visible in the rendered text, so an exact
// assertion pins both the content and which lines are dimmed.
const renderTheme = {
	fg: (role: string, value: string) => `[${role}]${value}`,
	bold: (value: string) => `[bold]${value}`,
} as any;

function stripAnsi(text: string): string {
	return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function renderPanel(
	h: Harness,
	result: unknown,
	options: { expanded: boolean; isPartial?: boolean; keyHint?: (keybinding: string, description: string) => string },
	width = 160,
): string[] {
	const tool = h.tools.get("subagent");
	assert.ok(tool?.renderResult, "subagent renderResult is registered");
	const keyHint = options.keyHint ?? ((keybinding, description) => `[${keybinding}: ${description}]`);
	const component = tool.renderResult!(
		result as any,
		{ expanded: options.expanded, isPartial: options.isPartial ?? false },
		renderTheme,
		{ keyHint } as any,
	);
	return (component.render(width) as string[]).map((line) => stripAnsi(line).trimEnd());
}

function renderCallLines(h: Harness, args: unknown, context: Record<string, unknown> = {}, width = 160): string[] {
	const tool = h.tools.get("subagent");
	assert.ok(tool?.renderCall, "subagent renderCall is registered");
	const component = tool.renderCall!(args as any, renderTheme, context as any);
	return (component.render(width) as string[]).map((line) => stripAnsi(line).trimEnd());
}

/** Start a controlled panel run, optionally capturing its streaming emits. */
function startPanelRun(
	h: Harness,
	cwd: string,
	updates?: any[],
): { recording: ReturnType<typeof installControlledSpawn>; promise: Promise<any> } {
	const recording = installControlledSpawn();
	const promise = h.tools.get("subagent")!.execute(
		"id",
		{ panel: "pair", task: "shared task" },
		undefined,
		updates ? (partial: any) => updates.push(partial) : undefined,
		toolCtx(cwd),
	) as Promise<any>;
	return { recording, promise };
}

test("the collapsed panel row reproduces the merged content with only metadata lines dimmed", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const { result, recording } = await runAnsweredPanel(h, cwd);
		try {
			assert.equal(result.content[0].text.includes("\u001b"), false, "model-facing content stays ANSI-free");
			assert.deepEqual(renderPanel(h, result, { expanded: false }), [
				"[success]✓ [dim]Panel pair (1 model; judge: p/judge (inherit))",
				"[dim]single-model-merge: only p/a (inherit) answered",
				"",
				"merged review",
				"",
				"[dim]- p/a (inherit): 1 turn ↑1 ↓1 $0.0001 ctx:2",
				"[dim]- judge p/judge (inherit): 1 turn ↑1 ↓1 $0.0001",
				"",
				"[dim]Total: 2 turns ↑2 ↓2 $0.0002",
				"[muted]([app.tools.expand: to expand][muted])",
			]);
		} finally { recording.restore(); }
	});
});

test("collapsed modes render the injected keyHint for a rebound expand key", () => {
	const h = makeHarness({ guard: true, tools: ["read"] });
	const calls: Array<[string, string]> = [];
	const keyHint = (keybinding: string, description: string) => {
		calls.push([keybinding, description]);
		return "[dim]Alt+E[muted] to expand";
	};
	const expectedHint = "[muted]([dim]Alt+E[muted] to expand[muted])";
	const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
	const baseChild = {
		agent: "worker",
		agentSource: "user",
		model: "p/a",
		task: "do work",
		status: "completed",
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: emptyUsage,
	};

	const panelFixture = {
		content: [{ type: "text", text: "Panel pair\n\nok" }],
		details: {
			mode: "panel",
			agentScope: "user",
			projectAgentsDir: null,
			panel: { name: "pair", panelists: [{ model: "p/a" }], judge: null },
			notices: [],
			mergedOutput: "ok",
			judge: null,
			results: [baseChild],
		},
	};
	const singleFixture = {
		content: [{ type: "text", text: "ok" }],
		details: {
			mode: "single",
			agentScope: "user",
			projectAgentsDir: null,
			results: [{
				...baseChild,
				messages: [{
					role: "assistant",
					content: Array.from({ length: 11 }, (_, i) => ({ type: "text", text: `line ${i + 1}` })),
				}],
			}],
		},
	};
	const chainFixture = {
		content: [{ type: "text", text: "ok" }],
		details: {
			mode: "chain",
			agentScope: "user",
			projectAgentsDir: null,
			results: [{ ...baseChild, step: 1 }],
		},
	};
	const parallelFixture = {
		content: [{ type: "text", text: "ok" }],
		details: {
			mode: "parallel",
			agentScope: "user",
			projectAgentsDir: null,
			results: [baseChild],
		},
	};

	for (const [mode, fixture] of [
		["panel", panelFixture],
		["single", singleFixture],
		["chain", chainFixture],
		["parallel", parallelFixture],
	] as const) {
		const lines = renderPanel(h, fixture, { expanded: false, keyHint });
		assert.equal(lines.at(-1), expectedHint, `${mode} collapsed row should end with rebound expand hint`);
	}

	assert.deepEqual(calls, [
		["app.tools.expand", "to expand"],
		["app.tools.expand", "to expand"],
		["app.tools.expand", "to expand"],
		["app.tools.expand", "to expand"],
	]);
});

test("the expanded panel row shows the merged review, one section per panelist, the judge, and the total", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const { result, recording } = await runAnsweredPanel(h, cwd);
		try {
			assert.deepEqual(renderPanel(h, result, { expanded: true }), [
				"[success]✓ [toolTitle][bold]Panel pair[muted] (1 model; judge: p/judge (inherit))",
				"[dim]single-model-merge: only p/a (inherit) answered",
				"",
				"[dim]Task: shared task",
				"",
				"[muted]─── merged review ───",
				"merged review",
				"",
				"[muted]─── [accent]p/a (inherit) [success]✓",
				"",
				"panelist answer",
				"[dim]1 turn ↑1 ↓1 $0.0001 ctx:2",
				"",
				"[muted]─── [accent]judge p/judge (inherit) [success]✓",
				"",
				"merged review",
				"[dim]1 turn ↑1 ↓1 $0.0001",
				"",
				"[dim]Total: 2 turns ↑2 ↓2 $0.0002",
			]);
		} finally { recording.restore(); }
	});
});

for (const outcome of ["disabled", "failed", "partial", "no-survivors"] as const) {
	test(`shared-model panel seats keep agent attribution in content and UI: ${outcome}`, async () => {
		await withIsolatedAgents(async (cwd, agentDir) => {
			panelConfig(agentDir, {
				panelists: [{ agent: "reviewer", model: "p/shared" }, { agent: "researcher", model: "p/shared" }],
				judge: outcome === "disabled" || outcome === "no-survivors" ? null : "p/judge",
			});
			for (const agent of ["reviewer", "researcher"]) {
				distinctiveAgent(path.join(agentDir, "agents"), agent, `Seat ${agent}`);
			}
			const h = makeHarness({ guard: true, tools: ["read"] });
			const updates: any[] = [];
			const { recording, promise } = startPanelRun(h, cwd, updates);
			try {
				await waitFor(() => recording.spawns.length === 2);
				const seat = (agent: string) => recording.spawns.find((spawn) =>
					fs.readFileSync(flag(spawn.args, "--append-system-prompt")!, "utf8").includes(`Seat ${agent}`),
				);
				const reviewer = seat("reviewer");
				const researcher = seat("researcher");
				assert.ok(reviewer, "reviewer seat spawned");
				assert.ok(researcher, "researcher seat spawned");
				reviewer.child.stdout.emit("data", assistantLine("partial seat answer"));
				await waitFor(() => updates.some((u) => u.details.results[0].messages.length > 0));
				// Render before either seat finishes: the second has not emitted anything.
				const running = updates.at(-1);
				const runningCollapsed = renderPanel(h, running, { expanded: false, isPartial: true }).join("\n");
				const runningExpanded = renderPanel(h, running, { expanded: true, isPartial: true }).join("\n");
				if (outcome === "no-survivors") failAnswer(reviewer, "reviewer failed");
				else emitAnswer(reviewer, "reviewer answer");
				if (outcome === "partial" || outcome === "no-survivors") failAnswer(researcher, "researcher failed");
				else emitAnswer(researcher, "researcher answer");
				if (outcome === "failed") {
					await waitFor(() => recording.spawns.length === 3);
					failAnswer(recording.spawns[2], "judge failed");
					await waitFor(() => recording.spawns.length === 4);
					failAnswer(recording.spawns[3], "judge failed again");
				} else if (outcome === "partial") {
					await waitFor(() => recording.spawns.length === 3);
					emitAnswer(recording.spawns[2], "merged answer");
				}
				const result = await promise;
				const text = result.content[0].text;
				const expanded = renderPanel(h, result, { expanded: true }).join("\n");
				for (const agent of ["reviewer", "researcher"]) {
					const label = `p/shared (${agent}, inherit)`;
					assert.ok(runningCollapsed.includes(`[accent]${label}`), runningCollapsed);
					assert.ok(runningExpanded.includes(`[accent]${label}`), runningExpanded);
					assert.ok(expanded.includes(`[accent]${label}`), expanded);
					assert.ok(text.includes(`- ${label}`), "usage/failure line identifies the agent");
					if (outcome !== "partial") assert.ok(text.includes(`### [${label}]`), text);
				}
				if (outcome === "partial") {
					assert.ok(text.includes("single-model-merge: only p/shared (reviewer, inherit) answered"));
					assert.ok(text.includes("panelists failed: p/shared (researcher, inherit) (researcher failed)"));
				} else if (outcome === "no-survivors") {
					assert.ok(text.includes("all 2 panelists failed: p/shared (reviewer, inherit) (reviewer failed); p/shared (researcher, inherit) (researcher failed)"));
				}
			} finally { recording.restore(); }
		});
	});
}

test("a running panel derives progress from details, marking pending models and the judge", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: { model: "p/judge" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const updates: any[] = [];
		const { recording, promise } = startPanelRun(h, cwd, updates);
		try {
			await waitFor(() => recording.spawns.length === 2, "both panelists spawn");
			const a = recording.spawns.find((spawn) => flag(spawn.args, "--model") === "p/a")!;
			a.child.stdout.emit("data", assistantLine("partial a"));
			await waitFor(() => updates.length > 0, "no streamed update");
			const update = updates[updates.length - 1];
			assert.deepEqual(renderPanel(h, update, { expanded: false, isPartial: true }), [
				"[warning]⏳ [toolTitle][bold]Panel pair[muted] (2 models; judge: p/judge (inherit))[accent] 0/2 done, 2 running, 0 pending",
				"[warning]⏳ [accent]p/a (inherit)",
				"[warning]⏳ [accent]p/org/b (inherit)",
			]);
			assert.deepEqual(renderPanel(h, update, { expanded: true, isPartial: true }), [
				"[warning]⏳ [toolTitle][bold]Panel pair[muted] (2 models; judge: p/judge (inherit))",
				"",
				"[dim]Task: shared task",
				"",
				"[muted]─── [accent]p/a (inherit) [warning]⏳",
				"",
				"partial a",
				"",
				"[muted]─── [accent]p/org/b (inherit) [warning]⏳",
				"",
				"[dim]Total: 1 turn ↑1 ↓1 $0.0001",
			]);
			for (const spawn of recording.spawns) emitAnswer(spawn, `${flag(spawn.args, "--model")} answer`);
			await waitFor(() => recording.spawns.length === 3, "judge never spawned");
			emitAnswer(recording.spawns[2], "merged review");
			await promise;
		} finally { recording.restore(); }
	});
});

test("a streaming parallel update counts a running task as running, never as done", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		const updates: any[] = [];
		try {
			const tasks = Array.from({ length: 5 }, (_, i) => ({ agent: "scout", task: `t${i}` }));
			const promise = h.tools.get("subagent")!.execute(
				"id",
				{ tasks },
				undefined,
				(partial: any) => updates.push(partial),
				toolCtx(cwd),
			) as Promise<any>;
			await waitFor(() => recording.spawns.length === 4, "four tasks spawn under the concurrency limit");
			recording.spawns[0].child.stdout.emit("data", assistantLine("partial answer"));
			await waitFor(() => updates.length > 0, "no streamed update");
			const update = updates[updates.length - 1];
			const statuses = update.details.results.map((r: any) => r.status);
			assert.equal(statuses.filter((s: string) => s === "running").length, 4, "the dispatched tasks are running");
			assert.equal(statuses.filter((s: string) => s === "pending").length, 1, "only the queued task stays pending");
			assert.match(update.content[0].text, /^Parallel: 0\/5 done, 4 running, 1 pending/);
			for (const spawn of recording.spawns) emitAnswer(spawn, "answer");
			await waitFor(() => recording.spawns.length === 5, "the fifth task never spawned");
			emitAnswer(recording.spawns[4], "answer");
			await promise;
		} finally { recording.restore(); }
	});
});

test("an unmerged panel skips the merge slot and marks the judge failed with each attempt", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: { model: "p/judge" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const { recording, promise } = startPanelRun(h, cwd);
		try {
			await waitFor(() => recording.spawns.length === 2, "both panelists spawn");
			for (const spawn of recording.spawns) emitAnswer(spawn, `${flag(spawn.args, "--model")} answer`);
			await waitFor(() => recording.spawns.length === 3, "judge never spawned");
			failAnswer(recording.spawns[2], "judge exploded");
			await waitFor(() => recording.spawns.length === 4, "judge retry never spawned");
			failAnswer(recording.spawns[3], "judge exploded again");
			const lines = renderPanel(h, await promise, { expanded: true });
			assert.deepEqual(lines, [
				"[warning]◐ [toolTitle][bold]Panel pair[muted] (2 models; judge: p/judge (inherit))",
				"[dim]merge-failed: judge exploded again",
				"",
				"[dim]Task: shared task",
				"",
				"[muted]─── [accent]p/a (inherit) [success]✓",
				"",
				"p/a answer",
				"[dim]1 turn ↑1 ↓1 $0.0001 ctx:2",
				"",
				"[muted]─── [accent]p/org/b (inherit) [success]✓",
				"",
				"p/org/b answer",
				"[dim]1 turn ↑1 ↓1 $0.0001 ctx:2",
				"",
				"[muted]─── [accent]judge p/judge (inherit) [error]✗[muted] (2 attempts)",
				"[muted]attempt 1",
				"[dim]Error: judge exploded",
				"[muted]attempt 2",
				"[dim]Error: judge exploded again",
				"[dim]no usage",
				"",
				"[dim]Total: 2 turns ↑2 ↓2 $0.0002",
			]);
			assert.equal(lines.some((line) => line.includes("merged review")), false, "the merge slot is skipped");
		} finally { recording.restore(); }
	});
});

test("the judge retry is labeled and each attempt keeps its error", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const { recording, promise } = startPanelRun(h, cwd);
		try {
			await waitFor(() => recording.spawns.length === 1, "panelist never spawned");
			emitAnswer(recording.spawns[0], "panelist answer");
			await waitFor(() => recording.spawns.length === 2, "judge never spawned");
			failAnswer(recording.spawns[1], "judge exploded");
			await waitFor(() => recording.spawns.length === 3, "judge retry never spawned");
			emitAnswer(recording.spawns[2], "merged review attempt");
			assert.deepEqual(renderPanel(h, await promise, { expanded: true }), [
				"[success]✓ [toolTitle][bold]Panel pair[muted] (1 model; judge: p/judge (inherit))",
				"[dim]single-model-merge: only p/a (inherit) answered",
				"",
				"[dim]Task: shared task",
				"",
				"[muted]─── merged review ───",
				"merged review attempt",
				"",
				"[muted]─── [accent]p/a (inherit) [success]✓",
				"",
				"panelist answer",
				"[dim]1 turn ↑1 ↓1 $0.0001 ctx:2",
				"",
				"[muted]─── [accent]judge p/judge (inherit) [success]✓[muted] (2 attempts)",
				"[muted]attempt 1",
				"[dim]Error: judge exploded",
				"[muted]attempt 2",
				"",
				"merged review attempt",
				"[dim]1 turn ↑1 ↓1 $0.0001",
				"",
				"[dim]Total: 2 turns ↑2 ↓2 $0.0002",
			]);
		} finally { recording.restore(); }
	});
});

test("a panel with no panelist results falls back to the model-facing content", () => {
	const h = makeHarness();
	const result = {
		content: [{ type: "text", text: "Panel (unknown): preflight failure" }],
		details: {
			mode: "panel",
			agentScope: "user",
			projectAgentsDir: null,
			panel: undefined,
			results: [],
			judge: null,
			notices: [],
			mergedOutput: null,
		},
	};
	assert.deepEqual(renderPanel(h, result, { expanded: false }), ["Panel (unknown): preflight failure"]);
	assert.deepEqual(renderPanel(h, result, { expanded: true }), ["Panel (unknown): preflight failure"]);
});

test("streaming panel emits carry no notices; the finished result carries the real ones", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: { model: "p/judge" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });

		// One survivor then a failed merge: merge-failed must not appear mid-run.
		{
			const updates: any[] = [];
			const { recording, promise } = startPanelRun(h, cwd, updates);
			try {
				await waitFor(() => recording.spawns.length === 2, "both panelists spawn");
				const panelistA = recording.spawns.find((spawn) => flag(spawn.args, "--model") === "p/a")!;
				// A streamed child is still running: the slot keeps that status until the
				// final result lands, so a mid-run row never counts it done.
				panelistA.child.stdout.emit("data", assistantLine("partial a"));
				await waitFor(() => updates.length > 0, "no streamed update");
				assert.equal(
					updates[updates.length - 1].details.results[0].status,
					"running",
					"a panelist that has only streamed stays running",
				);
				emitAnswer(panelistA, "answer A");
				failAnswer(recording.spawns.find((spawn) => flag(spawn.args, "--model") === "p/org/b")!, "b exploded");
				await waitFor(() => recording.spawns.length === 3, "judge never spawned");
				failAnswer(recording.spawns[2], "judge exploded");
				await waitFor(() => recording.spawns.length === 4, "judge retry never spawned");
				failAnswer(recording.spawns[3], "judge exploded");
				const result = await promise;
				assert.ok(updates.length > 0, "at least one streaming emit");
				for (const update of updates) assert.deepEqual(update.details.notices, [], "mid-run notices stay empty");
				assert.deepEqual(result.details.notices.map((notice: any) => notice.kind), ["merge-failed"]);
			} finally { recording.restore(); }
		}

		// Every panelist fails: no-survivors must not appear before the run ends.
		{
			const updates: any[] = [];
			const { recording, promise } = startPanelRun(h, cwd, updates);
			try {
				await waitFor(() => recording.spawns.length === 2, "both panelists spawn");
				for (const spawn of recording.spawns) failAnswer(spawn, "panelist exploded");
				const result = await promise;
				assert.ok(updates.length > 0, "at least one streaming emit");
				for (const update of updates) assert.deepEqual(update.details.notices, [], "mid-run notices stay empty");
				assert.deepEqual(result.details.notices.map((notice: any) => notice.kind), ["no-survivors"]);
			} finally { recording.restore(); }
		}
	});
});

// ── Child lifecycle: timeout, escalation, signal exits, and abort ─────────────

test("the ten-minute timeout sends SIGTERM then SIGKILL five seconds later while killed is true", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: null });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			const child = recording.spawns[0].child;
			t.mock.timers.tick(TEN_MINUTES_MS);
			assert.deepEqual(child.killedWith, ["SIGTERM"]);
			assert.equal(child.killed, true, "SIGTERM already set killed, so escalation must not rely on it");
			t.mock.timers.tick(KILL_GRACE_MS);
			assert.deepEqual(child.killedWith, ["SIGTERM", "SIGKILL"]);
			child.emit("close", null, "SIGKILL");
			const result = (await promise) as any;
			assert.equal(result.isError, true);
			assert.equal(result.details.results[0].status, "failed");
			assert.equal(result.details.results[0].terminationReason, "timeout");
			assert.equal(result.details.results[0].exitCode, null);
			assert.equal(result.details.results[0].errorMessage, "timed out after 10 minutes");
			assert.equal(result.details.results[0].terminationSignal, "SIGKILL");
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["no-survivors"]);
			assert.ok(result.content[0].text.includes("timed out after 10 minutes"));
		} finally { recording.restore(); }
	});
});

test("a real exit during the grace period prevents SIGKILL", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: null });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			const child = recording.spawns[0].child;
			t.mock.timers.tick(TEN_MINUTES_MS);
			assert.deepEqual(child.killedWith, ["SIGTERM"]);
			child.emit("exit", null, "SIGTERM");
			t.mock.timers.tick(KILL_GRACE_MS);
			assert.deepEqual(child.killedWith, ["SIGTERM"], "an actual exit cancels the escalation");
			child.emit("close", null, "SIGTERM");
			const result = (await promise) as any;
			assert.equal(result.details.results[0].status, "failed");
			assert.equal(result.details.results[0].terminationReason, "timeout");
			assert.equal(result.details.results[0].exitCode, null);
		} finally { recording.restore(); }
	});
});

test("a null-code signal close is a failed result, never a success", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: null });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			recording.spawns[0].child.emit("close", null, "SIGKILL");
			const result = (await promise) as any;
			assert.equal(result.isError, true);
			assert.equal(result.details.results[0].status, "failed");
			assert.equal(result.details.results[0].exitCode, null);
			assert.equal(result.details.results[0].terminationSignal, "SIGKILL");
			assert.equal(result.details.results[0].terminationReason, undefined);
		} finally { recording.restore(); }
	});
});

test("normal completion clears the timeout timer and the kill listeners", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: null });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t" });
			await waitFor(() => recording.spawns.length === 1);
			const child = recording.spawns[0].child;
			emitAnswer(recording.spawns[0], "done");
			const result = (await promise) as any;
			assert.equal(result.isError, false);
			assert.equal(child.listenerCount("exit"), 0, "the kill controller removed its exit listener");
			t.mock.timers.tick(TEN_MINUTES_MS + KILL_GRACE_MS);
			assert.deepEqual(child.killedWith, []);
		} finally { recording.restore(); }
	});
});

test("legacy single, tasks, and chain modes never acquire the ten-minute timer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withIsolatedAgents(async (cwd, agentDir) => {
		declaredAgent(path.join(agentDir, "agents"), "plain", "read");
		const h = makeHarness({ guard: true, tools: ["read"] });
		for (const params of [
			{ agent: "plain", task: "x" },
			{ tasks: [{ agent: "plain", task: "x" }] },
			{ chain: [{ agent: "plain", task: "x" }] },
		]) {
			const recording = installControlledSpawn();
			try {
				const promise = runSubagent(h, cwd, params);
				await waitFor(() => recording.spawns.length === 1);
				emitAnswer(recording.spawns[0], "done");
				const result = await promise;
				assert.notEqual(result.isError, true);
				t.mock.timers.tick(TEN_MINUTES_MS + KILL_GRACE_MS);
				assert.deepEqual(recording.spawns[0].child.killedWith, []);
			} finally { recording.restore(); }
		}
	});
});

test("abort uses the same functioning escalation path", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: null });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const controller = new AbortController();
			const promise = h.tools.get("subagent")!.execute("id", { panel: "pair", task: "t" }, controller.signal, undefined, toolCtx(cwd));
			await waitFor(() => recording.spawns.length === 1);
			const child = recording.spawns[0].child;
			controller.abort();
			assert.deepEqual(child.killedWith, ["SIGTERM"]);
			t.mock.timers.tick(KILL_GRACE_MS);
			assert.deepEqual(child.killedWith, ["SIGTERM", "SIGKILL"]);
			child.emit("close", null, "SIGTERM");
			const result = (await promise) as any;
			assert.equal(result.isError, true, "an aborted dispatch is an error result");
			assert.equal(result.details.results[0].status, "aborted");
			assert.equal(result.details.results[0].terminationReason, "aborted");
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["no-survivors"]);
		} finally { recording.restore(); }
	});
});

test("harness event unsubscription works and snapshot acknowledgements are correlated", () => {
	const h = makeHarness({ guard: true });
	let calls = 0;
	const off = h.events.on("test", () => calls++);
	h.events.emit("test", {});
	off();
	h.events.emit("test", {});
	assert.equal(calls, 1);
	const acks: unknown[] = [];
	h.events.on("guard:subagent-snapshot-ack", (ack) => acks.push(ack));
	h.events.emit("guard:subagent-snapshot-request", { version: 1, id: "correlated" });
	assert.deepEqual(acks, [{ version: 1, id: "correlated", ok: true, profile: "readonly" }]);
});

test("panel validation names the config file when no preset is usable", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installRecordingSpawn();
		const configPath = path.join(agentDir, "subagent.json");
		try {
			// No config at all: the error has to say where a preset would go.
			const missing = await runSubagent(h, cwd, { panel: "review", task: "x" }, { scopedModels });
			assert.equal(missing.isError, true);
			assert.match(missing.content[0].text, /No panel presets are configured\./);
			assert.ok(missing.content[0].text.includes(configPath), "names the config file to create");
			assert.match(missing.content[0].text, /"panels" object/);
			assert.match(missing.content[0].text, /1 to 4 entries/);

			// Presets configured but rejected: name the file and the reasons.
			configure(agentDir, { panels: { broken: { panelists: [] } } });
			const ignored = await runSubagent(h, cwd, { panel: "broken", task: "x" }, { scopedModels });
			assert.equal(ignored.isError, true);
			assert.match(ignored.content[0].text, /No usable panel preset "broken"/);
			assert.match(ignored.content[0].text, /configuration was rejected/);
			assert.ok(ignored.content[0].text.includes(configPath), "names the config file that holds the ignored preset");
			assert.match(ignored.content[0].text, /"panelists" should contain 1 to 4 entries/);

			// A configured preset still reports its name and the file it came from.
			configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }] } } });
			const unknown = await runSubagent(h, cwd, { panel: "missing", task: "x" }, { scopedModels });
			assert.match(unknown.content[0].text, /Unknown panel "missing"\. Configured presets: pair/);
			assert.ok(unknown.content[0].text.includes(`(from ${configPath})`), "names where the presets come from");

			assert.equal(recording.spawns.length, 0, "no validation failure spawns a child");
		} finally { recording.restore(); }
	});
});

test("panel template requires preset and task and uses positional expansion without guessing a default", () => {
	const template = readPromptTemplate("panel.md");
	assert.ok(template.includes('argument-hint: "<preset> <text>"'));
	assert.ok(template.includes("Preset: $1"));
	assert.ok(template.includes("Task: ${@:2}"));
	assert.ok(template.includes("subagent({panel, task})"));
	assert.ok(template.includes("Do not rewrite the expanded task"));
	assert.ok(template.includes("tool-description catalog"));
	assert.ok(template.includes("Never guess a default preset"));
	assert.ok(template.includes("subagent.json"), "the no-preset path says where presets are configured");
});

test("review-panel template targets the review preset, resolves the current PR, and stops at the review", () => {
	const template = readPromptTemplate("review-panel.md");
	assert.ok(template.includes('argument-hint: "[<PR number or URL>] [focus]"'));
	assert.ok(template.includes("Requested: $@"), "expands the whole argument list");
	assert.ok(template.includes("argument text after `Requested:`"), "reads the leading token from the argument text, not its label");
	assert.ok(template.includes('subagent({panel: "review", task})'), "names the review preset");
	assert.ok(template.includes("never substitute one silently"), "a missing review preset is reported, not replaced");
	assert.ok(template.includes("no positional argument reads the current branch's PR"), "resolves the current branch's PR when no argument names one");
	assert.ok(template.includes("Never run the panel against a guessed target"));
	assert.ok(template.includes("pr view --json number,title,url,headRefOid"), "one call resolves the repository, number, title, and head SHA");
	assert.ok(template.includes('subcommand `log` and args `["-n", "1", "--format=%H"]`'), "the local sha comes from git log with an explicit format");
	assert.ok(!template.includes("Do not add `--oneline`"), "no longer depends on the default log output's first line");
	assert.ok(template.includes("headRefOid"), "the local sha is compared with the PR head sha");
	assert.ok(!template.includes("subcommand `status`"), "git status never prints a commit sha");
	assert.ok(template.includes("if the `log` call fails"), "an unreadable local HEAD sends panelists to GitHub");
	assert.ok(template.includes("delete the `<extra review focus>` line"), "an empty focus deletes the contract line");
	assert.ok(template.includes("reports no uncommitted changes"), "a dirty tree falls back to reading from GitHub");
	assert.ok(template.includes("`pr diff` for the change set"), "each panelist fetches the diff itself");
	assert.ok(template.includes("Stay read-only"), "panelists cannot build or test");
	assert.ok(template.includes("do not add a verdict line"), "no verdict, because the merge emits findings");
	assert.ok(template.includes("Do not start fixing anything"), "the command stops at the review");
});

test("scout-grill template scouts first, interviews via grill-me, and gates planning behind confirmation", () => {
	const template = readPromptTemplate("scout-grill.md");
	assert.ok(template.includes('argument-hint: "[<task>]"'));
	assert.ok(template.includes("Task: $@"));
	assert.ok(template.includes("If the task above is empty"), "handles omitted task argument");
	assert.ok(template.includes("already under discussion in this session"), "uses clear session task when omitted");
	assert.ok(template.includes('agent: "scout"'), "scouts as a subagent in single mode");
	assert.ok(template.includes("grill-me"), "follows the grill-me skill");
	assert.ok(template.includes("SKILL.md"), "reads SKILL.md when listed");
	assert.ok(template.includes("ask_user_question"), "interviews and confirms via ask_user_question");
	assert.ok(template.includes("`scout` or `researcher`"), "dispatches read-only subagents for new factual gaps");
	assert.ok(template.includes("Do NOT dispatch `planner` or `worker` until"), "gates planner and worker before selection");
	for (const option of ["Plan only", "Plan + implement", "Plan + implement + review", "Stop here"]) {
		assert.ok(template.includes(option), `offers ${option} option`);
	}
	assert.ok(template.includes("checking `{previous}` against the task and settled design"), "review option checks against settled design");
	assert.ok(template.includes("free-text feedback"), "revises and re-asks on free-text feedback");
});

test("plan workflow templates drop scout, share session handoff, and match single or chain structure", () => {
	for (const retired of ["scout-plan.md", "scout-plan-implement.md", "scout-plan-implement-review.md"]) {
		assert.equal(
			fs.existsSync(new URL(`../extensions/subagent/prompts/${retired}`, import.meta.url)),
			false,
			`retired prompt ${retired} is removed`,
		);
	}

	const plan = readPromptTemplate("plan.md");
	const planImplement = readPromptTemplate("plan-implement.md");
	const planImplementReview = readPromptTemplate("plan-implement-review.md");

	for (const [name, template] of [
		["plan.md", plan],
		["plan-implement.md", planImplement],
		["plan-implement-review.md", planImplementReview],
	] as const) {
		assert.ok(template.includes('argument-hint: "[<task>]"'), `${name} declares optional task argument-hint`);
		assert.ok(template.includes("Task: $@"), `${name} expands task`);
		assert.ok(template.includes("If the task above is empty"), `${name} falls back when task is empty`);
		assert.ok(template.includes("scout report or settled design"), `${name} hands off session context`);
		assert.equal(template.includes('agent: "scout"'), false, `${name} does not invoke scout`);
		assert.equal(/\bthe `scout` agent\b/i.test(template), false, `${name} has no scout step`);
	}

	assert.ok(plan.includes('{agent: "planner", task}'), "plan.md uses single mode with planner");
	assert.ok(plan.includes("Relay the planner's output verbatim"), "plan.md relays planner output verbatim");
	assert.ok(plan.includes("Do NOT implement: return the plan only."), "plan.md stops after planning");
	assert.equal(plan.includes("chain"), false, "plan.md is not a chain");
	assert.equal(plan.includes("worker"), false, "plan.md does not invoke worker");

	assert.ok(planImplement.includes("chain"), "plan-implement.md runs a chain");
	assert.ok(planImplement.includes("{previous}"), "plan-implement.md passes plan via {previous}");
	assert.ok(planImplement.includes("`planner` agent"), "plan-implement.md includes planner");
	assert.ok(planImplement.includes("`worker` agent"), "plan-implement.md includes worker");
	assert.equal(planImplement.includes("reviewer"), false, "plan-implement.md has no reviewer");

	assert.ok(planImplementReview.includes("chain"), "plan-implement-review.md runs a chain");
	assert.ok(planImplementReview.includes("{previous}"), "plan-implement-review.md uses {previous}");
	assert.ok(planImplementReview.includes("every `{previous}` occurrence"), "plan-implement-review.md notes literal {previous} substitution");
	assert.ok(planImplementReview.includes("`planner` agent"), "plan-implement-review.md includes planner");
	assert.ok(planImplementReview.includes("`worker` agent"), "plan-implement-review.md includes worker");
	assert.ok(planImplementReview.includes("`reviewer` agent"), "plan-implement-review.md includes reviewer");
	assert.ok(
		planImplementReview.includes("against the task and any settled design"),
		"plan-implement-review.md checks against task and settled design",
	);
});

test("failure evidence lists every distinct diagnosis, and nothing when there is none", () => {
	const base = {
		agent: "scout",
		agentSource: "user",
		task: "t",
		status: "failed",
		exitCode: 1,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
	} as any;
	const assistant = [{ role: "assistant", content: [{ type: "text", text: "partial answer" }] }] as any;

	assert.equal(getFailureEvidence({ ...base }), "(no output)");
	assert.equal(
		getFailureEvidence({ ...base, errorMessage: "boom", stderr: "boom", terminationSignal: "SIGKILL" }),
		"Error: boom\n\nSignal: SIGKILL",
		"identical text is reported once",
	);
	assert.equal(
		getFailureEvidence({ ...base, errorMessage: "boom", stderr: "details", messages: assistant }),
		"Error: boom\n\nstderr: details\n\nAssistant output: partial answer",
		"every distinct diagnosis is kept, in order",
	);
	assert.equal(getFailureSummary({ ...base, stderr: "details" }), "details");
	assert.equal(getFailureSummary({ ...base, terminationSignal: "SIGKILL" }), "Terminated by signal SIGKILL");
});

test("model-visible output is capped at pi's read limits and points at the tool details", () => {
	const small = "one\ntwo\n";
	assert.equal(truncateModelOutput(small), small, "a short answer is returned unchanged");

	const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${"x".repeat(40)}`).join("\n");
	const capped = truncateModelOutput(lines);
	assert.ok(capped.length < lines.length, "an oversized answer is capped");
	assert.ok(capped.startsWith("line 1 "), "the head is kept");
	assert.ok(capped.includes("line 3000") === false, "the tail is dropped");
	assert.match(capped, /\n\n\[Output truncated: \d+ bytes omitted\. Full output preserved in tool details\.\]$/);
});

test("a spawn failure in single mode is a failed result that names the real error", async () => {
	await withIsolatedAgents(async (cwd) => {
		for (const mode of ["throw", "error"] as const) {
			const h = makeHarness({ guard: true, tools: ["read"] });
			const recording = installControlledSpawn(() => {
				if (mode === "throw") throw new Error("spawn ENOENT");
			});
			try {
				const promise = runSubagent(h, cwd, { agent: "scout", task: "t" });
				if (mode === "error") {
					await waitFor(() => recording.spawns.length === 1, "the child never spawned");
					recording.spawns[0].child.emit("error", new Error("spawn ENOENT"));
				}
				const result = (await promise) as any;
				assert.equal(result.isError, true, `${mode}: a failed spawn is an error result`);
				assert.equal(result.details.results[0].status, "failed", mode);
				assert.equal(result.details.results[0].exitCode, null, `${mode}: no exit code was observed`);
				assert.equal(result.details.results[0].errorMessage, "Failed to spawn subagent: spawn ENOENT", mode);
				assert.match(result.content[0].text, /Failed to spawn subagent: spawn ENOENT/, mode);
			} finally { recording.restore(); }
		}
	});
});

test("an oversized single answer is capped for the model while the details keep it whole", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const answer = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${"y".repeat(40)}`).join("\n");
			const promise = runSubagent(h, cwd, { agent: "scout", task: "t" });
			await waitFor(() => recording.spawns.length === 1, "the child never spawned");
			emitAnswer(recording.spawns[0], answer);
			const result = (await promise) as any;
			assert.ok(result.content[0].text.startsWith("line 1 "), "the head reaches the model");
			assert.match(result.content[0].text, /Full output preserved in tool details\.\]$/);
			const messages = result.details.results[0].messages;
			assert.equal(messages[messages.length - 1].content[0].text, answer, "the details keep the whole answer");
		} finally { recording.restore(); }
	});
});

test("each child resolves its agents and spawns in its own cwd while the snapshot stays on the session cwd", async () => {
	await withIsolatedAgents(async (cwd) => {
		distinctiveAgent(path.join(cwd, "other", ".pi", "agents"), "local", "Prompt from the other directory.");
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installRecordingSpawn();
		const snapshotCwds: string[] = [];
		h.events.on(SUBAGENT_SNAPSHOT_REQUEST, (data: any) => snapshotCwds.push(data.cwd));
		try {
			const result = await runSubagent(h, cwd, {
				agent: "local",
				task: "x",
				cwd: "other",
				agentScope: "both",
				confirmProjectAgents: false,
			});
			assert.notEqual(result.isError, true, "the agent from the task cwd resolves");
			assert.equal(result.details.results[0].agentSource, "project");
			assert.equal(recording.spawns[0].options.cwd, path.join(cwd, "other"), "a relative cwd resolves from the session cwd");
			assert.deepEqual(snapshotCwds, [cwd], "the guard snapshot still uses the session cwd");
		} finally { recording.restore(); }
	});
});

test("a panel resolves its panelist agent from the panel's own cwd", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }], judge: null } } });
		distinctiveAgent(path.join(cwd, "other", ".pi", "agents"), "panelist", "PROMPT FROM THE PANEL CWD");
		const h = makeHarness({ guard: true, tools: ["read"] });
		const bodies: string[] = [];
		const recording = installRecordingSpawn((spawn) => {
			const promptPath = flag(spawn.args, "--append-system-prompt");
			if (promptPath) bodies.push(fs.readFileSync(promptPath, "utf8"));
		});
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t", cwd: "other", agentScope: "both", confirmProjectAgents: false });
			await waitFor(() => recording.spawns.length === 1, "the panelist never spawned");
			assert.equal(recording.spawns[0].options.cwd, path.join(cwd, "other"));
			assert.ok(bodies.some((body) => body.includes("PROMPT FROM THE PANEL CWD")), "the panelist body comes from the panel cwd");
			emitAnswer(recording.spawns[0], "answer");
			const result = (await promise) as any;
			assert.equal(result.details.results[0].agentSource, "project");
		} finally { recording.restore(); }
	});
});

test("a project judge agent cannot shadow the bundled judge", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		panelConfig(agentDir, { judge: "p/judge" });
		distinctiveAgent(path.join(cwd, ".pi", "agents"), "judge", "PROJECT JUDGE PROMPT");
		const h = makeHarness({ guard: true, tools: ["read"] });
		const bodies: string[] = [];
		const recording = installControlledSpawn((spawn) => {
			const promptPath = flag(spawn.args, "--append-system-prompt");
			if (promptPath) bodies.push(fs.readFileSync(promptPath, "utf8"));
		});
		try {
			const promise = runSubagent(h, cwd, { panel: "pair", task: "t", agentScope: "both", confirmProjectAgents: false });
			await waitFor(() => recording.spawns.length === 1, "the panelist never spawned");
			emitAnswer(recording.spawns[0], "answer");
			await waitFor(() => recording.spawns.length === 2, "the judge never spawned");
			emitAnswer(recording.spawns[1], "merge");
			await promise;
			assert.ok(bodies.some((body) => body.includes("Synthesize the supplied panelist answers")), "the bundled judge supplies the prompt");
			assert.equal(bodies.some((body) => body.includes("PROJECT JUDGE PROMPT")), false, "the project judge is never used");
		} finally { recording.restore(); }
	});
});

test("aborting a dispatch returns aborted results instead of rejecting", async () => {
	await withIsolatedAgents(async (cwd) => {
		for (const [params, expected] of [
			[{ agent: "scout", task: "t" }, 1],
			[{ chain: [{ agent: "scout", task: "t" }] }, 1],
			[{ tasks: [{ agent: "scout", task: "t" }, { agent: "planner", task: "t" }] }, 2],
		] as const) {
			const h = makeHarness({ guard: true, tools: ["read"] });
			const recording = installControlledSpawn();
			try {
				const controller = new AbortController();
				const promise = h.tools.get("subagent")!.execute("id", params, controller.signal, undefined, toolCtx(cwd)) as Promise<any>;
				await waitFor(() => recording.spawns.length === expected, `expected ${expected} children`);
				controller.abort();
				for (const spawn of recording.spawns) spawn.child.emit("close", null, "SIGTERM");
				const result = await promise;
				assert.equal(result.isError, true, JSON.stringify(params));
				for (const child of result.details.results) {
					assert.equal(child.status, "aborted", JSON.stringify(params));
					assert.equal(child.exitCode, null);
					assert.equal(child.terminationReason, "aborted");
					assert.equal(child.terminationSignal, "SIGTERM");
				}
				assert.match(result.content[0].text, /Error: Subagent was aborted/, JSON.stringify(params));
			} finally { recording.restore(); }
		}
	});
});

test("an abort during the panelist phase keeps the partial answers", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }, { model: "p/org/b" }], judge: { model: "p/judge" } } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			const controller = new AbortController();
			const promise = h.tools.get("subagent")!.execute("id", { panel: "pair", task: "t" }, controller.signal, undefined, toolCtx(cwd)) as Promise<any>;
			await waitFor(() => recording.spawns.length === 2, "both panelists must spawn");
			const panelistA = recording.spawns.find((spawn) => flag(spawn.args, "--model") === "p/a")!;
			panelistA.child.stdout.emit("data", assistantLine("partial answer"));
			controller.abort();
			for (const spawn of recording.spawns) spawn.child.emit("close", null, "SIGTERM");
			const result = await promise;
			assert.equal(result.isError, true);
			assert.equal(result.details.results[0].status, "aborted");
			assert.equal(result.details.results[0].output, "partial answer", "paid-for panel output survives the abort");
			assert.deepEqual(result.details.notices.map((n: any) => n.kind), ["no-survivors"]);
			assert.equal(recording.spawns.length, 2, "no judge runs without a survivor");
		} finally { recording.restore(); }
	});
});

test("the result row reports failure diagnostics and bounds stderr", () => {
	const h = makeHarness();
	const child = (over: Record<string, unknown>) => ({
		agent: "scout",
		agentSource: "user",
		task: "t",
		status: "failed",
		exitCode: 1,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		...over,
	});
	const details = (mode: string, results: unknown[]) => ({ content: [{ type: "text", text: "model text" }], details: { mode, agentScope: "user", projectAgentsDir: null, results } });

	const parallelLines = renderPanel(h, details("parallel", [child({ stderr: "provider exploded" })]), { expanded: false });
	assert.ok(parallelLines.some((line) => line.includes("[error]provider exploded")), parallelLines.join("\n"));
	const chainLines = renderPanel(h, details("chain", [child({ step: 1, errorMessage: "step exploded" })]), { expanded: false });
	assert.ok(chainLines.some((line) => line.includes("[error]step exploded")), chainLines.join("\n"));

	const stderr = "e".repeat(3000);
	const singleLines = renderPanel(
		h,
		details("single", [child({ errorMessage: "boom", terminationSignal: "SIGKILL", stderr })]),
		{ expanded: true },
		4000,
	);
	assert.ok(singleLines.includes("[error]Error: boom"), singleLines.join("\n"));
	assert.ok(singleLines.includes("[error]Signal: SIGKILL"));
	const stderrLine = singleLines.find((line) => line.startsWith("[error]stderr: "))!;
	assert.ok(stderrLine.includes("bytes omitted"), stderrLine.slice(-40));
	assert.ok(stderrLine.length < 2400, `stderr stays bounded, got ${stderrLine.length} characters`);

	const abortedLines = renderPanel(
		h,
		details("single", [child({ status: "aborted", exitCode: null, terminationReason: "aborted", errorMessage: "Subagent was aborted" })]),
		{ expanded: true },
	);
	assert.ok(abortedLines[0].includes("[error][aborted]"), abortedLines[0]);
});

test("model-thinking pairing resets lower-layer thinking when model is set, preserves off, and skips modelThinkingLevels on session fallback", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		declaredAgent(path.join(agentDir, "agents"), "fm-pinned", "read", "model: p/fm\n");
		declaredAgent(path.join(agentDir, "agents"), "unpinned", "read");
		configure(agentDir, {
			agents: {
				scout: { model: "p/scout", thinking: "high" },
				"fm-pinned": { model: "p/cfg", thinking: "low" },
			},
		});
		const h = makeHarness({
			guard: true,
			tools: ["read"],
			settings: { modelThinkingLevels: { "p/session": "minimal", "p/inline": "medium", "p/fm": "low" } },
		});
		const recording = installRecordingSpawn();
		try {
			for (const mode of ["single", "tasks", "chain"] as const) {
				const dispatch = (item: Record<string, unknown>) =>
					runSubagent(h, cwd, mode === "single" ? item : { [mode]: [item] }, {
						model: { provider: "p", id: "session" },
						thinkingLevel: "xhigh",
					});

				// 1. agents.<name> supplies both model and thinking.
				const fromConfig = await dispatch({ agent: "scout", task: "x" });
				assert.notEqual(fromConfig.isError, true);
				assert.equal(flag(recording.spawns.at(-1)!.args, "--model"), "p/scout");
				assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "high");
				assert.equal((fromConfig.details as any).results[0].thinkingLevel, "high");

				// 2. Inline model without thinking resets agents.<name>.thinking -> falls back to modelThinkingLevels[inlineModel].
				const resetToSettings = await dispatch({ agent: "scout", task: "x", model: "p/inline" });
				assert.equal(flag(recording.spawns.at(-1)!.args, "--model"), "p/inline");
				assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "medium");

				// 3. Inline model without thinking and no modelThinkingLevels entry -> falls back to ctx.thinkingLevel (not agents.<name>.thinking).
				const resetToSession = await dispatch({ agent: "scout", task: "x", model: "p/other" });
				assert.equal(flag(recording.spawns.at(-1)!.args, "--model"), "p/other");
				assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "xhigh");

				// 4. Explicit thinking "off" overrides everything and is not dropped or replaced by "xhigh".
				const explicitOff = await dispatch({ agent: "scout", task: "x", model: "p/inline", thinking: "off" });
				assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "off");
				assert.equal((explicitOff.details as any).results[0].thinkingLevel, "off");

				// 5. Session fallback (unpinned, no subagent.json, no inline model) does NOT read settings.modelThinkingLevels["p/session"].
				const sessionFallback = await dispatch({ agent: "unpinned", task: "x" });
				assert.equal(flag(recording.spawns.at(-1)!.args, "--model"), "p/session");
				assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "xhigh");
				assert.equal((sessionFallback.details as any).results[0].thinkingLevel, "xhigh");
			}

			// 6. Frontmatter model without subagent.json entry reads modelThinkingLevels[frontmatterModel].
			configure(agentDir, {});
			const fm = await runSubagent(h, cwd, { agent: "fm-pinned", task: "x" }, { thinkingLevel: "xhigh" });
			assert.notEqual(fm.isError, true);
			assert.equal(flag(recording.spawns.at(-1)!.args, "--model"), "p/fm");
			assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "low");
		} finally { recording.restore(); }
	});
});

test("panelist and judge thinking precedence across inline, preset, agents, modelThinkingLevels, and session fallback", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		const h = makeHarness({
			guard: true,
			tools: ["read"],
			settings: {
				modelThinkingLevels: {
					"p/inline-j": "minimal",
					"p/session": "low",
					"p/panelist-only": "medium",
				},
			},
		});
		const recording = installRecordingSpawn((spawn) => {
			if (isJudgeSpawn(spawn)) spawn.child.stdout.emit("data", assistantLine("merged"));
		});
		try {
			// agents.panelist never applies to panelists; preset/inline entry wins; inline judge:{agent} preserves preset judge model+thinking.
			configure(agentDir, {
				agents: {
					panelist: { model: "p/ignored", thinking: "off" },
					judge: { model: "p/cfg-j", thinking: "low" },
					"judge-review": { model: "p/review-j", thinking: "max" },
				},
				panels: {
					pair: {
						panelists: [{ model: "p/a", thinking: "off" }, { model: "p/panelist-only" }],
						judge: { agent: "judge", model: "p/preset-j", thinking: "high" },
					},
				},
			});

			// A. Preset panelist thinking ("off" and settings "medium"), inline judge: { agent: "judge-review" } preserves preset judge model + thinking.
			const runA = await runSubagent(
				h,
				cwd,
				{ panel: "pair", task: "x", judge: { agent: "judge-review" } },
				{ model: { provider: "p", id: "session" }, thinkingLevel: "xhigh" },
			);
			assert.equal(runA.isError, false);
			const spawnsA = recording.spawns.slice(-3);
			const pA1 = spawnsA.find((s) => !isJudgeSpawn(s) && flag(s.args, "--model") === "p/a")!;
			const pA2 = spawnsA.find((s) => !isJudgeSpawn(s) && flag(s.args, "--model") === "p/panelist-only")!;
			const jA = spawnsA.find(isJudgeSpawn)!;
			assert.equal(flag(pA1.args, "--thinking"), "off");
			assert.equal(flag(pA2.args, "--thinking"), "medium");
			assert.equal(flag(jA.args, "--model"), "p/preset-j");
			assert.equal(flag(jA.args, "--thinking"), "high");
			assert.deepEqual((runA.details?.panel as any).judge, {
				agent: "judge-review",
				model: "p/preset-j",
				thinking: "high",
				thinkingLevel: "high",
			});

			// B. Inline judge: { model: "p/inline-j" } without thinking resets preset judge.thinking -> reads modelThinkingLevels["p/inline-j"] ("minimal").
			const runB = await runSubagent(
				h,
				cwd,
				{ panel: "pair", task: "x", panelists: [{ model: "p/a" }], judge: { model: "p/inline-j" } },
				{ model: { provider: "p", id: "session" }, thinkingLevel: "xhigh" },
			);
			assert.equal(runB.isError, false);
			const spawnsB = recording.spawns.slice(-2);
			assert.equal(flag(spawnsB[0].args, "--thinking"), "xhigh", "inline panelist without thinking resets preset thinking");
			assert.equal(flag(spawnsB[1].args, "--model"), "p/inline-j");
			assert.equal(flag(spawnsB[1].args, "--thinking"), "minimal");

			// C. Preset judge: { model: "p/preset-j" } without thinking resets agents.judge.thinking ("low") -> falls back to ctx.thinkingLevel ("xhigh").
			configure(agentDir, {
				agents: { judge: { model: "p/cfg-j", thinking: "low" } },
				panels: { pair: { panelists: [{ model: "p/a" }], judge: { model: "p/preset-j" } } },
			});
			const runC = await runSubagent(h, cwd, { panel: "pair", task: "x" }, { model: { provider: "p", id: "session" }, thinkingLevel: "xhigh" });
			assert.equal(runC.isError, false);
			assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "xhigh");

			// D. Omitted judge model falls back to agents.judge ("p/cfg-j", "low").
			configure(agentDir, {
				agents: { judge: { model: "p/cfg-j", thinking: "low" } },
				panels: { pair: { panelists: [{ model: "p/a" }] } },
			});
			const runD = await runSubagent(h, cwd, { panel: "pair", task: "x" }, { model: { provider: "p", id: "session" }, thinkingLevel: "xhigh" });
			assert.equal(runD.isError, false);
			assert.equal(flag(recording.spawns.at(-1)!.args, "--model"), "p/cfg-j");
			assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "low");

			// E. Session fallback for judge does NOT read modelThinkingLevels["p/session"] ("low").
			configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }] } } });
			const runE = await runSubagent(h, cwd, { panel: "pair", task: "x" }, { model: { provider: "p", id: "session" }, thinkingLevel: "xhigh" });
			assert.equal(runE.isError, false);
			assert.equal(flag(recording.spawns.at(-1)!.args, "--model"), "p/session");
			assert.equal(flag(recording.spawns.at(-1)!.args, "--thinking"), "xhigh");
		} finally { recording.restore(); }
	});
});

test("thinking-distinct panel seats disambiguate in judge input, content, notices, and UI, including off and refused seats", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, {
			panels: {
				pair: {
					panelists: [
						{ agent: "reviewer", model: "p/shared", thinking: "off" },
						{ agent: "reviewer", model: "p/shared", thinking: "high" },
						{ agent: "researcher", model: "p/shared" },
					],
					judge: { model: "p/judge" },
				},
			},
		});
		const h = makeHarness({ guard: true, tools: ["read"] });
		const updates: any[] = [];
		const recording = installControlledSpawn();
		try {
			const promise = h.tools.get("subagent")!.execute(
				"id",
				{ panel: "pair", task: "shared task" },
				undefined,
				(partial: any) => updates.push(partial),
				toolCtx(cwd, { thinkingLevel: "medium" }),
			) as Promise<any>;
			await waitFor(() => recording.spawns.length === 3);
			const sOff = recording.spawns.find((s) => flag(s.args, "--thinking") === "off")!;
			const sHigh = recording.spawns.find((s) => flag(s.args, "--thinking") === "high")!;
			const sResearcher = recording.spawns.find((s) => flag(s.args, "--thinking") === "medium")!;
			assert.ok(sOff && sHigh && sResearcher);
			emitAnswer(sOff, "answer off");
			failAnswer(sHigh, "high boom");
			emitAnswer(sResearcher, "answer researcher");
			await waitFor(() => recording.spawns.length === 4);
			const judgePrompt = judgePromptOf(recording.spawns[3])!;
			assert.ok(judgePrompt.includes("thinking: off"));
			assert.ok(judgePrompt.includes("thinking: high"));
			assert.ok(judgePrompt.includes("thinking: medium"));
			failAnswer(recording.spawns[3], "j1");
			await waitFor(() => recording.spawns.length === 5);
			failAnswer(recording.spawns[4], "j2");
			const result = await promise;
			const text = result.content[0].text;
			for (const expectedLabel of [
				"p/shared (reviewer, off)",
				"p/shared (reviewer, high)",
				"p/shared (researcher, medium, inherited)",
			]) {
				assert.ok(text.includes(expectedLabel), `content contains ${expectedLabel}\n${text}`);
				assert.ok(text.includes(`[${expectedLabel}]`), `fallback heading contains ${expectedLabel}`);
			}
			const runningCollapsed = renderPanel(h, updates[0], { expanded: false, isPartial: true }).join("\n");
			assert.ok(runningCollapsed.includes("p/shared (reviewer, off)"), runningCollapsed);
			assert.ok(runningCollapsed.includes("p/shared (reviewer, high)"), runningCollapsed);
			assert.ok(runningCollapsed.includes("p/shared (researcher, medium, inherited)"), runningCollapsed);

			// Guard refusal preserves thinkingLevel on unstarted results so labels stay stable.
			configure(agentDir, {
				panels: {
					pair: {
						panelists: [
							{ agent: "reviewer", model: "p/shared", thinking: "off" },
							{ agent: "reviewer", model: "p/shared", thinking: "high" },
						],
						judge: null,
					},
				},
			});
			setBootstrapPathOverride(path.join(agentDir, "missing-bootstrap.ts"));
			try {
				const refused = (await runSubagent(h, cwd, { panel: "pair", task: "x" })) as any;
				assert.equal(refused.isError, true);
				assert.equal(refused.details.results[0].thinkingLevel, "off");
				assert.equal(refused.details.results[1].thinkingLevel, "high");
				assert.ok(refused.content[0].text.includes("p/shared (off)"));
				assert.ok(refused.content[0].text.includes("p/shared (high)"));
			} finally {
				setBootstrapPathOverride(null);
			}
		} finally { recording.restore(); }
	});
});

test("panelistLabels falls back to #1/#2 ordinals when rendered seats collide identically", () => {
	const h = makeHarness();
	const seat = (thinkingLevel?: string) => ({
		agent: "reviewer",
		agentSource: "bundled",
		task: "t",
		status: "completed",
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: "p/shared",
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		output: "ok",
		toolCallSummary: "(none)",
	});
	const result = {
		content: [{ type: "text", text: "ignored" }],
		details: {
			mode: "panel",
			agentScope: "user",
			projectAgentsDir: null,
			panel: { name: "pair", panelists: [{ agent: "reviewer", model: "p/shared" }, { agent: "reviewer", model: "p/shared" }], judge: null },
			results: [seat("high"), seat("high")],
			judge: null,
			notices: [],
			mergedOutput: null,
		},
	};
	const expanded = renderPanel(h, result, { expanded: true }).join("\n");
	assert.ok(expanded.includes("[accent]p/shared (high) #1"), expanded);
	assert.ok(expanded.includes("[accent]p/shared (high) #2"), expanded);
});

test("model labels in result headers for single, chain, and parallel modes", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { agents: { scout: { model: "p/scout", thinking: "off" } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const recording = installControlledSpawn();
		try {
			// Single mode with pinned model + thinking "off": header shows label, usage line does not repeat model.
			const singlePromise = runSubagent(h, cwd, { agent: "scout", task: "one" });
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "done", { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } });
			const singleResult = await singlePromise;
			assert.equal("modelInherited" in singleResult.details!.results[0], false);
			assert.equal("thinkingInherited" in singleResult.details!.results[0], false);
			for (const expanded of [false, true]) {
				const lines = renderPanel(h, singleResult, { expanded });
				assert.ok(lines[0].includes("scout[muted] (bundled)[muted] · p/scout (off)"), `single expanded=${expanded}: ${lines[0]}`);
				const usageLine = lines.find((line) => line.includes("1 turn"));
				assert.ok(usageLine && !usageLine.includes("p/scout"), `usage line omits model: ${usageLine}`);
			}

			// Parallel mode: unpinned worker inherits both session model and session thinking ("high"), shown in collapsed and expanded headers.
			const p1 = h.tools.get("subagent")!.execute(
				"id1",
				{ tasks: [{ agent: "worker", task: "t1" }] },
				undefined,
				undefined,
				toolCtx(cwd, { model: { provider: "session", id: "m" }, thinkingLevel: "high" }),
			);
			await waitFor(() => recording.spawns.length === 2);
			emitAnswer(recording.spawns[1], "w1", { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } });
			const r1 = await p1;
			assert.equal((r1.details as any).results[0].modelInherited, true);
			assert.equal((r1.details as any).results[0].thinkingInherited, true);
			for (const expanded of [false, true]) {
				const rendered = renderPanel(h, r1, { expanded }).join("\n");
				assert.ok(rendered.includes("─── [accent]worker[muted] · session/m (inherited) (high, inherited)"), rendered);
			}

			// Chain mode with undefined session thinking -> "inherit" in both collapsed and expanded headers.
			const c1 = h.tools.get("subagent")!.execute(
				"id2",
				{ chain: [{ agent: "worker", task: "c1" }] },
				undefined,
				undefined,
				toolCtx(cwd, { model: { provider: "session", id: "m" } }),
			);
			await waitFor(() => recording.spawns.length === 3);
			emitAnswer(recording.spawns[2], "c1 out", { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } });
			const cr1 = await c1;
			assert.equal((cr1.details as any).results[0].modelInherited, true);
			assert.equal("thinkingInherited" in (cr1.details as any).results[0], false);
			for (const expanded of [false, true]) {
				const rendered = renderPanel(h, cr1, { expanded }).join("\n");
				assert.ok(rendered.includes("Step 1: [accent]worker[muted] · session/m (inherited) (inherit)"), rendered);
			}
		} finally {
			recording.restore();
		}
	});
});

test("parallel placeholders pre-fill model/source and expanded view honors running state", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness({ guard: true, tools: ["read"] });
		const updates: any[] = [];
		const recording = installControlledSpawn();
		try {
			const tasks = Array.from({ length: 5 }, (_, i) => ({ agent: "worker", task: `t${i}` }));
			const promise = h.tools.get("subagent")!.execute(
				"id",
				{ tasks },
				undefined,
				(partial: any) => updates.push(partial),
				toolCtx(cwd, { model: { provider: "session", id: "m" } }),
			);
			await waitFor(() => recording.spawns.length === 4);
			emitAnswer(recording.spawns[0], "first done");
			await waitFor(() => updates.some((u) => (u.details as any).results[4]?.status === "pending"));
			const runningUpdate = updates.find((u) => (u.details as any).results[4]?.status === "pending");
			const pendingSlot = runningUpdate.details.results[4];
			assert.equal(pendingSlot.model, "session/m");
			assert.equal(pendingSlot.modelInherited, true);
			assert.equal(pendingSlot.agentSource, "bundled");
			const runningExpanded = renderPanel(h, runningUpdate, { expanded: true, isPartial: true }).join("\n");
			assert.ok(
				runningExpanded.includes("─── [accent]worker[muted] · session/m (inherited) (inherit) [warning]⏳"),
				runningExpanded,
			);
			await waitFor(() => recording.spawns.length === 5);
			for (let i = 1; i < 5; i++) emitAnswer(recording.spawns[i], `done ${i}`);
			await promise;
		} finally {
			recording.restore();
		}
	});
});

test("modelThinkingLevels counts as configured rather than inherited", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness({ guard: true, tools: ["read"], settings: { modelThinkingLevels: { "p/x": "low" } } });
		const recording = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { agent: "worker", task: "x", model: "p/x" }, { thinkingLevel: "high" });
			await waitFor(() => recording.spawns.length === 1);
			emitAnswer(recording.spawns[0], "ok");
			const result = await promise;
			assert.equal(result.details!.results[0].thinkingLevel, "low");
			assert.equal("thinkingInherited" in result.details!.results[0], false);
			const rendered = renderPanel(h, result, { expanded: false }).join("\n");
			assert.ok(rendered.includes("p/x (low)"), rendered);
			assert.equal(rendered.includes("inherited"), false, rendered);
		} finally {
			recording.restore();
		}
	});
});

test("inherited judge label is shown before and after the judge runs", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, { panels: { pair: { panelists: [{ model: "p/a" }] } } });
		const h = makeHarness({ guard: true, tools: ["read"] });
		const updates: any[] = [];
		const recording = installControlledSpawn();
		try {
			const promise = h.tools.get("subagent")!.execute(
				"id",
				{ panel: "pair", task: "t" },
				undefined,
				(partial: any) => updates.push(partial),
				toolCtx(cwd, { model: { provider: "p", id: "session" }, thinkingLevel: "xhigh" }),
			) as Promise<any>;
			await waitFor(() => recording.spawns.length === 1);
			const runningHeader = renderPanel(h, updates[0], { expanded: false, isPartial: true })[0];
			assert.ok(runningHeader.includes("judge: p/session (inherited) (xhigh, inherited)"), runningHeader);
			emitAnswer(recording.spawns[0], "panelist");
			await waitFor(() => recording.spawns.length === 2);
			emitAnswer(recording.spawns[1], "merged");
			const result = await promise;
			assert.ok(result.content[0].text.includes("judge: p/session (inherited) (xhigh, inherited)"), result.content[0].text);
			assert.equal(result.details.judge.model, "p/session");
			assert.equal(result.details.judge.modelInherited, true);
			assert.equal(result.details.judge.thinkingLevel, "xhigh");
			assert.equal(result.details.judge.thinkingInherited, true);
		} finally {
			recording.restore();
		}
	});
});

test("renderCall resolves defaults across single, chain, parallel, panel, session changes, scope, and partial args", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, {
			agents: { scout: { model: "p/scout", thinking: "off" } },
			panels: {
				pa: {
					panelists: [{ agent: "reviewer", model: "p/a" }, { agent: "researcher", model: "p/b", thinking: "low" }],
					judge: { agent: "judge-review" },
				},
				nojudge: {
					panelists: [{ model: "p/a" }],
					judge: null,
				},
			},
		});
		const projectAgents = path.join(cwd, ".pi", "agents");
		fs.mkdirSync(projectAgents, { recursive: true });
		fs.writeFileSync(
			path.join(projectAgents, "local.md"),
			"---\nname: local\ndescription: project agent\nmodel: p/proj\n---\nPrompt\n",
		);

		const h = makeHarness({ guard: true, tools: ["read"], settings: { modelThinkingLevels: { "p/a": "minimal" } } });
		await h.handlers.session_start[0](
			{ type: "session_start" },
			toolCtx(cwd, { model: { provider: "session", id: "m" }, thinkingLevel: "high" }),
		);

		assert.deepEqual(renderCallLines(h, { agent: "scout", task: "locate files" }, { cwd, state: {} }), [
			"[toolTitle][bold]subagent [accent]scout[muted] [user][muted] · p/scout (off)",
			"  [dim]locate files",
		]);
		assert.equal(
			renderCallLines(h, { agent: "worker", task: "do work" }, { cwd, state: {} })[0],
			"[toolTitle][bold]subagent [accent]worker[muted] [user][muted] · session/m (inherited) (high, inherited)",
		);

		await h.handlers.model_select[0]({ type: "model_select", model: { provider: "q", id: "n" } }, toolCtx(cwd));
		await h.handlers.thinking_level_select[0]({ type: "thinking_level_select", level: "low" }, toolCtx(cwd));
		assert.equal(
			renderCallLines(h, { agent: "worker", task: "after select" }, { cwd, state: {} })[0],
			"[toolTitle][bold]subagent [accent]worker[muted] [user][muted] · q/n (inherited) (low, inherited)",
		);

		const chainLines = renderCallLines(
			h,
			{
				chain: [
					{ agent: "scout", task: "step 1" },
					{ agent: "worker", task: "step 2 {previous}" },
					{ agent: "planner", task: "step 3", model: "p/plan", thinking: "medium" },
					{ agent: "reviewer", task: "step 4" },
				],
			},
			{ cwd, state: {} },
		);
		assert.deepEqual(chainLines, [
			"[toolTitle][bold]subagent [accent]chain (4 steps)[muted] [user]",
			"  [muted]1. [accent]scout[muted] · p/scout (off)[dim] step 1",
			"  [muted]2. [accent]worker[muted] · q/n (inherited) (low, inherited)[dim] step 2",
			"  [muted]3. [accent]planner[muted] · p/plan (medium)[dim] step 3",
			"  [muted]... +1 more",
		]);

		const parallelLines = renderCallLines(
			h,
			{
				tasks: [
					{ agent: "scout", task: "a" },
					{ agent: "worker", task: "b" },
				],
			},
			{ cwd, state: {} },
		);
		assert.deepEqual(parallelLines, [
			"[toolTitle][bold]subagent [accent]parallel (2 tasks)[muted] [user]",
			"  [accent]scout[muted] · p/scout (off)[dim] a",
			"  [accent]worker[muted] · q/n (inherited) (low, inherited)[dim] b",
		]);

		assert.equal(
			renderCallLines(h, { agent: "local", task: "scope check", agentScope: "both" }, { cwd, state: {} })[0],
			"[toolTitle][bold]subagent [accent]local[muted] [both][muted] · p/proj (low, inherited)",
		);
		assert.equal(
			renderCallLines(h, { agent: "local", task: "scope check" }, { cwd, state: {} })[0],
			"[toolTitle][bold]subagent [accent]local[muted] [user][muted] · q/n (inherited) (low, inherited)",
		);

		assert.deepEqual(renderCallLines(h, { panel: "pa", task: "review it" }, { cwd, state: {} }), [
			"[toolTitle][bold]subagent [accent]panel pa[muted] [user]",
			"  [accent]reviewer[muted] · p/a (minimal)",
			"  [accent]researcher[muted] · p/b (low)",
			"  [muted]judge: q/n (inherited) (low, inherited)",
			"  [dim]review it",
		]);
		assert.deepEqual(renderCallLines(h, { panel: "nojudge", task: "ask it" }, { cwd, state: {} }), [
			"[toolTitle][bold]subagent [accent]panel nojudge[muted] [user]",
			"  [accent]panelist[muted] · p/a (minimal)",
			"  [muted]judge: none",
			"  [dim]ask it",
		]);

		// Partial / unknown panel and empty context render without throwing.
		assert.doesNotThrow(() => {
			const missing = renderCallLines(h, { panel: "nope" }, { cwd, state: {} });
			assert.ok(missing[0].includes("panel nope"));
			const noTask = renderCallLines(h, { panel: "pa" }, { cwd, state: {} });
			assert.ok(noTask.at(-1)!.includes("..."));
			const bare = renderCallLines(h, { agent: "scout", task: "x" }, {});
			assert.ok(bare[0].includes("subagent"));
		});
	});
});

// ── Usage recording ───────────────────────────────────────────────────────────

const assistantEventLine = (
	text: string,
	usage: Record<string, unknown>,
	extra: Record<string, unknown> = {},
): string => `${JSON.stringify({
	type: "message_end",
	message: { role: "assistant", content: [{ type: "text", text }], usage, ...extra },
})}\n`;

test("usage recording: single-turn full payload records subagent UsageRecord and preserves result usage", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();

		const spawnMode = installRecordingSpawn((spawn) => {
			spawn.child.stdout.emit("data", assistantEventLine("done", {
				input: 100,
				output: 50,
				cacheRead: 20,
				cacheWrite: 10,
				cacheWrite1h: 5,
				reasoning: 12,
				imageOutput: 1,
				totalTokens: 180,
				cost: {
					input: 0.001,
					output: 0.002,
					cacheRead: 0.0001,
					cacheWrite: 0.0002,
					total: 0.0033,
					totalFromProvider: true,
				},
			}, { provider: "anthropic", model: "claude-sonnet-4-5" }));
			return 0;
		});

		try {
			const result = await runSubagent(h, cwd, { agent: "scout", task: "inspect" });
			assert.equal(h.recordedUsage.length, 1);
			assert.deepEqual(h.recordedUsage[0], {
				kind: "subagent",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 100,
					output: 50,
					cacheRead: 20,
					cacheWrite: 10,
					cacheWrite1h: 5,
					reasoning: 12,
					imageOutput: 1,
					totalTokens: 180,
					cost: {
						input: 0.001,
						output: 0.002,
						cacheRead: 0.0001,
						cacheWrite: 0.0002,
						total: 0.0033,
						totalFromProvider: true,
					},
				},
				note: "scout",
			});
			const details = result.details as { results: Array<{ usage: { turns: number; input: number; output: number; cost: number } }> };
			assert.equal(details.results[0].usage.turns, 1);
			assert.equal(details.results[0].usage.input, 100);
			assert.equal(details.results[0].usage.output, 50);
			assert.equal(details.results[0].usage.cost, 0.0033);
		} finally {
			spawnMode.restore();
		}
	});
});

test("usage recording: multi-turn streaming records each assistant message_end immediately before close", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();

		const spawnMode = installRecordingSpawn((spawn) => {
			spawn.child.stdout.emit("data", assistantEventLine(
				"step 1",
				{ input: 10, output: 5, totalTokens: 15, cost: { total: 0.001 } },
				{ provider: "openai", model: "gpt-4o" },
			));
			assert.equal(h.recordedUsage.length, 1);

			spawn.child.stdout.emit("data", assistantEventLine(
				"step 2",
				{ input: 20, output: 10, totalTokens: 30, cost: { total: 0.002 } },
				{ provider: "openai", model: "gpt-4o" },
			));
			assert.equal(h.recordedUsage.length, 2);
			return 0;
		});

		try {
			await runSubagent(h, cwd, { agent: "scout", task: "multi" });
			assert.equal(h.recordedUsage.length, 2);
			assert.equal(h.recordedUsage[0].usage.input, 10);
			assert.equal(h.recordedUsage[1].usage.input, 20);
		} finally {
			spawnMode.restore();
		}
	});
});

test("usage recording: prefers responseModel over model when both are present", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();

		const spawnMode = installRecordingSpawn((spawn) => {
			spawn.child.stdout.emit("data", assistantEventLine(
				"ok",
				{ input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
				{ provider: "anthropic", model: "claude-sonnet-4-5", responseModel: "claude-sonnet-4-5-20250929" },
			));
			return 0;
		});

		try {
			await runSubagent(h, cwd, { agent: "scout", task: "check" });
			assert.equal(h.recordedUsage.length, 1);
			assert.equal(h.recordedUsage[0].provider, "anthropic");
			assert.equal(h.recordedUsage[0].model, "claude-sonnet-4-5-20250929");
		} finally {
			spawnMode.restore();
		}
	});
});

test("usage recording: normalizes missing provider, fallback model, and partial usage fields", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();

		const spawnMode = installRecordingSpawn((spawn) => {
			// 1. model with slash, no provider
			spawn.child.stdout.emit("data", assistantEventLine(
				"1",
				{ input: 5, output: 2, totalTokens: 7, cost: { total: 0.001 } },
				{ model: "reported/other" },
			));
			// 2. bare model, no provider
			spawn.child.stdout.emit("data", assistantEventLine(
				"2",
				{ input: 3, output: 1, totalTokens: 4, cost: { total: 0.0005 } },
				{ model: "bare-model" },
			));
			// 3. neither provider nor model: falls back to childSelection.model
			spawn.child.stdout.emit("data", assistantEventLine(
				"3",
				{ input: 1, output: 1, totalTokens: 2 },
			));
			return 0;
		});

		try {
			await runSubagent(h, cwd, { agent: "scout", task: "norm", model: "fallback-prov/fallback-mod" });
			assert.equal(h.recordedUsage.length, 3);

			assert.equal(h.recordedUsage[0].provider, "reported");
			assert.equal(h.recordedUsage[0].model, "other");
			assert.deepEqual(h.recordedUsage[0].usage, {
				input: 5,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 7,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
			});
			assert.equal("cacheWrite1h" in h.recordedUsage[0].usage, false);
			assert.equal("reasoning" in h.recordedUsage[0].usage, false);
			assert.equal("imageOutput" in h.recordedUsage[0].usage, false);
			assert.equal("totalFromProvider" in h.recordedUsage[0].usage.cost, false);

			assert.equal(h.recordedUsage[1].provider, "unknown");
			assert.equal(h.recordedUsage[1].model, "bare-model");

			assert.equal(h.recordedUsage[2].provider, "fallback-prov");
			assert.equal(h.recordedUsage[2].model, "fallback-mod");
			assert.equal(h.recordedUsage[2].usage.cost.total, 0);
		} finally {
			spawnMode.restore();
		}
	});
});

test("usage recording: records usage across parallel, chain, and panel (including judge retry) modes", async () => {
	await withIsolatedAgents(async (cwd, agentDir) => {
		configure(agentDir, {
			panels: {
				review: {
					panelists: [{ agent: "panelist", model: "google/gemini-2.5-pro" }],
					judge: { agent: "judge", model: "anthropic/claude-opus" },
				},
			},
		});
		const h = makeHarness({ tools: ["read"] });

		// Parallel
		let spawnMode = installRecordingSpawn((spawn) => {
			const taskArg = spawn.args[spawn.args.length - 1] ?? "";
			const agentLabel = taskArg.includes("p1") ? "scout" : "reviewer";
			spawn.child.stdout.emit("data", assistantEventLine(
				agentLabel,
				{ input: 10, output: 5, totalTokens: 15, cost: { total: 0.001 } },
				{ provider: "anthropic", model: "claude-sonnet-4-5" },
			));
			return 0;
		});

		try {
			await runSubagent(h, cwd, {
				tasks: [{ agent: "scout", task: "p1" }, { agent: "reviewer", task: "p2" }],
			});
			assert.equal(h.recordedUsage.length, 2);
			assert.deepEqual(h.recordedUsage.map((r) => r.note).sort(), ["reviewer", "scout"]);
		} finally {
			spawnMode.restore();
		}

		// Chain
		h.recordedUsage.length = 0;
		spawnMode = installRecordingSpawn((spawn) => {
			spawn.child.stdout.emit("data", assistantEventLine(
				"chained",
				{ input: 12, output: 6, totalTokens: 18, cost: { total: 0.002 } },
				{ provider: "anthropic", model: "claude-sonnet-4-5" },
			));
			return 0;
		});

		try {
			await runSubagent(h, cwd, {
				chain: [{ agent: "scout", task: "c1" }, { agent: "planner", task: "c2 {previous}" }],
			});
			assert.equal(h.recordedUsage.length, 2);
			assert.deepEqual(h.recordedUsage.map((r) => r.note), ["scout", "planner"]);
		} finally {
			spawnMode.restore();
		}

		// Panel with judge retry
		h.recordedUsage.length = 0;
		let judgeCalls = 0;
		spawnMode = installRecordingSpawn((spawn) => {
			const isJudge = (spawn.args[spawn.args.length - 1] ?? "").includes("### PANELIST ");
			if (isJudge) {
				judgeCalls++;
				spawn.child.stdout.emit("data", assistantEventLine(
					judgeCalls === 1 ? "bad" : "merged",
					{ input: 30, output: 10, totalTokens: 40, cost: { total: 0.005 } },
					{ provider: "anthropic", model: "claude-opus" },
				));
				return judgeCalls === 1 ? 1 : 0;
			}
			spawn.child.stdout.emit("data", assistantEventLine(
				"panelist",
				{ input: 20, output: 8, totalTokens: 28, cost: { total: 0.003 } },
				{ provider: "google", model: "gemini-2.5-pro" },
			));
			return 0;
		});

		try {
			await runSubagent(h, cwd, { panel: "review", task: "review this" });
			assert.equal(judgeCalls, 2);
			assert.equal(h.recordedUsage.length, 3);
			assert.equal(h.recordedUsage.filter((r) => r.note === "judge").length, 2);
		} finally {
			spawnMode.restore();
		}
	});
});

test("usage recording: records usage for failed and aborted children", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();

		// Failed child (exit code 1)
		const failMode = installRecordingSpawn((spawn) => {
			spawn.child.stdout.emit("data", assistantEventLine(
				"partial",
				{ input: 15, output: 5, totalTokens: 20, cost: { total: 0.001 } },
				{ provider: "anthropic", model: "claude-sonnet-4-5" },
			));
			return 1;
		});

		try {
			await runSubagent(h, cwd, { agent: "scout", task: "fail" });
			assert.equal(h.recordedUsage.length, 1);
		} finally {
			failMode.restore();
		}

		// Aborted child
		h.recordedUsage.length = 0;
		const ac = new AbortController();
		const abortMode = installControlledSpawn();
		try {
			const subagent = h.tools.get("subagent")!;
			const promise = subagent.execute("tc-abort", { agent: "scout", task: "abort" }, ac.signal, undefined, toolCtx(cwd));
			await waitFor(() => abortMode.spawns.length === 1);
			const spawn = abortMode.spawns[0];
			spawn.child.stdout.emit("data", assistantEventLine(
				"before abort",
				{ input: 25, output: 5, totalTokens: 30, cost: { total: 0.002 } },
				{ provider: "anthropic", model: "claude-sonnet-4-5" },
			));
			ac.abort();
			spawn.child.emit("close", null, "SIGTERM");
			await promise;
			assert.equal(h.recordedUsage.length, 1);
		} finally {
			abortMode.restore();
		}
	});
});

// ── Upstream robustness ports ─────────────────────────────────────────────────

test("isBunVirtualScript detects POSIX and Windows Bun virtual entry paths", () => {
	assert.equal(isBunVirtualScript("/$bunfs/root/pi"), true);
	assert.equal(isBunVirtualScript("B:/~BUN/root/pi.js"), true);
	assert.equal(isBunVirtualScript("C:\\~BUN\\root\\pi.js"), true);
	assert.equal(isBunVirtualScript("b:\\~BUN/root\\cli.js"), true);
	assert.equal(isBunVirtualScript("/usr/local/bin/pi"), false);
	assert.equal(isBunVirtualScript("C:\\Users\\pi\\cli.js"), false);
	assert.equal(isBunVirtualScript(""), false);
	assert.equal(isBunVirtualScript(undefined), false);
});

test("incremental stdout line splitting handles chunked, empty, batched, and unterminated lines", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();
		const line1 = `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "one" }] } })}`;
		const line2 = `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "two" }] } })}`;
		const line3 = `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "three" }] } })}`;
		const line4 = `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "four" }] } })}`;

		const mode = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { agent: "scout", task: "chunked" });
			await waitFor(() => mode.spawns.length === 1);
			const { stdout } = mode.spawns[0].child;

			// Single JSON line split across 3+ chunks with an empty chunk mid-line.
			stdout.emit("data", line1.slice(0, 15));
			stdout.emit("data", "");
			stdout.emit("data", line1.slice(15, 40));
			stdout.emit("data", `${line1.slice(40)}\n`);

			// One chunk containing two full lines plus a partial third.
			stdout.emit("data", `${line2}\n${line3}\n${line4.slice(0, 20)}`);
			stdout.emit("data", line4.slice(20));

			// Unterminated final line flushed on close.
			mode.spawns[0].child.emit("close", 0, null);
			const res = await promise;
			const texts = (res.details.results[0].messages as Array<{ content: Array<{ text: string }> }>).map(
				(m) => m.content[0].text,
			);
			assert.deepEqual(texts, ["one", "two", "three", "four"]);
			assert.equal(res.content[0].text, "four");
		} finally {
			mode.restore();
		}
	});
});

test("incremental stdout and stderr decoding preserves multibyte UTF-8 split across chunks", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();
		const text = "hello 你好 🚀";
		const line = `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
		const stdoutBuf = Buffer.from(line, "utf8");
		// Split directly inside the 3-byte UTF-8 sequence for '你' and the 4-byte sequence for '🚀'.
		const cjkSplit = stdoutBuf.indexOf(Buffer.from("你", "utf8")) + 1;
		const emojiSplit = stdoutBuf.indexOf(Buffer.from("🚀", "utf8")) + 2;

		const stderrBuf = Buffer.from(`err: ${text}`, "utf8");
		const stderrSplit = stderrBuf.indexOf(Buffer.from("🚀", "utf8")) + 1;

		const mode = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { agent: "scout", task: "utf8" });
			await waitFor(() => mode.spawns.length === 1);
			const { stdout, stderr } = mode.spawns[0].child;

			stdout.emit("data", stdoutBuf.subarray(0, cjkSplit));
			stdout.emit("data", stdoutBuf.subarray(cjkSplit, emojiSplit));
			stdout.emit("data", stdoutBuf.subarray(emojiSplit));

			stderr.emit("data", stderrBuf.subarray(0, stderrSplit));
			stderr.emit("data", stderrBuf.subarray(stderrSplit));

			mode.spawns[0].child.emit("close", 0, null);
			const res = await promise;
			const sr = res.details.results[0];
			assert.equal(res.content[0].text, text);
			assert.equal(sr.stderr, `err: ${text}`);
		} finally {
			mode.restore();
		}
	});
});

test("default errorMessage on silent exit/signal avoids masking stderr or duplicating Signal:", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();
		const mode = installControlledSpawn();
		try {
			// Silent non-zero exit.
			const p1 = runSubagent(h, cwd, { agent: "scout", task: "silent exit" });
			await waitFor(() => mode.spawns.length === 1);
			mode.spawns[0].child.emit("close", 2, null);
			const r1 = await p1;
			const sr1 = r1.details.results[0];
			assert.equal(sr1.errorMessage, "Subagent exited with code 2");
			assert.equal(getFailureEvidence(sr1), "Error: Subagent exited with code 2");
			assert.equal(getFailureSummary(sr1), "Subagent exited with code 2");
			assert.ok(r1.content[0].text.includes("Error: Subagent exited with code 2"), r1.content[0].text);

			// Non-zero exit with stderr preserves stderr diagnosis without generic errorMessage.
			const p2 = runSubagent(h, cwd, { agent: "scout", task: "stderr exit" });
			await waitFor(() => mode.spawns.length === 2);
			mode.spawns[1].child.stderr.emit("data", "real cause");
			mode.spawns[1].child.emit("close", 1, null);
			const r2 = await p2;
			const sr2 = r2.details.results[0];
			assert.equal(sr2.errorMessage, undefined);
			assert.equal(getFailureSummary(sr2), "real cause");
			assert.equal(getFailureEvidence(sr2), "stderr: real cause");

			// Silent signal close sets default errorMessage and suppresses duplicate Signal: line.
			const p3 = runSubagent(h, cwd, { agent: "scout", task: "silent signal" });
			await waitFor(() => mode.spawns.length === 3);
			mode.spawns[2].child.emit("close", null, "SIGKILL");
			const r3 = await p3;
			const sr3 = r3.details.results[0];
			assert.equal(sr3.errorMessage, "Subagent terminated by signal SIGKILL");
			assert.equal(getFailureEvidence(sr3), "Error: Subagent terminated by signal SIGKILL");
			const rendered = renderPanel(h, r3, { expanded: true });
			assert.ok(rendered.includes("[error]Error: Subagent terminated by signal SIGKILL"), rendered.join("\n"));
			assert.ok(!rendered.some((line) => line.includes("[error]Signal: SIGKILL")), rendered.join("\n"));

			// Existing assistant errorMessage is preserved on non-zero exit.
			const p4 = runSubagent(h, cwd, { agent: "scout", task: "assistant err" });
			await waitFor(() => mode.spawns.length === 4);
			mode.spawns[3].child.stdout.emit(
				"data",
				`${JSON.stringify({
					type: "message_end",
					message: { role: "assistant", content: [], stopReason: "error", errorMessage: "rate limited" },
				})}\n`,
			);
			mode.spawns[3].child.emit("close", 1, null);
			const r4 = await p4;
			assert.equal(r4.details.results[0].errorMessage, "rate limited");
		} finally {
			mode.restore();
		}
	});
});

test("pre-temp-file abort skips mkdtemp and post-mkdtemp abort cleans up temp dir", async (t) => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();
		const mode = installControlledSpawn();
		try {
			// Pre-aborted signal against bundled scout (non-empty systemPrompt) never calls mkdtemp.
			const mkdtempMock = t.mock.method(fs.promises, "mkdtemp");
			const preAc = new AbortController();
			preAc.abort();
			const preRes = await h.tools
				.get("subagent")!
				.execute("tc-pre-abort", { agent: "scout", task: "never" }, preAc.signal, undefined, toolCtx(cwd));
			assert.equal(mkdtempMock.mock.callCount(), 0);
			assert.equal(mode.spawns.length, 0);
			assert.equal(h.emitted.length, 0);
			const preSr = preRes.details.results[0];
			assert.equal(preSr.status, "aborted");
			assert.equal(preSr.terminationReason, "aborted");
			assert.equal(preSr.errorMessage, "Subagent was aborted");
			assert.equal(preSr.exitCode, null);
			mkdtempMock.mock.restore();

			// Abort triggered during mkdtemp cleans up the created temp dir and never spawns.
			const origMkdtemp = fs.promises.mkdtemp.bind(fs.promises);
			const midAc = new AbortController();
			let createdDir: string | undefined;
			t.mock.method(fs.promises, "mkdtemp", async (prefix: string) => {
				const dir = await origMkdtemp(prefix);
				createdDir = dir;
				midAc.abort();
				return dir;
			});
			const midRes = await h.tools
				.get("subagent")!
				.execute("tc-mid-abort", { agent: "scout", task: "mid" }, midAc.signal, undefined, toolCtx(cwd));
			assert.ok(createdDir, "mkdtemp should have been called");
			assert.equal(fs.existsSync(createdDir!), false, "temp dir should be cleaned up in finally");
			assert.equal(mode.spawns.length, 0);
			assert.equal(h.emitted.length, 0);
			const midSr = midRes.details.results[0];
			assert.equal(midSr.status, "aborted");
			assert.equal(midSr.terminationReason, "aborted");
			assert.equal(midSr.errorMessage, "Subagent was aborted");
		} finally {
			mode.restore();
		}
	});
});

test("createChildKillController respects exitCode, signalCode, and failed SIGTERM", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();
		const mode = installControlledSpawn();
		try {
			// Case 1: exitCode already set before abort.
			const ac1 = new AbortController();
			const p1 = h.tools.get("subagent")!.execute("tc-kill-exit", { agent: "scout", task: "t1" }, ac1.signal, undefined, toolCtx(cwd));
			await waitFor(() => mode.spawns.length === 1);
			const c1 = mode.spawns[0].child;
			c1.exitCode = 0;
			ac1.abort();
			t.mock.timers.tick(KILL_GRACE_MS);
			assert.deepEqual(c1.killedWith, []);
			c1.emit("close", 0, null);
			const r1 = await p1;
			assert.equal(r1.details.results[0].status, "completed");
			assert.equal(r1.details.results[0].terminationReason, undefined);

			// Case 2: signalCode already set before abort.
			const ac2 = new AbortController();
			const p2 = h.tools.get("subagent")!.execute("tc-kill-sig", { agent: "scout", task: "t2" }, ac2.signal, undefined, toolCtx(cwd));
			await waitFor(() => mode.spawns.length === 2);
			const c2 = mode.spawns[1].child;
			c2.signalCode = "SIGTERM";
			ac2.abort();
			t.mock.timers.tick(KILL_GRACE_MS);
			assert.deepEqual(c2.killedWith, []);
			c2.emit("close", null, "SIGTERM");
			const r2 = await p2;
			assert.equal(r2.details.results[0].status, "failed");
			assert.equal(r2.details.results[0].terminationReason, undefined);

			// Case 3: kill("SIGTERM") returns false -> does not schedule SIGKILL escalation.
			const ac3 = new AbortController();
			const p3 = h.tools.get("subagent")!.execute("tc-kill-false", { agent: "scout", task: "t3" }, ac3.signal, undefined, toolCtx(cwd));
			await waitFor(() => mode.spawns.length === 3);
			const c3 = mode.spawns[2].child;
			c3.kill = (sig?: string) => {
				if (sig) c3.killedWith.push(sig);
				return false;
			};
			ac3.abort();
			t.mock.timers.tick(KILL_GRACE_MS);
			assert.deepEqual(c3.killedWith, ["SIGTERM"]);
			c3.emit("close", 0, null);
			const r3 = await p3;
			assert.equal(r3.details.results[0].status, "completed");
			assert.equal(r3.details.results[0].terminationReason, undefined);
		} finally {
			mode.restore();
		}
	});
});

test("processLine filters message_end to LLM roles, drops tool_result_end, and preserves earlier error state", async () => {
	await withIsolatedAgents(async (cwd) => {
		const h = makeHarness();
		const mode = installControlledSpawn();
		try {
			const promise = runSubagent(h, cwd, { agent: "scout", task: "filter" });
			await waitFor(() => mode.spawns.length === 1);
			const { stdout } = mode.spawns[0].child;

			const events = [
				{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "u" }] } },
				{ type: "message_end", message: { role: "custom", customType: "note", content: "ignored" } },
				{ type: "message_end", message: { role: "bashExecution", command: "ls", output: "ignored" } },
				{ type: "tool_result_end", message: { role: "toolResult", toolCallId: "1", toolName: "read", content: [] } },
				{
					type: "message_end",
					message: { role: "assistant", content: [], stopReason: "error", errorMessage: "first failure" },
				},
				{
					type: "message_end",
					message: { role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: "tr" }] },
				},
				{
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "follow-up" }] },
				},
			];
			for (const ev of events) stdout.emit("data", `${JSON.stringify(ev)}\n`);
			mode.spawns[0].child.emit("close", 0, null);

			const res = await promise;
			const sr = res.details.results[0];
			assert.deepEqual(
				(sr.messages as Array<{ role: string }>).map((m) => m.role),
				["user", "assistant", "toolResult", "assistant"],
			);
			assert.equal(sr.stopReason, "error");
			assert.equal(sr.errorMessage, "first failure");
		} finally {
			mode.restore();
		}
	});
});

// ── Cleanup ───────────────────────────────────────────────────────────────────

test("cleanup", () => {
	cleanupHarness();
});
