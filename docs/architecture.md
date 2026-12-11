# Architecture

[Product](../README.md) · [Decision records](adr/README.md) · [API contract](../API.md)

Corral is the work layer: tasks, questions, approvals, and PR readiness.
omnigent is the agent layer: sessions, harnesses, worktrees, and model routing.
This is a single-process local application, not a distributed job platform.

## System context

```mermaid
flowchart LR
    Human[Developer] --> UI[React UI]
    CLI[Corral CLI] --> HTTP[HTTP API and SSE]
    UI --> HTTP
    subgraph Corral[Corral Node process]
        HTTP --> Work[Dispatch and capture]
        HTTP --> PR[PR review loop]
        HTTP --> Epic[Epics and Jira sync]
        Work --> DB[(SQLite)]
        PR --> DB
        Epic --> DB
        Work --> Worker[WorkerBackend]
        PR --> Worker
    end
    Worker --> Omnigent[omnigent: agents and worktrees]
    PR --> Git[GitHub / GitLab via gh / glab]
    Epic --> Jira[Jira REST API]
    Omnigent -->|events polled by adapter| Work
    Omnigent -->|agent reports over HTTP| HTTP
```

SSE carries update notifications back to the browser; the UI reads current state
through the API. The diagram groups responsibilities, not separate services.

## Responsibilities and integration boundaries

