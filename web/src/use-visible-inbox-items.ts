import { useEffect, useMemo, useState } from "react";
import type { Item } from "./types";
import { isHandlingItem, visibleInboxItems } from "./inbox-selection";

export function useVisibleInboxItems(items: Item[], view: "visible" | "snoozed" = "visible"): Item[] {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { setNow(Date.now()); }, [items]);
  useEffect(() => {
    const current = Date.now();
    const deadlines = items.flatMap((item) => {
      if (item.status !== "open" || isHandlingItem(item)) return [];
      const times = [item.snooze_until_ms, item.reminder_until_ms]
        .filter((ms): ms is number => typeof ms === "number" && ms > current);
      return times;
    });
    if (deadlines.length === 0) return;
    const delay = Math.min(Math.min(...deadlines) - current, 2_147_483_647);
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [items, now]);
  return useMemo(() => visibleInboxItems(items, now, view), [items, now, view]);
}
