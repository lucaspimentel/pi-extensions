# subagent

Delegate tasks to specialized subagents with isolated context windows. Forked from
pi's example extension (`examples/extensions/subagent` in the pi-coding-agent npm
package); the example's README stays the reference for genuinely shared behavior
(modes, streaming, usage display, security model), while the list below governs
where this fork diverges.

## Changes vs the upstream example

- **Child lifecycle**: every child reports `status` (`pending`, `running`,
  `completed`, `failed`, `aborted`), its real `exitCode` (`null` when no process
  exit was observed; there is no running sentinel), and the terminating
  `terminationSignal`. A 10-minute panel timeout is `status: "failed"` with
  `terminationReason: "timeout"`. An abort or a spawn failure settles as that
  child's result instead of throwing, so a dispatch always returns its details.

- **Failure reporting**: a failed child reports every distinct diagnosis, labeled
  in the order `Error`, `Signal`, `stderr`, `Assistant output` and deduplicated,
  instead of only the first one that happens to be set, and a spawn failure
  names the real error (`Failed to spawn subagent: <message>`). A silent
  non-zero exit or terminating signal (no `errorMessage` or `stderr`) fills in
  a default `Subagent exited with code N` or `Subagent terminated by signal
  <signal>` message. An expanded result row prints the error, the termination
  signal (omitted when it repeats the error), and at most the first 2 KiB of
  stderr; collapsed rows show a one-line failure summary, and the tool details
  keep the full stderr. Parallel mode reports its tool result as an error whenever any child failed (`isError`), instead of only when the call
  itself could not run.
- **Output limits**: single and chain model-visible text is capped at pi's read
  limits (2000 lines / 50 KB) with an omitted-bytes notice, and the untruncated
  result stays in the tool details. The chain's `{previous}` handoff is not
  capped, and parallel mode keeps its own 50 KiB per-task budget with the legacy
  annotation.
- **Bundled agents**: `agents/*.md` ship with the extension and are discovered
  next to `agents.ts` (via `import.meta.url`), so no `~/.pi/agent/agents` setup is
  required. Bundled agents load regardless of `agentScope`.
- **Precedence**: project agents (`.pi/agents/`) override user agents
  (`~/.pi/agent/agents/`) override bundled agents, on name collision. Drop a
  `scout.md` into `~/.pi/agent/agents/` to retune scout's prompt or tools
  without touching the repo.
- **Model and thinking overrides**: by default, agents inherit the dispatching
  session's model and thinking level. Pin per-agent `{ "model", "thinking"? }`
  overrides in `~/.pi/agent/subagent.json` under `"agents"` (see below) without
  duplicating agent files, or pass inline `model` / `thinking` in tool calls.
  `thinking` is always paired with `model` on the same entry/parameter; setting
  `model` on a higher layer without `thinking` resets lower-layer `thinking`
  instead of inheriting it. Valid thinking values are `off`, `minimal`, `low`,
  `medium`, `high`, `xhigh`, and `max`. Resolved thinking uses the winning
  layer's `thinking`, then `settings.modelThinkingLevels[model]` when the winning
  layer named a model, then the session's `thinkingLevel` (passed unconditionally
  via `--thinking`, including for pinned agents). In tool rendering, model and
  thinking labels format as `<model> (<thinking>)` (with `unknown` when no
  model resolved, or `session model` for an unresolved judge, and `inherit` when
  thinking is unset), marking parent-session fallback inline as
  `<model> (inherited)` and `(<level>, inherited)`. `settings.modelThinkingLevels`
  counts as configured rather than inherited.
- **Per-task agent resolution**: each single, chain, or parallel child resolves
  its agents from its own `cwd` (a relative `cwd` resolves from the session
  cwd), and each panelist entry resolves its agent from the panel's `cwd`. The
  guard snapshot always comes from the session cwd. A preset's `judge.agent` is
  resolved from bundled and user agents only, so a project `judge.md` or
  `judge-review.md` never shadows it.
- **Trust prompt**: before running project agents, the confirmation lists each
  agent's name and file path. An untrusted session confirms every requested
  project agent; a trusted session still confirms an agent discovered from a
  different task `cwd`.
- **Panels**: `subagent({ panel, task })` fans one task across a named preset's
  read-only panelists and merges the answers with a judge agent, with per-model
  attribution, a bounded judge input, a retry-then-fallback path, and a fixed
  10-minute per-child timeout. See "Panels".
