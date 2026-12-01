// Per-epic usage rollup, shared by the server (Usage and Epic pages) and the web
// UI. See server/epic-usage.ts for how records are attributed (ADR 0036).

export interface EpicUsageTotals {
  calls: number;
  /** Input + output + cache read + cache write. */
  tokens: number;
  cost_usd: number;
  unpriced_calls: number;
}

export interface EpicUsageEpic {
  id: string;
  jira_key: string;
  title: string;
  repo_path: string;
}

/** One epic agent cycle: its window bounds the coordinator's own spend. */
export interface EpicCycle {
  epic_id: string;
  started_ms: number;
  finished_ms: number | null;
}

export interface EpicUsageRow {
  epic_id: string;
  jira_key: string;
  title: string;
  /** Child task spend, attributed by worktree path. */
  tasks: EpicUsageTotals;
  /** Epic agent cycle spend, estimated from the working directory and cycle windows. */
  agent: EpicUsageTotals;
  total: EpicUsageTotals;
  /** Epic tasks running now, and the epic's concurrency cap. */
  running_tasks: number;
  limit: number | null;
}
