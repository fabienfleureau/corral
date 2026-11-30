// Per-epic usage rollup (ADR 0032): child task spend is exact (worktree -> task
// -> epic), epic agent cycle spend is estimated from the epic's working
// directory and the cycle's time window.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppState } from "../api.ts";
import { Db } from "../db.ts";
import { epicUsageRows, type EpicCycle, type EpicUsageEpic } from "../epic-usage.ts";
import type { Task } from "../types.ts";
import type { UsageRecord } from "../usage.ts";
import type { UsageScanner } from "../usage.ts";

const HOUR = 3_600_000;
const now = Date.UTC(2026, 4, 20, 12);
const prices = { "claude-opus-5-5": { input: 5, output: 25 } };

const record = (over: Partial<UsageRecord> = {}): UsageRecord => ({
  agent: "claude", key: `k${Math.random()}`, ts: now - HOUR, model: "claude-opus-5-5", cwd: "/repo",
  input: 1_000_000, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, ...over,
});

const task = (id: string, epicId: string | null, over: Partial<Task> = {}): Task => ({
  id, title: `${id} title`, prompt: "work", repo_path: "/repo", target: "claude", target_state: "confirmed",
  base_branch: null, branch: null, worktree_path: null, assignee: null, jira_key: id, jira_url: null,
  jira_parent_key: null, jira_status: null, pr_url: null, pr_meta: null, status: "open",
  terminal_address: null, exit_code: null, created_ms: 1, updated_ms: 1, epic_id: epicId, epic_out: 0, ...over,
});

const epic = (id: string, repoPath: string): EpicUsageEpic => ({ id, jira_key: `E-${id}`, title: `${id} epic`, repo_path: repoPath });

test("epic rollup: child task spend is exact, agent cycle spend needs a cycle window", () => {
  const epics = [epic("e1", "/repo")];
  const tasks = [task("E-1", "e1", { worktree_path: "/wt/ex-1" })];
  const cycles: EpicCycle[] = [{ epic_id: "e1", started_ms: now - 2 * HOUR, finished_ms: now - HOUR / 2 }];
  const rows = epicUsageRows({
    records: [
      record({ cwd: "/wt/ex-1/src", ts: now - 5 * HOUR }), // child task, any time in range
      record({ cwd: "/repo", ts: now - HOUR }), // coordinator cycle
      record({ cwd: "/repo/nested", ts: now - HOUR }), // coordinator cycle, subdirectory
      record({ cwd: "/repo", ts: now - 30 * HOUR }), // same folder, no cycle: unattributed
      record({ cwd: "/elsewhere", ts: now - HOUR }), // not the epic at all
    ],
    tasks,
    epics,
    cycles,
    prices,
    since_ms: now - 48 * HOUR,
    now,
    limits: new Map([["e1", 2]]),
  });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.epic_id, "e1");
  assert.equal(row.tasks.calls, 1);
  assert.equal(row.agent.calls, 2);
  assert.equal(row.total.calls, 3);
  assert.equal(row.total.tokens, 3_000_000);
  assert.equal(row.total.cost_usd, 15);
  assert.equal(row.limit, 2);
  assert.equal(row.running_tasks, 0);
});

test("epic rollup: an unfinished cycle counts up to now, a range cut drops older records", () => {
  const epics = [epic("e1", "/repo")];
  const rows = epicUsageRows({
    records: [
      record({ ts: now - 60_000 }),
      record({ ts: now - 10 * 24 * HOUR }), // outside a 7-day window
    ],
    tasks: [],
    epics,
    cycles: [{ epic_id: "e1", started_ms: now - HOUR, finished_ms: null }],
    prices,
    since_ms: now - 7 * 24 * HOUR,
    now,
  });
  assert.equal(rows[0].agent.calls, 1, "the running cycle window is open until now");
  assert.equal(rows[0].agent.cost_usd, 5);
});

