/** Guard v2 policy gate: enforces bash/powershell, read/write/edit, web_fetch, MCP, and enrolled structured tools. */
import { ExtensionSelectorComponent, type AgentToolResult, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Type } from "typebox";
import { createGuardEditorStage, createGuardPickerStage } from "./ask-components.ts";
import { createGuardAskSelect } from "./ask-overlay.ts";
import { DialogGate, DialogReevaluateError, formatBurstKey, type DialogBurstContext } from "./dialogs.ts";
import { filterSearchResult, type SearchResultEvent } from "./filter.ts";
import { pathInsideAllowedRoots } from "./policy/bashtier.ts";
import { decideHostShellCommand, explainHostShellCommand, qualifyingSwitchRungs, type Decision, type HostShellExplanation } from "./policy/bash-eval.ts";
import { addToConfigScopeInTransaction, createConfigReloader, dedupe, loadConfig, loadUserConfigRaw, mergeConfig, projectConfigPath, saveToolRulesInTransaction, userConfigPath, withAddedTopLevelRules, withGuardConfigTransaction, type ConfigReloader, type GuardConfigTransaction, type ResolvedGuardConfig } from "./policy/config.ts";
import { evaluateEffect, isExfilCapableFetch, readRootList, sessionSearchRoot, toEffectEvalContext, type PolicyState } from "./policy/effects.ts";
import { CHILD_CONTRACT_ACK, CHILD_CONTRACT_REQUEST, EXTENSION_PRESENT_ACK, EXTENSION_PRESENT_REQUEST, SUBAGENT_SNAPSHOT_ACK, SUBAGENT_SNAPSHOT_REQUEST, type SubagentAckBase } from "./policy/handshake.ts";
import { constraintFromParse, INHERIT_ENV, INHERITANCE_VERSION, parseInheritance, type InheritanceConstraint, type InheritanceContract } from "./policy/inheritance.ts";
import { backupConfigFile, computeMigration } from "./policy/migrate.ts";
import { GUARD_GUIDELINES_SECTION, GUARD_ROUTING_GUIDELINES, GUARD_STATE_FALLBACK, GUARD_STATE_SECTION, renderGuardStateSection } from "./policy/mode-line.ts";
import { PROTECTED_TOP_LEVEL } from "./policy/names.ts";
import { clearWorkspaceRootsCache } from "./policy/paths.ts";
import { ALL_PROFILES, DEFAULT_PROFILE, isProfile, nextProfile, PROFILE_LADDER, type Profile } from "./policy/profiles.ts";
import { discoverSkillReadRoots, readGrantSuggestion, validateReadGrant, validateReadRootSave } from "./policy/read-grants.ts";
import { classificationName, formatExactToolRule, isMcpToolName, isValidRuleToolName, mcpPrefillRule, mcpRuleMatches, parseTopLevelRule, webFetchAllowPrefill, webFetchDenyPrefill, webFetchRuleMatches, type ExecRule, type McpRule, type ToolRule, type WebFetchRule } from "./policy/rules.ts";
import { parseMcpRuleLines, parseReadRootInput, parseShellRuleLines, parseStructuredRuleLines, parseWebFetchRuleLines, planAllowSave, planDenyRules, validateMcpSave, validateShellAllowSave, validateShellSave, validateWebFetchSave, type SuggestedPatch } from "./policy/save.ts";
import { analyzeHostCommand, preloadShellAst, shellAstStatus, type ShellCommandAnalysis } from "./policy/shellast.ts";
import { createSessionState, footerLabel, mapToolCallToGuardCall, profileChangeAllowed, profileEventPayload, setProfile, toPolicyState, type GuardCall, type GuardSessionState } from "./policy/state.ts";
import { adaptStructuredCall, decideStructuredCall, executionEffects, executionIdentity, STRUCTURED_ADAPTERS, STRUCTURED_AUTHORIZATION, structuredAuthorizationHandler, structuredEffectSafety, type StructuredAdapter, type StructuredRegistry } from "./policy/structured.ts";
import { runExecutionPrompt, runReadGrantPrompt, runRemoteRulePrompt, runStructuredPrompt, runWriteEditPrompt, structuredPromptTexts, type PromptFlowIO } from "./prompt-flow.ts";
import { buildPromptRecord, extractPromptRecords, formatPromptSummary, hostShellSubjects, promptActionFor, promptCallSubjects, promptCallText, promptRefusal, PromptRefusalError, recordedRefusal, refusalOutcomeFor, refusalReason, RuntimeNotReadyError, summarizePromptRecords, writePromptRecord, type PromptAction, type PromptOutcome, type PromptRecord, type PromptRecordBase } from "./prompt-record.ts";
import { pathWithinScope, resolveWorkspaceScope, scopeContains, SessionGrantStore, type SessionGrantScope } from "./session-grants.ts";

const DEFAULT_CYCLE_SHORTCUT = "ctrl+alt+g";

const BUILTIN_GUARDED_TOOLS = new Set(["write", "edit", "bash", "sh", "zsh", "powershell", "pwsh", "read"]);

/** Suffix appended to decision reasons for calls issued by another tool (for example a codemode script). */
const CODEMODE_ORIGIN = "(from codemode script)";

function originSuffix(nested: boolean): string {
	return nested ? ` ${CODEMODE_ORIGIN}` : "";
}

function withCodemodeOrigin(decision: Decision, nested: boolean): Decision {
	if (!nested) return decision;
	const suffix = originSuffix(nested);
	return {
		...decision,
		reason: `${decision.reason}${suffix}`,
		...(decision.headline !== undefined ? { headline: `${decision.headline}${suffix}` } : {}),
	};
}

function callIsNested(toolCallId?: string, parentToolCallId?: string): boolean {
	return parentToolCallId !== undefined || (typeof toolCallId === "string" && toolCallId.includes("/"));
}

const askSelect = createGuardAskSelect({ ExtensionSelectorComponent, matchesKey, isKeyRelease, isKeyRepeat });
const editorStage = createGuardEditorStage();
const pickerStage = createGuardPickerStage();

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

const CAPABILITY_LIMITED_NOTE = " Only a session grant was offerable: this host cannot open the root editor for persistent saves.";

// A stream of policy transitions cannot starve a call forever.
const MAX_QUEUED_REEVALUATIONS = 32;
const REEVALUATION_LIMIT_DETAIL = "approval expired after repeated policy changes";
const REEVALUATION_LIMIT_REASON = `guard: ${REEVALUATION_LIMIT_DETAIL}`;

function assertReevaluationWithinLimit(count: number, base: () => PromptRecordBase): void {
	if (count > MAX_QUEUED_REEVALUATIONS) throw promptRefusal("expired", REEVALUATION_LIMIT_REASON, base);
}

type GrantOutcome =
	| { kind: "granted"; scope: "session" | "project" | "user"; root: string; savedTo?: string }
	| { kind: "denied" }
	| { kind: "refused"; diagnostic: string }
	| { kind: "reevaluate" };

