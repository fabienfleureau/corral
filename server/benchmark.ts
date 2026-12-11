// Benchmark runner & multi-judge engine (ADR 0041).
//
// Strictly isolated from real Corral tasks, inbox items, terminals, and
// Improve metrics: every WorkerBackend session runs with `taskId: null` and
// `git: null` over a throwaway detached worktree, and is cleaned up right
// after diff capture.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Hub } from "./capture.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { DATA_NOT_INSTRUCTIONS } from "./dispatch.ts";
import {
  aggregateAttemptScore,
  buildLeaderboard,
  parseJudgeJson,
  sanitizeDiffForJudge,
} from "./benchmark-scoring.ts";
import {
  delegateAgentName,
  delegateConflict,
  isDelegateReviewer,
  reviewerBySummary,
} from "./reviewers.ts";
import { classifyStoppedRun, STOPPED_STATUSES } from "./stopped-retry.ts";
import type {
  BenchmarkAttempt,
  BenchmarkAttemptStatus,
  BenchmarkCandidateConf,
  BenchmarkCheckStatus,
  BenchmarkJudgeConf,
  BenchmarkJudgment,
  BenchmarkLeaderboard,
  BenchmarkRun,
  BenchmarkTask,
} from "./types.ts";
import { DEFAULT_PRICES, recordCost, type UsageRecord, type UsageScanner } from "./usage.ts";
import type { WorkerAttachment, WorkerBackend, WorkerDelegate, WorkerSession } from "./worker.ts";

const execFileAsync = promisify(execFile);

const BENCHMARK_CANDIDATE_FALLBACK = [
  "You are running an unattended single-shot benchmark task inside an isolated worktree.",
  "- Do not ask questions or wait for approval. Make reasonable assumptions.",
  "- Do not push, open a PR/MR, or call external APIs.",
  "- Leave all changes in the working tree so git diff captures them.",
].join("\n");

const BENCHMARK_JUDGE_FALLBACK = [
  "You are an impartial, blind code-review judge.",
  "Score correctness (40%), completeness (25%), code_quality (20%), and tests (15%) on a 1..5 scale.",
  'Reply with ONLY JSON: {"correctness":1-5,"completeness":1-5,"code_quality":1-5,"tests":1-5,"rationale":"..."}',
].join("\n");

function readSkillText(filename: string, fallback: string): string {
  const candidates = [
    join(process.cwd(), "skills", filename),
    join(import.meta.dirname ?? process.cwd(), "..", "skills", filename),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return readFileSync(p, "utf8").trim();
      } catch {
        /* try next */
      }
    }
  }
  return fallback;
}

export function benchmarkCandidatePrompt(
  task: Pick<BenchmarkTask, "title" | "prompt">,
  opts: { reviewCommand?: string | null; reviewAgent?: { name: string; baseBranch: string } | null } = {},
): string {
  const parts: string[] = [
    `${task.title}\n\n${task.prompt}`.trim(),
    readSkillText("benchmark.md", BENCHMARK_CANDIDATE_FALLBACK),
  ];
  if (opts.reviewCommand) {
    const prePr = readSkillText("pre-pr-review.md", "");
    if (prePr) parts.push(prePr.replaceAll("{review_command}", () => opts.reviewCommand!));
  } else if (opts.reviewAgent) {
    const fallback =
      "Before finishing, send your changes to the `{review_agent}` sub-agent for review with `sys_session_send`. Fix each finding or say why you decline it.";
    parts.push(
      readSkillText("pre-pr-delegate-review.md", fallback)
        .replaceAll("{review_agent}", () => opts.reviewAgent!.name)
        .replaceAll("{base_branch}", () => opts.reviewAgent!.baseBranch),
    );
  }
  return parts.filter(Boolean).join("\n\n---\n\n");
}

