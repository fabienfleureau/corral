// Epic fan-out guardrail: how many of an epic's tasks may run at once (ADR 0036).
// The epic agent launches tasks over HTTP, so the cap lives on the launch
// endpoints: a launch past it is refused with a queue signal instead of a new
// running session, and the next cycle can pick the task up again.

import type { EpicConcurrency } from "../shared/epic-agent.ts";
import type { Task } from "./types.ts";

export const DEFAULT_MAX_CONCURRENT_TASKS = 3;
export const MAX_CONCURRENT_TASKS_LIMIT = 10;

/** Settings value to a usable cap; throws on a value the form could not have produced. */
export function normalizeMaxConcurrentTasks(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_MAX_CONCURRENT_TASKS;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENT_TASKS_LIMIT) {
    throw new Error(`Max concurrent tasks must be a whole number between 1 and ${MAX_CONCURRENT_TASKS_LIMIT}`);
  }
  return n;
}

/** The cap stored in an epic's settings JSON, defaulting when it predates the cap. */
export function capFromSettings(json: string): number {
  try {
    const raw = JSON.parse(json) as { maxConcurrentTasks?: unknown };
    return normalizeMaxConcurrentTasks(raw.maxConcurrentTasks);
  } catch {
    return DEFAULT_MAX_CONCURRENT_TASKS;
  }
}

/** A dispatched task holds a slot until it is done, archived or closed by hand. */
export function epicConcurrency(
  tasks: Pick<Task, "id" | "jira_key" | "title" | "status" | "created_ms">[],
  limit: number,
): EpicConcurrency {
  const running = tasks
    .filter((task) => task.status === "dispatched")
    .sort((a, b) => a.created_ms - b.created_ms);
  return {
    limit,
    running: running.length,
    at_limit: running.length >= limit,
    running_tasks: running.map((task) => ({ id: task.id, jira_key: task.jira_key ?? null, title: task.title })),
  };
}

/** One line naming the slots, for the API error, the prompt and the Epic page. */
export function epicCapMessage(concurrency: EpicConcurrency): string {
  const slots = concurrency.running_tasks.map((task) => task.jira_key ?? task.title).join(", ");
  return `Epic concurrency cap reached: ${concurrency.running} of ${concurrency.limit} task slot${
    concurrency.limit === 1 ? "" : "s"
  } busy${slots ? ` (${slots})` : ""}. Queue this task for a later cycle or raise the cap in the epic agent settings.`;
}
