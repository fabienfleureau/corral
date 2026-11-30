# A competitor's trust pitch, and what Corral should take from it

Read of a competitor's positioning site on 30 November 2026, mapped onto what
Corral already does. It is a commercial "decision execution infrastructure":
it argues that AI coding agents execute fast but without governance, so
leadership needs a policy layer above them. Its manifesto and "learn more"
pages are placeholders, so everything below comes from its landing page and FAQ.

The useful finding is that Corral already implements most of the mechanisms the pitch
is built on. The gaps are narrower than the sales pitch suggests: verifying
what an agent *claims*, keeping the human's intent on the record before work
starts, reading decisions back as a log rather than an event dump, and
expressing autonomy as policy.

## What the competitor claims

| Claim | Mechanism it rests on |
| --- | --- |
| The real problem is **trust**, not generation | 55 named agent failure modes: deception, silent failure, fabrication, post-hoc rationalisation, sycophancy, claiming success without validation, ignoring explicit constraints |
| Trust is mechanical, not prompt-shaped | A binding behavioural contract, hard guardrails in code ("a coder agent physically cannot submit changes that fail tests"), and adversarial doer/verifier pairs where no agent marks its own work complete |
| Decisions, not tickets, are the unit of work | A **decision graph**: every decision logged as Asked / Did / Reasoning, queryable by OKR or epic; a flat ticket summarises problems instead of settling them |
| The leader steers in real time | Approve, approve-with-changes, rescope, demand review, swap agent from a queue, propagating in seconds instead of weeks |
| Autonomy is dialled per scope | Per-OKR policy: autopilot, feature-gated, story-gated, approval-required, with two reviewer agents per task |
| Work must trace back to intent | Diagnose → strategize → structure → execute → prove → adapt; outcomes return to close the loop and update the next pass |

The pitch is also honest about one thing Corral should copy in its own words:
coding agents are execution tools, and the layer above them answers "should we
still build this, did the work drift from approved intent, who signed off on
this change". The commercial frame (per-OKR autopilot, board-ready audit,
15-minute onboarding) is enterprise governance; Corral is a personal work layer
and should not chase it.

## Where Corral already is

| Competitor mechanism | Corral today |
| --- | --- |
| Mechanical enforcement | The PR gate in [`server/pr.ts`](../../../server/pr.ts): a fresh PR stays orange until automated reviews pass, green needs answered or resolved threads, passing checks and a mergeable branch, and failing checks or conflicts are pushed back to the agent ([`skills/pr-loop.md`](../../../skills/pr-loop.md)). Stopped runs retry on a bounded budget before escalating ([ADR 0016](../../adr/0016-stopped-agent-retry-policy.md)) |
| Silent failure and "claiming success" | A run that stops without reporting is captured as a question item instead of sitting in progress forever ([`server/capture.ts`](../../../server/capture.ts)); a done report on a task with an open PR does not complete it ([ADR 0022](../../adr/0022-task-outcome-and-keep-open.md)); a PR report with no PR link becomes a digest ([`server/test/report-hygiene.test.ts`](../../../server/test/report-hygiene.test.ts)) |
| Adversarial review | One optional pre-PR reviewer per task, either a command or a delegate sub-agent on the other harness so the review is paid from that quota ([`server/reviewers.ts`](../../../server/reviewers.ts)) |
| Decisions on the record | Append-only task events ([`server/task-events.ts`](../../../server/task-events.ts)), an agent recap of the thread on the item being opened ([ADR 0031](../../adr/0031-inbox-item-recap-and-handoff.md)), redacted Markdown export ([ADR 0025](../../adr/0025-redacted-evidence-export.md), [ADR 0028](../../adr/0028-focused-task-actions.md)) |
| Steering surface | The inbox itself: one item at a time in focus mode, structured question batches, plan revisions with diff view, review comments and conflicts routed back to the agent, snooze, archive |
| Intent → structure | Epics whose design is versioned and whose amendments are proposed per unstarted ticket ([ADR 0001](../../adr/0001-jira-source-of-truth-for-epics.md), [ADR 0015](../../adr/0015-annotated-multi-repo-plan-revisions.md)); multi-repo spec plans that dispatch their children ([ADR 0023](../../adr/0023-approve-plan-dispatches-children.md)); Jira status driven forward from task lifecycle |
| Prove the outcome | Task outcome `merged` / `closed` / `reported` ([ADR 0022](../../adr/0022-task-outcome-and-keep-open.md)), KPI cycles with durable memory and goals ([ADR 0005](../../adr/0005-kpi-scheduling-and-memory.md)), the Improve page's stopped-run and PR-wait tables |
| Keep your stack | Jira one-way pull and delimited write-back, GitHub and GitLab through `gh` / `glab`, MCP over `POST /api/mcp` ([ADR 0004](../../adr/0004-agent-control-mcp.md), [ADR 0027](../../adr/0027-mcp-inbox-triage-tools.md)) |
| Observe-only risk labelling | `.corral/triage.json` tiers a PR routine or deep without touching readiness ([ADR 0019](../../adr/0019-pr-risk-triage-observe-only.md)) |

