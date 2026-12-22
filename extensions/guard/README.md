# guard

Policy-based permission system for pi. Guard is a policy gate, not a containment boundary: pair it with an OS-level sandbox such as `pi-yolo`. Guard registers `request_read_access` and enforces Pi's built-in `bash`, `read`, `write`/`edit`, `web_fetch`, MCP tools (`mcp__*` and the `mcp` proxy), and enrolled structured tools (`fs_list`, `fs_manage`, `git_read`, `git_write`, `gh_write`, `exec`) through `tool_call` and `executeStructured`, plus the `grep`/`ffgrep` secret-mask `tool_result` filter (`filter.ts`). See [docs/guard-v2-design.md](../../docs/guard-v2-design.md) for the full design.

## Profiles and sandbox detection

Guard provides three session-only profiles; every session starts in `work` unless constrained by `PI_GUARD_INHERIT` (nothing is persisted across sessions):

| Profile | Cycle (`ctrl+alt+g`) | Footer label | Intent |
|---|---|---|---|
| `readonly` | yes | `readonly` | Reads in roots and AST-proven read-only `bash`; all writes and remote writes denied. |
| `work` *(default)* | yes | `work` (`work [sandbox]`) | Daily coding: reversible in-repo work is silent; destructive, out-of-root, protected, non-git, unknown `bash`, and remote writes prompt. |
| `yolo` | yes | `yolo` (`yolo [sandbox]`) | Unattended runs: explicit `deny`/`ask` rules and `secret-read` masks still enforce; everything else runs. |

Cycle order (`ctrl+alt+g`, configurable via `cycleShortcut`): `readonly -> work -> yolo -> readonly`, with no confirmation on entering `yolo`.

### Sandbox-aware hybrid mode

- **Detection**: explicit launcher environment markers only (`PI_GUARD_SANDBOX=1` or `PI_YOLO=1`). Guard never probes the filesystem heuristically.
- **Effect of `[sandbox]`**: in `work`, local filesystem writes (`write-reversible` and in-root non-protected `write-destructive`), non-git-repo writes, and non-remote `bash`/`exec` calls auto-allow (while still honoring `deny`/`ask` rules and secret-mask checks).
- **Unchanged even in `[sandbox]`**: `secret-read` hard deny, protected-path writes (`.git/hooks`, `.env`, etc.), `remote-write` prompts, out-of-root reads, and explicit `deny`/`ask` rules. `readonly` remains strictly read-only even inside a sandbox.

## Uniform 6-effect policy model

Every tool call projects to one or more typed effects (`extensions/guard/policy/effects.ts`). Multi-effect calls aggregate as `deny > prompt > allow`.

1. **`read`**: reading local files or directories (`read`, `fs_list`, `git_read`, `grep`/`ffgrep`/`fffind`, `bash` read-only file arguments). `session_excerpt` is exempted to its own sessions directory (`~/.pi/agent/sessions` or `$PI_CODING_AGENT_DIR/sessions`) for path containment while still passing secret-mask checks.
2. **`secret-read`**: reading any path matching `secretMasks` patterns minus `secretMaskExceptions` (`.env`, `*.pem`, `*.key`, `~/.ssh/*`, `~/.aws/*`, etc.). **Hard-denied in all profiles, including `yolo`**, unless listed in `secretMaskExceptions`.
3. **`write-reversible`**: non-protected local writes inside a git repository (`write`, `edit`, `fs_manage` `mkdir`/`copy`/`move`/`ln`, and `git_write` `stage`/`commit` (non-amend)/`switch`/`branch` (`create`/`rename`)/`stash` (`push`/`pop`/`apply`)/`fetch`/`pull` (non-rebase)).
4. **`write-destructive`**: local writes that discard state, cross containment boundaries, touch protected paths, or write in a non-git directory when running solo (`fs_manage` `remove`/`chmod`, `git_write` `commit --amend`/`pull --rebase`/`stash drop`/`branch` (`delete`, normal or force)/`rebase`/`restore`/`rm`/`worktree_add`/`worktree_remove`, protected-path writes, out-of-root writes).
5. **`remote-read`**: read-only remote calls (`web_search`, `gh_read`, `gitlab_read`, `jira_read`, MCP tools with `readOnlyHint: true`, allowlisted `web_fetch`). Unallowlisted `web_fetch` (exfil-capable) prompts in `readonly` and `work`.
6. **`remote-write`**: external state mutations (`git_write` `push` / `push-force-with-lease`, `gh_write`, `jira_update`, unannotated or non-readonly MCP tools).

