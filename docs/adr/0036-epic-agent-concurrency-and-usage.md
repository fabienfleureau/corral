# Epic agent spend and parallelism guardrails: concurrency cap and per-epic usage rollup

Status: Proposed

[ADR 0020](0020-epic-agent-operates-corral-tasks.md) gave the autonomous epic agent the ability to create and launch Corral tasks itself. Two consequences were unmanaged: nothing limited how many of an epic's tasks could run at once, so one cycle could fan out a whole ticket breakdown into parallel sessions, and nothing showed what the epic cost — the epic agent's own cycles and the tasks it launched were invisible next to the per-task usage table.

Two guardrails now sit on that path:

- **Concurrency cap.** Each epic has a `maxConcurrentTasks` setting (default 3, editable on the Epic page, 1–10) stored in the epic agent settings. `POST /api/epics/:id/tasks/:taskId/launch` and `POST /api/epics/:id/tickets/:jiraKey/launch` count the epic's `dispatched` tasks and, at the cap, answer `409` with `epic_concurrency_cap: true` and the slot holders instead of starting another session. A refused ticket launch creates no task, so the queue never fills with tasks that cannot start. The epic agent prompt carries the cap and the current count, and tells the agent to list refused launches in `nextSteps` rather than retry them or route around the cap through `POST /api/tasks/:id/dispatch`. The Epic page shows the slots in use and disables the launch buttons with the reason.
- **Per-epic usage rollup.** `server/epic-usage.ts` attributes spend to an epic twice: a usage record whose resolved task belongs to the epic counts as **child task** spend (exact, by worktree path, the same join the task table uses), and a record whose cwd is inside the epic's working directory and whose timestamp falls inside a recorded **epic agent cycle window** counts as **cycle** spend (an estimate). The Epic page shows the epic's own split for the last 7 days; `#/usage` lists every epic with spend next to its task slots.

The cap is enforced on the epic launch endpoints for humans too, not only for the agent: the fan-out risk is the same whoever clicks, and the setting is one field away on the same page. Dispatching an individual task from the Tasks page stays uncapped — that is one deliberate action on one task, not an epic fan-out.

Cycle windows are stored in a new `epic_agent_cycles` table (one row per launch, closed when the cycle ends or fails) because usage logs carry no session id: the only joins available are the cwd and the time range. The trade-off is honest but real — a human session in the epic's working directory during a cycle is counted as cycle spend, and a coordinator session that changes directory is missed. The Epic page and the Usage table both say the cycle number is an estimate, and child task spend stays exact.

Rejected alternatives: counting slots at dispatch time only inside the epic agent's own tooling (an agent could still fan out through the plain dispatch endpoint, and a human could too); a hard cap on all Corral dispatches (would throttle unrelated personal work); attributing cycle spend by working directory alone without windows (would claim every human session in that repo for the epic).
