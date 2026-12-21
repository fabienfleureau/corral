# Architecture decision records

[Architecture](../architecture.md) · [Contributing](../../CONTRIBUTING.md)

ADRs explain consequential product and engineering choices: the context, what
we chose, and why. They preserve reasoning that the code alone cannot show.
They are required when a change makes or revisits such a decision.

## Decisions

| Record | Status | Topic |
|---|---|---|
| [0001](0001-jira-source-of-truth-for-epics.md) | Accepted | Jira owns epic tickets; Corral writes delimited blocks |
| [0002](0002-epic-tasks-start-from-epic-page.md) | Accepted | Epic tasks wait for explicit launch from the Epic page |
| [0003](0003-record-consequential-decisions.md) | Accepted | Record consequential decisions in the same PR |
| [0004](0004-agent-control-mcp.md) | Proposed | Agent control uses three MCP tools on the Corral HTTP server |
| [0005](0005-kpi-scheduling-and-memory.md) | Proposed | Corral owns KPI schedules and analysis memory (memory refined by 0008) |
| [0006](0006-omnigent-project-cleanup.md) | Proposed | Archive detaches the session and removes its empty omnigent project |
| [0007](0007-kpi-favorite-and-working-directory.md) | Proposed | KPI cycles use a favorite and a working directory |
| [0008](0008-kpi-memory-file.md) | Proposed | KPI research memory lives in the working directory |
| [0009](0009-interview-working-directory.md) | Proposed | Interviews accept a folder or git repo; docs mode uses a PR only in a repo |
| [0010](0010-killed-jira-tickets.md) | Proposed | Killed Jira tickets are terminal, not merged |
| [0012](0012-terminal-tasks-release-worktrees.md) | Proposed (session kept, see 0040) | Terminal tasks release their worktree and branch |
| [0013](0013-kpi-status-artifacts.md) | Proposed | KPI status artifacts run as Claude tasks |
| [0014](0014-antigravity-permission-bypass.md) | Proposed | Antigravity sessions run with permission bypass |
| [0015](0015-annotated-multi-repo-plan-revisions.md) | Proposed | Annotated revisions and revision-pinned approval for multi-repo plans |
| [0016](0016-stopped-agent-retry-policy.md) | Accepted | Bounded automatic retries for stopped dispatched agents before inbox escalation (pause semantics refined by 0035) |
| [0017](0017-epic-autonomous-agent.md) | Proposed | Opted-in autonomous epic implementation agent modeled after KPI cycles |
| [0018](0018-epic-agent-creates-tasks.md) | Proposed | Epic import stores Jira child tickets without creating tasks; the epic agent creates tasks in the right repo and agent |
| [0019](0019-pr-risk-triage-observe-only.md) | Proposed | Observe-only risk triage for PR inbox items |
| [0020](0020-epic-agent-operates-corral-tasks.md) | Proposed | Opted-in epic agent operates through real Corral tasks (create, launch/dispatch, instruct, PR check, status/Jira sync) like a human |
| [0021](0021-flag-repeatedly-snoozed-items.md) | Proposed | Count snoozes and flag items snoozed 2+ times, observe only |
| [0022](0022-task-outcome-and-keep-open.md) | Proposed | A done report on a task with an open PR keeps the task open until the PR merges or closes; tasks record an outcome (merged, closed, reported) |
| [0023](0023-approve-plan-dispatches-children.md) | Proposed | Approving a multi-repo plan creates and dispatches child code tasks directly |
| [0024](0024-antigravity-local-status-probe.md) | Proposed | Verify idle Antigravity sessions against local `agy` Connect-RPC status |
| [0025](0025-redacted-evidence-export.md) | Superseded by 0028 | Browser-side redaction rules for copied Markdown evidence |
| [0026](0026-scheduled-orphaned-session-cleanup.md) | Proposed | Scheduled analysis and cleanup of orphaned Corral-owned omnigent sessions |
| [0027](0027-mcp-inbox-triage-tools.md) | Proposed | MCP exposes inbox triage inspection and soft triage actions |
| [0028](0028-focused-task-actions.md) | Proposed | Task actions sit in an overflow menu; new tasks start from a task description |
| [0029](0029-inbox-focus-view.md) | Superseded by 0031 | Opt-in inbox focus view: one item at a time, resuming the human's saved decision and next step |
| [0030](0030-merge-tasks-into-one.md) | Proposed | Merging several tasks into one new task that carries their work |
| [0031](0031-inbox-item-recap-and-handoff.md) | Accepted | An item carries an agent recap of its thread and can be handed off as a dispatched task |
| [0032](0032-epic-agent-inbox-escalation.md) | Proposed | Epic agent cycles escalate clarifications, problems, missing specs and failures to one deduplicated inbox item; the reply is the next cycle's instruction |
| [0033](0033-task-level-reminders-and-agent-waits.md) | Proposed | Deliberate reminders on items and tasks, and agent wait reports that park work with a wake-up (self-waking refined by 0037) |
| [0034](0034-fork-task-and-tangent-side-thread.md) | Proposed | Fork a task as a second attempt on its own branch; ask a tangent as a read-only side thread |
| [0035](0035-quota-aware-pause-and-auto-resume.md) | Accepted | Temporary quota/rate limits park the task as paused_quota and auto-resume on headroom; auth/billing stays fatal |
| [0036](0036-epic-agent-concurrency-and-usage.md) | Proposed | Epic agent concurrency cap on launches, and per-epic usage rollup with cycle spend estimated |
| [0037](0037-self-waking-agent-waits.md) | Proposed | Self-waking agent waits pair `kind: "wait"` with omnigent's durable `sys_timer_set` and clear on resume |
| [0038](0038-warm-paper-design-language.md) | Proposed (dark palette superseded by 0039) | Warm paper and charcoal palette, tiered tactile controls, and self-hosted JetBrains Mono; no longer mirrors omnigent's dark palette |
| [0039](0039-cool-slate-dark-theme.md) | Proposed | Dark theme maps onto omnigent's dark tokens: near-black slate grounds, near-white primary, blue accent |
| [0040](0040-finished-task-keeps-its-session.md) | Proposed | Releasing a finished task's worktree archives its session instead of deleting it, and the inbox stops linking to a session the backend no longer has |
| [0041](0041-model-harness-benchmarks.md) | Accepted | Native model/harness benchmarks in isolated `benchmark_*` tables, throwaway detached worktrees, and blind multi-judge LLM-as-Judge scoring |
| [0042](0042-unified-task-workflow.md) | Accepted | Unified composable task workflow replacing Code change, Multi-repo, and Grill me with staged execution and upfront decision-making |
| [0043](0043-benchmark-lane-aware-concurrency.md) | Proposed | Benchmark concurrency spreads over harness/provider/model lanes before stacking one (refines 0041) |
| [0044](0044-benchmark-reliability-holdouts-and-judge-hardening.md) | Proposed | Benchmark setup commands, holdout tests, cost per pass and pass@k, independent repo-grounded judges, A/B duels and panel calibration (refines 0041) |