Plus `bash` (evaluated via `@questi0nm4rk/shell-ast`), `exec` (evaluated via `local-exec` structured rules), and `meta` (`request_read_access`, `ask_user_question`, `record_advisor_outcome`, `advisor_config`, `memory_read`, `memory_search`, `memory_status`, `codemode`), which is allowed in every profile while nested calls are gated individually.

### Decision precedence and containment

- Explicit rules run first: `deny > ask > allow`, except `secret-read` (always denied unless in `secretMaskExceptions`) and `readonly` (where `allow` rules never authorize writes or non-read-only shell calls).
- **Workspace roots and sibling git worktrees**: workspace roots include `cwd` plus, when `cwd` is inside a git repository, all sibling worktree paths sharing the same git common directory. `readRoots` and `writeRoots` extend read and write containment.
- **Auto-allowed skill read roots**: directories of loaded Pi skills (from `pi.getCommands()` entries with `source: "skill"`) are automatically allowed for reads (`read`, `fs_list`, `git_read`, `grep`/`ffgrep`/`fffind`, read-only `bash`, and `request_read_access` re-evaluation) separately from `readRoots`, while `secretMasks`, explicit `deny`/`ask` rules, and `.pi/agent` interactive read-grant exclusions still apply. `/guard list` displays them on a separate `skill roots:` line; refresh failures appear on that line and emit a warning notification once per distinct error.
- **Solo non-git prompting**: when running solo in a non-git directory, `write-reversible` downgrades to `prompt` (with an in-memory session directory write grant available).
- **Unconditional secret-mask enforcement**: `read` is blocked in `tool_call`, `grep`/`ffgrep` results are filtered in `tool_result` (`filter.ts`, failing closed on unrecognized formats), `fs_list`/`fs_manage` enforce synchronous `realpath` + secret-mask checks (`safety.ts`), and `bash`/`exec` inspect file arguments across all profiles (including `yolo`).

## Tools, bash evaluation, and structured adapters

### Built-in `bash` and `read` via `tool_call`

Guard does not register its own `bash` tool. Pi's built-in `bash` and `read` run directly and are enforced in `pi.on("tool_call", ...)`:

- **Simplified `@questi0nm4rk/shell-ast` evaluation** (`policy/shellast.ts`, `policy/bashtier.ts`, `policy/bash-eval.ts`):
  - Splits compounds (`&&`, `||`, `;`, `|`) per step and aggregates `deny > prompt > allow`.
  - Verifies the read-only tier on unwrapped `argv` (required by `readonly` and silent read-only commands in `work`).
  - Detects top-level write redirects (`>` outside `writeRoots` requires a redirect-aware rule containing `>` or prompts).
  - Vetoes secret-mask file arguments across all profiles.
  - Persistent `bash(...)` rules match normalized per-step command text. Calls with incomplete AST projections (heredocs, loops, command substitution, active `$VAR` expansion) are ineligible for persistent glob allow rules and are instead handled by **byte-exact session grants**.

### Structured tools and `exec`

`STRUCTURED_ADAPTERS` (`policy/structured.ts`) and `executeStructured` bind each tool's validated input snapshot to its authorization grant via a shared `WeakMap` registry:

- Enrolled tools: `fs_list`, `fs_manage`, `git_read`, `git_write`, `gh_write`, and `exec`.
- `exec` (`extensions/exec/`): argv-only non-shell execution (`local-exec` effect) with `exec(<command> <args>)` rules, `unsetEnv`, `grep`/`headLines`/`tailLines` output filtering, and pre-authorization escape-hatch rejection (shells, wrappers like `env`/`xargs`, and interpreter inline-eval flags like `node -e` / `python -c`; `python -m` is allowed).
- When Guard is not loaded, `executeStructured` passes `grant = null`; once Guard is loaded, missing or invalid authorization fails closed.

### `request_read_access`

Model-callable tool registered by `extensions/guard/index.ts` (classified as `meta` so it never double-prompts). Opens the guard read-grant dialog for an absolute host path outside workspace roots and configured `readRoots`: a memory-only session grant or a persistent `readRoots` entry in `guard.json`. Relative paths and non-interactive contexts are rejected, secret-mask and reserved paths are refused, and the tool never re-runs anything (the caller re-runs the read after approval).