- **Agent discovery**: the `subagent` tool describes the discovered scope-`user`
  agents, rewritten per request, and the `subagent_list` tool returns the full
  catalog (source, model, tools) without spawning. See "Discovering agents".
- **Read-only tooling**: scout, planner, reviewer, and researcher use
  `ffgrep`/`fffind` instead of `grep`/`find`, and none of them has `bash`. If
  `ffgrep`/`fffind` are not registered (the `@ff-labs/pi-fff` package is
  optional), the extension substitutes the built-in `grep`/`find` at dispatch
  time. The same agents can
  inspect diffs, history, and working-tree state via the allowlisted read-only
  `git_read` tool (extensions/git-read/): `diff`, `log`, `show`, `status`,
  `rev-parse`, `ls-files`, `remote`, `config`, `rev-list`, `worktree list`,
  `branch`, `merge-base`, and `tag`, with optional `cwd`, per-subcommand flag
  allowlists, no shell, and no repo mutation. PRs,
  issues, checks, Actions runs, and scoped GitHub API reads are reachable via
  the allowlisted read-only `gh_read` tool (extensions/gh-read/): pr
  view/diff/list/checks, issue view/list, auth status, and run list/view as
  native argv commands (run logs are bounded to the first and last 50 KiB of
  output), plus `repo contents`/`repo tree` (pinned file and tree reads),
  `commit checks` (check runs + legacy statuses with bounded continuation),
  `advisory view` (exact CVE/GHSA lookup), `check annotations` (one check
  run's annotations, still a single 100-item page), `repo metadata` (flat
  repository facts: default branch, description, visibility, URLs),
  `pr comments` (inline review comments and replies), `pr reviews`
  (review bodies and verdicts), `issue comments` (conversation comments
  on an issue or PR, from the issues endpoint, unlike inline review
  comments), `issue timeline` (conversation-adjacent events for an issue or PR
  number), `pr threads` (GraphQL review threads, resolved and outdated
  included, paged by cursor), `org team` (one organization team by bare
  org login and team slug, a single unpaged object), `pr batch` (one
  call reads up to 15 pull requests across repositories, each target exactly
  `OWNER/REPO#N`, by running one plain `gh pr view` per target and returning
  per-target envelopes in input order), and `job logs` (one GitHub Actions
  job's raw log text by `repo` + `job_id`, keeping the first and last 50 KiB
  with an omitted-bytes notice; logs exist only once the job completes) as
  structured API operations. Every one of them is a network read (guard class
  `remote-read`), and the API operations work outside a git worktree. The PR
  API operations require explicit `repo` + a positive safe-integer `pr`
  number and `issue comments`/`issue timeline` require explicit `repo` + a
  positive safe-integer `issue` number; all accept optional jq and independent
  continuation tokens bound to the same operation/repo/target, except
  `org team` (one request, no continuation) and `job logs` (one request, no jq
  or continuation).
  The REST comment and review reads return verbatim arrays, `pr threads`
  returns the GraphQL `reviewThreads` nodes, and none of these mutable
  listings is a SHA-pinned snapshot; only `pr threads` provides
  resolved/outdated thread state. Native `pr view --comments` and
  `issue comments` cover conversation comments instead of inline discussions.
- **Workflow prompt names**: upstream's `/implement` and `/scout-and-plan` are
  replaced by `/plan-implement` and `/plan` (dropping the separate `scout` stage
  since `planner` already does its own research), upstream's
  `/implement-and-review` is dropped in favor of `/plan-implement-review`, and
  `/scout-grill` is added for scouting followed by a main-session design
  interview.

## Agents

| Agent     | Tools                                                                                                                                             | Model    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `scout`   | read, ffgrep, fffind, ls, fs_list, git_read, gh_read                                                                                                                 | inherit  |
| `planner` | read, ffgrep, fffind, ls, fs_list, git_read, gh_read                                                                                                                 | inherit  |
| `worker`  | (all default)                                                                                                                                     | inherit  |
| `reviewer` | read, ffgrep, fffind, ls, fs_list, git_read, gh_read, web_fetch, web_search, slack_search, slack_read_channel, slack_read_thread, session_search, session_excerpt, memory_read, memory_search, memory_status | inherit |
| `researcher` | read, ffgrep, fffind, ls, fs_list, git_read, gh_read, web_fetch, web_search, slack_search, slack_read_channel, slack_read_thread, session_search, session_excerpt, memory_read, memory_search, memory_status | inherit |
| `panelist` | read, ffgrep, fffind, ls, fs_list, git_read, gh_read, web_fetch, web_search, slack_search, slack_read_channel, slack_read_thread, session_search, session_excerpt, memory_read, memory_search, memory_status | inherit |
| `judge` (internal) | read, ffgrep, fffind, ls, fs_list, git_read, gh_read | inherit |
| `judge-review` (internal) | read, ffgrep, fffind, ls, fs_list, git_read, gh_read | inherit |

