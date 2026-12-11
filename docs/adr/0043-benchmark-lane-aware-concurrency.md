# Benchmark concurrency spreads over harness/provider/model lanes

Status: Proposed

Refines point 3 of [ADR 0041](0041-model-harness-benchmarks.md).

## Context

ADR 0041 lets a benchmark run execute candidates with bounded concurrency. The
first implementation filled that bound in attempt order, which is candidate by
candidate: with a concurrency of 4 and two candidates, the running attempts were
the same harness, provider and model four times over. Every extra slot hit the
same rate-limit budget, so raising concurrency mostly produced `quota_limited`
attempts instead of throughput — and a quota hit then paused that candidate's
whole queue anyway.

## Decision

Attempts are grouped into lanes by `harness | provider | model`, and the runner
picks the next attempt from a lane with nothing in flight before it stacks a
busy lane. Provider comes from a `provider/model` id (the opencode style); a
harness-native id such as `opus` has no prefix, so the harness stands in for it.
`reasoning` and `agent` are not part of the key: they change how a model is
driven, not whose budget it spends.

Lanes are a preference, not a cap. Once every lane with pending work has an
attempt in flight, further slots stack onto the least-loaded lane, so a
single-candidate run with a concurrency of 4 still uses four slots. The run
therefore gets the width it asked for, and it gets spread first when spread is
possible.

Concurrency above the number of lanes now means fewer simultaneous attempts than
the number typed into the run form. That is the trade-off: a wider fan-out on one
model buys rate limits, not wall-clock savings.

The quota pause also acts on the queue when it is detected: the capped
candidate's pending attempts are cancelled immediately instead of waiting for a
worker to reach them, so they no longer hold slots.

## Alternatives considered

- **One in-flight attempt per lane, refusals otherwise**: rejected because a run
  on a single candidate would then ignore its concurrency setting and take as
  long as a serial run, which reads as a bug in the UI.
- **Percent-based or time-based rate limiting per provider**: rejected as
  speculative. Corral has no per-provider budget it can enforce ahead of the
  request; serializing a lane is the one lever it actually holds.
- **Lane keyed on provider alone**: rejected as too coarse. Two models on one
  provider usually carry separate limits, and one lane per provider would
  serialize a benchmark that intentionally compares those models.
