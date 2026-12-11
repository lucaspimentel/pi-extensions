# guard

Policy-based permission system. Guard replaces `pi-tool-permissions` with one
extension that registers a single `bash` tool (a host shell gated by
`bash(...)` rules, the read-only tier, and the profile) and
`request_read_access`, and enforces `write`/`edit`, `web_fetch`, MCP tools
(`mcp__*` and the `mcp` proxy), and the structured adapters. Guard is a policy
gate, not a containment boundary: pair it with an OS-level sandbox such as
`pi-yolo`. The sandbox, the persistent `python`/`node` workers, the
protected-path audit, and the workspace lock were removed on 2026-12-08. See
`docs/guard-design.md` for the design (earlier sandbox sections there are
historical).

**Status:** guard owns the `bash` executor and enforces decisions on it;
non-owned `write`/`edit`, `web_fetch`, and MCP (`mcp__*` / `mcp`) calls are
also enforced (block on deny, approval dialog with rule saving on prompt); every
other tool call stays observe-only (decisions on `guard:decision`, nothing
blocked or prompted), except the grep/ffgrep secret-mask `tool_result` filter
below. Subagent profile inheritance and a load-time presence ping let the
subagent extension tell a disabled guard from an unresponsive one (below).

## Structured-tool rule foundation

Guard has an opt-in adapter and effect authorization path for structured tools.
`STRUCTURED_ADAPTERS` enrolls `fs_list` (`ls:<path>`, `stat:<path>`, `wc:<path>`),
`fs_manage` (`mkdir:<path>`, `move:source:<src>` / `move:destination:<dest>`,
`copy:read:<src>` / `copy:write:<dest>`, `remove:<path>`, `chmod:<path>`,
`ln:read:<target>` / `ln:write:<link>`), `git_read` (`<subcommand>:<cwd>`),
and `git_write` (`<action>:<cwd>`, `branch-force:<cwd>`,
`worktree_remove-force:<cwd>`, plus `push:<cwd>:<remote>:<ref>` /
`push-force-with-lease:<cwd>:<remote>:<ref>` as `remote-write`, and
`worktree_add:target:<path>` / `worktree_remove:target:<path>` /
`worktree_remove-force:target:<path>`), and `gh_write` (`<action>:<repo>#<pr>[:<account>]`,
`pr_create:<repo>:<head>-><base>[:<account>]`, and `run_rerun:<repo>#run-<run_id>[:<account>]`
with lowercase `repo` and `account`, as `remote-write`). Its approval dialog
reads `guard: <tool>: <headline>`, the adapter's summary, then one row per effect
with the kind, the adapter's label, and the path Guard itself checked (shortened
to `./x` for the cwd and `~/x` for home); a remote-write effect adds its exact
subject on a continuation row. At most five rendered rows are shown (a remote
effect costs two) with `... N more effects`, and a save confirmation lists one
rule string (for example `git_write(commit:*)`) per line the same way. Every line is escaped
(control, format/zero-width/bidi, and line-separator characters become visible `\u{1b}` text) and windowed to
300 characters. An adapter supplies its summary and labels as display text only:
the staleness check uses `executionIdentity`, so a cosmetic change can never move
what an approval covers. Top-level structured rules do not change permissions
for `write`, `edit`, or unrelated tools that keep their existing routes. When
Guard is not loaded in the process, `executeStructured` passes `grant = null`
so tools run without Guard-derived safeguards; once Guard is loaded, missing or
invalid authorization fails closed.

All persistent rule entries live in top-level `allow`, `ask`, and `deny` string
arrays in `guard.json` / `.pi/guard.local.json` using canonical lowercase tool
names: `bash(...)`, `powershell(...)`, `web_fetch(...)`, bare `mcp__*` /
`mcp(...)`, and enrolled structured tools (`fs_list`, `fs_manage`, `git_read`,
`git_write`, `gh_write`). Deprecated `hostBash.{allow,ask,deny}`,
`webFetchAllow`, and legacy prefixes (`HostBash(...)`, `Pwsh(...)`,
`WebFetch(...)`, `Mcp(...)`) still merge and execute with a non-blocking load
warning until `/guard migrate` rewrites them; the removed `toolRules` key warns
and fails closed for enrolled tools. Each structured rule is `Tool` (whole tool) or `Tool(pattern)` where
both tool name and subject are case-sensitive: patterns without `*` or `?` match
the exact subject (for example `git_write(commit:/repo)`), patterns with `*` or
`?` use glob matching (`*` also matches `/`, for example `git_write(commit:*)`
or `fs_manage(mkdir:/repo/*)`), and `/regex/` uses a case-sensitive JS regex
(used automatically by exact saves when a subject contains `*`, `?`, newlines,
or leading/trailing `/`). Empty `Tool()`, `bash()`, `powershell()`,
`web_fetch()`, and `mcp()` are rejected and fail closed for their respective
domain; malformed `deny` or `ask` entries set only their domain's invalid flag
(`hostShellRulesInvalid`, `webFetchRulesInvalid`, `mcpRulesInvalid`, or
`toolRulesInvalid`) without disabling unrelated tools, and rules naming an
unknown non-exempt structured tool warn at session start and `/guard reload`. Deny takes precedence over ask,
then allow across both scopes; every effect also passes its independent safety
and containment gates (`research` denies writes, secret masks deny reads,
protected paths and out-of-root `readRoots`/`writeRoots` still gate). Safe
`local-read` effects auto-allow unless a `deny` or `ask` rule matches;
`local-write` and `remote-write` effects require a matching `allow` rule or once
approval, and a matching `allow` rule authorizes them in `default`, `auto`, and
`allow-edits` as well as `trusted`+ whenever those hard safety gates pass.
On capable TUI hosts, interactive Save allow/deny opens a rule editor prefilled
with the call's exact rule strings so you can save them as-is or edit them into
globs before confirming; non-editor hosts (RPC) confirm the exact strings
directly. Saved rules apply to each matching effect independently, including in
future calls. Remote-write effects offer once-only approval in the dialog (no
interactive save), while configured `allow` rules in `guard.json` authorize them
outside `research`.

