---
description: Planner creates a plan, worker implements it
argument-hint: "[<task>]"
---
Task: $@

If the task above is empty, use the task already under discussion in this session when it is clear (including any relevant scout report or settled design); otherwise ask what to build before calling anything.

Use the `subagent` tool with the `chain` parameter to execute this workflow, passing output between steps via `{previous}`:

1. Use the `planner` agent to create an implementation plan for the task (include any relevant scout report or settled design from this session in step 1's `task`).
2. Use the `worker` agent to implement the plan from the previous step (include `{previous}` in step 2's `task`).
