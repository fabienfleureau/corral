// Per-epic spend rollup (ADR 0036): what an epic's autonomous agent cycles and
// its child tasks cost, so a fan-out cap can be read next to its price.
//
// Child task spend is exact: usage records carry the session's cwd, and
// `taskResolver` maps a worktree path to its task, whose `epic_id` names the epic.
// Epic agent cycle spend is an estimate: those sessions run in the epic's working
// directory (not a worktree), and usage logs carry no session id, so a record
// counts for a cycle when its cwd is inside the epic's working directory and its
// timestamp falls inside a recorded cycle window. A human session in that same
// folder during a cycle is therefore counted too; the Usage page says so.

import type { EpicCycle, EpicUsageEpic, EpicUsageRow, EpicUsageTotals } from "../shared/epic-usage.ts";
import type { Task } from "./types.ts";
import { recordCost, taskResolver, type ModelPrice, type TaskWorktree, type UsageRecord } from "./usage.ts";

export type { EpicCycle, EpicUsageEpic, EpicUsageRow, EpicUsageTotals };

const tokensOf = (r: UsageRecord) => r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;

function emptyTotals(): EpicUsageTotals {
  return { calls: 0, tokens: 0, cost_usd: 0, unpriced_calls: 0 };
}

function add(t: EpicUsageTotals, r: UsageRecord, cost: number | null): void {
  t.calls++;
  t.tokens += tokensOf(r);
  if (cost === null) t.unpriced_calls++;
  else t.cost_usd += cost;
}

function sum(...parts: EpicUsageTotals[]): EpicUsageTotals {
  return parts.reduce<EpicUsageTotals>(
    (out, part) => ({
      calls: out.calls + part.calls,
      tokens: out.tokens + part.tokens,
      cost_usd: out.cost_usd + part.cost_usd,
      unpriced_calls: out.unpriced_calls + part.unpriced_calls,
    }),
    emptyTotals(),
  );
}

const trim = (path: string) => path.replace(/\/+$/, "");

function inside(cwd: string, dir: string): boolean {
  return cwd === dir || cwd.startsWith(`${dir}/`);
}

/**
 * Epic rows for the given window, one per epic passed in, biggest spend first.
 * `limits` is the effective concurrency cap per epic, for the "slots" column.
 */
export function epicUsageRows(input: {
  records: UsageRecord[];
  tasks: Task[];
  worktrees?: TaskWorktree[];
  epics: EpicUsageEpic[];
  cycles: EpicCycle[];
  prices: Record<string, ModelPrice>;
  since_ms: number | null;
  /** End of an unfinished cycle window. */
  now?: number;
  limits?: Map<string, number>;
}): EpicUsageRow[] {
  const now = input.now ?? Date.now();
  const byId = new Map(input.epics.map((epic) => [epic.id, epic]));
  // Longest working directory wins when epics share a folder.
  const byPath = input.epics
    .filter((epic) => epic.repo_path.trim())
    .map((epic) => ({ epic, path: trim(epic.repo_path) }))
    .sort((a, b) => b.path.length - a.path.length);

  const windows = new Map<string, { start: number; end: number }[]>();
  for (const cycle of input.cycles) {
    if (!byId.has(cycle.epic_id)) continue;
    const list = windows.get(cycle.epic_id);
    const window = { start: cycle.started_ms, end: cycle.finished_ms ?? now };
    if (list) list.push(window);
    else windows.set(cycle.epic_id, [window]);
  }

  const taskFor = taskResolver(input.tasks, input.worktrees);
  const rows = new Map<string, EpicUsageRow>();
  for (const epic of input.epics) {
    rows.set(epic.id, {
      epic_id: epic.id,
      jira_key: epic.jira_key,
      title: epic.title,
      tasks: emptyTotals(),
      agent: emptyTotals(),
      total: emptyTotals(),
      running_tasks: input.tasks.filter((task) => task.epic_id === epic.id && task.status === "dispatched").length,
      limit: input.limits?.get(epic.id) ?? null,
    });
  }

  for (const record of input.records) {
    if (input.since_ms !== null && record.ts < input.since_ms) continue;
    const cost = recordCost(record, input.prices);
    const task = taskFor(record.cwd);
    if (task?.epic_id) {
      const epic = byId.get(task.epic_id);
      if (epic) {
        add(rows.get(epic.id)!.tasks, record, cost);
        continue;
      }
    }
    if (!record.cwd) continue;
    for (const { epic, path } of byPath) {
      if (!inside(record.cwd, path)) continue;
      const covered = (windows.get(epic.id) ?? []).some((w) => record.ts >= w.start && record.ts <= w.end);
      if (!covered) continue;
      add(rows.get(epic.id)!.agent, record, cost);
      break;
    }
  }

  return [...rows.values()]
    .map((entry) => ({ ...entry, total: sum(entry.tasks, entry.agent) }))
    .sort((a, b) => b.total.cost_usd - a.total.cost_usd || b.total.tokens - a.total.tokens);
}
