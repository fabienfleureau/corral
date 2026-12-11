# Glossary

**Epic**
A piece of complex work split into ordered tasks, possibly across several repositories, lasting several days. Mirrors a Jira epic; Jira is its source of truth, and Corral stays in sync with it after creation. Carries a versioned design.
_Avoid_: Chantier, plan (a Plan belongs to a Task; an Epic carries a living Design).

**Design**
The living agreement of an Epic (contract between its repositories, decisions). Versioned: a revision shows which tasks it impacts. Only the current version is reflected in the Jira epic; older versions are history.
_Avoid_: contract (the contract is one part of a design).

**Task**
The unified unit of work in Corral, targeting a git repository, a multi-repo parent folder, or a plain folder, and moving through composable Stages. A task may stand alone or belong to an Epic (mapped to a Jira ticket).
_Avoid_: Session (a Session is an omnigent agent run).

**Stage**
The current phase of a Task's lifecycle: Draft, Interview, Agreement, Planning, Awaiting approval, Building, or Done.

**Agreement**
The confirmed summary of decisions, excluded scope, and risks produced at the end of an Interview. Serves as the handoff into Planning, documentation writing, or Building.

**Plan**
A structured, versioned proposal for a Task (human summary and execution steps, plus cross-repo contract and sub-tasks in multi-repo mode) submitted for human approval before Building. Distinct from an Epic's living Design.

**Challenge depth**
Per-domain rigor setting (Light, Balanced, or Deep across Product, UX/UI, Planning, and Technical) that governs how thoroughly an Interview probes decisions.

**Dependency**
A "blocked by" relation between two tasks, taken from the Jira issue links. A task is unblocked when the prerequisite's PR is green and ready (or merged, or its ticket is Done in Jira). An unblocked task waits on the Epic page until a human launches it.

**Precondition**
A condition written in a ticket that is not a Jira link (for example "library X is built"). The agent checks it before starting; if unmet, the task waits for the human.

**Amendment**
A change to one task after a Design revision, proposed by an agent, validated by the human, and written into a delimited block of the Jira ticket. Replaces the previous amendment; never accumulates.

**Impacted task**
A task not yet merged that was started on an older Design version than the current one.

**Retry**
A task the human created with the same label as one archived or failed in the previous 24 hours, in any repo or harness (`retry_of`). Distinct from the automatic stopped-agent retry of ADR 0016, which retries a stopped run on the same task.

**Probable repeat**
A new task whose label nearly matches a task already done in the same repo (`repeat_of`): the same symptom is probably back.

**Merge**
One task that absorbs several tasks opened on one topic and carries what they did in its description (`merged_from`), so the work continues from that state instead of starting over. The absorbed tasks are superseded (`merged_into`) and archived.
_Avoid_: combine, squash (that is a git operation, not this).

**Recap**
An agent's reconstruction of one inbox item's thread — what it asks, what is established, what is still pending, and the state of its task and PR — that the human reads instead of re-reading the item. It describes the thread and never proposes what to do (design: [ADR 0031](docs/adr/0031-inbox-item-recap-and-handoff.md)).
_Avoid_: summary (the one-sentence `summary` shown in lists), next step (the human note ADR 0031 removed).

**Handoff**
Turning one inbox item into a dispatched task: an agent drafts the prompt from the item body and its recap, the human reviews it, and the task keeps the item's recap and final prompt as its record (design: [ADR 0031](docs/adr/0031-inbox-item-recap-and-handoff.md)).
_Avoid_: dispatch (the act; a handoff is the whole move from item to task).
