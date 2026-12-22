# Guard v2 Design

Clean-slate redesign of `extensions/guard/` for safety and low-friction automation, pairing Guard with OS-level sandboxes (such as `pi-yolo`) while remaining safe on un-sandboxed hosts.

Status: **Implemented (2026-12-16)**. Supersedes `docs/guard-design.md`.

---

## 1. Motivation and Empirical Baseline

Guard v1 accumulated complexity around a now-retired built-in sandbox (bubblewrap/Gondolin), a 7-profile ladder, owned `bash` execution queues/teardown, an LLM classifier (`auto`), canonical shell-subject hex encoding, and multi-stage rule-editor flows.

An audit of 196 session transcripts (`~/.pi/agent/sessions/**/*.jsonl`, 2026-11-24 to 2026-12-15; 1,608 `guard-prompt-v1`/`v2` records, 689 since 2026-12-08) established where friction actually lives:

- **~95% of interactive prompts are rubber-stamps**: 1,420 allows (`allow-once` 1,231, `switch-profile` 151, `save-allow` 35, `session-allow` 3) vs. 42 `deny-once` (2.9%). Since 2026-12-08: 591 allows vs. 29 `deny-once`, and 0 `session-allow`.
- **`auto` (LLM classifier) is unused**: 5 records total (0.3%), 0 since 2026-12-08.
- **Top recent prompt drivers (post-2026-12-08, 689 records)**:
  1. Reversible local work: `write`/`edit` in `default` (105, almost all immediately switching to `allow-edits`), plus local `git_write` `stage`/`commit` (~93).
  2. Out-of-cwd siblings: 72 out-of-root writes and 35 out-of-root reads (worktrees and sibling repos).
  3. Shell friction (213 `bash` + 53 `host_bash`): test/build runners (`env -u`, `node --test`, `pytest`), heredocs (19 recent / 106 total), loops/blocks (16 / 96), and command substitution (`eval "$(scripts/dev/setup-build-cache.sh --tests)"`, 12+).
  4. Config-drift errors: `guard config changed; reload before authorizing structured calls` fired 54 times in one week.
- **User denials are predominantly steering, not security**: sampled `deny-once` records redirect tool/command choice (`uv run`, `pup traces`, `git config`), not malicious actions.

---

## 2. Design Principles

1. **Gate irreversibility and blast radius, not routine local work.** Inside a git repository (or OS sandbox), local file edits and local git commits are reversible; remote writes, destructive deletes, secret access, and out-of-root mutations are not.
2. **Sandbox-aware hybrid.** Guard is a policy gate, not a containment boundary. When an OS sandbox is explicitly signaled, relax local containment friction while keeping hard gates on secrets, protected paths, and remote writes. When running solo, enforce full local containment.
3. **One uniform effect table, zero observe-only gaps.** Every tool (built-in, structured, MCP, `bash`, `exec`) projects to typed effects governed by one policy table.
4. **1-keypress prompts and burst coalescing.** Common decisions should never require a multi-stage text editor, and parallel/codemode bursts of identical calls should prompt once.
5. **Delete before adding.** Drop owned `bash` execution queues, the LLM classifier, legacy config dialects, and canonical marker encoding.

---

## 3. Profiles and Sandbox Detection

### Profiles

Three session-only profiles (down from seven); every session starts in `work` unless constrained by `PI_GUARD_INHERIT`:

| Profile | Cycle (`ctrl+alt+g`) | Footer | Intent |
|---|---|---|---|
| `readonly` | yes | `readonly` | Research and review: reads in roots and AST-proven read-only `bash`; all writes and remote writes denied. |
| `work` *(default)* | yes | `work` (`work [sandbox]`) | Daily coding: reversible in-repo work is silent; destructive, out-of-root, protected, unknown `bash`, and remote writes prompt. |
| `yolo` | yes | `yolo` (`yolo [sandbox]`) | Unattended runs: explicit `deny`/`ask` rules and `secret-read` masks still enforce; everything else runs. |

Cycle order: `readonly` -> `work` -> `yolo` -> `readonly`.

Removed profiles: `default` / `allow-edits` split, `auto` (LLM classifier), `trusted`, and `unrestricted`.

### Sandbox-Aware Hybrid Mode

