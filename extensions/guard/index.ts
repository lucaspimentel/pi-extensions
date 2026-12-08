/** Guard owns four executors and enforces write/edit; other non-owned tool decisions remain observe-only. */
import { createBashTool, ExtensionSelectorComponent, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext, type ToolAnnotations, type ToolLoadout, type ToolLoadoutChanges, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createGuardAskSelect } from "./ask-overlay.ts";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { GuardRuntime, validateReadGrant, validateReadRootSave } from "./runtime.ts";
import { DialogGate } from "./dialogs.ts";
import { FAILURE_STATUSES as PYTHON_FAILURES } from "./tools/python/session.ts";
import { FAILURE_STATUSES as NODE_FAILURES } from "./tools/node/session.ts";
import { BASH_PROMPT_SNIPPET, HOST_BASH_PROMPT_SNIPPET, SANDBOX_FAILURE_HINT, SANDBOX_TOOL_GUIDELINES, bashToolDescription, createGuardShellOperations, genericSandboxFailureHint, hostBashToolDescription, readToolRoutingClause, sandboxFailureHint, workerToolDescription, type SandboxPaths } from "./tools/shell.ts";
import type { MountEntry } from "./sandbox/bwrap.ts";
import { createShellRenderCall, nativeBashRenderResult } from "./tools/shell-render.ts";
import { filterSearchResult, type SearchResultEvent } from "./filter.ts";
import { detectSandboxMode } from "./sandbox/detect.ts";
import { PROTECTED_TOP_LEVEL, SCAN_MATCH_CAP_DEFAULT, SCAN_TIMEOUT_MS_DEFAULT } from "./sandbox/spec.ts";
import { effectivePruneNames } from "./sandbox/scan.ts";
import { clearUserModelPin, discoveryCollisionWarningsFor, discoveryNoticeText, discoveryWeakeningSignature, leftoverUserOnlyProjectKeys, loadConfig, loadUserConfigRaw, mergeConfig, userConfigPath, projectConfigPath, PROJECT_CONFIG_REL, resolvedClassifierConfig, saveExactToolRulesInTransaction, withGuardConfigTransaction, setUserModelPin, dedupe, type ResolvedGuardConfig } from "./policy/config.ts";
import { bashRunsOnHost, bashWorkspaceReadOnlyReason, childWriteDeniesWorkspace, decide, explainHostShellCommand, pathInsideWriteRoots, qualifyingSwitchRungs, resolveDecision, type Decision, type GuardCall, type HostShellExplanation, type PolicyState } from "./policy/decision.ts";
import { analyzeHostCommand, preloadShellAst, shellAstStatus, type ShellCommandAnalysis } from "./policy/shellast.ts";
import { makeIsProtectedPath } from "./policy/protected.ts";
import { isOwnedExecutor, type OwnedExecutor } from "./policy/classes.ts";
import { adaptStructuredCall, decideStructuredCall, STRUCTURED_ADAPTERS, STRUCTURED_AUTHORIZATION, structuredAuthorizationHandler, type StructuredAdapter, type StructuredRegistry } from "./policy/structured.ts";
import { computeMigration } from "./policy/migrate.ts";
import { classifyAction } from "./policy/classifier.ts";
import { addToConfigScopeInTransaction, effectiveAllowSuggestion, readGrantSuggestion } from "./policy/suggest.ts";
import { parseReadRootInput, parseShellRuleLines, planAllowSave, planDenyRules, validateShellAllowSave, validateShellSave } from "./policy/save.ts";
import { runExecutionPrompt, runReadGrantPrompt, runWriteEditPrompt, type PromptFlowIO } from "./prompt-flow.ts";
import { buildPromptRecord, promptActionFor, promptCallSubjects, promptCallText, PromptRefusalError, promptRefusal, recordedRefusal, refusalOutcomeFor, refusalReason, writePromptRecord, type PromptAction, type PromptOutcome, type PromptRecord, type PromptRecordBase } from "./prompt-record.ts";
import { createGuardEditorStage, createGuardPickerStage } from "./ask-components.ts";
import { ackWorkspaceLock, createSessionState, footerLabel, lockWorkspace, mapToolCallToGuardCall, profileEventPayload, profileChangeAllowed, setProfile, toPolicyState, type GuardSessionState } from "./policy/state.ts";
import { constraintFromParse, INHERIT_ENV, INHERITANCE_VERSION, parseInheritance, type InheritanceConstraint, type InheritanceContract } from "./policy/inheritance.ts";
import { CHILD_CONTRACT_ACK, CHILD_CONTRACT_REQUEST, EXTENSION_PRESENT_ACK, EXTENSION_PRESENT_REQUEST, SUBAGENT_SNAPSHOT_ACK, SUBAGENT_SNAPSHOT_REQUEST, type SubagentAckBase } from "./policy/handshake.ts";
import { resolveWorkspaceScope, scopeContains, SessionShellRuleStore, type SessionShellScope } from "./session-shell-rules.ts";
import { isProfile, ALL_PROFILES, PROFILE_LADDER, nextProfile, hostShellCell, type Profile } from "./policy/profiles.ts";
import { GUARD_STATE_FALLBACK, GUARD_STATE_SECTION, renderGuardStateSection } from "./policy/mode-line.ts";
import { modelLabel, pickableModels } from "../shared/model-selection.ts";
import { createIgnoredPinNotifier, describeIgnoredPin, ignoredPinReasonText, resolveModel, type ResolvedModel } from "../shared/model-pin.ts";

const DEFAULT_CYCLE_SHORTCUT = "ctrl+alt+g";

/** Suffix appended to decision reasons for calls issued by another tool (for example a codemode script). */
const CODEMODE_ORIGIN = "(from codemode script)";

/** The reason/title suffix for a nested call: a leading space plus CODEMODE_ORIGIN, or empty. */
function originSuffix(nested: boolean): string {
	return nested ? ` ${CODEMODE_ORIGIN}` : "";
}

/**
 * Copy `decision` with the codemode origin suffix appended to the reason when
 * `nested` is true. Pi does not render nested tool calls, so guard is the only
 * surface that can label them, and every decision surface (the guard:decision
 * payload, the debug notify, block/deny reasons, and approval dialog titles)
 * renders `reason` directly.
 */
function withCodemodeOrigin(decision: Decision, nested: boolean): Decision {
	return nested ? { ...decision, reason: `${decision.reason}${originSuffix(nested)}` } : decision;
}

/**
 * True when a tool call was issued by another tool (a codemode script, MCP
 * wrapper, or subagent tool). `parentToolCallId` is authoritative on the
 * tool_call hook; a `/` in the id matches the `<parent id>/<n>` shape pi
 * assigns to nested calls, the only signal available on the execute() path,
 * which receives the id but never the parent field. Top-level ids are
 * provider issued (call_..., toolu_...) and slash-free today; a provider that
 * emitted a slash-bearing top-level id would get a false origin label on the
 * execute() path. That label is cosmetic: it changes no enforcement
 * semantics.
 */
function callIsNested(toolCallId?: string, parentToolCallId?: string): boolean {
	return parentToolCallId !== undefined || (typeof toolCallId === "string" && toolCallId.includes("/"));
}

/** Hideable, bounded dialog overlay for guard's four TUI dialogs (see ask-overlay.ts). */
const askSelect = createGuardAskSelect({ ExtensionSelectorComponent, matchesKey, isKeyRelease, isKeyRepeat });

/** Owned stage components for the save/deny/compound prompt flows. */
const editorStage = createGuardEditorStage();
const pickerStage = createGuardPickerStage();

/** Shape of the step-5 handshake request objects this extension accepts. */
function isSubagentRequest(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return keys.every((key) => typeof record[key] === "string" && (record[key] as string).length > 0);
}

function ackId(request: Record<string, unknown> | null): string | null {
	return request && typeof request.id === "string" && request.id ? request.id : null;
}

function ackNonce(request: Record<string, unknown> | null): string | null {
	return request && typeof request.nonce === "string" && request.nonce ? request.nonce : null;
}
const workerParameters = Type.Object({
	action: Type.Optional(Type.Union([Type.Literal("execute"), Type.Literal("status"), Type.Literal("reset")])),
	code: Type.Optional(Type.String()),
	timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 120 })),
});

