# Epic agent cycles escalate to the inbox

Status: Proposed

[ADR 0017](0017-epic-autonomous-agent.md) and [ADR 0020](0020-epic-agent-operates-corral-tasks.md) gave each epic an opted-in autonomous implementation agent. A cycle that reported clarifications, problems, missing specs or that failed only surfaced on the Epic page: the human had to be on that page to notice, and the only way to answer was the one-time instruction form there. An agent blocked on an unanswered question therefore waited indefinitely, and the epic page carried the whole signal.

A finished cycle now raises one **inbox item** instead. The item is created when the cycle reported clarifications, problems, missing specs, or when the cycle failed (`run_state = 'failed'`), and it is deduplicated per epic: the open item is updated by later flagged cycles and resolved by a clean one, so the inbox never accumulates a per-cycle backlog. The policy is configurable per epic — `blockers_only` (default), `every_cycle`, `off` — and stored with the agent settings, so an epic that wants a report on every cycle can have one and an epic that wants silence can have it.

Answering the item feeds the epic agent: the reply becomes the next cycle's one-time instruction (the same mechanism as the Epic page form, [ADR 0017](0017-epic-autonomous-agent.md)) and starts that cycle. When a cycle is already running the reply is queued in `epic_agents.pending_instruction` and consumed by the next launch, so an answer is never dropped and a running cycle is never interrupted.

The alternative was to keep only the Epic page surface and add a notification. It would leave the answer path on a page the human has to visit, and Corral already owns the "what needs a human" queue, item lifecycle and reply path. The trade-off is a second producer of inbox items whose lifecycle differs from captured questions: an escalation item has no terminal, so its reply is routed to the epic agent instead of `WorkerBackend.send`, and a later clean cycle can resolve it without a human reply. That routing is explicit in `POST /api/items/:id/reply`, keyed on `kind = 'escalation'` and the `epic-agent:<epicId>` source ref.