| Area | Code and responsibility |
|---|---|
| Composition | [`server/index.ts`](../server/index.ts) loads config, constructs storage, backend and services, starts HTTP, and schedules refreshes |
| Browser | [`web/src/api.ts`](../web/src/api.ts) is the HTTP/SSE client; [`web/public/sw.js`](../web/public/sw.js) caches the shell and last-known API responses |
| HTTP | [`server/api.ts`](../server/api.ts) authenticates API requests, handles routes and serves `web/dist`; [`API.md`](../API.md) describes the contract |
| Dispatch | [`server/dispatch.ts`](../server/dispatch.ts) assembles prompts and attachments, selects a base and requests an agent session |
| Agent execution | [`server/worker.ts`](../server/worker.ts) defines `WorkerBackend`; [`server/omnigent.ts`](../server/omnigent.ts) implements it, including polling, event normalization, Antigravity's unattended launch args ([ADR 0014](adr/0014-antigravity-permission-bypass.md)), and passive local `agy` status verification via [`server/antigravity-status.ts`](../server/antigravity-status.ts) ([ADR 0024](adr/0024-antigravity-local-status-probe.md)) |
| Inbox lifecycle | [`server/capture.ts`](../server/capture.ts) turns backend events and agent reports into actionable items, runs bounded automatic retries for stopped sessions ([`server/stopped-retry.ts`](../server/stopped-retry.ts), [ADR 0016](adr/0016-stopped-agent-retry-policy.md)), parks temporary quota caps and resumes them on provider headroom ([`server/usage.ts`](../server/usage.ts), [ADR 0035](adr/0035-quota-aware-pause-and-auto-resume.md)) and handles completion/fallbacks |
| PR lifecycle | [`server/pr.ts`](../server/pr.ts) discovers and refreshes task PRs, computes readiness, classifies observe-only risk triage ([`server/pr-triage.ts`](../server/pr-triage.ts), [ADR 0019](adr/0019-pr-risk-triage-observe-only.md)), tracks an observe-only CI recurrence readout per head ([`server/pr-ci-recurrence.ts`](../server/pr-ci-recurrence.ts), [Liza study](superpowers/specs/2026-11-30-liza-corral-study.md)), tests a done report's claims against the PR's checks and changed paths ([`server/claim-check.ts`](../server/claim-check.ts), display only), and returns comments, conflicts and failing CI checks to agents |
| Platform listing | [`server/pulls.ts`](../server/pulls.ts) lists GitHub/GitLab PRs; [`server/repos.ts`](../server/repos.ts) handles git repositories; subprocesses use [`server/exec.ts`](../server/exec.ts) |
| Jira and epics | [`server/jira.ts`](../server/jira.ts) handles Jira HTTP; [`server/jira-status.ts`](../server/jira-status.ts) advances lifecycle stages; [`server/epic.ts`](../server/epic.ts) syncs epic metadata, Jira child tickets (`epic_tickets`) and dependency links without creating Corral tasks ([ADR 0018](adr/0018-epic-agent-creates-tasks.md)); [`server/epic-orchestration.ts`](../server/epic-orchestration.ts) coordinates epic launch; [`server/epic-agent.ts`](../server/epic-agent.ts) runs opted-in autonomous epic implementation cycles with workspace memory in `.corral/epic-<key>-memory.md` ([ADR 0017](adr/0017-epic-autonomous-agent.md)) and operates real Corral tasks (creating, launching/dispatching, instructing, checking PRs and moving statuses) via Corral's HTTP API ([ADR 0020](adr/0020-epic-agent-operates-corral-tasks.md)); a cycle that flags clarifications, problems, missing specs or fails raises one deduplicated `escalation` inbox item whose reply becomes the next cycle's one-time instruction ([ADR 0032](adr/0032-epic-agent-inbox-escalation.md)) [`server/epic-cap.ts`](../server/epic-cap.ts) counts the epic's running tasks and refuses a launch past `maxConcurrentTasks`, and [`server/epic-usage.ts`](../server/epic-usage.ts) rolls spend up per epic (child tasks exact by worktree, agent cycles estimated from the working directory and each cycle window) ([ADR 0036](adr/0036-epic-agent-concurrency-and-usage.md)) |
| Persistence | [`server/db.ts`](../server/db.ts) owns schema, migrations and queries; [`server/task-events.ts`](../server/task-events.ts) records task history |
| Merging tasks | [`server/task-merge.ts`](../server/task-merge.ts) validates a merge, builds the deterministic digest of the absorbed tasks and writes it into the merged task's description at creation (no LLM call, no dispatch-time injection), then links and archives the sources ([ADR 0030](adr/0030-merge-tasks-into-one.md)) |
| Fork and tangent | [`server/task-fork.ts`](../server/task-fork.ts) builds a fork's prompt (a second `code` task branched from the source's own branch, with its description and handoff) and a tangent's (a read-only `ops` task on the source's worktree or folder), links both back to the source and writes the prompt into the new task's description at creation; `skills/tangent.md` is the tangent's dispatch convention ([ADR 0034](adr/0034-fork-task-and-tangent-side-thread.md)) |
| Agent instructions | [`skills/`](../skills) holds injected conventions; [`docs/prompts.md`](prompts.md) registers file-based and inline prompts |
| KPI monitoring | [`server/kpi.ts`](../server/kpi.ts) schedules opted-in, independent KPI analysis cycles, collects typed evidence from worker outcomes, keeps a bounded report memory, the measurement history and an optional goal baseline in SQLite and a per-KPI note in the working directory ([ADR 0005](adr/0005-kpi-scheduling-and-memory.md), [ADR 0008](adr/0008-kpi-memory-file.md)); a cycle's agent comes from a configured favorite and an arbitrary working directory ([ADR 0007](adr/0007-kpi-favorite-and-working-directory.md)) |
| KPI artifacts | [`server/kpi-artifact.ts`](../server/kpi-artifact.ts) turns saved KPI reports into a private Claude artifact request with the sections chosen on the page; it dispatches an `ops` task so the URL comes back through the inbox ([ADR 0013](adr/0013-kpi-status-artifacts.md)) |
| Evidence export | [`shared/redacted-markdown.ts`](../shared/redacted-markdown.ts) redacts local paths, credentials and shell transcripts in the browser; the inbox and task history copy the result, with no download or export endpoint and nothing uploaded ([ADR 0025](adr/0025-redacted-evidence-export.md), [ADR 0028](adr/0028-focused-task-actions.md)) |
| Agent control | [`server/agent-control.ts`](../server/agent-control.ts) exposes seven MCP tools (`corral_next`, `corral_create_task`, `corral_instruct`, `corral_inbox_list`, `corral_item_detail`, `corral_snooze_item`, `corral_ack_item`) through `POST /api/mcp` ([ADR 0004](adr/0004-agent-control-mcp.md), [ADR 0027](adr/0027-mcp-inbox-triage-tools.md)); dispatch, agent replies, and merges remain human-owned |
| Improvement metrics | [`server/improvement-metrics.ts`](../server/improvement-metrics.ts) derives Improve-page metrics from aggregate queries over `metrics_events`, `items` and `tasks`, so evidence caps never skew them; [`server/improvement-evidence.ts`](../server/improvement-evidence.ts) embeds them in the improvement digest. The stopped-run rate counts the `task.stopped_escalated` marker that capture records on every escalation; the PR wait split reads `task.dispatched`, `item.ready_for_review` and the PR item's resolution |
| Worktree cleanup | [`server/worktree-cleanup.ts`](../server/worktree-cleanup.ts) decides when a terminal task no longer needs its worktree and asks `WorkerBackend.releaseWorktree` (or `cleanup` when the backend cannot keep the session); an open PR item holds the branch, and a sweep after PR sync retries leftovers ([ADR 0012](adr/0012-terminal-tasks-release-worktrees.md), [ADR 0040](adr/0040-finished-task-keeps-its-session.md)) |
| Session cleanup | [`server/session-cleanup.ts`](../server/session-cleanup.ts) periodically diagnoses why Corral-owned omnigent sessions remain live and archives/cleans confirmed orphans while ignoring external sessions and active or open-PR work ([ADR 0026](adr/0026-scheduled-orphaned-session-cleanup.md)) |