- **Detection**: explicit launcher environment marker only (`PI_GUARD_SANDBOX=1` or `PI_YOLO=1`). No heuristic filesystem probing (such as `/.dockerenv`).
- **Effect of `[sandbox]`**:
  - Local filesystem writes (`write-reversible` and in-root non-protected `write-destructive`) and non-git-repo writes auto-allow in `work`.
  - Non-remote `bash` calls auto-allow in `work` (still checked against `deny`/`ask` rules and secret-mask file arguments).
  - **Unchanged (strict even in `[sandbox]`)**: `secret-read` hard deny, protected-path writes (`.git/hooks`, `.env`, etc.), `remote-write` prompts, and explicit `deny`/`ask` rules.
  - `readonly` remains strictly read-only even inside a sandbox.

---

## 4. Uniform 6-Effect Policy Model

Every tool call projects to one or more typed effects. Multi-effect calls aggregate as `deny > prompt > allow`.

### Effect Taxonomy

1. **`read`** — reading local files/directories (`read`, `fs_list`, `git_read`, `grep`/`ffgrep`/`fffind`, `bash` read-only file args).
2. **`secret-read`** — reading any path matching secret-mask patterns minus `secretMaskExceptions` (`.env`, `*.pem`, `*.key`, `~/.ssh/*`, `~/.aws/*`, etc.).
3. **`write-reversible`** — non-protected local writes inside a git repo:
   - `write`, `edit`
   - `fs_manage`: `mkdir`, `copy`, `move` (non-overwrite / within roots), `ln`
   - `git_write`: `stage`, `commit` (non-amend), `switch`, `branch` (`create`/`rename`), `stash` (`push`/`pop`/`apply`), `fetch`, `pull` (non-rebase)
4. **`write-destructive`** — local writes that discard state, cross boundaries, or touch protected paths:
   - `fs_manage`: `remove`, `chmod`
   - `git_write`: `commit --amend`, `pull --rebase`, `stash drop`, `branch` (`delete`, normal or force), `rebase`, `restore`, `rm`, `worktree_add`, `worktree_remove`
   - Any write to a protected path (`.git/hooks`, `.env`, etc.)
   - Any write outside workspace roots and `writeRoots`
   - Any write inside a non-git directory when running solo
5. **`remote-read`** — read-only remote calls (`web_search`, `gh_read`, `gitlab_read`, `jira_read`, MCP tools with `readOnlyHint: true`, allowlisted `web_fetch`). Unallowlisted `web_fetch` (exfil-capable) prompts in `readonly`/`work`.
6. **`remote-write`** — external state mutations (`git_write` `push` / `push-force-with-lease`, `gh_write`, `jira_update`, unannotated or non-readonly MCP tools).

### Decision Matrix

Explicit rules always run first: `deny > ask > allow` (except `secret-read`, which is a hard deny unless listed in `secretMaskExceptions`, and `readonly`, where `allow` rules never authorize writes or non-read-only shell calls).

| Effect | `readonly` | `work` (solo) | `work [sandbox]` | `yolo` |
|---|---|---|---|---|
| `read` (in roots) | allow | allow | allow | allow |
| `read` (out of roots) | prompt | prompt | prompt | allow |
| `secret-read` | **deny** | **deny** | **deny** | **deny** |
| `write-reversible` (in git repo, in roots) | deny | **allow** | **allow** | allow |
| `write-reversible` (non-git dir, in roots) | deny | prompt | **allow** | allow |
| `write-destructive` (non-protected, in roots) | deny | prompt | allow | allow |
| `write-destructive` (protected path) | deny | prompt | prompt | allow |
| `write-destructive` (out of roots) | deny | prompt | prompt | allow |
| `remote-read` | allow | allow | allow | allow |
| `web_fetch` (unallowlisted) | prompt | prompt | prompt | allow |
| `remote-write` | deny | prompt | prompt | allow |
| `bash` (AST read-only tier) | allow | allow | allow | allow |
| `bash` (other, no secret args) | deny | rules -> prompt | rules -> allow | rules -> allow |
| `exec` | deny | rules -> prompt | rules -> allow | rules -> allow |

### Workspace Roots and Sibling Git Worktrees

