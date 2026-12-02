// Folders a human used for multi-repo (spec) tasks, remembered per browser so
// the task form reminds the last one even before a spec task exists: a folder
// typed and cancelled, or used on a machine whose task list is empty.
// Pure helpers stay testable without a browser.

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

/** One remembered folder and when it was last used (epoch ms). */
export type SpecFolderUse = { folder: string; used_ms: number };

export const SPEC_FOLDER_USES_KEY = "corral.specFolderUses";
/** Enough to switch between workspaces, not a history page. */
export const SPEC_FOLDER_USES_LIMIT = 8;

/** Comparison key for a folder path: no outer space, no trailing slash. */
export function folderKey(folder: string): string {
  const trimmed = folder.trim().replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function parseUses(raw: string | null): SpecFolderUse[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((entry): entry is SpecFolderUse =>
      Boolean(entry && typeof entry === "object" && typeof (entry as SpecFolderUse).folder === "string" && (entry as SpecFolderUse).folder.trim()),
    )
    .map((entry) => ({ folder: entry.folder.trim(), used_ms: typeof entry.used_ms === "number" && Number.isFinite(entry.used_ms) ? entry.used_ms : 0 }))
    .sort((a, b) => b.used_ms - a.used_ms)
    .slice(0, SPEC_FOLDER_USES_LIMIT);
}

export function loadSpecFolderUses(storage: StorageLike | null | undefined): SpecFolderUse[] {
  if (!storage) return [];
  try {
    return parseUses(storage.getItem(SPEC_FOLDER_USES_KEY));
  } catch {
    return [];
  }
}

/** Record `folder` as the last used one and return the updated list, newest first. */
export function rememberSpecFolderUse(storage: StorageLike | null | undefined, folder: string, used_ms: number = Date.now()): SpecFolderUse[] {
  const uses = loadSpecFolderUses(storage);
  if (!folder.trim()) return uses;
  const key = folderKey(folder);
  const next = [{ folder: key, used_ms }, ...uses.filter((use) => folderKey(use.folder) !== key)].slice(0, SPEC_FOLDER_USES_LIMIT);
  if (storage) {
    try {
      storage.setItem(SPEC_FOLDER_USES_KEY, JSON.stringify(next));
    } catch {
      /* Storage may be unavailable or full. */
    }
  }
  return next;
}

/** The browser's localStorage, or null where there is none. */
export function browserStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