Notes:

- To pin an agent's model (and optional thinking level), add it to `~/.pi/agent/subagent.json`:

  ```json
  { "agents": { "scout": { "model": "baseten/zai-org/GLM-5.3-Flash", "thinking": "low" } } }
  ```

  Overrides win over agent frontmatter. `subagent.json` is validated strictly
  (allowing optional string `"$schema"` at root): JSON syntax errors, legacy
  `"models"`, unknown keys, blank `model`, invalid `thinking`, `judge.thinking`
  without `judge.model`, or any malformed panel preset rejects the entire file
  with one combined diagnostic (falling back to no overrides and no panels).
  Unknown agent names and duplicate panelists remain non-fatal warnings.
- Reviewer and researcher are read-only by tool selection: no bash, so no
  builds, tests, or repo mutation. Their evidence tools (`git_read`,
  `gh_read`, `web_fetch`, `web_search`, `slack_search`,
  `slack_read_channel`, `slack_read_thread`, `session_search`,
  `session_excerpt`, `memory_read`, `memory_search`, `memory_status`) are
  declared names, not a runtime guarantee: `resolveAgentTools` silently drops a tool the
  dispatching session did not register, and only `ffgrep`/`fffind` have
  substitutes (the built-in `grep`/`find`). Every other dropped name has no
  fallback, so web, Slack, session, memory, git, and GitHub sources can be
  missing at runtime depending on the session's extensions and
  configuration. Name the files (or describe the changes) in the task when
  `git_read` may be unavailable.
- Worker has no `tools:` line and therefore gets the child process's default
  tool set (your `defaultTools` settings apply). Child processes are
  non-interactive, so any guard-owned prompt in a child is denied regardless
  of the legacy `nonInteractiveAsk` setting; so any `bash` call outside the read-only tier is denied.
- **Guard coupling (guard step 5)**: every dispatch asks the parent
  session's guard extension for a fresh snapshot of its effective profile
  immediately before each spawn (single, parallel, chain, panel, judge, and
  nested alike). A guard that answers provides the profile, and the child
  receives it via `PI_GUARD_INHERIT` plus a startup gate extension
  (`guard-bootstrap.ts`, passed with `--extension`); the child's guard may
  only keep the inherited profile or switch to readonly, and the child exits
  nonzero before any model or tool execution unless its guard proves it
  consumed the exact contract. A guard that is loaded but does not answer
  (uninitialized, transitioning, workspace-locked, blocked by unresolved
  teardown, mismatched cwd, or simply silent) refuses the dispatch with a
  diagnostic. A guard that is **provably absent** does not: the dispatch
  proceeds ungated, with no startup gate and no inherited profile, exactly
  like the stock subagent extension. Absence is proven by three silences: no
  snapshot answer, no answer to guard's load-time presence ping
  (`guard:extension-present-request`), and no registered `extensions/guard`
  command. Only the profile is inherited: a child that loads its own guard
  configuration still uses it, and the ambient environment is passed through
  untouched. This is profile inheritance and startup validation, not complete
  child-tool containment: Guard v2 enforces `bash`, `read`, `write`/`edit`,
  `web_fetch`, MCP tools, and enrolled structured tools (`fs_list`, `fs_manage`,
  `git_read`, `git_write`, `gh_write`, `exec`), while other non-enrolled tools
  remain observe-only (`grep`/`ffgrep` results are secret-filtered) and running
  children keep their launch snapshot.

## Discovering agents

The model is given the discovered agents without a separate call:

