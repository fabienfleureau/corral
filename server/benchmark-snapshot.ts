// Snapshot a completed Corral `code` task into a frozen BenchmarkTask (ADR 0041).

import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { Db } from "./db.ts";
import type { BenchmarkTask, BenchmarkTaskAttachment } from "./types.ts";

function runCli(cmd: string, args: string[], cwd?: string): string | null {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch {
    return null;
  }
}

function isGitHubPr(url: string): boolean {
  return /\/pull\/\d+\/?$/.test(url);
}

function isGitLabMr(url: string): boolean {
  return /\/-\/merge_requests\/\d+\/?$/.test(url);
}

export interface SnapshotOverrides {
  title?: string;
  base_sha?: string;
  reference_diff?: string;
  check_command?: string | null;
  judge_notes?: string;
}

export function snapshotTaskForBenchmark(
  db: Db,
  suiteId: string,
  sourceTaskId: string,
  overrides: SnapshotOverrides = {},
): BenchmarkTask {
  const suite = db.getBenchmarkSuite(suiteId);
  if (!suite) throw new Error("Benchmark suite not found");

  const task = db.getTask(sourceTaskId);
  if (!task) throw new Error("Source task not found");
  if (!task.repo_path) throw new Error("Source task has no repository path");

  const attachments: BenchmarkTaskAttachment[] = db
    .taskAttachmentFiles(sourceTaskId)
    .map((file) => ({
      filename: file.filename,
      content_type: file.contentType,
      bytes: file.data.length,
      data_base64: Buffer.from(file.data).toString("base64"),
    }));

  let baseSha = overrides.base_sha?.trim() ?? "";
  let referenceDiff = overrides.reference_diff ?? "";

  if ((!baseSha || !referenceDiff) && task.pr_url) {
    if (isGitHubPr(task.pr_url)) {
      if (!baseSha) {
        const jsonOut = runCli("gh", ["pr", "view", task.pr_url, "--json", "baseRefOid"], task.repo_path);
        if (jsonOut) {
          try {
            const parsed = JSON.parse(jsonOut) as { baseRefOid?: string };
            if (parsed.baseRefOid) baseSha = parsed.baseRefOid;
          } catch {
            /* ignore */
          }
        }
      }
      if (!referenceDiff) {
        const diff = runCli("gh", ["pr", "diff", task.pr_url], task.repo_path);
        if (diff) referenceDiff = diff;
      }
    } else if (isGitLabMr(task.pr_url)) {
      if (!referenceDiff) {
        const diff = runCli("glab", ["mr", "diff", task.pr_url], task.repo_path);
        if (diff) referenceDiff = diff;
      }
    }
  }

  if (!baseSha) {
    const baseRef = task.base_branch?.trim() || "HEAD";
    const resolved =
      (task.branch && runCli("git", ["-C", task.repo_path, "merge-base", baseRef, task.branch])) ||
      (task.branch && runCli("git", ["-C", task.repo_path, "merge-base", `origin/${baseRef}`, task.branch])) ||
      runCli("git", ["-C", task.repo_path, "rev-parse", "--verify", `${baseRef}^{commit}`]) ||
      runCli("git", ["-C", task.repo_path, "rev-parse", "--verify", `origin/${baseRef}^{commit}`]) ||
      runCli("git", ["-C", task.repo_path, "rev-parse", "--verify", "HEAD^{commit}"]);
    if (!resolved) {
      throw new Error("Could not resolve a base commit SHA for this task; provide base_sha manually");
    }
    baseSha = resolved;
  }

  if (!referenceDiff && task.branch) {
    const localDiff = runCli("git", ["-C", task.repo_path, "diff", `${baseSha}..${task.branch}`]);
    if (localDiff) referenceDiff = localDiff;
  }

  const now = Date.now();
  return {
    id: randomUUID(),
    suite_id: suiteId,
    source_task_id: task.id,
    title: overrides.title?.trim() || task.title,
    prompt: task.prompt,
    repo_path: task.repo_path,
    base_sha: baseSha,
    reference_diff: referenceDiff,
    pr_url: task.pr_url ?? null,
    check_command: overrides.check_command !== undefined ? overrides.check_command : null,
    judge_notes: overrides.judge_notes?.trim() ?? "",
    attachments,
    created_ms: now,
    updated_ms: now,
  };
}
