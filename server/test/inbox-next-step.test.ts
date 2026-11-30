import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Db } from "../db.ts";
import { createHttpServer, MAX_NEXT_STEP_CHARS, type AppState } from "../api.ts";
import { focusInboxItem, focusQueue, hasNextStep } from "../../web/src/inbox-selection.ts";
import { INBOX_FOCUS_KEY, readInboxFocus, rememberInboxFocus } from "../../web/src/inbox-focus.ts";
import type { Item } from "../types.ts";
import type { Item as WebItem } from "../../web/src/types.ts";

function item(id: string, over: Partial<Item> = {}): Item {
  const now = Date.now();
  return {
    id, kind: "question", status: "open", title: id, summary: "", body: "", context: "", options: null,
    ready: 1, handling: 0, source_ref: null, task_id: null, structured: 1,
    created_ms: now, updated_ms: now, resolved_ms: null, snooze_until_ms: null, ...over,
  };
}

/** Inbox items as the browser types them, for the focus-queue helpers. */
function focusItem(id: string, over: Partial<WebItem> = {}): WebItem {
  const now = Date.now();
  return {
    id, kind: "question", status: "open", title: id, summary: "", body: "", context: "", options: null, elicitation: null,
    source_ref: null, task_id: null, structured: 1, ready: 1, handling: 0,
    created_ms: now, updated_ms: now, resolved_ms: null, snooze_until_ms: null, ...over,
  };
}

async function withServer(run: (ctx: { db: Db; post: (path: string, body?: unknown) => Promise<{ status: number; data: Item & { error?: string } }> }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "corral-next-step-"));
  const db = new Db(join(dir, "corral.db"));
  const server = createHttpServer({ db, hub: { broadcast: () => undefined }, cfg: { token: "test" } } as unknown as AppState);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const post = async (path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, data: (await res.json()) as Item & { error?: string } };
  };
  try {
    await run({ db, post });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the human's decision and next step are stored on the item", async () => {
  await withServer(async ({ db, post }) => {
    db.insertItem(item("q1"));
    const saved = await post("/api/items/q1/next-step", { decision: "  Can I confirm Friday?  ", next_step: "Check support cover" });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.decision, "Can I confirm Friday?");
    assert.equal(saved.data.next_step, "Check support cover");
    assert.equal(hasNextStep(saved.data as unknown as WebItem), true);
    assert.equal(db.getItem("q1")?.next_step, "Check support cover");
  });
});

test("a partial patch keeps the other field and blank text clears it", async () => {
  await withServer(async ({ db, post }) => {
    db.insertItem(item("q1"));
    await post("/api/items/q1/next-step", { decision: "Confirm Friday", next_step: "Check cover" });
    const onlyDecision = await post("/api/items/q1/next-step", { decision: "Confirm Thursday" });
    assert.equal(onlyDecision.data.decision, "Confirm Thursday");
    assert.equal(onlyDecision.data.next_step, "Check cover");
    const cleared = await post("/api/items/q1/next-step", { next_step: "   " });
    assert.equal(cleared.data.next_step, null);
    assert.equal(cleared.data.decision, "Confirm Thursday");
  });
});

test("the next-step route rejects bad input and unknown items", async () => {
  await withServer(async ({ db, post }) => {
    db.insertItem(item("q1"));
    assert.equal((await post("/api/items/q1/next-step", {})).status, 400);
    assert.equal((await post("/api/items/q1/next-step", { decision: 42 })).status, 400);
    assert.equal((await post("/api/items/q1/next-step", { next_step: "x".repeat(MAX_NEXT_STEP_CHARS + 1) })).status, 400);
    assert.equal((await post("/api/items/missing/next-step", { decision: "x" })).status, 404);
    const stored = db.getItem("q1");
    assert.equal(stored?.decision, null);
    assert.equal(stored?.next_step, null);
  });
});

test("acknowledging or archiving an item drops its note", async () => {
  await withServer(async ({ db, post }) => {
    db.insertItem(item("ack"));
    db.insertItem(item("gone"));
    for (const id of ["ack", "gone"]) await post(`/api/items/${id}/next-step`, { decision: "Confirm Friday", next_step: "Check cover" });
    const acked = await post("/api/items/ack/resolve");
    assert.equal(acked.data.status, "resolved");
    assert.equal(acked.data.decision, null);
    assert.equal(acked.data.next_step, null);
    const archived = await post("/api/items/gone/archive");
    assert.equal(archived.data.status, "archived");
    assert.equal(archived.data.next_step, null);
  });
});

test("the migration adds the note columns to an older database", () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-next-step-"));
  const path = join(dir, "corral.db");
  try {
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', source_ref TEXT, task_id TEXT, structured INTEGER NOT NULL DEFAULT 0,
      created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, resolved_ms INTEGER, snooze_until_ms INTEGER)`);
    old.exec(`INSERT INTO items (id, kind, title, created_ms, updated_ms) VALUES ('q1', 'question', 'Old item', 1, 1)`);
    old.close();
    const db = new Db(path);
    try {
      assert.equal(db.getItem("q1")?.next_step, null);
      db.saveNextStep("q1", "Confirm Friday", "Check cover");
      const saved = db.getItem("q1");
      assert.equal(saved?.decision, "Confirm Friday");
      assert.equal(saved?.next_step, "Check cover");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the focus queue resumes a started item before the oldest request", () => {
  const started = focusItem("started", { created_ms: 900, updated_ms: 5_000, decision: "Confirm Friday", next_step: "Check cover" });
  const oldest = focusItem("oldest", { created_ms: 100 });
  const newer = focusItem("newer", { created_ms: 500 });
  const queue = focusQueue([newer, started, oldest]);
  assert.deepEqual(queue.map((i) => i.id), ["started", "oldest", "newer"]);
  assert.equal(focusInboxItem([newer, oldest])?.id, "oldest");
});

test("the focus queue keeps the items the human cannot act on out", () => {
  const handling = focusItem("handling", { handling: 1, created_ms: 1 });
  const resolved = focusItem("resolved", { status: "resolved", created_ms: 2 });
  const open = focusItem("open", { created_ms: 3 });
  assert.deepEqual(focusQueue([handling, resolved, open]).map((i) => i.id), ["open"]);
});

test("an item snoozed twice goes before the untouched older ones", () => {
  const putOff = focusItem("put-off", { created_ms: 900, snooze_count: 2 });
  const older = focusItem("older", { created_ms: 100 });
  assert.deepEqual(focusQueue([putOff, older]).map((i) => i.id), ["put-off", "older"]);
});

test("skipping an item hands the next one to the focus view", () => {
  const first = focusItem("first", { created_ms: 100 });
  const second = focusItem("second", { created_ms: 200 });
  const items = [first, second];
  assert.equal(focusInboxItem(items, ["first"])?.id, "second");
  assert.equal(focusInboxItem(items, ["first", "second"]), null);
});

test("focus mode is remembered in the browser and off by default", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  assert.equal(readInboxFocus(storage), false);
  rememberInboxFocus(storage, true);
  assert.equal(store.get(INBOX_FOCUS_KEY), "1");
  assert.equal(readInboxFocus(storage), true);
  rememberInboxFocus(storage, false);
  assert.equal(readInboxFocus(storage), false);
  const blocked = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.equal(readInboxFocus(blocked), false);
  assert.doesNotThrow(() => rememberInboxFocus(blocked, true));
  assert.equal(readInboxFocus(null), false);
});
