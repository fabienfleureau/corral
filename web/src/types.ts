// Entity types — mirrors API.md exactly.

export type Task = {
  id: string;
  title: string;
  prompt: string;
  /** "review": review the existing PR/MR in pr_url; no branch, no PR.
   *  "ops": work in a folder and report back; no branch, no PR.
   *  "grill"/"grill-docs": interview in a folder or git repo; docs get a
   *  worktree and PR only when the folder is a git repo. */
  kind?: "code" | "review" | "spec" | "analysis" | "ops" | "grill" | "grill-docs";
  /** The spec task a code task was created from (multi-repo). */
  parent_task_id?: string | null;
  repo_path: string;
  target: string; // "", "claude", "codex", "opencode"
  target_state: "suggested" | "confirmed";
  agent: string | null;
  model: string | null;
  reasoning: string | null;
  session_model: string | null;
  session_reasoning: string | null;
  /** Files attached to the prompt (absent in a task just created). */
  attachment_count?: number;
  base_branch: string | null;
  branch: string | null;
  worktree_path: string | null;
  assignee: string | null;
  jira_key: string | null;
  jira_url: string | null;
  jira_parent_key: string | null;
  pr_url: string | null;
  /** How the task ended: PR merged, PR closed unmerged, or reported done without a PR. */
  outcome?: "merged" | "closed" | "reported" | null;
  jira_status?: string | null;
  epic_id?: string | null;
  /** Review tasks: whether the drafted comments were posted; null while unknown. */
  review_outcome?: "published" | "skipped" | null;
  /** A done task in the same repo this one probably repeats. */
  repeat_of?: string | null;
  /** An archived or failed task with the same label that this one retries. */
  retry_of?: string | null;
  /** JSON array of the task ids this task absorbed when the human merged them. */
  merged_from?: string | null;
  /** The merged task that absorbed this one: it is superseded. */
  merged_into?: string | null;
  /** A deliberate wake-up: the Tasks page shows it and never counts as a snooze. */
  reminder_until_ms?: number | null;
  /** Optional note shown with the reminder. */
  reminder_note?: string | null;
  /** Deliberate reminders set, tracked apart from the inbox snooze count. */
  reminder_count?: number;
  /** The task this one forks: a second attempt on its own branch and PR. */
  forked_from?: string | null;
  /** The task this side question belongs to (a read-only ops task). */
  tangent_of?: string | null;
  /** 1 once the ticket left its epic in Jira. */
  epic_out?: number;
  /** Resolved review command, frozen at dispatch; null when none. */
  review: string | null;
  status: "open" | "dispatched" | "done" | "archived";
  terminal_address: string | null;
  exit_code: number | null;
  created_ms: number;
  updated_ms: number;
};

export type Item = {
  id: string;
  kind: "question" | "pr" | "digest" | "plan" | "launch" | "amendment" | "escalation" | "wait";
  status: "open" | "resolved" | "archived";
  title: string;
  summary: string; // structured summary ("" until summarized)
  body: string; // report text or stopped-run message, rendered as Markdown
  context: string; // raw agent output captured at report time (context drawer)
  options: string | null; // JSON array of quick-reply options
  elicitation: string | null;
  source_ref: string | null; // herdr terminal address for question items
  task_id: string | null;
  structured: number; // 1 = agent reported it, 0 = blocked-status fallback
  ready: number; // for pr items: 1 = review gate passes (threads resolved, checks green)
  handling: number; // for pr items: 1 = the agent has the PR work in flight
  triage?: string | null; // observe-only PR risk triage JSON ({tier, depth, mode, reasons, source})
  created_ms: number;
  updated_ms: number;
  resolved_ms: number | null;
  snooze_until_ms: number | null;
  snooze_count?: number; // times the human snoozed it; 2+ is flagged and sorted first
  decision?: string | null; // the decision this item needs, in the human's words (focus view)
  next_step?: string | null; // where to resume next time; cleared once answered or archived
  reminder_until_ms?: number | null; // a deliberate wake-up; hides the item like a snooze but is not counted as one
  reminder_note?: string | null; // optional note shown with the reminder
  reminder_count?: number; // deliberate reminders set, tracked apart from snooze_count
};

export type SessionInfo = {
  address: string;
  name: string | null;
  agent: string | null;
  task_id: string | null;
  task_title: string | null;
  status: string | null; // working | blocked | idle | done | error | null
  state: string; // live | finished | unknown
  turn: number;
  cwd: string;
  created_ms: number;
  updated_ms: number;
  exit_code: number | null;
};

/** Last agent status Corral saw for an Omnigent session (GET /api/terminals). */
export type TrackedTerminal = {
  address: string;
  task_id: string | null;
  name: string | null;
  agent: string | null;
  last_status: string | null;
  last_turn: number;
  updated_ms: number;
  /** Why the session is parked instead of running (`quota` today). */
  paused_reason?: string | null;
  /** When Corral probes the park again and may auto-resume the task. */
  paused_until_ms?: number | null;
};

