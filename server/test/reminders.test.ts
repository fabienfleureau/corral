// Task-level reminders and agent waits (ADR 0033): a deliberate custom time and
// note on inbox items and tasks, counted apart from the ADR 0021 snooze count,
// and a `kind: "wait"` report that parks agent work until a wake-up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Db } from "../db.ts";
import { CaptureEngine } from "../capture.ts";
import { createHttpServer, type AppState } from "../api.ts";
import { isWaitingItem, visibleInboxItems } from "../../web/src/inbox-selection.ts";
import type { Item, Task } from "../types.ts";
import type { Item as WebItem } from "../../web/src/types.ts";
import type { WorkerBackend } from "../worker.ts";

const HOUR = 3_600_000;

function item(id: string, over: Partial<Item> = {}): Item {
  const now = Date.now();
  return {
    id, kind: "question", status: "open", title: id, summary: "", body: "", context: "", options: null,
    ready: 1, handling: 0, source_ref: null, task_id: null, structured: 1,
    created_ms: now, updated_ms: now, resolved_ms: null, snooze_until_ms: null, ...over,
  };
}

function task(id: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id, title: id, prompt: id, repo_path: "/tmp/repo", target: "claude", target_state: "suggested",
    base_branch: null, branch: null, worktree_path: null, assignee: null, jira_key: null, jira_url: null,
    jira_parent_key: null, pr_url: null, pr_meta: null, status: "open", terminal_address: null,
    exit_code: null, created_ms: now, updated_ms: now, ...over,
  };
}

const backend = {
  name: "fake",
  list: async () => [],
  get: async () => null,
  read: async () => "",
  send: async () => undefined,
  resolveElicitation: async () => undefined,
  kill: async () => undefined,
} as unknown as WorkerBackend;

async function withServer(fn: (ctx: {
  db: Db;
  call: (method: string, path: string, body?: unknown) => Promise<Response>;
}) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "corral-reminders-"));
  const db = new Db(join(dir, "corral.db"));
  const hub = { broadcast: () => undefined, clients: new Set() };
  const capture = new CaptureEngine(db, backend, hub);
  const server = createHttpServer({ db, hub, capture, cfg: { token: "test" } } as unknown as AppState);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const call = (method: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    await fn({ db, call });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an item reminder sets a custom time and note without counting as a snooze", async () => {
  await withServer(async ({ db, call }) => {
    db.insertItem(item("q1"));
    const until = Date.now() + 3 * HOUR;
    const res = await call("POST", "/api/items/q1/remind", { until_ms: until, note: "Check the deploy" });
    assert.equal(res.status, 200);
    const reminded = (await res.json()) as Item;
    assert.equal(reminded.reminder_until_ms, until);
    assert.equal(reminded.reminder_note, "Check the deploy");
    assert.equal(reminded.reminder_count, 1);
    assert.equal(reminded.snooze_count, 0);
    assert.equal(reminded.snooze_until_ms, null);

    // A snooze is still a snooze: it counts and replaces the reminder.
    await call("POST", "/api/items/q1/snooze", { until_ms: Date.now() + HOUR });
    const snoozed = db.getItem("q1")!;
    assert.equal(snoozed.snooze_count, 1);
    assert.equal(snoozed.reminder_until_ms, null);

    // A second deliberate reminder is tracked on its own counter.
    const again = (await (await call("POST", "/api/items/q1/remind", { until_ms: until, note: "Still waiting" })).json()) as Item;
    assert.equal(again.reminder_count, 2);
    assert.equal(again.snooze_count, 1);

    // Clearing keeps both counters as history.
    const cleared = (await (await call("POST", "/api/items/q1/remind", { until_ms: null })).json()) as Item;
    assert.equal(cleared.reminder_until_ms, null);
    assert.equal(cleared.reminder_note, null);
    assert.equal(cleared.reminder_count, 2);
    assert.equal(cleared.snooze_count, 1);
    assert.ok(db.metricSummary().some((m) => m.name === "item.reminded"));
  });
});