export default function guard(pi: ExtensionAPI, structuredAdapters: StructuredRegistry = STRUCTURED_ADAPTERS) {
	const parsedInheritance = parseInheritance(process.env[INHERIT_ENV]);
	const inheritedConstraint: InheritanceConstraint | null = constraintFromParse(parsedInheritance);
	const inheritedContract: InheritanceContract | null = parsedInheritance.ok ? parsedInheritance.contract : null;
	const blockedInheritance = inheritedConstraint !== null && "error" in inheritedConstraint;

	let state: GuardSessionState | null = null;
	let config: ResolvedGuardConfig | null = null;
	let reloader: ConfigReloader | null = null;
	let sessionInitialized = false;
	let sessionCwd: string | null = null;
	let policyEpoch = 0;

	const dialogs = new DialogGate();
	let debugEnabled = false;
	const sessionGrants = new SessionGrantStore();
	let sessionReadRoots: string[] = [];
	let skillReadRoots: readonly string[] = [];
	let lastSkillPathsKey: string | null = null;
	let lastSkillRefreshError: string | null = null;
	let lastSkillRefreshWarningKey: string | null = null;
	let annotationSnapshot: Array<{ name: string; annotations?: ToolAnnotations }> | null = null;
	let shellAstNotified = false;
	let promptRecordWarned = false;
	let lastReloadWarningKey: string | null = null;

	function refreshSkillReadRoots(force = false, ctx?: ExtensionContext): void {
		try {
			const commands = pi.getCommands?.();
			const key = Array.isArray(commands)
				? commands
					.filter((c) => c?.source === "skill" && typeof c.sourceInfo?.path === "string")
					.map((c) => c.sourceInfo.path)
					.join("\0")
				: "";
			if (!force && key === lastSkillPathsKey) return;
			skillReadRoots = discoverSkillReadRoots(commands);
			lastSkillPathsKey = key;
			lastSkillRefreshError = null;
			lastSkillRefreshWarningKey = null;
		} catch (err) {
			skillReadRoots = [];
			lastSkillPathsKey = null;
			lastSkillRefreshError = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
			if (ctx && lastSkillRefreshError !== lastSkillRefreshWarningKey) {
				lastSkillRefreshWarningKey = lastSkillRefreshError;
				notify(ctx, `guard: failed to refresh skill read roots: ${lastSkillRefreshError}`, "warning");
			}
		}
	}

	function isSessionOperational(): boolean {
		return sessionInitialized && !blockedInheritance && state !== null && config !== null && sessionCwd !== null;
	}

	function assertSessionOperational(): void {
		if (!sessionInitialized || !state || !config || !sessionCwd) {
			throw new RuntimeNotReadyError("guard session state not initialized");
		}
		if (blockedInheritance && inheritedConstraint && "error" in inheritedConstraint) {
			throw new RuntimeNotReadyError(`guard inheritance is invalid: ${inheritedConstraint.error}`);
		}
	}

	function getAnnotations(name: string): ToolAnnotations | undefined {
		if (annotationSnapshot === null) annotationSnapshot = pi.getAllTools().map((t) => ({ name: t.name, annotations: t.annotations }));
		return annotationSnapshot.find((t) => t.name === name)?.annotations;
	}

	function overlaySessionPolicy(cfg: ResolvedGuardConfig, cwd: string): ResolvedGuardConfig {
		const readRoots = [...new Set([...cfg.readRoots, ...sessionReadRoots])];
		const shellAllow = sessionGrants.shellRulesFor(cwd);
		const toolAllow = sessionGrants.toolRulesFor(cwd);
		const execAllow = sessionGrants.execRulesFor(cwd);
		const wfRaw = sessionGrants.remoteRulesFor(cwd, "web-fetch");
		const mcpRaw = sessionGrants.remoteRulesFor(cwd, "mcp");

		const extraWf: WebFetchRule[] = [];
		for (const raw of wfRaw) {
			const parsed = parseTopLevelRule(raw);
			if (parsed.ok && parsed.kind === "web-fetch") extraWf.push(parsed.rule);
		}
		const extraMcp: McpRule[] = [];
		for (const raw of mcpRaw) {
			const parsed = parseTopLevelRule(raw);
			if (parsed.ok && parsed.kind === "mcp") extraMcp.push(parsed.rule);
		}

		return {
			...cfg,
			readRoots,
			skillReadRoots: skillReadRoots.length > 0 ? skillReadRoots : undefined,
			hostBash: shellAllow.length === 0 ? cfg.hostBash : { ...cfg.hostBash, allow: dedupe([...cfg.hostBash.allow, ...shellAllow]) },
			toolRules: toolAllow.length === 0 ? cfg.toolRules : { ...cfg.toolRules, allow: [...cfg.toolRules.allow, ...toolAllow] },
			execRules: execAllow.length === 0 ? cfg.execRules : { ...cfg.execRules, allow: [...cfg.execRules.allow, ...execAllow] },
			webFetchRules: extraWf.length === 0 ? cfg.webFetchRules : { ...cfg.webFetchRules, allow: [...cfg.webFetchRules.allow, ...extraWf] },
			mcpRules: extraMcp.length === 0 ? cfg.mcpRules : { ...cfg.mcpRules, allow: [...cfg.mcpRules.allow, ...extraMcp] },
		};
	}

	function effectiveConfig(): ResolvedGuardConfig {
		if (!config) throw new RuntimeNotReadyError("guard session state not initialized");
		return overlaySessionPolicy(config, config.cwd);
	}

	function policyFor(ctx: ExtensionContext): PolicyState {
		assertSessionOperational();
		if (sessionCwd !== ctx.cwd) throw new RuntimeNotReadyError("guard cwd changed; awaiting session replacement");
		return {
			...toPolicyState(state!, effectiveConfig(), ctx.cwd, ctx.hasUI),
			dirWriteAllowed: (targetPath: string) => sessionGrants.hasDirWrite(targetPath, ctx.cwd),
		};
	}

	function policyWithSessionOverlays(ctx: ExtensionContext, cfg: ResolvedGuardConfig): PolicyState {
		assertSessionOperational();
		return {
			...toPolicyState(state!, overlaySessionPolicy(cfg, ctx.cwd), ctx.cwd, ctx.hasUI),
			dirWriteAllowed: (targetPath: string) => sessionGrants.hasDirWrite(targetPath, ctx.cwd),
		};
	}

	function updateFooter(ctx: ExtensionContext): void {
		try {
			const label = state ? footerLabel(state) : "";
			const color = state?.inherited && "error" in state.inherited
				? "error"
				: state?.profile === "yolo"
					? "error"
					: state?.profile === "readonly"
						? "warning"
						: "dim";
			ctx.ui.setStatus("guard", label ? ctx.ui.theme.fg(color, `guard: ${label}`) : undefined);
		} catch { /* best effort */ }
	}

	function emitProfile(_ctx: ExtensionContext): void {
		if (state && config) pi.events.emit("guard:profile", profileEventPayload(state, effectiveConfig()));
	}

	function publish(ctx: ExtensionContext): void {
		updateFooter(ctx);
		emitProfile(ctx);
	}

	function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" = "info"): void {
		try { ctx.ui.notify(message, level); } catch { /* notification does not weaken enforcement */ }
	}

	async function gatedSelect(ctx: ExtensionContext, title: string, options: string[], signal: AbortSignal): Promise<string | undefined> {
		if (ctx.mode !== "tui") return ctx.ui.select(title, options, { signal, blockedKind: "permission" } as Parameters<typeof ctx.ui.select>[2]);
		return askSelect(ctx.ui, title, options, signal);
	}

	async function admittedDialog<T>(ctx: ExtensionContext, body: () => Promise<T>): Promise<T> {
		pi.events.emit("herdr:blocked", { active: true, label: "guard: awaiting user input" });
		try {
			if (ctx.mode !== "tui") return await body();
			try { ctx.ui.setWorkingVisible(false); } catch { /* cosmetic */ }
			try { return await body(); } finally {
				try { ctx.ui.setWorkingVisible(true); } catch { /* cosmetic */ }
			}
		} finally {
			pi.events.emit("herdr:blocked", { active: false });
		}
	}

	function assertDialogCurrent(epoch: number, ctx: ExtensionContext, cwd: string, expired: string): void {
		if (!isSessionOperational() || epoch !== policyEpoch) throw promptRefusal("expired", expired);
		if (sessionCwd !== cwd || ctx.cwd !== cwd) throw promptRefusal("expired", "guard cwd changed; awaiting session replacement");
	}

	function assertCallActive(signal?: AbortSignal): void {
		if (signal?.aborted) throw promptRefusal("cancelled", "guard: call aborted; nothing saved or executed");
	}

	async function runPromptLease<T>(
		ctx: ExtensionContext,
		epoch: number,
		cwd: string,
		signal: AbortSignal | undefined,
		expired: string,
		prompt: (dialogSignal: AbortSignal, burst: DialogBurstContext) => Promise<T>,
		burstKey?: string,
	): Promise<{ outcome: T; dialogMs: number } | null> {
		const started = Date.now();
		let outcome: T;
		try {
			outcome = await dialogs.run({ signal, burstKey }, async (dialogSignal, burst) => {
				dialogSignal.throwIfAborted();
				assertDialogCurrent(epoch, ctx, cwd, expired);
				const result = await admittedDialog(ctx, () => prompt(dialogSignal, burst));
				dialogSignal.throwIfAborted();
				assertDialogCurrent(epoch, ctx, cwd, expired);
				return result;
			});
		} catch (err) {
			if (err instanceof DialogReevaluateError) return null;
			throw err;
		}
		assertCallActive(signal);
		return { outcome, dialogMs: Date.now() - started };
	}

	function customStagesFor(ctx: ExtensionContext): boolean {
		return ctx.mode === "tui" && typeof (ctx.ui as { custom?: unknown }).custom === "function";
	}

	function promptIO(ctx: ExtensionContext): PromptFlowIO {
		const stages = customStagesFor(ctx);
		return {
			select: (title, options, signal) => gatedSelect(ctx, title, options, signal),
			editor: stages ? (title, prefill, signal, noteFor) => editorStage(ctx.ui, signal, { title, prefill, noteFor }) : undefined,
			picker: stages ? (title, steps, signal, options) => pickerStage(ctx.ui, signal, { title, steps, preselectedOccurrenceIds: options?.preselectedOccurrenceIds, requireSelection: options?.requireSelection }) : undefined,
			inputText: (title, signal) => ctx.ui.input(title, undefined, { signal, blockedKind: "permission" } as Parameters<typeof ctx.ui.input>[2]),
			notify: (message, level) => notify(ctx, message, level),
		};
	}

	function configDestination(ctx: ExtensionContext, scope: "project" | "user"): string {
		return scope === "project" ? `${ctx.cwd}/.pi/guard.local.json` : `${homedir()}/.pi/agent/guard.json`;
	}

	function stillPromptingCount(explanation: HostShellExplanation): number {
		return explanation.breakdown.available
			? explanation.steps.filter((step) => step.decision.action === "prompt").length
			: 0;
	}

	function announceSave(ctx: ExtensionContext, scope: "project" | "user", intent: "allow" | "deny", count: number, freshExplanation?: HostShellExplanation): void {
		let message = `guard: saved ${count} ${intent} rule(s) for ${scope} (${configDestination(ctx, scope)})`;
		if (intent === "allow" && freshExplanation && freshExplanation.decision.action !== "allow") {
			message += `; ${stillPromptingCount(freshExplanation)} step(s) still prompt`;
		}
		notify(ctx, message);
	}

	function announceSessionAllow(ctx: ExtensionContext, scope: SessionGrantScope, count: number, freshExplanation?: HostShellExplanation): void {
		let message = `guard: ${count} allow rule(s) granted for this session (${scope.workspace} and its subdirectories; memory only, nothing was written to the config)`;
		if (freshExplanation && freshExplanation.decision.action !== "allow") message += `; ${stillPromptingCount(freshExplanation)} step(s) still prompt`;
		notify(ctx, message);
	}

	function configSignature(cfg: ResolvedGuardConfig): string {
		const { warnings: _warnings, ...policy } = cfg as ResolvedGuardConfig & { warnings?: string[] };
		return JSON.stringify(policy);
	}

	function deliverSteering(text: string | undefined, signal: AbortSignal | undefined, owningEpoch: number, cwd: string): void {
		if (!text) return;
		if (!isSessionOperational() || policyEpoch !== owningEpoch || sessionCwd !== cwd) return;
		if (signal?.aborted) return;
		pi.sendUserMessage(text, { deliverAs: "steer" });
	}

	function transition(
		next: GuardSessionState,
		cfg: ResolvedGuardConfig,
		ctx: ExtensionContext,
		persistence?: { epoch: number; beforeCommit: () => ResolvedGuardConfig },
		commandGuard?: { epoch: number; check: () => void },
	): void {
		assertSessionOperational();
		dialogs.invalidate("approval expired after a policy change", { reevaluateQueued: true });
		if (persistence && persistence.epoch !== policyEpoch) {
			throw new RuntimeNotReadyError("guard: stale policy transition; retry the request");
		}
		if (commandGuard && commandGuard.epoch !== policyEpoch) {
			throw new RuntimeNotReadyError("guard: stale policy transition; retry the request");
		}
		commandGuard?.check();
		const committedConfig = persistence ? persistence.beforeCommit() : cfg;
		policyEpoch++;
		state = next;
		config = committedConfig;
		annotationSnapshot = null;
		publish(ctx);
	}

	function refreshConfigFromReloader(ctx: ExtensionContext): void {
		if (!reloader || !state || !isSessionOperational()) return;
		const reloaded = reloader.check();
		if (!reloaded.changed) return;
		if (reloaded.corrupt || reloaded.warnings.length > 0) {
			const key = JSON.stringify({ corrupt: reloaded.corrupt, warnings: reloaded.warnings });
			if (key !== lastReloadWarningKey) {
				lastReloadWarningKey = key;
				const msg = reloaded.warnings.length > 0
					? reloaded.warnings.join("\n")
					: "guard: config reload failed closed; allow rules disabled";
				notify(ctx, msg, "warning");
			}
		} else {
			lastReloadWarningKey = null;
		}
		transition({ ...state }, reloaded.config, ctx);
	}

	function commitConfigUpdate(opts: {
		epoch: number;
		ctx: ExtensionContext;
		targetConfig: ResolvedGuardConfig;
		expectedSignature: string;
		signal?: AbortSignal;
		expiredMessage: string;
		expiredBase?: () => PromptRecordBase;
		onLocked: (tx: GuardConfigTransaction, fresh: ResolvedGuardConfig) => void;
	}): number {
		let owningEpoch = opts.epoch;
		transition({ ...state! }, opts.targetConfig, opts.ctx, {
			epoch: opts.epoch,
			beforeCommit: () => withGuardConfigTransaction(opts.ctx.cwd, homedir(), (tx) => {
				if (opts.signal) assertCallActive(opts.signal);
				const fresh = mergeConfig(tx.user, tx.project, opts.ctx.cwd, homedir());
				if (tx.warnings.length || configSignature(fresh) !== opts.expectedSignature) {
					throw promptRefusal("expired", opts.expiredMessage, opts.expiredBase);
				}
				opts.onLocked(tx, fresh);
				owningEpoch = policyEpoch + 1;
				return mergeConfig(tx.user, tx.project, opts.ctx.cwd, homedir());
			}),
		});
		reloader?.sync();
		return owningEpoch;
	}

	function mappedCall(name: string, input: Record<string, unknown>) {
		return mapToolCallToGuardCall(name, input, effectiveConfig(), getAnnotations);
	}

	async function analysisFor(call: GuardCall): Promise<ShellCommandAnalysis | null> {
		if (call.kind !== "host-shell" || call.shell !== "host-bash") return null;
		return analyzeHostCommand(call.command);
	}

	function decideRemoteCall(
		call: Extract<GuardCall, { kind: "web-fetch" | "remote-read" | "remote-write" }>,
		policy: PolicyState,
	): Decision {
		const { config: cfg } = policy;
		if (call.kind === "web-fetch") {
			if (cfg.webFetchRulesInvalid) return { action: "deny", reason: "invalid web_fetch rule configuration" };
			const deny = cfg.webFetchRules.deny.find((r) => webFetchRuleMatches(r, call.url));
			const ask = !deny ? cfg.webFetchRules.ask.find((r) => webFetchRuleMatches(r, call.url)) : undefined;
			const allow = !deny && !ask ? cfg.webFetchRules.allow.find((r) => webFetchRuleMatches(r, call.url)) : undefined;
			const ruleAction = deny ? "deny" as const : ask ? "ask" as const : allow ? "allow" as const : undefined;
			const ruleReason = deny ? `matched web_fetch deny rule '${deny.raw}'` : ask ? `matched web_fetch ask rule '${ask.raw}'` : allow ? `matched web_fetch allow rule '${allow.raw}'` : undefined;
			const d = evaluateEffect(
				{ kind: "remote-read", tool: "web_fetch", url: call.url, unallowlistedWebFetch: isExfilCapableFetch(call.url, cfg) },
				toEffectEvalContext(policy, { ruleAction, ruleReason }),
			);
			return {
				...d,
				...(deny ? { matchedRule: deny.raw } : ask ? { matchedRule: ask.raw, provenance: "explicit-ask" as const } : allow ? { matchedRule: allow.raw } : {}),
			};
		}
		if (isMcpToolName(call.tool)) {
			if (cfg.mcpRulesInvalid) return { action: "deny", reason: "invalid MCP rule configuration" };
			const input = call.input ?? {};
			const deny = cfg.mcpRules.deny.find((r) => mcpRuleMatches(r, call.tool, input));
			const ask = !deny ? cfg.mcpRules.ask.find((r) => mcpRuleMatches(r, call.tool, input)) : undefined;
			const allow = !deny && !ask ? cfg.mcpRules.allow.find((r) => mcpRuleMatches(r, call.tool, input)) : undefined;
			const ruleAction = deny ? "deny" as const : ask ? "ask" as const : allow ? "allow" as const : undefined;
			const ruleReason = deny ? `matched MCP deny rule '${deny.raw}'` : ask ? `matched MCP ask rule '${ask.raw}'` : allow ? `matched MCP allow rule '${allow.raw}'` : undefined;
			const d = evaluateEffect(
				{ kind: call.kind, tool: call.tool },
				toEffectEvalContext(policy, { ruleAction, ruleReason }),
			);
			return {
				...d,
				...(deny ? { matchedRule: deny.raw } : ask ? { matchedRule: ask.raw, provenance: "explicit-ask" as const } : allow ? { matchedRule: allow.raw } : {}),
			};
		}
		return evaluateEffect({ kind: call.kind, tool: call.tool }, toEffectEvalContext(policy));
	}

	function resolvePhysicalWriteTarget(resolvedPath: string): string | null {
		try {
			return realpathSync(resolvedPath);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return null;
		}
		let cur = resolvedPath;
		const tail: string[] = [];
		for (let i = 0; i < 64; i++) {
			try {
				const realCur = realpathSync(cur);
				return tail.length > 0 ? join(realCur, ...tail) : realCur;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== "ENOENT" && code !== "ENOTDIR") return null;
				try {
					const st = lstatSync(cur);
					if (st.isSymbolicLink()) {
						const linkTarget = readlinkSync(cur);
						cur = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(cur), linkTarget);
						continue;
					}
				} catch {
					// cur itself does not exist; step up to parent.
				}
				const parent = dirname(cur);
				if (parent === cur) return null;
				tail.unshift(basename(cur));
				cur = parent;
			}
		}
		return null;
	}

	function decisionForCall(call: GuardCall, policy: PolicyState, analysis: ShellCommandAnalysis | null): Decision {
		switch (call.kind) {
			case "host-shell": {
				const decision = decideHostShellCommand(call, policy, analysis);
				if (decision.action === "prompt" && decision.provenance !== "explicit-ask" && sessionGrants.hasExactBash(policy.cwd, call.command)) {
					return { action: "allow", reason: "allowed by session exact-command grant" };
				}
				return decision;
			}
			case "local-read": {
				const hasPath = call.path !== undefined && call.path.trim() !== "";
				const evalCtx = call.tool === "session_excerpt" && hasPath && pathInsideAllowedRoots(call.path as string, sessionSearchRoot(), [])
					? toEffectEvalContext(policy, { workspaceRoots: [sessionSearchRoot()] })
					: toEffectEvalContext(policy);
				const targetPath = hasPath ? (call.path as string) : policy.cwd;
				const lexicalDecision = evaluateEffect({ kind: "read", path: targetPath }, evalCtx);
				if (!hasPath) return lexicalDecision;
				const resolvedPath = isAbsolute(targetPath) ? targetPath : resolve(policy.cwd, targetPath);
				let realPath: string | null = null;
				try {
					realPath = realpathSync(resolvedPath);
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
				}
				if (realPath === null || realPath === resolvedPath) return lexicalDecision;
				const realDecision = evaluateEffect({ kind: "read", path: realPath }, evalCtx);
				const rank = { allow: 0, prompt: 1, deny: 2 } as const;
				return rank[realDecision.action] > rank[lexicalDecision.action] ? realDecision : lexicalDecision;
			}
			case "local-write": {
				if (call.path === undefined || call.path.trim() === "") {
					if (policy.profile === "readonly") return { action: "deny", reason: "local write: denied in readonly" };
					if (policy.profile === "yolo") return { action: "allow", reason: "local write without a path (allowed in yolo)" };
					return { action: "prompt", reason: "local write without a path" };
				}
				const evalCtx = toEffectEvalContext(policy);
				const lexicalDecision = evaluateEffect({ kind: "write-reversible", path: call.path }, evalCtx);
				const resolvedPath = isAbsolute(call.path) ? call.path : resolve(policy.cwd, call.path);
				const realPath = resolvePhysicalWriteTarget(resolvedPath);
				if (realPath === null) {
					if (policy.profile === "readonly" || policy.profile === "yolo") return lexicalDecision;
					return lexicalDecision.action === "deny"
						? lexicalDecision
						: { action: "prompt", reason: `local write: could not resolve target path (${call.path})`, headline: "local write: could not resolve target path" };
				}
				if (realPath === resolvedPath) return lexicalDecision;
				const realDecision = evaluateEffect({ kind: "write-reversible", path: realPath }, evalCtx);
				const rank = { allow: 0, prompt: 1, deny: 2 } as const;
				return rank[realDecision.action] > rank[lexicalDecision.action] ? realDecision : lexicalDecision;
			}
			case "web-fetch":
			case "remote-read":
			case "remote-write":
				return decideRemoteCall(call, policy);
			case "meta":
				return evaluateEffect({ kind: "meta", tool: call.tool }, toEffectEvalContext(policy));
		}
	}

	function reevaluatedDecision(call: GuardCall, ctx: ExtensionContext, nested: boolean): Decision {
		refreshConfigFromReloader(ctx);
		return withCodemodeOrigin(decisionForCall(call, policyFor(ctx), null), nested);
	}

	function readPathCovered(p: string, cwd: string): boolean {
		const roots = readRootList(effectiveConfig(), cwd);
		if (!pathInsideAllowedRoots(p, cwd, roots)) return false;
		const resolvedPath = isAbsolute(p) ? p : resolve(cwd, p);
		try {
			const realPath = realpathSync(resolvedPath);
			if (realPath !== resolvedPath && !pathInsideAllowedRoots(realPath, cwd, roots)) return false;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
		}
		return true;
	}

	function warnUnknownStructuredTools(ctx: ExtensionContext, cfg: ResolvedGuardConfig): void {
		const unknown = new Set<string>();
		for (const slot of ["allow", "ask", "deny"] as const) {
			for (const rule of cfg.toolRules[slot]) {
				if (!structuredAdapters.has(rule.tool)) unknown.add(rule.tool);
			}
		}
		if (unknown.size === 0) return;
		const enrolled = [...structuredAdapters.keys()].sort().join(", ");
		for (const name of unknown) {
			notify(ctx, `guard: rule for '${name}' matches no structured tool enrolled in this session (enrolled: ${enrolled || "none"})`, "warning");
		}
	}

	async function startSession(ctx: ExtensionContext, fresh: boolean): Promise<void> {
		clearWorkspaceRootsCache();
		if (fresh) {
			shellAstNotified = false;
			promptRecordWarned = false;
			lastReloadWarningKey = null;
			lastSkillRefreshError = null;
			lastSkillRefreshWarningKey = null;
		}
		dialogs.invalidate("approval expired after a session replacement");
		if (fresh || !state || !config) {
			reloader = createConfigReloader(ctx.cwd);
			config = reloader.get();
			sessionReadRoots = [];
			sessionGrants.reset();
			state = createSessionState({ config, cwd: ctx.cwd, interactive: ctx.hasUI, inherited: inheritedConstraint });
		} else if (config.cwd !== ctx.cwd) {
			reloader = createConfigReloader(ctx.cwd);
			config = reloader.get();
		}
		sessionCwd = ctx.cwd;
		sessionInitialized = true;
		policyEpoch++;
		annotationSnapshot = null;

		if (blockedInheritance && inheritedConstraint && "error" in inheritedConstraint) {
			notify(ctx, `guard: subagent inheritance is invalid; guard is blocked for this session: ${inheritedConstraint.error}`, "warning");
			publish(ctx);
			return;
		}
		for (const warning of (config as ResolvedGuardConfig & { warnings?: string[] }).warnings ?? []) notify(ctx, warning, "warning");
		warnUnknownStructuredTools(ctx, config);
		const astStatus = await preloadShellAst();
		if (!astStatus.available && !shellAstNotified) {
			shellAstNotified = true;
			notify(ctx, `guard: bash parser unavailable (${astStatus.diagnostic ?? "unknown reason"}); host shell commands fail closed to a prompt`, "warning");
		}
		refreshSkillReadRoots(true, ctx);
		publish(ctx);
	}

	pi.on("session_start", async (_event, ctx) => { await startSession(ctx, true); });
	pi.on("session_tree", async (_event, ctx) => { await startSession(ctx, false); });

	pi.on("before_agent_start", (event, ctx) => {
		refreshSkillReadRoots(false, ctx);
		const inherited = state?.inherited ?? null;
		let line: string | null;
		try {
			line = renderGuardStateSection({
				initialized: sessionInitialized,
				inheritanceError: inherited !== null && "error" in inherited ? inherited.error : null,
				profile: state?.profile ?? DEFAULT_PROFILE,
				inheritedProfile: inherited !== null && "profile" in inherited ? inherited.profile : null,
				interactive: ctx.hasUI,
				sandbox: state?.sandbox,
				shellAstDiagnostic: shellAstStatus().available ? null : shellAstStatus().diagnostic,
			});
		} catch {
			line = GUARD_STATE_FALLBACK;
		}
		if (line === null) return;
		try {
			event.systemPromptOptions.sections[GUARD_STATE_SECTION] = line;
			if (!blockedInheritance) {
				event.systemPromptOptions.sections[GUARD_GUIDELINES_SECTION] = GUARD_ROUTING_GUIDELINES;
			}
		} catch {
			notify(ctx, "guard: could not attach the guard state to this run's prompt", "warning");
			return;
		}
		if (line === GUARD_STATE_FALLBACK) notify(ctx, "guard: could not render the effective guard state for this run", "warning");
	});

	pi.on("session_shutdown", () => {
		dialogs.invalidate("approval expired during shutdown");
		sessionInitialized = false;
		sessionCwd = null;
		skillReadRoots = [];
		lastSkillPathsKey = null;
		lastSkillRefreshError = null;
		lastSkillRefreshWarningKey = null;
	});

	// ── Prompt records ───────────────────────────────────────────────────────
	function sessionProfile(): string {
		return state?.profile ?? "unknown";
	}

	function recordBaseFor(
		tool: string,
		mapping: ReturnType<typeof mappedCall>,
		reason: string,
		action: PromptAction | undefined,
		analysis: ShellCommandAnalysis | null,
		nested: boolean,
		toolCallId: string,
	): PromptRecordBase {
		const base: PromptRecordBase = {
			tool,
			class: mapping.cls,
			kind: mapping.call.kind,
			subjects: promptCallSubjects(mapping.call, analysis),
			display: promptCallText(mapping.call),
			reason,
			profile: sessionProfile(),
			fromCodemode: nested,
			toolCallId,
		};
		if (action !== undefined) base.action = action;
		return base;
	}

	function recordPrompt(ctx: ExtensionContext, build: () => PromptRecord): void {
		if (writePromptRecord(build, (customType, data) => pi.appendEntry(customType, data))) return;
		if (promptRecordWarned) return;
		promptRecordWarned = true;
		notify(ctx, "guard: could not record a prompt entry in this session; enforcement is unaffected", "warning");
	}

	function recordRefusal(ctx: ExtensionContext, fallback: () => PromptRecordBase, error: unknown): void {
		const outcome = refusalOutcomeFor(error);
		if (outcome === null) return;
		const base = error instanceof PromptRefusalError && error.base ? error.base : fallback;
		recordPrompt(ctx, () => buildPromptRecord(base(), outcome, { reason: refusalReason(error) }));
	}

	function blockWithRecord(ctx: ExtensionContext, base: () => PromptRecordBase, reason: string, dialogMs?: number): { block: true; reason: string } {
		recordPrompt(ctx, () => buildPromptRecord(base(), "error", { reason, dialogMs }));
		return { block: true, reason };
	}

	// ── Structured authorization ─────────────────────────────────────────────
	pi.events.on(STRUCTURED_AUTHORIZATION, structuredAuthorizationHandler(async (request) => {
		const { tool, input, ctx, toolCallId, signal } = request;
		const nested = callIsNested(toolCallId);
		let base: () => PromptRecordBase = () => ({ tool, class: "structured", kind: "structured", subjects: [], display: "", reason: "structured authorization failed", profile: sessionProfile(), fromCodemode: nested, toolCallId });
		try {
			const adapter = structuredAdapters.get(tool);
			if (!adapter || BUILTIN_GUARDED_TOOLS.has(tool.toLowerCase()) || tool.toLowerCase() === "request_read_access" || !isSessionOperational()) {
				throw new Error("structured route unavailable or conflicts with existing enforcement");
			}
			const handoff = await enforceStructured(tool, input, adapter, ctx, signal, toolCallId, (next) => { base = next; });
			return () => {
				try { return handoff(); } catch (err) { recordRefusal(ctx, base, err); throw err; }
			};
		} catch (err) {
			recordRefusal(ctx, base, err);
			throw err;
		}
	}));

	async function enforceStructured(
		tool: string,
		input: unknown,
		adapter: StructuredAdapter,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		toolCallId: string,
		setBase: (base: () => PromptRecordBase) => void,
	) {
		const cwd = ctx.cwd;
		const original = adaptStructuredCall(adapter, structuredClone(input), cwd);
		const identity = executionIdentity(original);
		const subjects = original.effects.map((effect) => effect.subject);
		const withToolRules = (cfg: ResolvedGuardConfig, intent: "allow" | "deny", added: readonly ToolRule[]): ResolvedGuardConfig => {
			if (tool === "exec") {
				const rawRules = added.map((r) => (r.subject !== undefined ? `exec(${r.subject})` : "exec"));
				const merged = withAddedTopLevelRules(cfg, intent, rawRules, { requireKind: "exec", label: "exec" });
				if (!merged.ok) throw new Error(merged.error);
				return merged.config;
			}
			return {
				...cfg,
				toolRules: { ...cfg.toolRules, [intent]: [...cfg.toolRules[intent], ...added] },
			};
		};
		const remote = original.effects.some((effect) => effect.kind === "remote-write");
		const validRuleTool = isValidRuleToolName(tool);
		const canSave = !remote && validRuleTool;
		const diskContents = () => [userConfigPath(), projectConfigPath(cwd)].map((path) => {
			try {
				const stat = lstatSync(path);
				if (stat.isSymbolicLink() || !stat.isFile()) {
					throw new Error(`guard config is a symlink or non-regular file: ${path}`);
				}
				return readFileSync(path, "utf8");
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw err;
			}
		});
		const sameCall = () => {
			if (executionIdentity(adaptStructuredCall(adapter, structuredClone(input), cwd)) !== identity) throw new Error("structured call changed during authorization");
		};
		const evaluate = (policy: PolicyState) => decideStructuredCall(tool, original, policy.config, (effect, ruleOverride) => structuredEffectSafety(tool, effect, policy, ruleOverride));
		let defaultRuleStrings: string[] | undefined;
		let defaultParsed: ToolRule[] | undefined;
		let reevaluations = 0;
		for (;;) {
			refreshConfigFromReloader(ctx);
			assertSessionOperational();
			const epoch = policyEpoch;
			assertCallActive(signal);
			assertDialogCurrent(epoch, ctx, cwd, "guard: structured authorization expired");
			sameCall();
			const rawDisk = JSON.stringify(diskContents());
			const disk = loadConfig(cwd);
			if (JSON.stringify(diskContents()) !== rawDisk) throw new Error("guard config changed during read");
			let used = false;
			const handoff = () => {
				if (used) throw new Error("guard: structured authorization already used");
				used = true;
				assertCallActive(signal);
				assertDialogCurrent(epoch, ctx, cwd, "guard: structured authorization expired");
				sameCall();
				if (JSON.stringify(diskContents()) !== rawDisk) throw new Error("guard config changed before execution");
				const p = policyFor(ctx);
				const { dirWriteAllowed, ...cloneable } = p;
				const clonedPolicy = structuredClone(cloneable) as PolicyState;
				if (dirWriteAllowed) clonedPolicy.dirWriteAllowed = dirWriteAllowed;
				return Object.freeze({ policy: clonedPolicy });
			};
			const policy = policyFor(ctx);
			const decision = evaluate(policy);
			const nested = callIsNested(toolCallId);
			const titleInput = {
				tool,
				headline: nested ? `${decision.headline}${originSuffix(nested)}` : decision.headline,
				call: original,
				cwd,
			};
			let texts: { title: string; display: string } | undefined;
			const promptTexts = () => (texts ??= structuredPromptTexts(titleInput));
			const base = (): PromptRecordBase => ({
				tool,
				class: "structured",
				kind: "structured",
				action: decision.action,
				subjects,
				display: promptTexts().display,
				effects: executionEffects(original),
				reason: decision.reason,
				profile: sessionProfile(),
				fromCodemode: nested,
				toolCallId,
			});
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
			const { title } = promptTexts();
			if (validRuleTool) {
				if (!defaultRuleStrings) {
					const uniqueSubjects = dedupe(subjects);
					defaultRuleStrings = uniqueSubjects.map((subject) => formatExactToolRule(tool, subject));
					const parsedDefaults = parseStructuredRuleLines(defaultRuleStrings.join("\n"), tool);
					if (!parsedDefaults.ok) throw new Error(parsedDefaults.error);
					defaultParsed = parsedDefaults.parsed;
				}
			}
			const rulesAllowCall = validRuleTool && evaluate({ ...policy, config: withToolRules(policy.config, "allow", defaultParsed!) }).action === "allow";
			const canSaveAllow = canSave && rulesAllowCall;
			const canSessionAllow = rulesAllowCall && resolveWorkspaceScope(cwd) !== null;
			const burstKey = formatBurstKey(tool, subjects, decision.reason);
			const lease = await runPromptLease(ctx, epoch, cwd, signal, "guard: structured approval expired", async (dialogSignal, burst) => {
				const displayedQueued = burst.matchingCount();
				const res = await runStructuredPrompt({
					io: promptIO(ctx),
					signal: dialogSignal,
					tool,
					summary: original.summary,
					title,
					queuedCount: displayedQueued,
					isRemoteWrite: remote,
					canSessionAllow,
					canSaveAllow,
					canSaveDeny: canSave,
					defaultRules: defaultRuleStrings ?? [],
					references: subjects,
					destination: (scope) => configDestination(ctx, scope),
					parseRules: (text) => parseStructuredRuleLines(text, tool),
					validateRules: (intent, candidateParsed) => {
						const checked = evaluate({ ...policy, config: withToolRules(policy.config, intent, candidateParsed) });
						if (checked.action === intent) return { ok: true };
						return { ok: false, error: `the edited rules would not ${intent} the complete call (still: ${checked.reason})` };
					},
				});
				if (res.kind === "allow-burst") {
					dialogSignal.throwIfAborted();
					assertDialogCurrent(epoch, ctx, cwd, "guard: structured approval expired");
					burst.resolveMatchingQueued({ kind: "allow-burst" as const }, displayedQueued);
				}
				return res;
			}, burstKey);
			if (lease === null) {
				assertReevaluationWithinLimit(++reevaluations, base);
				continue;
			}
			const { outcome, dialogMs } = lease;
			assertCallActive(signal);
			assertDialogCurrent(epoch, ctx, cwd, "guard: structured approval expired");
			if (outcome.kind === "allow-burst") {
				refreshConfigFromReloader(ctx);
				assertDialogCurrent(epoch, ctx, cwd, "guard: structured approval expired");
				sameCall();
				if (JSON.stringify(diskContents()) !== rawDisk || configSignature(loadConfig(cwd)) !== configSignature(disk)) throw new Error("guard config changed during approval");
				const freshDecision = evaluate(policyFor(ctx));
				if (freshDecision.action === "deny") {
					recordPrompt(ctx, () => buildPromptRecord(base(), "deny", { dialogMs, reason: freshDecision.reason }));
					throw recordedRefusal(`guard: ${freshDecision.reason}`);
				}
				recordPrompt(ctx, () => buildPromptRecord(base(), "allow-once", { dialogMs }));
				return handoff;
			}
			sameCall();
			if (JSON.stringify(diskContents()) !== rawDisk || configSignature(loadConfig(cwd)) !== configSignature(disk)) throw new Error("guard config changed during approval");
			const freshDecision = evaluate(policyFor(ctx));
			if (JSON.stringify(freshDecision) !== JSON.stringify(decision)) throw new Error("structured decision changed during approval");
			if (outcome.kind === "allow-once") {
				recordPrompt(ctx, () => buildPromptRecord(base(), "allow-once", { dialogMs }));
				return handoff;
			}
			if (outcome.kind === "session-allow") {
				const scope = resolveWorkspaceScope(cwd);
				if (!scope) throw promptRefusal("error", "guard: the workspace identity could not be resolved; nothing granted or executed", base);
				const candidate = withToolRules(disk, "allow", outcome.parsed);
				if (evaluate(policyWithSessionOverlays(ctx, candidate)).action !== "allow") throw new Error("session rules would not authorize the complete call");
				transition({ ...state! }, disk, ctx, {
					epoch,
					beforeCommit: () => {
						assertCallActive(signal);
						sameCall();
						if (tool === "exec") {
							const execRules: ExecRule[] = outcome.parsed.map((r) => ({
								...(r.subject !== undefined ? { pattern: r.subject } : {}),
								raw: r.subject !== undefined ? `exec(${r.subject})` : "exec",
							}));
							sessionGrants.addExecRules(scope, execRules);
						} else {
							sessionGrants.addToolRules(scope, outcome.parsed);
						}
						return disk;
					},
				});
				announceSessionAllow(ctx, scope, outcome.rules.length);
				recordPrompt(ctx, () => buildPromptRecord(base(), "session-allow", { dialogMs, scope: "session", rules: outcome.rules }));
				continue;
			}
			if (outcome.kind !== "save") {
				recordPrompt(ctx, () => buildPromptRecord(base(), "deny-once", { dialogMs }));
				deliverSteering(outcome.steering, signal, epoch, cwd);
				throw recordedRefusal("guard: structured call denied");
			}
			const { intent, scope, rules: savedRules, parsed: parsedSaved } = outcome;
			const candidate = withToolRules(disk, intent, parsedSaved);
			if (evaluate(policyWithSessionOverlays(ctx, candidate)).action !== intent) throw new Error("saved rules would not authorize the complete call");
			transition({ ...state! }, candidate, ctx, {
				epoch,
				beforeCommit: () => {
					assertCallActive(signal);
					sameCall();
					return withGuardConfigTransaction(cwd, homedir(), (tx) => {
						if (JSON.stringify(diskContents()) !== rawDisk) throw new Error("guard config changed before save");
						const locked = mergeConfig(tx.user, tx.project, cwd, homedir());
						if (tx.warnings.length || configSignature(locked) !== configSignature(disk)) throw new Error("guard config changed before save");
						const next = withToolRules(locked, intent, parsedSaved);
						if (evaluate(policyWithSessionOverlays(ctx, next)).action !== intent) throw new Error("structured save no longer valid");
						saveToolRulesInTransaction(tx, scope, intent, savedRules, tool);
						return mergeConfig(tx.user, tx.project, cwd, homedir());
					});
				},
			});
			reloader?.sync();
			announceSave(ctx, scope, intent, savedRules.length);
			recordPrompt(ctx, () => buildPromptRecord(base(), intent === "deny" ? "save-deny" : "save-allow", { dialogMs, scope, rules: savedRules }));
			if (intent === "deny") throw recordedRefusal("guard: structured deny rule saved");
		}
	}

	// ── tool_call enforcement ────────────────────────────────────────────────
	async function enforceHostShell(
		toolName: string,
		mapping: ReturnType<typeof mappedCall>,
		ctx: ExtensionContext,
		analysis: ShellCommandAnalysis | null,
		toolCallId: string,
		nested: boolean,
	): Promise<{ block: true; reason: string } | undefined> {
		if (mapping.call.kind !== "host-shell") return undefined;
		const shellCall = mapping.call;
		const baseFor = (action: PromptAction | undefined, reason: string): PromptRecordBase => recordBaseFor(toolName, mapping, reason, action, analysis, nested, toolCallId);

		let reevaluations = 0;
		for (;;) {
			refreshConfigFromReloader(ctx);
			assertSessionOperational();
			const epoch = policyEpoch;
			const cwd = sessionCwd!;
			const policy = policyFor(ctx);
			const decision = decisionForCall(shellCall, policy, analysis);
			const labeled = withCodemodeOrigin(decision, nested);
			const refusalBase = (): PromptRecordBase => baseFor(promptActionFor(labeled.action), labeled.reason);

			if (decision.action === "deny") {
				const reasonText = `guard: ${labeled.reason}`;
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), decision.nonInteractive ? "headless-deny" : "deny"));
				return { block: true, reason: reasonText };
			}
			if (labeled.action === "allow") return undefined;
			if (!ctx.hasUI) {
				const reasonText = `guard: headless prompts deny${originSuffix(nested)}`;
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "headless-deny", { reason: reasonText }));
				return { block: true, reason: reasonText };
			}

			const explanation = explainHostShellCommand(shellCall, policy, analysis);
			const stages = customStagesFor(ctx);
			const allowPlan = planAllowSave(shellCall, policy, explanation, analysis);
			const denySaveSupported = stages;
			const sessionAllowSupported = decision.provenance !== "explicit-ask" && resolveWorkspaceScope(ctx.cwd) !== null;
			const session = state;
			const switchRungs = session
				? qualifyingSwitchRungs(shellCall, policy, analysis).filter((rung) => profileChangeAllowed(session, rung).ok)
				: [];
			const prePromptSignature = configSignature(loadConfig(ctx.cwd));
			const analyzedSubjects = analysis?.complete ? hostShellSubjects(analysis) : [];
			const burstSubjects = analyzedSubjects.length > 0 ? analyzedSubjects : [shellCall.command];
			const burstKey = formatBurstKey(toolName, burstSubjects, labeled.reason);

			const lease = await runPromptLease(ctx, epoch, cwd, undefined, "guard: approval expired; nothing saved or executed", async (dialogSignal, burst) => {
				const displayedQueued = burst.matchingCount();
				const res = await runExecutionPrompt({
					io: promptIO(ctx),
					signal: dialogSignal,
					toolName,
					command: shellCall.command,
					decision: labeled,
					explanation,
					allowPlan,
					denySaveSupported,
					sessionAllowSupported,
					queuedCount: displayedQueued,
					switchProfileRungs: switchRungs,
					sessionScopeLabel: ctx.cwd,
					shell: shellCall.shell,
					scopes: ["project", "user"],
					parseRules: (text) => parseShellRuleLines(text, shellCall.shell),
					validateRules: (intent, rules) => validateShellSave(shellCall, policy, intent, rules, analysis),
					validateAllowSave: (rules, ids) => validateShellAllowSave(shellCall, policy, rules, ids, analysis),
					denyRulesFor: (ids) => planDenyRules(shellCall, explanation, ids),
					destination: (scope) => configDestination(ctx, scope),
				});
				if (res.kind === "allow-burst") {
					dialogSignal.throwIfAborted();
					assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired; nothing saved or executed");
					burst.resolveMatchingQueued({ kind: "allow-burst" as const }, displayedQueued);
				}
				return res;
			}, burstKey);
			if (lease === null) {
				assertReevaluationWithinLimit(++reevaluations, refusalBase);
				continue;
			}
			const { outcome, dialogMs } = lease;

			if (outcome.kind === "allow-burst") {
				refreshConfigFromReloader(ctx);
				assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired; nothing saved or executed");
				const freshDecision = decisionForCall(shellCall, policyFor(ctx), analysis);
				if (freshDecision.action === "deny") {
					const freshLabeled = withCodemodeOrigin(freshDecision, nested);
					recordPrompt(ctx, () => buildPromptRecord(baseFor("deny", freshLabeled.reason), freshDecision.nonInteractive ? "headless-deny" : "deny", { dialogMs }));
					return { block: true, reason: `guard: ${freshLabeled.reason}` };
				}
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "allow-once", { dialogMs }));
				return undefined;
			}
			if (outcome.kind === "allow-once") {
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "allow-once", { dialogMs }));
				return undefined;
			}
			if (outcome.kind === "deny-once") {
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "deny-once", { dialogMs }));
				deliverSteering(outcome.steering, undefined, epoch, cwd);
				return { block: true, reason: "guard: execution denied" };
			}
			if (outcome.kind === "session-allow-exact") {
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "session-allow", { dialogMs, scope: "session" }));
				const scope = resolveWorkspaceScope(ctx.cwd);
				if (!scope) throw promptRefusal("error", "guard: the workspace identity could not be resolved; nothing granted or executed", refusalBase);
				const diskConfig = loadConfig(ctx.cwd);
				if (configSignature(diskConfig) !== prePromptSignature) {
					throw promptRefusal("expired", "guard: config changed while waiting; nothing granted or executed", refusalBase);
				}
				let owningEpoch = epoch;
				transition({ ...state! }, diskConfig, ctx, {
					epoch,
					beforeCommit: () => {
						if (configSignature(loadConfig(ctx.cwd)) !== configSignature(diskConfig)) throw promptRefusal("expired", "guard: config changed while waiting; nothing granted or executed", refusalBase);
						const fresh = loadConfig(ctx.cwd);
						owningEpoch = policyEpoch + 1;
						sessionGrants.addExactBash(scope, shellCall.command);
						return fresh;
					},
				});
				announceSessionAllow(ctx, scope, 1);
				if (policyEpoch !== owningEpoch || sessionCwd !== cwd || ctx.cwd !== cwd) {
					throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
				}
				const freshDecision = decisionForCall(shellCall, policyFor(ctx), analysis);
				if (freshDecision.action === "allow") return undefined;
				if (freshDecision.action === "deny") {
					const freshLabeled = withCodemodeOrigin(freshDecision, nested);
					recordPrompt(ctx, () => buildPromptRecord(baseFor("deny", freshLabeled.reason), freshDecision.nonInteractive ? "headless-deny" : "deny"));
					return { block: true, reason: `guard: ${freshLabeled.reason}` };
				}
				continue;
			}
			if (outcome.kind === "save-allow") {
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "save-allow", { dialogMs, rules: outcome.rules, scope: outcome.scope }));
				const validateReviewed = (candidate: PolicyState) => outcome.planKind === "per-step"
					? validateShellAllowSave(shellCall, candidate, outcome.rules, outcome.selectedOccurrenceIds, analysis)
					: validateShellSave(shellCall, candidate, "allow", outcome.rules, analysis);
				const diskConfig = loadConfig(ctx.cwd);
				if (configSignature(diskConfig) !== prePromptSignature) {
					throw promptRefusal("expired", "guard: config changed while waiting; nothing saved or executed", refusalBase);
				}
				const latestCheck = validateReviewed(policyWithSessionOverlays(ctx, diskConfig));
				if (!latestCheck.ok) {
					const msg = `guard: the reviewed rules no longer authorize the selected steps (${latestCheck.error}); nothing saved or executed`;
					recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "refused-rules", { reason: msg }));
					return { block: true, reason: msg };
				}
				const target = { ...diskConfig, hostBash: { ...diskConfig.hostBash, allow: dedupe([...diskConfig.hostBash.allow, ...outcome.rules]) } };
				const owningEpoch = commitConfigUpdate({
					epoch,
					ctx,
					targetConfig: target,
					expectedSignature: prePromptSignature,
					expiredMessage: "guard: config changed while waiting; nothing saved or executed",
					expiredBase: refusalBase,
					onLocked: (tx, fresh) => {
						const freshCheck = validateReviewed(policyWithSessionOverlays(ctx, fresh));
						if (!freshCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer authorize the selected steps (${freshCheck.error}); nothing saved`, refusalBase);
						addToConfigScopeInTransaction(tx, outcome.scope, { allow: outcome.rules }, { cwd: ctx.cwd });
					},
				});
				const freshPolicy = policyFor(ctx);
				const freshExplanation = explainHostShellCommand(shellCall, freshPolicy, analysis);
				announceSave(ctx, outcome.scope, "allow", outcome.rules.length, freshExplanation);
				if (policyEpoch !== owningEpoch || sessionCwd !== cwd || ctx.cwd !== cwd) {
					throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
				}
				const freshDecision = decisionForCall(shellCall, freshPolicy, analysis);
				if (freshDecision.action === "allow") return undefined;
				if (freshDecision.action === "deny") {
					const freshLabeled = withCodemodeOrigin(freshDecision, nested);
					recordPrompt(ctx, () => buildPromptRecord(baseFor("deny", freshLabeled.reason), freshDecision.nonInteractive ? "headless-deny" : "deny"));
					return { block: true, reason: `guard: ${freshLabeled.reason}` };
				}
				continue;
			}
			if (outcome.kind === "session-allow") {
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "session-allow", { dialogMs, rules: outcome.rules, scope: "session" }));
				const scope = resolveWorkspaceScope(ctx.cwd);
				if (!scope) throw promptRefusal("error", "guard: the workspace identity could not be resolved; nothing granted or executed", refusalBase);
				const sameWorkspace = (): boolean => {
					const current = resolveWorkspaceScope(ctx.cwd);
					return current !== null && current.real.some((root) => scope.real.includes(root));
				};
				const validateReviewed = (candidate: PolicyState) => outcome.planKind === "per-step"
					? validateShellAllowSave(shellCall, candidate, outcome.rules, outcome.selectedOccurrenceIds, analysis)
					: validateShellSave(shellCall, candidate, "allow", outcome.rules, analysis);
				const diskConfig = loadConfig(ctx.cwd);
				if (configSignature(diskConfig) !== prePromptSignature) {
					throw promptRefusal("expired", "guard: config changed while waiting; nothing granted or executed", refusalBase);
				}
				const latestCheck = validateReviewed(policyWithSessionOverlays(ctx, diskConfig));
				if (!latestCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer authorize the selected steps (${latestCheck.error}); nothing granted or executed`, refusalBase);
				if (!sameWorkspace()) throw promptRefusal("expired", "guard: the workspace changed while waiting; nothing granted or executed", refusalBase);
				let owningEpoch = epoch;
				transition({ ...state! }, diskConfig, ctx, {
					epoch,
					beforeCommit: () => {
						if (!sameWorkspace()) throw promptRefusal("expired", "guard: the workspace changed while waiting; nothing granted or executed", refusalBase);
						if (configSignature(loadConfig(ctx.cwd)) !== configSignature(diskConfig)) throw promptRefusal("expired", "guard: config changed while waiting; nothing granted or executed", refusalBase);
						const fresh = loadConfig(ctx.cwd);
						const freshCheck = validateReviewed(policyWithSessionOverlays(ctx, fresh));
						if (!freshCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer authorize the selected steps (${freshCheck.error}); nothing granted`, refusalBase);
						owningEpoch = policyEpoch + 1;
						sessionGrants.addShellRules(scope, outcome.rules);
						return fresh;
					},
				});
				const freshPolicy = policyFor(ctx);
				const freshExplanation = explainHostShellCommand(shellCall, freshPolicy, analysis);
				announceSessionAllow(ctx, scope, outcome.rules.length, freshExplanation);
				if (policyEpoch !== owningEpoch || sessionCwd !== cwd || ctx.cwd !== cwd) {
					throw promptRefusal("expired", "guard: approval expired after a policy change", refusalBase);
				}
				const freshDecision = decisionForCall(shellCall, freshPolicy, analysis);
				if (freshDecision.action === "allow") return undefined;
				if (freshDecision.action === "deny") {
					const freshLabeled = withCodemodeOrigin(freshDecision, nested);
					recordPrompt(ctx, () => buildPromptRecord(baseFor("deny", freshLabeled.reason), freshDecision.nonInteractive ? "headless-deny" : "deny"));
					return { block: true, reason: `guard: ${freshLabeled.reason}` };
				}
				continue;
			}
			if (outcome.kind === "switch-profile") {
				recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "switch-profile", { dialogMs, switchedTo: outcome.profile }));
				assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired after a policy change");
				const next = { ...state! };
				const applied = setProfile(next, outcome.profile);
				if (!applied.ok) throw promptRefusal("error", `guard: ${applied.notice}`, refusalBase);
				transition(next, config!, ctx);
				notify(ctx, `Profile: ${outcome.profile} (this session only)`);
				const freshDecision = decisionForCall(shellCall, policyFor(ctx), analysis);
				if (freshDecision.action === "allow") return undefined;
				if (freshDecision.action === "deny") {
					const freshLabeled = withCodemodeOrigin(freshDecision, nested);
					recordPrompt(ctx, () => buildPromptRecord(baseFor("deny", freshLabeled.reason), freshDecision.nonInteractive ? "headless-deny" : "deny"));
					return { block: true, reason: `guard: ${freshLabeled.reason}` };
				}
				throw promptRefusal("error", `guard: the call still prompts under profile ${outcome.profile}; denied`, refusalBase);
			}
			// save-deny
			recordPrompt(ctx, () => buildPromptRecord(refusalBase(), "save-deny", { dialogMs, rules: outcome.rules, scope: outcome.scope }));
			const diskConfig = loadConfig(ctx.cwd);
			if (configSignature(diskConfig) !== prePromptSignature) {
				throw promptRefusal("expired", "guard: config changed while waiting; nothing saved or executed", refusalBase);
			}
			const latestCheck = validateShellSave(shellCall, policyWithSessionOverlays(ctx, diskConfig), "deny", outcome.rules, analysis);
			if (!latestCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer deny the complete call (${latestCheck.error}); nothing saved`, refusalBase);
			const target = { ...diskConfig, hostBash: { ...diskConfig.hostBash, deny: dedupe([...diskConfig.hostBash.deny, ...outcome.rules]) } };
			const owningEpoch = commitConfigUpdate({
				epoch,
				ctx,
				targetConfig: target,
				expectedSignature: prePromptSignature,
				expiredMessage: "guard: config changed while waiting; nothing saved or executed",
				expiredBase: refusalBase,
				onLocked: (tx, fresh) => {
					const freshCheck = validateShellSave(shellCall, policyWithSessionOverlays(ctx, fresh), "deny", outcome.rules, analysis);
					if (!freshCheck.ok) throw promptRefusal("refused-rules", `guard: the reviewed rules no longer deny the complete call (${freshCheck.error}); nothing saved`, refusalBase);
					addToConfigScopeInTransaction(tx, outcome.scope, { deny: outcome.rules }, { cwd: ctx.cwd });
				},
			});
			announceSave(ctx, outcome.scope, "deny", outcome.rules.length);
			deliverSteering(outcome.steering, undefined, owningEpoch, cwd);
			return { block: true, reason: "guard: execution denied" };
		}
	}

	async function enforceLocalRead(
		toolName: string,
		mapping: ReturnType<typeof mappedCall>,
		ctx: ExtensionContext,
		initialDecision: Decision,
		toolCallId: string,
		nested: boolean,
	): Promise<{ block: true; reason: string } | undefined> {
		let reevaluations = 0;
		for (;;) {
			const decision = reevaluations === 0 ? initialDecision : reevaluatedDecision(mapping.call, ctx, nested);
			const base = (reasonText: string): PromptRecordBase => recordBaseFor(toolName, mapping, reasonText, promptActionFor(decision.action), null, nested, toolCallId);
			assertSessionOperational();
			const epoch = policyEpoch;
			const cwd = sessionCwd!;
			if (decision.action === "deny") {
				const reasonText = `guard: ${decision.reason}`;
				recordPrompt(ctx, () => buildPromptRecord(base(reasonText), decision.nonInteractive ? "headless-deny" : "deny"));
				return { block: true, reason: reasonText };
			}
			if (decision.action === "allow") return undefined;
			if (!ctx.hasUI) {
				const reasonText = "guard: headless read prompts deny";
				recordPrompt(ctx, () => buildPromptRecord(base(reasonText), "headless-deny"));
				return { block: true, reason: reasonText };
			}
			const mapped = mapping.call;
			if (mapped.kind !== "local-read" || !mapped.path) return undefined;
			let requestPath = mapped.path;
			const resolvedRequest = isAbsolute(requestPath) ? requestPath : resolve(ctx.cwd, requestPath);
			try {
				const realRequest = realpathSync(resolvedRequest);
				if (realRequest !== resolvedRequest && pathInsideAllowedRoots(resolvedRequest, ctx.cwd, [])) {
					requestPath = realRequest;
				}
			} catch { /* missing targets use lexical path */ }
			let suggestedRoot: string | undefined;
			try {
				suggestedRoot = validateReadGrant(readGrantSuggestion(requestPath, ctx.cwd), ctx.cwd);
			} catch {
				// Reserved/ineligible root (e.g. /tmp on Linux): still allow one-shot approval.
				suggestedRoot = undefined;
			}
			const prePromptSignature = configSignature(loadConfig(ctx.cwd));
			const burstKey = formatBurstKey(toolName, [requestPath], decision.reason);
			const lease = await runPromptLease(ctx, epoch, cwd, undefined, "guard: approval expired; nothing saved or executed", async (dialogSignal, burst) => {
				const displayedQueued = burst.matchingCount();
				const res = await runReadGrantPrompt({
					io: promptIO(ctx),
					signal: dialogSignal,
					originSuffix: originSuffix(nested),
					toolLabel: toolName,
					allowOnce: true,
					queuedCount: displayedQueued,
					requestPath,
					suggestedRoot,
					scopes: ["project", "user"],
					parseReadRoot: (text) => parseReadRootInput(text, ctx.cwd),
					validateRoot: (candidate) => {
						try { validateReadRootSave(candidate, requestPath, ctx.cwd); return { ok: true as const }; }
						catch (err) { return { ok: false as const, error: err instanceof Error ? err.message : String(err) }; }
					},
					destination: (scope) => configDestination(ctx, scope),
				});
				if (res.kind === "allow-burst") {
					dialogSignal.throwIfAborted();
					assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired; nothing saved or executed");
					burst.resolveMatchingQueued({ kind: "allow-burst" as const }, displayedQueued);
				}
				return res;
			}, burstKey);
			if (lease === null) {
				assertReevaluationWithinLimit(++reevaluations, () => base(REEVALUATION_LIMIT_REASON));
				continue;
			}
			const { outcome, dialogMs } = lease;
			if (outcome.kind === "allow-burst") {
				refreshConfigFromReloader(ctx);
				assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired; nothing saved or executed");
				const freshDecision = withCodemodeOrigin(decisionForCall(mapped, policyFor(ctx), null), nested);
				if (freshDecision.action === "deny") {
					recordPrompt(ctx, () => buildPromptRecord(base(freshDecision.reason), freshDecision.nonInteractive ? "headless-deny" : "deny", { dialogMs }));
					return { block: true, reason: `guard: ${freshDecision.reason}` };
				}
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "allow-once", { dialogMs }));
				return undefined;
			}
			if (outcome.kind === "allow-once") {
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "allow-once", { dialogMs }));
				return undefined;
			}
			if (outcome.kind === "no-grant") {
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "no-grant", { dialogMs }));
				return { block: true, reason: `guard: read outside workspace/read roots denied (${requestPath})` };
			}
			if (outcome.kind === "deny") {
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "deny-once", { dialogMs }));
				deliverSteering(outcome.steering, undefined, epoch, cwd);
				return { block: true, reason: "guard: read denied" };
			}
			recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), outcome.kind, {
				dialogMs,
				scope: outcome.kind === "grant-session" ? "session" : outcome.scope,
				root: outcome.kind === "save-root" ? outcome.root : suggestedRoot,
			}));
			const root = outcome.kind === "save-root"
				? validateReadRootSave(outcome.root, requestPath, ctx.cwd)
				: suggestedRoot;
			if (!root) {
				throw new Error("guard: no eligible read root available for grant");
			}
			if (outcome.kind === "grant-session") {
				transition({ ...state! }, config!, ctx, {
					epoch,
					beforeCommit: () => {
						if (configSignature(loadConfig(ctx.cwd)) !== prePromptSignature) {
							throw promptRefusal("expired", "guard: config changed while waiting; nothing saved or executed", () => base("guard: config changed while waiting; nothing saved or executed"));
						}
						validateReadGrant(root, ctx.cwd);
						sessionReadRoots = [...new Set([...sessionReadRoots, root])];
						return config!;
					},
				});
				return undefined;
			}
			const diskConfig = loadConfig(ctx.cwd);
			const target = { ...diskConfig, readRoots: [...new Set([...diskConfig.readRoots, root])] };
			commitConfigUpdate({
				epoch,
				ctx,
				targetConfig: target,
				expectedSignature: prePromptSignature,
				expiredMessage: "guard: config changed while waiting; nothing saved or executed",
				expiredBase: () => base("guard: config changed while waiting; nothing saved or executed"),
				onLocked: (tx) => {
					validateReadRootSave(root, requestPath, ctx.cwd);
					addToConfigScopeInTransaction(tx, outcome.scope, { readRoots: [root] }, { cwd: ctx.cwd });
				},
			});
			return undefined;
		}
	}

	async function enforceLocalWrite(
		toolName: string,
		mapping: ReturnType<typeof mappedCall>,
		ctx: ExtensionContext,
		initialDecision: Decision,
		toolCallId: string,
		nested: boolean,
	): Promise<{ block: true; reason: string } | undefined> {
		let reevaluations = 0;
		for (;;) {
			const decision = reevaluations === 0 ? initialDecision : reevaluatedDecision(mapping.call, ctx, nested);
			const base = (reasonText: string): PromptRecordBase => recordBaseFor(toolName, mapping, reasonText, promptActionFor(decision.action), null, nested, toolCallId);
			assertSessionOperational();
			const epoch = policyEpoch;
			const cwd = sessionCwd!;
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
			if (mapped.kind !== "local-write") return undefined;
			const targetPath = mapped.path ?? "";
			const workspaceScope = resolveWorkspaceScope(ctx.cwd);
			const canSessionDirGrant = targetPath.trim() !== ""
				&& decision.reason.startsWith("write in non-git directory")
				&& workspaceScope !== null
				&& pathWithinScope(workspaceScope, targetPath, ctx.cwd);
			const burstKey = formatBurstKey(toolName, [targetPath], decision.reason);
			const lease = await runPromptLease(ctx, epoch, cwd, undefined, "guard: approval expired; nothing saved or executed", async (dialogSignal, burst) => {
				const displayedQueued = burst.matchingCount();
				const res = await runWriteEditPrompt({
					io: promptIO(ctx),
					signal: dialogSignal,
					toolName,
					path: targetPath,
					decision,
					queuedCount: displayedQueued,
					canSessionDirGrant,
				});
				if (res.kind === "allow-burst") {
					dialogSignal.throwIfAborted();
					assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired; nothing saved or executed");
					burst.resolveMatchingQueued({ kind: "allow-burst" as const }, displayedQueued);
				}
				return res;
			}, burstKey);
			if (lease === null) {
				assertReevaluationWithinLimit(++reevaluations, () => base(REEVALUATION_LIMIT_REASON));
				continue;
			}
			const { outcome, dialogMs } = lease;
			if (outcome.kind === "allow-burst") {
				refreshConfigFromReloader(ctx);
				assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired; nothing saved or executed");
				const freshDecision = withCodemodeOrigin(decisionForCall(mapped, policyFor(ctx), null), nested);
				if (freshDecision.action === "deny") {
					recordPrompt(ctx, () => buildPromptRecord(base(freshDecision.reason), freshDecision.nonInteractive ? "headless-deny" : "deny", { dialogMs }));
					return { block: true, reason: `guard: ${freshDecision.reason}` };
				}
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "allow-once", { dialogMs }));
				return undefined;
			}
			if (outcome.kind === "allow-once") {
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "allow-once", { dialogMs }));
				return undefined;
			}
			if (outcome.kind === "session-dir-allow") {
				const scope = resolveWorkspaceScope(ctx.cwd);
				if (!scope) throw promptRefusal("error", "guard: the workspace identity could not be resolved; nothing granted or executed", () => base(decision.reason));
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "session-allow", { dialogMs, scope: "session" }));
				transition({ ...state! }, config!, ctx, {
					epoch,
					beforeCommit: () => {
						sessionGrants.addDirWrite(scope);
						return config!;
					},
				});
				notify(ctx, `guard: directory write granted for this session (${scope.workspace}; memory only, nothing was written to the config)`);
				const freshDecision = decisionForCall(mapped, policyFor(ctx), null);
				if (freshDecision.action === "allow") return undefined;
				return { block: true, reason: `guard: ${freshDecision.reason}` };
			}
			recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "deny-once", { dialogMs }));
			deliverSteering(outcome.kind === "deny-once" ? outcome.steering : undefined, undefined, epoch, cwd);
			return { block: true, reason: "guard: write/edit denied" };
		}
	}

	async function enforceRemoteRule(
		toolName: string,
		input: Record<string, unknown>,
		mapping: ReturnType<typeof mappedCall>,
		ctx: ExtensionContext,
		initialDecision: Decision,
		toolCallId: string,
		nested: boolean,
	): Promise<{ block: true; reason: string } | undefined> {
		let reevaluations = 0;
		for (;;) {
			const decision = reevaluations === 0 ? initialDecision : reevaluatedDecision(mapping.call, ctx, nested);
			const base = (reasonText: string): PromptRecordBase => recordBaseFor(toolName, mapping, reasonText, promptActionFor(decision.action), null, nested, toolCallId);
			assertSessionOperational();
			const epoch = policyEpoch;
			const cwd = sessionCwd!;
			if (decision.action === "deny") {
				const reasonText = `guard: ${decision.reason}`;
				recordPrompt(ctx, () => buildPromptRecord(base(reasonText), decision.nonInteractive ? "headless-deny" : "deny"));
				return { block: true, reason: reasonText };
			}
			if (decision.action === "allow") return undefined;
			if (!ctx.hasUI) {
				const reasonText = `guard: headless ${toolName} prompts deny`;
				recordPrompt(ctx, () => buildPromptRecord(base(reasonText), "headless-deny"));
				return { block: true, reason: reasonText };
			}
			const call = mapping.call;
			if (call.kind !== "web-fetch" && call.kind !== "remote-read" && call.kind !== "remote-write") return undefined;
			const spec = call.kind === "web-fetch"
				? {
					allowPrefill: webFetchAllowPrefill(call.url) ?? undefined,
					denyPrefill: webFetchDenyPrefill(call.url),
					validate: (candidate: PolicyState, intent: "allow" | "deny", rules: readonly string[]) => validateWebFetchSave(call, candidate, intent, rules),
					parseRules: parseWebFetchRuleLines,
					toolLabel: "web_fetch",
					targetLabel: "URL",
					targetValue: call.url,
				}
				: (() => {
					const prefill = mcpPrefillRule(toolName, input);
					return {
						allowPrefill: prefill,
						denyPrefill: prefill,
						validate: (candidate: PolicyState, intent: "allow" | "deny", rules: readonly string[]) => validateMcpSave(call, candidate, intent, rules),
						parseRules: parseMcpRuleLines,
						toolLabel: toolName,
						targetLabel: "Tool",
						targetValue: classificationName(toolName, input),
					};
				})();
			const currentPolicy = policyFor(ctx);
			const isRemoteWrite = call.kind === "remote-write";
			const allowPrefillValid = Boolean(spec.allowPrefill) && spec.validate(currentPolicy, "allow", [spec.allowPrefill!]).ok;
			const canSaveAllow = !isRemoteWrite && decision.provenance !== "explicit-ask" && allowPrefillValid;
			const canSaveDeny = !isRemoteWrite && spec.validate(currentPolicy, "deny", [spec.denyPrefill]).ok;
			const canSessionAllow = decision.provenance !== "explicit-ask" && allowPrefillValid && resolveWorkspaceScope(ctx.cwd) !== null;
			const prePromptSignature = configSignature(loadConfig(ctx.cwd));
			const burstKey = formatBurstKey(toolName, [spec.targetValue], decision.reason);
			const lease = await runPromptLease(ctx, epoch, cwd, undefined, "guard: approval expired; nothing saved or executed", async (dialogSignal, burst) => {
				const displayedQueued = burst.matchingCount();
				const res = await runRemoteRulePrompt({
					io: promptIO(ctx),
					signal: dialogSignal,
					toolLabel: spec.toolLabel,
					targetLabel: spec.targetLabel,
					targetValue: spec.targetValue,
					decision,
					scopes: ["project", "user"],
					queuedCount: displayedQueued,
					isRemoteWrite,
					canSessionAllow,
					canSaveAllow,
					canSaveDeny,
					allowPrefill: spec.allowPrefill,
					denyPrefill: spec.denyPrefill,
					parseRules: spec.parseRules,
					validateRules: (intent, rules) => spec.validate(policyFor(ctx), intent, rules),
					destination: (scope) => configDestination(ctx, scope),
				});
				if (res.kind === "allow-burst") {
					dialogSignal.throwIfAborted();
					assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired; nothing saved or executed");
					burst.resolveMatchingQueued({ kind: "allow-burst" as const }, displayedQueued);
				}
				return res;
			}, burstKey);
			if (lease === null) {
				assertReevaluationWithinLimit(++reevaluations, () => base(REEVALUATION_LIMIT_REASON));
				continue;
			}
			const { outcome, dialogMs } = lease;
			if (outcome.kind === "allow-burst") {
				refreshConfigFromReloader(ctx);
				assertDialogCurrent(epoch, ctx, cwd, "guard: approval expired; nothing saved or executed");
				const freshDecision = withCodemodeOrigin(decisionForCall(call, policyFor(ctx), null), nested);
				if (freshDecision.action === "deny") {
					recordPrompt(ctx, () => buildPromptRecord(base(freshDecision.reason), freshDecision.nonInteractive ? "headless-deny" : "deny", { dialogMs }));
					return { block: true, reason: `guard: ${freshDecision.reason}` };
				}
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "allow-once", { dialogMs }));
				return undefined;
			}
			if (outcome.kind === "allow-once") {
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "allow-once", { dialogMs }));
				return undefined;
			}
			if (outcome.kind === "session-allow") {
				const scope = resolveWorkspaceScope(ctx.cwd);
				if (!scope) throw promptRefusal("error", "guard: the workspace identity could not be resolved; nothing granted or executed", () => base(decision.reason));
				const remoteKind = call.kind === "web-fetch" ? "web-fetch" : "mcp";
				const diskConfig = loadConfig(ctx.cwd);
				if (configSignature(diskConfig) !== prePromptSignature) {
					throw promptRefusal("expired", "guard: config changed while waiting; nothing granted or executed", () => base(decision.reason));
				}
				transition({ ...state! }, diskConfig, ctx, {
					epoch,
					beforeCommit: () => {
						if (configSignature(loadConfig(ctx.cwd)) !== configSignature(diskConfig)) {
							throw promptRefusal("expired", "guard: config changed while waiting; nothing granted or executed", () => base(decision.reason));
						}
						sessionGrants.addRemoteRules(scope, remoteKind, outcome.rules);
						return diskConfig;
					},
				});
				announceSessionAllow(ctx, scope, outcome.rules.length);
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "session-allow", {
					dialogMs,
					rules: outcome.rules,
					scope: "session",
				}));
				const freshDecision = withCodemodeOrigin(decisionForCall(call, policyFor(ctx), null), nested);
				if (freshDecision.action === "allow") return undefined;
				return { block: true, reason: `guard: ${freshDecision.reason}` };
			}
			if (outcome.kind === "deny-once") {
				recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), "deny-once", { dialogMs }));
				deliverSteering(outcome.steering, undefined, epoch, cwd);
				return { block: true, reason: `guard: ${toolName} denied` };
			}
			const diskConfig = loadConfig(ctx.cwd);
			const latestCheck = spec.validate(policyWithSessionOverlays(ctx, diskConfig), outcome.intent, outcome.rules);
			if (!latestCheck.ok) {
				return blockWithRecord(ctx, () => base(decision.reason), `guard: the reviewed rules no longer ${outcome.intent} this call (${latestCheck.error}); nothing saved or executed`, dialogMs);
			}
			let owningEpoch = epoch;
			try {
				owningEpoch = commitConfigUpdate({
					epoch,
					ctx,
					targetConfig: diskConfig,
					expectedSignature: prePromptSignature,
					expiredMessage: "guard: config changed while waiting; nothing saved or executed",
					expiredBase: () => base(decision.reason),
					onLocked: (tx, fresh) => {
						const freshCheck = spec.validate(policyWithSessionOverlays(ctx, fresh), outcome.intent, outcome.rules);
						if (!freshCheck.ok) {
							throw promptRefusal("refused-rules", `guard: the reviewed rules no longer ${outcome.intent} this call (${freshCheck.error}); nothing saved`, () => base(decision.reason));
						}
						addToConfigScopeInTransaction(tx, outcome.scope, { [outcome.intent]: outcome.rules }, { cwd: ctx.cwd });
					},
				});
			} catch (err) {
				if (err instanceof PromptRefusalError) {
					recordRefusal(ctx, () => base(decision.reason), err);
					return { block: true, reason: err.message };
				}
				return blockWithRecord(ctx, () => base(decision.reason), `guard: save failed; ${toolName} denied: ${String(err)}`, dialogMs);
			}
			announceSave(ctx, outcome.scope, outcome.intent, outcome.rules.length);
			recordPrompt(ctx, () => buildPromptRecord(base(decision.reason), outcome.intent === "allow" ? "save-allow" : "save-deny", {
				dialogMs,
				rules: outcome.rules,
				scope: outcome.scope,
			}));
			if (outcome.intent === "deny") {
				deliverSteering(outcome.steering, undefined, owningEpoch, cwd);
				return { block: true, reason: `guard: ${toolName} denied` };
			}
			if (!isSessionOperational() || policyEpoch !== owningEpoch || sessionCwd !== cwd || ctx.cwd !== cwd) {
				return { block: true, reason: "guard: approval expired after a policy change" };
			}
			const freshDecision = withCodemodeOrigin(decisionForCall(call, policyFor(ctx), null), nested);
			if (freshDecision.action === "allow") return undefined;
			return { block: true, reason: `guard: ${freshDecision.reason}` };
		}
	}

	pi.on("tool_call", async (event, ctx) => {
		const lowerTool = event.toolName.toLowerCase();
		if (!BUILTIN_GUARDED_TOOLS.has(lowerTool) && structuredAdapters.has(event.toolName)) {
			return;
		}
		const enforceShell = lowerTool === "bash" || lowerTool === "powershell" || lowerTool === "pwsh" || lowerTool === "sh" || lowerTool === "zsh";
		const enforceRead = lowerTool === "read";
		const enforceWriteEdit = lowerTool === "write" || lowerTool === "edit";
		const enforceWebFetch = lowerTool === "web_fetch";
		const enforceMcp = isMcpToolName(event.toolName);
		const nested = callIsNested(event.toolCallId, event.parentToolCallId);
		let decided: (() => PromptRecordBase) | null = null;
		try {
			refreshConfigFromReloader(ctx);
			const input = (event.input ?? {}) as Record<string, unknown>;
			const mapped = mappedCall(event.toolName, input);
			const analysis = await analysisFor(mapped.call);
			const policy = policyFor(ctx);
			const decision = decisionForCall(mapped.call, policy, analysis);
			const labeled = withCodemodeOrigin(decision, nested);
			const enforcedWrite = enforceWriteEdit;
			const enforcedRemote = enforceWebFetch || enforceMcp;
			const enforced = enforceShell || enforceRead || enforcedWrite || enforcedRemote;
			const base = (): PromptRecordBase => recordBaseFor(event.toolName, mapped, labeled.reason, promptActionFor(labeled.action), analysis, nested, event.toolCallId);
			decided = base;
			pi.events.emit("guard:decision", { toolName: event.toolName, class: mapped.cls, call: mapped.call, ...labeled, enforcement: enforced, fromCodemode: nested });
			if (debugEnabled) notify(ctx, `[guard ${enforced ? "enforce" : "observe"}] ${event.toolName}: ${labeled.action} (${labeled.reason})`);
			if (enforceShell) return await enforceHostShell(event.toolName, mapped, ctx, analysis, event.toolCallId, nested);
			if (enforceRead) return await enforceLocalRead(event.toolName, mapped, ctx, labeled, event.toolCallId, nested);
			if (enforcedWrite) return await enforceLocalWrite(event.toolName, mapped, ctx, labeled, event.toolCallId, nested);
			if (enforcedRemote) return await enforceRemoteRule(event.toolName, input, mapped, ctx, labeled, event.toolCallId, nested);
		} catch (err) {
			const fallback = (): PromptRecordBase => {
				let cls = "unknown";
				let kind = "unknown";
				try {
					const retry = mappedCall(event.toolName, (event.input ?? {}) as Record<string, unknown>);
					cls = retry.cls;
					kind = retry.call.kind;
				} catch { /* best effort */ }
				return { tool: event.toolName, class: cls, kind, subjects: [], display: "", reason: refusalReason(err), profile: sessionProfile(), fromCodemode: nested, toolCallId: event.toolCallId };
			};
			if (enforceShell || enforceRead || enforceWriteEdit || enforceWebFetch || enforceMcp) {
				recordRefusal(ctx, decided ?? fallback, err);
				return { block: true, reason: `guard: ${event.toolName} authorization failed closed: ${String(err)}` };
			}
		}
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "grep" && event.toolName !== "ffgrep") return;
		try {
			return filterSearchResult(event as unknown as SearchResultEvent, { profile: state?.profile ?? DEFAULT_PROFILE, cwd: ctx.cwd, config: effectiveConfig() });
		} catch {
			return { content: [{ type: "text" as const, text: "Search result suppressed by guard: unable to safely filter masked files." }], details: undefined, isError: true };
		}
	});

	// ── request_read_access tool ─────────────────────────────────────────────
	pi.registerTool({
		name: "request_read_access",
		label: "request_read_access",
		parameters: Type.Object({ path: Type.String({ description: "Absolute path to the file or directory to read" }) }),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		description: "Opens a guard dialog asking the user for read-only access to an absolute host path outside the workspace and configured read roots: a session grant or a persistent read root saved to the guard config. Mutates guard authorization state. Requires an interactive session; non-interactive contexts refuse. Never re-runs anything: no read happens here; re-run the read yourself after a grant.",
		execute: async (id, input, signal, _onUpdate, ctx) => {
			const errorResult = (text: string): AgentToolResult<any> => ({ content: [{ type: "text", text }], details: undefined, isError: true });
			const nested = callIsNested(id);
			assertSessionOperational();
			const requestPath = typeof input.path === "string" ? input.path : "";
			const readBase = (reason: string, action?: PromptAction): PromptRecordBase => recordBaseFor("request_read_access", mappedCall("request_read_access", { path: requestPath }), reason, action, null, nested, id);
			const refuse = (outcome: PromptOutcome, text: string, action?: PromptAction): AgentToolResult<any> => {
				recordPrompt(ctx, () => buildPromptRecord(readBase(text, action), outcome));
				return errorResult(text);
			};
			const refuseError = (error: unknown, text: string, action?: PromptAction): AgentToolResult<any> => {
				recordRefusal(ctx, () => readBase(text, action), error);
				return errorResult(text);
			};
			if (signal?.aborted) return refuse("cancelled", "No read grant: call aborted.");
			if (!isAbsolute(requestPath)) return errorResult("request_read_access requires an absolute path; resolve the path first.");
			let reevaluations = 0;
			for (;;) {
				refreshConfigFromReloader(ctx);
				assertSessionOperational();
				const cwd = sessionCwd!;
				const epoch = policyEpoch;
				const decision = decisionForCall(mappedCall("request_read_access", { path: requestPath }).call, policyFor(ctx), null);
				if (signal?.aborted) return refuse("cancelled", "No read grant: call aborted.");
				if (!isSessionOperational() || policyEpoch !== epoch) return refuse("expired", "No read grant: the guard session changed; nothing was approved or saved.");
				try { assertSessionOperational(); } catch (err) { return refuseError(err, `No read grant: ${err instanceof Error ? err.message : String(err)}`, promptActionFor(decision.action)); }
				if (sessionCwd !== cwd || ctx.cwd !== cwd) return refuse("expired", "No read grant: guard cwd changed; awaiting session replacement.", promptActionFor(decision.action));
				if (decision.action === "deny") return refuse(decision.nonInteractive ? "headless-deny" : "deny", `No read grant: guard denied the request (${withCodemodeOrigin(decision, nested).reason}). No previously run code was replayed.`, "deny");
				if (reevaluations > 0 && decision.action === "allow" && readPathCovered(requestPath, ctx.cwd)) {
					return { content: [{ type: "text", text: `Read access to ${requestPath} is already covered by current workspace/read roots. Nothing was saved; re-run the read yourself.` }], details: undefined };
				}
				if (decision.action === "prompt" && !ctx.hasUI) return refuse("headless-deny", "No read grant: no interactive UI is available to approve read access. Ask the user in an interactive session, or have the user add a covering read root to the guard config.", "prompt");
				const outcome = await requestReadGrant(requestPath, ctx, signal, id, promptActionFor(decision.action));
				if (outcome.kind === "reevaluate") {
					if (++reevaluations > MAX_QUEUED_REEVALUATIONS) return refuse("expired", `No read grant: ${REEVALUATION_LIMIT_DETAIL}; nothing was approved or saved.`, promptActionFor(decision.action));
					continue;
				}
				if (outcome.kind === "granted") {
					const savedTo = outcome.savedTo ? ` Saved to ${outcome.savedTo}.` : "";
					return { content: [{ type: "text", text: `Read-only grant added for ${outcome.root} (${outcome.scope} scope).${savedTo} Nothing was re-run; previously run code was not replayed.` }], details: undefined };
				}
				if (outcome.kind === "denied") {
					const note = customStagesFor(ctx) ? "" : CAPABILITY_LIMITED_NOTE;
					return errorResult(`Read request denied.${note} No read grant was made and no previously run code was replayed.`);
				}
				return errorResult(outcome.diagnostic);
			}
		},
	});

	async function requestReadGrant(requestPath: string, ctx: ExtensionContext, signal: AbortSignal | undefined, toolCallId: string, action?: PromptAction): Promise<GrantOutcome> {
		const nested = callIsNested(toolCallId);
		const requesterName = "request_read_access";
		const base = (reason: string): PromptRecordBase => {
			const mapping = mappedCall(requesterName, { path: requestPath });
			return {
				tool: requesterName, class: mapping.cls, kind: mapping.call.kind, action,
				subjects: [requestPath], display: requestPath,
				reason, profile: sessionProfile(), fromCodemode: nested, toolCallId,
			};
		};
		const refuse = (outcome: PromptOutcome, diagnostic: string): GrantOutcome => {
			recordPrompt(ctx, () => buildPromptRecord(base(diagnostic), outcome));
			return { kind: "refused", diagnostic };
		};
		if (signal?.aborted) return refuse("cancelled", "No read grant: call aborted.");
		if (!ctx.hasUI) {
			return refuse("headless-deny", `No read grant: no interactive UI is available to approve read access to ${requestPath}. Ask the user in an interactive session, or have the user add a covering read root to the guard config.`);
		}
		const epoch = policyEpoch;
		const cwd = sessionCwd!;
		const capabilityNote = !customStagesFor(ctx) ? CAPABILITY_LIMITED_NOTE : "";
		try {
			assertSessionOperational();
			const suggestedRoot = validateReadGrant(readGrantSuggestion(requestPath, ctx.cwd), ctx.cwd);
			const prePromptSignature = configSignature(loadConfig(ctx.cwd));
			const lease = await runPromptLease(ctx, epoch, cwd, signal, "Read grant expired; nothing saved or replayed.", (dialogSignal) => runReadGrantPrompt({
				io: promptIO(ctx),
				signal: dialogSignal,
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
			if (lease === null) return { kind: "reevaluate" };
			const { outcome, dialogMs } = lease;
			if (outcome.kind === "no-grant" || outcome.kind === "allow-once" || outcome.kind === "allow-burst") return refuse("no-grant", `No read grant: the request was not approved.${capabilityNote}`);
			if (outcome.kind === "deny") {
				recordPrompt(ctx, () => buildPromptRecord(base(`Read-only access requested: ${requestPath}`), "deny-once", { dialogMs }));
				deliverSteering(outcome.steering, signal, epoch, cwd);
				return { kind: "denied" };
			}
			recordPrompt(ctx, () => buildPromptRecord(base(`Read-only access requested: ${requestPath}`), outcome.kind, {
				dialogMs,
				scope: outcome.kind === "grant-session" ? "session" : outcome.scope,
				root: outcome.kind === "save-root" ? outcome.root : suggestedRoot,
			}));
			assertSessionOperational();
			const root = outcome.kind === "save-root" ? validateReadRootSave(outcome.root, requestPath, ctx.cwd) : suggestedRoot;
			if (outcome.kind === "grant-session") {
				transition({ ...state! }, config!, ctx, {
					epoch,
					beforeCommit: () => {
						assertCallActive(signal);
						if (configSignature(loadConfig(ctx.cwd)) !== prePromptSignature) {
							throw promptRefusal("expired", "guard: config changed while waiting; nothing saved or replayed", () => base("guard: config changed while waiting; nothing saved or replayed"));
						}
						validateReadGrant(root, ctx.cwd);
						sessionReadRoots = [...new Set([...sessionReadRoots, root])];
						return config!;
					},
				});
				return { kind: "granted", scope: "session", root };
			}
			const diskConfig = loadConfig(ctx.cwd);
			const target = { ...diskConfig, readRoots: [...new Set([...diskConfig.readRoots, root])] };
			commitConfigUpdate({
				epoch,
				ctx,
				targetConfig: target,
				expectedSignature: prePromptSignature,
				signal,
				expiredMessage: "guard: config changed while waiting; nothing saved or replayed",
				expiredBase: () => base("guard: config changed while waiting; nothing saved or replayed"),
				onLocked: (tx) => {
					validateReadRootSave(root, requestPath, ctx.cwd);
					addToConfigScopeInTransaction(tx, outcome.scope, { readRoots: [root] }, { cwd: ctx.cwd });
				},
			});
			return { kind: "granted", scope: outcome.scope, root, savedTo: configDestination(ctx, outcome.scope) };
		} catch (err) {
			const diagnostic = `Read grant refused: ${String(err)}${capabilityNote}`;
			recordRefusal(ctx, () => base(diagnostic), err);
			return { kind: "refused", diagnostic };
		}
	}

	// ── Subagent handshake v3 ────────────────────────────────────────────────
	pi.events.on(EXTENSION_PRESENT_REQUEST, (data: unknown) => {
		if (!isSubagentRequest(data, ["id"])) return;
		pi.events.emit(EXTENSION_PRESENT_ACK, { version: 1, id: data.id as string, ok: true } satisfies SubagentAckBase & { id: string });
	});

	pi.events.on(SUBAGENT_SNAPSHOT_REQUEST, (data: unknown) => {
		const valid = isSubagentRequest(data, ["id", "cwd"]);
		const request = valid ? (data as Record<string, unknown>) : null;
		const refuse = (reason: string) => pi.events.emit(SUBAGENT_SNAPSHOT_ACK, { version: 1, id: ackId(request), ok: false, reason } satisfies SubagentAckBase & { id: string | null });
		if (!valid || !request) { refuse("malformed subagent snapshot request"); return; }
		if (!sessionInitialized || !state || !config) { refuse("guard session state not initialized"); return; }
		if (blockedInheritance) { refuse("guard inheritance is invalid; this session cannot dispatch subagents"); return; }
		if (sessionCwd !== request.cwd) { refuse(`guard is bound to ${sessionCwd}, not ${request.cwd}; reload the session before dispatching`); return; }
		pi.events.emit(SUBAGENT_SNAPSHOT_ACK, { version: 1, id: request.id as string, ok: true, profile: state.profile });
	});

	pi.events.on(CHILD_CONTRACT_REQUEST, (data: unknown) => {
		const request = data as { version?: unknown; nonce?: unknown; profile?: unknown } | null;
		const refuse = (reason: string) => pi.events.emit(CHILD_CONTRACT_ACK, { version: 1, ok: false, reason, nonce: ackNonce(request as Record<string, unknown> | null) } satisfies SubagentAckBase & { nonce: string | null });
		if (!request || request.version !== INHERITANCE_VERSION || ackNonce(request) === null || !isProfile(request.profile)) { refuse("malformed child contract request"); return; }
		if (!inheritedContract) { refuse("guard has no inherited contract; this is not a guard-dispatched subagent"); return; }
		if (inheritedContract.nonce !== request.nonce) { refuse("child contract nonce mismatch"); return; }
		if (inheritedContract.profile !== request.profile) { refuse("child contract profile mismatch"); return; }
		if (!sessionInitialized || !state) { refuse("guard session state not initialized"); return; }
		if (!state.inherited || !("profile" in state.inherited) || state.inherited.profile !== inheritedContract.profile) { refuse("the inherited restriction is not installed"); return; }
		if (state.profile !== inheritedContract.profile && state.profile !== "readonly") { refuse(`current profile ${state.profile} is outside the inherited restriction`); return; }
		pi.events.emit(CHILD_CONTRACT_ACK, { version: 1, ok: true, nonce: request.nonce as string, inherited: inheritedContract.profile, profile: state.profile });
	});

	// ── Commands & shortcuts ─────────────────────────────────────────────────
	interface CommandOwnership {
		signal: AbortSignal | undefined;
		cancelled: Error;
	}
	function assertOwnerLive(ownership: CommandOwnership): void {
		if (ownership.signal?.aborted) throw ownership.cancelled;
	}

	const PROFILE_DANGER_NOTICES: Partial<Record<Profile, string>> = {
		yolo: "guard: yolo allows every non-secret tool call except explicit deny/ask rule matches",
	};

	function profilePickerLabel(profile: Profile, current: Profile): string {
		const base = profile === "yolo" ? "⚠️ yolo (dangerous: host access)" : profile;
		return profile === current ? `${base} (current)` : base;
	}

	function profilePickerOptions(current: Profile, allowed: readonly Profile[]): { labels: string[]; byLabel: Map<string, Profile> } {
		const labels = ["Cancel", ...allowed.map((p) => profilePickerLabel(p, current))];
		const byLabel = new Map<string, Profile>(allowed.map((p) => [profilePickerLabel(p, current), p]));
		return { labels, byLabel };
	}

	function applyProfile(profile: Profile, ctx: ExtensionContext, ownership?: CommandOwnership): void {
		if (!state || !config || !isSessionOperational()) { notify(ctx, "guard: no active session state yet.", "warning"); return; }
		const next = { ...state };
		const result = setProfile(next, profile);
		if (!result.ok) { notify(ctx, result.notice, "warning"); return; }
		const commandGuard = ownership ? { epoch: policyEpoch, check: () => assertOwnerLive(ownership) } : undefined;
		try {
			transition(next, config, ctx, undefined, commandGuard);
			notify(ctx, `Profile: ${profile} (this session only)`);
			const danger = PROFILE_DANGER_NOTICES[profile];
			if (danger) notify(ctx, danger, "warning");
		} catch (err) {
			if (ownership && err === ownership.cancelled) { notify(ctx, ownership.cancelled.message, "warning"); return; }
			notify(ctx, `guard: profile transition failed: ${String(err)}`, "warning");
		}
	}

	async function pickProfile(ctx: ExtensionContext): Promise<void> {
		const current = state?.profile ?? DEFAULT_PROFILE;
		if (!ctx.hasUI || !state || !isSessionOperational()) { notify(ctx, `Profile (this session): ${current}`); return; }
		const allowed = ALL_PROFILES.filter((p) => profileChangeAllowed(state!, p).ok);
		if (allowed.length === 0) { notify(ctx, `Profile (this session): ${current} (no other profile is allowed)`); return; }
		const pickerOptions = profilePickerOptions(current, allowed);
		const epoch = policyEpoch;
		const cwd = sessionCwd!;
		const ownership: CommandOwnership = { signal: ctx.signal, cancelled: new Error("guard: profile selection cancelled; profile unchanged.") };
		let choice: string | undefined;
		try {
			choice = await dialogs.run({ signal: ownership.signal }, async (dialogSignal) => {
				dialogSignal.throwIfAborted();
				assertDialogCurrent(epoch, ctx, cwd, "guard: profile selection expired after a session/policy change.");
				const answer = await admittedDialog(ctx, () => gatedSelect(ctx, "Guard profile (this session):", pickerOptions.labels, dialogSignal));
				dialogSignal.throwIfAborted();
				assertDialogCurrent(epoch, ctx, cwd, "guard: profile selection expired after a session/policy change.");
				return answer;
			});
		} catch (err) {
			notify(ctx, /expired/.test(String(err)) ? "guard: profile selection expired after a session/policy change." : "guard: profile selection cancelled.", "warning");
			return;
		}
		if (epoch !== policyEpoch) { notify(ctx, "guard: profile selection expired after a session/policy change.", "warning"); return; }
		if (!choice || choice === "Cancel") return;
		const profile = pickerOptions.byLabel.get(choice);
		if (profile) {
			if (ownership.signal?.aborted) { notify(ctx, ownership.cancelled.message, "warning"); return; }
			applyProfile(profile, ctx, ownership);
		}
	}

	async function migrate(ctx: ExtensionCommandContext, dry: boolean): Promise<void> {
		const report = computeMigration(homedir(), ctx.cwd);
		notify(ctx, `/guard migrate${dry ? " (dry)" : ""}:\n${report.summary}${!ctx.hasUI && !dry ? "\n(no UI: behaving like dry; re-run in a TUI to write)" : ""}`);
		if (dry || !ctx.hasUI) return;
		assertSessionOperational();
		const diskConfig = loadConfig(ctx.cwd);
		const epoch = policyEpoch;
		const cwd = sessionCwd!;
		const ownership: CommandOwnership = { signal: ctx.signal, cancelled: new Error("guard: migrate cancelled; nothing was written.") };
		let choice: string | undefined;
		try {
			choice = await dialogs.run({ signal: ownership.signal }, async (dialogSignal) => {
				dialogSignal.throwIfAborted();
				assertDialogCurrent(epoch, ctx, cwd, "guard: migration expired; nothing was written.");
				const answer = await admittedDialog(ctx, () => gatedSelect(ctx, "Write migration & normalization changes into guard.json?", ["Write", "Cancel"], dialogSignal));
				dialogSignal.throwIfAborted();
				assertDialogCurrent(epoch, ctx, cwd, "guard: migration expired; nothing was written.");
				return answer;
			});
		} catch (err) {
			notify(ctx, /expired/.test(String(err)) ? "guard: migration expired; nothing was written." : "guard: migrate cancelled; nothing was written.", "warning");
			return;
		}
		if (choice !== "Write") { notify(ctx, "guard: migrate cancelled; nothing was written."); return; }
		if (!isSessionOperational() || epoch !== policyEpoch) { notify(ctx, "guard: migration expired; nothing was written.", "warning"); return; }
		if (!state || !config) { notify(ctx, "guard: no active session; migration not saved.", "warning"); return; }
		if (ownership.signal?.aborted) { notify(ctx, ownership.cancelled.message, "warning"); return; }
		const scopes = (["user", "project"] as const).filter((scope) => report[scope].changes > 0);
		if (!scopes.length) { notify(ctx, "guard: migrate wrote 0 new entries: already merged and normalized; no files changed. Re-running adds nothing (union with dedupe)."); return; }
		if (configSignature(loadConfig(ctx.cwd)) !== configSignature(diskConfig)) { notify(ctx, "guard: migration expired after a config change; nothing was written.", "warning"); return; }
		let added = 0;
		const written: string[] = [];
		try {
			transition({ ...state }, diskConfig, ctx, {
				epoch,
				beforeCommit: () => withGuardConfigTransaction(ctx.cwd, homedir(), (tx) => {
					const current = mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
					if (tx.warnings.length || configSignature(current) !== configSignature(diskConfig)) throw new Error("guard: config changed while waiting; migration not saved");
					const fresh = computeMigration(homedir(), ctx.cwd);
					if (JSON.stringify([fresh.user.nextConfig, fresh.project.nextConfig]) !== JSON.stringify([report.user.nextConfig, report.project.nextConfig])) throw new Error("guard: migration sources changed; preview again before saving");
					for (const scope of scopes) {
						const targetPath = scope === "user" ? userConfigPath() : projectConfigPath(ctx.cwd);
						backupConfigFile(targetPath);
						tx.write(scope, report[scope].nextConfig);
						added += report[scope].changes;
						written.push(`${targetPath} (${report[scope].changes} change(s))`);
					}
					return mergeConfig(tx.user, tx.project, ctx.cwd, homedir());
				}),
			}, { epoch, check: () => assertOwnerLive(ownership) });
			reloader?.sync();
		} catch (err) {
			if (err === ownership.cancelled) { notify(ctx, ownership.cancelled.message, "warning"); return; }
			throw err;
		}
		notify(ctx, `guard: migrate wrote ${added} new entr${added === 1 ? "y" : "ies"}:\n${written.join("\n")}\nRe-running adds nothing (union with dedupe).`);
	}

	function showList(ctx: ExtensionContext): void {
		if (!state || !config) { notify(ctx, "guard: no active session state yet."); return; }
		const cfg = effectiveConfig();
		const inheritedLine = !state.inherited ? null
			: "error" in state.inherited ? `inherited (subagent): INVALID (${state.inherited.error}); guard is blocked`
			: `inherited (subagent): ${state.inherited.profile} (only "${state.inherited.profile}" and "readonly" are allowed)`;
		const shellGrantsList = sessionGrants.listShellRules();
		const exactBashList = sessionGrants.listExactBash();
		const toolGrantsList = sessionGrants.listToolRules();
		const execGrantsList = sessionGrants.listExecRules();
		const remoteGrantsList = sessionGrants.listRemoteRules();
		const dirWriteList = sessionGrants.listDirWrites();
		const formatScope = (scope: SessionGrantScope): string => `${scope.workspace}${scopeContains(scope, ctx.cwd) ? "" : " (dormant)"}`;
		notify(ctx, [
			`profile (this session): ${state.profile}${state.sandbox ? " [sandbox]" : ""}`,
			...(inheritedLine ? [inheritedLine] : []),
			`protected paths (top level): ${[...PROTECTED_TOP_LEVEL, ...cfg.protectedPaths].join(", ")}`,
			`secret mask exceptions: ${cfg.secretMaskExceptions.join(", ") || "(none)"}`,
			`web_fetch allowlist: ${cfg.webFetchAllow.length} pattern(s)`,
			`persistent host-shell rules: ${config.hostBash.deny.length} deny, ${config.hostBash.ask.length} ask, ${config.hostBash.allow.length} allow`,
			`persistent exec rules: ${config.execRules.deny.length} deny, ${config.execRules.ask.length} ask, ${config.execRules.allow.length} allow`,
			`persistent web_fetch rules: ${config.webFetchRules.deny.length} deny, ${config.webFetchRules.ask.length} ask, ${config.webFetchRules.allow.length} allow`,
			`persistent MCP rules: ${config.mcpRules.deny.length} deny, ${config.mcpRules.ask.length} ask, ${config.mcpRules.allow.length} allow`,
			`persistent tool rules: ${config.toolRules.deny.length} deny, ${config.toolRules.ask.length} ask, ${config.toolRules.allow.length} allow`,
			`session host-shell grants (this session only, never written to config): ${shellGrantsList.map((grant) => `${grant.rules.length} allow @ ${formatScope(grant.scope)}`).join("; ") || "(none)"}`,
			...(shellGrantsList.some((grant) => scopeContains(grant.scope, ctx.cwd)) ? [`session rules in force here: ${sessionGrants.shellRulesFor(ctx.cwd).join(", ")}`] : []),
			`session exact-bash grants: ${exactBashList.map((grant) => `${grant.commands.length} command(s) @ ${formatScope(grant.scope)}`).join("; ") || "(none)"}`,
			`session tool grants: ${toolGrantsList.map((grant) => `${grant.rules.length} rule(s) @ ${formatScope(grant.scope)}`).join("; ") || "(none)"}`,
			`session exec grants: ${execGrantsList.map((grant) => `${grant.rules.length} rule(s) @ ${formatScope(grant.scope)}`).join("; ") || "(none)"}`,
			`session remote grants: ${remoteGrantsList.map((grant) => `${grant.rules.length} ${grant.kind} rule(s) @ ${formatScope(grant.scope)}`).join("; ") || "(none)"}`,
			`session dir-write grants: ${dirWriteList.map((grant) => formatScope(grant.scope)).join("; ") || "(none)"}`,
			...(shellAstStatus().available ? [] : [`bash parser: UNAVAILABLE (${shellAstStatus().diagnostic ?? "unknown reason"}); host shell commands fail closed to a prompt`]),
			`read roots: ${cfg.readRoots.join(", ") || "(none)"}`,
			`skill roots: ${cfg.skillReadRoots?.length ? `${cfg.skillReadRoots.length} loaded` : "(none)"}${lastSkillRefreshError !== null ? ` (error: ${lastSkillRefreshError})` : ""}`,
			`write roots: ${cfg.writeRoots.join(", ") || "(none)"}`,
			`debug: ${debugEnabled ? "on" : "off"}`,
		].join("\n"));
	}

	pi.registerCommand("guard", {
		description: "Guard permissions: profiles, policy, and migration (/guard help)",
		getArgumentCompletions: (prefix) => {
			const inheritedProfile = state?.inherited && "profile" in state.inherited ? state.inherited.profile : null;
			const selectable = inheritedProfile
				? ALL_PROFILES.filter((p) => p === inheritedProfile || p === "readonly")
				: ALL_PROFILES;
			const filtered = ["help", "list", "prompts", "reload", "profile", ...selectable.map((p) => `profile ${p}`), "migrate", "migrate dry", "debug on", "debug off"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return filtered.length ? filtered : null;
		},
		handler: async (args, ctx) => {
			const command = args.trim();
			if (!command || command === "profile") { await pickProfile(ctx); return; }
			if (command === "help") {
				notify(ctx, [
					"guard: usage",
					"/guard [profile <name>]  Pick or set the session profile",
					"/guard list              Inspect effective policy",
					"/guard prompts           Summarize prompt records in this session",
					"/guard reload            Reload guard.json",
					"/guard migrate [dry]     Preview before confirming migration & normalization",
					"/guard debug on|off      Live enforcement/observation decisions",
					`Profiles: ${PROFILE_LADDER.join(" -> ")}.`,
					`Cycle shortcut: ${config?.cycleShortcut ?? DEFAULT_CYCLE_SHORTCUT}`,
					"Guard ENFORCES bash, read, write/edit, web_fetch, MCP, and enrolled structured tools; other tools remain observe-only (grep/ffgrep results are secret-filtered).",
					"Approval prompts: Allow once, Allow for this session (memory-only rules for this workspace and its subdirectories, never written to config), and project/user saves. /guard list shows the session records.",
					"Headless prompts deny. Subagent children inherit this session's effective profile at each spawn and cannot leave it except for readonly.",
				].join("\n"));
				return;
			}
			if (command === "list") { showList(ctx); return; }
			if (command === "prompts") {
				const entries = (ctx as unknown as { sessionManager?: { getBranch?: () => readonly unknown[] } }).sessionManager?.getBranch?.() ?? [];
				const records = extractPromptRecords(entries);
				notify(ctx, formatPromptSummary(summarizePromptRecords(records)));
				return;
			}
			if (command === "debug on" || command === "debug off") { debugEnabled = command.endsWith("on"); notify(ctx, `guard: debug ${debugEnabled ? "ON" : "OFF"}; bash, read, write/edit, web_fetch, MCP, and structured tools enforce, others observe.`); return; }
			if (command === "migrate" || command === "migrate dry") { await migrate(ctx, command.endsWith("dry")); return; }
			if (command === "reload") {
				if (!state || !isSessionOperational()) { notify(ctx, "guard: no active session (an invalid inheritance blocks this session); nothing to reload.", "warning"); return; }
				clearWorkspaceRootsCache();
				lastReloadWarningKey = null;
				lastSkillRefreshWarningKey = null;
				reloader = createConfigReloader(ctx.cwd);
				const nextConfig = reloader.get();
				refreshSkillReadRoots(true, ctx);
				transition({ ...state }, nextConfig, ctx);
				for (const warning of (nextConfig as ResolvedGuardConfig & { warnings?: string[] }).warnings ?? []) notify(ctx, warning, "warning");
				warnUnknownStructuredTools(ctx, nextConfig);
				notify(ctx, "guard: config reloaded.");
				return;
			}
			if (command.startsWith("profile ")) {
				const profile = command.slice(8).trim();
				if (isProfile(profile)) applyProfile(profile, ctx);
				else notify(ctx, `Unknown profile "${profile}". Profiles: ${ALL_PROFILES.join(", ")}`, "warning");
				return;
			}
			notify(ctx, `Unknown subcommand "${command}". /guard help shows usage.`, "warning");
		},
	});

	pi.registerShortcut((loadUserConfigRaw().cycleShortcut ?? DEFAULT_CYCLE_SHORTCUT) as Parameters<ExtensionAPI["registerShortcut"]>[0], {
		description: "Cycle guard profile (readonly -> work -> yolo; this session only)",
		handler: (ctx) => {
			if (!state) return;
			applyProfile(nextProfile(state.profile), ctx);
		},
	});
}