`WorkerBackend` is an explicit interface that tests can replace with a fake.
Platform modules are integration boundaries, but they are not all interchangeable
adapters behind a common interface. In particular, `api.ts` combines transport
and application orchestration, and `pr.ts` combines provider access and lifecycle
policy. Documenting these limits does not remove their coupling; extract code
when a concrete change needs a narrower responsibility.

## A task from dispatch to review

1. The API stores a task, or imports it from Jira, or creates one that merges
   earlier tasks on the same topic: that merge summarizes each absorbed task in
   the new description, and the absorbed rows become archived sources. A fork or
   a tangent is created the same way, from an existing task: the fork branches
   from that task's own branch, the tangent reads its worktree read-only, and
   both carry the new prompt in their description from creation.
   Dispatch assembles its prompt, convention files, optional reviewer command,
   settings, and attachments.
2. `dispatchTask` asks `WorkerBackend.start` for a session. Unified tasks ([ADR 0042](adr/0042-unified-task-workflow.md)) run `Interview` and `Planning` read-only in place (`git: null`) and create their worktree on demand at `startBuildingSession` when transitioning to `Building` (or `Docs` in a `repo`). `Direct` tasks create their worktree at initial dispatch. Review and ops tasks have their own completion contracts without PRs.
3. Backend events enter `CaptureEngine`. Agents can also submit structured
   reports to `/api/reports` (`question` with optional `checklist_status`, `agreement`, `plan`, non-blocking `progress`, `wait`, `done`). Questions, agreements, and plans become inbox items; `progress` updates `tasks.progress_json` passively.
4. A human answer travels through the backend to the agent. State changes are
   persisted and broadcast through the SSE hub. The inbox can show one item at
   a time (focus mode, [ADR 0029](adr/0029-inbox-focus-view.md)), resuming the
   decision and next step the human saved on that item; the note is the human's
   own, and `next-step` is the only route that writes it.
5. A reported or discovered PR enters the refresh loop. Reviews and conflicts
   are sent to the agent for another turn. Refreshing a task does not mean it
   is ready: `prReady` evaluates its current checks, threads and mergeability.
   Named GitHub checks that fail on three distinct observed heads add a
   readout to the PR item; it is evidence for the human, not a retry trigger.
6. A fresh PR stays orange until automated reviews pass. Green means ready for
   human review. Human approval determines the separate ready-to-merge label.
   Merging completes the task and archives its items; Corral does not merge it.
   An agent's done report, or the end of its session, does not complete a task
   whose PR is open: the PR sync settles it and records its `outcome`
   ([ADR 0022](adr/0022-task-outcome-and-keep-open.md)).
   The first sync that sees the merge records its time and the gate's last
   open snapshot on the task (`merged_ms`, `merge_readiness`).
7. A done or archived task with no open PR item asks the backend to release its
   worktree; the omnigent backend archives the session and removes the worktree
   directory, so the item that reports the work still links to a readable
   transcript ([ADR 0040](adr/0040-finished-task-keeps-its-session.md)). The
   sweep after PR sync retries leftovers and failed removals.

Polling runs in this process: the PR loop is scheduled every two minutes and
pull listings every three minutes in `index.ts`. Provider rate limits, failures,
agent connectivity and application uptime therefore affect freshness. Stored
snapshots are not a guarantee that an external platform has not changed.

