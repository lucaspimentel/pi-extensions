# compact-tool-view design

Status: design settled; extension, config loader, gist derivation, tests,
`package.json` manifest entries, and TODO rewrite implemented.

## Goal

Keep collapsed tool rows compact by suppressing low-value success gists,
inlining single-line collapsed gists and `hide` expand hints onto line 1 of the
call header (` · <text>` in `muted`) when they fit, and falling back to the
result row below when they do not. Strictly display-only: the model-facing
`content` and `structuredContent`, guard policy, and the session file are
untouched. The gist is synthesized, not a truncated preview, so pi's hard-coded
per-tool preview caps are irrelevant here.

## Mechanism: one `registerToolRenderer` resolver

The extension makes exactly one `pi.registerToolRenderer(resolver)` call. It
never re-registers a tool with the same name: that replaces the definition and
loses prompt metadata (`Command`/`ToolDefinition` registration), and it would
also drop guard's own shell renderers.

Resolver shape (`ToolRenderers` and `ToolRendererResolver` in
`dist/core/extensions/types.d.ts`):

```
(toolName, next) => ToolRenderers | undefined
ToolRenderers = Pick<AnyToolDefinition, "renderShell" | "renderCall" | "renderResult">
```

- `next()` returns the renderers the remaining resolvers (in load order) and the
  registered tool would use. It is called fresh on every invocation, never
  cached across tool rows, so another resolver's state stays live.
- For a name not in the effective table, or marked `stock`, the resolver returns
  `next()` unchanged. That is the same pass-through pi gets from `undefined`, and
  it also propagates `undefined` for a name with no renderer at all.
- Otherwise the resolver returns `{ ...base, renderCall, renderResult }`,
  preserving `renderShell` and forwarding each renderer's own inner
  `lastComponent` via `context.state`. When `base.renderCall` is absent, a local
  equivalent of pi's `formatToolCallWithArgs` renders the call header.
- `registerToolRenderer` shipped in pi 1.0.1 (see `CHANGELOG.md` in the pi
  install), below this repo's declared `^1.7.0` floor in `package.json`, so no
  minimum-version bump is needed.

Output is a `@earendil-works/pi-tui` `Text` (or a thin `Component` wrapper around
the inner call/result components), as the repo's other renderers use.

## Modes

Configured per tool name:

- `gist`: low-value success gists (`read` non-truncated text, `write`,
  `python`/`node` `ok`, `jira_update`, `request_read_access`, `fs_manage`) are suppressed to
  0 result lines; other single-line success gists inline onto line 1 of the call
  header (` · <gist>` in `muted`) when they fit and the header is plain, falling
  back below when they do not; extra dimmed lines (`extraLines`) always stay
  below; `codemode` failures are two normal lines below.
- `hide`: no body; the dimmed hint built from
  `context.keyHint("app.tools.expand", "to expand")` inlines onto line 1 of the
  call header (` · <hint>`) when it fits, falling back below when it does not.
- `stock`: leave pi's rendering, and remove a name from the defaults.

All default entries are `gist`; nothing hides by default. Presence of a name in
the effective table is the opt-in, even when that tool defines its own renderer.
The shipped defaults deliberately exclude `subagent`, which renders itself,
while `codemode` and `tool_search` are included despite defining their own
renderers, because only their collapsed result body is replaced.

## Resolver behavior

