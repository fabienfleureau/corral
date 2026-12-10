import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateAttemptScore,
  buildLeaderboard,
  computeRubricScore,
  leaderboardToMarkdown,
  parseJudgeJson,
  sanitizeDiffForJudge,
} from "../benchmark-scoring.ts";
import type { BenchmarkAttempt, BenchmarkRun, BenchmarkSuite, BenchmarkTask } from "../types.ts";

test("computeRubricScore applies 40/25/20/15 weights mapped to 0..100", () => {
  assert.equal(computeRubricScore({ correctness: 5, completeness: 5, code_quality: 5, tests: 5 }), 100);
  assert.equal(computeRubricScore({ correctness: 1, completeness: 1, code_quality: 1, tests: 1 }), 0);
  assert.equal(computeRubricScore({ correctness: 3, completeness: 3, code_quality: 3, tests: 3 }), 50);
  // 5*0.4 + 3*0.25 + 4*0.2 + 2*0.15 = 3.85 -> 71.25 (IEEE-754 rounds to 71.2)
  assert.equal(computeRubricScore({ correctness: 5, completeness: 3, code_quality: 4, tests: 2 }), 71.2);
});

test("parseJudgeJson extracts JSON from markdown fences and validates ranges", () => {
  const fenced = "Here is my evaluation:\n```json\n{\"correctness\": 4, \"completeness\": 5, \"code_quality\": 4, \"tests\": 3, \"rationale\": \"Solid implementation.\"}\n```";
  const parsed = parseJudgeJson(fenced);
  assert.equal(parsed.correctness, 4);
  assert.equal(parsed.completeness, 5);
  assert.equal(parsed.code_quality, 4);
  assert.equal(parsed.tests, 3);
  assert.equal(parsed.rationale, "Solid implementation.");
  assert.equal(parsed.score, 77.5);

  assert.throws(() => parseJudgeJson("not json"), /Invalid judge JSON/);
  assert.throws(
    () => parseJudgeJson(JSON.stringify({ correctness: 6, completeness: 4, code_quality: 4, tests: 4, rationale: "bad" })),
    /between 1 and 5/,
  );
  assert.throws(
    () => parseJudgeJson(JSON.stringify({ correctness: 4, completeness: 4, code_quality: 4, tests: 4, rationale: "" })),
    /rationale/,
  );
});

test("aggregateAttemptScore handles empty diff, median for 3 judges, disagreement >20pt, and check fail cap", () => {
  assert.deepEqual(aggregateAttemptScore([], "fail", true), {
    raw_judge_score: 0,
    composite_score: 0,
    disagreement: false,
    judge_warning: false,
  });

  // 3 judges -> median is 80, spread is 25 (> 20 -> disagreement), check fail caps composite at 40
  const three = aggregateAttemptScore(
    [
      { status: "ok", score: 65 },
      { status: "ok", score: 80 },
      { status: "ok", score: 90 },
    ],
    "fail",
    false,
  );
  assert.equal(three.raw_judge_score, 80);
  assert.equal(three.composite_score, 40);
  assert.equal(three.disagreement, true);
  assert.equal(three.judge_warning, false);

  // 2 ok + 1 errored -> mean of 2 ok, judge_warning true
  const degraded = aggregateAttemptScore(
    [
      { status: "ok", score: 70 },
      { status: "ok", score: 80 },
      { status: "errored", score: null },
    ],
    "pass",
    false,
  );
  assert.equal(degraded.raw_judge_score, 75);
  assert.equal(degraded.composite_score, 75);
  assert.equal(degraded.disagreement, false);
  assert.equal(degraded.judge_warning, true);
});