- **`subagent` description (per request)**: `prepareLoadout` rewrites the tool
  description on every request with the scope-`user` agents sorted by name, as
  `name (source) [model: ...]: description`. It lists at most 20 agents and
  truncates each description at 160 characters (`...`), adding a
  `(+N more; call subagent_list for the full list)` suffix. When a project
  agents dir exists, a fixed notice points at `agentScope: "both"` without
  naming project agents, so the description never implies they are reachable
  under the default scope. Output is byte-stable across calls (plain name sort,
  no timestamps), so prompt caching is not churned. The per-agent `tools` list
  is deliberately omitted here and available from `subagent_list`. Discovery
  runs synchronously per request; a throw, or no known cwd, leaves the static
  description in place and never breaks the request. Because discovery runs per
  request, a rejected `subagent.json` or unknown agent-override name is
  rediscovered on every request, but it is reported once per session: in a TUI
  session through `ui.notify(..., "warning")`, and on the console in the modes
  without a UI. Writing it to the console in a TUI session would put the text on
  the editor row, where the cursor sits, so it has to go through the UI.
- **`subagent_list` tool**: lists the agents for a single optional parameter,
  `agentScope` (`"user"` default, `"project"`, `"both"`), with source, model,
  thinking, and tools. It spawns nothing, asks for no confirmation, and never queries the
  guard snapshot; project agents appear only when the scope includes them. It
  declares `outputSchema` (and matching `structuredContent`), so codemode gets
  structured data, and `readOnlyHint`, so it is allowed during planning.

## Panels

`subagent({panel, task})` runs one task across a named preset's read-only
panelists and merges the answers with a judge agent. Presets live in
`~/.pi/agent/subagent.json`:

```json
{
  "panels": {
    "review": {
      "panelists": [
        { "agent": "reviewer", "model": "anthropic/claude-opus-5-5", "thinking": "high" },
        { "agent": "reviewer", "model": "openai/openai/gpt-6.1-sol" }
      ],
      "judge": { "agent": "judge-review", "model": "anthropic/claude-sonnet-5-5", "thinking": "medium" }
    },
    "ask": { "panelists": [{ "model": "google/gemini-4-argon" }, { "model": "baseten/kimi-k3" }] }
  }
}
```

- `panelists` takes 1 to 4 entries of `{agent?, model, thinking?}`. A missing
  `agent` defaults to the bundled `panelist`, and entries may name different
  read-only agents, so one model can run as a reviewer and another as a
  researcher. Entries dedupe by the `(agent, model, thinking)` tuple with a
  warning; the same model under two agents or thinking levels is a legitimate
  second panelist (`agents.<name>` overrides never apply to panelists). Any
  malformed preset rejects `subagent.json` as a whole, and `subagent_list`
  reports the resolved `panels` config and `ignoredPanels` reasons.
- `judge` is optional, `{agent?, model?, thinking?}`. `agent` defaults to the
  bundled `judge`, and an inline `judge: { agent }` preserves the preset's
  `judge.model` and `judge.thinking`. `judge.thinking` requires `judge.model` on
  the same object, and setting `model` on a higher layer without `thinking`
  resets lower-layer `thinking`. `(model, thinking)` resolves from the highest
  layer with a `model`: inline `judge`, the preset's `judge`, the per-agent
  override keyed by the resolved judge agent name (`agents.judge` for the
  default agent, `agents.judge-review` for a review preset), then the
  dispatching session's model. That override comes from the same user-scope
  lookup that resolves the agent, so a judge agent that exists only in the
  user agents dir keeps its pin under any `agentScope`. `judge: null` skips the
  merge and returns labeled per-model sections; omitting `judge` keeps the merge.
  A `model:` pin in a judge agent override is not part of that chain.
- A named judge agent must be `role: internal` and resolves from bundled and user
  agents only, so a project `judge.md` never shadows it. Pointing `judge.agent`
  at a delegate agent is refused with the fix in the error. The retired `models`
  array and the retired `agent` override are refused by name rather than ignored,
  because both used to configure a panel and silently running the preset's own
  panelists would hide the change.
- The flat pre-2026-11-18 preset form (`agent`, `models`, or a `judge` string) is
  refused with a migration reason naming the new shape.
- `/panel <preset> <text>` is a prompt template that calls the tool with the
  text passed unchanged.
- `/review-panel [<PR>] [focus]` runs the `review` preset on one PR; its panelists
  report `Critical` / `Warnings` / `Suggestions` and the merge follows the review
  findings format described below.

Agent files with malformed YAML are skipped with a path-only diagnostic through
that same warning sink, so one bad file cannot abort discovery, listing, or
dispatch, even when the file is read only for user-scope judge resolution.
Parser messages and file contents are never included. Agent names come from
frontmatter, not filenames: skipping a malformed override may leave its bundled
or lower-precedence definition available.

