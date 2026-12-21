# Benchmark reliability, holdout tests and judge hardening

Status: Proposed

Refines [ADR 0041](0041-model-harness-benchmarks.md).

## Context

ADR 0041 gave Corral replay suites, deterministic checks and a blind judge
panel. Its scores are still weak evidence for choosing a configuration:

- A detached worktree has no installed dependencies. The candidate spends its
  timed budget installing them, or the check fails for a reason unrelated to
  the patch.
- The candidate writes the tests that the check runs, so a wrong patch with
  matching tests passes.
- The leaderboard shows average score and total cost, not how often a
  configuration succeeds or what a success costs.
- A judge can score a patch from its own model family, sees only diffs from an
  empty directory, and is never tested against a patch of known quality.

The fix must stay a local personal tool: SQLite and git worktrees, no new server
dependency, no Docker requirement. Corral owns the work and the decisions,
omnigent runs the agents, and the human keeps dispatch, answers and merges.

## Decision

1. **Setup runs before the timer.** `benchmark_repo_settings.setup_command` runs
   in the detached `base_sha` worktree before `startedMs` and `backend.start()`.
   Its time goes to `benchmark_attempts.setup_duration_ms`, not `duration_ms`.
   `git status` must be clean afterwards so dependencies cannot enter
   `candidate_diff`. A command error or a dirty tree marks the attempt `failed`
   at once, without calling the candidate or the judges.

2. **Holdout tests run after the candidate finishes.** Corral extracts the test
   file diffs from `reference_diff` into `benchmark_tasks.holdout_test_diff`,
   editable per task. The candidate never receives them in its prompt,
   attachments or worktree.
   - After diff capture and the standard `check_command`, Corral resets the
     touched test paths to `base_sha`, applies the holdout with
     `git apply --3way`, and runs `holdout_check_command` (fallback:
     `check_command`). This time is not part of `duration_ms`.
   - The attempt stores `holdout_status` (`pass`, `fail`, `conflict` or `none`),
     the exit code and the output.
   - `fail` caps the composite at `CHECK_FAIL_SCORE_CAP` (40/100), like a failed
     check. `conflict` is neutral: the command does not run, judges see the
     status, and no cap applies.

3. **The leaderboard reports success and its cost.** `isAttemptPassed` requires
   `status === "completed"`, `check_status !== "fail"`,
   `holdout_status !== "fail"` and `composite_score >= pass_score_threshold`.
   The threshold is set per suite and defaults to 75/100, an average of 4/5.
   - Quality metrics exclude `quota_limited` attempts. They also exclude
     attempts that say nothing about the candidate: cancelled or unfinished ones,
     those that failed before the candidate session started (setup included), and
     completed ones with no judge score and no failed check or holdout. Every
     other attempt that does not pass counts as a failure, timeouts and blocked
     attempts included. The row shows how many were excluded.
   - For one candidate and task, with `n` eligible attempts and `c` passes:

     | Metric | Value | Meaning |
     |---|---|---|
     | `pass@1` | `c / n` | one attempt passes |
     | `pass@k` | `1 - C(n-c, k) / C(n, k)` | at least one of `k` passes |
     | `pass^k` | `C(c, k) / C(n, k)` | all `k` pass |

     `C(a, b)` is 0 when `b > a`. Suite values average the tasks. When `n < k`
     the value is undefined and shows as "—". The existing `pass_rate` keeps its
     meaning: deterministic checks only.
   - `cost_per_pass_usd` is the candidate cost of all eligible attempts, failed
     ones included, divided by passes. It is null, not zero, when nothing passed
     or a cost is unknown. `judge_cost_usd` is tracked apart from the candidate's
     `total_cost_usd`.
   - A native SVG chart shows the cost/quality Pareto frontier. Tasks can carry
     an optional size tag (S/M/L/XL).