Records 0001 and 0002 predate this index and retain their original concise text.
Their status here reflects the repository's existing product rules.

## When a record is required

Use an ADR when the decision has a meaningful reversal cost, needs context to
make sense to a future maintainer, and involves real alternatives. Examples:

- Changing the ownership boundary between Corral and omnigent or Jira.
- Choosing storage, an execution backend, or an integration pattern with
  lasting coupling.
- Changing established launch, approval or PR readiness semantics.
- Replacing a previously accepted decision.

A copy fix, routine bug fix, test addition or mechanical extraction does not
need an ADR unless it makes one of these decisions. Do not create records just
to justify an implementation detail or backfill imaginary historical debates.

Every PR must reference the applicable ADR(s), or provide a specific reason why
no ADR is needed. An existing record suffices when the change implements an
already recorded choice. Reviewers enforce relevance and reasoning; a template
or CI check cannot decide whether an architectural change was omitted.

## Writing and maintaining a record

1. Copy [template.md](template.md). Choose the next unused four-digit number
   and a lowercase slug: `NNNN-short-decision.md`, starting at `0001`.
   Check for parallel PRs allocating the same number before merging.
2. Write the actual context, decision and reason. A title and a short paragraph
   can be enough. Include alternatives and consequences where they explain a
   real trade-off. Link to implementation or the PR when useful.
3. Add the record to this index in the same PR. New choices start **Proposed**
   and become **Accepted** through human review and merge. A decision explicitly
   approved before implementation may already be marked Accepted.
4. Correct factual errors in place. To change a decision, add a new record and
   mark the previous one **Superseded by ADR NNNN**, with a link. Use
   **Deprecated** when it no longer applies without a replacement. Keep old
   filenames and the reasoning available; never renumber records or reuse IDs.
5. Run `npm run check:adr`.

The validator checks names, unique nonzero IDs, titles, nonempty bodies, and
index links. It accepts paragraph-only records; it does not require boilerplate
sections, determine whether the decision is wise, or enforce GitHub branch
protection. CI runs it alongside tests, types, and the build.