export default function guard(pi: ExtensionAPI, structuredAdapters: StructuredRegistry = STRUCTURED_ADAPTERS) {
	// Step 5: parse the subagent inheritance contract once per process. Later
	// environment changes must not relax an already-initialized child, and an
	// explicitly present but invalid contract blocks the session instead of
	// falling back to an ordinary default-profile runtime.
	const parsedInheritance = parseInheritance(process.env[INHERIT_ENV]);
	const inheritedConstraint: InheritanceConstraint | null = constraintFromParse(parsedInheritance);
	const inheritedContract: InheritanceContract | null = parsedInheritance.ok ? parsedInheritance.contract : null;
	let state: GuardSessionState | null = null;
	let config: ResolvedGuardConfig | null = null;
	let runtime: GuardRuntime | null = null;
	// One gate per factory serializes every guard-owned dialog. It is never
	// replaced: a stale selector may still own the TUI's single dialog slot
	// during a session change, so only its requests are invalidated.
	const dialogs = new DialogGate();
	let lastCtx: ExtensionContext | null = null;
	let debugEnabled = false;
	// Session-scoped host-shell allow rules ("Allow for this session"):
	// reviewed rules held in memory only, bound to the granting workspace and
	// its descendants, never written to config and never inherited by child
	// agents. A fresh session start clears them; tree navigation, compaction,
	// config reloads, and profile changes preserve them.
	const sessionShellRules = new SessionShellRuleStore();
	let sessionReadRoots: string[] = [];
	// Signature of the last discovery weakening notice shown this session; reset
	// on a fresh session start, written only from publish().
	let discoveryNoticeSignature: string | null = null;
	let annotationSnapshot: Array<{ name: string; annotations?: ToolAnnotations }> | null = null;
	const classifierCache = new Map<string, { verdict: "allow" | "soft_deny" | "hard_deny" | "no_match"; reason: string }>();
	// Once-per-session dedupe for the ignored classifier pin notice (keyed by
	// the pin ref) and the leftover project pin keys warning; both reset on a
	// fresh session start.
	const pinNotifier = createIgnoredPinNotifier();
	let projectPinKeysNotified = false;
	// Once-per-session notice for an unavailable bash parser (host shell then
	// fails closed to a prompt on every command).
	let shellAstNotified = false;
	// Once-per-session notice for a failed prompt record (see recordPrompt).
	let promptRecordWarned = false;

	function getAnnotations(name: string): ToolAnnotations | undefined {
		if (annotationSnapshot === null) annotationSnapshot = pi.getAllTools().map((t) => ({ name: t.name, annotations: t.annotations }));
		return annotationSnapshot.find((t) => t.name === name)?.annotations;
	}
	// Every detection call passes the configured backend switch, so the mapping
	// sits here instead of at five call sites that could drift apart.
	const detectForConfig = (cfg: ResolvedGuardConfig) => detectSandboxMode({ gondolinEnabled: cfg.gondolin });

	function effectiveConfig(): ResolvedGuardConfig {
		if (!config) throw new Error("guard session state not initialized");
		// `config.cwd` is the loaded workspace and is kept equal to the session cwd
		// by startSession (a tree/cwd replacement reloads the config before the
		// runtime is rebuilt), so this overlay matches the ctx.cwd used everywhere
		// else; a divergence would drop a grant rather than apply it elsewhere.
		return overlaySessionPolicy(config, config.cwd);
	}
	function policyFor(ctx: ExtensionContext): PolicyState {
		if (!state || !runtime) throw new Error("guard session state not initialized");
		if (runtime.policy.cwd !== ctx.cwd) throw new Error("guard cwd changed; awaiting session replacement");
		return { ...runtime.policy, interactive: ctx.hasUI };
	}
	function updateFooter(ctx: ExtensionContext): void {
		try {
			const label = [state ? footerLabel(state) : "", runtime?.teardownFailure ? "execution blocked (unresolved teardown)" : ""].filter(Boolean).join(" | ");
			ctx.ui.setStatus("guard", label ? ctx.ui.theme.fg(state?.profile === "unrestricted" ? "error" : "warning", `guard: ${label}`) : undefined);
		} catch { /* best effort */ }
	}
	function emitProfile(ctx: ExtensionContext): void {
		if (state && config) pi.events.emit("guard:profile", profileEventPayload(state, effectiveConfig(), ctx.cwd, ctx.hasUI));
	}
	function publish(ctx: ExtensionContext): void {
		updateFooter(ctx);
		emitProfile(ctx);
		if (config) maybeNotifyDiscovery(ctx, effectiveConfig());
	}
	function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" = "info"): void {
		try { ctx.ui.notify(message, level); } catch { /* notification does not weaken enforcement */ }
	}
	/**
	 * One warning per session about discovery settings that weaken the
	 * fail-closed defaults (extra prune basenames, or a raised cap/timeout).
	 * Best effort and never read by enforcement. Called only from publish(), so
	 * a failed policy publication never consumes the signature; a stricter-than-
	 * default setting yields a null signature and stays silent.
	 */
	function maybeNotifyDiscovery(ctx: ExtensionContext, cfg: ResolvedGuardConfig): void {
		const signature = discoveryWeakeningSignature(cfg);
		if (signature === discoveryNoticeSignature) return;
		discoveryNoticeSignature = signature;
		const text = discoveryNoticeText(cfg);
		if (text) notify(ctx, text, "warning");
	}
	/**
	 * Open one guard dialog selector. Presentation routing only: TUI hosts
	 * render inline in the editor slot by default (runDialogStage in
	 * ask-overlay.ts stacks the hideable overlay through Pi's overlay mode when
	 * another overlay is on screen); hosts or modes without the required
	 * capabilities fall back to the plain signal-aware native selector inside
	 * the adapter.
	 */
	async function gatedSelect(ctx: ExtensionContext, title: string, options: string[], signal: AbortSignal): Promise<string | undefined> {
		if (ctx.mode !== "tui") return ctx.ui.select(title, options, { signal });
		return askSelect(ctx.ui, title, options, signal);
	}
	/**
	 * Wrap one admitted guard interaction (every stage of a dialog: selector,
	 * editor, picker, preview, steering input) so the TUI working spinner is
	 * hidden once for the complete body and `herdr:blocked` spans the whole
	 * lease instead of flashing between stages. Visibility failures are
	 * cosmetic and never change the interaction's result; restoration always
	 * passes true because the UI API has no visibility getter. RPC and print
	 * have no terminal spinner (the RPC setter is a no-op) but still emit the
	 * herdr events, matching the previous per-selector coverage. The blocked
	 * program status (OSC 7501) that Herdr's app reads for pane attention is
	 * carried by the stage mounts themselves (see ask-overlay.ts), each with
	 * the dialog title's first line as its message.
	 */
	async function admittedDialog<T>(ctx: ExtensionContext, body: () => Promise<T>): Promise<T> {
		// Report blocked to the herdr TUI product (its pi integration listens on
		// this bus event) while a guard dialog awaits user input; ignored outside
		// herdr, and released in the finally below on every settle path. Herdr's
		// app reads the blocked program status above instead.
		pi.events.emit("herdr:blocked", { active: true, label: "guard: awaiting user input" });
		try {
			if (ctx.mode !== "tui") return await body();
			try { ctx.ui.setWorkingVisible(false); } catch { /* cosmetic; the dialog outcome is unaffected */ }
			try { return await body(); } finally {
				try { ctx.ui.setWorkingVisible(true); } catch { /* cosmetic; never masks the dialog's result or error */ }
			}
		} finally {
			pi.events.emit("herdr:blocked", { active: false });
		}
	}
	/**
	 * Run one admitted permission dialog under the standard lease: pre-display
	 * validation, the complete interaction, post-answer validation, and the
	 * measured dialog time. The lease covers the whole dialog and excludes the
	 * classifier that preceded it and the commits that follow it: persistence and
	 * execution happen after it releases, so a transition an answer triggers can
	 * no longer cancel its own dialog. `expired` is this flow's staleness
	 * message, and `signal` is the owning operation's when it has one.
	 */
	async function runPromptLease<T>(rt: GuardRuntime, ctx: ExtensionContext, epoch: number, cwd: string, signal: AbortSignal | undefined, expired: string, prompt: (dialogSignal: AbortSignal) => Promise<T>): Promise<{ outcome: T; dialogMs: number }> {
		const started = Date.now();
		const outcome = await dialogs.run({ signal }, async (dialogSignal) => {
			dialogSignal.throwIfAborted();
			assertDialogCurrent(rt, epoch, ctx, cwd, expired);
			const result = await admittedDialog(ctx, () => prompt(dialogSignal));
			dialogSignal.throwIfAborted();
			assertDialogCurrent(rt, epoch, ctx, cwd, expired);
			return result;
		});
		assertCallActive(signal);
		return { outcome, dialogMs: Date.now() - started };
	}
	/**
	 * True when the host can mount guard's editor/picker stages (full save
	 * contract). They need `ui.custom` (every TUI host provides it): the inline
	 * editor slot by default, Pi's overlay mode as the stacking fallback inside
	 * the stages themselves.
	 */
	function customStagesFor(ctx: ExtensionContext): boolean {
		return ctx.mode === "tui" && typeof (ctx.ui as { custom?: unknown }).custom === "function";
	}
	/** The prompt-flow IO surface for one dialog body, bound to this context. */
	function promptIO(ctx: ExtensionContext): PromptFlowIO {
		const stages = customStagesFor(ctx);
		return {
			select: (title, options, signal) => gatedSelect(ctx, title, options, signal),
			editor: stages ? (title, prefill, signal, noteFor) => editorStage(ctx.ui, signal, { title, prefill, noteFor }) : undefined,
			picker: stages ? (title, steps, signal, options) => pickerStage(ctx.ui, signal, { title, steps, preselectedOccurrenceIds: options?.preselectedOccurrenceIds, requireSelection: options?.requireSelection }) : undefined,
			inputText: (title, signal) => ctx.ui.input(title, undefined, { signal }),
			notify: (message, level) => notify(ctx, message, level),
		};
	}
	function configDestination(ctx: ExtensionContext, scope: "project" | "user"): string {
		return scope === "project" ? `${ctx.cwd}/.pi/guard.local.json` : `${homedir()}/.pi/agent/guard.json`;
	}
	/**
	 * One info notification after any rule-save commit: scope, destination
	 * path, and rule count; a partial allow save adds the number of steps that
	 * still prompt (omitted when the merged policy already allows the complete
	 * call). Best effort only: a notification failure never fails the commit
	 * and never grants or withholds authorization.
	 */
	function announceSave(ctx: ExtensionContext, scope: "project" | "user", intent: "allow" | "deny", count: number, freshExplanation?: HostShellExplanation): void {
		let message = `guard: saved ${count} ${intent} rule(s) for ${scope} (${configDestination(ctx, scope)})`;
		if (intent === "allow" && freshExplanation && freshExplanation.decision.action !== "allow") {
			message += `; ${stillPromptingCount(freshExplanation)} step(s) still prompt`;
		}
		notify(ctx, message);
	}
	/** Prompting/classify steps left after an allow commit, for the save notice (0 on an unavailable breakdown). */
	function stillPromptingCount(explanation: HostShellExplanation): number {
		return explanation.breakdown.available
			? explanation.steps.filter((step) => step.decision.action === "prompt" || step.decision.action === "classify").length
			: 0;
	}
	/**
	 * One info notification after a session grant commit: the memory-only
	 * lifetime, the workspace scope, and (for a partial grant) how many steps
	 * still prompt. Best effort only, like announceSave.
	 */
	function announceSessionAllow(ctx: ExtensionContext, scope: SessionShellScope, count: number, freshExplanation?: HostShellExplanation): void {
		let message = `guard: ${count} allow rule(s) granted for this session (${scope.workspace} and its subdirectories; memory only, nothing was written to the config)`;
		if (freshExplanation && freshExplanation.decision.action !== "allow") message += `; ${stillPromptingCount(freshExplanation)} step(s) still prompt`;
		notify(ctx, message);
	}
	/**
	 * The classifier model: the user-config "model" pin when it resolves and
	 * has configured auth, else the session model. An unpinned session model
	 * without configured auth maps to no model, so the existing "no
	 * classifier model available" path applies.
	 */
	function resolveClassifier(ctx: ExtensionContext): ResolvedModel {
		const resolved = resolveModel(config?.model, ctx.model, ctx.modelRegistry);
		if (!resolved.pinned && resolved.model && !ctx.modelRegistry.hasConfiguredAuth(resolved.model)) return { ...resolved, model: undefined };
		return resolved;
	}
	function classifierModel(ctx: ExtensionContext): Model<Api> | undefined {
		return resolveClassifier(ctx).model;
	}
	/** Recompute the session's classifier label after a config change, then publish: startSession only computes it once, so a /guard reload or a /guard model write would otherwise leave a stale label in the footer. */
	function refreshClassifierLabel(ctx: ExtensionContext): void {
		if (!state) return;
		try { state.classifierLabel = classifierModel(ctx)?.id ?? null; } catch { state.classifierLabel = null; }
		publish(ctx);
	}
	async function classify(call: GuardCall, ctx: ExtensionContext) {
		const model = classifierModel(ctx);
		if (!model || !config) return { verdict: "no_match" as const, reason: "no classifier model available" };
		const tool = call.kind === "host-shell" ? call.shell === "pwsh" ? "pwsh" : "HostBash" : "tool" in call ? call.tool : call.kind === "web-fetch" ? "webfetch" : "unknown";
		const input = call.kind === "host-shell" || call.kind === "sandboxed-exec" ? { command: call.command ?? "" } : call.kind === "local-read" || call.kind === "local-write" ? { path: call.path ?? "" } : call.kind === "web-fetch" ? { url: call.url } : call.kind === "remote-write" ? call.input ?? {} : {};
		return { ...await classifyAction((m, cc) => ctx.modelRegistry.streamSimple(m, cc).result(), model, tool, input, resolvedClassifierConfig(config), classifierCache), modelId: String(model.id) };
	}
	function mappedCall(name: string, input: Record<string, unknown>) {
		return mapToolCallToGuardCall(name, input, effectiveConfig(), getAnnotations);
	}
	async function analysisFor(call: GuardCall): Promise<ShellCommandAnalysis | null> {
		if (call.kind !== "host-shell" || call.shell !== "host-bash") return null;
		return analyzeHostCommand(call.command);
	}
	async function decisionFor(name: string, input: Record<string, unknown>, ctx: ExtensionContext, policy = policyFor(ctx), analysis?: ShellCommandAnalysis | null): Promise<Decision> {
		const call = mappedCall(name, input).call;
		const resolved = analysis !== undefined ? analysis : await analysisFor(call);
		return resolveDecision({ ...policy, interactive: ctx.hasUI }, call, (c) => classify(c, ctx), resolved);
	}
	/**
	 * Revalidate a captured dialog context immediately before display and
	 * after answering: operation cancellation is checked separately through
	 * the gate's dialog signal (throwIfAborted), this covers runtime identity,
	 * epoch, availability, unresolved teardown, and cwd compatibility.
	 */
	function assertDialogCurrent(rt: GuardRuntime, epoch: number, ctx: ExtensionContext, cwd: string, expired: string): void {
		if (rt !== runtime || epoch !== rt.epoch || rt.teardownFailure) throw promptRefusal("expired", expired);
		rt.assertAvailable();
		if (rt.policy.cwd !== cwd || ctx.cwd !== cwd) throw promptRefusal("expired", "guard cwd changed; awaiting session replacement");
	}
	function configSignature(cfg: ResolvedGuardConfig): string {
		const { warnings: _warnings, ...policy } = cfg as ResolvedGuardConfig & { warnings?: string[] };
		return JSON.stringify(policy);
	}
	/**
	 * One derived config for policy construction: session read roots plus the
	 * session host-shell allow rules applicable to `cwd`, merged on top of a
	 * disk-loaded config. Never stored, never persisted, and never part of a
	 * configSignature; every policy construction path (effectiveConfig, fresh
	 * disk validation, transition, and runtime creation) goes through this one
	 * helper so no path can silently drop a grant or emit one to disk.
	 */
	function overlaySessionPolicy(cfg: ResolvedGuardConfig, cwd: string): ResolvedGuardConfig {
		const readRoots = [...new Set([...cfg.readRoots, ...sessionReadRoots])];
		const allow = sessionShellRules.rulesFor(cwd);
		return {
			...cfg,
			readRoots,
			hostBash: allow.length === 0 ? cfg.hostBash : { ...cfg.hostBash, allow: dedupe([...cfg.hostBash.allow, ...allow]) },
		};
	}
	/** The effective policy state for a freshly loaded config, including the session overlays. */
	function policyWithSessionOverlays(ctx: ExtensionContext, cfg: ResolvedGuardConfig): PolicyState {
		if (!state || !runtime) throw new Error("guard session state not initialized");
		return toPolicyState(state, overlaySessionPolicy(cfg, ctx.cwd), ctx.cwd, ctx.hasUI);
	}
	/**
	 * Deliver post-denial steering through the existing SDK handoff. The
	 * captured owner (call signal, runtime identity, cwd, and the owning commit
	 * epoch recorded synchronously in beforeCommit) is checked immediately
	 * before the synchronous dispatch; invalid ownership suppresses dispatch.
	 * Once handed to pi.sendUserMessage, existing SDK semantics apply: the call
	 * returns void and input handlers or SDK processing can delay delivery
	 * beyond a later abort. Guard owns the pre-dispatch checks only; there is
	 * no post-dispatch cancellation, ownership binding, or rollback.
	 */
	function deliverSteering(text: string | undefined, signal: AbortSignal | undefined, rt: GuardRuntime, owningEpoch: number, cwd: string): void {
		if (!text) return;
		if (rt !== runtime || rt.teardownFailure) return;
		if (rt.epoch !== owningEpoch || rt.policy.cwd !== cwd) return;
		if (signal?.aborted) return;
		pi.sendUserMessage(text, { deliverAs: "steer" });
	}
	async function transition(next: GuardSessionState, cfg: ResolvedGuardConfig, ctx: ExtensionContext, persistence?: { epoch: number; beforeCommit: () => ResolvedGuardConfig }, commandGuard?: { epoch: number; check: () => void }): Promise<void> {
		if (!runtime) throw new Error("guard session state not initialized");
		// A policy boundary invalidates every queued or open dialog
		// synchronously, before the first await. A dialog that produced this
		// transition already left the gate, so a successful save, grant, or
		// profile choice cannot cancel itself; other pending dialogs fail closed.
		dialogs.invalidate("approval expired after a policy change");
		const rt = runtime;
		const baseState = state;
		let committedConfig = cfg;
		const policy = toPolicyState(next, overlaySessionPolicy(cfg, ctx.cwd), ctx.cwd, ctx.hasUI);
		await rt.transition(policy, next.sandbox ?? detectForConfig(cfg), () => {
			state = { ...next, workspaceLocked: rt.policy.workspaceLocked, workspaceLockReason: rt.policy.workspaceLocked ? state?.workspaceLockReason ?? next.workspaceLockReason : null };
			config = committedConfig;
			annotationSnapshot = null;
			classifierCache.clear();
			publish(ctx);
		}, () => {
			if (rt !== runtime || state !== baseState) throw new Error("guard: stale policy transition; retry the request");
		}, persistence ? { preempt: true, invalidateWorkers: true, expectedEpoch: persistence.epoch, beforeCommit: () => {
			// Command-only final commit guard: recheck the captured owner signal
			// after all asynchronous teardown, immediately before persistence or
			// policy assignment. Never a general cancellation framework.
			commandGuard?.check();
			committedConfig = persistence.beforeCommit();
			return toPolicyState(next, overlaySessionPolicy(committedConfig, ctx.cwd), ctx.cwd, ctx.hasUI);
		} } : commandGuard ? { expectedEpoch: commandGuard.epoch, beforeCommit: commandGuard.check } : undefined);
	}

	/** Once-per-session notices about the user-only keys: ignored project-scope keys, and a classifier pin that cannot be used. Best effort. */
	function notifyPinIssues(ctx: ExtensionContext): void {
		if (!projectPinKeysNotified) {
			let keys: string[] = [];
			try { keys = leftoverUserOnlyProjectKeys(ctx.cwd); } catch { /* unreadable project config: loadConfig already warned */ }
			if (keys.length) {
				projectPinKeysNotified = true;
				notify(ctx, `guard: ${keys.map((k) => `"${k}"`).join(" and ")} in ${join(ctx.cwd, PROJECT_CONFIG_REL)} ${keys.length > 1 ? "are" : "is"} ignored: these keys are read from the user config only. Set them in ${userConfigPath()} instead.`, "warning");
			}
		}
		let resolved: ResolvedModel;
		try { resolved = resolveClassifier(ctx); } catch { return; }
		const ignored = resolved.ignoredPin;
		if (ignored) {
			pinNotifier.notifyOnce(ignored.ref, () => notify(ctx, describeIgnoredPin("guard: classifier", ignored, resolved.model), "warning"));
		}
	}
	async function startSession(ctx: ExtensionContext, fresh: boolean): Promise<void> {
		if (fresh) {
			discoveryNoticeSignature = null;
			pinNotifier.reset();
			projectPinKeysNotified = false;
			shellAstNotified = false;
			promptRecordWarned = false;
		}
		if (runtime) {
			dialogs.invalidate("approval expired after a session replacement");
			await runtime.dispose(fresh ? "session replacement" : "session tree/cwd replacement");
		}
		lastCtx = ctx;
		if (fresh || !state || !config) {
			config = loadConfig(ctx.cwd);
			sessionReadRoots = [];
			sessionShellRules.reset();
			state = createSessionState({ config, sandbox: detectForConfig(config), cwd: ctx.cwd, interactive: ctx.hasUI, inherited: inheritedConstraint });
		} else if (config.cwd !== ctx.cwd) {
			config = loadConfig(ctx.cwd);
		}
		annotationSnapshot = null;
		classifierCache.clear();
		if (inheritedConstraint && "error" in inheritedConstraint) {
			// Invalid inheritance: keep the explicit blocked state, never an
			// executable default-profile runtime. Owned executors fail closed
			// because policyFor() and authorize() require a runtime.
			state.classifierLabel = null;
			notify(ctx, `guard: subagent inheritance is invalid; guard is blocked for this session: ${inheritedConstraint.error}`, "warning");
			publish(ctx);
			return;
		}
		try { state.classifierLabel = classifierModel(ctx)?.id ?? null; } catch { state.classifierLabel = null; }
		runtime = new GuardRuntime({
			policy: toPolicyState(state, effectiveConfig(), ctx.cwd, ctx.hasUI), detection: state.sandbox ?? detectForConfig(config),
			// Audit locking advances the epoch without the central transition
			// wrapper, so invalidation happens here, synchronously in the callback.
			onLock: (reason) => { dialogs.invalidate("approval expired; the workspace locked"); if (state) { lockWorkspace(state, reason); updateFooter(ctx); } },
			onWarning: (message) => { updateFooter(ctx); notify(ctx, message, "warning"); },
			onLockSettled: () => publish(ctx),
		});
		for (const warning of (config as ResolvedGuardConfig & { warnings?: string[] }).warnings ?? []) notify(ctx, warning, "warning");
		notifyPinIssues(ctx);
		const shellAst = await preloadShellAst();
		if (!shellAst.available && !shellAstNotified) {
			shellAstNotified = true;
			notify(ctx, `guard: bash parser unavailable; host shell commands will fail closed to a prompt (${shellAst.diagnostic ?? "unknown reason"})`, "warning");
		}
		publish(ctx);
	}
	pi.on("session_start", async (_event, ctx) => { await startSession(ctx, true); });
	pi.on("session_tree", async (_event, ctx) => { await startSession(ctx, false); });
	// Model-visible guard state: one advisory `guard_state` section per run,
	// rebuilt from the live session state because pi normalizes fresh prompt
	// options for every run (a mutation never carries over). A change lands as a
	// patch for that section alone. Advisory only: the policy path never reads
	// it, so the prompt line can never widen or narrow a decision.
	pi.on("before_agent_start", (event, ctx) => {
		const inherited = state?.inherited ?? null;
		let line: string | null;
		try {
			line = renderGuardStateSection({
				initialized: state !== null,
				inheritanceError: inherited !== null && "error" in inherited ? inherited.error : null,
				teardownFailure: runtime?.teardownFailure ?? null,
				profile: state?.profile ?? "default",
				sandboxMode: state?.sandbox?.mode ?? null,
				sandboxBackend: state?.sandbox?.backend,
				workspaceLocked: state?.workspaceLocked ?? false,
				inheritedProfile: inherited !== null && "profile" in inherited ? inherited.profile : null,
				interactive: ctx.hasUI,
				bashWorkspaceReadOnly: runtime !== null && childWriteDeniesWorkspace(runtime.policy),
				shellAstDiagnostic: shellAstStatus().available ? null : shellAstStatus().diagnostic,
			});
		} catch {
			// The renderer is total; this is belt and braces so a prompt-surface
			// failure can never take the run down with it.
			line = GUARD_STATE_FALLBACK;
		}
		if (line === null) return;
		try {
			event.systemPromptOptions.sections[GUARD_STATE_SECTION] = line;
		} catch {
			notify(ctx, "guard: could not attach the guard state to this run's prompt", "warning");
			return;
		}
		// Report a degraded line: presence of the section is meant to mean guard
		// is up and stating its effective state.
		if (line === GUARD_STATE_FALLBACK) notify(ctx, "guard: could not render the effective guard state for this run", "warning");
	});
	// An unpinned (or ignored-pin) classifier follows the session model, so a
	// model switch must refresh the footer's classifier label. Footer only:
	// the profile event payload carries no classifier field.
	pi.on("model_select", async (_event, ctx) => {
		if (!state || !runtime) return;
		try { state.classifierLabel = classifierModel(ctx)?.id ?? null; } catch { state.classifierLabel = null; }
		updateFooter(ctx);
	});
	pi.on("session_shutdown", async () => {
		dialogs.invalidate("approval expired during shutdown");
		if (runtime) await runtime.dispose();
		runtime = null;
		lastCtx = null;
	});

	// Enrollment alone cannot enforce a hook-time decision: cooperating tools
	// must call executeStructured from their own execute boundary.
	pi.events.on(STRUCTURED_AUTHORIZATION, structuredAuthorizationHandler(async (request) => {
		const { tool, input, ctx, toolCallId, signal } = request;
		const nested = callIsNested(toolCallId);
		let base: () => PromptRecordBase = () => ({ tool, class: "structured", kind: "structured", subjects: [], display: "", reason: "structured authorization failed", profile: sessionProfile(), fromCodemode: nested, toolCallId });
		try {
			const adapter = structuredAdapters.get(tool);
			if (!adapter || isOwnedExecutor(tool) || ["write", "edit"].includes(tool.toLowerCase()) || !runtime) throw new Error("structured route unavailable or conflicts with existing enforcement");
			const handoff = await enforceStructured(runtime, tool, input, adapter, ctx, signal, toolCallId, (next) => { base = next; });
			return () => {
				try { return handoff(); } catch (err) { recordRefusal(ctx, base, err); throw err; }
			};
		} catch (err) {
			recordRefusal(ctx, base, err);
			throw err;
		}
	}));

	pi.on("tool_call", async (event, ctx) => {
		const owned = isOwnedExecutor(event.toolName);
		if (!owned && !["write", "edit"].includes(event.toolName.toLowerCase()) && structuredAdapters.has(event.toolName)) return;
		// Write/edit on non-owned tools is enforced (settled 2026-10-16 design):
		// block on deny, approval dialog on prompt. Everything else stays
		// observe-only. Captured outside the try so failures fail closed.
		const enforceWriteEdit = !owned && (event.toolName.toLowerCase() === "write" || event.toolName.toLowerCase() === "edit");
		// Also outside the try: the codemode origin, so the record of a failure
		// that happens before any decision can still carry it.
		const nested = callIsNested(event.toolCallId, event.parentToolCallId);
		let decided: (() => PromptRecordBase) | null = null;
		try {
			const input = (event.input ?? {}) as Record<string, unknown>;
			const policy = policyFor(ctx);
			const mapped = mappedCall(event.toolName, input);
			const analysis = await analysisFor(mapped.call);
			// No classifier or dialog here for owned tools: execute is authoritative.
			const decision = owned ? decide({ ...policy, interactive: ctx.hasUI }, mapped.call, analysis) : await decisionFor(event.toolName, input, ctx, policy, analysis);
			const labeled = withCodemodeOrigin(decision, nested);
			// Pathless local writes (memory_write, scratchpad, ...) stay observe-only.
			const enforced = enforceWriteEdit && mapped.call.kind === "local-write" && mapped.call.path !== undefined;
			// Built inside the record's try, never here.
			const base = (): PromptRecordBase => recordBaseFor(event.toolName, mapped, labeled.reason, promptActionFor(labeled.action), analysis, nested, event.toolCallId);
			decided = base;
			pi.events.emit("guard:decision", { toolName: event.toolName, class: mapped.cls, call: mapped.call, ...labeled, enforcement: owned || enforced, fromCodemode: nested });
			if (debugEnabled) notify(ctx, `[guard ${owned || enforced ? "enforce" : "observe"}] ${event.toolName}: ${labeled.action} (${labeled.reason})`);
			if (owned && (labeled.action === "deny" || runtime?.teardownFailure)) {
				// A teardown failure blocks an otherwise allowed call; a prompt collapsed
				// by finalize() is the headless deny; everything else is a policy deny.
				const blocked = runtime?.teardownFailure ?? labeled.reason;
				const outcome: PromptOutcome = runtime?.teardownFailure ? "expired" : labeled.nonInteractive ? "headless-deny" : "deny";
				recordPrompt(ctx, () => buildPromptRecord(base(), outcome, { reason: blocked }));
				return { block: true, reason: blocked };
			}
			if (enforced && runtime) return await enforceLocalWrite(runtime, event.toolName, mapped, ctx, labeled, event.toolCallId, nested);
		} catch (err) {
			// Fail closed first, then record: the record is best effort and must never
			// change the block reason or whether the call is blocked at all.
			const fallback = (): PromptRecordBase => {
				let cls = "unknown";
				let kind = "unknown";
				try {
					const retry = mappedCall(event.toolName, (event.input ?? {}) as Record<string, unknown>);
					cls = retry.cls;
					kind = retry.call.kind;
				} catch { /* an unmappable tool is still named by the record */ }
				return { tool: event.toolName, class: cls, kind, subjects: [], display: "", reason: refusalReason(err), profile: sessionProfile(), fromCodemode: nested, toolCallId: event.toolCallId };
			};
			if (owned) { recordRefusal(ctx, decided ?? fallback, err); return { block: true, reason: `guard: authorization failed closed: ${String(err)}` }; }
			if (enforceWriteEdit) { recordRefusal(ctx, decided ?? fallback, err); return { block: true, reason: `guard: write/edit authorization failed closed: ${String(err)}` }; }
			// Observation errors never block unrelated tools.
		}
	});
	/** Structured adapters are opt-in; production enrolls fs_list and fs_manage. */
	async function enforceStructured(rt: GuardRuntime, tool: string, input: unknown, adapter: StructuredAdapter, ctx: ExtensionContext, signal: AbortSignal | undefined, toolCallId: string, setBase: (base: () => PromptRecordBase) => void) {
		const cwd = ctx.cwd;
		const original = adaptStructuredCall(adapter, structuredClone(input), cwd);
		const identity = JSON.stringify(original);
		const rules = original.effects.map(({ subject }) => ({ tool, subject, match: "exact" as const }));
		const remote = original.effects.some((effect) => effect.kind === "remote-write");
		const diskContents = () => [userConfigPath(), projectConfigPath(cwd)].map((path) => {
			try { return readFileSync(path, "utf8"); }
			catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; throw err; }
		});
		const sameCall = () => {
			if (JSON.stringify(adaptStructuredCall(adapter, structuredClone(input), cwd)) !== identity) throw new Error("structured call changed during authorization");
		};
		const evaluate = (policy: PolicyState) => decideStructuredCall(tool, original, policy.config, (effect) => {
			const mapped: GuardCall = effect.kind === "remote-write"
				? { kind: "remote-write", tool }
				: { kind: effect.kind, tool, path: effect.path };
			const result = decide({ ...policy, interactive: true }, mapped, null);
			return result.action === "classify" ? { action: "prompt", reason: "structured effect requires classification or approval" } : { action: result.action, reason: result.reason };
		});
		for (;;) {
			const epoch = rt.epoch;
			assertCallActive(signal);
			assertDialogCurrent(rt, epoch, ctx, cwd, "guard: structured authorization expired");
			sameCall();
			const rawDisk = JSON.stringify(diskContents());
			const disk = loadConfig(cwd);
			if (JSON.stringify(diskContents()) !== rawDisk) throw new Error("guard config changed during read");
			if (configSignature(disk) !== configSignature(config!)) throw new Error("guard config changed; reload before authorizing structured calls");
			let used = false;
			const handoff = () => {
				if (used) throw new Error("guard: structured authorization already used");
				used = true;
				assertCallActive(signal);
				assertDialogCurrent(rt, epoch, ctx, cwd, "guard: structured authorization expired");
				sameCall();
				if (JSON.stringify(diskContents()) !== rawDisk) throw new Error("guard config changed before execution");
				return Object.freeze({ policy: structuredClone(policyFor(ctx)) });
			};
			const policy = policyFor(ctx);
			const decision = evaluate(policy);
			const nested = callIsNested(toolCallId);
			const base = (): PromptRecordBase => ({ tool, class: "structured", kind: "structured", action: decision.action, subjects: original.effects.map((effect) => effect.subject), display: JSON.stringify(original.effects), reason: decision.reason, profile: sessionProfile(), fromCodemode: nested, toolCallId });
			setBase(base);
			pi.events.emit("guard:decision", { toolName: tool, class: "structured", call: structuredClone(original), ...decision, enforcement: true, fromCodemode: nested });
			if (decision.action === "deny") {
				recordPrompt(ctx, () => buildPromptRecord(base(), "deny"));
				throw recordedRefusal(`guard: ${decision.reason}`);
			}
			if (decision.action === "allow") return handoff;
			if (!ctx.hasUI) {
				recordPrompt(ctx, () => buildPromptRecord(base(), "headless-deny"));
				throw recordedRefusal("guard: headless structured prompts deny");
			}
			const hypothetical = { ...policy, config: { ...policy.config, toolRules: { ...policy.config.toolRules, allow: [...policy.config.toolRules.allow, ...rules] } } };
			const canSaveAllow = !remote && evaluate(hypothetical).action === "allow";
			const options = ["Allow once", "Deny", ...(canSaveAllow ? ["Save allow (project)", "Save allow (user)"] : []), ...(!remote ? ["Save deny (project)", "Save deny (user)"] : [])];
			const title = `guard: ${tool}: ${decision.reason}\nEffects: ${JSON.stringify(original.effects)}`;
			const { outcome, dialogMs } = await runPromptLease(rt, ctx, epoch, cwd, signal, "guard: structured approval expired", async (dialogSignal) => {
				const choice = await promptIO(ctx).select(title, options, dialogSignal);
				if (!choice?.startsWith("Save ")) return choice;
				const scope = choice.endsWith("(project)") ? "project" : "user";
				const preview = `${choice} to ${configDestination(ctx, scope)}\nThese rules match each effect independently, including in future calls with other effects.\nExact rules: ${JSON.stringify(rules)}\nEffects: ${JSON.stringify(original.effects)}`;
				const confirm = await promptIO(ctx).select(preview, ["Confirm", "Cancel"], dialogSignal);
				return confirm === "Confirm" ? choice : undefined;
			});
			assertCallActive(signal);
			assertDialogCurrent(rt, epoch, ctx, cwd, "guard: structured approval expired");
			sameCall();
			if (JSON.stringify(diskContents()) !== rawDisk || configSignature(loadConfig(cwd)) !== configSignature(disk)) throw new Error("guard config changed during approval");
			const freshDecision = evaluate(policyFor(ctx));
			if (JSON.stringify(freshDecision) !== JSON.stringify(decision)) throw new Error("structured decision changed during approval");
			if (outcome === "Allow once") {
				recordPrompt(ctx, () => buildPromptRecord(base(), "allow-once", { dialogMs }));
				return handoff;
			}
			if (!outcome || !options.includes(outcome) || !outcome.startsWith("Save ")) {
				recordPrompt(ctx, () => buildPromptRecord(base(), "deny-once", { dialogMs }));
				throw recordedRefusal("guard: structured call denied");
			}
			const intent = outcome.startsWith("Save allow") ? "allow" : "deny";
			const scope = outcome.endsWith("(project)") ? "project" : "user";
			const candidate = { ...disk, toolRules: { ...disk.toolRules, [intent]: [...disk.toolRules[intent], ...rules] } };
			const expected = intent === "allow" ? "allow" : "deny";
			if (evaluate(policyWithSessionOverlays(ctx, candidate)).action !== expected) throw new Error("saved rules would not authorize the complete call");
			await transition({ ...state! }, candidate, ctx, { epoch, beforeCommit: () => {
				assertCallActive(signal);
				sameCall();
				return withGuardConfigTransaction(cwd, homedir(), (tx) => {
					if (JSON.stringify(diskContents()) !== rawDisk) throw new Error("guard config changed before save");
					const locked = mergeConfig(tx.user, tx.project, cwd, homedir());
					if (tx.warnings.length || configSignature(locked) !== configSignature(disk)) throw new Error("guard config changed before save");
					const next = { ...locked, toolRules: { ...locked.toolRules, [intent]: [...locked.toolRules[intent], ...rules] } };
					if (evaluate(policyWithSessionOverlays(ctx, next)).action !== expected) throw new Error("structured save no longer valid");
					saveExactToolRulesInTransaction(tx, scope, intent, rules);
					return mergeConfig(tx.user, tx.project, cwd, homedir());
				});
			} });
			recordPrompt(ctx, () => buildPromptRecord(base(), intent === "deny" ? "save-deny" : "save-allow", { dialogMs, scope, rules: rules.map((rule) => JSON.stringify(rule)) }));
			if (intent === "deny") throw recordedRefusal("guard: structured deny rule saved");
			// A save never grants execution: loop and reauthorize under the committed policy.
		}
	}
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "grep" && event.toolName !== "ffgrep") return;
		try { return filterSearchResult(event as unknown as SearchResultEvent, { profile: state?.profile ?? "default", cwd: ctx.cwd, config: effectiveConfig() }); }
		catch { return { content: [{ type: "text" as const, text: "Search result suppressed by guard: unable to safely filter masked files." }], details: undefined, isError: true }; }
	});

	/**
	 * Abort of the owning operation: a refusal with no answer, classified as a
	 * cancellation by whichever surface catches it.
	 */
	function assertCallActive(signal?: AbortSignal): void {
		if (signal?.aborted) throw promptRefusal("cancelled", "guard: call aborted; nothing saved or executed");
	}
	// ── Prompt records ───────────────────────────────────────────────────────
	// One custom session entry per interactive prompt and per refusal (design:
	// docs/guard-design.md "Prompt records"). Ledger only: a record never
	// authorizes, denies, or changes a block reason, and a write failure is
	// swallowed behind at most one warning per session. Every payload is built
	// inside writePromptRecord's try, because building is as fallible as
	// appending, and nothing on this path awaits.
	/**
	 * The per-call fields every record carries, from the mapping the surface
	 * already has: `action` is the pre-dialog decision action (absent when no
	 * decision was reached), and `analysis` supplies the per-step subjects. The
	 * caller invokes this only when a record is actually written, so the allow
	 * paths never do the extra work.
	 */
	function recordBaseFor(tool: string, mapping: ReturnType<typeof mappedCall>, reason: string, action: PromptAction | undefined, analysis: ShellCommandAnalysis | null, nested: boolean, toolCallId: string): PromptRecordBase {
		const base: PromptRecordBase = {
			tool, class: mapping.cls, kind: mapping.call.kind,
			subjects: promptCallSubjects(mapping.call, analysis), display: promptCallText(mapping.call),
			reason, profile: sessionProfile(), fromCodemode: nested, toolCallId,
		};
		if (action !== undefined) base.action = action;
		return base;
	}
	/** Best-effort append of one record. */
	function recordPrompt(ctx: ExtensionContext, build: () => PromptRecord): void {
		if (writePromptRecord(build, (customType, data) => pi.appendEntry(customType, data))) return;
		if (promptRecordWarned) return;
		promptRecordWarned = true;
		notify(ctx, "guard: could not record a prompt entry in this session; enforcement is unaffected", "warning");
	}
	/**
	 * Record the refusal an error represents. The error's own base wins over the
	 * fallback when it carries one, and an error whose entry was already written
	 * (the terminal throw after a denial answer) records nothing.
	 */
	function recordRefusal(ctx: ExtensionContext, fallback: () => PromptRecordBase, error: unknown): void {
		const outcome = refusalOutcomeFor(error);
		if (outcome === null) return;
		const base = error instanceof PromptRefusalError && error.base ? error.base : fallback;
		recordPrompt(ctx, () => buildPromptRecord(base(), outcome, { reason: refusalReason(error) }));
	}
	/** The profile a decision was taken under; "unknown" before initialization. */
	function sessionProfile(): string {
		return state?.profile ?? "unknown";
	}
	/** Record one post-answer refusal and return the block it produces. */
	function blockWithRecord(ctx: ExtensionContext, base: () => PromptRecordBase, reason: string, dialogMs?: number): { block: true; reason: string } {
		recordPrompt(ctx, () => buildPromptRecord(base(), "error", { reason, dialogMs }));
		return { block: true, reason };
	}
	/**
	 * Enforce one write/edit decision for a non-owned tool (settled 2026-10-16
	 * design): deny blocks with the reason, allow runs, prompt opens the
	 * approval dialog inside the tool_call hook. The SDK holds the tool call
	 * while this awaits; per-batch preparation is sequential and the DialogGate
	 * serializes across batches. In-root non-protected targets in the default
	 * profile additionally offer the switch to the allow-edits rung, applied
	 * AFTER the dialog lease releases: the profile transition invalidates open
	 * dialogs synchronously, so applying it inside the lease would cancel its
	 * own dialog. Post-answer staleness (runtime identity, epoch, cwd) denies,
	 * mirroring authorize. Subagent children run with -p (print mode), so the
	 * ctx.hasUI check covers the child contract: prompts deny.
	 */
	async function enforceLocalWrite(rt: GuardRuntime, toolName: string, mapping: ReturnType<typeof mappedCall>, ctx: ExtensionContext, decision: Decision, toolCallId: string, nested: boolean): Promise<{ block: true; reason: string } | undefined> {
		// Lazy record fields: derived only when a record is actually written, so
		// the allow path does no extra work. The payload is built inside the
		// record's own try. The mapping is the hook's, which already made it.
		const base = (reasonText: string): PromptRecordBase => recordBaseFor(toolName, mapping, reasonText, promptActionFor(decision.action), null, nested, toolCallId);
		rt.assertAvailable();
		const epoch = rt.epoch;
		const cwd = rt.policy.cwd;
		if (decision.action === "deny") {
			const reasonText = `guard: ${decision.reason}`;
			recordPrompt(ctx, () => buildPromptRecord(base(reasonText), decision.nonInteractive ? "headless-deny" : "deny"));
			return { block: true, reason: reasonText };
		}
		if (decision.action === "allow") return undefined;
		if (!ctx.hasUI) {
			const reasonText = "guard: headless write/edit prompts deny";
			recordPrompt(ctx, () => buildPromptRecord(base(reasonText), "headless-deny"));
			return { block: true, reason: reasonText };
		}
		const mapped = mapping.call;
		if (mapped.kind !== "local-write" || mapped.path === undefined) return undefined;
		const policy = policyFor(ctx);
		const offerSwitch = state?.profile === "default"
			&& pathInsideWriteRoots(mapped.path, policy.config)
			&& !makeIsProtectedPath(policy.config)(mapped.path);
		// The lease has been released: the switch transition below can no longer
		// cancel its own dialog. Every answer is one record; the dialog time
		// covers the whole lease and never the classifier that preceded it.
		const { outcome, dialogMs } = await runPromptLease(rt, ctx, epoch, cwd, undefined, "guard: approval expired; nothing saved or executed", (dialogSignal) => runWriteEditPrompt({
			io: promptIO(ctx),
			signal: dialogSignal,
			toolName,
			path: mapped.kind === "local-write" ? mapped.path! : "",
			decision,
			offerSwitch,
		}));
		if (outcome.kind === "allow-once") {
			recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "allow-once", { dialogMs }));
			return undefined;
		}
		if (outcome.kind === "deny-once") {
			recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "deny-once", { dialogMs }));
			deliverSteering(outcome.steering, undefined, rt, epoch, cwd);
			return { block: true, reason: "guard: write/edit denied" };
		}
		// switch-to-allow-edits: land the rung through the same transition path
		// as the profile commands (inherited restrictions are honored), then
		// approve the current call. A refused or failed transition denies the call.
		recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "switch-profile", { dialogMs, switchedTo: "allow-edits" }));
		if (rt !== runtime || epoch !== rt.epoch || !state || !config || rt.teardownFailure) throw promptRefusal("expired", "guard: approval expired after a policy change", () => base(decision.reason));
		const next = { ...state };
		const applied = setProfile(next, "allow-edits");
		if (!applied.ok) return blockWithRecord(ctx, () => base(decision.reason), `guard: ${applied.notice}`, dialogMs);
		try {
			await transition(next, config, ctx);
			notify(ctx, "Profile: allow-edits (this session only)");
			return undefined;
		} catch (err) {
			return blockWithRecord(ctx, () => base(decision.reason), `guard: profile transition failed; write/edit denied: ${String(err)}`, dialogMs);
		}
	}
	/**
	 * authorize with this call's refusal recorded before the error propagates:
	 * the prompt surface decides the outcome and the error carries the fields,
	 * so every exit path (a policy deny, an abort, a stale approval, a dead
	 * runtime) is ledgered exactly once, including the paths that throw from
	 * inside the loop. The record is best effort and never changes the error.
	 */
	async function authorizeRecorded(rt: GuardRuntime, name: OwnedExecutor, id: string, input: Record<string, unknown>, ctx: ExtensionContext, analysis: ShellCommandAnalysis | null, signal?: AbortSignal): Promise<number> {
		const nested = callIsNested(id);
		try {
			return await authorize(rt, name, input, ctx, analysis, signal, nested, id);
		} catch (err) {
			recordRefusal(ctx, () => recordBaseFor(name, mappedCall(name, input), refusalReason(err), undefined, analysis, nested, id), err);
			throw err;
		}
	}
	/**
	 * Ownership of one interactive command operation (profile picker, migrate
	 * confirmation). The initiating context's signal is captured once: it is a
	 * live getter that later returns the current agent operation's signal or
	 * undefined when idle, so rereading it after the dialog would transfer or
	 * drop ownership, and an operation that began without a signal must never
	 * attach itself to a later one. The cancelled marker is a per-operation
	 * Error instance: only identity against it classifies a failure as
	 * expected command cancellation, never a signal that merely happens to be
	 * aborted at the same time as a genuine failure.
	 */
	interface CommandOwnership {
		signal: AbortSignal | undefined;
		cancelled: Error;
	}
	function assertOwnerLive(ownership: CommandOwnership): void {
		if (ownership.signal?.aborted) throw ownership.cancelled;
	}
	/**
	 * Return an epoch-bound once token. Never hold the runtime queue in a dialog.
	 * Per-step allow saves make this a loop: each iteration is a FRESH
	 * authorization attempt (epoch re-captured from the current runtime,
	 * staleness checks re-run, gate lease reacquired, breakdown and plans
	 * regenerated), so a partial save that leaves the call prompting opens a
	 * full approval dialog again. Nothing is carried between iterations: old
	 * occurrence IDs are never adopted. Cancellation or staleness after a
	 * commit keeps the saved rules but never authorizes execution.
	 *
	 * `nested` marks calls issued by another tool (for example a codemode
	 * script): when true, every decision reason surfaced here (deny throws, the
	 * headless deny, and the approval dialog title) carries the codemode origin
	 * suffix.
	 */
	async function authorize(rt: GuardRuntime, name: OwnedExecutor, input: Record<string, unknown>, ctx: ExtensionContext, analysis: ShellCommandAnalysis | null, signal?: AbortSignal, nested = false, toolCallId = ""): Promise<number> {
		// The mapping is derived once: neither the call nor the analysis changes
		// across the save/deny loop's iterations, and the action comes from the
		// iteration's own decision (see refusalBase). The payload is still built
		// inside the record's own try.
		const mappedOnce = mappedCall(name, input);
		const baseFor = (action: PromptAction | undefined, reason: string): PromptRecordBase => recordBaseFor(name, mappedOnce, reason, action, analysis, nested, toolCallId);
		/**
		 * Refuse this call on a decision that denies, recording that decision: the
		 * codemode origin is applied once, so the thrown reason and the recorded
		 * one are the same string.
		 */
		function refuseDenial(decision: Decision, base: (action: PromptAction | undefined, reason: string) => PromptRecordBase): never {
			const labeled = withCodemodeOrigin(decision, nested);
			throw promptRefusal(decision.nonInteractive ? "headless-deny" : "deny", `guard: ${labeled.reason}`, () => base("deny", labeled.reason));
		}
		for (;;) {
			rt.assertAvailable();
			assertCallActive(signal);
			const epoch = rt.epoch;
			const decision = await decisionFor(name, input, ctx, policyFor(ctx), analysis);
			assertCallActive(signal);
			rt.assertAvailable();
			const labeled = withCodemodeOrigin(decision, nested);
			// Attached to every refusal from here on, so the recording catch names
			// the decision this call was refused on (authorizeRecorded owns it).
			const refusalBase = (): PromptRecordBase => baseFor(promptActionFor(labeled.action), labeled.reason);
			if (rt !== runtime || epoch !== rt.epoch || rt.teardownFailure) throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
			if (decision.action === "deny") refuseDenial(decision, baseFor);
			if (labeled.action === "allow") return epoch;
			// Defensive: decisionFor collapses non-interactive prompts to deny, so
			// this is unreachable today; kept labeled for consistency if that
			// ever changes.
			if (!ctx.hasUI) throw promptRefusal("headless-deny", `guard: headless prompts deny${originSuffix(nested)}`, refusalBase);
		const policy = policyFor(ctx);
		const mapped = mappedCall(name, input).call;
		// bash is sandbox-only now (sandboxed profiles allow, host-execution
		// routes deny), so a prompting bash call no longer exists and this
		// projection is unreachable. Kept defensive: if a future cell ever makes
		// sandboxed bash prompt, the dialog and its save plans still need the
		// host-shell shape.
		const call: GuardCall = mapped.kind === "sandboxed-exec" && name === "bash" ? { kind: "host-shell", shell: "host-bash", command: String(input.command ?? "") } : mapped;
		const shellCall = call.kind === "host-shell" ? call : null;
		const explanation = shellCall ? explainHostShellCommand(shellCall, policy, analysis) : null;
		// Persistent saves require guard's editor stages. Capability-limited
		// hosts keep the once actions; missing capabilities are detected BEFORE
		// the dialog so save actions are never offered and then fail.
		const stages = customStagesFor(ctx);
		const allowPlan = shellCall && explanation && stages ? planAllowSave(shellCall, policy, explanation, analysis) : null;
		const denySaveSupported = shellCall !== null && stages;
		// Eligibility for "Allow for this session": an eligible allow plan (which
		// itself requires guard's editor stages and rejects explicit asks) plus a
		// workspace whose canonical identity resolves. An unresolvable identity
		// fails closed here, before any dialog, so the action is never offered and
		// then failed.
		const sessionAllowSupported = allowPlan !== null && resolveWorkspaceScope(ctx.cwd) !== null;
		// Eligibility for the computed profile switch: the rungs that would allow
		// this exact call under a pure re-decision, minus any the inherited
		// restriction refuses (a child cannot escalate through the dialog).
		const session = state;
		const switchRungs = shellCall && session
			? qualifyingSwitchRungs(shellCall, policy, analysis).filter((rung) => profileChangeAllowed(session, rung).ok)
			: [];
		const commandText = shellCall ? shellCall.command : typeof input.code === "string" ? input.code : "";
		// The gate holds the UI lease only across pre-display validation, the
		// complete interaction, and post-answer validation. Persistence and
		// execution happen after the lease is released, so the transition this
		// choice triggers cannot cancel its own dialog.
		const cwd = rt.policy.cwd;
		const { outcome, dialogMs } = await runPromptLease(rt, ctx, epoch, cwd, signal, "guard: approval expired; nothing saved or executed", (dialogSignal) => runExecutionPrompt({
			io: promptIO(ctx),
			signal: dialogSignal,
			toolName: name,
			command: commandText,
			decision: labeled,
			explanation,
			allowPlan,
			denySaveSupported,
			sessionAllowSupported,
			switchProfileRungs: switchRungs,
			sessionScopeLabel: ctx.cwd,
			shell: shellCall?.shell ?? "host-bash",
			scopes: ["project", "user"],
			parseRules: (text) => parseShellRuleLines(text, shellCall?.shell ?? "host-bash"),
			validateRules: (intent, rules) => shellCall
				? validateShellSave(shellCall, policy, intent, rules, analysis)
				: { ok: false as const, error: "only host-shell calls support rule saves" },
			// Per-step allow saves validate every selected step against the
			// merged policy; whole-call allow saves and deny saves keep
			// validateShellSave. All three checkpoints use the same validators.
			validateAllowSave: (rules, ids) => shellCall
				? validateShellAllowSave(shellCall, policy, rules, ids, analysis)
				: { ok: false as const, error: "only host-shell calls support rule saves" },
			denyRulesFor: (ids) => shellCall && explanation ? planDenyRules(shellCall, explanation, ids) : [],
			destination: (scope) => configDestination(ctx, scope),
		}));
		if (outcome.kind === "allow-once") {
			recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "allow-once", { dialogMs }));
			return epoch;
		}
		if (outcome.kind === "deny-once") {
			recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "deny-once", { dialogMs }));
			deliverSteering(outcome.steering, signal, rt, epoch, cwd);
			throw recordedRefusal("guard: execution denied");
		}
		if (outcome.kind === "save-allow") {
			if (!shellCall) throw new Error("guard: only host-shell calls support rule saves");
			// The answer is one record; every later refusal in this branch is a
			// separate one, and the saved rules and scope say what it persisted.
			recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "save-allow", { dialogMs, rules: outcome.rules, scope: outcome.scope }));
			// Validator by plan kind: per-step allows a partial selection (every
			// selected step must resolve allow); whole-call keeps the complete-call
			// contract. Applied at all three checkpoints (in-dialog validation runs
			// through the dep above; latest/fresh recheck eligibility here).
			const validateReviewed = (candidate: PolicyState) => outcome.planKind === "per-step"
				? validateShellAllowSave(shellCall, candidate, outcome.rules, outcome.selectedOccurrenceIds, analysis)
				: validateShellSave(shellCall, candidate, "allow", outcome.rules, analysis);
			// Re-read current config and revalidate the ACTUAL reviewed patch
			// (never a regenerated suggestion) against the latest effective policy.
			const diskConfig = loadConfig(ctx.cwd);
			const latestCheck = validateReviewed(policyWithSessionOverlays(ctx, diskConfig));
			if (!latestCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer authorize the selected steps (${latestCheck.error}); nothing saved or executed`, refusalBase);
			const target = { ...diskConfig, hostBash: { ...diskConfig.hostBash, allow: dedupe([...diskConfig.hostBash.allow, ...outcome.rules]) } };
			let owningEpoch = epoch;
			await transition({ ...state! }, target, ctx, { epoch, beforeCommit: () => withGuardConfigTransaction(ctx.cwd, homedir(), (tx) => {
				assertCallActive(signal);
				const fresh = mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
				if (tx.warnings.length || configSignature(fresh) !== configSignature(diskConfig)) throw promptRefusal("expired", "guard: config changed while waiting; nothing saved or executed", refusalBase);
				const freshCheck = validateReviewed(policyWithSessionOverlays(ctx, fresh));
				if (!freshCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer authorize the selected steps (${freshCheck.error}); nothing saved`, refusalBase);
				owningEpoch = rt.epoch;
				addToConfigScopeInTransaction(tx, outcome.scope, { hostBash: { allow: outcome.rules } }, { cwd: ctx.cwd });
				return mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
			}) });
			// Committed: announce the save, then re-decide the ORIGINAL call (never
			// an extracted remainder) against the post-commit policy. A partial
			// save still prompting continues the loop with a fresh breakdown; a
			// full save executes without a further prompt.
			const freshPolicy = policyFor(ctx);
			const freshExplanation = explainHostShellCommand(shellCall, freshPolicy, analysis);
			announceSave(ctx, outcome.scope, "allow", outcome.rules.length, freshExplanation);
			// The saved rules persist through any failure below, but execution never
			// proceeds on a stale owner: recheck the owner captured at commit.
			assertCallActive(signal);
			if (rt !== runtime || rt.teardownFailure || rt.epoch !== owningEpoch || rt.policy.cwd !== cwd || ctx.cwd !== cwd) {
				throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
			}
			rt.assertAvailable();
			const freshDecision = await decisionFor(name, input, ctx, freshPolicy, analysis);
			assertCallActive(signal);
			if (rt !== runtime || rt.teardownFailure || rt.epoch !== owningEpoch || rt.policy.cwd !== cwd || ctx.cwd !== cwd) {
				throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
			}
			if (freshDecision.action === "allow") return rt.epoch;
			if (freshDecision.action === "deny") refuseDenial(freshDecision, baseFor);
			continue;
		}
		if (outcome.kind === "session-allow") {
			if (!shellCall) throw new Error("guard: only host-shell calls support rule grants");
			// The grant answer is one record; what the commit then does is another.
			recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "session-allow", { dialogMs, rules: outcome.rules, scope: "session" }));
			// Re-resolve the granting workspace at commit time; an unresolvable
			// identity fails closed (nothing granted, nothing executed).
			const scope = resolveWorkspaceScope(ctx.cwd);
			if (!scope) throw promptRefusal("error", "guard: the workspace identity could not be resolved; nothing granted or executed", refusalBase);
			// The captured workspace is the grant's scope for the rest of this branch;
			// the commit barrier re-resolves it and rejects any change, so validation
			// and installation can never describe different directories.
			const sameWorkspace = (): boolean => {
				const current = resolveWorkspaceScope(ctx.cwd);
				return current !== null && current.real.some((root) => scope.real.includes(root));
			};
			const validateReviewed = (candidate: PolicyState) => outcome.planKind === "per-step"
				? validateShellAllowSave(shellCall, candidate, outcome.rules, outcome.selectedOccurrenceIds, analysis)
				: validateShellSave(shellCall, candidate, "allow", outcome.rules, analysis);
			// Same three checkpoints as a persistent allow save: the in-dialog
			// validation (through the dep above), the latest effective policy, and the
			// fresh re-read inside the commit barrier. The candidate policy includes
			// the session rules already installed for this workspace, and the reviewed
			// rules may not lean on them: the plan and the picker only ever select
			// steps the plan-time policy still prompts for, that same policy snapshot
			// validated the editor submission in-dialog, and the store is add-only
			// within a session, so the commit candidate is a monotone superset. A
			// concurrent grant that did install itself re-enters through the latest
			// and fresh revalidation, and any transition that raced this one is
			// rejected by the expected-epoch barrier. No disk config is derived,
			// written, or compared here.
			const diskConfig = loadConfig(ctx.cwd);
			const latestCheck = validateReviewed(policyWithSessionOverlays(ctx, diskConfig));
			if (!latestCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer authorize the selected steps (${latestCheck.error}); nothing granted or executed`, refusalBase);
			if (!sameWorkspace()) throw promptRefusal("expired", "guard: the workspace changed while waiting; nothing granted or executed", refusalBase);
			let owningEpoch = epoch;
			await transition({ ...state! }, diskConfig, ctx, { epoch, beforeCommit: () => {
				assertCallActive(signal);
				if (!sameWorkspace()) throw promptRefusal("expired", "guard: the workspace changed while waiting; nothing granted or executed", refusalBase);
				if (configSignature(loadConfig(ctx.cwd)) !== configSignature(diskConfig)) throw promptRefusal("expired", "guard: config changed while waiting; nothing granted or executed", refusalBase);
				const fresh = loadConfig(ctx.cwd);
				const freshCheck = validateReviewed(policyWithSessionOverlays(ctx, fresh));
				if (!freshCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer authorize the selected steps (${freshCheck.error}); nothing granted`, refusalBase);
				// Record the owning commit epoch, then install the reviewed rules at the
				// successful commit boundary (no await between the final checks and the
				// mutation). The transition derives its post-commit policy afterwards,
				// so the just-granted rules are already in force for the re-decision.
				owningEpoch = rt.epoch;
				sessionShellRules.add(scope, outcome.rules);
				return fresh;
			} });
			// Committed: announce the grant, then re-decide the ORIGINAL call (never an
			// extracted remainder) against the post-commit policy. A partial grant
			// still prompting continues the loop with a fresh breakdown; full
			// coverage executes without a further prompt.
			const freshPolicy = policyFor(ctx);
			const freshExplanation = explainHostShellCommand(shellCall, freshPolicy, analysis);
			announceSessionAllow(ctx, scope, outcome.rules.length, freshExplanation);
			// The granted rules stay installed through any failure below, but
			// execution never proceeds on a stale owner.
			assertCallActive(signal);
			if (rt !== runtime || rt.teardownFailure || rt.epoch !== owningEpoch || rt.policy.cwd !== cwd || ctx.cwd !== cwd) {
				throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
			}
			rt.assertAvailable();
			const freshDecision = await decisionFor(name, input, ctx, freshPolicy, analysis);
			assertCallActive(signal);
			if (rt !== runtime || rt.teardownFailure || rt.epoch !== owningEpoch || rt.policy.cwd !== cwd || ctx.cwd !== cwd) {
				throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
			}
			if (freshDecision.action === "allow") return rt.epoch;
			if (freshDecision.action === "deny") refuseDenial(freshDecision, baseFor);
			continue;
		}
		if (outcome.kind === "switch-profile") {
			if (!shellCall) throw new Error("guard: only host-shell calls support the profile switch");
			// The switch answer is one record; a refused or failed transition is a
			// separate refusal, exactly like the save paths.
			recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "switch-profile", { dialogMs, switchedTo: outcome.profile }));
			assertCallActive(signal);
			if (rt !== runtime || epoch !== rt.epoch || !state || !config || rt.teardownFailure || rt.policy.cwd !== cwd || ctx.cwd !== cwd) {
				throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
			}
			const next = { ...state };
			const applied = setProfile(next, outcome.profile);
			// Defensive: the offer filter only proposes rungs profileChangeAllowed
			// accepts, so a refusal here means the offer and the commit disagree.
			if (!applied.ok) throw promptRefusal("error", `guard: ${applied.notice}`, refusalBase);
			// The lease has been released, so this transition cannot cancel its own
			// dialog. No persistence or command options: like the write/edit switch,
			// the rungs share worker mode and the launch policy key.
			try {
				await transition(next, config, ctx);
			} catch (err) {
				throw promptRefusal("error", `guard: profile transition failed; call denied: ${String(err)}`, refusalBase);
			}
			notify(ctx, `Profile: ${outcome.profile} (this session only)`);
			// Re-decide the ORIGINAL call under the post-transition policy before
			// approving: the rung qualified through the pure evaluation, and the
			// fresh decision confirms that after any concurrent change.
			assertCallActive(signal);
			if (rt !== runtime || rt.teardownFailure || rt.policy.cwd !== cwd || ctx.cwd !== cwd) {
				throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
			}
			const freshDecision = await decisionFor(name, input, ctx, policyFor(ctx), analysis);
			assertCallActive(signal);
			if (rt !== runtime || rt.teardownFailure || rt.policy.cwd !== cwd || ctx.cwd !== cwd) {
				throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
			}
			if (freshDecision.action === "allow") return rt.epoch;
			if (freshDecision.action === "deny") refuseDenial(freshDecision, baseFor);
			throw promptRefusal("error", `guard: the call still prompts under profile ${outcome.profile}; denied`, refusalBase);
		}
		if (!shellCall) throw new Error("guard: only host-shell calls support rule saves");
		// save-deny: the steering was collected inside the flow before the commit.
		// Its answer is one record; the lines that follow may refuse it.
		recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "save-deny", { dialogMs, rules: outcome.rules, scope: outcome.scope }));
		const diskConfig = loadConfig(ctx.cwd);
		const latestCheck = validateShellSave(shellCall, policyWithSessionOverlays(ctx, diskConfig), "deny", outcome.rules, analysis);
		if (!latestCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer deny the complete call (${latestCheck.error}); nothing saved`, refusalBase);
		const target = { ...diskConfig, hostBash: { ...diskConfig.hostBash, deny: dedupe([...diskConfig.hostBash.deny, ...outcome.rules]) } };
		let owningEpoch = epoch;
		await transition({ ...state! }, target, ctx, { epoch, beforeCommit: () => withGuardConfigTransaction(ctx.cwd, homedir(), (tx) => {
			assertCallActive(signal);
			const fresh = mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
			if (tx.warnings.length || configSignature(fresh) !== configSignature(diskConfig)) throw promptRefusal("expired", "guard: config changed while waiting; nothing saved or executed", refusalBase);
			const freshCheck = validateShellSave(shellCall, policyWithSessionOverlays(ctx, fresh), "deny", outcome.rules, analysis);
			if (!freshCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer deny the complete call (${freshCheck.error}); nothing saved`, refusalBase);
			owningEpoch = rt.epoch;
			addToConfigScopeInTransaction(tx, outcome.scope, { hostBash: { deny: outcome.rules } }, { cwd: ctx.cwd });
			return mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
		}) });
		announceSave(ctx, outcome.scope, "deny", outcome.rules.length);
		// Committed: keep the saved rule; suppress steering if ownership went
		// invalid between the commit and the handoff. The denial is already
		// recorded as the save-deny answer, so this throw records nothing.
		deliverSteering(outcome.steering, signal, rt, owningEpoch, cwd);
		throw recordedRefusal("guard: execution denied");
	}
	}

	function appendWarnings(result: AgentToolResult<any>, warnings: string[]): AgentToolResult<any> {
		if (!warnings.length) return result;
		return { ...result, content: [...result.content, { type: "text", text: warnings.join("\n") }] };
	}
	async function executeShell(name: "bash" | "host_bash", id: string, input: { command: string; timeout?: number }, signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext): Promise<AgentToolResult<any>> {
		const rt = runtime;
		if (!rt) throw new Error("guard session state not initialized");
		const analysis = await analysisFor(mappedCall(name, input).call);
		const epoch = await authorizeRecorded(rt, name, id, input, ctx, analysis, signal);
		const outcome = await rt.run(async (policy) => {
			if (rt !== runtime || rt.epoch !== epoch) return false;
			const decision = await decisionFor(name, input, ctx, policy, analysis);
			return decision.action !== "deny";
		}, async (execution) => {
			// One predicate for both layers: the bash ban in decide() uses the
			// same helper, so routing and authorization cannot drift.
			const host = name === "host_bash" || bashRunsOnHost(execution.policy);
			// One evaluation, shared by the failure hint and the throw below. The
			// Gondolin mount is read-only for a locked session too, not only for a
			// write-denied child, so ask the policy rather than the child predicate.
			const childWriteDenied = childWriteDeniesWorkspace(execution.policy);
			// A locked Gondolin workspace is read-only too, so the reason decides
			// there; the bwrap hint names the child case only.
			const readOnlyReason = bashWorkspaceReadOnlyReason(execution.policy);
			const readOnlyMount = execution.policy.sandboxBackend === "gondolin" ? readOnlyReason !== null : childWriteDenied;
			let mountedPaths: MountEntry[] | undefined;
			const tool = createBashTool(ctx.cwd, { operations: createGuardShellOperations(execution, host, (paths) => { mountedPaths = paths; }), exposeSessionEnvironment: false });
			const run = () => tool.execute(id, input, execution.signal, onUpdate);
			try {
				const result = host ? await run() : await rt.sandboxBoundary(run, execution.warnings);
				if (!host && result.isError) {
					// analysisFor returns null for a sandboxed call, so the hint needs
					// its own analysis of the command: without this both specific
					// hints (host-bound command, unmounted path) are unreachable.
					const hintAnalysis = await analyzeHostCommand(input.command);
					return appendWarnings(result, [sandboxFailureHint(hintAnalysis, mountedPaths, readOnlyMount, execution.policy.sandboxBackend)]);
				}
				return result;
			} catch (err) {
				if (!host) {
					const hint = genericSandboxFailureHint(execution.policy.sandboxBackend, readOnlyMount);
					throw new Error(`${err instanceof Error ? err.message : String(err)}\n${hint}`);
				}
				throw err;
			}
		}, signal);
		return appendWarnings(outcome.result, outcome.warnings);
	}
	const bash = createBashTool(process.cwd(), { exposeSessionEnvironment: false });
	/**
	 * Live sandbox locations for the descriptions below. Read from the current
	 * runtime at call time, never from the registration-time null, so a session
	 * replacement or cwd change cannot leave a stale workspace or scratch path
	 * in the prompt.
	 */
	const sandboxPaths = (): SandboxPaths | undefined => {
		const rt = runtime;
		return rt === null ? undefined : { workspace: rt.policy.cwd, scratch: rt.scratchDir, home: homedir(), bashReadOnlyReason: bashWorkspaceReadOnlyReason(rt.policy), sandboxBackend: rt.policy.sandboxBackend, hostShellPrompts: hostShellCell(rt.policy.profile) === "prompt" };
	};
	/**
	 * The loadout hook shared by all four executors: pi re-runs it when the
	 * active tool set changes (not on every request) and falls back to the
	 * registration-time description when it throws, which is why the static
	 * text below must stay usable before the runtime exists.
	 */
	const prepareSandboxDescriptions = (loadout?: ToolLoadout): ToolLoadoutChanges => {
		const paths = sandboxPaths();
		const clause = readToolRoutingClause(loadout);
		return { descriptions: {
			bash: bashToolDescription(bash.description, paths, clause),
			host_bash: hostBashToolDescription(bash.description, paths, clause),
			python: workerToolDescription("python", paths),
			node: workerToolDescription("node", paths),
		} };
	};
	for (const name of ["bash", "host_bash"] as const) pi.registerTool({
		...bash, name, label: name,
		description: name === "bash" ? bashToolDescription(bash.description) : hostBashToolDescription(bash.description),
		promptSnippet: name === "bash" ? BASH_PROMPT_SNIPPET : HOST_BASH_PROMPT_SNIPPET,
		promptGuidelines: [...SANDBOX_TOOL_GUIDELINES],
		prepareLoadout: prepareSandboxDescriptions,
		renderCall: createShellRenderCall(name),
		// The wrapped tool definition carries no renderers; without this, host_bash has no
		// built-in renderer fallback and its results never show the Elapsed/Took line.
		renderResult: nativeBashRenderResult,
		execute: (id, input, signal, onUpdate, ctx) => executeShell(name, id, input, signal, onUpdate, ctx),
	});
	for (const name of ["python", "node"] as const) pi.registerTool({
		name, label: name, parameters: workerParameters, outputSchema: Type.Any(),
		// Static capability metadata for the registered tool: the interpreters
		// execute arbitrary code and can write, so they are declared write-capable
		// and open-world (raw profiles expose the host; sandboxed profiles
		// constrain it at execution time, which annotations do not describe).
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		description: workerToolDescription(name),
		prepareLoadout: prepareSandboxDescriptions,
		execute: async (id, input, signal, _onUpdate, ctx) => {
			const rt = runtime;
			if (!rt) throw new Error("guard session state not initialized");
			const epoch = await authorizeRecorded(rt, name, id, input, ctx, null, signal);
			const outcome = await rt.run(async (policy) => rt === runtime && rt.epoch === epoch && (await decisionFor(name, input, ctx, policy)).action === "allow", (execution) => rt.worker(name, input, execution), signal);
			let data = outcome.result as Record<string, any>;
			if (data.status === "permission_needed" && typeof data.permissionPath === "string") {
				const grant = await requestReadGrant(rt, name, String(data.permissionPath), ctx, signal, "worker", id);
				// Project the typed outcome into the existing worker response fields
				// (diagnostic/stateLost/stateLostReason), byte-identical to the former
				// handleReadGrant payloads. An empty refusal diagnostic is the no-UI
				// passthrough: no field changes.
				if (grant.kind === "granted") data = { ...data, stateLost: true, stateLostReason: "read roots changed", diagnostic: `Read-only grant added: ${grant.root}. Worker state discarded. Code was not replayed; run it again explicitly.` };
				else if (grant.kind === "denied") data = { ...data, diagnostic: "Read request denied." };
				else if (grant.diagnostic !== "") data = { ...data, diagnostic: grant.diagnostic };
			}
			const failed = (name === "python" ? PYTHON_FAILURES : NODE_FAILURES).has(data.status);
			const text = [data.stdout, data.stderr, data.repr ?? data.value, data.exception ? JSON.stringify(data.exception) : "", data.diagnostic, data.stateLost ? `Interpreter state lost: ${data.stateLostReason ?? "worker stopped"}. Scratch retained.` : "", !data.status ? JSON.stringify(data) : `status: ${data.status}`, failed && rt.policy.profile !== "yolo" && rt.policy.profile !== "unrestricted" ? SANDBOX_FAILURE_HINT : ""].filter(Boolean).join("\n");
			return appendWarnings({ content: [{ type: "text", text }], details: data, structuredContent: data, isError: failed }, outcome.warnings);
		},
	});

	// Model-callable read-access request. NOT an owned executor and never
	// routed through rt.run or the execution queue: execute runs one
	// guard-internal decisionFor self-check, then opens the same read-grant
	// dialog the workers use through the shared requestReadGrant helper. The
	// dialog is the consent surface: an allow decision still opens it (never
	// an automatic grant), and the dialog discloses the request path,
	// suggested root, and scope being authorized. readOnlyHint is false
	// because the tool mutates guard authorization state (persistent saves
	// write the guard config and applying a grant stops interpreter workers).
	pi.registerTool({
		name: "request_read_access",
		label: "request_read_access",
		parameters: Type.Object({ path: Type.String({ description: "Absolute path to the file or directory to read" }) }),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		description: "Opens a guard dialog asking the user for read-only access to an absolute host path outside the sandbox mounts: a session grant or a persistent read root saved to the guard config. Mutates guard authorization state; applying a grant stops running interpreter workers. Requires an interactive session; non-interactive contexts refuse. Never re-runs anything: nothing is executed or replayed here, and no read happens; re-run the read yourself after a grant.",
		execute: async (id, input, signal, _onUpdate, ctx) => {
			const errorResult = (text: string): AgentToolResult<any> => ({ content: [{ type: "text", text }], details: undefined, isError: true });
			const nested = callIsNested(id);
			const rt = runtime;
			if (!rt) throw new Error("guard session state not initialized");
			const requestPath = typeof input.path === "string" ? input.path : "";
			// Record fields for a refusal on this path: every permission refusal
			// below is recorded before its error result is returned, and the grant
			// dialog itself records its answers. A malformed request is input
			// validation, not a permission decision, so it stays unrecorded.
			const readBase = (reason: string, action?: PromptAction): PromptRecordBase => recordBaseFor("request_read_access", mappedCall("request_read_access", { path: requestPath }), reason, action, null, nested, id);
			/** Record one refusal, then return its error result. */
			const refuse = (outcome: PromptOutcome, text: string, action?: PromptAction): AgentToolResult<any> => {
				recordPrompt(ctx, () => buildPromptRecord(readBase(text, action), outcome));
				return errorResult(text);
			};
			/** The same for a failure whose outcome the error itself decides. */
			const refuseError = (error: unknown, text: string, action?: PromptAction): AgentToolResult<any> => {
				recordRefusal(ctx, () => readBase(text, action), error);
				return errorResult(text);
			};
			if (signal?.aborted) return refuse("cancelled", "No read grant: call aborted.");
			// The read-grant primitives resolve rather than reject relative input,
			// so the entry enforces isAbsolute itself: no dialog, no policy
			// evaluation, and the request is judged only on the resolved location.
			if (!isAbsolute(requestPath)) return errorResult("request_read_access requires an absolute path; resolve the path first.");
			const cwd = rt.policy.cwd;
			// Captured before the decisionFor self-check: the classifier call can
			// take seconds, and an epoch advance that keeps the same runtime
			// instance (for example /guard reload) must invalidate the verdict
			// before any UI.
			const epoch = rt.epoch;
			const decision = await decisionFor("request_read_access", { path: requestPath }, ctx);
			// Post-await recheck before opening any UI: the owning call signal,
			// runtime/session freshness (a captured runtime must be the live one,
			// still at its captured epoch, AND operational; assertAvailable rejects
			// a disposed runtime), and cwd, mirroring assertDialogCurrent's checks
			// and authorize's own post-await epoch recheck.
			if (signal?.aborted) return refuse("cancelled", "No read grant: call aborted.");
			if (rt !== runtime || rt.epoch !== epoch || rt.teardownFailure) return refuse("expired", "No read grant: the guard session changed; nothing was approved or saved.");
			try { rt.assertAvailable(); } catch (err) { return refuseError(err, `No read grant: ${err instanceof Error ? err.message : String(err)}`, promptActionFor(decision.action)); }
			if (rt.policy.cwd !== cwd || ctx.cwd !== cwd) return refuse("expired", "No read grant: guard cwd changed; awaiting session replacement.", promptActionFor(decision.action));
			// Decision contract: deny refuses with the cause, no dialog; prompt
			// with no UI refuses with an actionable diagnostic; prompt with UI and
			// allow both open the dialog (the consent surface, never an automatic
			// grant); classifier failures and indeterminate verdicts fail closed.
			if (decision.action === "deny") return refuse(decision.nonInteractive ? "headless-deny" : "deny", `No read grant: guard denied the request (${withCodemodeOrigin(decision, nested).reason}). No interpreter workers were stopped and no previously run code was replayed.`, "deny");
			if (decision.action === "prompt" && /classifier (call failed|had no verdict)/.test(decision.reason)) return refuse("error", "No read grant: guard could not classify this request, so it fails closed. Retry later, or have the user add a covering read root to the guard config.", "prompt");
			if (decision.action === "prompt" && !ctx.hasUI) return refuse("headless-deny", "No read grant: no interactive UI is available to approve read access. Ask the user in an interactive session, or have the user add a covering read root to the guard config.", "prompt");
			const outcome = await requestReadGrant(rt, "request_read_access", requestPath, ctx, signal, "tool", id, promptActionFor(decision.action));
			if (outcome.kind === "granted") {
				const savedTo = outcome.savedTo ? ` Saved to ${outcome.savedTo}.` : "";
				return { content: [{ type: "text", text: `Read-only grant added for ${outcome.root} (${outcome.scope} scope).${savedTo} Running interpreter workers were stopped; their state was discarded; previously run code was not replayed.` }], details: undefined };
			}
			if (outcome.kind === "denied") {
				// The helper appends the capability note to refused diagnostics;
				// denied outcomes carry it here because the steering side effect
				// already ran and the outcome type has no diagnostic field.
				const note = customStagesFor(ctx) ? "" : CAPABILITY_LIMITED_NOTE;
				return errorResult(`Read request denied.${note} No read grant was made: interpreter workers were not stopped and no previously run code was replayed.`);
			}
			return errorResult(outcome.diagnostic);
		},
	});

	// Appended by the tool and the shared helper when a non-grant outcome
	// follows a capability-limited dialog (no owned editor stages).
	const CAPABILITY_LIMITED_NOTE = " Only a session grant was offerable: this host cannot open the root editor for persistent saves.";

	type GrantOutcome =
		| { kind: "granted"; scope: "session" | "project" | "user"; root: string; savedTo?: string }
		| { kind: "denied" }
		| { kind: "refused"; diagnostic: string };

	/**
	 * Shared read-grant interaction for the python/node worker path
	 * (permission_needed) and the request_read_access tool. Mirrors the former
	 * handleReadGrant body: epoch capture, suggestion validation, the dialog
	 * gate lease, the prompt flow, then the extension transition wrapper with
	 * expectedEpoch, preempt, invalidateWorkers, and a beforeCommit that
	 * rechecks the config signature against the post-dialog snapshot before
	 * any write. Returns a typed outcome; success is never inferred from
	 * absent diagnostics or message text. The caller projects the outcome
	 * into its own response shape. The dialog keeps disclosing the actual
	 * request path, suggested root, and scope being authorized
	 * (runReadGrantPrompt); nothing is ever replayed. When `nested` is true
	 * (the request came from a nested tool call), the dialog title carries the
	 * codemode origin suffix.
	 */
	async function requestReadGrant(rt: GuardRuntime, requesterName: string, requestPath: string, ctx: ExtensionContext, signal: AbortSignal | undefined, caller: "worker" | "tool", toolCallId: string, action?: PromptAction): Promise<GrantOutcome> {
		const nested = callIsNested(toolCallId);
		// Record fields for one read-grant decision: the subject is the requested
		// path, `tool` is whoever asked (a worker or the request tool), and
		// `class`/`kind` describe that requester. The dialog's own answers are
		// recorded as they resolve; the catch below records everything else.
		const base = (reason: string): PromptRecordBase => {
			const mapping = mappedCall(requesterName, { path: requestPath });
			return {
				tool: requesterName, class: mapping.cls, kind: mapping.call.kind, action,
				subjects: [requestPath], display: requestPath,
				reason, profile: sessionProfile(), fromCodemode: nested, toolCallId,
			};
		};
		/** Record one refusal, then return its diagnostic. */
		const refuse = (outcome: PromptOutcome, diagnostic: string): GrantOutcome => {
			recordPrompt(ctx, () => buildPromptRecord(base(diagnostic), outcome));
			return { kind: "refused", diagnostic };
		};
		if (signal?.aborted) return refuse("cancelled", "No read grant: call aborted.");
		if (!ctx.hasUI) {
			// The tool gets an actionable diagnostic; the worker path keeps the
			// silent passthrough (an empty diagnostic means no field changes).
			if (caller === "tool") return refuse("headless-deny", `No read grant: no interactive UI is available to approve read access to ${requestPath}. Ask the user in an interactive session, or have the user add a covering read root to the guard config.`);
			return refuse("headless-deny", "");
		}
		const epoch = rt.epoch;
		const cwd = rt.policy.cwd;
		// Capability-limited hosts (no guard editor stages) degrade to session
		// grant and deny; computed once BEFORE the dialog so save actions are
		// never offered and then failed.
		const capabilityNote = caller === "tool" && !customStagesFor(ctx) ? CAPABILITY_LIMITED_NOTE : "";
		try {
			rt.assertAvailable();
			const suggestedRoot = validateReadGrant(readGrantSuggestion(requestPath, ctx.cwd), ctx.cwd);
			// Session grants stay one-stage; persistent saves open the root editor
			// and preview through the prompt flow.
			const { outcome, dialogMs } = await runPromptLease(rt, ctx, epoch, cwd, signal, "Read grant expired; nothing saved or replayed.", (dialogSignal) => runReadGrantPrompt({
				io: promptIO(ctx),
				signal: dialogSignal,
				workerName: requesterName,
				originSuffix: originSuffix(nested),
				requestPath,
				suggestedRoot,
				scopes: ["project", "user"],
				parseReadRoot: (text) => parseReadRootInput(text, ctx.cwd),
				validateRoot: (candidate) => {
					try { validateReadRootSave(candidate, requestPath, ctx.cwd); return { ok: true as const }; }
					catch (err) { return { ok: false as const, error: err instanceof Error ? err.message : String(err) }; }
				},
				destination: (scope) => configDestination(ctx, scope),
			}));
			if (outcome.kind === "no-grant") return refuse("no-grant", `No read grant: the request was not approved.${capabilityNote}`);
			if (outcome.kind === "deny") {
				recordPrompt(ctx, () => buildPromptRecord(base(`Read-only access requested: ${requestPath}`), "deny-once", { dialogMs }));
				deliverSteering(outcome.steering, signal, rt, epoch, cwd);
				return { kind: "denied" };
			}
			// The grant answer is one record, including its root; a commit that then
			// fails is a separate refusal (the catch below).
			recordPrompt(ctx, () => buildPromptRecord(base(`Read-only access requested: ${requestPath}`), outcome.kind, {
				dialogMs,
				scope: outcome.kind === "grant-session" ? "session" : outcome.scope,
				root: outcome.kind === "save-root" ? outcome.root : suggestedRoot,
			}));
			rt.assertAvailable();
			// Revalidate the ACTUAL edited root (or the suggested root for a session
			// grant, which has no editor) against the request path before committing.
			const root = outcome.kind === "save-root" ? validateReadRootSave(outcome.root, requestPath, ctx.cwd) : suggestedRoot;
			rt.assertAvailable();
			const diskConfig = loadConfig(ctx.cwd);
			const target = { ...diskConfig, readRoots: [...new Set([...diskConfig.readRoots, root])] };
			await transition({ ...state! }, target, ctx, { epoch, beforeCommit: () => withGuardConfigTransaction(ctx.cwd, homedir(), (tx) => {
				assertCallActive(signal);
				const fresh = mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
				if (tx.warnings.length || configSignature(fresh) !== configSignature(diskConfig)) throw promptRefusal("expired", "guard: config changed while waiting; nothing saved or replayed", () => base("guard: config changed while waiting; nothing saved or replayed"));
				if (outcome.kind === "save-root") validateReadRootSave(root, requestPath, ctx.cwd);
				else validateReadGrant(root, ctx.cwd);
				if (outcome.kind === "grant-session") sessionReadRoots = [...new Set([...sessionReadRoots, root])];
				else addToConfigScopeInTransaction(tx, outcome.scope, { readRoots: [root] }, { cwd: ctx.cwd });
				return mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
			}) });
			return outcome.kind === "grant-session"
				? { kind: "granted", scope: "session", root }
				: { kind: "granted", scope: outcome.scope, root, savedTo: configDestination(ctx, outcome.scope) };
		} catch (err) {
			// The diagnostic text is unchanged; the record's outcome comes from the
			// error (an expired lease, a cancellation, or a failure).
			const diagnostic = `Read grant refused: ${String(err)}${capabilityNote}`;
			recordRefusal(ctx, () => base(diagnostic), err);
			return { kind: "refused", diagnostic };
		}
	}

	// Step 5: load-time presence. Answered unconditionally as soon as this
	// extension is loaded, before and independently of session state, so the
	// subagent extension can tell "no guard extension is loaded" apart from "a
	// guard extension is loaded but did not answer the snapshot handshake".
	// Carries no profile and authorizes nothing: a refusal from the snapshot
	// responder below is still the only way a guarded dispatch proceeds. A
	// request without a correlatable id gets no answer.
	pi.events.on(EXTENSION_PRESENT_REQUEST, (data: unknown) => {
		if (!isSubagentRequest(data, ["id"])) return;
		pi.events.emit(EXTENSION_PRESENT_ACK, { version: 1, id: data.id as string, ok: true } satisfies SubagentAckBase & { id: string });
	});

	// Step 5: subagent dispatch handshake. The subagent's query helper
	// subscribes, emits, and unsubscribes without yielding, so this responder
	// must acknowledge synchronously: no await may appear before the emit.
	// Read-only and fail-closed: only an initialized, valid, unlocked runtime
	// answers with a profile.
	pi.events.on(SUBAGENT_SNAPSHOT_REQUEST, (data: unknown) => {
		const valid = isSubagentRequest(data, ["id", "cwd"]);
		const request = valid ? (data as Record<string, unknown>) : null;
		const refuse = (reason: string) => pi.events.emit(SUBAGENT_SNAPSHOT_ACK, { version: 1, id: ackId(request), ok: false, reason } satisfies SubagentAckBase & { id: string | null });
		if (!valid || !request) { refuse("malformed subagent snapshot request"); return; }
		if (!state || !config) { refuse("guard session state not initialized"); return; }
		if (inheritedConstraint && "error" in inheritedConstraint) { refuse("guard inheritance is invalid; this session cannot dispatch subagents"); return; }
		if (!runtime) { refuse("guard runtime not initialized"); return; }
		try { runtime.assertAvailable(); } catch (err) { refuse(String(err instanceof Error ? err.message : err)); return; }
		if (runtime.policy.cwd !== request.cwd) { refuse(`guard is bound to ${runtime.policy.cwd}, not ${request.cwd}; reload the session before dispatching`); return; }
		if (runtime.policy.workspaceLocked) { refuse(`workspace locked (${state.workspaceLockReason ?? "no reason recorded"}); /guard ack is required before dispatching subagents`); return; }
		pi.events.emit(SUBAGENT_SNAPSHOT_ACK, { version: 1, id: request.id as string, ok: true, profile: state.profile });
	});

	// Step 5: child startup gate (child side). The bootstrap extension in a
	// dispatched child asks this responder to prove that this guard consumed
	// the exact inheritance contract. An older guard without this responder
	// never answers, so the gate fails closed. Synchronous for the same
	// reason as the snapshot responder.
	pi.events.on(CHILD_CONTRACT_REQUEST, (data: unknown) => {
		const request = data as { version?: unknown; nonce?: unknown; profile?: unknown } | null;
		const refuse = (reason: string) => pi.events.emit(CHILD_CONTRACT_ACK, { version: 1, ok: false, reason, nonce: ackNonce(request as Record<string, unknown> | null) } satisfies SubagentAckBase & { nonce: string | null });
		if (!request || request.version !== INHERITANCE_VERSION || ackNonce(request) === null || !isProfile(request.profile)) { refuse("malformed child contract request"); return; }
		if (!inheritedContract) { refuse("guard has no inherited contract; this is not a guard-dispatched subagent"); return; }
		if (inheritedContract.nonce !== request.nonce) { refuse("child contract nonce mismatch"); return; }
		if (inheritedContract.profile !== request.profile) { refuse("child contract profile mismatch"); return; }
		if (!state || !runtime) { refuse("guard session state not initialized"); return; }
		if (!state.inherited || !("profile" in state.inherited) || state.inherited.profile !== inheritedContract.profile) { refuse("the inherited restriction is not installed"); return; }
		if (state.profile !== inheritedContract.profile && state.profile !== "research") { refuse(`current profile ${state.profile} is outside the inherited restriction`); return; }
		try { runtime.assertAvailable(); } catch (err) { refuse(String(err instanceof Error ? err.message : err)); return; }
		pi.events.emit(CHILD_CONTRACT_ACK, { version: 1, ok: true, nonce: request.nonce as string, inherited: inheritedContract.profile, profile: state.profile });
	});

	async function applyProfile(profile: Profile, ctx: ExtensionContext, ownership?: CommandOwnership): Promise<void> {
		if (!state || !config) { notify(ctx, "guard: no active session state yet.", "warning"); return; }
		const next = { ...state };
		const result = setProfile(next, profile);
		if (!result.ok) { notify(ctx, result.notice, "warning"); return; }
		// Picker-originated transitions carry a command-only final commit guard:
		// the captured owner signal is rechecked inside the runtime queue, after
		// any asynchronous teardown and before policy assignment or publication.
		// Direct profile commands and the cycle shortcut pass no guard and behave
		// exactly as before.
		const epoch = runtime?.epoch;
		const commandGuard = ownership && epoch !== undefined ? { epoch, check: () => assertOwnerLive(ownership) } : undefined;
		try {
			await transition(next, config, ctx, undefined, commandGuard);
			notify(ctx, `Profile: ${profile} (this session only)`);
			const danger = PROFILE_DANGER_NOTICES[profile];
			if (danger) notify(ctx, danger, "warning");
		}
		catch (err) {
			if (ownership && err === ownership.cancelled) { notify(ctx, ownership.cancelled.message, "warning"); return; }
			notify(ctx, `guard: profile transition failed: ${String(err)}`, "warning");
		}
	}
	async function pickProfile(ctx: ExtensionContext): Promise<void> {
		const current = state?.profile ?? "default";
		if (!ctx.hasUI || !state) { notify(ctx, `Profile (this session): ${current}`); return; }
		// Step 5: children may only pick their inherited profile or research.
		// The current profile stays in the list, marked "(current)"; picking it
		// re-applies it exactly like any other selection.
		const allowed = ALL_PROFILES.filter((p) => profileChangeAllowed(state!, p).ok);
		if (allowed.length === 0) { notify(ctx, `Profile (this session): ${current} (no other profile is allowed)`); return; }
		const pickerOptions = profilePickerOptions(current, allowed);
		const rt = runtime;
		const epoch = rt?.epoch;
		const cwd = rt?.policy.cwd;
		// Capture the owning operation's signal once, before any await: the
		// SDK's ctx.signal is a live getter that would return undefined or
		// another operation's signal if reread after the dialog.
		const ownership: CommandOwnership = { signal: ctx.signal, cancelled: new Error("guard: profile selection cancelled; profile unchanged.") };
		let choice: string | undefined;
		try {
			// Command dialogs share the approval gate: a queued or open picker
			// must not replace or be replaced by a permission prompt.
			choice = await dialogs.run({ signal: ownership.signal }, async (dialogSignal) => {
				dialogSignal.throwIfAborted();
				if (!rt) throw new Error("guard: profile selection expired after a session/policy change.");
				assertDialogCurrent(rt, epoch as number, ctx, cwd as string, "guard: profile selection expired after a session/policy change.");
				const answer = await admittedDialog(ctx, () => gatedSelect(ctx, "Guard profile (this session):", pickerOptions.labels, dialogSignal));
				dialogSignal.throwIfAborted();
				assertDialogCurrent(rt, epoch as number, ctx, cwd as string, "guard: profile selection expired after a session/policy change.");
				return answer;
			});
		} catch (err) {
			notify(ctx, /expired/.test(String(err)) ? "guard: profile selection expired after a session/policy change." : "guard: profile selection cancelled.", "warning");
			return;
		}
		if (rt !== runtime || epoch !== runtime?.epoch) { notify(ctx, "guard: profile selection expired after a session/policy change.", "warning"); return; }
		if (!choice || choice === "Cancel") return;
		const profile = pickerOptions.byLabel.get(choice);
		if (profile) {
			if (ownership.signal?.aborted) { notify(ctx, ownership.cancelled.message, "warning"); return; }
			await applyProfile(profile, ctx, ownership);
		}
	}
	/** Post-write step shared by the /guard model set and clear paths: reload
	 *  the merged config through the same transition as /guard reload (which
	 *  invalidates open dialogs, clears the classifier cache, and publishes),
	 *  then refresh the classifier label that only startSession computes.
	 *  Returns false when nothing was reloaded (no runtime, or the transition
	 *  threw): callers must then skip their success notices. */
	async function applyClassifierConfigChange(ctx: ExtensionContext): Promise<boolean> {
		if (!state || !runtime) { notify(ctx, "guard: no active runtime (an invalid inheritance blocks this session); the user config was written but not reloaded.", "warning"); return false; }
		try {
			// Load first: the switch is an input to detection, so a reload can change
			// the active backend without restarting pi.
			const nextConfig = loadConfig(ctx.cwd);
			await transition({ ...state, sandbox: detectForConfig(nextConfig) }, nextConfig, ctx);
		} catch (err) {
			notify(ctx, `guard: classifier config reload failed: ${String(err)}`, "warning");
			return false;
		}
		refreshClassifierLabel(ctx);
		return true;
	}
	/** /guard model: interactively pin the classifier model into the user
	 *  config (or clear the pin with "model clear"). The picker goes through
	 *  the same command-dialog gate as pickProfile so it can never collide
	 *  with a pending approval prompt. */
	async function pickClassifierPin(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) {
			const resolved = resolveClassifier(ctx);
			let status = `guard: classifier: ${config?.model ?? "(session model)"}`;
			if (resolved.ignoredPin) status += ` (ignored: ${ignoredPinReasonText(resolved.ignoredPin.reason)}; using ${resolved.model ? modelLabel(resolved.model) : "no model"})`;
			notify(ctx, `${status}\n/guard model  Pick the classifier model (saved to user config) | /guard model clear  Remove the pin (use the session model)`);
			return;
		}
		const pool = ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable();
		const pickable = pickableModels(pool, (m) => ctx.modelRegistry.hasConfiguredAuth(m));
		if (pickable.length === 0) { notify(ctx, "guard: no models with configured auth are available; classifier pin unchanged.", "warning"); return; }
		// The currently effective classifier first so it is pre-highlighted;
		// dedupe by label (provider/model) against the pickable pool.
		const current = classifierModel(ctx);
		const ordered = current ? [current, ...pickable.filter((m) => modelLabel(m) !== modelLabel(current))] : pickable;
		const labels = ordered.map(modelLabel);
		const byLabel = new Map(ordered.map((m) => [modelLabel(m), m] as const));
		const rt = runtime;
		const epoch = rt?.epoch;
		const cwd = rt?.policy.cwd;
		// Capture the owning operation's signal once, before any await: the
		// SDK's ctx.signal is a live getter that would return undefined or
		// another operation's signal if reread after the dialog.
		const ownership: CommandOwnership = { signal: ctx.signal, cancelled: new Error("guard: classifier model selection cancelled; pin unchanged.") };
		let choice: string | undefined;
		try {
			// Command dialogs share the approval gate: a queued or open picker
			// must not replace or be replaced by a permission prompt.
			choice = await dialogs.run({ signal: ownership.signal }, async (dialogSignal) => {
				dialogSignal.throwIfAborted();
				if (!rt) throw new Error("guard: classifier model selection expired after a session/policy change.");
				assertDialogCurrent(rt, epoch as number, ctx, cwd as string, "guard: classifier model selection expired after a session/policy change.");
				const answer = await admittedDialog(ctx, () => gatedSelect(ctx, "Guard classifier model (saved to user config):", labels, dialogSignal));
				dialogSignal.throwIfAborted();
				assertDialogCurrent(rt, epoch as number, ctx, cwd as string, "guard: classifier model selection expired after a session/policy change.");
				return answer;
			});
		} catch (err) {
			notify(ctx, /expired/.test(String(err)) ? "guard: classifier model selection expired after a session/policy change." : "guard: classifier model selection cancelled.", "warning");
			return;
		}
		if (rt !== runtime || epoch !== runtime?.epoch) { notify(ctx, "guard: classifier model selection expired after a session/policy change.", "warning"); return; }
		if (!choice) return; // cancelled: no file write, no transition
		const model = byLabel.get(choice);
		if (!model) return;
		if (ownership.signal?.aborted) { notify(ctx, ownership.cancelled.message, "warning"); return; }
		try {
			setUserModelPin(modelLabel(model));
		} catch (err) {
			notify(ctx, `guard: could not save the classifier model pin: ${String(err)}`, "warning");
			return;
		}
		if (!(await applyClassifierConfigChange(ctx))) return;
		notify(ctx, `guard: classifier model set to ${choice} (user config).`);
	}
	/** Danger notices emitted at warning level whenever a host-powered profile
	 *  is applied, regardless of entry path (picker, command, cycle shortcut). */
	const PROFILE_DANGER_NOTICES: Partial<Record<Profile, string>> = {
		yolo: "guard: yolo disables the sandbox; commands run on the host",
		unrestricted: "guard: unrestricted ignores all rules",
	};
	/** Picker label for one profile: the danger annotation, then "(current)". */
	function profilePickerLabel(profile: Profile, current: Profile): string {
		const base = profile === "yolo" ? "⚠️ yolo (dangerous: host access)"
			: profile === "unrestricted" ? "⚠️ unrestricted (rules ignored)"
			: profile;
		return profile === current ? `${base} (current)` : base;
	}
	/** Picker options: "Cancel" first (the selector's cursor always starts at
	 *  index 0), then the allowed profiles in natural ALL_PROFILES order, plus
	 *  a label-to-profile map for resolving the chosen label back to a name. */
	function profilePickerOptions(current: Profile, allowed: readonly Profile[]): { labels: string[]; byLabel: Map<string, Profile> } {
		const labels = ["Cancel", ...allowed.map((p) => profilePickerLabel(p, current))];
		const byLabel = new Map<string, Profile>(allowed.map((p) => [profilePickerLabel(p, current), p]));
		return { labels, byLabel };
	}
	async function migrate(ctx: ExtensionCommandContext, dry: boolean): Promise<void> {
		const report = computeMigration(homedir(), ctx.cwd);
		notify(ctx, `/guard migrate${dry ? " (dry)" : ""}:\n${report.summary}${!ctx.hasUI && !dry ? "\n(no UI: behaving like dry; re-run in a TUI to write)" : ""}`);
		if (dry || !ctx.hasUI) return;
		runtime?.assertAvailable();
		const diskConfig = loadConfig(ctx.cwd);
		const rt = runtime;
		const epoch = rt?.epoch;
		const cwd = rt?.policy.cwd;
		// Capture the owning operation's signal once, before any await: the
		// SDK's ctx.signal is a live getter that would return undefined or
		// another operation's signal if reread after the dialog.
		const ownership: CommandOwnership = { signal: ctx.signal, cancelled: new Error("guard: migrate cancelled; nothing was written.") };
		let choice: string | undefined;
		try {
			// The migration confirmation shares the approval gate; headless and
			// dry runs above never enqueue a dialog.
			choice = await dialogs.run({ signal: ownership.signal }, async (dialogSignal) => {
				dialogSignal.throwIfAborted();
				if (!rt) throw new Error("guard: migration expired; nothing was written.");
				assertDialogCurrent(rt, epoch as number, ctx, cwd as string, "guard: migration expired; nothing was written.");
				const answer = await admittedDialog(ctx, () => gatedSelect(ctx, "Write the migration into guard.json (union, never removes)?", ["Write", "Cancel"], dialogSignal));
				dialogSignal.throwIfAborted();
				assertDialogCurrent(rt, epoch as number, ctx, cwd as string, "guard: migration expired; nothing was written.");
				return answer;
			});
		} catch (err) {
			// Expected command-dialog cancellation is a notice, not a rejection.
			notify(ctx, /expired/.test(String(err)) ? "guard: migration expired; nothing was written." : "guard: migrate cancelled; nothing was written.", "warning");
			return;
		}
		if (choice !== "Write") { notify(ctx, "guard: migrate cancelled; nothing was written."); return; }
		if (rt !== runtime || epoch !== runtime?.epoch || runtime?.teardownFailure) { notify(ctx, "guard: migration expired; nothing was written.", "warning"); return; }
		runtime?.assertAvailable();
		if (!state || !config || !runtime || epoch === undefined) { notify(ctx, "guard: no active session; migration not saved.", "warning"); return; }
		if (ownership.signal?.aborted) { notify(ctx, ownership.cancelled.message, "warning"); return; }
		const scopes = (["user", "project"] as const).filter((scope) => report[scope].sourceFound && Object.keys(report[scope].patch).length);
		if (!scopes.length) { notify(ctx, "guard: migrate: nothing to write."); return; }
		if (configSignature(loadConfig(ctx.cwd)) !== configSignature(diskConfig)) { notify(ctx, "guard: migration expired after a config change; nothing was written.", "warning"); return; }
		if (scopes.every((scope) => report[scope].changes === 0)) { notify(ctx, "guard: migrate wrote 0 new entries: already merged; no files or worker state changed. Re-running adds nothing (union with dedupe)."); return; }
		let added = 0;
		const written: string[] = [];
		try {
			// The final commit guard rechecks the captured owner signal inside the
			// runtime queue, after any asynchronous teardown and immediately
			// before the privileged writes in beforeCommit. Genuine persistence
			// failures keep their existing diagnostic path.
			await transition({ ...state }, diskConfig, ctx, { epoch, beforeCommit: () => withGuardConfigTransaction(ctx.cwd, homedir(), (tx) => {
				const current = mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
				if (tx.warnings.length || configSignature(current) !== configSignature(diskConfig)) throw new Error("guard: config changed while waiting; migration not saved");
				const fresh = computeMigration(homedir(), ctx.cwd);
				if (JSON.stringify([fresh.user.patch, fresh.project.patch]) !== JSON.stringify([report.user.patch, report.project.patch])) throw new Error("guard: legacy migration sources changed; preview again before saving");
				for (const scope of scopes) {
					const result = addToConfigScopeInTransaction(tx, scope, report[scope].patch, { cwd: ctx.cwd });
					added += result.added;
					written.push(`${result.path} (+${result.added})`);
				}
				return mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
			}) }, { epoch, check: () => assertOwnerLive(ownership) });
		}
		catch (err) {
			// Expected owner cancellation while teardown is pending is a notice,
			// not an unhandled command rejection; completed writes are never
			// rolled back.
			if (err === ownership.cancelled) { notify(ctx, ownership.cancelled.message, "warning"); return; }
			throw err;
		}
		notify(ctx, `guard: migrate wrote ${added} new entr${added === 1 ? "y" : "ies"}:\n${written.join("\n")}\nRe-running adds nothing (union with dedupe).`);
	}
	/** /guard list line: the user pin (or the session model) plus the model that would actually classify. */
	function classifierListLine(ctx: ExtensionContext): string {
		let resolved: ResolvedModel;
		try { resolved = resolveClassifier(ctx); } catch { resolved = { pinned: false }; }
		const effective = resolved.model ? modelLabel(resolved.model) : "none (no model with configured auth)";
		const pin = config?.model ? `pin ${config.model}${resolved.ignoredPin ? ` (ignored: ${ignoredPinReasonText(resolved.ignoredPin.reason)})` : ""}` : "no pin (session model)";
		return `classifier: ${pin}; effective: ${effective}`;
	}
	function showList(ctx: ExtensionContext): void {
		if (!state || !config) { notify(ctx, "guard: no active session state yet."); return; }
		const cfg = effectiveConfig();
		const inheritedLine = !state.inherited ? null
			: "error" in state.inherited ? `inherited (subagent): INVALID (${state.inherited.error}); guard is blocked`
			: `inherited (subagent): ${state.inherited.profile} (only "${state.inherited.profile}" and "research" are allowed)`;
		notify(ctx, [
			`profile (this session): ${state.profile}`,
			...(inheritedLine ? [inheritedLine] : []),
			`sandbox: ${state.sandbox?.mode ?? "unknown"} (${state.sandbox?.diagnostics.join("; ") ?? ""})`,
			`workspace: ${state.workspaceLocked ? `LOCKED (/guard ack): ${state.workspaceLockReason}` : "unlocked"}`,
			`unresolved teardown: ${runtime?.teardownFailure ?? "none"}`,
			`protected paths (top level): ${[...PROTECTED_TOP_LEVEL, ...cfg.protectedPaths].join(", ")}`,
			`mask exceptions: ${cfg.maskExceptions.join(", ") || "(none)"}`,
			`discovery scan: cap ${cfg.discoveryMatchCap} (default ${SCAN_MATCH_CAP_DEFAULT}), timeout ${cfg.discoveryTimeoutMs} ms (default ${SCAN_TIMEOUT_MS_DEFAULT}), pruned basenames: ${effectivePruneNames(cfg.discoveryPruneNames).join(", ")}`,
			...(discoveryCollisionWarningsFor(cfg).length ? [`discovery prune collisions: ${discoveryCollisionWarningsFor(cfg).join("; ")}`] : []),
			`web_fetch allowlist: ${cfg.webFetchAllow.length} glob(s)`,
			`persistent host-shell rules: ${config.hostBash.deny.length} deny, ${config.hostBash.ask.length} ask, ${config.hostBash.allow.length} allow`,
			`session host-shell grants (this session only, never written to config): ${sessionShellRules.list().map((grant) => `${grant.rules.length} allow @ ${grant.scope.workspace}${scopeContains(grant.scope, ctx.cwd) ? "" : " (dormant)"}`).join("; ") || "(none)"}`,
			...(sessionShellRules.list().some((grant) => scopeContains(grant.scope, ctx.cwd)) ? [`session rules in force here: ${sessionShellRules.rulesFor(ctx.cwd).join(", ")}`] : []),
			...(shellAstStatus().available ? [] : [`bash parser: UNAVAILABLE (${shellAstStatus().diagnostic ?? "unknown reason"}); host shell commands fail closed to a prompt`]),
			`read roots: ${cfg.readRoots.join(", ") || "(none)"}`,
			`write roots: ${cfg.writeRoots.join(", ") || "(none)"}`,
			`toolClasses overrides: ${Object.keys(cfg.toolClasses).length}`,
			classifierListLine(ctx),
			`shared scratch: ${runtime?.scratchDir ?? "not initialized"}`,
			`debug: ${debugEnabled ? "on" : "off"}`,
		].join("\n"));
	}
	pi.registerCommand("guard", {
		description: "Guard sandbox permissions: profiles, policy, read-only lock acknowledgment and migration (/guard help)",
		getArgumentCompletions: (prefix) => {
			const inheritedProfile = state?.inherited && "profile" in state.inherited ? state.inherited.profile : null;
			const selectable = inheritedProfile
				? ALL_PROFILES.filter((p) => p === inheritedProfile || p === "research")
				: ALL_PROFILES;
			const filtered = ["help", "list", "reload", "profile", "model", "model clear", ...selectable.map((p) => `profile ${p}`), "migrate", "migrate dry", "ack", "debug on", "debug off"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return filtered.length ? filtered : null;
		},
		handler: async (args, ctx) => {
			const command = args.trim();
			if (!command || command === "profile") { await pickProfile(ctx); return; }
			if (command === "help") {
				notify(ctx, ["guard: usage", "/guard [profile <name>]  Pick or set the session profile", "/guard list              Inspect effective policy, discovery scan settings and shared scratch", "/guard reload            Reload guard.json", "/guard model             Pick the classifier model (saved to user config)", "/guard model clear       Remove the classifier pin (use the session model)", "/guard migrate [dry]     Preview before confirming migration", "/guard ack               Clear workspace lock after successful worker teardown", "/guard debug on|off      Live enforcement/observation decisions", `Profiles: ${PROFILE_LADDER.join(" -> ")}; unrestricted is command-only.`, `Cycle shortcut: ${config?.cycleShortcut ?? DEFAULT_CYCLE_SHORTCUT}`, "Guard ENFORCES bash, host_bash, python, node and write/edit; other non-owned tools remain observe-only (grep results are secret-filtered).",
				"Approval prompts: Allow once, Allow for this session (memory-only rules for this workspace and its subdirectories, never written to config), and project/user saves. /guard list shows the session records.", "Headless prompts deny. Sandbox failures never run on the host. Raw descendants may escape tracking; tightening cannot undo previous host effects.", "Subagent children inherit this session's effective profile at each spawn and cannot leave it except for research (guard:subagent-snapshot-request)."].join("\n"));
				return;
			}
			if (command === "list") { showList(ctx); return; }
			if (command === "debug on" || command === "debug off") { debugEnabled = command.endsWith("on"); notify(ctx, `guard: debug ${debugEnabled ? "ON" : "OFF"}; owned tools and write/edit enforce, others observe.`); return; }
			if (command === "migrate" || command === "migrate dry") { await migrate(ctx, command.endsWith("dry")); return; }
			if (/^model(\s|$)/i.test(command)) {
				const sub = command.slice(5).trim().toLowerCase();
				if (sub && sub !== "clear") {
					notify(ctx, "guard usage: /guard model  Pick the classifier model (saved to user config) | /guard model clear  Remove the pin (use the session model)", "warning");
					return;
				}
				if (sub === "clear") {
					if (!clearUserModelPin()) { notify(ctx, "guard: no classifier pin in the user config."); return; }
					if (!(await applyClassifierConfigChange(ctx))) return;
					notify(ctx, "guard: classifier pin cleared (user config); using the session model.");
					return;
				}
				await pickClassifierPin(ctx);
				return;
			}
			if (command === "reload") {
				if (!state || !runtime) { notify(ctx, "guard: no active runtime (an invalid inheritance blocks this session); nothing to reload.", "warning"); return; }
				const nextConfig = loadConfig(ctx.cwd);
				await transition({ ...state, sandbox: detectForConfig(nextConfig) }, nextConfig, ctx);
				refreshClassifierLabel(ctx);
				notify(ctx, "guard: config reloaded."); return;
			}
			if (command === "ack") {
				if (!state || !config || !runtime) { notify(ctx, "guard: no active session state yet.", "warning"); return; }
				if (runtime.teardownFailure) { notify(ctx, `guard: ack refused: unresolved teardown: ${runtime.teardownFailure}`, "warning"); return; }
				const next = { ...state };
				const result = ackWorkspaceLock(next);
				try {
				await transition(next, config, ctx);
				if (result.cleared && state.workspaceLocked) notify(ctx, "guard: ack refused: a new audit finding kept the workspace locked.", "warning");
				else notify(ctx, `guard: ${result.notice}`, result.cleared ? "info" : "warning");
			}
				catch (err) { notify(ctx, `guard: ack refused: ${String(err)}`, "warning"); }
				return;
			}
			if (command.startsWith("profile ")) {
				const profile = command.slice(8).trim();
				if (isProfile(profile)) await applyProfile(profile, ctx);
				else notify(ctx, `Unknown profile "${profile}". Profiles: ${ALL_PROFILES.join(", ")}`, "warning");
				return;
			}
			notify(ctx, `Unknown subcommand "${command}". /guard help shows usage.`, "warning");
		},
	});
	pi.registerShortcut((loadUserConfigRaw().cycleShortcut ?? DEFAULT_CYCLE_SHORTCUT) as Parameters<ExtensionAPI["registerShortcut"]>[0], {
		description: "Cycle guard profile (research -> default -> allow-edits -> auto -> trusted -> yolo; this session only)",
		handler: async (ctx) => {
			if (!state) return;
			await applyProfile(nextProfile(state.profile), ctx);
		},
	});
}