test("sanitizeDiffForJudge strips lockfiles and truncates oversized diffs with summary", () => {
  const diff = [
    "diff --git a/package-lock.json b/package-lock.json",
    "--- a/package-lock.json",
    "+++ b/package-lock.json",
    "+huge lockfile line",
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "+export const x = 1;",
  ].join("\n");

  const clean = sanitizeDiffForJudge(diff, 2000);
  assert.match(clean, /1 lockfile\/generated stripped/);
  assert.match(clean, /src\/app\.ts/);
  assert.doesNotMatch(clean, /\+huge lockfile line/);

  const big = [
    "diff --git a/src/big.ts b/src/big.ts",
    "--- a/src/big.ts",
    "+++ b/src/big.ts",
    "+" + "a".repeat(2000),
  ].join("\n");
  const truncated = sanitizeDiffForJudge(big, 700);
  assert.match(truncated, /\[diff truncated to 700 chars\]/);
});

test("buildLeaderboard & leaderboardToMarkdown aggregate repeats and format table", () => {
  const suite: BenchmarkSuite = {
    id: "s1",
    name: "Core",
    description: "",
    judges: [],
    default_timeout_ms: 900_000,
    default_concurrency: 2,
    runs_per_task: 2,
    created_ms: 1000,
    updated_ms: 1000,
  };
  const tasks: BenchmarkTask[] = [
    {
      id: "t1",
      suite_id: "s1",
      source_task_id: null,
      title: "Fix bug | A",
      prompt: "fix",
      repo_path: "/repo",
      base_sha: "abc",
      reference_diff: "",
      pr_url: null,
      check_command: null,
      judge_notes: "",
      attachments: [],
      created_ms: 1000,
      updated_ms: 1000,
    },
  ];
  const runs: BenchmarkRun[] = [
    {
      id: "r1",
      suite_id: "s1",
      status: "completed",
      candidates: [],
      task_ids: ["t1"],
      runs_per_task: 2,
      timeout_ms: 900_000,
      concurrency: 1,
      include_reviewer: false,
      pause_on_quota: true,
      judges: [],
      created_ms: 2000,
      started_ms: 2000,
      finished_ms: 3000,
      error: null,
    },
  ];
  const cand = { key: "fav:A", label: "Fav A", harness: "claude", model: "opus" };
  const attempts: BenchmarkAttempt[] = [
    {
      id: "a1", run_id: "r1", task_id: "t1", candidate_key: "fav:A", candidate_label: "Fav A",
      candidate: cand, repeat_index: 0, status: "completed", session_address: null, candidate_diff: "diff",
      check_status: "pass", check_exit_code: 0, check_output: "", raw_judge_score: 80, composite_score: 80,
      disagreement: false, judge_warning: false, duration_ms: 10_000, input_tokens: 100, output_tokens: 50, cost_usd: 0.01,
      error: null, created_ms: 2001, started_ms: 2001, finished_ms: 12001,
    },
    {
      id: "a2", run_id: "r1", task_id: "t1", candidate_key: "fav:A", candidate_label: "Fav A",
      candidate: cand, repeat_index: 1, status: "completed", session_address: null, candidate_diff: "diff",
      check_status: "fail", check_exit_code: 1, check_output: "err", raw_judge_score: 70, composite_score: 40,
      disagreement: false, judge_warning: false, duration_ms: 20_000, input_tokens: 100, output_tokens: 50, cost_usd: 0.02,
      error: null, created_ms: 2002, started_ms: 2002, finished_ms: 22002,
    },
  ];

  const board = buildLeaderboard(suite, tasks, runs, attempts);
  assert.equal(board.rows.length, 1);
  assert.equal(board.rows[0].avg_composite, 60);
  assert.equal(board.rows[0].pass_rate, 50);
  assert.equal(board.rows[0].cells["t1"].spread_composite, 40);
  assert.equal(board.rows[0].cells["t1"].check_status, "mixed");

  const md = leaderboardToMarkdown(board);
  assert.match(md, /\| Candidate \| Composite \|/);
  assert.match(md, /Fix bug \\\| A/);
  assert.match(md, /60\.0 \(±40\.0\) \[MIXED\]/);
});