- Workspace roots = `[cwd]` plus, when `cwd` is inside a git repository, all worktree paths sharing the same git common directory (`git worktree list` / reading `.git` commondir without spawning if trivial, cached per `cwd`).
- Configured `readRoots` and `writeRoots` extend read and write containment as today.
- Loaded Pi skill directories (derived at runtime from `pi.getCommands()` entries with `source === "skill"`, resolved both lexically and via `realpathSync`, with `EACCES`/`EPERM` during alias resolution falling back to the path as written) are auto-allowed for reads across read tools and read-only `bash` without being added to `readRoots` or `guard:profile`, while `secretMasks`, explicit `deny`/`ask` rules, and `.pi/agent` interactive read-grant exclusions remain unchanged. Refresh failures appear on the `skill roots:` line in `/guard list` and emit a warning notification once per distinct error.
- `request_read_access` remains available for explicit session/persistent read grants outside roots, classified as `meta` so it never double-prompts.

### Non-Git Directory Handling

- Guard probes upward from `cwd` (fs-only `.git` check, matching existing `findGitRoot`) to determine git-reversibility.
- Solo in a non-git directory: `write-reversible` downgrades to `prompt` (with `Allow writes in this dir for session` available in one keypress).
- Inside `[sandbox]`: writes in non-git directories auto-allow.

### Secret-Mask Enforcement (All Profiles)

- `read`: blocked in `tool_call` on masked paths in `readonly`, `work`, and `yolo`.
- `grep` / `ffgrep`: `filter.ts` continues stripping masked-file matches in `tool_result` (fail-closed on unrecognized format) in all profiles.
- `fs_list` / `fs_manage`: `safety.ts` enforces synchronous `realpath` + secret-mask checks.
- `bash`: AST argument inspection vetoes masked-path file arguments across all profiles.
- Opt-out: explicit `secretMaskExceptions` in user or project `guard.json` (e.g. `".env.example"`).

---

## 5. Tools and Bash

### Drop Owned `bash` Registration

- Guard no longer calls `createBashTool()` or registers `bash`.
- Pi's built-in `bash` runs directly; Guard enforces decisions in `pi.on("tool_call", ...)`.
- **Deleted**: `extensions/guard/runtime.ts` (execution queue, epochs, process teardown), `extensions/guard/tools/shell.ts` (custom `BashOperations`, Windows Git Bash discovery), and `extensions/guard/tools/shell-render.ts`.
- **Tradeoff accepted**: tightening a profile mid-command no longer kills an already-running `bash` child process; policy applies to every subsequent tool call.
- Routing guidelines (preferring `exec`, `fs_*`, `git_*`, `gh_*`, `read`/`ffgrep`/`fffind`) are injected via `before_agent_start` in the `guard_guidelines` section alongside `guard_state`.

### Simplified AST Bash Evaluation

Keep `@questi0nm4rk/shell-ast` and `policy/bashtier.ts` for:
1. Compound splitting (`&&`, `||`, `;`, `|`) so `git status && rm -rf /` is evaluated per step.
2. Read-only tier verification (required by `readonly` and silent read-only pipes in `work`).
3. Structured redirect detection (`>` outside `writeRoots` requires an explicit redirect-aware rule or prompt).
4. Secret-mask file argument veto.

**Deleted**: `policy/shell-subject.ts` (`@guard:exp:` hex marker encoding), `policy/shell-rule-prefill.ts`, and dual raw/canonical rule matching. Persistent `bash(...)` rules match normalized per-step command text; calls with incomplete AST projections (heredocs, loops, command substitution, active `$VAR` expansion) remain ineligible for persistent glob allow rules and are instead handled by **byte-exact session grants** (Section 6).

### New Argv-Only `exec` Tool

Add a dedicated `exec` tool (enrolled in `STRUCTURED_ADAPTERS`) to handle high-frequency test, build, lint, and script runs without shell parsing, pipes, or `cd &&`:

- **Parameters**:
  - `command: string` — executable name or path (no shell interpolation).
  - `args?: string[]` — literal argv array.
  - `cwd?: string` — working directory (checked against workspace roots / `writeRoots`).
  - `unsetEnv?: string[]` — env vars to strip (eliminates `env -u PI_GUARD_INHERIT ...`, which appeared 147 times in the audit).
  - `headLines?: number`, `tailLines?: number`, `grep?: string` — built-in output filtering (eliminates `| head`, `| tail`, `| grep`).
  - `timeout?: number` — optional execution timeout.