export function benchmarkJudgePrompt(input: {
  title: string;
  prompt: string;
  judgeNotes: string;
  checkStatus: BenchmarkCheckStatus;
  checkOutput: string;
  referenceDiff: string;
  candidateDiff: string;
}): string {
  const sanitizedRef = sanitizeDiffForJudge(input.referenceDiff);
  const sanitizedCand = sanitizeDiffForJudge(input.candidateDiff);
  const checkSection =
    input.checkStatus === "none"
      ? "Not configured"
      : `${input.checkStatus.toUpperCase()}\n\n${input.checkOutput.slice(0, 4000)}`;

  return [
    readSkillText("benchmark-judge.md", BENCHMARK_JUDGE_FALLBACK),
    DATA_NOT_INSTRUCTIONS,
    `## Task\nTitle: ${input.title}\n\n${input.prompt}`,
    input.judgeNotes.trim() ? `## Judge Notes\n${input.judgeNotes.trim()}` : "",
    `## Deterministic Checks\n${checkSection}`,
    sanitizedRef ? `## Reference Merged Diff\n\`\`\`diff\n${sanitizedRef}\n\`\`\`` : "## Reference Merged Diff\n(none provided)",
    `## Candidate Diff\n\`\`\`diff\n${sanitizedCand}\n\`\`\``,
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");
}

/**
 * Attempts in one lane contend for the same rate-limit budget: same harness,
 * same provider, same model. A `provider/model` id carries its provider;
 * harness-native ids (`opus`, `gpt-6.1-sol`) do not, so the harness alone
 * stands in for the provider there.
 */
export function benchmarkLaneKey(conf: Pick<BenchmarkCandidateConf, "harness" | "model">): string {
  const harness = conf.harness.trim().toLowerCase();
  const model = (conf.model ?? "").trim().toLowerCase();
  const slash = model.indexOf("/");
  const provider = slash > 0 ? model.slice(0, slash) : "";
  return `${harness}|${provider}|${model}`;
}

/**
 * Pending benchmark attempts grouped by lane. `take` prefers a lane with
 * nothing in flight, so a concurrency above 1 spreads over harness/provider/
 * model lanes instead of stacking one lane's attempts into its rate limit.
 * A lane only stacks once every other lane with pending work is busy.
 */
export class BenchmarkLaneQueue {
  private queues = new Map<string, BenchmarkAttempt[]>();
  private inFlight = new Map<string, number>();

  constructor(attempts: BenchmarkAttempt[]) {
    for (const attempt of attempts) {
      const lane = benchmarkLaneKey(attempt.candidate);
      const queue = this.queues.get(lane);
      if (queue) queue.push(attempt);
      else this.queues.set(lane, [attempt]);
    }
  }

  get size(): number {
    let total = 0;
    for (const queue of this.queues.values()) total += queue.length;
    return total;
  }

  /** Next attempt to run, and the lane it occupies until `release`. */
  take(): { lane: string; attempt: BenchmarkAttempt } | null {
    let bestLane: string | null = null;
    let bestLoad = Number.POSITIVE_INFINITY;
    for (const [lane, queue] of this.queues) {
      if (!queue.length) continue;
      const load = this.inFlight.get(lane) ?? 0;
      if (load === 0) {
        bestLane = lane;
        break;
      }
      if (load < bestLoad) {
        bestLane = lane;
        bestLoad = load;
      }
    }
    if (bestLane === null) return null;
    const attempt = this.queues.get(bestLane)!.shift()!;
    this.inFlight.set(bestLane, (this.inFlight.get(bestLane) ?? 0) + 1);
    return { lane: bestLane, attempt };
  }

  release(lane: string): void {
    const load = (this.inFlight.get(lane) ?? 1) - 1;
    if (load > 0) this.inFlight.set(lane, load);
    else this.inFlight.delete(lane);
  }

  /** Pull out every pending attempt matching `predicate` (e.g. a capped candidate). */
  remove(predicate: (attempt: BenchmarkAttempt) => boolean): BenchmarkAttempt[] {
    const dropped: BenchmarkAttempt[] = [];
    for (const [lane, queue] of this.queues) {
      const kept: BenchmarkAttempt[] = [];
      for (const attempt of queue) {
        if (predicate(attempt)) dropped.push(attempt);
        else kept.push(attempt);
      }
      if (kept.length !== queue.length) this.queues.set(lane, kept);
    }
    return dropped;
  }
}

export interface BenchmarkRunnerOptions {
  usage?: UsageScanner;
  pollIntervalMs?: number;
  judgeTimeoutMs?: number;
  checkTimeoutMs?: number;
}

export interface StartBenchmarkRunInput {
  candidates: BenchmarkCandidateConf[];
  task_ids?: string[];
  runs_per_task?: number;
  timeout_ms?: number;
  concurrency?: number;
  include_reviewer?: boolean;
  pause_on_quota?: boolean;
}

export class BenchmarkRunner {
  private db: Db;
  private backend: WorkerBackend;
  private hub: Hub;
  private cfg: Config;
  private usage: UsageScanner | null;
  private pollIntervalMs: number;
  private judgeTimeoutMs: number;
  private checkTimeoutMs: number;
  private activeRuns = new Map<string, { cancelled: boolean }>();

  constructor(
    db: Db,
    backend: WorkerBackend,
    hub: Hub,
    cfg: Config,
    opts: BenchmarkRunnerOptions = {},
  ) {
    this.db = db;
    this.backend = backend;
    this.hub = hub;
    this.cfg = cfg;
    this.usage = opts.usage ?? null;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.judgeTimeoutMs = opts.judgeTimeoutMs ?? 180_000;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? 300_000;
  }

  /** On server boot, mark any previously running benchmark as interrupted (never auto-dispatch). */
  markInterruptedOnBoot(): number {
    return this.db.markRunningBenchmarksInterrupted();
  }

  private broadcastRun(runId: string): void {
    const run = this.db.getBenchmarkRun(runId);
    if (run) this.hub.broadcast("benchmark.updated", { run_id: runId, suite_id: run.suite_id, status: run.status });
  }

  async startRun(suiteId: string, input: StartBenchmarkRunInput): Promise<BenchmarkRun> {
    const suite = this.db.getBenchmarkSuite(suiteId);
    if (!suite) throw new Error("Benchmark suite not found");
    if (!input.candidates.length) throw new Error("Select at least one candidate configuration");

    const suiteTasks = this.db.listBenchmarkTasks(suiteId);
    if (!suiteTasks.length) throw new Error("Suite has no tasks");

    const taskMap = new Map(suiteTasks.map((t) => [t.id, t]));
    const taskIds = input.task_ids?.length
      ? input.task_ids.filter((id) => taskMap.has(id))
      : suiteTasks.map((t) => t.id);
    if (!taskIds.length) throw new Error("No valid tasks selected");

    const runsPerTask = Math.max(1, Math.min(10, Math.floor(input.runs_per_task ?? suite.runs_per_task ?? 1)));
    const timeoutMs = Math.max(10_000, Math.floor(input.timeout_ms ?? suite.default_timeout_ms ?? 900_000));
    const concurrency = Math.max(1, Math.min(4, Math.floor(input.concurrency ?? suite.default_concurrency ?? 2)));
    const now = Date.now();

    const run: BenchmarkRun = {
      id: randomUUID(),
      suite_id: suiteId,
      status: "running",
      candidates: input.candidates,
      task_ids: taskIds,
      runs_per_task: runsPerTask,
      timeout_ms: timeoutMs,
      concurrency,
      include_reviewer: Boolean(input.include_reviewer),
      pause_on_quota: input.pause_on_quota ?? true,
      judges: suite.judges,
      created_ms: now,
      started_ms: now,
      finished_ms: null,
      error: null,
    };
    this.db.insertBenchmarkRun(run);

    let seq = 0;
    for (const candidate of run.candidates) {
      for (const taskId of run.task_ids) {
        for (let repeat = 0; repeat < runsPerTask; repeat++) {
          const attempt: BenchmarkAttempt = {
            id: randomUUID(),
            run_id: run.id,
            task_id: taskId,
            candidate_key: candidate.key,
            candidate_label: candidate.label,
            candidate,
            repeat_index: repeat,
            status: "pending",
            session_address: null,
            candidate_diff: "",
            check_status: "none",
            check_exit_code: null,
            check_output: "",
            raw_judge_score: null,
            composite_score: null,
            disagreement: false,
            judge_warning: false,
            duration_ms: null,
            input_tokens: null,
            output_tokens: null,
            cost_usd: null,
            error: null,
            created_ms: now + seq++,
            started_ms: null,
            finished_ms: null,
          };
          this.db.insertBenchmarkAttempt(attempt);
        }
      }
    }

    this.broadcastRun(run.id);
    void this.executeRun(run.id);
    return run;
  }

  cancelRun(runId: string): BenchmarkRun {
    const run = this.db.getBenchmarkRun(runId);
    if (!run) throw new Error("Benchmark run not found");
    const ctrl = this.activeRuns.get(runId);
    if (ctrl) ctrl.cancelled = true;
    const now = Date.now();
    for (const a of this.db.listBenchmarkAttempts(runId)) {
      if (a.status === "pending") {
        this.db.updateBenchmarkAttempt(a.id, { status: "cancelled", finished_ms: now });
      }
    }
    const updated = this.db.updateBenchmarkRun(runId, { status: "cancelled", finished_ms: now })!;
    this.broadcastRun(runId);
    return updated;
  }

  async resumeRun(runId: string): Promise<BenchmarkRun> {
    const run = this.db.getBenchmarkRun(runId);
    if (!run) throw new Error("Benchmark run not found");
    if (run.status === "running") return run;
    if (run.status !== "interrupted" && run.status !== "cancelled") {
      throw new Error(`Cannot resume run in "${run.status}" state`);
    }
    // Re-queue cancelled attempts only if they had not finished.
    for (const a of this.db.listBenchmarkAttempts(runId)) {
      if (a.status === "cancelled" || a.status === "running" || a.status === "judging") {
        this.db.updateBenchmarkAttempt(a.id, { status: "pending", started_ms: null, finished_ms: null, error: null });
      }
    }
    const updated = this.db.updateBenchmarkRun(runId, { status: "running", finished_ms: null, error: null })!;
    this.broadcastRun(runId);
    void this.executeRun(runId);
    return updated;
  }

  async rejudgeRun(
    runId: string,
    opts: { attemptId?: string; useSuiteJudges?: boolean } = {},
  ): Promise<BenchmarkRun> {
    const run = this.db.getBenchmarkRun(runId);
    if (!run) throw new Error("Benchmark run not found");
    if (run.status === "running") throw new Error("Wait for the run to finish before re-judging");

    const suite = this.db.getBenchmarkSuite(run.suite_id);
    const judges = opts.useSuiteJudges && suite ? suite.judges : run.judges;
    if (opts.useSuiteJudges && suite) {
      this.db.updateBenchmarkRun(runId, { judges });
    }

    const attempts = this.db.listBenchmarkAttempts(runId).filter((a) => {
      if (opts.attemptId && a.id !== opts.attemptId) return false;
      return ["completed", "blocked", "timed_out"].includes(a.status);
    });

    for (const attempt of attempts) {
      const task = this.db.getBenchmarkTask(attempt.task_id);
      if (!task) continue;
      this.db.deleteBenchmarkJudgmentsForAttempt(attempt.id);
      await this.judgeAttempt(attempt.id, task, attempt.candidate_diff, attempt.check_status, attempt.check_output, judges);
    }

    this.broadcastRun(runId);
    return this.db.getBenchmarkRun(runId)!;
  }

  /**
   * Retry one errored judgment (e.g. "Judge timed out") with its original
   * judge conf, leaving ok judgments untouched. This is the cheap path
   * compared to rejudgeRun, which re-scores every judge on the attempt.
   */
  async retryJudgment(runId: string, judgmentId: string): Promise<BenchmarkRun> {
    const run = this.db.getBenchmarkRun(runId);
    if (!run) throw new Error("Benchmark run not found");
    if (run.status === "running") throw new Error("Wait for the run to finish before retrying a judge");

    const judgment = this.db.getBenchmarkJudgment(judgmentId);
    const attempt = judgment ? this.db.getBenchmarkAttempt(judgment.attempt_id) : null;
    if (!judgment || !attempt || attempt.run_id !== runId) {
      throw new Error("Benchmark judgment not found");
    }
    if (judgment.status !== "errored") throw new Error("Only errored judgments can be retried");
    if (["pending", "running", "judging"].includes(attempt.status)) {
      throw new Error(`Cannot retry a judge on an attempt in "${attempt.status}" state`);
    }
    const task = this.db.getBenchmarkTask(attempt.task_id);
    if (!task) throw new Error("Benchmark task no longer exists");

    const prompt = benchmarkJudgePrompt({
      title: task.title,
      prompt: task.prompt,
      judgeNotes: task.judge_notes,
      checkStatus: attempt.check_status,
      checkOutput: attempt.check_output,
      referenceDiff: task.reference_diff,
      candidateDiff: attempt.candidate_diff,
    });
    const fresh = await this.runSingleJudge(attempt.id, judgment.judge_index, judgment.judge, prompt);
    this.db.deleteBenchmarkJudgment(judgment.id);
    this.db.insertBenchmarkJudgment(fresh);

    const judgments = this.db.listBenchmarkJudgments(attempt.id);
    const agg = aggregateAttemptScore(judgments, attempt.check_status, !attempt.candidate_diff.trim());
    this.db.updateBenchmarkAttempt(attempt.id, agg);

    this.broadcastRun(runId);
    return this.db.getBenchmarkRun(runId)!;
  }

  leaderboard(suiteId: string, runId: string | null = null): BenchmarkLeaderboard {
    const suite = this.db.getBenchmarkSuite(suiteId);
    if (!suite) throw new Error("Benchmark suite not found");
    const tasks = this.db.listBenchmarkTasks(suiteId);
    const runs = this.db.listBenchmarkRuns(suiteId);
    const attempts = runs.flatMap((r) => this.db.listBenchmarkAttempts(r.id));
    return buildLeaderboard(suite, tasks, runs, attempts, runId);
  }

  private async executeRun(runId: string): Promise<void> {
    const ctrl = { cancelled: false };
    this.activeRuns.set(runId, ctrl);

    try {
      const run = this.db.getBenchmarkRun(runId);
      if (!run) return;
      const attempts = this.db.listBenchmarkAttempts(runId).filter((a) => a.status === "pending");
      const queue = new BenchmarkLaneQueue(attempts);

      const worker = async () => {
        while (!ctrl.cancelled) {
          const picked = queue.take();
          if (!picked) return;
          try {
            const resultStatus = await this.executeAttempt(run, picked.attempt, ctrl);
            if (resultStatus === "quota_limited" && run.pause_on_quota) {
              // Cancel this candidate's queued attempts now instead of letting
              // them hold concurrency slots until a worker reaches them.
              for (const dropped of queue.remove((a) => a.candidate_key === picked.attempt.candidate_key)) {
                this.db.updateBenchmarkAttempt(dropped.id, {
                  status: "cancelled",
                  error: "Paused after provider quota limit",
                  finished_ms: Date.now(),
                });
              }
            }
          } finally {
            queue.release(picked.lane);
          }
          this.broadcastRun(runId);
        }
      };

      const poolSize = Math.max(1, Math.min(run.concurrency, attempts.length || 1));
      await Promise.all(Array.from({ length: poolSize }, () => worker()));

      const latestRun = this.db.getBenchmarkRun(runId);
      if (latestRun && latestRun.status === "running") {
        this.db.updateBenchmarkRun(runId, {
          status: ctrl.cancelled ? "cancelled" : "completed",
          finished_ms: Date.now(),
        });
        this.broadcastRun(runId);
      }
    } catch (err) {
      this.db.updateBenchmarkRun(runId, {
        status: "failed",
        finished_ms: Date.now(),
        error: err instanceof Error ? err.message : String(err),
      });
      this.broadcastRun(runId);
    } finally {
      this.activeRuns.delete(runId);
    }
  }

  private async executeAttempt(
    run: BenchmarkRun,
    attempt: BenchmarkAttempt,
    ctrl: { cancelled: boolean },
  ): Promise<BenchmarkAttemptStatus> {
    const task = this.db.getBenchmarkTask(attempt.task_id);
    if (!task) {
      this.db.updateBenchmarkAttempt(attempt.id, {
        status: "failed",
        error: "Benchmark task no longer exists",
        finished_ms: Date.now(),
      });
      return "failed";
    }

    const startedMs = Date.now();
    this.db.updateBenchmarkAttempt(attempt.id, { status: "running", started_ms: startedMs });
    this.broadcastRun(run.id);

    const worktreeDir = mkdtempSync(join(tmpdir(), "corral-bench-"));
    let worktreeCreated = false;
    let sessionAddress: string | null = null;
    let finalStatus: BenchmarkAttemptStatus = "completed";
    let errorText: string | null = null;

    try {
      await execFileAsync(
        "git",
        ["-C", task.repo_path, "worktree", "add", "--detach", worktreeDir, task.base_sha],
        { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      );
      worktreeCreated = true;

      const reviewerInfo = this.resolveCandidateReviewer(attempt.candidate, task.base_sha, run.include_reviewer);
      const prompt = benchmarkCandidatePrompt(task, {
        reviewCommand: reviewerInfo.reviewCommand,
        reviewAgent: reviewerInfo.reviewAgent,
      });
      const attachments: WorkerAttachment[] = task.attachments.map((a) => ({
        filename: a.filename,
        contentType: a.content_type,
        data: Buffer.from(a.data_base64, "base64"),
      }));

      const session = await this.backend.start({
        taskId: null,
        name: `bench-${run.id.slice(0, 6)}-${attempt.candidate_key}-${attempt.repeat_index}`,
        repoPath: worktreeDir,
        git: null,
        prompt,
        attachments: attachments.length ? attachments : undefined,
        harness: attempt.candidate.harness,
        agent: attempt.candidate.agent ?? null,
        delegates: reviewerInfo.delegates,
        model: attempt.candidate.model ?? null,
        reasoning: attempt.candidate.reasoning ?? null,
      });
      sessionAddress = session.address;
      this.db.updateBenchmarkAttempt(attempt.id, { session_address: sessionAddress });

      const waitResult = await this.waitForSession(sessionAddress, run.timeout_ms, ctrl);
      if (waitResult === "cancelled") {
        await this.cleanupSession(sessionAddress);
        this.db.updateBenchmarkAttempt(attempt.id, {
          status: "cancelled",
          duration_ms: Date.now() - startedMs,
          finished_ms: Date.now(),
        });
        return "cancelled";
      }

      if (waitResult === "timed_out") {
        finalStatus = "timed_out";
        errorText = `Timed out after ${Math.round(run.timeout_ms / 1000)}s`;
      } else if (waitResult === "blocked") {
        finalStatus = "blocked";
        errorText = "Agent blocked on a question or permission in unattended mode";
      } else if (waitResult === "stopped") {
        const outcome = this.backend.lastRunOutcome
          ? await this.backend.lastRunOutcome(sessionAddress).catch(() => null)
          : null;
        const category = classifyStoppedRun(waitResult === "stopped" ? "error" : null, outcome, {
          initialRetryExhausted: true,
        });
        if (category === "quota") {
          finalStatus = "quota_limited";
          errorText = outcome?.text ?? "Provider quota/rate limit reached";
        }
      }

      await this.cleanupSession(sessionAddress);
      sessionAddress = null;

      // Capture working-tree diff including untracked files.
      await execFileAsync("git", ["-C", worktreeDir, "add", "-N", "."], {
        encoding: "utf8",
      }).catch(() => undefined);
      const diffRes = await execFileAsync("git", ["-C", worktreeDir, "diff", "HEAD"], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      const candidateDiff = diffRes.stdout ?? "";

      // Run deterministic verification command (task override > repo default).
      const checkCmd =
        (task.check_command && task.check_command.trim()) ||
        this.db.getBenchmarkRepoSetting(task.repo_path)?.check_command?.trim() ||
        "";
      const checkRes = await this.runDeterministicCheck(worktreeDir, checkCmd);

      // Attribute usage tokens/cost from local session logs if available.
      const usageStats = await this.collectWorktreeUsage(worktreeDir);

      const durationMs = Date.now() - startedMs;
      this.db.updateBenchmarkAttempt(attempt.id, {
        status: finalStatus === "completed" ? "judging" : finalStatus,
        candidate_diff: candidateDiff,
        check_status: checkRes.status,
        check_exit_code: checkRes.exitCode,
        check_output: checkRes.output,
        duration_ms: durationMs,
        input_tokens: usageStats.inputTokens,
        output_tokens: usageStats.outputTokens,
        cost_usd: usageStats.costUsd,
        error: errorText,
      });

      if (finalStatus !== "quota_limited") {
        await this.judgeAttempt(attempt.id, task, candidateDiff, checkRes.status, checkRes.output, run.judges);
      }

      this.db.updateBenchmarkAttempt(attempt.id, {
        status: finalStatus,
        finished_ms: Date.now(),
      });
      return finalStatus;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (sessionAddress) await this.cleanupSession(sessionAddress);
      this.db.updateBenchmarkAttempt(attempt.id, {
        status: "failed",
        error: msg,
        duration_ms: Date.now() - startedMs,
        finished_ms: Date.now(),
      });
      return "failed";
    } finally {
      if (worktreeCreated) {
        await execFileAsync("git", ["-C", task.repo_path, "worktree", "remove", "--force", worktreeDir], {
          encoding: "utf8",
        }).catch(() => undefined);
      }
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  }

  private resolveCandidateReviewer(
    candidate: BenchmarkCandidateConf,
    baseSha: string,
    includeReviewer: boolean,
  ): {
    reviewCommand: string | null;
    reviewAgent: { name: string; baseBranch: string } | null;
    delegates: WorkerDelegate[] | undefined;
  } {
    if (!includeReviewer || !candidate.review) {
      return { reviewCommand: null, reviewAgent: null, delegates: undefined };
    }
    const reviewer = reviewerBySummary(candidate.review, this.cfg.reviewers ?? []);
    if (!reviewer) {
      return { reviewCommand: candidate.review, reviewAgent: null, delegates: undefined };
    }
    if (isDelegateReviewer(reviewer)) {
      if (delegateConflict(reviewer, candidate.harness, candidate.agent)) {
        return { reviewCommand: null, reviewAgent: null, delegates: undefined };
      }
      const name = delegateAgentName(reviewer);
      return {
        reviewCommand: null,
        reviewAgent: { name, baseBranch: baseSha },
        delegates: [{ name, harness: reviewer.delegate, prompt: readSkillText("ocr-delegate.md", "") }],
      };
    }
    return {
      reviewCommand: reviewer.command.replaceAll("{base_branch}", () => baseSha),
      reviewAgent: null,
      delegates: undefined,
    };
  }

  private async runDeterministicCheck(
    cwd: string,
    command: string,
  ): Promise<{ status: BenchmarkCheckStatus; exitCode: number | null; output: string }> {
    if (!command) return { status: "none", exitCode: null, output: "" };
    try {
      const res = await execFileAsync("sh", ["-lc", command], {
        cwd,
        encoding: "utf8",
        timeout: this.checkTimeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().slice(0, 32_000);
      return { status: "pass", exitCode: 0, output: combined };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`.trim().slice(0, 32_000);
      return {
        status: "fail",
        exitCode: typeof e.code === "number" ? e.code : 1,
        output: combined,
      };
    }
  }

  private async collectWorktreeUsage(
    worktreeDir: string,
  ): Promise<{ inputTokens: number | null; outputTokens: number | null; costUsd: number | null }> {
    if (!this.usage) return { inputTokens: null, outputTokens: null, costUsd: null };
    try {
      await this.usage.refresh();
      const matching: UsageRecord[] = this.usage.records().filter((r) => r.cwd === worktreeDir);
      if (matching.length === 0) return { inputTokens: null, outputTokens: null, costUsd: null };
      const prices = { ...DEFAULT_PRICES, ...(this.cfg.usage?.prices ?? {}) };
      let inputTokens = 0;
      let outputTokens = 0;
      let costUsd = 0;
      let anyPriced = false;
      for (const r of matching) {
        inputTokens += r.input + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
        outputTokens += r.output;
        const c = recordCost(r, prices);
        if (c !== null) {
          costUsd += c;
          anyPriced = true;
        }
      }
      return {
        inputTokens,
        outputTokens,
        costUsd: anyPriced ? Math.round(costUsd * 10_000) / 10_000 : null,
      };
    } catch {
      return { inputTokens: null, outputTokens: null, costUsd: null };
    }
  }

  private async waitForSession(
    address: string,
    timeoutMs: number,
    ctrl: { cancelled: boolean },
  ): Promise<"done" | "blocked" | "stopped" | "timed_out" | "cancelled"> {
    const deadline = Date.now() + timeoutMs;
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: "done" | "blocked" | "stopped" | "timed_out" | "cancelled") => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        sub.stop();
        resolve(outcome);
      };

      const checkSession = (s: Pick<WorkerSession, "status" | "state" | "exit_code"> | null) => {
        if (!s) return;
        if (s.status === "blocked") {
          finish("blocked");
          return;
        }
        if (s.state === "finished" || (s.status && STOPPED_STATUSES.has(s.status))) {
          finish(s.status === "error" || (s.exit_code != null && s.exit_code !== 0) ? "stopped" : "done");
        }
      };

      const sub = this.backend.onEvent((e) => {
        if (e.address !== address) return;
        if (ctrl.cancelled) { finish("cancelled"); return; }
        if (e.status === "blocked") { finish("blocked"); return; }
        if (e.status && STOPPED_STATUSES.has(e.status)) {
          finish(e.status === "error" || (e.exit_code != null && e.exit_code !== 0) ? "stopped" : "done");
          return;
        }
        if (e.type === "finished") { finish("done"); return; }
      });

      const timer = setInterval(async () => {
        if (ctrl.cancelled) { finish("cancelled"); return; }
        if (Date.now() >= deadline) { finish("timed_out"); return; }
        try {
          const s = await this.backend.get(address);
          checkSession(s);
        } catch {
          /* ignore transient poll error */
        }
      }, this.pollIntervalMs);
    });
  }

  private async cleanupSession(address: string): Promise<void> {
    try {
      if (this.backend.archive) {
        await this.backend.archive(address);
        return;
      }
    } catch {
      /* fall back to kill */
    }
    await this.backend.kill(address).catch(() => undefined);
  }

  private async judgeAttempt(
    attemptId: string,
    task: BenchmarkTask,
    candidateDiff: string,
    checkStatus: BenchmarkCheckStatus,
    checkOutput: string,
    judges: BenchmarkJudgeConf[],
  ): Promise<void> {
    const diffEmpty = !candidateDiff.trim();
    if (diffEmpty || judges.length === 0) {
      const agg = aggregateAttemptScore([], checkStatus, diffEmpty);
      this.db.updateBenchmarkAttempt(attemptId, agg);
      return;
    }

    const prompt = benchmarkJudgePrompt({
      title: task.title,
      prompt: task.prompt,
      judgeNotes: task.judge_notes,
      checkStatus,
      checkOutput,
      referenceDiff: task.reference_diff,
      candidateDiff,
    });

    const judgments: BenchmarkJudgment[] = [];
    for (let i = 0; i < judges.length; i++) {
      const j = await this.runSingleJudge(attemptId, i, judges[i], prompt);
      this.db.insertBenchmarkJudgment(j);
      judgments.push(j);
    }

    const agg = aggregateAttemptScore(judgments, checkStatus, false);
    this.db.updateBenchmarkAttempt(attemptId, agg);
  }

  private async runSingleJudge(
    attemptId: string,
    judgeIndex: number,
    judge: BenchmarkJudgeConf,
    prompt: string,
  ): Promise<BenchmarkJudgment> {
    const started = Date.now();
    let lastError = "";
    let lastRaw = "";

    // Retry once if the judge errors or returns malformed JSON.
    for (let attempt = 0; attempt < 2; attempt++) {
      const judgeDir = mkdtempSync(join(tmpdir(), "corral-judge-"));
      let addr: string | null = null;
      try {
        const session = await this.backend.start({
          taskId: null,
          name: `bench-judge-${attemptId.slice(0, 6)}-${judgeIndex}`,
          repoPath: judgeDir,
          git: null,
          prompt,
          harness: judge.harness,
          agent: judge.agent ?? null,
          model: judge.model ?? null,
          reasoning: judge.reasoning ?? null,
        });
        addr = session.address;

        const waitRes = await this.waitForSession(addr, this.judgeTimeoutMs, { cancelled: false });
        if (waitRes === "timed_out") throw new Error("Judge timed out");

        const raw = await this.readJudgeResponse(addr);
        lastRaw = raw;
        const parsed = parseJudgeJson(raw);
        await this.cleanupSession(addr);
        addr = null;

        return {
          id: randomUUID(),
          attempt_id: attemptId,
          judge_index: judgeIndex,
          judge_label: judge.label,
          judge,
          status: "ok",
          correctness: parsed.correctness,
          completeness: parsed.completeness,
          code_quality: parsed.code_quality,
          tests: parsed.tests,
          score: parsed.score,
          rationale: parsed.rationale,
          raw_output: raw,
          error: null,
          duration_ms: Date.now() - started,
          created_ms: Date.now(),
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (addr) await this.cleanupSession(addr);
      } finally {
        rmSync(judgeDir, { recursive: true, force: true });
      }
    }

    return {
      id: randomUUID(),
      attempt_id: attemptId,
      judge_index: judgeIndex,
      judge_label: judge.label,
      judge,
      status: "errored",
      correctness: null,
      completeness: null,
      code_quality: null,
      tests: null,
      score: null,
      rationale: "",
      raw_output: lastRaw,
      error: lastError || "Judge failed",
      duration_ms: Date.now() - started,
      created_ms: Date.now(),
    };
  }

  private async readJudgeResponse(address: string): Promise<string> {
    if (this.backend.lastRunOutcome) {
      const outcome = await this.backend.lastRunOutcome(address).catch(() => null);
      if (outcome?.text?.trim()) return outcome.text;
    }
    const hist = await this.backend.history(address).catch(() => "");
    if (hist.trim()) return hist;
    return await this.backend.read(address, 200).catch(() => "");
  }
}
