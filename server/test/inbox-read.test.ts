import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INBOX_READ_STORAGE_KEY,
  isItemUnread,
  markAllRead,
  markItemRead,
  markItemUnread,
  readInboxReadMap,
  writeInboxReadMap,
} from "../../web/src/inbox-read.ts";

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key: string) { return data.get(key) ?? null; },
    key(index: number) { return [...data.keys()][index] ?? null; },
    removeItem(key: string) { data.delete(key); },
    setItem(key: string, value: string) { data.set(key, value); },
  };
}

test("isItemUnread tracks open items by updated_ms and flips back on new updates", () => {
  const item = { id: "a", updated_ms: 100, status: "open" as const };
  let map = readInboxReadMap(null);
  assert.equal(isItemUnread(item, map), true);

  map = markItemRead(map, item);
  assert.equal(isItemUnread(item, map), false);

  // Newer update makes the item unread again.
  assert.equal(isItemUnread({ ...item, updated_ms: 200 }, map), true);

  // Non-open items are never unread.
  assert.equal(isItemUnread({ id: "b", updated_ms: 100, status: "resolved" }, {}), false);
  assert.equal(isItemUnread({ id: "c", updated_ms: 100, status: "archived" }, {}), false);
});

test("markItemUnread and markAllRead update the read map without mutating the previous map", () => {
  const items = [
    { id: "a", updated_ms: 100, status: "open" as const },
    { id: "b", updated_ms: 200, status: "open" as const },
  ];
  const initial = {};
  const allRead = markAllRead(initial, items);
  assert.deepEqual(initial, {});
  assert.equal(isItemUnread(items[0], allRead), false);
  assert.equal(isItemUnread(items[1], allRead), false);
  assert.equal(markAllRead(allRead, items), allRead);

  const unreadOne = markItemUnread(allRead, "a");
  assert.equal(isItemUnread(items[0], unreadOne), true);
  assert.equal(isItemUnread(items[1], unreadOne), false);
});

test("readInboxReadMap ignores malformed storage values and writeInboxReadMap persists cleanly", () => {
  const bad = memoryStorage({ [INBOX_READ_STORAGE_KEY]: "{not-json" });
  assert.deepEqual(readInboxReadMap(bad), {});

  const mixed = memoryStorage({
    [INBOX_READ_STORAGE_KEY]: JSON.stringify({ ok: 123, badStr: "nope", badNaN: null }),
  });
  assert.deepEqual(readInboxReadMap(mixed), { ok: 123 });

  const store = memoryStorage();
  writeInboxReadMap(store, { x: 456 });
  assert.deepEqual(readInboxReadMap(store), { x: 456 });
});