What a call does:

- Panelists spawn in parallel (4 concurrent) with their own `--model`, their
  entry's resolved read-only tool list, resolved `--thinking` (`entry.thinking ??
  settings.modelThinkingLevels?.[model] ?? ctx.thinkingLevel`), a common cwd, and a
  fresh guard snapshot each.
  A panelist entry whose agent declares `write`/`edit`/`bash`, or declares no
  `tools:` line, is refused before any confirmation or spawn.
- Each panel child has a fixed 10-minute wall-clock timeout behind an opt-in
  `runSingleAgent` option, so the legacy single/tasks/chain modes stay
  unbounded. One shared, idempotent kill controller sends SIGTERM and then
  SIGKILL five seconds later only if the child has not actually exited (it
  tracks `exit`/`close`, not `proc.killed`, which SIGTERM already sets). A
  timed-out child is a failure (`timed out after 10 minutes`, a signalled exit
  with `exitCode: null` and `terminationSignal` set, `terminationReason:
  "timeout"`) with its partial output and usage intact.
- The judge runs `runSingleAgent` with the resolved judge agent, the fixed
  code-reading tool list (read, ffgrep, fffind, ls, fs_list, git_read, gh_read; never
  `subagent`), the resolved judge model and thinking level, and the panelist
  blocks as its task: the exact `### PANELIST <model>` header, the panelist agent
  that ran the seat, its resolved `thinking:` (`<level>` or `inherit`), the
  repeated task, a bounded tool-use summary, the status, and the answer (each
  answer capped at 50 KiB). A failed panelist keeps its block with its error and
  its partial text under an explicit incomplete label.
- A failed judge attempt (nonzero or error exit, captured spawn error, guard
  refusal, or a whitespace-only exit-zero answer) is retried exactly once with
  identical input, model, thinking level, and tools, each attempt taking its own
  fresh guard snapshot. A timeout or abort is terminal; an abort before the
  retry produces the merge-aborted fallback instead. After two failures the
  content falls back to the labeled per-model sections. Panelist answers are
  never discarded.
- Zero surviving panelists skip the judge and return an error result.
- Content is one header line, the applicable short notices (`merge-skipped`,
  `merge-failed`, `merge-aborted`, `partial-merge`, `single-model-merge`,
  `no-survivors`), the merged review or the labeled sections, per-model usage
  lines, an error line plus usage for each failed panelist, the judge usage line
  (noting the retry), and a `Total:` across every panelist and every judge
  attempt. Context tokens are never summed, so the total has no `ctx:` field.
- Details keep each panelist's full messages, uncapped answer, and tool-call
  summary under `results`, the judge with every attempt's raw output under
  `judge`, plus the effective panel config, the notices, and the uncapped merged
  text. Panelist records carry no `step`.
- Display: `renderCall` resolves effective defaults against the active session
  model/thinking and shows `<model> (<thinking>)` (with inline `inherited` tags)
  in the call header for `single`, per-step/task lines for `chain`/`parallel`
  (first 3 items), and all panelists (up to 4) plus `judge: <label>` for
  `panel`. In `renderResult`, `single`, `chain`, and `parallel` show
  `<model> (<thinking>)` in every header across running, collapsed, and
  expanded views (pre-filling `model` on pending `parallel` placeholders and
  honoring `expanded` while parallel tasks run), while usage lines show
  turns/tokens/cost/context only. In `panel`, the collapsed finished row
  reproduces the model-facing content with only its metadata lines dimmed (the
  header, the notices, and the trailing usage block), always ending with the
  dynamic expand hint rendered via `context.keyHint("app.tools.expand", "to expand")`
  wrapped in parentheses. Expanding shows the merged review when there is one,
  then a section per panelist (mark, tool calls, error line and answer, usage)
  and the judge with every attempt, then a `Total:`. A running panel shows
  progress from details instead, with `⏳` for pending sections and no expand
  hint. Panelist labels always show `model (thinking)` (or `inherit` when
  unset, plus inline `inherited` tags when inherited from the parent session),
  qualifying shared models with `model (agent, thinking)` (e.g.
  `model (agent, high, inherited)`) when agents differ and `#1`/`#2` ordinal
  fallback when seats remain identical in fallback answers, usage/failure lines,
  notices, and running/expanded views; judge headers and usage lines show
  `model (thinking)` too. Labels use all configured seats, including pending,
  failed, and refused ones, so attribution does not change as the run
  progresses.

