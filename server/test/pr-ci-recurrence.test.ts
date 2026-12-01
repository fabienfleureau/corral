// Observe-only CI recurrence signal from the Liza study's first experiment:
// one readout when a named check fails conclusively on three distinct heads.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../db.ts";
import { syncTaskPr, type PrInfo } from "../pr.ts";
import {
  CI_RECURRENCE_THRESHOLD,
  findRecurrence,
  observeHead,
  safeRunUrl,
  type PrCheckRecurrence,
  type PrHeadChecks,
  type PrObservedCheck,
} from "../pr-ci-recurrence.ts";
import type { Task } from "../types.ts";

const URL = "https://github.com/acme/app/pull/7";
const hub = { broadcast: () => undefined };

function task(): Task {
  const now = Date.now();
  return {
    id: "task-1", title: "Add caching", prompt: "", kind: "code", repo_path: "/tmp/repo",
    target: "claude", target_state: "suggested", base_branch: null, branch: "feat-x",
    worktree_path: null, assignee: null, jira_key: null, jira_url: null, jira_parent_key: null,
    pr_url: URL, pr_meta: null, status: "done", terminal_address: null, exit_code: null,
    created_ms: now, updated_ms: now,
  };
}

function prAt(sha: string, state: PrObservedCheck["state"] = "failure", headChecks?: PrObservedCheck[]): PrInfo {
  const check = headChecks ?? [{ key: "CheckRun:11", name: "build", state, url: `https://github.com/acme/app/actions/runs/${sha}` }];
  return {
    url: URL, title: "Add caching", state: "OPEN", number: 7, description: "", additions: 1, deletions: 0,
    changed_files: 1, head_sha: sha, provider: "github", mergeable: "MERGEABLE", base_ref: "main",
    review_decision: null, human_approvals: null,
    checks: { total: check.length, failed: check.filter((c) => c.state === "failure").length, pending: check.some((c) => c.state === "pending") },
    failed_checks: check.filter((c) => c.state === "failure").map((c) => ({ name: c.name, conclusion: "failure", url: c.url ?? null })),
    head_checks: check,
    threads: [], threads_known: true,
  };
}

function failedHeads(count: number): PrHeadChecks[] {
  return Array.from({ length: count }, (_, i) => ({
    sha: `sha-${i + 1}`,
    checks: [{ key: "CheckRun:11", name: "build", state: "failure" as const, url: `https://ci.example/run/${i + 1}` }],
  }));
}

test("duplicate polls count once and three distinct heads produce a linked readout", () => {
  const check: PrObservedCheck = { key: "CheckRun:11", name: "build", state: "failure", url: "https://ci.example/run/a" };
  let history = observeHead([], prAt("aaa", "failure", [check]));
  history = observeHead(history, prAt("aaa", "failure", [check]));
  history = observeHead(history, prAt("aaa", "failure", [check]));
  assert.equal(history.length, 1, "polls of one head replace that head");
  assert.equal(findRecurrence(history), null);

  history = observeHead(history, prAt("bbb", "failure", [{ ...check, url: "https://ci.example/run/b" }]));
  assert.equal(findRecurrence(history), null, "two heads are not enough");
  history = observeHead(history, prAt("ccc", "failure", [{ ...check, url: "https://ci.example/run/c" }]));
  const found = findRecurrence(history);
  assert.deepEqual(found?.shas, ["aaa", "bbb", "ccc"]);
  assert.deepEqual(found?.urls, ["https://ci.example/run/a", "https://ci.example/run/b", "https://ci.example/run/c"]);
  assert.equal(found?.name, "build");
  assert.equal(found?.episode, "CheckRun:11|aaa");
});

test("a successful rerun on one head ends the episode", () => {
  const history = observeHead(observeHead(observeHead([], prAt("aaa")), prAt("bbb")), prAt("ccc"));
  const active = findRecurrence(history);
  assert.ok(active);
  const rerun = observeHead(history, prAt("ccc", "pass"));
  assert.equal(findRecurrence(rerun, active), null);
});

