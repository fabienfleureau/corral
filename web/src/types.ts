// Entity types — mirrors API.md exactly.

export type SessionTodoStatus = "pending" | "in_progress" | "completed" | "failed" | "skipped";

export type SessionTodo = {
  content: string;
  status: SessionTodoStatus;
  activeForm?: string | null;
};

export type TaskStage =
  | "draft"
  | "interview"
  | "agreement"
  | "planning"
  | "awaiting_approval"
  | "approved"
  | "building"
  | "done";

export type WorkspaceMode = "repo" | "multi-repo" | "folder";
export type WorkflowPreset = "direct" | "plan" | "interview";
export type ChallengeDomain = "product" | "ux" | "planning" | "technical";
export type ChallengeLevel = "light" | "balanced" | "deep";
export type ChallengeDepth = Record<ChallengeDomain, ChallengeLevel>;

export type TaskWorkflow = {
  preset: WorkflowPreset;
  challenge_depth?: ChallengeDepth;
  docs_only?: boolean;
};

export type TaskProgress = {
  completed: number;
  total: number;
  current_step?: string;
  updated_ms: number;
};

export type ChecklistAspectStatus = "open" | "discussing" | "settled" | "na";

export type ChecklistStatusItem = {
  aspect: string;
  status: ChecklistAspectStatus;
};

export type ChecklistTemplateItem = {
  id: string;
  domain: ChallengeDomain;
  aspect: string;
  prompt: string;
};

export type InterviewSettings = {
  default_depth: ChallengeDepth;
  repo_depths?: Record<string, ChallengeDepth>;
  checklist: ChecklistTemplateItem[];
};

export type AgreementDecision = {
  domain: string;
  summary: string;
  decided_by: "human" | "recommended" | "delegated";
};

export type AgreementExit = "finish" | "docs" | "plan" | "build";

export type TaskAgreement = {
  id: string;
  task_id: string;
  version: number;
  headline: string;
  decisions: AgreementDecision[];
  out_of_scope: string;
  risks: string;
  recommended_next?: AgreementExit | null;
  chosen_next: AgreementExit | null;
  created_ms: number;
};

export type AgentPlanStep = {
  step: string;
  verify?: string;
};

export type WorkspaceDetection = {
  exists: boolean;
  mode: WorkspaceMode | null;
  repo_count: number;
  repos: string[];
  is_registered: boolean;
  canonical_path: string;
};

export type ChildProgressSummary = {
  total: number;
  done: number;
  merged: number;
  waiting_question: number;
  building: number;
  open: number;
};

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
  session_todos?: SessionTodo[];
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
  stage?: TaskStage | null;
  workspace_mode?: WorkspaceMode | null;
  workflow_json?: string | null;
  progress_json?: string | null;
  child_summary?: ChildProgressSummary | null;
  status: "open" | "dispatched" | "done" | "archived";
  terminal_address: string | null;
  exit_code: number | null;
  created_ms: number;
  updated_ms: number;
};

export type Item = {
  id: string;
  kind: "question" | "pr" | "digest" | "plan" | "agreement" | "launch" | "amendment" | "escalation" | "wait";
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
  checklist_status?: string | null;
  created_ms: number;
  updated_ms: number;
  resolved_ms: number | null;
  snooze_until_ms: number | null;
  snooze_count?: number; // times the human snoozed it; 2+ is flagged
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
  todos?: SessionTodo[];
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
  interview?: InterviewSettings;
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
  human_plan?: string;
  agent_plan?: AgentPlanStep[];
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
  mode?: "repo" | "multi-repo";
  task?: Task;
  dispatch?: { address: string; worktreePath: string; branch: string };
};

export type TaskAgreementsResponse = {
  current: TaskAgreement | null;
  agreements: TaskAgreement[];
};

export type BenchmarkJudgeConf = {
  label: string;
  harness: string;
  agent?: string | null;
  model?: string | null;
  reasoning?: string | null;
};

export type BenchmarkCandidateConf = {
  key: string;
  label: string;
  favorite?: string | null;
  harness: string;
  agent?: string | null;
  model?: string | null;
  reasoning?: string | null;
  review?: string | null;
};