Path checks and structured rule subjects at the hook are lexical (normalized
absolute paths, not symlink or case aliases, so a `deny` rule on one spelling
does not match an alias). They do not establish physical containment or prevent
symlink replacement and check/use races. Each enrolled tool binds its validated
input snapshot to execution via `executeStructured`, receives the authorized
`PolicyState` grant, and enforces synchronous `realpath` symlink, secret-mask,
and protected-path safeguards before running (when Guard is loaded, `fs_manage`
always refuses protected paths at execution time, even in `yolo`/`unrestricted`,
with the residual interprocess symlink-swap window documented in
`extensions/fs/safety.ts`).

## Tools and enforcement

`runtime.ts` owns the execution queue, the policy epochs, and the transitions;
`tools/` holds the `bash` implementation.

### Tools

| Tool | Implementation |
|---|---|
| `bash` | `createBashTool()` with host `BashOperations` (`tools/shell.ts`): one argv-spawned host shell per call (`bash --noprofile --norc -c`), no persistent shell, network and host credentials available. Every call is gated by policy: `bash(...)` deny and ask rules, then the tightened read-only tier, then redirect-aware allow rules, then the profile cell (see Host-shell precedence). In `research` only a single complete call the read-only tier proves read-only runs, and everything else is denied. |
| `pwsh` | Not registered by guard. Pi's built-in `powershell` tool is opt-in (`defaultTools`) and, when enabled, is classified as a host shell on the pwsh tier (`powershell(...)` rules, no read-only tier). |
| `request_read_access` | Model-callable read-access request (registered by `index.ts`, not an owned executor and never routed through the execution queue). Opens the guard read-grant dialog for an absolute host path outside the workspace and configured read roots: a session grant or a persistent read root saved to the guard config. One guard-internal `decisionFor` self-check runs first (deny refuses with the cause; an allow still opens the dialog, which is the consent surface; classifier failures fail closed), the entry itself rejects relative paths, and non-interactive contexts refuse with an actionable diagnostic. It mutates guard authorization state (persistent saves write guard.json) and never re-runs anything: the caller must re-run the read itself after a grant. |

Registration details:

- **Fixed identity:** `toolClasses` cannot reclassify `bash`
  (`isOwnedExecutor`); overrides for it are ignored. Every other tool keeps
  the step-2 classification and observe-only behavior.
- The `bash` description and prompt snippet state that it runs on the host
  under bash rules and the guard profile. In profiles where `bash`
  prompts (`default`, `allow-edits`), the description also notes that a
  command expanding `$VAR` or `$(...)` is ineligible for allow rules and the
  read-only tier, so it prompts, and advises inlining known literal values.
  The routing guideline sends GitHub and local git reads to the dedicated read
  tools rather than the shell, and a per-request clause names the read tools
  that request can reach.
- Read grants validate real directories, refuse hard-excluded credential
  paths and a reserved-location list kept from the retired sandbox (`/usr`,
  `/tmp`, `/etc`, ...), and refuse roots covered by the workspace.

### Execution queue and transitions