/** One entry of a task's history (see server/task-events.ts). */
export type TaskEventKind =
  | "created"
  | "updated"
  | "status"
  | "prompt"
  | "question"
  | "jira"
  | "pr"
  | "session";

export type TaskEvent = {
  id: number;
  task_id: string;
  ts: number;
  kind: TaskEventKind;
  message: string;
  /** JSON object with the detail behind the message, or null. */
  data: string | null;
};

/** One event on the daily page, with its task and session context. */
export type DailyActivity = TaskEvent & {
  title: string;
  prompt: string;
  repo_name: string;
  repo_path: string;
  jira_url: string | null;
  jira_key: string | null;
  pr_url: string | null;
  terminal_address: string | null;
  session_url: string | null;
};

export type PullColor = "green" | "orange" | "red";

export type Pull = {
  id: string;
  host: "github" | "gitlab";
  number: number;
  title: string;
  url: string;
  repo: string;
  state: string; // open | draft | merged | closed
  author: string;
  isMine: boolean;
  awaitingMe: boolean;
  color: PullColor;
  reason: string;
  updated_ms: number;
};

export type JiraSearchResult = {
  title: string;
  prompt: string;
  jira_key: string;
  jira_url: string;
  jira_parent_key: string | null;
  jira_status: string | null;
  /** Repo the import would target (by Jira key prefix); null when unmapped. */
  repo_path: string | null;
  repo_name: string | null;
  /** Set when a task for this issue exists; import skips it. */
  existing_task_id: string | null;
  /** Hash of the fields import would write; import refuses the issue if it changed. */
  fingerprint: string;
};

export type JiraImportResult = {
  created: Task[];
  /** Issues whose content or repo mapping changed since review; not imported. */
  changed: JiraSearchResult[];
  /** Keys that already had a task. */
  skipped: string[];
  failed: string[];
};

export type Repo = {
  id: string;
  name: string;
  path: string;
  jira_prefix: string | null;
  /** null reads as professional. */
  context: Context | null;
  source: "manual" | "scan";
  created_ms: number;
};

export type Context = "professional" | "personal";
export type Favorite = { name: string; harness: string; agent: string; model: string; reasoning: string; context: Context; review: string };
export type DelegateHarness = "claude" | "codex";
/** A command the agent runs, or a sub-agent on another harness it hands the review to. */
export type Reviewer = { name: string; command: string } | { name: string; delegate: DelegateHarness };

export type Config = {
  favorites: Favorite[];
  reviewers: Reviewer[];
  port: number;
  host: string;
  agents: string[];
  assistant: string;
  backend: string;
  /** Model facts the user edited (merged over the shipped defaults). */
  models: ModelCatalog;
  omnigentUrl: string;
  jiraConfigured: boolean;
  jiraJql: string;
  token: string; // masked
};

// ---- model facts (GET /api/models) ----

export type Retention = "none" | "30d" | "trains" | "unknown";

/** One reasoning level's measured facts. */
export type EffortFacts = {
  /** Artificial Analysis Intelligence Index. */
  index?: number;
  /** USD per task. */
  costPerTask?: number;
  /** Wall-clock minutes per task. */
  minPerTask?: number;
};

export type ModelFacts = {
  retention: Retention;
  quota?: { monthlyUsd: number };
  /** Key = the reasoning value the harness reports; "default" is the fallback. */
  efforts?: Record<string, EffortFacts>;
  bench?: Record<string, number>;
  /** YYYY-MM-DD the numbers were collected. */
  asOf: string;
  source?: string;
};

/** Model id (exact, or "prefix*") -> facts. */
export type ModelCatalog = Record<string, ModelFacts>;

/** GET /api/models/availability: what a local model server answered. */
export type ModelAvailability = {
  /** "up": it listed its models. "down": it refused or errored. "unknown": no answer in time. */
  status: "up" | "down" | "unknown";
  models: string[];
};

// ---- usage page (GET /api/usage) ----

export type UsageAgent = "claude" | "codex" | "opencode-go" | "antigravity";
export type UsageRange = "24h" | "7d" | "30d" | "all";

export type UsageTotals = {
  calls: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cost_usd: number;
  unpriced_calls: number;
};

export type QuotaPredictionStatus = "hit" | "will_hit" | "close" | "safe";

export type QuotaPrediction = {
  will_hit: boolean;
  status: QuotaPredictionStatus;
  projected_percent: number;
  hits_in_ms: number | null;
  hits_at_ms: number | null;
  rate_per_day: number;
  basis: "curve" | "pace";
};

export type QuotaWindow = {
  label: string;
  used_percent: number;
  resets_ms: number | null;
  window_ms?: number | null;
  prediction?: QuotaPrediction | null;
};

export type AgentQuota = {
  /** Antigravity spend has no quota of its own: it draws on the Google quota. */
  agent: Exclude<UsageAgent, "antigravity"> | "google";
  source: string;
  as_of_ms: number | null;
  stale: boolean;
  plan: string | null;
  windows: QuotaWindow[];
  note: string | null;
};