test("a reminder needs a future time", async () => {
  await withServer(async ({ db, call }) => {
    db.insertItem(item("q1"));
    assert.equal((await call("POST", "/api/items/q1/remind", { until_ms: Date.now() - HOUR })).status, 400);
    assert.equal((await call("POST", "/api/items/q1/remind", { until_ms: "not a date" })).status, 400);
    assert.equal((await call("POST", "/api/items/q1/remind", {})).status, 400);
    assert.equal((await call("POST", "/api/items/missing/remind", { until_ms: Date.now() + HOUR })).status, 404);
    // An ISO timestamp works too.
    const iso = new Date(Date.now() + 2 * HOUR).toISOString();
    const ok = await call("POST", "/api/items/q1/remind", { until_ms: iso });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as Item).reminder_until_ms, Date.parse(iso));
  });
});

test("a task reminder is stored on the task and recorded in its history", async () => {
  await withServer(async ({ db, call }) => {
    db.insertTask(task("t1"));
    const until = Date.now() + 6 * HOUR;
    const res = await call("POST", "/api/tasks/t1/remind", { until_ms: until, note: "Chase the vendor" });
    assert.equal(res.status, 200);
    const reminded = (await res.json()) as Task;
    assert.equal(reminded.reminder_until_ms, until);
    assert.equal(reminded.reminder_note, "Chase the vendor");
    assert.equal(reminded.reminder_count, 1);
    assert.ok(db.listTaskEvents("t1").some((e) => /Reminder set/.test(e.message)));

    assert.equal((await call("POST", "/api/tasks/t1/remind", { until_ms: Date.now() - 1 })).status, 400);
    assert.equal((await call("POST", "/api/tasks/nope/remind", { until_ms: until })).status, 404);

    const cleared = (await (await call("POST", "/api/tasks/t1/remind", { until_ms: null })).json()) as Task;
    assert.equal(cleared.reminder_until_ms, null);
    assert.equal(cleared.reminder_count, 1);
    assert.ok(db.metricSummary().some((m) => m.name === "task.reminded"));
  });
});

test("a wait report parks the item and the task, and a later report releases them", async () => {
  await withServer(async ({ db, call }) => {
    db.insertTask(task("t1", { terminal_address: "sess-1", status: "dispatched" }));
    const until = Date.now() + 4 * HOUR;
    const res = await call("POST", "/api/reports", {
      task_id: "t1",
      kind: "wait",
      title: "Waiting for the staging deploy",
      body: "The deploy is running. Corral should wake me when it finishes.",
      until_ms: until,
      note: "Check the deploy then",
    });
    assert.equal(res.status, 200);
    const parked = (await res.json()) as Item;
    assert.equal(parked.kind, "wait");
    assert.equal(parked.reminder_until_ms, until);
    assert.equal(parked.reminder_note, "Check the deploy then");
    assert.equal(parked.reminder_count, 1);
    assert.equal(parked.source_ref, "sess-1");
    assert.equal(db.getTask("t1")?.reminder_until_ms, until);

    // Reporting the same wait again refreshes the same item.
    const again = (await (await call("POST", "/api/reports", {
      task_id: "t1", kind: "wait", title: "Still deploying", body: "Waiting.", wake_at: new Date(until).toISOString(),
    })).json()) as Item;
    assert.equal(again.id, parked.id);
    assert.equal(again.reminder_count, 2);
    assert.equal(again.title, "Still deploying");

    // A real report ends the wait.
    await call("POST", "/api/reports", { task_id: "t1", kind: "done", title: "Deploy checked", body: "All green." });
    assert.equal(db.getItem(parked.id)?.status, "resolved");
    assert.equal(db.getTask("t1")?.reminder_until_ms, null);

    // A wait needs a future wake-up.
    assert.equal((await call("POST", "/api/reports", { task_id: "t1", kind: "wait", title: "x", body: "y" })).status, 400);
  });
});