Tool availability is a runtime property, not a declaration. `resolveAgentTools`
drops every declared name the dispatching session did not register, and only
`ffgrep`/`fffind` have substitutes, so the same preset can see fewer tools in a
session without the optional search package or the git/GitHub/Slack extensions.

### Merge formats

Two internal judge agents exist, and a preset picks one with `judge.agent`:

- `judge` (default): `SHARED` / `<MODEL> ONLY` / `CONFLICTS` sections with
  per-model attribution, for a general second opinion.
- `judge-review`: the review findings format, for a preset whose panelists are
  reviewers. The merged review is `## Findings`, one line per distinct issue
  sorted by severity then path then line, each line
  `- 🔴 CRITICAL \`path/to/file.ts:42\` - what is wrong and why it matters
  [claude-opus-5-5, gpt-6.1-sol]` with the severity labels CRITICAL, HIGH,
  MEDIUM, and LOW. A label that would collide is qualified: the same model run
  under two agents gets its agent name (`gpt-6.1-sol (reviewer)`), and two model
  IDs sharing a final segment get their full ID instead
  (`gpt-6.1-sol (openai/openai/gpt-6.1-sol)`). Then `## Conflicts` only when panelists disagree about whether
  something is a defect; `## Summary` in two to three sentences; and a closing
  `_2 of 2 panelists answered._` coverage line, always, so a merge of fewer
  answers cannot read as a clean review. When nothing was reported the body is
  `## Findings` followed by `No issues were found.` and that coverage line. The
  panelists' `Critical` / `Warnings` / `Suggestions` headings map onto the four
  severities, and the merge regrades a finding whose heading contradicts its
  stated impact. The review judge checks every CRITICAL or HIGH finding that
  only one panelist reported against the code: a confirmed finding stays, a
  different impact is regraded, a refuted one moves to `## Conflicts` attributed
  to `judge`, and one that cannot be verified from code stays with a note saying
  so.

## Choosing an agent

- `scout`: locate code and summarize how it connects; compressed context for
  a handoff.
- `planner`: turn context and requirements into a self-contained implementation
  plan written as a handoff prompt a fresh session could implement from scratch.
- `researcher`: investigate a question and synthesize evidence with
  citations, uncertainty, and gaps; no implementation steps or verdicts.
- `worker`: execute the task with the full default tool set.
- `reviewer`: inspect changes and return a code-review verdict.

Single-agent example:

```json
{"agent":"researcher","task":"Investigate why this behavior changed; synthesize relevant available evidence with citations and identify uncertainty."}
```

## Workflow prompts

Each command name lists its stages, so what a command skips is visible:

- `/scout-grill [<task>]`: scout → interactive design interview in the main session (`grill-me` when listed, else inline). Ends with the settled design and one question to stop or run planning (`Plan only`, `Plan + implement`, or `Plan + implement + review`) with the task, scout report, and settled design
- `/plan [<task>]`: planner. Creates an implementation plan in single mode; no implementation
- `/plan-implement [<task>]`: planner → worker. Plans and implements
- `/plan-implement-review [<task>]`: planner → worker → reviewer → worker. Plans, implements, reviews against the task and any settled design, and applies feedback; the review-and-fix loop runs unattended (no human checkpoint between implement and fix)
- `/review-panel [<PR>] [focus]`: runs the `review` panel preset on one PR, the current branch's PR when no argument names one. Any text after a PR number or URL is extra review focus for the panel task. The panel fetches the PR itself, and the merge reports findings in the review findings format; the merged result is reproduced as returned and no fixes are applied.

When `<task>` is omitted on `/scout-grill` or any `/plan*` prompt, it falls back to the task already under discussion in the session when clear (otherwise it asks). The `/plan*` prompts also pass any relevant scout report or settled design from the session into `planner` (and into `reviewer` on `/plan-implement-review`).

`/plan` runs `subagent` in single mode, while `/plan-implement` and `/plan-implement-review` run as subagent chains passing output between steps via `{previous}`. `/scout-grill` runs `scout` in single mode, interviews you in the main session, and gates planning or implementation behind your confirmation choice. `/review-panel` is not a chain: it is one `subagent({panel, task})` call, so its reviewers run in parallel and a judge merges them.
