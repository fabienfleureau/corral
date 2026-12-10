// Benchmark scoring, diff hygiene, multi-judge aggregation, and leaderboard
// builder (ADR 0041). Pure functions, no I/O.

import type {
  BenchmarkAttempt,
  BenchmarkCheckStatus,
  BenchmarkJudgment,
  BenchmarkLeaderboard,
  BenchmarkLeaderboardCell,
  BenchmarkLeaderboardRow,
  BenchmarkRun,
  BenchmarkSuite,
  BenchmarkTask,
} from "./types.ts";

export const RUBRIC_WEIGHTS = {
  correctness: 0.4,
  completeness: 0.25,
  code_quality: 0.2,
  tests: 0.15,
} as const;

export const CHECK_FAIL_SCORE_CAP = 40;
export const DISAGREEMENT_SPREAD_THRESHOLD = 20;

const LOCKFILE_OR_NOISE_PATTERNS: RegExp[] = [
  /(?:^|\/)package-lock\.json$/,
  /(?:^|\/)pnpm-lock\.yaml$/,
  /(?:^|\/)yarn\.lock$/,
  /(?:^|\/)Cargo\.lock$/,
  /(?:^|\/)go\.sum$/,
  /(?:^|\/)Gemfile\.lock$/,
  /(?:^|\/)poetry\.lock$/,
  /(?:^|\/)composer\.lock$/,
  /\.min\.(?:js|css)$/,
  /(?:^|\/)dist\//,
];

function isNoisePath(filePath: string): boolean {
  return LOCKFILE_OR_NOISE_PATTERNS.some((re) => re.test(filePath));
}

/**
 * Strip lockfiles/generated noise from a unified diff and truncate oversized
 * diffs with a file-stat summary so judges see signal, not bloat.
 */
export function sanitizeDiffForJudge(diff: string, maxChars = 40_000): string {
  const trimmed = diff.trim();
  if (!trimmed) return "";

  const parts = trimmed.split(/(?=^diff --git )/m).filter(Boolean);
  // If not a standard `diff --git` patch, fall back to plain truncation.
  if (parts.length === 0 || !parts[0].startsWith("diff --git ")) {
    if (trimmed.length <= maxChars) return trimmed;
    return `${trimmed.slice(0, maxChars)}\n\n[diff truncated at ${maxChars} chars]`;
  }

  const kept: string[] = [];
  const stats: { path: string; added: number; removed: number; stripped: boolean }[] = [];

  for (const chunk of parts) {
    const header = chunk.split("\n", 1)[0] ?? "";
    const match = header.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const filePath = match ? match[2] : header.replace(/^diff --git /, "").trim();
    const stripped = isNoisePath(filePath);
    let added = 0;
    let removed = 0;
    for (const line of chunk.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) added++;
      else if (line.startsWith("-") && !line.startsWith("---")) removed++;
    }
    stats.push({ path: filePath, added, removed, stripped });
    if (!stripped) kept.push(chunk);
  }

  const strippedCount = stats.filter((s) => s.stripped).length;
  const keptText = kept.join("");
  const summaryLines = [
    `Files changed (${stats.length} total${strippedCount ? `, ${strippedCount} lockfile/generated stripped` : ""}):`,
    ...stats.map((s) => `  ${s.path} (+${s.added} / -${s.removed})${s.stripped ? " [stripped]" : ""}`),
  ];
  const summary = summaryLines.join("\n");

  if (!keptText.trim()) {
    return `${summary}\n\n[all changed files were lockfiles/generated noise]`;
  }

  const prefix = strippedCount > 0 ? `${summary}\n\n` : "";
  if (prefix.length + keptText.length <= maxChars) {
    return `${prefix}${keptText}`.trim();
  }

  const headerWithNotice = `${summary}\n\n[diff truncated to ${maxChars} chars]\n\n`;
  const budget = Math.max(500, maxChars - headerWithNotice.length);
  return `${headerWithNotice}${keptText.slice(0, budget)}`.trim();
}

export interface ParsedJudgeScore {
  correctness: number;
  completeness: number;
  code_quality: number;
  tests: number;
  score: number;
  rationale: string;
}

/** Map 1..5 rubric scores onto 0..100 using the fixed v1 weights. */
export function computeRubricScore(dims: {
  correctness: number;
  completeness: number;
  code_quality: number;
  tests: number;
}): number {
  const weighted =
    dims.correctness * RUBRIC_WEIGHTS.correctness +
    dims.completeness * RUBRIC_WEIGHTS.completeness +
    dims.code_quality * RUBRIC_WEIGHTS.code_quality +
    dims.tests * RUBRIC_WEIGHTS.tests;
  return Math.round(((weighted - 1) / 4) * 1000) / 10;
}

function validateDim(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > 5) {
    throw new Error(`Judge "${name}" must be a number between 1 and 5`);
  }
  return value;
}

