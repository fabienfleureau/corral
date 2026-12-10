# Model and harness benchmarks with multi-judge LLM-as-Judge

Status: Accepted

## Context

Corral dispatches work across multiple harnesses (`claude`, `codex`, `opencode`, `antigravity`), models, reasoning levels, and saved Favorites, but choosing which configuration performs best on real Corral tasks has relied on intuition. Generic public leaderboards do not reflect Corral's own repositories, conventions, or task shapes.

## Decision

Build a native benchmark system in Corral (`#/benchmarks`, plus a **Pin to benchmark suite…** action on completed `code` tasks):

1. **Curated replay suites with frozen snapshots**: Pinning a completed `code` task snapshots its prompt, attachments, repository path, pinned `base_sha`, and reference merged PR diff into SQLite so suites never drift when branches are deleted. Suites also support custom synthetic tasks, per-repo default check commands, and per-task `check_command` and `judge_notes` overrides.
2. **Strict data isolation**: Benchmark suites, tasks, repo settings, runs, attempts, and judgments live in dedicated `benchmark_*` SQLite tables. Benchmark runs never create rows in `tasks`, `items`, `terminals`, or `metrics_events`, never surface questions to the Inbox, and never affect `#/improve` metrics. Every `WorkerBackend.start()` call uses `taskId: null` and `git: null` over a throwaway detached git worktree checked out at `base_sha`; the session and worktree are cleaned up right after diff capture.
3. **Unattended candidate execution**: Candidates run single-shot (`skills/benchmark.md`) with a configurable per-task timeout and bounded concurrency. An optional run-time toggle includes the Favorite's reviewer loop (off by default to benchmark the raw model/harness). If an agent blocks on a question or permission, the attempt is marked `blocked` and whatever diff exists is scored.
4. **Hybrid deterministic + blind multi-judge scoring**:
   - Deterministic verification runs the resolved `check_command` in the candidate worktree (`pass` / `fail` / `none`).
   - A fixed panel of 2–3 judge confs per suite evaluates each non-empty diff blindly (candidate harness/model is withheld) via `WorkerBackend` against the prompt, `judge_notes`, deterministic check result, and reference diff using a fixed 4-dimension 1–5 rubric (`correctness` 40%, `completeness` 25%, `code_quality` 20%, `tests` 15%), normalized to 0–100 and aggregated by median (for 3 judges) or mean.
   - If deterministic checks `fail`, the composite score is capped at 40/100 while preserving the raw judge score for diagnosis. Judge spread > 20 points raises a disagreement flag. Lockfiles/generated noise are stripped and oversized diffs truncated before judging. Failed/malformed judges retry once before degrading to `errored`. Candidate diffs are persisted so users can **Re-judge** without re-running candidates.
5. **Operational safety**: On server boot, any `running` benchmark run is marked `interrupted` for manual **Resume** (never auto-dispatched). Provider quota/rate-limit hits mark the attempt `quota_limited` and can pause remaining attempts for that candidate configuration.

## Alternatives considered

- **Reusing `tasks` with a `"benchmark"` kind**: Rejected because synthetic replay runs would require filtering across `tasks`, `capture`, `improve`, and `session-cleanup` and would risk polluting real work queues and metrics.
- **Direct LLM SDK calls for judges**: Rejected in favor of `WorkerBackend` (omnigent) so judging reuses existing harness/model configurations without new runtime dependencies or separate API key management.