- **Hard escape-hatch rejection** (refused before authorization with guidance to use `bash`):
  - Shells: `bash`, `sh`, `zsh`, `dash`, `fish`, `ksh`, `csh`, `tcsh`, `pwsh`, `powershell`, `cmd`, `cmd.exe`.
  - Wrapper/eval commands: `env`, `eval`, `exec`, `xargs`, `nohup`.
  - Inline-code flags on interpreters: `node`/`bun`/`deno` with `-e`/`--eval`/`-p`/`--print`; `python`/`python3`/`py` with `-c` (`python -m` is allowed); `ruby`/`perl` with `-e`; `php` with `-r`.
- **Rule subject**: `exec(<command> <args joined>)` (e.g. `exec(node --test *)`, `exec(npx tsc --noEmit)`, `exec(dotnet test *)`).
- **TUI rendering**: custom `renderCall` and `compact-tool-view` gist support.

### Structured Tool Enrollment

Retain `executeStructured` (`extensions/guard/policy/structured.ts`) and the `globalThis` `WeakMap` authorization registry so `fs_list`, `fs_manage`, `git_read`, `git_write`, `gh_write`, and `exec` keep input-snapshot binding and Guard-absent passthrough. Each adapter's effects map directly into the 6-effect taxonomy (`write-reversible` vs `write-destructive` vs `read` vs `remote-write`).

---

## 6. Dialogs, Grants, and Burst Coalescing

### 1-Keypress Approval Menu

Keep the hideable bottom overlay (`ask-overlay.ts`), `DialogGate` serialization (`dialogs.ts`), OSC 7501 `blockedKind: "permission"` + `herdr:blocked`, and optional steering on explicit denial.

Simplify the action menu to direct choices, with rule-creating actions opening the editor directly and applying on valid submit (Esc or empty submission returns to the menu):
1. `Allow once`
2. `Allow all N queued` *(shown only when `DialogGate` holds N > 1 matching pending requests)*
3. `Allow for this session` *(in-memory grant; available for structured tools, `exec`, `bash` steps, and byte-exact expansion/heredoc/loop `bash` calls)*
4. `Save allow (project)` *(opens rule editor and writes to `.pi/guard.local.json`, when rule-eligible)*
5. `Save allow (user)` *(opens rule editor and writes to `~/.pi/agent/guard.json`, when rule-eligible)*
6. `Save deny (project)` *(opens step picker/rule editor and writes deny rule to `.pi/guard.local.json`)*
7. `Save deny (user)` *(opens step picker/rule editor and writes deny rule to `~/.pi/agent/guard.json`)*
8. `Deny (steer)`

- Remote-write prompts offer `Allow once`, `Allow all N queued` (when applicable), `Allow for this session` (scoped to exact tool + repo/target), and `Deny (steer)` — no 1-click persistent save (persistent `remote-write` allow rules can still be added manually to `guard.json`).
- Non-interactive contexts (`!ctx.hasUI`, subagent children) deny prompts immediately as `headless-deny`.

### Session Grants

Held in memory only (cleared on fresh session start, never persisted, never inherited by subagent children, preserved across compaction/tree/reload):
- **Structured & `exec` grants**: exact or tool-action subject (e.g. `git_write(push:/repo:origin:feat)`, `exec(node --test *)`).
- **Byte-exact `bash` grants**: keyed on the exact command string for calls that cannot become glob rules (heredocs, loops, command substitution like `eval "$(scripts/dev/setup-build-cache.sh --tests)"`). Consulted after `deny`/`ask` rules and secret-mask checks.
- **Directory write grants**: for solo non-git directories (`write`/`edit`/`fs_manage` under `<dir>`).

### Burst Coalescing in `DialogGate`

When parallel tool calls (e.g. a `codemode` fan-out) enqueue multiple prompts:
- `DialogGate` inspects pending entries with identical `(tool, normalized subjects, reason)`.
- If count N > 1, the active dialog includes `Allow all N queued` (and `Deny all N queued` if desired, or single deny).
- Choosing `Allow all N queued` resolves those queued entries with `allow-once` after each entry revalidates its own policy/config state, and writes one `guard-prompt-v2` record per call so audit telemetry stays complete.

### Queued Prompt Re-evaluation

