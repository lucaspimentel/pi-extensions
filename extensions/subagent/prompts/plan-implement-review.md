---
description: Full workflow with review loop - planner creates a plan, worker implements, reviewer reviews, worker applies feedback
argument-hint: "[<task>]"
---
Task: $@

If the task above is empty, use the task already under discussion in this session when it is clear (including any relevant scout report or settled design); otherwise ask what to build before calling anything.

Use the `subagent` tool with the `chain` parameter to execute this workflow, passing output between steps via `{previous}` (note that every `{previous}` occurrence in a step's `task` is replaced with the prior step's output):

1. Use the `planner` agent to create an implementation plan for the task (include any relevant scout report or settled design from this session in step 1's `task`).
2. Use the `worker` agent to implement the plan from the previous step (include `{previous}` in step 2's `task`).
3. Use the `reviewer` agent to review the implementation from the previous step against the task and any settled design from this session (include `{previous}`, the task, and any settled design in step 3's `task`).
4. Use the `worker` agent to apply the feedback from the review (include `{previous}` in step 4's `task`).
