// Forking a task and asking a tangent in the UI: what the dialogs show and
// which inputs they accept. The rules that build the two tasks live on the
// server (server/task-fork.ts); this only guards the forms and the badges.
//
// Pure helpers: Node loads them from the tests, so they stay dependency-free.

import type { Task } from "./types.ts";

/** Matches TANGENT_QUESTION_MAX_CHARS in server/task-fork.ts. */
export const MAX_TANGENT_QUESTION = 4000;

/** Label a task shows: its title, else the first line of its prompt. */
export function taskLabelOf(task: Pick<Task, "title" | "prompt">): string {
  return task.title.trim() || task.prompt.trim().split("\n")[0].slice(0, 120) || "Untitled task";
}

/** The branch a fork starts from, as the dialog states it. */
export function forkBaseBranchLabel(task: Pick<Task, "branch" | "base_branch">): string {
  return task.branch?.trim() || task.base_branch?.trim() || "the repository's default branch";
}

/** Title the fork form starts from: the source label, marked as a fork. */
export function forkFormTitle(task: Pick<Task, "title" | "prompt">): string {
  const label = `Fork: ${taskLabelOf(task)}`;
  return label.length > 80 ? `${label.slice(0, 79)}…` : label;
}

/** Why this task cannot be forked, or null when it can. */
export function forkBlockedReason(task: Pick<Task, "repo_path">): string | null {
  return task.repo_path.trim() ? null : "This task has no repository: pick one on the task first.";
}

/** The folder a tangent reads: the live worktree when there is one, else the repo. */
export function tangentReadPath(task: Pick<Task, "worktree_path" | "repo_path">): string {
  return task.worktree_path?.trim() || task.repo_path.trim();
}

/** Why this question cannot be asked yet, or null when it can. */
export function tangentQuestionError(question: string, task: Pick<Task, "repo_path">): string | null {
  if (!task.repo_path.trim()) return "This task has no repository: pick one on the task first.";
  const text = question.trim();
  if (!text) return "Write the question you want answered.";
  if (text.length > MAX_TANGENT_QUESTION) return `Keep the question under ${MAX_TANGENT_QUESTION} characters.`;
  return null;
}

/** Whether the source has a live session: a tangent then reads uncommitted work
 *  and the dialog says so. */
export function hasLiveSession(task: Pick<Task, "status" | "terminal_address">): boolean {
  return task.status === "dispatched" && Boolean(task.terminal_address);
}