When a policy transition occurs (rule save, session grant, profile switch, `/guard reload`, or config auto-reload), prompts still queued in `DialogGate` have never been displayed:
- `transition(...)` calls `dialogs.invalidate(..., { reevaluateQueued: true })`, rejecting still-queued entries with `DialogReevaluateError` (a subclass of `DialogCancelledError`). Open dialogs, session replacement, shutdown, cwd change, and caller aborts still cancel hard with a plain `DialogCancelledError`.
- On `DialogReevaluateError`, the enforcement loop reloads config and re-evaluates under the new policy epoch: `allow` runs without prompting, `deny` blocks with the new deny reason, and `prompt` opens a fresh dialog under the new epoch.
- A per-call cap (`MAX_QUEUED_REEVALUATIONS`) fails closed with `guard: approval expired after repeated policy changes` so a stream of transitions cannot starve a call indefinitely. A failed `transition(...)` (for example a stale epoch or rejected `beforeCommit` check) has already invalidated queued entries; they re-evaluate under the unchanged policy and consume one retry.
- Internal queued re-evaluations do not write an `expired` `guard-prompt-v2` record; only a final outcome (including hitting the cap) is recorded, and an auto-allow writes no record.
- `request_read_access` returns a non-error "already covered" result on a re-evaluation pass only when the path is actually covered by current workspace or effective `readRoots`; the initial pass always opens the dialog even if the decision is `allow`.

---

## 7. Configuration and Auto-Reload

### Clean `guard.json` v2 Schema

User config: `~/.pi/agent/guard.json` (`userConfigPath` currently uses `homedir()`; respecting `getAgentDir()` / `PI_CODING_AGENT_DIR` is tracked in `TODO.md`).
Project config: `<cwd>/.pi/guard.local.json`.

```jsonc
{
  "version": 2,
  "cycleShortcut": "ctrl+alt+g",
  "allow": [
    "exec(npx tsc *)",
    "exec(node --test *)",
    "bash(npm run *)",
    "web_fetch(https://docs.github.com/*)",
    "mcp__datadog_google_workspace__*"
  ],
  "ask": [
    "bash(rm *)"
  ],
  "deny": [
    "bash(git push --force *)"
  ],
  "readRoots": ["~/source"],
  "writeRoots": [],
  "protectedPaths": [],
  "secretMasks": [],
  "secretMaskExceptions": [".env.example"]
}
```

- **Removed keys**: `hostBash`, `webFetchAllow`, `toolRules`, `model`, `classifier`, `classifierEnvironment`, `classifierAllow`, `classifierSoftDeny`, `classifierHardDeny`, and legacy prefixes (`HostBash(...)`, `Pwsh(...)`, `WebFetch(...)`, `Mcp(...)`).
- **Merge semantics**: `cycleShortcut` project-wins; all arrays unioned with deduplication; `deny > ask > allow` applied at decision time.
- **One-time migration**: `/guard migrate` converts v1 `guard.json` / `.pi/guard.local.json` to v2 (rewriting `HostBash(...)` -> `bash(...)`, `webFetchAllow` -> `web_fetch(...)`, dropping classifier keys, backing up the old file).

### Auto-Reload on Change

- Guard tracks `(mtimeMs, size, sha256)` for user and project config files.
- On every tool call (or via lightweight stat check before authorization), if either file changed on disk, Guard reloads and atomically swaps the in-memory `ResolvedGuardConfig`.
- **Fail-closed only on corruption**: if the changed file has invalid JSON or malformed `deny`/`ask` rules, Guard keeps the previous `deny`/`ask` rules (or fails closed for the affected domain) and emits a single warning toast instead of permanently throwing `guard config changed; reload before authorizing structured calls`.
- Concurrent saves from Guard dialogs still serialize through `withGuardConfigTransaction` + atomic rename.

---

## 8. Subagent Inheritance

Preserve the fail-closed synchronous bus handshake (`extensions/guard/policy/handshake.ts`, `inheritance.ts`, and `extensions/subagent/guard-bootstrap.ts`):

- `INHERITANCE_VERSION` is bumped from `2` to `3` for the 3-profile set (`readonly`, `work`, `yolo`).
- Child sessions initialize in the inherited profile and may only stay in it or tighten to `readonly`.
- Invalid or mismatched `PI_GUARD_INHERIT` still fails closed.
- Session grants and burst-coalescing state are never serialized into `PI_GUARD_INHERIT`.

---

## 9. Prompt Records and Commands