- Collapsed, final result (`!expanded && !isPartial`):
  - Failures (`isError`, `gitlab_read` timeout/non-zero exit) always render below
    in `renderResult`, ignoring `hide` and never inlined.
  - Suppressed success gists return `[]` for the primary line and render 0 lines
    (or only `extraLines` below when present).
  - Non-suppressed single-line success gists and `hide` expand hints are stored
    on `context.state` (`Symbol` key) for the `renderCall` wrapper. During
    `Box.render(width)`, if `lines[0]` is non-empty, has no background ANSI
    (skipping `38`/`58` truecolor/256-color foreground parameters), and
    `visibleWidth(trimmed) + visibleWidth(" · " + suffix) <= width`, the call
    wrapper returns a new line array with ` · <suffix>` in `muted` (never
    mutating the inner component's cached lines) and marks `inlined = true`;
    `renderResult` then renders `[]` (or only `extraLines`). If it cannot
    inline (too wide, `Box` padding line, or background ANSI such as `edit`),
    `renderResult` renders the fallback line below.
- Expanded or streaming result: `renderCall` renders unmodified (stale inline
  state is cleared on every `renderCall` and `renderResult` call), and
  `renderResult` delegates to `base.renderResult(...)` when one exists. The wrap
  is collapsed-only; the gist renders on the final result.
- No base renderer and the view is expanded or partial: synthesize the body pi's
  own fallback would have drawn (see "The synthesized fallback body" below).
  Rendering the gist here instead would repeat the collapsed line and make
  expanding a no-op, and installing any `renderResult` suppresses pi's fallback
  path entirely, so there is nothing else to inherit. An empty result has no
  body to synthesize and keeps the gist.
- Failures (`context.isError`) always surface, ignoring `hide`.
- `hide` mode with a base renderer: collapsed shows the hint, expanded delegates
  to the stock body. This is the general rule from the settled design (expanded
  always delegates to the base renderer when one exists), and it keeps the
  expand hint truthful: for a tool with no base renderer the expansion renders
  the synthesized body, so an expanded `hide` row shows that body too, and only
  its collapsed final state is hidden. The step-7 live-check note that `Ctrl+O`
  "expands nothing (no stock body exists for hide mode)" is wrong for a tool
  that has a stock renderer such as `read`; the observed behavior is that
  expanding a hidden tool reveals its stock body.

## The synthesized fallback body

pi renders a body for any tool definition without a `renderResult`
(`createResultFallback` in `dist/modes/interactive/components/tool-execution.js`):
the model-facing text blocks joined by newlines, styled `toolOutput`, all lines
when expanded and `FALLBACK_PREVIEW_LINES = 10` lines plus a dimmed
`... (N more lines, <key> to expand)` tail when collapsed. `compact-tool-view`
installs a `renderResult` for every name in the mode table, which suppresses that
path (pi only calls the fallback when no result renderer resolved), so for a tool
whose base has none the extension synthesizes the same body:

| State | Body |
| --- | --- |
| expanded | every line of the sanitized text, `toolOutput` |
| streaming (`isPartial`) | the first **5** lines, then `... (N more lines, <key> to expand)` (dimmed tail, `app.tools.expand` hint) |
| collapsed final, `gist` mode | the gist |
| collapsed final, `hide` mode | the dimmed expand hint, except a failure, which shows the gist because `hide` never suppresses a failure |
| empty text (any state) | no body to synthesize, so the row falls through to the `gist`/`hide` outcome: the gist, or the hint in `hide` mode |

- The 5-line streaming cap is a deliberate divergence from pi's 10: a live gist
  row does not need pi's ten-line preview, and a shorter preview keeps the
  streaming row compact. `PREVIEW_LINES` in `index.ts` is the single knob.
- Text is sanitized with pi-tui's public `stripTerminalSequences` and
  `replaceControlCharacters` (the latter per line, because it also blanks
  newlines) plus CR removal. Each line is split on tabs before that call and
  rejoined with a real tab, because `replaceControlCharacters` would otherwise
  collapse a tab run to a single space; a surviving tab is expanded to three
  spaces by pi-tui's `Text`, as in pi's fallback. This is not identical to pi's
  own sanitizer: pi's internal `getTextOutput` removes U+FFF9-FFFB and drops
  control characters instead of blanking them with a space.
- pi's fallback also appends placeholder text for image blocks it cannot draw.
  That is not reproduced. A tool on this path can still carry image blocks:
  `read_mcp_resource` is a default `gist` entry with no renderer of its own, so
  an image-only result keeps the gist's `image` line rather than a blank body
  or a placeholder.
- Which table entries rely on it: pi supplies built-in renderers for only
  `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`
  (`dist/core/tools/renderers/index.js`, merged by `withBuiltInRenderers`), the
  MCP tool renderers cover `mcp__*`, `ffgrep`/`fffind`, `codemode`, `tool_search`,
  and `subagent` render themselves, and guard registers one for `bash`/
  `host_bash` only. Every other default and config-only name (for example
  `web_fetch`, `web_search`, `gh_read`, `git_read`, `fs_list`, `fs_manage`,
  `jira_read`, `jira_update`,
  `session_search`, `session_excerpt`, `subagent_list`, `request_read_access`,
  `python`, `node`, the MCP resource tools, `gitlab_read`, `pup_*`, `memory_*`)
  depends on this synthesized body to expand.

## Gist derivation order

`gistFor(toolName, result, args)` returns a line set: each line carries its own
`dim` flag and the renderer styles it from that flag, never by position. Only
`codemode` returns more than one line (its failure is two normal lines). The
lines are assembled in this order:

1. Failure: `codemode` gets its own two-line pair when pi's `Script error:`
   block is present (see below), else `timed out` when `details.killed` or
   `details.timedOut`, else `exit N` when an exit code is available (see below),
   else `error: <details.failureReason>` when the tool reported a structured
   reason, else `error: <first line of the error text>` from the first text
   block. The structured reason exists because for an API read the first line is
   the summary line the row title already carries; `gh_read` and `git_read` set
   it on every failure. It is checked after the exit code, which says more when
   a process failed with one, and it is ignored when empty or non-string.
2. Typed `details`/`structuredContent` per the default table below. Each typed
   branch is gated on the tool name, so a `bash`-shaped details object on an
   unknown tool falls through to the fallback. A branch may return several
   lines, and a branch whose tool consumes its own content blocks suppresses
   step 3.
3. Any content blocks beyond the first render verbatim, one dimmed line each.
   This keeps guard's appended warning blocks (`extensions/guard/index.ts`) and
   pi's truncation footers visible in a collapsed row. `codemode` is the one
   exception: its branch consumes its own blocks, so a long script output never
   lands in the collapsed row.
4. Fallback: `N lines` from the first text block, or `image` when the result
   carries an image content block.

Content only: durations and elapsed time are never included. Line counts use
`text.split("\n").length` on the first text block.

### What pi forwards to a result renderer (verified against pi 1.5.0)

`ToolExecutionComponent.updateDisplay` calls a result renderer with
`{ content: this.result.content, details: this.result.details }` only
(`dist/modes/interactive/components/tool-execution.js`). `structuredContent` is
not forwarded, and the error flag lives on `ToolRenderContext.isError` (set from
`this.result.isError`), not on the object passed as the result. The plan's
"trigger on `result.isError`" / "`result.structuredContent.exit_code`" is wrong
on both counts against the installed runtime.

The resolver therefore seeds the error flag from `context.isError` before calling
`gistFor`, and the failure gist tries, in order: `details.killed` (`pup_*`) or
`details.timedOut` (`gh_read`), either of which wins because such a process can
still report `exitCode: 0`, then a non-zero `details.exitCode` (forwarded
`details` is the reliable structured source), then `structuredContent.exit_code`
when a caller forwards it anyway, then `/Command exited with code (\d+)/` in the
first text block (which the native shell tools always append on a non-zero
exit), then `error: <first line>`. The same forwarding gap means the `bash` line count comes
from the model-facing first text block rather than the full
`structuredContent.output`; the count is the model-facing output's line count.

## Default effective table

Every entry below is `gist`.

| Tool | Gist |
| --- | --- |
| `read` | suppressed (`[]`) for plain text; `N lines, truncated` when `details.truncation.truncated` (N is `truncation.totalLines` when present); `image` when the result carries an image block |
| `bash`, `host_bash`, `powershell` | `done (N lines)` from the first text block (`structuredContent.output` when a caller forwards it) |
| `edit` | `+A / -R` counting `+`/`-` lines in `details.diff` |
| `grep` | `N matches`; `N+ matches` when `details.matchLimitReached` (N is that limit) |
| `find` | `N files`; `N+ files` when `details.resultLimitReached` |
| `ls` | `N entries`; `N+ entries` when `details.entryLimitReached` |
| `ffgrep` | `N matches in M files` from `details.{totalMatched,totalFiles}` |
| `fffind` | `N files` from `details.totalMatched` |
| `python`, `node` | suppressed (`[]`) when `details.status === "ok"`; otherwise `details.status` (`runtime_error`, ...) |
| `web_fetch`, `web_search`, `session_search`, `session_excerpt`, `subagent_list` | generic `N lines` |
| `jira_read` | `get`: `Status` when the ticket was passed explicitly, `KEY (Status)` or `KEY` when `summary.ticketFromBranch` is true; `comments`: `N/M comments` when `total > shown`, else `N comments`; appends `, spilled` when `summary.spilled` is true; falls back to generic `N lines` when `details.summary` is absent or incomplete (including explicit `get` without a status, even if spilled) |
| `jira_update`, `request_read_access`, `fs_manage` | suppressed (`[]`) on success |
| `gh_read`, `git_read` | `N lines`, plus `, truncated` when the result hit a cap (`details.output_truncated` for an API result, `details.truncated` for git), the wording the `read` row uses. A failure does not take the suffix: `timed out` from `details.timedOut`, then `exit N` from a non-zero `details.exitCode`, then `error: <details.failureReason>` (these tools set one on every failure), then the generic `error: <first line>`. No count noun: their payloads are heterogeneous (JSON arrays, file text, check annotations, PR diffs) |
| `fs_list` | `ls`: `empty` (0 entries, not truncated) or `N entries`, plus `, M masked` when `maskedOmitted > 0` and `, truncated` when `truncated`; `stat`: `directory`, `<entryType>, <size>`, or `<entryType>` when `size` is absent; `wc`: `L lines, W words, <size>`; falls back to `N lines[, truncated]` when the typed fields are absent |
| `write` | suppressed (`[]`) on success (`write`'s call block already previews the written content) |
| `codemode` | see the `codemode` section below |
| `tool_search` | `N tools loaded` from `details.loaded`, or `no matches` when the array is empty; without a `loaded` array the generic line count applies |
| `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` | generic `N lines`. They define no renderer of their own, and their item counts live in `structuredContent`, which a result renderer never receives |
| `subagent` | not in the defaults (it renders itself) |

### `codemode` (typed lines, two on failure)

The `codemode` tool ships its own collapsed renderer, and the gist replaces only
that collapsed body: expanded and streaming views still show pi's own view (the
last 8 nested calls with status icons and durations, the `Model calls: $x`
total, a 5-line output preview, a `Full output: <path>` line, and the
`Elapsed`/`Took` timer). Those are deliberate losses while collapsed, as is the
duration: the collapsed row never shows one.

| Case | Gist |
| --- | --- |
| success | `Script completed, N calls[, M failed], L lines[, truncated]` |
| failure | two normal lines: `Script failed, N calls[, M failed]`, then the first line after `Script error:` |
| failure without a `Script error:` block | the generic single line `error: <first line>` (for example a script rejected before it ran) |

- `N` is `details.calls.length`, counting every nested call including
  `cancelled` ones, and is always shown, including `0 calls`.
- `M` counts `details.calls` entries with `status === "error"`; its suffix is
  omitted when there are none, and a script can succeed while `M` is non-zero
  when it caught a nested failure.
- `L` is the line count of the text blocks after the
  `Script completed|failed\nWall time N seconds\nOutput:\n` header, i.e. the
  output the model saw; an empty output is `0 lines`, and one of pi's
  `[Image saved to <path>]` blocks counts. On a truncated result `L` is the
  head+tail stub, never the `Total output lines:` total, and `, truncated` is
  appended when `details.fullOutputPath` is set.
- Images are not mentioned: pi draws image content blocks itself, below the
  renderer's text, so they stay visible under the gist line.
- Both branches use the fixed-plural nouns (`1 calls`, `1 failed`), like the pup
  family.
- The header regex and the `Script error:` marker are copied from pi
  (`dist/extensions/codemode/renderer.js`, `.../execute.js`). If pi changes
  either shape the gist degrades quietly (header lines counted as output, or a
  failure reduced to `error: Script failed`) rather than crashing.

### `pi-memory` tools (typed lines, not in the defaults)

`pi-memory` registers `memory_write`, `scratchpad`, `memory_read`,
`memory_forget`, `memory_restore`, `memory_search`, and `memory_status`. None is
a default, so each needs its name in the config; their typed lines (shapes
verified against pi-memory 0.4.2) are:

| Tool | Gist |
| --- | --- |
| `memory_write` | `MEMORY.md appended`, `MEMORY.md overwritten`, or `daily log appended` from `details.{target,mode}`. The result text embeds a preview of the target file, so the generic line count says nothing useful here |
| `scratchpad` | `A open / B items` from `details.{open,count}` for a non-empty `list`, `empty` for an empty one, and the action for a mutation (`item added`, `item done`, `item reopened`, `cleared N done items`) |
| `memory_read` | `N daily logs` / `no daily logs` from `details.files` for `list`; `<date> log, N lines` for a `daily` file that exists, `no log` when it does not; `long_term` and `scratchpad` fall through to `N lines` |
| `memory_forget` | `removed N entries` (or `entry`) from `details.removed`; `nothing removed` when it is 0 |
| `memory_restore` | `restored N entries` from `details.restored`; `already restored` when it is 0 or `details.restoredAt` is set |
| `memory_search` | `N results (mode)` from `details.{count,mode}`, with `, embeddings started` / `, embeddings missing` from `details.{embedStarted,needsEmbed}` |
| `memory_status` | `qmd ok, collection ok/missing, embeddings <state>` from `details.{qmd,collection,embeddings}`; `qmd unavailable` when qmd is missing |

Each branch is gated on its tool name. A `details` shape that matches nothing
falls through to the generic line count, except `scratchpad` `list` on an empty
file and `memory_read` `daily` with no `details.path`, which gist `empty` and
`no log` from the empty shape pi-memory returns there. Mutation claims come from
`details`, never from `context.args`: the args look identical whether or not the
mutation matched (a `done` for a string that is not there returns `details: {}`),
so gating on args would report a change that never happened.

### External tools (typed lines, not in the defaults)

`gitlab_read` and the `pup_*` family are registered outside this repository
(`lucas-pimentel-coding-agent-tools` and the local `dd-pup-pi` user extension),
so none of them is a code default: each needs a key in the config file, and the
family is meant to be covered by a single prefix pattern. Their typed lines
(shapes verified on 2026-11-07 against the installed tools) are:

| Tool | Gist |
| --- | --- |
| `gitlab_read` | `timed out` from `details.timedOut`; `exit N` from a non-zero `details.exitCode`; otherwise generic `N lines`. Its result never sets `isError`, so a failure is recognized in the typed branch, not the failure branch |
| `pup_monitors_list` | `N monitors` from the length of `details.parsed.data` |
| `pup_logs_search` | `N logs` from `details.parsed.data` |
| `pup_traces_search` | `N traces` from `details.parsed.data` |
| `pup_apm_services` | `N services` from `details.parsed.data.attributes.services` |
| `pup_logs_aggregate` | `N buckets` from `details.parsed.data.buckets` |
| `pup_metrics_query` | `N series` from `details.parsed.data.series` |
| `pup_run` | `N items` from the length of `details.parsed.data`, the escape hatch's only verified envelope entry point; any other payload keeps the generic line count |
| `pup_auth_status` | `authenticated (SITE)` / `not authenticated (SITE)` from `details.parsed.{authenticated,site}`, dropping the parenthetical when `site` is missing or empty; no expiry, countdown, or `status_message` text, and any other `parsed` shape (no boolean `authenticated`) keeps the generic line count |
| any `pup_*` failure | `exit N` from `details.exitCode`, or `timed out` when `details.killed` |

Every `pup` command wraps its payload in pup's own `{ data, metadata, status }`
envelope, so the count path is per tool rather than a top-level array. A payload
that does not match its path (including a non-JSON stdout, which leaves
`details.parsed` unset) falls through to the generic line count, and every pup
noun is deliberately fixed plural (`1 monitors`, `1 buckets`). A count line gains
`, auth refreshed` when `details.refreshed` is set, the only place that state
surfaces. `pup_auth_status` is the deliberate exception: its line already
describes auth state, and `refresh` is only a pre-step that makes the status read
newer, so no suffix is added.

Deliberate renderer overrides: `host_bash` overrides guard's own shell result
renderer (`extensions/guard/index.ts`, `extensions/guard/tools/shell-render.ts`),
and `ffgrep`/`fffind` override the renderers `@ff-labs/pi-fff` registers.
`codemode` also defines its own renderer and is overridden on purpose, collapsed
only (see the `codemode` section above). The gist replaces those collapsed
bodies on purpose.

## Config

`~/.pi/agent/compact-tool-view.json`, resolved with `getAgentDir()` from
`@earendil-works/pi-coding-agent` (never `homedir()`), following the
`extensions/idle-summary/index.ts` and `extensions/shared/model-pin.ts` patterns.
A flat JSON map of tool name or prefix pattern to `"gist" | "hide" | "stock"`,
sparse overrides over the code defaults.

- Missing file: pure defaults, no warning.
- Unknown name: kept; it enables the mode for that name.
- `stock`: no gist for that name, even over a matching pattern.
- Invalid value (not one of the three strings), a non-object top level, or
  unparseable JSON: the entry (or the whole file) is ignored and reported once
  at load via `ctx.ui.notify(..., "warning")`.
- A key whose only `*` is its final character is a prefix pattern: the prefix is
  the key minus that `*`, so `"mcp__*"` covers `mcp__slack__search` and `"*"`
  covers every tool name. A key with a `*` anywhere else (for example
  `"mcp__*__read*"` or `"*foo"`) is an invalid key and joins the same single
  warning.

Precedence, highest first: a file exact entry, a file exact `stock`, the longest
matching file pattern (a matching `stock` pattern means no gist and does not fall
through to a shorter pattern or a default), then the code default. So a pattern
can cover a name that has a code default, while an explicit exact `stock` in the
file still suppresses that name; the code defaults themselves stay exact-only.
Matching is case-sensitive, like the plain name lookup it replaced.

No command, no keybinding, no runtime toggle. The config is read at factory time,
and `/reload` re-runs the factory, so `/reload` picks up edits.

## Out of scope

- `!`/`!!` user-bash output (unreachable: `BashExecutionComponent` is constructed
  directly by pi's `interactive-mode.js`).
- The model-facing `content` and `structuredContent`.
- Call-row clamping, including `codemode`'s collapsed call row (pi's
  10-visual-line script preview) and any state-dependent variant of it. The
  deferred options are recorded in `TODO.md`.
- `-p`/RPC hosts (no renderer path there).
- Guard policy (no tool name or classification changes).

## Tests

`tests/compact-tool-view.test.mts` covers the pure gist table (including
suppressed low-value success gists and `isFailureResult`), the config loader
(defaults, overrides, `stock`, unknown names, invalid values, bad top level,
prefix patterns, pattern precedence, and invalid keys), and the resolver wiring
(inline call-header gists and `hide` hints, width overflow and resize fallback,
truecolor SGR safety, `Box`/background-ANSI fallback, suppressed tools,
`extraLines` below inlined primaries, expanded/streaming/pending state clearing,
`lastComponent` forwarding, `renderCall` fallback formatting, the synthesized
fallback body for a tool with no base renderer, `hide` expanded to the body,
failure-over-`hide`, pattern wrapping, and unknown/`stock` pass-through). The
file is listed in the explicit `test:ci` script in `package.json`; an unlisted
file never runs.
