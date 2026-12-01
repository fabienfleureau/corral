import type { Item, Repo, SessionInfo, Task, TrackedTerminal } from "./types.js";

/** The agent has the item: no human action needed while its run is in flight. */
export function isHandlingItem(item: Item): boolean {
  return (item.handling ?? 0) === 1;
}

export function selectedInboxItem(previous: Item | null, items: Item[], status: Item["status"] | "snoozed" | "in-progress"): Item | null {
  if (!previous) return null;
  const keep = (item: Item) =>
    status === "snoozed"
      ? item.status === "open" && !isHandlingItem(item)
      : status === "in-progress"
        ? item.status !== "archived" && isHandlingItem(item)
        : item.status === status && !isHandlingItem(item);
  return items.find((item) => item.id === previous.id && keep(item)) ?? null;
}

/** An item put aside until a later time: a snooze or a deliberate reminder. */
export function isWaitingItem(item: Item, now: number): boolean {
  return item.status === "open" && !isHandlingItem(item) && (
    (item.snooze_until_ms !== null && item.snooze_until_ms > now)
    || (item.reminder_until_ms !== null && item.reminder_until_ms !== undefined && item.reminder_until_ms > now)
  );
}

export function visibleInboxItems(items: Item[], now: number, view: "visible" | "snoozed" = "visible"): Item[] {
  if (view === "snoozed") return items.filter((item) => isWaitingItem(item, now));
  return items.filter((item) => !isWaitingItem(item, now));
}

/** Snoozed this many times, an item is flagged as being put off. */
export const REPEAT_SNOOZE_THRESHOLD = 2;

export function isRepeatSnoozed(item: Item): boolean {
  return (item.snooze_count ?? 0) >= REPEAT_SNOOZE_THRESHOLD;
}

/** Repeatedly snoozed items first, otherwise the order is kept. */
export function repeatSnoozedFirst(items: Item[]): Item[] {
  return [...items.filter(isRepeatSnoozed), ...items.filter((item) => !isRepeatSnoozed(item))];
}

/** Open items that ask the human for something — the agent is not on them.
 *  Items the human keeps snoozing come first so they get a decision. */
export function openInboxItems(items: Item[]): Item[] {
  return repeatSnoozedFirst(items.filter((item) => item.status === "open" && !isHandlingItem(item)));
}

/** The human left a line saying where to resume this item. */
export function hasNextStep(item: Item): boolean {
  return Boolean(item.next_step?.trim());
}

const oldestFirst = (a: Item, b: Item) => a.created_ms - b.created_ms;

/** The focus view's queue (docs/superpowers/specs/2026-11-30-inbox-focus-study.md):
 *  resume what is already started, then the oldest request still waiting.
 *  Among the untouched ones, repeatedly snoozed items come first — the signal
 *  the Open list uses. Items the agent is handling stay out. */
export function focusQueue(items: Item[]): Item[] {
  const available = openInboxItems(items);
  const started = available.filter(hasNextStep).sort((a, b) => b.updated_ms - a.updated_ms);
  const untouched = available.filter((item) => !hasNextStep(item));
  const putOff = untouched.filter(isRepeatSnoozed).sort(oldestFirst);
  const rest = untouched.filter((item) => !isRepeatSnoozed(item)).sort(oldestFirst);
  return [...started, ...putOff, ...rest];
}

/** The one item the focus view shows, skipping the ones the human passed on
 *  in this session. Null when nothing needs the human any more. */
export function focusInboxItem(items: Item[], skipped: string[] = []): Item | null {
  const passed = new Set(skipped);
  return focusQueue(items).find((item) => !passed.has(item.id)) ?? null;
}

/** Items the agent is actively handling (e.g. PR review comments or rebase).
 *  Dispatched tasks themselves are listed once by `inProgressInboxTasks`, so
 *  resolved items for those tasks are not repeated here. */
export function inProgressInboxItems(items: Item[], _tasks: Task[] = []): Item[] {
  return items.filter((item) => item.status !== "archived" && isHandlingItem(item));
}

/** Dispatched tasks whose agent is not stopped and that are not already
 *  represented by an actively handled item, so In progress only shows active
 *  work and each running session appears once. */
export function inProgressInboxTasks(
  tasks: Task[],
  items: Item[] = [],
  sessions: SessionInfo[] = [],
  terminals: TrackedTerminal[] = [],
): Task[] {
  const handledTasks = new Set<string>();
  const handledSessions = new Set<string>();
  for (const item of items) {
    if (item.status === "archived" || !isHandlingItem(item)) continue;
    if (item.task_id) handledTasks.add(item.task_id);
    if (item.source_ref) handledSessions.add(item.source_ref);
  }
  return tasks.filter(
    (task) =>
      task.status === "dispatched" &&
      !handledTasks.has(task.id) &&
      (!task.terminal_address || !handledSessions.has(task.terminal_address)) &&
      agentRunStatus(task, sessions, terminals) !== "stopped",
  );
}

export type AgentRunStatus = "running" | "paused" | "stopped" | "unknown";

const STOPPED_STATUSES = new Set(["idle", "done", "error"]);

/** How long past its probe time a pause marker still reads as paused: the
 *  server clears it on resume, this only covers a restart that never polled. */
const PAUSE_MARKER_GRACE_MS = 10 * 60_000;

/** State of the Omnigent session behind a task, independent of Corral's task status.
 *  A live session answers first; tracked terminals keep the last status when the
 *  worker is unreachable or the session is no longer listed. A parked session
 *  (`paused_reason`, ADR 0035) reads as paused, not stopped: the task is waiting
 *  on quota, not on the human. */
export function agentRunStatus(
  task: Task,
  sessions: SessionInfo[],
  terminals: TrackedTerminal[],
  now = Date.now(),
): AgentRunStatus {
  const address = task.terminal_address;
  const session = sessions.find((s) => address ? s.address === address : s.task_id === task.id);
  if (session) {
    if (session.state === "finished") return "stopped";
    if (!session.status) return session.state === "live" ? "running" : "unknown";
    if (!STOPPED_STATUSES.has(session.status)) return "running";
  }
  const terminal = terminals.find((t) => address ? t.address === address : t.task_id === task.id);
  const paused = terminal?.paused_reason
    && (terminal.paused_until_ms == null || terminal.paused_until_ms + PAUSE_MARKER_GRACE_MS > now);
  if (paused) return "paused";
  if (session) return "stopped";
  if (!terminal?.last_status) return "unknown";
  return STOPPED_STATUSES.has(terminal.last_status) ? "stopped" : "running";
}

export type TaskLocation = {
  /** Registered repo name, or the folder's basename when unregistered. */
  label: string;
  /** Full path (for tooltips and the detail pane). */
  path: string;
  /** True when the path matches a registered repository. */
  isRepo: boolean;
};

function trimTrailingSlashes(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const withoutTrailing = trimmed.replace(/[\\/]+$/, "");
  return withoutTrailing || trimmed[0];
}

function pathBasename(path: string): string {
  const normalized = trimTrailingSlashes(path);
  if (!normalized) return "";
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

/** Resolve a task's repo or working folder for display in the inbox. */
export function taskLocation(task: Pick<Task, "repo_path"> | null | undefined, repos: Repo[]): TaskLocation | null {
  const raw = task?.repo_path?.trim();
  if (!raw) return null;
  const normalized = trimTrailingSlashes(raw);
  const repo = repos.find((r) => trimTrailingSlashes(r.path) === normalized);
  if (repo) {
    return { label: repo.name || pathBasename(repo.path), path: repo.path, isRepo: true };
  }
  return { label: pathBasename(normalized), path: raw, isRepo: false };
}
