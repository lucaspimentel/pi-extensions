# AGENTS.md

This file provides guidance to coding agents (Claude Code, pi) when working with code in this repository.

## What this is

A pi package: personal extensions for the [pi-coding-agent](https://github.com/earendil-works/pi) (`@earendil-works/pi-coding-agent`). It is loaded by pi, not run standalone. The `pi` key in `package.json` is the manifest: `pi.extensions` lists every extension entry point (single `.ts` files or directories with an `index.ts`) and `pi.prompts` lists prompt-template globs. A new extension or prompt directory must be added there to be loaded. `README.md` has a per-extension summary; keep it in sync when adding or changing one.

Pi core packages (`pi-coding-agent`, `pi-ai`, `pi-tui`, `pi-agent-core`, `typebox`) are peer dependencies, and `pi-coding-agent` is also a dev dependency pinned to the peer floor (`^1.10.0`) so typecheck and tests run against the oldest Pi this package supports. Real runtime dependencies are `@questi0nm4rk/shell-ast` and `html-to-text`.

## Commands

```bash
npm ci                    # install (CI uses this)
npx tsc --noEmit          # typecheck (covers extensions/**/*.ts only; tests are not typechecked)
npm run test:ci           # CI suite (Linux Node 22/26, Windows Node 22)
npm run test:guard        # guard suite (also runs the git-read and gh-read tests)
npm run test:gh-read      # also: test:git-read, test:jira
node --test tests/<name>.test.mts   # single test file
node --test --test-name-pattern="<substring>" tests/<name>.test.mts   # single test
```

- Tests are `.mts` files run directly by Node (type stripping, no build step). Some guard tests are plain scripts run with `node tests/<file>.mts` instead of `node --test`; `package.json` scripts show which.
- **A new test file must be added to the `test:ci` script in `package.json`** (an explicit file list, not a glob), or CI will not run it. Add it to `test:guard` / the per-extension script too when relevant.
- When running tests from inside a pi session with guard active, prefix with `env -u PI_GUARD_INHERIT` (a subagent-inherited profile variable that otherwise changes guard behavior).
- `wt-tab-status` has its own legacy `.mjs` suite under its extension directory (`node run-all.mjs`); it is not part of `test:ci` apart from the `wt-tab-status-*` files in `tests/`.

## Architecture

- `extensions/` holds one extension per file or directory. `extensions/shared/` holds modules imported by several extensions (model pin, model selection, bounded spawn, agent lifecycle, herdr, call-row/input helpers); use it rather than duplicating.
- `tests/` holds node-runnable harnesses, mostly one per extension area. Tests exercise the real TypeScript modules, usually with fake pi/`ExtensionAPI` objects and spawn-override seams (e.g. `setSpawnOverride` in `subagent/index.ts`) instead of real network or processes.
- `docs/*-design.md` are the settled designs for the larger extensions (guard, gh-read, git-read, jira, subagent panel, compact-tool-view, plus `gondolin-design.md`). Read the relevant doc before changing behavior; code, tool descriptions, prompt guidelines, README, and tests are expected to stay consistent with it.
- `TODO.md` tracks planned work with file/line anchors and the verification steps for each item; check it before extending gh-read, subagent, guard, or compact-tool-view.
- `prompts/` holds package-level prompt templates; extensions can ship their own under `extensions/<name>/prompts/`.

### Big pieces

- **guard** (`extensions/guard/`): policy-based permission gate. Enforces Pi's built-in `bash`, `read`, `write`/`edit`, `web_fetch`, MCP tools, and enrolled structured tools via `tool_call` / `executeStructured`, and registers `request_read_access`; policy decision logic lives in `policy/` (`readonly`/`work`/`yolo` profiles + explicit `PI_GUARD_SANDBOX`/`PI_YOLO` sandbox detection, uniform effect engine in `policy/effects.ts`, rules, protected paths, `guard.json` v2 auto-reload, inheritance v3, and structured tool enrollment in `policy/structured.ts`), with burst-coalesced `DialogGate` in `dialogs.ts` and memory-only grants in `session-grants.ts`. Subagents inherit the parent profile via the `PI_GUARD_INHERIT` env var. See `extensions/guard/README.md` and `docs/guard-v2-design.md`.
- **exec** (`extensions/exec/`): Guard-enforced argv-only `exec` tool enrolled in `STRUCTURED_ADAPTERS` (`local-exec`), with pre-authorization escape-hatch rejection (`validate.ts`), `unsetEnv`, `grep`/`headLines`/`tailLines` output filtering, and timeout control.
- **fs** (`extensions/fs/`): Guard-enforced `fs_list` (`ls`/`stat`/`wc`) and `fs_manage` (`mkdir`/`move`/`copy`/`remove`/`chmod`/`ln`) tools enrolled in `STRUCTURED_ADAPTERS`, with synchronous `realpath`/secret-mask/protected-path safeguards in `safety.ts`.
- **gh-read / git-read**: model-facing tools that run allowlisted subcommands as argv-array child processes, never through a shell. `extensions/git-read/` bundles `git_read` and Guard-enforced `git_write`; `extensions/gh-read/` bundles `gh_read` and Guard-enforced `gh_write` (both write tools enrolled in `STRUCTURED_ADAPTERS`). Each has `validate.ts` (allowlists and argument validation), `spawn.ts` (bounded execution), `adapters.ts` (Guard `STRUCTURED_ADAPTERS` enrollment), `write.ts`, and `index.ts` (tool schema, description, `promptGuidelines`). gh-read adds `api.ts`/`api-spawn.ts`/`jq.ts`/`log-spawn.ts`/`account.ts` for structured API operations with bounded paging, output caps, and account resolution. Adding an operation touches validation, schema, dispatch, prompt guidance, tests, README, and the design doc together (TODO.md lists the exact anchors).
- **subagent**: delegates to agents defined in `extensions/subagent/agents/` with isolated context; per-agent model and thinking pins (`agents`) and panel presets (`panels`) come from `subagent.json` in pi's agent directory (default `~/.pi/agent/`).
- Several extensions read per-user config from `~/.pi/agent/` (model pins, state files); they are resolved at runtime, not stored here.

## Conventions

- Source files use tabs for indentation.
- Extensions are TypeScript with `strict` and `verbatimModuleSyntax: false`; imports use explicit `.ts` extensions (`allowImportingTsExtensions`).
- The operation/subcommand count should not be written in prose or test names (they go stale); use count-free wording.
- New tools should define custom TUI formatting (`renderCall` and `extensions/compact-tool-view/` gists where applicable, plus, for a tool enrolled as a Guard structured adapter, the `summary` and per-effect `label` its approval prompt renders) rather than relying on raw JSON fallbacks.
