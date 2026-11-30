# Quota-capped runs pause and auto-resume instead of escalating

Status: Accepted

Refines [ADR 0016](0016-stopped-agent-retry-policy.md).

## Context

ADR 0016 splits a stopped run into three cases: fatal (0 retries), transient
(2 retries), silent stop (1 nudge). Temporary provider caps landed in the wrong
bucket on both sides. A plain `429` was treated as transient, so a task burned
its two retries inside a minute and still ended in the inbox. A rolling or
weekly cap reported as `quota exceeded` matched the fatal billing pattern, so
the task escalated to the human immediately with no attempt to wait.

Both cases are the same problem: the provider is out of allowance for now, and
the run can continue once the window clears. The human has nothing to decide,
and a cap that clears in twenty minutes should not interrupt them.

## Decision

`classifyStoppedRun` gains a fourth category, `quota`:

- **Fatal stays fatal** (`401`/`403`, invalid key, insufficient balance or
  credits, `insufficient_quota`, billing errors, unknown model, context length
  exceeded): 0 retries, inbox immediately. Fatal patterns are checked first, so
  a billing message that also mentions quota still escalates.
- **Temporary caps become `quota`**: `429`, rate limits, `too many requests`,
  rolling/weekly/daily/5-hour usage limits, "limit reached" with a reset time,
  `try again later`. The task is parked as `paused_quota` instead of escalating.

A parked task:

1. gets no inbox item, a `task.quota_pause` metric, a task-history line, and a
   pause marker on its tracked terminal (`paused_reason = quota`,
   `paused_until_ms`), which the inbox renders as **paused on quota** and keeps
   under **In progress** instead of hiding it as a stopped run;
2. is probed on a backoff window (`quotaPauseDelaysSec`, default 15 min, 1 h,
   4 h, 6 h). When the probe fires, Corral reads the provider snapshots the
   Usage page already collects ([`server/usage.ts`](../../server/usage.ts),
   [`server/google-quota.ts`](../../server/google-quota.ts)) for the task's own
   agent. Headroom means the run is resumed with a prompt; still capped means
   the task is parked again with the next delay;
3. is bounded: `quotaPauseAttempts` probes (default 4) and
   `quotaPauseMaxSec` (default 24 h) per pause episode. Past either, the task
   escalates to the inbox with a quota-specific item, so a cap that never
   clears still reaches the human.

A known reset time is believed over the backoff: the probe is scheduled just
past it, one minute of slack included, and never past the pause cap. A quota
feed with no measurement, an unmapped harness, or a failed read all read as
"no cap", so a probe falls back to the backoff window rather than parking
forever. Probe attempts are recorded in `metrics_events`, so a server restart
resumes the same episode instead of restarting its budget; the human reply
paths that already reset retries reset the pause too.

## Alternatives considered

- **Keep `429` on the transient path and only widen the delay list:** no new
  state, but the delay cannot react to a known reset, and the task still
  escalates after two attempts even though the provider would recover.
- **Wait until the reset time only:** correct when the provider reports one,
  but Claude/Codex windows often report no reset, and a six-day weekly reset
  would leave the task invisible to the human for days.
- **Park indefinitely and never escalate:** quiet, but a revoked plan or an
  exhausted monthly cap would look like a running task forever.

## Consequences

- Temporary caps no longer interrupt the human or spend the transient retry
  budget; fatal auth and billing problems still escalate on the first stop.
- A parked task is visible as **paused on quota** and resumes on its own; the
  worst case is one inbox item after the pause budget (4 probes, at most 24 h).
- The pause depends on a quota snapshot. With no feed it degrades to a pure
  time-based backoff, which is the documented fallback, not a failure.
- Implementation: [`server/stopped-retry.ts`](../../server/stopped-retry.ts),
  [`server/capture.ts`](../../server/capture.ts),
  [`server/usage.ts`](../../server/usage.ts), [`server/db.ts`](../../server/db.ts),
  [`web/src/inbox-selection.ts`](../../web/src/inbox-selection.ts).
