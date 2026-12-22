# compact-tool-view

Replace or inline the collapsed body of tool result rows with a synthesized gist
(usually one line, two for a failed `codemode` script), suppress low-value
success gists, or hide the body entirely. Display-only.

## Modes

Per tool name, in `~/.pi/agent/compact-tool-view.json` (a flat JSON map of tool
name or prefix pattern to mode):

- `"gist"` (the default for every table entry below): low-value success gists
  (`read` plain text, `write`, `python`/`node` `ok`, `jira_update`,
  `request_read_access`, `fs_manage`) are suppressed to zero result lines; other single-line
  success gists (for example `412 lines, truncated` for `read`, `done (12 lines)`
  for `bash`, or `7 matches in 3 files` for `ffgrep`) inline onto line 1 of the
  call header as ` · <gist>` in `muted` when they fit within the terminal width
  and the header is plain (falling back to the result slot when too wide or
  box-framed like `edit`). Extra content blocks that pi or guard appended (for
  example guard's warning block) still render below, one dimmed line each.
- `"hide"`: no body; the dimmed expand hint (`ctrl+o to expand`) inlines onto
  line 1 of the call header as ` · <hint>` when it fits, falling back below when
  it does not. Expanding (`Ctrl+O`, or a left-click in fullscreen mode) delegates
  to the stock body when the tool has one.
- `"stock"`: leaves pi's rendering untouched, and removes a name from the
  defaults.

A key whose only `*` is its final character is a prefix pattern, so
`"mcp__*": "gist"` covers every MCP tool with one line. An exact key beats a
pattern, the longest matching pattern wins, and a pattern beats a code default;
a `stock` pattern means no gist, and an exact `stock` still wins over a pattern.
A key with a `*` anywhere else is invalid and warns.

Presence of a name in the effective table is the opt-in. Unknown names are
valid and enable the mode for that name. Failures always surface, ignoring the
mode: `exit N` for exec tools (or `timed out` for a killed or timed-out exec),
else `error: <details.failureReason>` when the tool reported a structured
reason (`gh_read` and `git_read` do, on every failure, because for an API read
the error text's first line is a summary the row title already carries), else
`error: <first line>`. A capped result is not a failure: `gh_read` and
`git_read` render `N lines, truncated`, the wording the `read` row uses.
`fs_list` renders typed summaries (`N entries`, `file, 1.2 KiB`,
`L lines, W words, 3.4 KiB`) and `jira_read` renders ticket and comment
summaries (`PROJ-1 (In Progress)`, `20/57 comments`, `, spilled`).

Nothing hides by default. `subagent` is deliberately absent from the defaults
because it renders itself. The `pi-memory` tools (`memory_write`, `scratchpad`,
`memory_read`, `memory_forget`, `memory_restore`, `memory_search`,
`memory_status`) are absent as well, and so are `gitlab_read` and the `pup_*`
family (`pup_*` is meant to be enabled as one pattern); each has a typed line of
its own, so adding its name or pattern to the file enables that line.

In the defaults even though they ship their own renderers: `codemode` and
`tool_search`. Their gists are
`Script completed, N calls[, M failed], L lines[, truncated]` and
`N tools loaded` (`no matches` when empty). Only the collapsed result body is
replaced; expanding shows pi's own view, which for `codemode` means the nested
calls with their statuses and durations, the model call cost, a five-line output
preview, the `Full output: <path>` line, and the `Elapsed`/`Took` timer. A failed script collapses to two normal lines instead:
`Script failed, N calls[, M failed]` and the first line after `Script error:`;
without pi's error block the single generic `error: <first line>` shows. Counts
are fixed plural (`1 calls`, `1 lines`), matching the pup lines. Also in the
defaults: `list_mcp_resources`, `list_mcp_resource_templates`, and
`read_mcp_resource`, which have no renderer of their own and gist the generic
line count.

## Files

```json
{
  "read": "hide",
  "bash": "stock",
  "mcp__*": "gist",
  "pup_*": "gist",
  "my_tool": "gist"
}
```

A missing file means pure defaults. An invalid value (not one of the three
strings), or a key with a `*` anywhere but the end, is ignored and reported once
at load; a non-object top level or unparseable JSON is likewise ignored with a
warning. The file is re-read when extensions reload (`/reload`).

## Mechanism

One `pi.registerToolRenderer` resolver, never a tool re-registration: it
returns a copy of the base renderers with `renderCall` and `renderResult`
wrapped, preserving `renderShell` and forwarding inner `lastComponent`s. The
gist is collapsed-only; expanded and streaming views render the call unmodified
and delegate the result to the base renderer, or to a synthesized fallback body
when the base has none.

`bash`, `ffgrep`, and `fffind` are deliberate overrides of Pi's built-in `bash`
renderer and the optional `@ff-labs/pi-fff` renderers, and `codemode` is a
deliberate collapsed-only override of pi's own codemode renderer.

## Expanding

Expanding is never a no-op. When the wrapped tool has a result renderer of its
own, expanded and streaming views delegate to it (that renderer is the stock
body). When it has none, pi would have drawn its own fallback body, but any
`renderResult` suppresses that path, so the extension synthesizes the equivalent
itself: expanded shows every model-facing line, streaming shows the first five
plus `... (N more lines, <key> to expand)` (the `<key>` text comes from
`context.keyHint("app.tools.expand", "to expand")`; `ctrl+o` is only the
fallback when the host supplies no key hint), and an empty result keeps the gist
line. `hide` mode only hides the collapsed final body; expanding it, or watching
it stream, shows that body as it does for a tool whose own renderer pi delegates
to.

This matters for every table entry whose tool registers no `renderResult`:
pi supplies built-in renderers for only `read`, `bash`, `powershell`, `edit`,
`write`, `grep`, `find`, and `ls`, so `web_fetch` (the `Fetch <url>` row),
`web_search`, `gh_read`, `gh_write`, `git_read`, `git_write`, `fs_list`, `fs_manage`, `exec`,
`jira_read`, `jira_update`,
`session_search`, `session_excerpt`, `subagent_list`, `request_read_access`,
`python`, `node`, the MCP resource tools, and the config-only names
(`gitlab_read`, the `pup_*` and `memory_*` families) all rely on it.

See [docs/compact-tool-view-design.md](../../docs/compact-tool-view-design.md)
for the full contract.