### `grep`/`ffgrep` secret-mask filter

`extensions/guard/filter.ts` hooks `tool_result` for `grep` and `ffgrep` in all profiles: matches from files whose basename matches `secretMasks` (minus `secretMaskExceptions`) are stripped together with their context lines and grouped blocks, an omission count line is appended, and unrecognized output formats or filter errors suppress the entire result (fail-closed).

## Dialogs, grants, and burst coalescing

- **Approval menu** (`prompt-flow.ts`, `ask-overlay.ts`, `ask-components.ts`):
  - `Allow once`
  - `Allow all N queued` (shown when `DialogGate` holds multiple matching pending requests)
  - `Allow for this session` (memory-only grant for structured tools, `exec`, `bash` steps, byte-exact expansion/heredoc/loop `bash` calls, and solo non-git directory writes; rule-based grants open the rule editor directly and apply on valid submit)
  - `Save allow (project)` / `Save allow (user)` (opens the rule editor directly and writes to `.pi/guard.local.json` or `~/.pi/agent/guard.json` on valid submit)
  - `Save deny (project)` / `Save deny (user)` (opens the step picker when available and rule editor directly, writing the deny rule and collecting optional steering on valid submit)
  - `Deny (steer)` (optional steering instruction handed to `sendUserMessage(deliverAs: "steer")`)
  - Pressing Esc or submitting empty text in any rule/root editor or step picker returns to the top-level menu.
  - `remote-write` prompts omit persistent saves (`Allow once`, `Allow all N queued`, `Allow for this session`, and `Deny (steer)` only; persistent `remote-write` allow rules can be added to `guard.json`).
  - Non-interactive contexts (`!ctx.hasUI`, subagent children) deny prompts immediately as `headless-deny`.
- **`DialogGate` burst coalescing** (`dialogs.ts`): serializes all guard dialogs (`approval`, `read_grant`, `profile_picker`, `migrate_confirm`) without blocking independent tool execution. When pending entries share the same `(tool, normalized subjects, reason)`, `Allow all N queued` resolves those queued entries with `allow-once` after each entry revalidates its own policy/config state and writes one `guard-prompt-v2` record per call.
- **Queued prompt re-evaluation** (`dialogs.ts`, `index.ts`): on policy transitions (saves, session grants, profile switches, `/guard reload`, config auto-reload), still-queued prompts that were never displayed reject internally with `DialogReevaluateError` and re-evaluate under the new policy (auto-allowing without a prompt, denying with the new reason, or opening a fresh dialog) up to `MAX_QUEUED_REEVALUATIONS` without writing `expired` prompt records; open dialogs, session replacement, shutdown, cwd change, and caller aborts still fail closed. On a re-evaluation pass, `request_read_access` returns a non-error "already covered" result only when current workspace or effective `readRoots` actually cover the path.
- **Hideable overlay and attention reporting** (`ask-overlay.ts`): full-width bottom overlay via Pi's `ui.custom({ overlay: true, blocked: true })` with `ctrl+]` hide/show toggle, terminal-height paging, OSC 7501 `blockedKind: "permission"` on fallback `select`/`input` calls, and `herdr:blocked` events across the entire dialog span.
- **Memory-only session grants**: `session-grants.ts` stores structured tool, `exec`, `bash` step, byte-exact `bash`, remote, and non-git directory write grants in memory, scoped to the granting workspace and its lexical + realpath descendants (`sessionReadRoots` in `extensions/guard/index.ts` tracks session read-root grants separately). Grants survive compaction, tree navigation, `/guard reload`, and profile switches, go dormant in unrelated workspaces, are never inherited by subagent children, and clear on a fresh session.

## Configuration and auto-reload

User scope: `~/.pi/agent/guard.json` (`homedir()`). Project scope: `<cwd>/.pi/guard.local.json`.

```json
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
  "protectedPaths": [],
  "secretMasks": [],
  "secretMaskExceptions": [".env.example"],
  "readRoots": ["~/source"],
  "writeRoots": []
}
```

