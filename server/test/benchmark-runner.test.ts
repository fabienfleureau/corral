import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import { BenchmarkRunner } from "../benchmark.ts";
import type { Config } from "../config.ts";
import type { WorkerBackend, WorkerEvent, WorkerStart } from "../worker.ts";

function initTempGitRepo(): { dir: string; baseSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "corral-bench-repo-"));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "index.txt"), "hello\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-m", "init", "-q"]);
  const baseSha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { dir, baseSha };
}

function makeFakeBackend(handlers: {
  onCandidate: (start: WorkerStart) => { status?: string; outcomeText?: string };
  onJudge?: (start: WorkerStart, callIndex: number) => { status?: string; outcomeText?: string };
}) {
  let seq = 0;
  let judgeCall = 0;
  const sessions = new Map<string, { status: string; state: string; outcomeText: string }>();
  const listeners = new Set<(e: WorkerEvent) => void>();
  const starts: WorkerStart[] = [];
  const archived: string[] = [];

  const backend: WorkerBackend = {
    name: "fake",
    async start(start) {
      starts.push(start);
      const address = `sess-${++seq}`;
      const isJudge = start.name?.startsWith("bench-judge-") ?? false;
      const res = isJudge
        ? (handlers.onJudge ? handlers.onJudge(start, ++judgeCall) : { outcomeText: JSON.stringify({ correctness: 4, completeness: 4, code_quality: 4, tests: 4, rationale: "ok" }) })
        : handlers.onCandidate(start);

      const status = res.status ?? "done";
      sessions.set(address, {
        status,
        state: status === "blocked" || status === "working" ? "live" : "finished",
        outcomeText: res.outcomeText ?? "",
      });
      // "working" simulates a session that never finishes (judge timeout).
      if (status !== "working") {
        setTimeout(() => {
          for (const cb of listeners) {
            cb({ type: status === "blocked" ? "status" : "finished", address, status, task_id: start.taskId });
          }
        }, 10);
      }
      return {
        address,
        task_id: start.taskId,
        name: start.name,
        harness: start.harness,
        status: "working",
        blocked_kind: null,
        state: "live",
        turn: 1,
        cwd: start.repoPath,
        created_ms: Date.now(),
        exit_code: 0,
        parent: null,
      };
    },
    async list() { return []; },
    async get(addr) {
      const s = sessions.get(addr);
      if (!s) return null;
      return {
        address: addr, task_id: null, name: null, harness: "claude",
        status: s.status, blocked_kind: s.status === "blocked" ? "question" : null,
        state: s.state, turn: 1, cwd: "/tmp", created_ms: Date.now(), exit_code: 0, parent: null,
      };
    },
    async lastRunOutcome(addr) {
      const s = sessions.get(addr);
      return s ? { kind: s.status === "error" ? "error" : "message", text: s.outcomeText } : null;
    },
    async read() { return ""; },
    async send() {},
    async resolveElicitation() {},
    async kill() {},
    async archive(addr) { archived.push(addr); },
    async history() { return ""; },
    async tree() { return []; },
    onEvent(cb) {
      listeners.add(cb);
      return { stop: () => listeners.delete(cb) };
    },
  };
  return { backend, starts, archived };
}

async function waitForRunDone(db: Db, runId: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = db.getBenchmarkRun(runId);
    if (r && r.status !== "running") return r;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for benchmark run");
}