/** Extract and validate a strict JSON rubric response from a judge session. */
export function parseJudgeJson(raw: string): ParsedJudgeScore {
  const text = raw.trim();
  if (!text) throw new Error("Empty judge response");

  const candidates: string[] = [text];
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) candidates.unshift(fenceMatch[1].trim());
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }

  let parsed: Record<string, unknown> | null = null;
  let lastErr: unknown = null;
  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
        break;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (!parsed) {
    throw new Error(`Invalid judge JSON: ${lastErr instanceof Error ? lastErr.message : "could not parse object"}`);
  }

  const correctness = validateDim(parsed.correctness, "correctness");
  const completeness = validateDim(parsed.completeness, "completeness");
  const code_quality = validateDim(parsed.code_quality, "code_quality");
  const tests = validateDim(parsed.tests, "tests");
  const rationale = typeof parsed.rationale === "string" ? parsed.rationale.trim() : "";
  if (!rationale) throw new Error('Judge "rationale" must be a non-empty string');

  return {
    correctness,
    completeness,
    code_quality,
    tests,
    score: computeRubricScore({ correctness, completeness, code_quality, tests }),
    rationale,
  };
}

export function aggregateAttemptScore(
  judgments: Pick<BenchmarkJudgment, "status" | "score">[],
  checkStatus: BenchmarkCheckStatus,
  diffEmpty: boolean,
): {
  raw_judge_score: number | null;
  composite_score: number | null;
  disagreement: boolean;
  judge_warning: boolean;
} {
  if (diffEmpty) {
    return {
      raw_judge_score: 0,
      composite_score: 0,
      disagreement: false,
      judge_warning: false,
    };
  }
  const judgeWarning = judgments.some((j) => j.status === "errored");
  const scores = judgments
    .filter((j) => j.status === "ok" && typeof j.score === "number" && Number.isFinite(j.score))
    .map((j) => j.score as number);

  if (scores.length === 0) {
    return {
      raw_judge_score: null,
      composite_score: null,
      disagreement: false,
      judge_warning: judgeWarning,
    };
  }

  const sorted = [...scores].sort((a, b) => a - b);
  const raw =
    sorted.length === 3
      ? sorted[1]
      : Math.round((sorted.reduce((sum, s) => sum + s, 0) / sorted.length) * 10) / 10;

  const spread = sorted.length >= 2 ? sorted[sorted.length - 1] - sorted[0] : 0;
  const disagreement = spread > DISAGREEMENT_SPREAD_THRESHOLD;
  const composite =
    checkStatus === "fail"
      ? Math.min(raw, CHECK_FAIL_SCORE_CAP)
      : raw;

  return {
    raw_judge_score: raw,
    composite_score: Math.round(composite * 10) / 10,
    disagreement,
    judge_warning: judgeWarning,
  };
}

function meanOrNull(nums: number[]): number | null {
  if (nums.length === 0) return null;
  return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
}