- **Merge semantics**: `cycleShortcut` is project-wins; `allow`, `ask`, `deny`, `protectedPaths`, `secretMasks`, `secretMaskExceptions`, `readRoots`, and `writeRoots` union with deduplication; `deny > ask > allow` applies at decision time.
- **Rule syntax**: canonical lowercase tool names (`bash(...)`, `powershell(...)`, `exec(...)`, `web_fetch(...)`, `mcp__*` / `mcp(...)`, and enrolled structured tools such as `git_write(commit:*)`, `fs_manage(mkdir:/repo/*)`). Patterns support exact text, `*`/`?` globs (`*` matches `/`), and `/regex/`.
- **Auto-reload**: Guard tracks `(mtimeMs, size, sha256)` via `lstatSync` (rejecting symlinks and non-regular files) for user and project config files. Changes on disk reload atomically before authorization; corrupt JSON or malformed `deny`/`ask` entries fail closed for the affected domain and warn without breaking unrelated tools. Concurrent dialog saves serialize through `withGuardConfigTransaction` and atomic rename.

## `/guard` subcommands

| Command | Behavior |
|---|---|
| `/guard` | Open the profile picker (`readonly`, `work`, `yolo`) |
| `/guard help` | Print usage summary |
| `/guard list` | Show active profile, sandbox status, loaded rules, roots, protected paths, secret-mask exceptions, active/dormant session grants, and debug state |
| `/guard prompts` | Summarize `guard-prompt-v2` (and legacy `guard-prompt-v1`) records in the current session |
| `/guard reload` | Force reload `guard.json` / `.pi/guard.local.json` and clear cached tool annotations |
| `/guard profile [name]` | Show or set the session profile (`readonly`, `work`, `yolo`) |
| `/guard migrate [dry]` | Convert v1 `guard.json` / `.pi/guard.local.json` or legacy `pi-tool-permissions` configs to v2 |
| `/guard debug on\|off` | Toggle session-only decision notifications |

## Prompt records, events, and system prompt

- **Prompt records** (`prompt-record.ts`): appends `guard-prompt-v2` session entries (readers accept `guard-prompt-v1` too) for interactive prompts and refusals, recording tool, mapped class/kind, pre-dialog decision, outcome, canonical subjects, display text, reason, `dialogMs`, profile, codemode origin, and `toolCallId`.
- **Events**:
  - `guard:profile`: `{ profile, readRoots }` on session start, profile change, and reload.
  - `guard:decision`: `{ toolName, class, call, action, reason, fromCodemode, enforcement }` for every evaluated tool call.
  - `herdr:blocked`: `{ active: true, label: "guard: awaiting user input" }` / `{ active: false }` around admitted dialogs.
- **`before_agent_start`** (`policy/mode-line.ts`): injects `guard_state` (the active profile, sandbox tag, and effective host-shell/write summary) and `guard_guidelines` (routing hints preferring `read`/`ffgrep`/`fffind`/`fs_list`, `fs_manage`, `git_read`/`git_write`, `gh_read`/`gh_write`, and `exec` over raw `bash`, and noting variable-expansion ineligibility in solo `work` mode).

## Subagent inheritance

When `extensions/subagent` dispatches a child, it queries guard over the synchronous bus handshake (`guard:subagent-snapshot-request` / `guard:subagent-snapshot-ack`, plus `guard:extension-present-request` / `ack`) and passes `PI_GUARD_INHERIT` (`INHERITANCE_VERSION = 3`, carrying `{ version, profile, nonce }`) together with a child startup gate (`guard:child-contract-request` / `ack`).

- The child initializes in the inherited profile and may only keep that profile or tighten to `readonly` (surviving `/guard`, `ctrl+alt+g`, reload, and session replacement).
- Invalid, missing-when-required, or duplicate-ack contracts fail closed before any child model or tool execution.
- Session grants and burst-coalescing state are never serialized into `PI_GUARD_INHERIT`.

## Tests

- `npm run test:guard`: runs the Guard v2 policy, migration, mode-line, filter, harness, built-in `bash`/`read`, dialog, effects, overlay, inline, components, explain, save, session-grants, tool-rules, structured-hook, structured-passthrough, prompt-flow, prompt-record, subagent, tool-annotations, shell-fixtures, shellast, and request-access suites (`tests/guard-*.test.mts`, `tests/structured-passthrough.test.mts`, `tests/tool-annotations.test.mts`), together with `tests/fs-tools.test.mts`, `tests/exec.test.mts`, `tests/git-*.test.mts`, `tests/gh-*.test.mts`, and `tests/read-tools-render-call.test.mts`.