4. **Judges are independent when possible, and read the repo.**
   - `resolveModelFamily()` in `server/benchmark-scoring.ts` is the one mapping
     from harness and model to family. When at least one judge of another family
     is available, same-family judges are recorded as `skipped_same_family` and
     never counted as 0. An `unknown` or `auto` family still judges, but raises
     `judge_warning`.
   - With only same-family judges, the run is not blocked. The UI warns before
     launch, the judges score, and affected cells carry an "auto-juge" /
     "self-judged" badge.
   - Judges share one detached worktree at `task.base_sha` per
     `(run_id, task_id)`, replacing the empty `corral-judge-*` directories.
     Access is serialized, because parallel attempts on one task would otherwise
     blur who wrote what. Re-judging a finished run recreates the worktree.
   - Read-only is instructed and verified, not enforced by the filesystem. After
     each judge, `git status --porcelain` must be empty; otherwise Corral cleans
     the tree and flags `judge_wrote_files`.
   - `skills/benchmark-judge.md` gains guided codebase inspection and tells
     judges not to trust a patch's comments, claims or passing tests on sight.
   - Judge usage is attributed per session, since a shared directory cannot
     separate judges the way candidate worktrees do.

5. **Duels settle close calls; calibration tests the panel.**
   - Absolute scoring stays the first pass. Anonymized A/B duels (Patch 1 /
     Patch 2) run only when the user asks for a comparison, or between the top 2
     when their composite gap is below 5 points.
   - Each judge sees both orders. A vote that flips with the order is a
     `position_inconsistent` tie. Judges come from outside both candidates'
     families when available; otherwise the result is marked
     `partial_independence`. A duel result sits beside the composite and never
     rewrites it.
   - A periodic **Calibrate panel** action uses 3-5 tasks. The positive control
     is `reference_diff` with the Reference Merged Diff section hidden: median
     at least 80/100, spread below 15 points. The negative control is a
     deterministic degradation of that diff: below 45/100 and strictly below the
     positive control.
   - `benchmark_suites` stores `calibrated_at_ms`, `panel_signature`, the means,
     the spread and the inversions. A panel that no longer matches the signature
     is shown as uncalibrated.

All schema changes are additive.

## Alternatives considered

- **Docker per attempt**: rejected. It makes a container runtime mandatory for a
  local tool, while a setup command covers the missing dependencies.
- **Hand-written YAML scenarios (OctopusGarden)**: rejected. Merged PRs already
  contain tests, and a scenario library would need its own upkeep.
- **Digital Twin Universe and zero human review (StrongDM Level 5)**: rejected.
  Simulating external services is out of scale, and the human keeps the merge.
- **Deliberation committees, SSH signatures and an external Python CLI (House
  Party Protocol)**: rejected. Deliberation removes the independence the median
  relies on, signatures address a threat a single-user tool does not have, and
  the CLI adds a second runtime.
- **Exhaustive pairwise judging**: rejected. It costs O(N²) judge sessions, most
  of them on pairs the absolute score already separates.

## Consequences

- Holdouts are hidden, not isolated. A worktree shares the repo's git objects,
  so a candidate that searches history may find the merged change. The same
  applies to judges during calibration.
- Reference tests can depend on names the prompt never specified, so a valid
  alternative can fail and be capped. Editing `holdout_test_diff` is the remedy.
- Skipping same-family judges means candidates in one run can be scored by
  different subsets of the panel. The cell must show which judges counted.
- Reading the repo makes judges slower and costlier, and serialized access adds
  waiting. The current 180-second judge timeout will need review.
- `pass@k` and `pass^k` need repeats, but suites default to one run per task.
- Scores from before and after these changes are not directly comparable.

## Delivery sequence

After this ADR is accepted, three PRs:

1. `setup_command`, `cost_per_pass_usd`, `pass@1` / `pass@k` / `pass^k`, and the
   Pareto SVG.
2. `resolveModelFamily()`, the "auto-juge" badge, the read-only `base_sha` judge
   worktree, and the hardened `benchmark-judge.md`.
3. `holdout_test_diff` extraction and injection, bidirectional A/B duels, and
   panel calibration.

Until PR 3, `holdout_status` is `none`, so the pass definition holds from PR 1.