test("a reminded item is hidden until due and then returns to the open list", () => {
  const webItem = (over: Partial<WebItem>): WebItem => ({ ...item("i"), elicitation: null, ...over } as WebItem);
  const now = Date.now();
  const reminded = webItem({ id: "r", reminder_until_ms: now + HOUR, reminder_note: "Later" });
  const due = webItem({ id: "d", reminder_until_ms: now - HOUR });
  assert.equal(isWaitingItem(reminded, now), true);
  assert.deepEqual(visibleInboxItems([reminded, due], now, "snoozed").map((i) => i.id), ["r"]);
  assert.deepEqual(visibleInboxItems([reminded, due], now).map((i) => i.id), ["d"]);
});

test("the migration adds the reminder columns and backfills their counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-reminders-migrate-"));
  const path = join(dir, "corral.db");
  try {
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', source_ref TEXT, task_id TEXT, structured INTEGER NOT NULL DEFAULT 0,
      created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, resolved_ms INTEGER, snooze_until_ms INTEGER)`);
    old.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '', repo_path TEXT NOT NULL DEFAULT '',
      target TEXT NOT NULL DEFAULT '', target_state TEXT NOT NULL DEFAULT 'suggested', status TEXT NOT NULL DEFAULT 'open', jira_parent_key TEXT, jira_key TEXT,
      created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL)`);
    old.exec(`CREATE TABLE metrics_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, name TEXT NOT NULL, ref TEXT, data TEXT)`);
    old.exec(`INSERT INTO items (id, kind, title, created_ms, updated_ms) VALUES ('i1', 'question', 'q', 1, 1)`);
    old.exec(`INSERT INTO tasks (id, title, created_ms, updated_ms) VALUES ('t1', 't', 1, 1)`);
    old.exec(`INSERT INTO metrics_events (ts, name, ref) VALUES (1, 'item.reminded', 'i1'), (2, 'item.reminded', 'i1'), (3, 'task.reminded', 't1')`);
    old.close();

    const db = new Db(path);
    assert.equal(db.getItem("i1")?.reminder_count, 2);
    assert.equal(db.getItem("i1")?.reminder_until_ms, null);
    assert.equal(db.getTask("t1")?.reminder_count, 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resuming a parked session clears an open wait item whether before or after reminder_until_ms", async () => {
  for (const offsetMs of [HOUR, -60_000]) {
    const db = new Db(":memory:");
    const events: string[] = [];
    const sent: string[] = [];
    const fake = {
      ...backend,
      send: async (_a: string, text: string) => { sent.push(text); },
      lastRunOutcome: async () => ({ kind: "message" as const, text: "Parked." }),
    } as unknown as WorkerBackend;
    const capture = new CaptureEngine(db, fake, { broadcast: (type) => { events.push(type); } }, null, null, {
      stoppedRetry: { maxAttempts: 1, delaysSec: [0.005], silentStopAttempts: 1 },
    });
    try {
      db.insertTask(task("t1", { terminal_address: "sess-1", status: "dispatched" }));
      db.upsertTerminal({
        address: "sess-1",
        task_id: "t1",
        name: null,
        agent: "claude",
        last_status: "working",
        last_turn: 0,
        updated_ms: Date.now(),
      });
      const waitItem = await capture.createStructuredWait({
        taskId: "t1",
        terminal: "sess-1",
        title: "Waiting for CI",
        body: "Timer set.",
        untilMs: Date.now() + offsetMs,
        note: "Check CI",
      });
      assert.equal(db.getTask("t1")?.reminder_note, "Check CI");

      // Stopping while parked must not auto-nudge or escalate a stopped-run item.
      await capture.handleEvent({ type: "status", address: "sess-1", task_id: "t1", status: "done" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(sent.length, 0);
      assert.equal(db.openQuestionItemForTerminal("sess-1"), null);

      events.length = 0;
      await capture.handleEvent({ type: "status", address: "sess-1", task_id: "t1", status: "working" });
      assert.equal(db.getItem(waitItem.id)?.status, "resolved");
      assert.equal(db.getTask("t1")?.reminder_until_ms, null);
      assert.equal(db.getTask("t1")?.reminder_note, null);
      assert.ok(events.includes("item.updated"), `expected item.updated for offset ${offsetMs}`);
      assert.ok(events.includes("task.updated"), `expected task.updated for offset ${offsetMs}`);
    } finally {
      capture.dispose();
      db.close();
    }
  }
});
