# exec

Argv-only command execution tool (`exec`) for running a single non-shell executable directly via `child_process.spawn` (`shell: false`), enrolled in Guard as a `local-exec` structured adapter.

## Parameters

- `command` (required): executable name or path. Shells, multi-call binaries, wrappers, and interpreter inline-eval flags are rejected before authorization.
- `args` (optional): string array passed directly via argv without shell interpolation.
- `cwd` (optional): working directory (absolute, `~`, or relative to session cwd). Defaults to session cwd.
- `unsetEnv` (optional): array of environment variable names (`[A-Za-z_][A-Za-z0-9_]*`) to remove from the child environment.
- `grep` (optional): regular expression applied line-by-line before `headLines` and `tailLines`.
- `headLines` (optional): keep the first N lines after `grep`.
- `tailLines` (optional): keep the last N lines after `headLines`.
- `timeout` (optional): timeout in seconds (default 60, max 600).

## Guard Integration

- Enrolled in `STRUCTURED_ADAPTERS` (`extensions/guard/policy/structured.ts`) as `local-exec`.
- `readonly`: denied.
- `work`: prompts when solo unless an `exec(...)` allow rule matches and `cwd` is inside workspace/write roots; `work` with sandbox allows in-root execution unless denied or asked by rule.
- `yolo`: allowed unless denied/asked by rule or secret-masked.
- Secret-mask arguments are hard-denied across all profiles, including `yolo`.
- When Guard is absent, `executeStructured` passes through without a grant while keeping pre-authorization escape-hatch and input validation active.
