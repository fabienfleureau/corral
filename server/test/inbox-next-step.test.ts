// The note editor is gone; the schema columns and focus behaviour it left
// behind still need to stay stable until the recap replaces the note.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Db } from "../db.ts";
import { createHttpServer, type AppState } from "../api.ts";
import { focusInboxItem, focusQueue } from "../../web/src/inbox-selection.ts";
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

test("the next-step route is gone", async () => {
  await withServer(async ({ db, post }) => {
    db.insertItem(item("q1"));
    const saved = await post("/api/items/q1/next-step", { decision: "Confirm Friday" });
    assert.equal(saved.status, 404);
    assert.equal(db.getItem("q1")?.decision, null);
  });
});

test("the migration keeps the note columns on an older database", () => {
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
      db.updateItem("q1", { decision: "Confirm Friday", next_step: "Check cover" });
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