So "trust layer", "steering", "adversarial review" and "prove" are not missing
features. What is missing is the read-back: the competitor sells a *story about a
week* (reasons, sign-offs, drift, what changed because of a decision) that Corral's
data could produce and does not.

## Five ideas, cheapest first

### 1. Check a done report's claims against the PR

The gate verifies the PR, not the sentence. An agent can write "tests pass, only
touched docs" while CI is red and the diff changes a migration. Add a pure
helper that reads a done report for checkable claims (tests, changed areas, new
dependencies, migrations, docs) and compares them with the PR snapshot Corral
already stores; a mismatch adds a `claim vs evidence` warning to the item text.

This is the smallest concrete answer to the failure modes the pitch names, and it
stays observe-only like triage: it annotates the item, it does not change
`prReady()`.

Cost: one pure module plus a badge, table-driven tests, no new dependencies.
No ADR: it is a display of facts Corral already holds.

### 2. Capture intent before dispatch, show it next to the PR

The pitch's "pre-execution intent checkout" is the one omission that makes drift
unmeasurable: Corral stores the prompt, not what the human wanted to be true
when the work is reviewed. A new-task form field pair — "done looks like" plus a
short acceptance list — saved on the task, rendered on the PR item, quoted to
the pre-PR reviewer, and used as an extra triage reason.

Same rule the inbox recap follows
([ADR 0031](../../adr/0031-inbox-item-recap-and-handoff.md)): it describes what
is on record and never proposes, and the human writes the intent, so blanks
stay blank. Watch the conventions it
touches — if the reviewer prompt changes, [`docs/prompts.md`](../../prompts.md)
needs its row in the same PR.

Cost: additive column, form, item render, reviewer prompt. No ADR needed for
the field; an ADR if the reviewer starts failing a PR on a missing acceptance
item.

### 3. Read decisions back as a log, exportable

`task_events` is a debug trail. The recap added in
[ADR 0031](../../adr/0031-inbox-item-recap-and-handoff.md) describes one open
thread and is cleared once the item closes. What the human cannot get is a
week's read-back: which questions were answered, what the answer was, which PRs
that produced, which outcomes closed. A **Decisions** panel (Improve page or its own section)
grouped by week, each row question → answer → task → PR → outcome, with
copy-as-Markdown through the existing redaction.

Two payoffs beyond reporting: repeated questions become countable (the
improvement analysis can then propose a standing rule instead of a prompt
tweak), and the export gives the same evidence path the review loop already
uses.

Cost: read model over existing tables, no new storage. No ADR.

### 4. Two reviewers, and a visible disagreement

The strongest mechanism in the pitch is that no agent marks its own work complete.
Corral runs at most one reviewer, usually on the same harness and quota as the
author. Allow a second reviewer, defaulting to the delegate on the other
harness, and when the two findings differ on the same file or hunk, list the
disagreement first on the PR item.

The delegate mechanism already exists; what changes is what "orange until
automated reviews pass" means, so this needs an ADR recording the cost argument
(second review on the other quota) and the failure mode (two reviewers agreeing
on something wrong is not more true).

Cost: reviewer plumbing, findings diff, ADR.

### 5. Policy per repo risk, instead of per task

The competitor dials autonomy per OKR. Corral's equivalent knobs are per task, while the
stable signal it already computes is per repo and per diff (`.corral/triage.json`).
Extend that file into a policy: routine paths may skip the pre-PR reviewer or
auto-answer review comments, deep paths always run the second reviewer, and a
new dependency or migration path always escalates.

Dispatch, approval and merging stay human-owned — that boundary is binding, and
the competitor's autopilot is exactly the part not to copy. Only the automatic parts
of the loop become configurable.

Cost: policy parsing, more branches in the PR loop, an ADR plus a product call
on how much of the loop a file may switch on.

## What not to copy

- **Per-OKR autopilot and approval gates inside the delivery loop.** Corral is
  explicit that dispatch, agent replies and merges are human-owned; copying
  autopilot would turn a personal work layer into a policy engine it cannot
  audit (single shared token, no roles, one process).
- **The decision graph as a data model.** "Every artifact an API" assumes a
  durably queued multi-process service. Corral owns coordination and omnigent
  owns execution; a graph store would be a second source of truth. The useful
  part is the read-back in idea 3, not the schema.
- **Failure-mode contracts written into prompts.** Corral's guarantees are
  mechanical (gate, retries, captured fallbacks) and its prompt text is
  registered and tested. A 55-row taxonomy is documentation, not enforcement.
- **Enterprise surfaces:** board audit, compliance export, methodology badges,
  pilot funnel. Out of scope per the README's current-scope note.

## Order to try

1. The claim check: it changes no product decision and is visible on the next
   review.
2. Intent capture, then the decision log: both are additive read/write of data
   the human already produces.
3. Two reviewers and per-repo policy last: each needs an ADR and a decision
   about what the orange gate means.

Sources: [architecture](../../architecture.md) ·
[product guide](../../product-guide.md) ·
[decision records](../../adr/README.md)