export type UsageReport = {
  pr_additions: { data: { additions: number; available: number; total: number; by_project: PrAdditionsGroup[]; by_model: PrAdditionsGroup[]; by_task: PrAdditionsGroup[] } | null; scanning: boolean };
  range: UsageRange;
  since_ms: number | null;
  generated_ms: number;
  scanning: boolean;
  totals: UsageTotals;
  by_agent: ({ agent: UsageAgent } & UsageTotals)[];
  by_model: ({ agent: UsageAgent; model: string; priced: boolean } & UsageTotals)[];
  timeline: { start_ms: number; claude: number; codex: number; claude_tokens: number; codex_tokens: number; opencode_go: number; opencode_go_tokens: number; antigravity: number; antigravity_tokens: number; models: { agent: UsageAgent; model: string; cost_usd: number; tokens: number }[] }[];
  bucket: "hour" | "day";
  efficiency: {
    tasks_with_spend: number;
    tasks_done: number;
    attributed_usd: number;
    unattributed_usd: number;
    tasks_per_usd: number | null;
    usd_per_done_task: number | null;
    top_tasks: { id: string; title: string; status: string; agent: UsageAgent | "mixed"; cost_usd: number; tokens: number }[];
  };
  /** Per-epic rollup: child tasks exact, epic agent cycles estimated (ADR 0036). */
  by_epic: EpicUsageRow[];
};

/** One epic's spend, from GET /api/epics/:id/usage. */
export type EpicUsageReport = {
  range: UsageRange;
  since_ms: number | null;
  generated_ms: number;
  scanning: boolean;
  epic: EpicUsageRow;
};

// ---- platform API rate limits (GET /api/rate-limits) ----

/** One GitHub resource (core, search, graphql) or the GitLab API throttle. */
export type RateLimitWindow = { name: string; limit: number; remaining: number; reset_ms: number | null };

export type PlatformRateLimit = {
  host: "github" | "gitlab";
  /** Empty when the fetch failed; `note` says why. */
  windows: RateLimitWindow[];
  note: string | null;
  fetched_ms: number;
};

export interface PrAdditionsGroup { key: string; additions: number; available: number; total: number }


import type { EpicAgentRunState, EpicAgentView } from "../../shared/epic-agent.ts";
import type { EpicUsageRow } from "../../shared/epic-usage.ts";

export type EpicTaskState = "out" | "killed" | "merged" | "pr_ready" | "pr_open" | "running" | "ready" | "blocked";

export type EpicSummary = { total: number; merged: number; testable: number; ready: number; blocked: number };

export type Epic = {
  id: string;
  jira_key: string;
  title: string;
  description: string;
  error: string | null;
  /** Favorite and working directory saved for requests on this epic. */
  favorite_name?: string | null;
  repo_path?: string | null;
  /** Autonomous epic agent run state when configured. */
  agent_state?: EpicAgentRunState | null;
  synced_ms: number;
  created_ms: number;
};

export type EpicTaskView = {
  task: Task;
  has_task?: boolean;
  state: EpicTaskState;
  blockers: { key: string; task_id: string | null; satisfied: boolean }[];
  alert: string | null;
  testable: boolean;
  stack_on: string | null;
  /** Started on an older design than the current one, and not merged. */
  impacted?: boolean;
};

export type EpicDesign = { epic_id: string; version: number; body: string; reason: string; author: string; created_ms: number };

export type EpicDetail = {
  /** Set when the server answered an import/sync failure as JSON. */
  error?: string | null;
  epic: Epic;
  tasks: Task[];
  links: { task_key: string; blocked_by_key: string }[];
  views: EpicTaskView[];
  summary: EpicSummary;
  design: EpicDesign | null;
  design_versions: number;
  /** Proposed amendments waiting in the inbox. */
  amendments: { id: string; task_id: string; design_version: number; body: string }[];
  /** Autonomous epic implementation agent state and latest report. */
  agent?: EpicAgentView | null;
  /** Number of open tasks updated when assigning an epic favorite. */
  applied_tasks?: number;
};

export type PlanSubtask = {
  repo: string;
  title: string;
  prompt: string;
};

export type PlanRevision = {
  id: string;
  task_id: string;
  version: number;
  title: string;
  contract: string;
  subtasks: PlanSubtask[];
  markdown: string;
  created_ms: number;
};

export type PlanReviewComment = {
  section: string;
  repo?: string | null;
  quote: string;
  body: string;
};

export type PlanReview = {
  id: string;
  task_id: string;
  revision_id: string;
  note: string;
  comments: PlanReviewComment[];
  created_ms: number;
};

export type PlanRevisionsResponse = {
  current_revision_id: string | null;
  approved_revision_id: string | null;
  revisions: PlanRevision[];
  reviews: PlanReview[];
};

export type PlanDispatchFailure = {
  task_id: string;
  title: string;
  error: string;
};

export type ApprovePlanResponse = {
  children: Task[];
  dispatch_errors: PlanDispatchFailure[];
};
