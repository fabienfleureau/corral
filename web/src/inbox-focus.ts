// Browser-local choice of inbox view: the full queue, or one item at a time
// (docs/superpowers/specs/2026-11-30-inbox-focus-study.md). Pure helpers so the
// behaviour is testable without a browser.

export type FocusStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export const INBOX_FOCUS_KEY = "corral.inboxFocus";

/** Focus mode is off by default: the queue stays the landing view. */
export function readInboxFocus(storage: FocusStorage | null | undefined): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(INBOX_FOCUS_KEY) === "1";
  } catch {
    return false;
  }
}

export function rememberInboxFocus(storage: FocusStorage | null | undefined, on: boolean): void {
  if (!storage) return;
  try {
    storage.setItem(INBOX_FOCUS_KEY, on ? "1" : "0");
  } catch {
    // Storage may be unavailable (private window, blocked site data).
  }
}

/** The browser's localStorage, or null where there is none. */
export function browserStorage(): FocusStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
