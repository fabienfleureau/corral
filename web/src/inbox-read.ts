import type { Item } from "./types.js";

export const INBOX_READ_STORAGE_KEY = "corral.inboxRead";

/** Maps item.id -> item.updated_ms at the time it was marked read.
 *  If the item receives a newer update, updated_ms exceeds the stored
 *  timestamp and the item becomes unread again automatically. */
export type InboxReadMap = Record<string, number>;

export type InboxReadStorage = Pick<Storage, "getItem" | "setItem">;

export function readInboxReadMap(storage: InboxReadStorage | null): InboxReadMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(INBOX_READ_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: InboxReadMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeInboxReadMap(storage: InboxReadStorage | null, map: InboxReadMap): void {
  if (!storage) return;
  try {
    storage.setItem(INBOX_READ_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota / private-mode storage errors.
  }
}

export function isItemUnread(item: Pick<Item, "id" | "updated_ms" | "status">, readMap: InboxReadMap): boolean {
  if (item.status !== "open") return false;
  return (readMap[item.id] ?? 0) < item.updated_ms;
}

export function markItemRead(readMap: InboxReadMap, item: Pick<Item, "id" | "updated_ms">): InboxReadMap {
  if ((readMap[item.id] ?? 0) >= item.updated_ms) return readMap;
  return { ...readMap, [item.id]: item.updated_ms };
}

export function markItemUnread(readMap: InboxReadMap, itemId: string): InboxReadMap {
  if (!(itemId in readMap)) return readMap;
  const next = { ...readMap };
  delete next[itemId];
  return next;
}

export function markAllRead(readMap: InboxReadMap, items: Pick<Item, "id" | "updated_ms">[]): InboxReadMap {
  const updated: InboxReadMap = { ...readMap };
  let changed = false;
  for (const item of items) {
    if ((updated[item.id] ?? 0) < item.updated_ms) {
      updated[item.id] = item.updated_ms;
      changed = true;
    }
  }
  return changed ? updated : readMap;
}