## Data ownership and persistence

SQLite holds tasks, inbox items, repository registrations, task events, metrics,
and epic execution/design history. Its default path is
`~/.local/share/corral/corral.db`; configuration lives separately in
`~/.config/corral/config.json`. See [`server/config.ts`](../server/config.ts).

Schema evolution uses additive migrations in `Db.migrate()`. Existing database
files must remain readable when a version adds fields. Task events form an
append-only history; this is not an event-sourced system that reconstructs every
piece of state from an event log. Local SQLite keeps deployment small, but the
synchronous database API and background work share the Node process.

Jira owns epic tickets and dependency links. Corral owns execution and design
history; validated design/amendment updates replace only Corral's delimited
blocks in Jira descriptions. Status transitions move forward. See
[ADR 0001](adr/0001-jira-source-of-truth-for-epics.md).
An unblocked epic task waits for explicit launch, per
[ADR 0002](adr/0002-epic-tasks-start-from-epic-page.md).

## Trust and operational limits

The default listener is `127.0.0.1:4787`. API access uses a shared bearer token,
query token or browser cookie, except for the health endpoint. The initial
access URL sets an `HttpOnly`, `SameSite=Strict` cookie and redirects to remove
the token. This is local access control, not user identity, roles or tenant
isolation; the server provides HTTP rather than a public HTTPS deployment.

The MCP route uses that same token: it narrows what a voice agent sees, not
the credential's reach. Per [ADR 0004](adr/0004-agent-control-mcp.md), its tools
never dispatch a task or answer an inbox item.

Agents, platform CLIs, and Jira use the privileges of configured accounts.
Ticket and review text is untrusted input, including when passed to an agent;
[`server/test/untrusted-data.test.ts`](../server/test/untrusted-data.test.ts)
checks the prompt boundary. The shareable Markdown from inbox reports and task
history is redacted in the browser; the verbatim agent context drawer is not
exported, and the human still reviews the text before pasting it elsewhere
([ADR 0025](adr/0025-redacted-evidence-export.md), [ADR 0028](adr/0028-focused-task-actions.md)). Local storage and offline
browser caches can hold work content. Do not use a live account or real data
for demo captures.

There is no durable external queue or multi-process scheduler. A restart
interrupts in-process work, and config file changes require a restart. Server
changes also require a restart; a web build is served on the next request.
These constraints define the current personal deployment scope.

## Evidence and future changes

The [Liza study](superpowers/specs/2026-11-30-liza-corral-study.md) examines
repeated CI failures, PR handoffs, and review practices for Corral.

[`server/test/core.test.ts`](../server/test/core.test.ts) exercises dispatch,
readiness and capture using temporary databases and a fake backend.
Dedicated suites cover epic launch, Jira block ownership, PR refresh, and
untrusted data. [`AGENTS.md`](../AGENTS.md#repeatable-ui-screenshots) describes
the isolated screenshot fixture. Automated checks do not replace a live
integration smoke test when changing a provider boundary.

For a consequential new boundary or technology choice, write an
[ADR](adr/README.md) in the same PR and update this page if the architecture
changes. Record alternatives and consequences from that actual decision;
existing implementation details here are not reconstructed historical ADRs.

## Benchmarks (`server/benchmark.ts`, ADR 0041)

Model and harness benchmarks live in dedicated `benchmark_*` SQLite tables
(`benchmark_suites`, `benchmark_tasks`, `benchmark_runs`,
`benchmark_attempts`, `benchmark_judgments`, `benchmark_repo_settings`) so
synthetic replay runs never pollute `tasks`, `items`, `terminals`, or
`#/improve` metrics. `BenchmarkRunner` runs each candidate in a throwaway
detached git worktree (`git worktree add --detach`) via `WorkerBackend` with
`taskId: null` and `git: null`, captures `git diff`, runs optional
deterministic verification checks, and scores non-empty diffs using a blind
2–3 judge panel over `WorkerBackend` on a 4-dimension rubric. A run's
`concurrency` is filled from `harness | provider | model` lanes
(`BenchmarkLaneQueue`) so parallel attempts hit different rate-limit budgets
before any lane stacks ([ADR 0043](adr/0043-benchmark-lane-aware-concurrency.md)).