- **Prompt records**: keep `guard-prompt-v2` (`prompt-record.ts`) unchanged in structure so historical audit scripts continue working. Add `/guard prompts` to summarize the current session's prompts, outcomes, and dialog wait times.
- **Commands**:
  - `/guard` — profile picker (`readonly`, `work`, `yolo`)
  - `/guard profile <readonly|work|yolo>` — direct switch
  - `/guard list` — active profile, sandbox status, loaded rules, roots, and active session grants
  - `/guard reload` — force reload config
  - `/guard migrate` — one-time v1 -> v2 config migration
  - `/guard prompts` — session prompt summary

---

## 10. Module Map and Implementation Plan

### Files to Delete (v1 retirement)
- `extensions/guard/runtime.ts`
- `extensions/guard/tools/shell.ts`
- `extensions/guard/tools/shell-render.ts`
- `extensions/guard/policy/classifier.ts`
- `extensions/guard/policy/shell-subject.ts`
- `extensions/guard/policy/shell-rule-prefill.ts`
- `extensions/guard/policy/suggest.ts` *(replaced by tiny 1-keypress rule builder)*

### Files to Keep and Simplify
- `extensions/guard/index.ts` — `tool_call` enforcement for all tools (including Pi's built-in `bash` and `read`), `request_read_access`, `before_agent_start` state/guidelines, `/guard` commands.
- `extensions/guard/dialogs.ts` — add burst coalescing to `DialogGate`.
- `extensions/guard/ask-overlay.ts`, `ask-components.ts`, `prompt-flow.ts` — flat approval menu + direct rule/root editor stages, `blockedKind: "permission"` on fallbacks.
- `extensions/guard/filter.ts`, `prompt-record.ts`, `session-shell-rules.ts` (generalized to `session-grants.ts`).
- `extensions/guard/policy/`: `profiles.ts` (3 profiles), `effects.ts` (new 6-effect classifier/decision table replacing `classes.ts` + `decision.ts` sprawl), `config.ts` (v2 schema + auto-reload), `migrate.ts` (v1 -> v2), `rules.ts`, `shellast.ts`, `bashtier.ts`, `structured.ts`, `paths.ts`, `protected.ts`, `names.ts`, `read-grants.ts`, `inheritance.ts`, `handshake.ts`, `mode-line.ts`.

### New Files
- `extensions/exec/` (`index.ts`, `validate.ts`, `adapters.ts`, `README.md`) — argv-only `exec` tool enrolled in `STRUCTURED_ADAPTERS`, registered in `package.json`, with `compact-tool-view` gist support.
- `tests/exec.test.mts` — escape-hatch rejection, output filtering (`headLines`/`tailLines`/`grep`), `unsetEnv`, `cwd` containment.

### Phased Rollout

1. **Phase 1: Argv-only `exec` tool** — build `extensions/exec/` + `tests/exec.test.mts`, register in `package.json` and `compact-tool-view`.
   - Verify: `npx tsc --noEmit`, `env -u PI_GUARD_INHERIT node --test tests/exec.test.mts`.
2. **Phase 2: Policy core v2** — 3 profiles, `PI_GUARD_SANDBOX` detection, 6-effect table, sibling worktree root resolution, git-reversibility probe, secret-mask hard deny across all profiles, clean `guard.json` v2 + auto-reload + `/guard migrate`.
   - Verify: unit tests for every cell in the 6-effect x 3-profile x (solo/sandbox) matrix, auto-reload corruption handling, and v1->v2 migration.
3. **Phase 3: `tool_call` unification and v1 deletion** — drop owned `bash`/`runtime.ts`/`classifier.ts`/`shell-subject.ts`; enforce built-in `bash`, `read`, `write`/`edit`, `web_fetch`, MCP, and structured tools through one path; update `git_write`/`fs_manage` adapters to emit `write-reversible` vs `write-destructive`.
   - Verify: `env -u PI_GUARD_INHERIT npm run test:guard`.
4. **Phase 4: Dialog UX, session grants, and burst coalescing** — 1-keypress menu + optional editor, structured & byte-exact `bash` session grants, `DialogGate` burst coalescing, `/guard prompts`.
   - Verify: dialog, burst, and prompt-record tests + live-TUI smoke.
5. **Phase 5: Subagent handshake v3 and docs** — bump `INHERITANCE_VERSION = 3`, update `extensions/subagent/` profile mapping and tests, sync `README.md`, `extensions/guard/README.md`, and `TODO.md`.
   - Verify: `npx tsc --noEmit`, `env -u PI_GUARD_INHERIT npm run test:ci`, and post-rollout prompt-audit comparison.
