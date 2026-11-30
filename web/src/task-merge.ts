// Merging tasks in the UI: which selection is mergeable, and how a merged task
// shows its sources. The rule that decides what a merge produces lives on the
// server (server/task-merge.ts); this only guards the form and the badges.
//
// Pure helpers: Node loads them from the tests, so they stay dependency-free.

import type { Task } from "./types.ts";

/** Matches server/task-merge.ts: a bigger merge is a queue, not a topic. */
export const MAX_MERGE_SELECTION = 12;

/** Why this selection cannot be merged yet, or null when it can. */
export function mergeSelectionError(selected: readonly Pick<Task, "repo_path">[]): string | null {
  if (selected.length < 2) return "Select at least two tasks to merge.";
  if (selected.length > MAX_MERGE_SELECTION) return `Merging is limited to ${MAX_MERGE_SELECTION} tasks.`;
  const repos = [...new Set(selected.map((task) => task.repo_path.trim()))];
  if (repos.length > 1) return "Merged tasks must come from one repository.";
  if (!repos[0]) return "Merged tasks need a repository.";
  return null;
}

/** Label a task row shows: its title, else the first line of its prompt. */
export function taskRowLabel(task: Pick<Task, "title" | "prompt">): string {
  return task.title.trim() || task.prompt.trim().split("\n")[0].slice(0, 120) || "Untitled task";
}

/** Title the merge form starts from: the newest task's label, since that is the
 *  most recent wording of the topic. */
export function mergeFormTitle(selected: readonly Pick<Task, "title" | "prompt" | "created_ms">[]): string {
  const newest = [...selected].sort((a, b) => b.created_ms - a.created_ms)[0];
  const label = newest ? taskRowLabel(newest) : "";
  return label.length > 80 ? `${label.slice(0, 79)}…` : label;
}

/** The ids a merged task absorbed (its `merged_from` JSON), ignoring junk. */
export function mergedFromIds(task: Pick<Task, "merged_from">): string[] {
  const raw = task.merged_from?.trim();
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  } catch {
    return [];
  }
}

/** Whether a source task runs its own agent right now: merging it archives that
 *  session, which the form says out loud. */
export function hasLiveSession(task: Pick<Task, "status" | "terminal_address">): boolean {
  return task.status === "dispatched" && Boolean(task.terminal_address);
}