test("BenchmarkRunner executes candidate in isolated worktree, runs checks, scores with multi-judge, and supports Re-judge", async () => {
  const { dir, baseSha } = initTempGitRepo();
  const db = new Db(":memory:");
  try {
    const suite = db.insertBenchmarkSuite({
      id: "suite-1",
      name: "Smoke",
      description: "",
      judges: [
        { label: "J1", harness: "claude", model: "opus" },
        { label: "J2", harness: "codex", model: "gpt-6.1-sol" },
      ],
      default_timeout_ms: 60_000,
      default_concurrency: 1,
      runs_per_task: 1,
      created_ms: Date.now(),
      updated_ms: Date.now(),
    });
    const task = db.insertBenchmarkTask({
      id: "task-1",
      suite_id: suite.id,
      source_task_id: null,
      title: "Update index.txt",
      prompt: "Append world to index.txt",
      repo_path: dir,
      base_sha: baseSha,
      reference_diff: "diff --git a/index.txt b/index.txt\n+world",
      pr_url: null,
      check_command: "grep -q world index.txt",
      judge_notes: "Keep it minimal",
      attachments: [],
      created_ms: Date.now(),
      updated_ms: Date.now(),
    });

    const { backend, starts, archived } = makeFakeBackend({
      onCandidate: (start) => {
        writeFileSync(join(start.repoPath, "index.txt"), "hello\nworld\n");
        return { status: "done", outcomeText: "done" };
      },
      onJudge: (start, idx) => {
        // Verify candidate identity is NOT leaked to blind judges
        assert.doesNotMatch(start.prompt, /Fav Alpha/);
        // First call to J1 fails JSON once, retry succeeds
        if (idx === 1) return { outcomeText: "oops not json" };
        if (idx === 2) return { outcomeText: JSON.stringify({ correctness: 5, completeness: 5, code_quality: 5, tests: 5, rationale: "Exact match" }) };
        return { outcomeText: JSON.stringify({ correctness: 4, completeness: 4, code_quality: 4, tests: 4, rationale: "Good" }) };
      },
    });

    const runner = new BenchmarkRunner(db, backend, { broadcast() {} }, { reviewers: [] } as unknown as Config, { pollIntervalMs: 20 });
    const run = await runner.startRun(suite.id, {
      candidates: [{ key: "fav:alpha", label: "Fav Alpha", harness: "claude", model: "sonnet" }],
      task_ids: [task.id],
    });
    const finished = await waitForRunDone(db, run.id);
    assert.equal(finished.status, "completed");

    // Strict isolation: zero tasks/items created, every session used taskId: null & git: null
    assert.equal(db.listTasks().length, 0);
    assert.equal(db.listItems().length, 0);
    assert.ok(starts.every((s) => s.taskId === null && s.git === null));
    assert.ok(archived.length >= 3);

    const attempts = db.listBenchmarkAttempts(run.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].check_status, "pass");
    assert.match(attempts[0].candidate_diff, /\+world/);
    // J1=100, J2=75 -> mean 87.5
    assert.equal(attempts[0].raw_judge_score, 87.5);
    assert.equal(attempts[0].composite_score, 87.5);
    assert.equal(attempts[0].disagreement, true); // 100 - 75 = 25 > 20

    // Re-judge without re-running candidates
    const candidateStartsBefore = starts.filter((s) => !(s.name?.startsWith("bench-judge-"))).length;
    await runner.rejudgeRun(run.id);
    const candidateStartsAfter = starts.filter((s) => !(s.name?.startsWith("bench-judge-"))).length;
    assert.equal(candidateStartsAfter, candidateStartsBefore);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BenchmarkRunner marks blocked attempts without creating Inbox items and pauses queue on quota_limited", async () => {
  const { dir, baseSha } = initTempGitRepo();
  const db = new Db(":memory:");
  try {
    const suite = db.insertBenchmarkSuite({
      id: "suite-2", name: "Ops", description: "", judges: [],
      default_timeout_ms: 60_000, default_concurrency: 1, runs_per_task: 1,
      created_ms: Date.now(), updated_ms: Date.now(),
    });
    const t1 = db.insertBenchmarkTask({
      id: "t1", suite_id: suite.id, source_task_id: null, title: "T1", prompt: "p1",
      repo_path: dir, base_sha: baseSha, reference_diff: "", pr_url: null,
      check_command: null, judge_notes: "", attachments: [], created_ms: Date.now(), updated_ms: Date.now(),
    });
    const t2 = db.insertBenchmarkTask({
      id: "t2", suite_id: suite.id, source_task_id: null, title: "T2", prompt: "p2",
      repo_path: dir, base_sha: baseSha, reference_diff: "", pr_url: null,
      check_command: null, judge_notes: "", attachments: [], created_ms: Date.now(), updated_ms: Date.now(),
    });

    let call = 0;
    const { backend } = makeFakeBackend({
      onCandidate: () => {
        call++;
        if (call === 1) return { status: "blocked", outcomeText: "Which file?" };
        return { status: "error", outcomeText: "HTTP 429 rate limit exceeded" };
      },
    });

    const runner = new BenchmarkRunner(db, backend, { broadcast() {} }, {} as Config, { pollIntervalMs: 20 });
    const run = await runner.startRun(suite.id, {
      candidates: [
        { key: "c1", label: "BlockedConf", harness: "claude" },
        { key: "c2", label: "QuotaConf", harness: "codex" },
      ],
      task_ids: [t1.id, t2.id],
      pause_on_quota: true,
    });
    await waitForRunDone(db, run.id);

    assert.equal(db.listItems().length, 0);
    const attempts = db.listBenchmarkAttempts(run.id);
    const blocked = attempts.find((a) => a.candidate_key === "c1" && a.task_id === t1.id);
    assert.equal(blocked?.status, "blocked");
    const quota1 = attempts.find((a) => a.candidate_key === "c2" && a.task_id === t1.id);
    const quota2 = attempts.find((a) => a.candidate_key === "c2" && a.task_id === t2.id);
    assert.equal(quota1?.status, "quota_limited");
    assert.equal(quota2?.status, "cancelled");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markInterruptedOnBoot marks running benchmarks as interrupted without auto-dispatching", () => {
  const db = new Db(":memory:");
  try {
    db.insertBenchmarkRun({
      id: "r-boot", suite_id: "s1", status: "running",
      candidates: [], task_ids: [], runs_per_task: 1, timeout_ms: 60_000,
      concurrency: 1, include_reviewer: false, pause_on_quota: true, judges: [],
      created_ms: 1000, started_ms: 1000, finished_ms: null, error: null,
    });
    const changed = db.markRunningBenchmarksInterrupted();
    assert.equal(changed, 1);
    assert.equal(db.getBenchmarkRun("r-boot")?.status, "interrupted");
  } finally {
    db.close();
  }
});

test("retryJudgment re-runs only an errored (timed-out) judge and recomputes the attempt score", async () => {
  const { dir, baseSha } = initTempGitRepo();
  const db = new Db(":memory:");
  try {
    const suite = db.insertBenchmarkSuite({
      id: "suite-retry", name: "Retry", description: "",
      judges: [
        { label: "J1", harness: "claude", model: "opus" },
        { label: "J2", harness: "codex", model: "gpt-6.1-sol" },
      ],
      default_timeout_ms: 60_000, default_concurrency: 1, runs_per_task: 1,
      created_ms: Date.now(), updated_ms: Date.now(),
    });
    const task = db.insertBenchmarkTask({
      id: "task-retry", suite_id: suite.id, source_task_id: null,
      title: "Update index.txt", prompt: "Append world to index.txt",
      repo_path: dir, base_sha: baseSha, reference_diff: "", pr_url: null,
      check_command: "grep -q world index.txt", judge_notes: "", attachments: [],
      created_ms: Date.now(), updated_ms: Date.now(),
    });

    let hangJudge1 = true;
    const { backend, starts } = makeFakeBackend({
      onCandidate: (start) => {
        writeFileSync(join(start.repoPath, "index.txt"), "hello\nworld\n");
        return { status: "done", outcomeText: "done" };
      },
      onJudge: (start) => {
        if (start.model === "opus" && hangJudge1) return { status: "working", outcomeText: "" };
        const scores = start.model === "opus"
          ? { correctness: 5, completeness: 5, code_quality: 5, tests: 5, rationale: "Exact match" }
          : { correctness: 4, completeness: 4, code_quality: 4, tests: 4, rationale: "Good" };
        return { outcomeText: JSON.stringify(scores) };
      },
    });

    const runner = new BenchmarkRunner(db, backend, { broadcast() {} }, { reviewers: [] } as unknown as Config, {
      pollIntervalMs: 10,
      judgeTimeoutMs: 80,
    });
    const run = await runner.startRun(suite.id, {
      candidates: [{ key: "fav:alpha", label: "Fav Alpha", harness: "claude", model: "sonnet" }],
      task_ids: [task.id],
    });
    await waitForRunDone(db, run.id);

    const attempt = db.listBenchmarkAttempts(run.id)[0];
    const judgments = db.listBenchmarkJudgments(attempt.id);
    const errored = judgments.find((j) => j.judge_label === "J1");
    const ok = judgments.find((j) => j.judge_label === "J2");
    assert.equal(errored?.status, "errored");
    assert.equal(errored?.error, "Judge timed out");
    assert.equal(ok?.status, "ok");
    assert.equal(attempt.raw_judge_score, 75);
    assert.equal(attempt.judge_warning, true);

    // Ok judgments and unknown ids cannot be retried.
    await assert.rejects(() => runner.retryJudgment(run.id, ok!.id), /Only errored judgments/);
    await assert.rejects(() => runner.retryJudgment(run.id, "no-such-judgment"), /not found/);

    // Retry after the judge recovers: only that judge re-runs (one new judge
    // session), the ok judgment is kept as-is, and the score is recomputed.
    const judgeStartsBefore = starts.filter((s) => s.name?.startsWith("bench-judge-")).length;
    hangJudge1 = false;
    await runner.retryJudgment(run.id, errored!.id);
    const judgeStartsAfter = starts.filter((s) => s.name?.startsWith("bench-judge-")).length;
    assert.equal(judgeStartsAfter, judgeStartsBefore + 1);

    const after = db.listBenchmarkJudgments(attempt.id);
    assert.equal(after.length, 2);
    const retried = after.find((j) => j.judge_label === "J1");
    assert.equal(retried?.status, "ok");
    assert.equal(retried?.score, 100);
    assert.equal(retried?.error, null);
    assert.equal(after.find((j) => j.judge_label === "J2")?.id, ok?.id);

    const updated = db.getBenchmarkAttempt(attempt.id)!;
    assert.equal(updated.raw_judge_score, 87.5);
    assert.equal(updated.composite_score, 87.5);
    assert.equal(updated.judge_warning, false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