test("epic rollup: works without a working directory, and the most specific folder wins", () => {
  const tasks = [
    task("E-1", "e1", { worktree_path: "/wt/ex-1" }),
    task("E-2", "e2", { worktree_path: "/wt/ex-2" }),
    task("E-3", "e3", { worktree_path: "/wt/ex-3" }),
  ];
  const rows = epicUsageRows({
    records: [
      record({ cwd: "/wt/ex-1" }),
      record({ cwd: "/repo/inner", ts: now - HOUR }),
    ],
    tasks,
    // e3 has no working directory: its task spend still counts.
    epics: [epic("e1", "/repo"), epic("e2", "/repo/inner"), epic("e3", "")],
    cycles: [
      { epic_id: "e1", started_ms: now - 2 * HOUR, finished_ms: now - HOUR / 2 },
      { epic_id: "e2", started_ms: now - 2 * HOUR, finished_ms: now - HOUR / 2 },
    ],
    prices,
    since_ms: null,
    now,
  });
  const byId = new Map(rows.map((row) => [row.epic_id, row]));
  assert.equal(byId.get("e1")!.tasks.calls, 1);
  assert.equal(byId.get("e1")!.agent.calls, 0, "the nested epic owns the nested folder");
  assert.equal(byId.get("e2")!.agent.calls, 1);
  assert.equal(byId.get("e3")!.tasks.calls, 0);
  assert.equal(byId.get("e3")!.total.cost_usd, 0);
  assert.equal(byId.get("e3")!.limit, null, "no saved setting means no known cap here");
  // Biggest spend first.
  assert.deepEqual(rows.map((row) => row.epic_id), ["e1", "e2", "e3"]);
});

test("epic rollup: running tasks and unpriced models are reported, not guessed", () => {
  const rows = epicUsageRows({
    records: [record({ model: "unknown-model", cwd: "/wt/ex-1" })],
    tasks: [
      task("E-1", "e1", { status: "dispatched", worktree_path: "/wt/ex-1" }),
      task("E-2", "e1", { status: "open" }),
    ],
    epics: [epic("e1", "")],
    cycles: [],
    prices,
    since_ms: null,
    now,
    limits: new Map([["e1", 1]]),
  });
  assert.equal(rows[0].running_tasks, 1);
  assert.equal(rows[0].tasks.unpriced_calls, 1);
  assert.equal(rows[0].tasks.cost_usd, 0);
});

test("GET /api/usage and /api/epics/:id/usage expose the epic rollup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-epic-usage-"));
  const db = new Db(":memory:");
  const scanner = {
    scanning: false,
    records: () => [
      record({ cwd: "/wt/ex-1", ts: Date.now() - 60_000 }),
      record({ cwd: "/repo", ts: Date.now() - 60_000 }),
    ],
    refresh: async () => undefined,
    sources: {},
  } as unknown as UsageScanner;
  const state = {
    db,
    cfg: { token: "test" },
    hub: { broadcast() {}, clients: new Set() },
    usage: scanner,
    prAdditions: { get: () => ({ data: null, scanning: false }) },
  } as unknown as AppState;

  const now = Date.now();
  db.insertEpic({ id: "e1", jira_key: "E-1", title: "Widgets", description: "", error: null, repo_path: "/repo", synced_ms: now, created_ms: now });
  db.insertTask(task("E-1", "e1", { worktree_path: "/wt/ex-1", status: "dispatched" }));
  db.insertEpicAgentCycle({ id: "c1", epic_id: "e1", started_ms: now - 2 * HOUR, finished_ms: null });
  // An epic with no spend stays off the Usage table.
  db.insertEpic({ id: "e2", jira_key: "E-2", title: "Quiet", description: "", error: null, repo_path: "/quiet", synced_ms: now, created_ms: now });

  const { createHttpServer } = await import("../api.ts");
  const server = createHttpServer(state);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { Authorization: "Bearer test" };
  try {
    const usage = await fetch(`${base}/api/usage?range=7d`, { headers }).then((r) => r.json()) as {
      by_epic: { epic_id: string; tasks: { calls: number }; agent: { calls: number }; running_tasks: number; limit: number | null }[];
    };
    assert.equal(usage.by_epic.length, 1, "an epic with no spend is not listed");
    assert.equal(usage.by_epic[0].epic_id, "e1");
    assert.equal(usage.by_epic[0].tasks.calls, 1);
    assert.equal(usage.by_epic[0].agent.calls, 1);
    assert.equal(usage.by_epic[0].running_tasks, 1);
    assert.equal(usage.by_epic[0].limit, 3, "an epic without a saved setting reports the default cap");

    const one = await fetch(`${base}/api/epics/e1/usage?range=7d`, { headers }).then((r) => r.json()) as {
      range: string; epic: { epic_id: string; total: { cost_usd: number }; tasks: { calls: number } };
    };
    assert.equal(one.range, "7d");
    assert.equal(one.epic.epic_id, "e1");
    assert.equal(one.epic.tasks.calls, 1);
    // Two 1M-input calls at the shipped claude-opus-5-5 rate ($4/MTok).
    assert.equal(one.epic.total.cost_usd, 8);

    const missing = await fetch(`${base}/api/epics/nope/usage`, { headers });
    assert.equal(missing.status, 404);
    const badRange = await fetch(`${base}/api/epics/e1/usage?range=2d`, { headers });
    assert.equal(badRange.status, 400);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
