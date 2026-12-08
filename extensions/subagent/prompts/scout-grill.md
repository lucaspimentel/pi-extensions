---
description: Scout as a subagent, then grill me on the design here in the main session
argument-hint: "[<task>]"
---
Task: $@

If the task above is empty, use the task already under discussion in this session when it is clear; otherwise ask what we are designing before calling anything.

Do NOT dispatch `planner` or `worker` until the design is confirmed and the user selects a planning option in Stage 3.

## Stage 1: Scout

Use the `subagent` tool in single mode (`{agent: "scout", task}`) to explore the relevant parts of the codebase and summarize how they connect. Keep the scout report in this session so Stage 2 and any Stage 3 handoff can use it.

## Stage 2: Grill me

Follow the `grill-me` skill: read its `SKILL.md` when it is listed in `<available_skills>`, or otherwise run the same interview loop inline in this main session:

- Map the design as a decision tree and work the frontier in rounds using `ask_user_question` (put your recommended option first ending in `(Recommended)`, keep labels concise, use headers within 16 characters; fall back to numbered questions only if `ask_user_question` is unavailable) until no ambiguities remain.
- Finding facts is your job, not the user's: when a question depends on codebase facts or external evidence you do not have yet, dispatch `scout` or `researcher` subagents to investigate instead of asking the user.

## Stage 3: Confirm and pick the next step

When the frontier is empty, write out the settled design clearly, then ask one `ask_user_question` to confirm the design and pick the next step with these options:

- `Plan only`: run `subagent` in single mode with `planner`, passing the task, scout report, and settled design; return the plan without implementing.
- `Plan + implement`: run `subagent` with `chain` (`planner` -> `worker` via `{previous}`), passing the task, scout report, and settled design into step 1.
- `Plan + implement + review`: run `subagent` with `chain` (`planner` -> `worker` via `{previous}` -> `reviewer` checking `{previous}` against the task and settled design -> `worker` applying feedback via `{previous}`), passing the task, scout report, and settled design into step 1.
- `Stop here`: end with the settled design and take no further action.

If the user picks one of the planning options, treat that as confirmation of the settled design and run the chosen `subagent` workflow immediately with the task, scout report, and settled design. If the user provides free-text feedback instead, revise the design (interviewing on any newly opened branches if needed), write the updated settled design, and re-ask this confirmation and next-step question.