export type BenchmarkSuite = {
  id: string;
  name: string;
  description: string;
  judges: BenchmarkJudgeConf[];
  default_timeout_ms: number;
  default_concurrency: number;
  runs_per_task: number;
  created_ms: number;
  updated_ms: number;
  task_count?: number;
  run_count?: number;
};

export type BenchmarkTask = {
  id: string;
  suite_id: string;
  source_task_id: string | null;
  title: string;
  prompt: string;
  repo_path: string;
  base_sha: string;
  reference_diff: string;
  pr_url: string | null;
  check_command: string | null;
  judge_notes: string;
  created_ms: number;
  updated_ms: number;
};

export type BenchmarkRepoSetting = {
  repo_path: string;
  check_command: string;
  updated_ms: number;
};

export type BenchmarkRunStatus = "running" | "completed" | "cancelled" | "interrupted" | "failed";
export type BenchmarkAttemptStatus =
  | "pending"
  | "running"
  | "judging"
  | "completed"
  | "blocked"
  | "timed_out"
  | "quota_limited"
  | "cancelled"
  | "failed";
export type BenchmarkCheckStatus = "pass" | "fail" | "none";

export type BenchmarkAttempt = {
  id: string;
  run_id: string;
  task_id: string;
  candidate_key: string;
  candidate_label: string;
  candidate: BenchmarkCandidateConf;
  repeat_index: number;
  status: BenchmarkAttemptStatus;
  session_address: string | null;
  candidate_diff: string;
  check_status: BenchmarkCheckStatus;
  check_exit_code: number | null;
  check_output: string;
  raw_judge_score: number | null;
  composite_score: number | null;
  disagreement: boolean;
  judge_warning: boolean;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  error: string | null;
  created_ms: number;
  started_ms: number | null;
  finished_ms: number | null;
};

export type BenchmarkJudgment = {
  id: string;
  attempt_id: string;
  judge_index: number;
  judge_label: string;
  judge: BenchmarkJudgeConf;
  status: "ok" | "errored";
  correctness: number | null;
  completeness: number | null;
  code_quality: number | null;
  tests: number | null;
  score: number | null;
  rationale: string;
  raw_output: string;
  error: string | null;
  duration_ms: number | null;
  created_ms: number;
};

export type BenchmarkRun = {
  id: string;
  suite_id: string;
  status: BenchmarkRunStatus;
  candidates: BenchmarkCandidateConf[];
  task_ids: string[];
  runs_per_task: number;
  timeout_ms: number;
  concurrency: number;
  include_reviewer: boolean;
  pause_on_quota: boolean;
  judges: BenchmarkJudgeConf[];
  created_ms: number;
  started_ms: number | null;
  finished_ms: number | null;
  error: string | null;
  attempts?: BenchmarkAttempt[];
  judgments?: BenchmarkJudgment[];
};

export type BenchmarkLeaderboardCell = {
  task_id: string;
  attempt_ids: string[];
  mean_composite: number | null;
  spread_composite: number | null;
  mean_raw_judge: number | null;
  pass_count: number;
  total_count: number;
  check_status: BenchmarkCheckStatus | "mixed";
  disagreement: boolean;
  judge_warning: boolean;
  avg_duration_ms: number | null;
  total_cost_usd: number | null;
};

export type BenchmarkLeaderboardRow = {
  candidate_key: string;
  candidate_label: string;
  candidate: BenchmarkCandidateConf;
  avg_composite: number | null;
  avg_raw_judge: number | null;
  pass_rate: number | null;
  avg_duration_ms: number | null;
  total_cost_usd: number | null;
  total_input_tokens: number;
  total_output_tokens: number;
  cells: Record<string, BenchmarkLeaderboardCell>;
};

export type BenchmarkLeaderboard = {
  suite_id: string;
  suite_name: string;
  run_id: string | null;
  tasks: { id: string; title: string; repo_path: string }[];
  rows: BenchmarkLeaderboardRow[];
  markdown: string;
};
