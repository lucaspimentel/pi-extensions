---
description: Planner creates an implementation plan (no implementation)
argument-hint: "[<task>]"
---
Task: $@

If the task above is empty, use the task already under discussion in this session when it is clear (including any relevant scout report or settled design); otherwise ask what to plan before calling anything.

Use the `subagent` tool in single mode (`{agent: "planner", task}`) to create an implementation plan for the task. Include any relevant scout report or settled design from this session in the planner's `task` alongside the task itself. Relay the planner's output verbatim as your entire reply (do not summarize or rewrite it), then stop and wait for the user. Do NOT implement: return the plan only.