export function buildLeaderboard(
  suite: BenchmarkSuite,
  tasks: BenchmarkTask[],
  runs: BenchmarkRun[],
  attempts: BenchmarkAttempt[],
  runId: string | null = null,
): BenchmarkLeaderboard {
  const filteredRuns = runId ? runs.filter((r) => r.id === runId) : runs;
  const runIds = new Set(filteredRuns.map((r) => r.id));
  const relevantAttempts = attempts.filter((a) => runIds.has(a.run_id));

  // If comparing across all runs of a suite, keep the latest run's attempts per
  // (candidate_key, task_id, repeat_index) so re-runs replace older numbers.
  const latestBySlot = new Map<string, BenchmarkAttempt>();
  const runCreated = new Map(filteredRuns.map((r) => [r.id, r.created_ms]));
  for (const a of relevantAttempts) {
    const slot = `${a.candidate_key}::${a.task_id}::${a.repeat_index}`;
    const prev = latestBySlot.get(slot);
    if (!prev || (runCreated.get(a.run_id) ?? 0) >= (runCreated.get(prev.run_id) ?? 0)) {
      latestBySlot.set(slot, a);
    }
  }

  const deduped = [...latestBySlot.values()];
  const byCandidate = new Map<string, BenchmarkAttempt[]>();
  for (const a of deduped) {
    const list = byCandidate.get(a.candidate_key) ?? [];
    list.push(a);
    byCandidate.set(a.candidate_key, list);
  }

  const rows: BenchmarkLeaderboardRow[] = [];
  for (const [candidateKey, candAttempts] of byCandidate.entries()) {
    const first = candAttempts[0];
    const cells: Record<string, BenchmarkLeaderboardCell> = {};
    const allComposites: number[] = [];
    const allRaws: number[] = [];
    const allDurations: number[] = [];
    let totalCost = 0;
    let hasCost = false;
    let totalIn = 0;
    let totalOut = 0;
    let checkTotal = 0;
    let checkPass = 0;

    for (const task of tasks) {
      const taskAttempts = candAttempts.filter((a) => a.task_id === task.id);
      if (taskAttempts.length === 0) continue;
      const composites = taskAttempts.map((a) => a.composite_score).filter((v): v is number => v !== null);
      const raws = taskAttempts.map((a) => a.raw_judge_score).filter((v): v is number => v !== null);
      const durations = taskAttempts.map((a) => a.duration_ms).filter((v): v is number => v !== null);
      const costs = taskAttempts.map((a) => a.cost_usd).filter((v): v is number => v !== null);

      const passCount = taskAttempts.filter((a) => a.check_status === "pass").length;
      const failCount = taskAttempts.filter((a) => a.check_status === "fail").length;
      const checkStatus: BenchmarkCheckStatus | "mixed" =
        passCount > 0 && failCount > 0
          ? "mixed"
          : failCount > 0
            ? "fail"
            : passCount > 0
              ? "pass"
              : "none";

      for (const a of taskAttempts) {
        if (a.check_status === "pass") { checkTotal++; checkPass++; }
        else if (a.check_status === "fail") { checkTotal++; }
        if (a.input_tokens != null) totalIn += a.input_tokens;
        if (a.output_tokens != null) totalOut += a.output_tokens;
      }

      allComposites.push(...composites);
      allRaws.push(...raws);
      allDurations.push(...durations);
      if (costs.length > 0) {
        totalCost += costs.reduce((s, c) => s + c, 0);
        hasCost = true;
      }

      const spreadComposite =
        composites.length >= 2
          ? Math.round((Math.max(...composites) - Math.min(...composites)) * 10) / 10
          : null;

      cells[task.id] = {
        task_id: task.id,
        attempt_ids: taskAttempts.map((a) => a.id),
        mean_composite: meanOrNull(composites),
        spread_composite: spreadComposite,
        mean_raw_judge: meanOrNull(raws),
        pass_count: passCount,
        total_count: taskAttempts.length,
        check_status: checkStatus,
        disagreement: taskAttempts.some((a) => a.disagreement),
        judge_warning: taskAttempts.some((a) => a.judge_warning),
        avg_duration_ms: meanOrNull(durations),
        total_cost_usd: costs.length > 0 ? Math.round(costs.reduce((s, c) => s + c, 0) * 10_000) / 10_000 : null,
      };
    }

    rows.push({
      candidate_key: candidateKey,
      candidate_label: first.candidate_label,
      candidate: first.candidate,
      avg_composite: meanOrNull(allComposites),
      avg_raw_judge: meanOrNull(allRaws),
      pass_rate: checkTotal > 0 ? Math.round((checkPass / checkTotal) * 1000) / 10 : null,
      avg_duration_ms: meanOrNull(allDurations),
      total_cost_usd: hasCost ? Math.round(totalCost * 10_000) / 10_000 : null,
      total_input_tokens: totalIn,
      total_output_tokens: totalOut,
      cells,
    });
  }

  rows.sort((a, b) => (b.avg_composite ?? -1) - (a.avg_composite ?? -1));

  return {
    suite_id: suite.id,
    suite_name: suite.name,
    run_id: runId,
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, repo_path: t.repo_path })),
    rows,
  };
}

function escapeMd(text: string): string {
  return text.replace(/[|\\]/g, "\\$&").replace(/\r?\n/g, " ");
}

export function leaderboardToMarkdown(board: BenchmarkLeaderboard): string {
  const headers = [
    "Candidate",
    "Composite",
    "Pass Rate",
    "Raw Judge",
    "Avg Time",
    "Total Cost",
    ...board.tasks.map((t) => escapeMd(t.title)),
  ];
  const sep = headers.map(() => "---");
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
  ];

  for (const row of board.rows) {
    const fmtScore = (v: number | null) => (v == null ? "—" : `${v.toFixed(1)}`);
    const fmtTime = (ms: number | null) => (ms == null ? "—" : `${Math.round(ms / 1000)}s`);
    const fmtCost = (usd: number | null) => (usd == null ? "—" : `$${usd.toFixed(3)}`);
    const cells = board.tasks.map((t) => {
      const c = row.cells[t.id];
      if (!c) return "—";
      const score = c.mean_composite == null ? "—" : c.mean_composite.toFixed(1);
      const spread = c.spread_composite != null ? ` (±${c.spread_composite.toFixed(1)})` : "";
      const check = c.check_status === "none" ? "" : ` [${c.check_status.toUpperCase()}]`;
      return `${score}${spread}${check}`;
    });
    lines.push(
      `| ${[
        escapeMd(row.candidate_label),
        fmtScore(row.avg_composite),
        row.pass_rate == null ? "—" : `${row.pass_rate.toFixed(0)}%`,
        fmtScore(row.avg_raw_judge),
        fmtTime(row.avg_duration_ms),
        fmtCost(row.total_cost_usd),
        ...cells,
      ].join(" | ")} |`,
    );
  }
  return lines.join("\n");
}