- `bash` calls serialize through one queue; permission dialogs do not hold it
  (other calls proceed; the dialog's call waits). Dialogs themselves serialize
  through the separate guard-owned dialog gate.
- Policy is revalidated after the queue wait and immediately before spawn.
- A tightening transition (moving down the ladder, or a changed HostBash rule
  or validator set) and every privileged persistence preempts the active
  execution, awaits teardown, and only then publishes `guard:profile`. If a
  known process does not finish teardown within the deadline, guarded
  execution is blocked for the rest of the session.

### Dialogs and grants

- All five guard dialogs (execution approval, read grant, `/guard` profile
  picker, `/guard migrate` confirmation) serialize through **one dialog
  gate** owned by the guard factory (`extensions/guard/dialogs.ts`). Pi's TUI
  keeps at most one extension selector alive; the gate guarantees two live
  guard dialog bodies never overlap. The gate is independent of the
  execution queue: dialogs never hold it, and already-authorized executor
  work proceeds while another call awaits a dialog. The fifth dialog is the
  `/guard model` classifier picker (`index.ts`); it shares the same gate,
  spinner hiding, and `herdr:blocked` coverage as the other dialogs.
- Cancellation: aborting the owning operation's signal removes an aborted
  queued request promptly and cancels an open selector through the SDK's
  `{ signal }` option. The gate never aborts a caller-owned controller, holds
  the UI lease until the dialog body actually settles, and rejects answers
  that arrive after cancellation. The profile picker and migrate confirmation
  additionally capture the initiating command operation's `ctx.signal` once
  (a live getter that would return `undefined` or another operation's signal
  if reread) and honour it through the final synchronous commit: cancellation
  after selection prevents profile publication and migration writes, including
  while execution teardown is still pending. Idle commands may have no owning
  signal; teardown, invalidation, and epoch advancement already begun are not
  reversed, and a completed synchronous commit is never rolled back. Expected
  cancellation is a warning notice and a normal return, not an unhandled
  rejection. Scope is guard-local: unrelated extensions
  can still open competing selectors, and in RPC mode the remote client
  decides whether a cancelled dialog's display closes.
- Invalidation: policy transitions, session/tree/cwd
  replacement, and shutdown cancel queued and open dialogs synchronously and
  fail closed. Fresh requests are accepted after the new runtime or policy
  exists; old requests are never retried or replayed. The gate lease covers
  only validation plus the selector interaction, so a successful save, grant,
  or profile choice cannot cancel itself.
- While an admitted dialog awaits input in TUI mode, guard hides the working
  spinner for the **entire interaction** (every stage: selector, editor,
  preview, picker, steering input) and restores it when the dialog settles
  (presentation only: visibility failures are ignored and never change the
  outcome). The same interval emits `herdr:blocked` (see Events). Queued
  requests do not affect spinner visibility.
- In TUI mode each dialog renders as a **hideable overlay**
  (`extensions/guard/ask-overlay.ts`): full-width, anchored to the bottom,
  mounted through Pi's own overlay mode (`ui.custom({ overlay: true,
  overlayOptions, onHandle, blocked })`), so Pi owns the mount, the stacking
  above foreign overlays, and the removal, and hands guard the
  `OverlayHandle`. The adapter keeps a ctrl+] hide/show toggle registered on
  raw terminal input (press-only, active while the overlay is focused or
  hidden, consumed so pi's editor binding never fires, one "prompt hidden"
  notice), so cancelling under a foreign overlay leaves the foreign overlay
  focused and mounted. Long details are
  bounded to the terminal height with page-key access to the overflow at
  any title budget (including a one-line window): PgUp/PgDn on the overlay
  path and on regular-mode hosts, `ctrl+u`/`ctrl+d` for the inline
  editor-slot presentation on a fullscreen host, whose viewport consumes
  plain pageUp/pageDown before any focused component that is not an
  overlay. A terminal too short to show the decision controls disables
  approval with a wrapped warning while keeping Esc; approval eligibility
  is recomputed from the live terminal dimensions on every input, never
  from a previous paint. The bounded title uses public API only: a twin
  selector measures the real rendered controls at each width (wrapped
  option labels and key hints included) and verifies the recomposition of
  the selector's public render
  output; SDK-private fields are never touched. Every setup failure
  propagates the genuine error and leaves no raw listener behind. Hosts
  without `ui.custom`, or with it but without `onTerminalInput` (the raw
  toggle), fall back to the plain signal-aware selector before anything is
  mounted; the editor and picker stages, which have no native equivalent,
  fail closed. Failed or cancelled displays are never retried.
- Every stage mount reports the **blocked program status** (OSC 7501) for as
  long as the dialog waits for input: kind `permission`, message = the dialog
  title's first line (`dialogBlockedStatus` in
  `extensions/guard/ask-overlay.ts`, mirroring Pi's own convention). That
  report is what a terminal or app tracking pane attention reads, Herdr's app
  included. Pi emits it only for a dialog that asks: `blocked` on `ui.custom`,
  honored for both mounts by every Pi release this package supports
  (`^1.7.0`); the native fallbacks get it automatically, and a multi-stage
  dialog can briefly report `working` between two blocked mounts.
- An explicit HostBash/Pwsh **ask-rule match** offers allow once, deny once
  (with optional steering), and supported deny saves; saving cannot override
  the ask, and neither an allow save nor a session grant is offered.
- **Allow for this session** (capable TUI hosts, eligible allow plans only,
  and only when the workspace's canonical identity resolves): the same
  per-step picker, rule editor, validation, and preview as a persistent allow
  save, but the reviewed rules are installed in memory alone and the grant is
  worded as one (the preview's cancelling action reads **Cancel grant**
  instead of **Cancel save**). Nothing is
  written to the config, and the grant is bound to the granting workspace and
  its descendants: it applies there and stays dormant elsewhere in the
  session, so navigating back reactivates it. Grants survive compaction,
  tree navigation, `/guard reload`, and profile changes, are never inherited
  by subagent children, and are discarded by a fresh session or restart.
  Matching rules authorize their steps independently, including outside the
  original sequence. `/guard list` reports each record with its workspace and
  its active/dormant state (there is no revocation command; a fresh session
  is the way to clear them). Cancellation matches a persistent save: picker
  esc or an empty selection returns to the action menu, and editor/preview
  cancellation grants nothing and approves the current call once, while
  abort, staleness, or an unresolvable workspace identity fails closed.
- **Computed profile switch.** A host-shell prompt also offers one
  `Switch to <rung> (this session only)` action per qualifying rung, computed
  per call from the pure host-shell evaluation (the rungs that would allow
  this exact call; never `yolo` or `unrestricted`), appended after the
  save/deny entries. It is a plain menu choice, not a save: no rule is
  written and no steering is collected. It is applied only after the dialog
  lease releases, through the same transition as the profile commands, and the
  call is re-decided against the post-transition policy before it executes (a
  decision that no longer resolves as allow denies). The offer is suppressed
  whenever `profileChangeAllowed` refuses the rung, so a child session never
  sees a rung outside its inherited restriction. With the current cells only
  `trusted` can qualify for a call that currently prompts (`default` and
  `allow-edits` share the `prompt` cell, and `auto`'s `classify` cell is never
  resolved here), so the action reads `Switch to trusted (this session only)`
  today. An unoffered label is rejected, never treated as authority.
- Approval prompts use the pi-tool-permissions prompt format: a friendly
  header ("Allow Bash?", or "Allow Bash subcommand?" for a multi-step
  breakdown), the command, a bracketed
  icon breakdown of each reliably parsed step's decision (✓ allow, ?
  ask/classify, ✗ deny, with a » cursor on each prompting step), and a
  trailing "Why:" line with the aggregate decision reason. Command text is
  truncated to a head+tail window of 300 characters, where the cut
  moves outward to whitespace rather than through a token and the marker
  (`... (+N more chars) ...`) reports the exact hidden count; the label says
  which it is ("Full command:" when the text fit, "Full command
  (truncated):" when it did not). That "Why:" line is
  dropped when the reason it would show is the reason the "Breakdown
  unavailable:" line above it already printed. Unavailable breakdowns are
  explicitly marked ("Breakdown
  unavailable: ...", plus an indented "Offending step:" line with the raw
  fragment that caused the unavailability when one is identifiable, and a
  labeled failing step when attributed) and never
  become guessed rules.
- **Persistent saves** (capable TUI hosts only; capability gaps are detected
  before the dialog and keep once actions): every save opens an editor (one
  complete rule expression per line, original shell namespace enforced;
  glob/regex/tool-wide broadening allowed with review; allow prefills are
  globs of the step or command subject and deny prefills stay anchored
  exact) and then a separate
  **Confirm/Edit/Cancel save** preview showing the final entries, the exact
  destination file, and the validated effect on the current call (for rule
  saves: each rule permits/blocks its matching command independently,
  including outside this sequence). Invalid edits preserve the submitted
  text and loop with an error. Ordinary cancellation or an empty submission
  saves nothing with the documented fallback: allow-save becomes allow-once,
  deny-save becomes deny-once (steering still offered), and a read-root save
  grants nothing. The actual reviewed patch is revalidated against re-read
  configuration at the final commit barrier; abort, staleness, and setup
  failures never grant authority. For compound commands a reliable
  breakdown opens a per-step allow picker (prompting steps preselected and
  selectable, allowed steps unselectable context; esc or confirming zero
  selections returns to the action menu) and prefills allow rules for the
  selected steps only; per-step validation requires every selected step to
  resolve allow, and a partial save opens a fresh approval dialog after the
  commit. Unreliable breakdowns keep the whole-call suggestion path. A rule
  that is not the exact rendering of its subject (a glob carrying `*` or
  `?`, a bare tool-wide rule, or a differing hand-written regex) shows a
  non-blocking neutral advisory under the editor and in the preview; it is
  dropped from the live editor when the rows do not fit, never blocks a
  save, and never appears for `webFetchAllow`, `readRoots`, or `writeRoots`.
  Every rule-save commit (allow and deny) emits one info notification
  naming the scope, destination, and rule count. Deny saves use a checkbox
  picker of the parsed steps (nothing preselected, duplicates keep distinct
  identities) and a blank manual editor when parsing is unreliable.
- **Denial steering:** after an explicit user denial (Deny once or a deny
  save, including its cancellation) guard collects an optional instruction
  and hands it to the agent via `sendUserMessage(deliverAs: "steer")`
  immediately after the ownership check. Initial selector cancellation and
  automatic policy denial skip steering; empty or cancelled input still
  denies without steering. Once handed to the SDK, existing SDK semantics
  apply: input hooks may delay dispatch beyond a later abort, and guard
  claims no post-dispatch cancellation.
- In RPC mode persistent saves and session command grants are deferred:
  once actions, session read grants, and signal-aware native steering input
  remain, and no native editor is ever invoked.
- A fallback prompt (capability-limited hosts) offers allow once or deny
  once; existing ask/deny rules are never removed.
- If policy changes while a dialog is open, the approval is stale: nothing
  runs and nothing is saved.
- Local reads outside cwd/readRoots keep the session/project/user/deny grant
  shape; persistent project/user grants open a single-path root editor and
  preview (the edited root must cover the requesting path and pass the
  existing grant/mount restrictions), session grants stay one-stage, grants
  are validated and added as read roots, and return **without re-running
  anything**.
- Non-interactive contexts (print mode, subagent children) deny prompts;
  commands the tier or an allow rule covers still run.

### Prompt records

Guard writes one custom session entry per interactive prompt and per refusal
(`pi.appendEntry("guard-prompt-v2", ...)`; sessions written before 2026-12-09 carry
`guard-prompt-v1`, so a reader accepts both), so "which commands prompted, what the
user chose, and how long the dialog waited" is a fact in the session file instead
of a timing reconstruction. Automatic allows and the observe-only classes are
never recorded. A record never changes enforcement, and a failed write is
swallowed behind one warning per session.

Each record carries the tool, guard's mapped class and call kind, the pre-dialog
decision action, the outcome, guard's canonical per-step subjects (the bare path
for write/edit and read grants), the capped text the dialog showed, guard's
reason, the dialog lease duration `dialogMs` (excluding the classifier call and
any commit), the profile, the codemode origin, and the `toolCallId` that joins it
to the message stream; saves and grants add the rules, scope, and root. The full
schema, the outcome vocabulary, and the failure rules are in
[`docs/guard-design.md`](../../docs/guard-design.md), "Prompt records".
Records stay invisible in the TUI: a renderer is a TODO item.

### Subagent inheritance (step 5)

When the subagent extension dispatches a child, it asks guard for a fresh
snapshot of the effective profile over a synchronous bus handshake
(`guard:subagent-snapshot-request`/`guard:subagent-snapshot-ack`) immediately
before each spawn, and passes the profile in `PI_GUARD_INHERIT` together with
a child startup gate extension. The child's guard initializes in that profile
and cannot leave it except for research (the ladder is not a permission
ordering, so there is no ceiling to clamp to); the restriction survives
commands, the picker, the cycle shortcut, reload, and session replacement.
An explicitly present but invalid `PI_GUARD_INHERIT` blocks the child's guard
entirely (no runtime, owned executors fail closed) instead of falling back to
an ordinary default session. Dispatch is fail-closed while a guard extension is loaded: an uninitialized,
transitioning, teardown-blocked, or mismatched parent guard
refuses the spawn with a diagnostic instead of defaulting. A guard extension
that is loaded but cannot answer at all is detected separately: guard answers
a load-time presence ping (`guard:extension-present-request`/`ack`) from its
factory, before any session state exists, and a registered
`extensions/guard`-layout command counts as presence too, so a loaded guard
never has to answer the snapshot to be recognized. Only when the snapshot
goes unanswered, the presence ping stays silent, and no guard command is
registered does the dispatch proceed ungated, with no `PI_GUARD_INHERIT` and
no child startup gate, exactly like pi's stock subagent extension; the
ambient environment is passed through untouched. Only the profile is
inherited; the child loads its own guard configuration for its cwd.
Each synchronous handshake query requires exactly one
correlated acknowledgment: every additional matching acknowledgment,
including an identical duplicate, fails closed (the dispatch refuses; the
child exits nonzero before any delegated execution).

The child's guard proves contract consumption (version, nonce, profile,
restriction installed, runtime available) to the child startup gate over
`guard:child-contract-request`/`guard:child-contract-ack`; without that proof
the child exits nonzero before any delegated model or tool execution.

Limits: besides the `bash` executor, guard enforces only `write`/`edit`, so
local reads and remote tools in the child remain observe-only during
coexistence; child cwd/config differences can change per-call permissions;
running children keep their launch snapshot (entering research does not
tighten them retroactively); environment inheritance governs supported
subagent dispatch, not arbitrary processes launched through permitted raw
host execution; a guard that fails during load before registering anything
reads as absent, so its dispatch proceeds ungated (its enforcement never came
up in that process either, so this is a silent downgrade of intent rather
than an escalation); and trusted extensions run with host privileges, so the
handshake is not a defense against malicious extensions.

### grep/ffgrep secret-mask filter

`filter.ts` hooks `tool_result` for `grep` and `ffgrep`: in every profile
except yolo/unrestricted, matches from files whose basename matches the mask
patterns (minus exceptions) are dropped together with their context and
grouped blocks, a `N matches in masked files omitted` line is appended, and
structured content/details are replaced or removed. Unsupported or ambiguous
output formats, and any filtering failure, **suppress the entire result**
with a fixed notice; filter errors never leak the original output. `read`
and `find` remain path-level (a direct masked-path read is denied in step 2;
a directory listing is not filtered).

## Policy (step 2)

The policy core lives in `policy/`: profiles, the decision function, tool
classification, guard.json, the save/migrate helpers, and the session state.

### Profiles and the cycle hotkey

Seven session-only profiles; every session starts at `default`, nothing is
persisted. Write/edit decisions are ENFORCED for non-owned tools (block on
deny, approval dialog on prompt); everything else except the grep/ffgrep mask
filter stays observe-only:

| | research | default | allow-edits | auto | trusted | yolo | unrestricted |
|---|---|---|---|---|---|---|---|
| bash / pwsh | read-only tier (bash), deny (pwsh) | rules, then tier, then prompt | as default | rules, then tier, then classify | rules, then tier, then allow | deny/ask rules, else allow | allow |
| write/edit (non-protected) | deny | prompt every write (in-root or not) | cwd + writeRoots, prompt outside | roots gate, then classify (out-of-root always prompts) | allow | allow | allow |
| Protected-path write/edit | deny | prompt | prompt | prompt | prompt | allow | allow |
| Local reads | as default | cwd + readRoots, prompt outside | as default | as default | as default | allow | allow |
| Secret-mask path via read/grep | deny | deny | deny | deny | deny | allow | allow |
| web_fetch outside webFetchAllow | prompt | prompt | prompt | classify | allow | allow | allow |
| Other remote reads | allow | allow | allow | allow | allow | allow | allow |
| Remote writes | deny | prompt | prompt | classify | allow | allow | allow |
| Meta (codemode, subagent, ...) | allow | allow | allow | allow | allow | allow | allow |

- **ctrl+alt+g** cycles research -> default -> allow-edits -> auto ->
  trusted -> yolo -> research, no confirmation on entering yolo.
  `cycleShortcut` in guard.json overrides the key (read at load time).
- **allow-edits** is default plus silent in-root write/edit: its approval
  dialog (offered on in-root non-protected prompts in `default`) switches the
  session to the rung and approves the current call; switching back to
  `default` restores prompting. Children inherit the rung but cannot
  self-escalate into it. In `auto`, the classifier never rules on out-of-root
  writes: they always prompt.
- **Host-shell prompts** also offer the computed switch above: today that is
  `Switch to trusted (this session only)` for a call that would otherwise
  prompt, applied after the lease and re-decided before execution. It is not
  tied to the `allow-edits` rung and needs no guard editor/picker stages.
- **Child write denial:** a subagent child runs with no UI, so a `default`
  child's write/edit gate collapses to deny; the denial reason tells the model
  not to route the write through `bash` and to ask the parent to switch to
  `allow-edits` or `auto`. `allow-edits` and `auto` children can still resolve
  in-root writes headless.
- **unrestricted is never in the cycle**; it is reachable only with
  `/guard profile unrestricted`. Cycling from unrestricted goes to research.
### Host-shell precedence

- **research:** HostBash/Pwsh rules are ignored. `bash` runs only a single
  complete call the read-only tier proves read-only, and allow rules never
  widen that set; everything else is denied (`pwsh` is always denied).
- **default / auto / trusted:** deny rules > ask rules > the tightened
  read-only tier (host vetoes first: `env`/`printenv` as the command word,
  any `$` expansion the analysis reports, file arguments matching the
  secret-mask patterns minus exceptions) > redirect-aware allow rules > the
  profile cell. The tier judges the call's **unwrapped argv** plus its
  structured redirects, never the subject text: the read-only name sets and
  the duckdb/mlr/find/awk validators are fed argv, and a pure assignment is
  taken from the analysis. A wrapper chain the adapter unwraps (`command ls`,
  `xargs cat`) is therefore judged by its inner command, which is the recovery
  this adoption exists for; `command -v`/`-V` are plain introspection queries,
  not wrappers, and are left un-unwrapped (so they prompt). A call whose own
  projection is incomplete (its span holds a construct guard cannot evaluate,
  e.g. command substitution, or a construct nested in `$((...))`/`{...}`)
  prompts and is never authorized by the tier or an allow rule; its complete
  sibling calls are still evaluated normally. The analysis itself accounts for
  every node type the parser can emit (a table-driven traversal-coverage
  guarantee in `policy/shellast.ts`): a node type the table cannot classify is
  raised as `unrecognized-node` and prompts rather than being skipped.
- A top-level file redirect (outside the writeRoots exemptions) is allowed
  only by a redirect-aware allow rule, one whose pattern contains `>` (e.g.
  `HostBash(rg * > *)`). Broad rules and the profile cell never authorize a
  write redirect.
- **Bash compounds** (`&&`, `||`, `;`, `|`) are split per call and aggregate
  as deny > prompt > classify > allow; an analysis-level parse/construct
  failure prompts (denies in research), but an explicit deny rule on the raw
  command still denies.
- **Pwsh** is evaluated as ONE whole-command step: whole-text `Pwsh(...)`
  deny/ask/allow rules match, yolo allows, and the pwsh profile cell governs
  an unruled command. There is no split, no per-subcommand rule, and no
  read-only tier; a malformed command (an unterminated quote) prompts instead
  of reaching an allow cell. A top-level file redirect in a pwsh command
  (`echo "p" > /home/z`) is allowed only by a redirect-aware `Pwsh(... > ...)`
  rule: the text scanner is quote-symmetric, so a quoted argument can no
  longer hide the write (fail closed).
- **yolo:** deny rules block, ask rules prompt, everything else allows.
- **unrestricted:** allow, rules ignored.
- Non-interactive sessions (`!ctx.hasUI`): prompts collapse to deny.

### Bash rule subjects

Bash rules match a canonical AST rendering of the **pre-unwrap chain**:
`command "custom" arg` becomes `command custom arg`. Literal words needing
shell quoting use single quotes. Words with unquoted glob, brace or extglob
syntax render as `@guard:exp:` followed by the UTF-8 source bytes in hex;
literal words in that marker namespace are quoted and source-preserving
words are escaped, case-insensitively. This conservatively
separates expanding and quoted literal spellings even when the syntax is inert.
A word whose only expansion is unquoted tilde (`~/x`, `~user/x`, `~+`, `~-`,
or an assignment value such as `f=~/x`) is its own `tilde` kind: it keeps its
unquoted source spelling, so `cd ~/x` renders `cd ~/x`. No other word kind can
produce that spelling (a literal containing `~` is always single-quoted, and
`\~/x` collapses to the same quoted literal), so a rule still cannot reach a
quoted or escaped `~`. Absent such syntax, parameter expansion words keep
their source spelling, so
`custom "$x"` and `custom $x` remain distinct. Assignment values do not
undergo pathname or brace expansion; a tilde there is still the `tilde` kind.
Expanding redirect targets are never exempted as known write-root paths or
`/dev/null`. Redirects use consistent spacing with descriptors preserved.
For example, `custom *` renders `custom @guard:exp:2a`, while `custom '*'`
renders `custom '*'`. A literal marker such as `custom @guard:exp:2a` renders
`custom '@guard:exp:2a'` instead. Active-expansion eligibility (accepted
2026-11-07, amended to exempt unquoted tilde) closes the remaining
compatibility hole: a command whose words
carry active shell expansion (unquoted glob/brace/extglob spellings, or
parameter/command/arithmetic/process substitution including inside double
quotes) can no longer be pre-authorized by ANY allow rule, however broad or
marker-shaped; every such command prompts each time under default, auto and
allow-edits, while trusted, yolo and unrestricted are unaffected (rule
eligibility, not profile scope). An unquoted-tilde command stays
allow-authorizable by a readable rule such as `HostBash(cd ~/x)`, and a tilde
combined with a glob or a dynamic word (`~/x*`, `~/$X`) remains ineligible.
Deny and ask rules are unchanged: they still
match current canonical, previous canonical and raw spellings, so existing
safety rules keep working. The read-only tier and per-invocation approval are
the remaining authorization paths. No allow rule is suggested or saved for an
expansion-bearing command; choose Allow once instead. Pwsh is unchanged (no
parser; documented limitation).
Declarations, arrays and `[[ ... ]]` retain their source spelling, as do words
containing locale-translated `$"..."` or ANSI-C `$'...'` strings when not
encoded (no static decoding is claimed for those forms).

Allow rules match the new canonical per-step subjects only, and only for
steps without active shell expansion (eligibility above). Deny/ask rules
also match the previous canonical and legacy raw spellings, at both
whole-command and per-step levels; the first matching rule in the list wins
across spellings. Display and reason attribution stay raw. Incomplete calls
have no canonical subject and cannot be authorized by an allow rule;
yolo/unrestricted retain their existing precedence.

Backslash continuations are folded; genuine newlines remain. A canonical
compound join is unavailable for comments, unrepresented negation or incomplete
calls, so whole-command safety matching falls back to raw. Bash prefill
generation refuses newlines in either the original command (including folded
continuations) or the rendered subject. Bash suggestions use
canonical per-step subjects; subjects containing glob metacharacters, the
expansion marker or regex-shaped text get anchored exact regex prefills rather
than accidental wildcard expansion. Users can still edit a prefill to broaden
it. Pwsh is unchanged. See the [design contract](../../docs/guard-design.md#canonical-bash-rule-subjects).
Migration coverage and fixture review remain separate from any rule rewrite.

### Tool classification

Every call maps to exactly one class (`policy/classes.ts`), which selects the
table row. Resolution order:

1. guard.json **`toolClasses`** (exact names or globs; overrides everything),
2. guard's **built-in map** (`read`/`grep`/... local reads; `bash` host shell; focused `pup_*` and Slack reads remote reads;
   `codemode`/`tool_search`/`subagent`/`ask_user_question` meta; `web_fetch`
   by URL against `webFetchAllow`; `pup_run` by subcommand verb),
3. the tool's self-declared **annotations** (`readOnlyHint` -> remote read,
   `destructiveHint` -> remote write; a contradictory pair fails closed:
   `destructiveHint: true` wins over `readOnlyHint: true`), looked up from
   `pi.getAllTools()` on first use and cached per session,
4. a **name heuristic** (post/send/create/update/delete/... -> remote write),
5. anything still unknown is a **remote write** (fail closed).

MCP calls in both naming styles classify the same way: built-in
`mcp__<server>__<tool>` names pass through; the `mcp` proxy classifies as
`mcp__<server>__<input.tool>` (or `mcp:<input.tool>` with no server), so
globs like `mcp__slack__*read*` match.

One built-in mapping carries a containment exemption: `session_excerpt` reads a
single file from the sessions directory (pi's `~/.pi/agent/sessions`, or
`PI_CODING_AGENT_DIR` + `/sessions` when that variable is set), which is that
tool's own data rather than workspace data, so `decideLocalRead` treats a path
inside that tree as in-root. The exemption is scoped to that tool by name:
`read` and every other local-read tool keep ordinary containment for the same
paths, and the secret-mask check still runs first. The sessions-root
computation is pure (environment plus homedir, no filesystem access), and a
test asserts it matches the extension's own resolution.

Annotations are author-provided, unverified hints. Missing hints do not
establish read-only behavior, and `destructiveHint: false` means
non-destructive, not necessarily non-writing.

Built-in recognition consults own map entries only: inherited
Object.prototype names such as `constructor` or `__proto__` are ordinary
custom tools (classification follows the normal
annotation/configuration/fallback rules; no name is reserved).

### Local reads and the directory-grep gap

Reads inside cwd and `readRoots` (~ and `$HOME` expanded) are allowed; a
missing or empty `path` argument means cwd. Outside them, guard would prompt
(session/project/user grants, step 3); `readGrantSuggestion(path)` already
returns the covering directory. Secret masks are **path-level only** in
step 2: a read of a masked file (`.env`, `*.pem`, ...) is denied in every
profile except yolo/unrestricted, but a grep or find over a directory that
happens to contain a masked file is allowed. This is a documented gap; step 3
adds a `tool_result` filter that drops matches from masked files.

### guard.json

User scope `~/.pi/agent/guard.json`, project scope `<cwd>/.pi/guard.local.json`
(machine-local). Keys: `cycleShortcut`, `allow` / `ask` / `deny` (top-level
rule string lists for `bash(...)`, `powershell(...)`, `web_fetch(...)`,
`mcp__*`/`mcp(...)`, and enrolled structured tools like `git_write(commit:*)`),
`protectedPaths`, `maskPatterns`, `maskExceptions`, `readRoots`, `writeRoots`,
`toolClasses` (name/glob -> class), `bashValidators`, the `model` classifier pin,
and the `classifierEnvironment` / `classifierAllow` / `classifierSoftDeny` /
`classifierHardDeny` lists. Deprecated keys (`hostBash`, `webFetchAllow`) and
legacy prefixes (`HostBash`, `Pwsh`, `WebFetch`, `Mcp`) still merge with a
non-blocking load warning until `/guard migrate` normalizes them.

The classifier pin is the top-level string `"model": "provider/modelId"`
(the model id may contain slashes) and is read from the **user file only**.
The value must carry a provider: a bare model id is rejected with a warning
and reads as unset.
The auto profile classifies with the pinned model when it is found and has
configured auth, otherwise with the session's active model (whatever its
price); there is no ranking or auto-selection. A pin that cannot be used is
reported once per session and the session model is used. A `model`
or `classifier` key in `.pi/guard.local.json` is ignored with a
once-per-session warning, and a leftover `classifier` object in the user file
is warned about on every load (it is no longer read).

Retired keys: `gondolin` is no longer read (a `"gondolin"` key in the user
file emits one warning per load), and `discoveryPruneNames`,
`discoveryMatchCap`, and `discoveryTimeoutMs` are ignored silently.

Other scalars are project-wins with a fallback to the built-in default; lists
union with dedupe. Invalid values are warned about and ignored; a corrupt file
is ignored with a warning and never discards the other scope.

### /guard subcommands

| Command | Behavior |
|---|---|
| `/guard` | profile picker (all seven profiles) |
| `/guard help` | usage |
| `/guard list` | profile, unresolved teardown, protected paths, mask exceptions, web_fetch allowlist count, persistent rule counts (host-shell, web_fetch, MCP, structured tool), session host-shell grants (workspace, active/dormant) and the session rules in force for the current workspace, read/write roots, toolClasses count, classifier (the user pin or "no pin (session model)", whether the pin is ignored and why, and the effective model), debug state |
| `/guard reload` | reload guard.json, clear the annotation cache |
| `/guard profile [name]` | set a profile directly (`unrestricted` included) |
| `/guard model` / `/guard model clear` | pin the auto-mode classifier model as `"model"` in `~/.pi/agent/guard.json` (picker over models with configured auth, the effective model pre-highlighted; headless prints the pin and, when it is ignored, the reason and the model used instead); `clear` removes the pin so the classifier uses the session model. There is no project-scope pin |
| `/guard migrate [dry]` | convert pi-tool-permissions configs (below) |
| `/guard debug on\|off` | session-only; when on, each decision is also shown as a notification |

### Migrate

`/guard migrate` handles both legacy `pi-tool-permissions` imports (user:
`~/.pi/agent/pi-tool-permissions.json` with a `~/.pi/tool-permissions.json`
fallback; project: `.pi/pi-tool-permissions.local.json` with
`.pi/pi-tool-permissions.json` and `.pi/tool-permissions.json` fallbacks) and
in-place normalization of existing `guard.json` / `.pi/guard.local.json` files:

- Legacy imports write into top-level `allow`, `ask`, and `deny`:
  - `Bash(...)` -> `bash(...)` and `Pwsh(...)` -> `powershell(...)`;
  - `WebFetch(...)` -> `web_fetch(...)` across `allow`, `ask`, and `deny`;
  - `Mcp(...)` -> `mcp(...)` and bare `mcp__*` -> `mcp__*` across `allow`, `ask`, and `deny`;
  - `readAllowPaths` -> `readRoots`; `writeAllowPaths` and
    `bashAllowRedirectsTo` -> `writeRoots`;
  - `bashValidators` as-is; the user-scope `autoMode.classifier`
    (`{ provider, model }`) -> `"model": "provider/model"` in
    `~/.pi/agent/guard.json` (a project-scope one is listed as dropped);
    `autoMode.environment`/`allow`/`soft_deny`/`hard_deny` -> `classifier*`.
- In-place normalization upgrades existing `guard.json` / `.pi/guard.local.json`:
  - moves `hostBash.{allow,ask,deny}` into top-level `allow`/`ask`/`deny`
    (`HostBash` -> `bash`, `Pwsh` -> `powershell`) and deletes `hostBash`;
  - moves `webFetchAllow` into top-level `allow` as `web_fetch(...)` and deletes
    `webFetchAllow`;
  - moves `toolClasses` `mcp__*` entries set to `"remote-read"` into top-level
    `allow` and removes them (dropping an empty `toolClasses` object; note
    that `research` ignores `allow` rules and falls back to annotations/heuristics);
  - rewrites legacy prefixes in `allow`/`ask`/`deny` (`HostBash`, `Bash`, `Pwsh`,
    `WebFetch`, `Mcp`) to canonical lowercase names;
  - upgrades retired `toolRules` objects to top-level string rules and user
    `classifier` (`{ provider, model }`) to `model`, and strips retired dead keys
    (`gondolin`, `discovery*`, project `classifier` / `model`).

Dropped (reported, never written): Read/Write/Edit/Grep/Glob/Ls/Find rules,
other tools' rules, `toolDefaults`, `defaultAction`, `nonInteractiveAsk`,
and the implicit-allow toggles. Rules that look like project-code runners
(cargo/dotnet build/test, pytest, npm run/install, make, ...) are copied but
listed for a manual purge. `/guard migrate dry` only previews; without a UI
it behaves like dry. On Write, each changed scope writes its normalized and
merged config atomically; re-running reports zero changes.

### Events

- `guard:profile`: `{ profile, readRoots }` - emitted on session start, every profile change,
  and reload.
- `guard:decision`: `{ toolName, class, call, action, reason, fromCodemode }` - emitted for
  every mapped tool call, observe-only. A structured call's `call` also carries its
  display fields (`summary`, and each effect's `label`), and its decision adds
  `headline`, the subject-free form the dialog shows; `reason` keeps the subject. `fromCodemode` is true when the call was
  issued by another tool (a codemode script, MCP wrapper, or subagent tool:
  `parentToolCallId` set on the event, or a `<parent id>/<n>` `toolCallId`); in
  that case `reason` carries the suffix `(from codemode script)`, which also
  appears in the debug notify, block/deny reasons, the headless prompt deny,
  and approval dialog titles (including the read-grant dialog a nested
  `request_read_access` call opens).
- `herdr:blocked`: `{ active: true, label: "guard: awaiting user input" }`
  while a guard dialog (approval, read grant, profile picker, migrate
  confirm, including every save/picker/editor/steering stage inside one)
  awaits the user, and `{ active: false }` when it settles. Reported so the
  herdr pane shows blocked instead of "working"; ignored outside herdr.
  Emitted once per admitted interaction from the shared `admittedDialog`
  wrapper, unconditionally (no `HERDR_ENV` check), matching
  pi-tool-permissions and the herdr ask-user bridge. This is the signal for
  the herdr **TUI** product (0.9.5), which has no OSC 7501 support and reads
  agent state from its installed pi integration; Herdr's newer **app**
  consumes neither the event bus nor the integration and reads the blocked
  program status instead (previous bullet).

### Model-visible state line (`before_agent_start`)

Guard adds one advisory prompt section, `guard_state`, on every run, so the
model can adapt before acting instead of learning constraints from denials:
`guard: profile auto; host shell rules, then read-only tier,
then classifier; writes in-root classified, out-of-root prompt`. It is
rendered by the pure `policy/mode-line.ts` from the same per-profile cells
the decision core uses, names every profile verbatim, is rebuilt per run (pi normalizes
fresh prompt options each run, so a change patches only that section), and is
never read by the policy path. Blocked sessions render a blocked line
instead, an unrenderable state renders `guard: initialized; effective state
unavailable` plus a user notice, and nothing is emitted before session start.
Full contract and the per-profile expected text: `docs/guard-design.md`
(Model-visible guard state).

## Threat model

Guard is a policy gate, not a containment boundary. It decides which `bash`
commands, writes, and reads run, but once a command is allowed it runs on the
host with the user's full filesystem, network, and credentials. Pair it with
an OS-level sandbox such as `pi-yolo`.

- **Masked files, `.git`, and protected paths are reachable** from any `bash`
  command the policy allows; the secret mask and protected paths gate the file
  tools and the read-only tier, not arbitrary processes.
- **Workspace secrets are matched only by filename patterns.** A secret stored
  under a non-matching name is not masked.
- **Raw descendants can escape process tracking:** a tightening transition
  stops known processes but cannot revoke escaped ones or undo prior host
  effects.
- **Allow rules are the user's standing authorization.** A `HostBash(...)`
  allow rule covers a command in every profile that evaluates it, including a
  subagent child.

## Tests

- `npm run test:guard`: the policy suites `tests/guard-policy.test.mts`
  (decision table, host shell and the argv-judged read-only tier, protected
  paths, local reads, config, state), `tests/guard-classes.test.mts`
  (classification, suggestions, save helper), `tests/guard-migrate.test.mts`
  (migrate fixtures and idempotence), `tests/guard-filter.test.mts`
  (grep/ffgrep mask filter), `tests/guard-runtime.test.mts` (queue,
  transitions, teardown, read grants), and `tests/guard-harness.test.mts`
  (extension entry point with a fake pi API). The dialog/save/explanation
  surfaces have their own suites
  (`tests/guard-{dialogs,ask-overlay,ask-inline,ask-components,explain,save,session-shell-rules,prompt-flow,render-call,shell-description,subagent}.test.mts`);
  `tests/guard-session-shell-rules.test.mts` covers the memory-only session
  grant store on its own (workspace/descendant scope, symlink containment,
  dedupe, dormant reactivation), while the harness and dialog suites cover
  the approval wiring, disk isolation, and lifecycle;
  the script wires all of them, together with the read-only git/gh tool
  suites, in one run.
