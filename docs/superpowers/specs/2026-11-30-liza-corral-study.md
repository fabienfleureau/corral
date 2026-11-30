# What Corral can borrow from Liza

Start by showing when the same CI check keeps failing across PR revisions. The
reviewer can then see where the agent is stuck, open the relevant CI runs, and
decide whether to intervene. That is the priority agreed in the earlier Corral
discussion. The alert threshold and any effect on retries remain open.

Liza runs a delivery pipeline with separate authors and reviewers, a Go
supervisor, and shared YAML state. Corral coordinates Jira work, dispatch, and
human review. Omnigent owns agent execution and sessions. Liza's review and
recovery practices fit at that boundary. Its supervisor, blackboard, role
pipeline, behavioral contract, and automated merges belong to its own execution
model. [Liza overview][liza] · [Corral architecture](../../architecture.md)

This study builds on the [earlier trust review](2026-11-30-competitor-teardown.md)
with Liza's source, decision records, and integration tests. Findings are based
on static inspection at the linked revision. Liza's maintainers report
self-hosting experience and list reviewer accuracy, human intervention frequency,
and cost to production-ready among the outcomes still to be measured
independently. [Evidence and limits][limits]

## First experiment

Liza asks agents to stop and reconsider when the same fix is proposed twice
without new reasoning. Its planning circuit breaker also has a narrower
mechanical signal. An integration test trips it after four recorded planning
rejections and leaves it clear after three. Both make repetition visible at the
point where intervention can help. [Liza stop triggers][hardening] ·
[Planning churn test][churn]

Corral already bounds automatic CI messages per head SHA and deduplicates failure
signatures. A new SHA gets its own budget. The PR snapshot records the latest
observation, and task history records deliveries to the agent. Neither gives the
reviewer a sequence of distinct heads where a check failed. GitHub supplies named
checks and CI URLs when available. GitLab currently exposes an aggregate pipeline
status through this path. [PR loop](../../../server/pr.ts) ·
[Stopped-run policy](../../adr/0016-stopped-agent-retry-policy.md)

A proposed pilot would annotate the existing PR item once per episode when a
named GitHub check has conclusively failed on three consecutive observed heads.
Show the check, abbreviated SHAs, and available CI links. For example, if
`build` fails on A, B, and C, repeated polls or reruns of C still count as one
head. Use a stable check identity where the provider exposes one, since workflows
can share check names. A confirmed pass, including a successful rerun, ends the
episode. A head with a missing, pending, or ambiguous result cannot establish
consecutive failures across that head. Show the observed SHAs, since Corral can
miss a pushed revision between polls.
A repeated check can have different causes, including flakes. Count missing data
and review a sample of alerts before choosing a permanent threshold.

Keep the pilot observe-only, following
[ADR 0019](../../adr/0019-pr-risk-triage-observe-only.md). A readout on the
existing PR item would preserve the retry budget and readiness gate while testing
whether the evidence helps the reviewer. GitLab job-level coverage would require
job data. A pause on further retries would require a separate product decision.
Useful fixture cases include duplicate polls, a rerun that turns green, a missing
check on an intermediate head, a renamed check, and GitLab's aggregate failure.

## Other ideas to evaluate

| Idea | What Corral could try | Cost or limitation |
| --- | --- | --- |
| Handoff history | Preserve a short history of attempts for a fresh PR follow-up session. Start with the revision, what was tried, what worked, the failure still open, and the next step. Corral already passes the latest handoff to the new session. Liza records structured events on context exhaustion, submission, and completion. [Liza ADR 0049][handoff] · [Corral PR loop](../../../server/pr.ts) | Keep recent entries and cap prompt size. Record important transitions so routine retries require little agent effort. |
| Review disagreement | Ask for a concrete failure path and a closure condition on a blocker. Give the author a clear way to contest a remedy and make an unresolved disagreement visible to the human. A reply from a different author already counts as an answer on GitHub. [Liza ADR 0123][review] · [Corral PR loop](../../../server/pr.ts) | Start with guidance and observed examples. Any change to which threads block readiness needs a product decision. |
| Cost to reach review | Extend Improve's PR wait split with PR follow-up rounds and explicit human answers or interventions. Show time to first readiness, subsequent rework, and attributable model usage with coverage. [Liza metric][liza] · [Corral PR wait metrics](../../../server/improvement-metrics.ts) | Elapsed time and intervention counts are proxies. Report them alongside model usage and keep open PRs visible as unfinished cases. |
| Independent plan review | Offer a second reading of a multi-repo plan before approval. A reviewer could point out that a client ticket depends on an API its server ticket never delivers. Pin feedback to the submitted plan revision. [Liza's artifact review][liza] · [Corral ADR 0015](../../adr/0015-annotated-multi-repo-plan-revisions.md) | Adds a review call and delay. Try it on cross-repo plans where dependency mistakes are costly. |
| Acceptance evidence | Give the existing optional reviewer the agreed acceptance criteria and the change under review. Ask which criterion each finding or piece of evidence covers and flag documentation that now contradicts the diff. Distinguish an agent's local test claim from CI evidence for the observed head. [Liza evidence admission][evidence] · [Liza spec reconciliation][specs] · [Corral reviewers](../../../server/reviewers.ts) | Check evidence against the revision and its source. A check result alone cannot establish that an acceptance criterion is covered. |
| Review effort by risk | Use observed triage results to find changes where a second independent review adds a material finding. Liza supports configurable quorum and records provider diversity. Corral has optional reviewers and observe-only PR triage. [Liza quorum][quorum] · [Corral ADR 0019](../../adr/0019-pr-risk-triage-observe-only.md) | An extra reviewer adds cost and can reproduce the first reviewer's blind spots. Binding quorum would change readiness semantics. |
| Prevention notes | When the same failure recurs, record the condition that let it through and the smallest guard that would catch it. Liza keeps [triggered lessons][lessons] and describes [prevention records][prevention]. Corral's [Improve evidence](../../../server/improvement-evidence.ts) can supply examples. | Start with a recurring case and an existing repo convention or test. Liza's [failure-mode inventory][hardening] can help diagnose cases before adding guidance to prompts. |

The first follow-up is to test the CI recurrence signal on recorded or synthetic
PR histories. Use the same sample to see whether a short handoff history would
avoid repeated work and whether follow-up counts say more than the existing wait
metrics. Plan review and a second PR reviewer each add an agent call, so evaluate
them against concrete misses in current reviews.

[liza]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/README.md#what-is-liza
[limits]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/README.md#evidence-and-limits
[hardening]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/docs/liza-hardened-mas.md
[churn]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/internal/integration/circuit_breaker_review_churn_test.go
[handoff]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/specs/architecture/ADR/0049-structured-handoff-events.md
[review]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/specs/architecture/ADR/0123-two-sided-bounded-review.md
[evidence]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/specs/architecture/ADR/0134-acceptance-evidence-admission.md
[specs]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/specs/architecture/ADR/0155-spec-reconciliation-at-review.md
[quorum]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/specs/architecture/ADR/0046-review-quorum.md
[lessons]: https://github.com/liza-mas/liza/tree/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/lessons
[prevention]: https://github.com/liza-mas/liza/blob/6d54d61e15d79e5e37c814dfc262ae0e1143ac68/specs/architecture/ADR/0250-prevention-record-format-and-vocabulary.md