test("missing, pending and ambiguous results break a run", () => {
  const check: PrObservedCheck = { key: "CheckRun:11", name: "build", state: "failure" };
  let history = observeHead([], prAt("aaa", "failure", [check]));
  history = observeHead(history, prAt("bbb", "failure", [check]));
  history = observeHead(history, prAt("ccc", "failure", [{ key: "CheckRun:22", name: "lint", state: "failure" }]));
  assert.equal(findRecurrence(history), null, "build missing on the middle head");

  history = observeHead(history, prAt("ccc", "pending", [{ ...check, state: "pending" }]));
  assert.equal(findRecurrence(history), null, "pending is not conclusive");

  history = observeHead(history, prAt("ccc", "failure", [check, { ...check, state: "pass" }]));
  const latest = history[history.length - 1];
  assert.equal(latest.checks[0].state, "ambiguous", "two results for one identity are ambiguous");
  assert.equal(findRecurrence(history), null);

  const longRun = findRecurrence(failedHeads(CI_RECURRENCE_THRESHOLD + 3));
  assert.equal(longRun?.shas.length, CI_RECURRENCE_THRESHOLD + 3, "a longer run keeps every observed head");
});

test("provider check ids survive renames; name-only checks do not", () => {
  let history = observeHead([], prAt("aaa", "failure", [{ key: "CheckRun:11", name: "build", state: "failure" }]));
  history = observeHead(history, prAt("bbb", "failure", [{ key: "CheckRun:11", name: "compile", state: "failure" }]));
  history = observeHead(history, prAt("ccc", "failure", [{ key: "CheckRun:11", name: "compile", state: "failure" }]));
  assert.equal(findRecurrence(history)?.name, "compile", "the stable id keeps the episode");

  let named = observeHead([], prAt("aaa", "failure", [{ key: "name:build", name: "build", state: "failure" }]));
  named = observeHead(named, prAt("bbb", "failure", [{ key: "name:compile", name: "compile", state: "failure" }]));
  named = observeHead(named, prAt("ccc", "failure", [{ key: "name:compile", name: "compile", state: "failure" }]));
  assert.equal(findRecurrence(named), null, "a renamed name-only check starts a new run");
});

test("GitLab's aggregate pipeline failure never establishes a run", () => {
  const gitlab: PrInfo = { ...prAt("aaa"), provider: "gitlab", head_checks: undefined };
  let history = observeHead([], gitlab);
  history = observeHead(history, { ...gitlab, head_sha: "bbb" });
  history = observeHead(history, { ...gitlab, head_sha: "ccc" });
  assert.deepEqual(history, []);
  assert.equal(findRecurrence(history), null);
  assert.equal(safeRunUrl("https://ci.example/run/1?a=(b)"), "https://ci.example/run/1?a=%28b%29");
  assert.equal(safeRunUrl("javascript:alert(1)"), null);
});

test("syncTaskPr annotates the PR item once per episode and clears it on a pass", async () => {
  const db = new Db(":memory:");
  db.insertTask(task());
  const sync = (p: PrInfo) => syncTaskPr(db, hub, db.getTask("task-1")!, { finder: () => p });
  const item = () => db.listItems({ kind: "pr" })[0];
  const alerts = () => (db.raw.prepare("SELECT COUNT(*) AS n FROM metrics_events WHERE name = 'pr.check_recurrence'").get() as { n: number }).n;

  await sync(prAt("aaa"));
  await sync(prAt("bbb"));
  assert.equal(item().body.includes("CI recurrence"), false);
  await sync(prAt("ccc"));
  assert.match(item().body, /\| CI recurrence \| build failed on 3 consecutive heads:/);
  assert.match(item().body, /\[aaa\]\(https:\/\/github\.com\/acme\/app\/actions\/runs\/aaa\)/);
  assert.equal(alerts(), 1);

  await sync(prAt("ccc"));
  assert.equal(alerts(), 1, "a repeated poll does not log a second alert");

  await sync(prAt("ddd"));
  assert.match(item().body, /build failed on 4 consecutive heads:/);
  assert.equal(alerts(), 1, "a longer streak is the same episode");

  await sync(prAt("ddd", "pass"));
  assert.equal(item().body.includes("CI recurrence"), false);
  const cleared = JSON.parse(db.getTask("task-1")!.pr_meta ?? "{}") as { ci_recurrence?: PrCheckRecurrence };
  assert.equal(cleared.ci_recurrence, undefined);
  assert.equal(item().ready, 1, "the readout does not change the gate");

  await sync(prAt("eee"));
  await sync(prAt("fff"));
  await sync(prAt("ggg"));
  assert.match(item().body, /build failed on 3 consecutive heads:/);
  assert.equal(alerts(), 2, "a new episode after a pass is logged again");
  db.close();
});
