// Shared types for Corral. Keep this file erasable-syntax-only (no enums, no
// parameter properties): Node runs TypeScript via type stripping.

import type { TaskEvent } from "./task-events.ts";

export type AgentTarget = "claude" | "codex" | "opencode" | string;

export type TaskStatus = "open" | "dispatched" | "done" | "archived";
/** merged/closed: the task's PR settled it. reported: the agent reported done
 *  and the task had no PR (ADR 0022). */
export type TaskOutcome = "merged" | "closed" | "reported";
export type TargetState = "suggested" | "confirmed";
/** code: the agent changes code and opens a PR. review: the agent reviews an
 *  existing PR/MR (pr_url) and posts comments only after the human approves.
 *  spec: multi-repo step one — the agent works in a folder of sub-projects (not
 *  a git repo), writes the contract between them and proposes one code task per
 *  sub-project; no branch, no PR. ops: the agent carries out a request with a
 *  folder as context (the folder need not be a git repo) and reports back; no
 *  branch, no PR. grill: discussion interview in place. grill-docs: interview
 *  that writes docs, in a worktree with a PR when the folder is a git repo,
 *  in place with a digest otherwise. Both accept any folder. */
/** published: the human approved and the agent reported done. skipped: declined or closed without a reply. */
export type ReviewOutcome = "published" | "skipped";

export type TaskKind = "code" | "review" | "spec" | "analysis" | "ops" | "grill" | "grill-docs";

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

export interface TaskWorkflow {
  preset: WorkflowPreset;
  challenge_depth?: ChallengeDepth;
  docs_only?: boolean;
}

export interface TaskProgress {
  completed: number;
  total: number;
  current_step?: string;
  updated_ms: number;
}

export type ChecklistAspectStatus = "open" | "discussing" | "settled" | "na";

export interface ChecklistStatusItem {
  aspect: string;
  status: ChecklistAspectStatus;
}

export interface ChecklistTemplateItem {
  id: string;
  domain: ChallengeDomain;
  aspect: string;
  prompt: string;
}

export interface InterviewSettings {
  default_depth: ChallengeDepth;
  repo_depths?: Record<string, ChallengeDepth>;
  checklist: ChecklistTemplateItem[];
}

export interface AgreementDecision {
  domain: string;
  summary: string;
  decided_by: "human" | "recommended" | "delegated";
}

export type AgreementExit = "finish" | "docs" | "plan" | "build";

export interface TaskAgreement {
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
}

export interface AgentPlanStep {
  step: string;
  verify?: string;
}

export interface WorkspaceDetection {
  exists: boolean;
  mode: WorkspaceMode | null;
  repo_count: number;
  repos: string[];
  is_registered: boolean;
  canonical_path: string;
}

export interface ChildProgressSummary {
  total: number;
  done: number;
  merged: number;
  waiting_question: number;
  building: number;
  open: number;
}

/** One sub-task a spec proposes. `repo` is a directory relative to the spec task's folder. */
export interface PlanSubtask {
  repo: string;
  title: string;
  prompt: string;
}

/** What a spec task stores (JSON in `tasks.spec`): the contract between the
 *  sub-projects and the sub-tasks waiting for the human's approval. */
export interface TaskSpec {
  contract: string;
  subtasks: PlanSubtask[];
  /** One-screen human summary (ADR 0042). */
  human_plan?: string;
  /** Numbered execution steps for the agent (ADR 0042). */
  agent_plan?: AgentPlanStep[];
  /** Current immutable revision id in `plan_revisions` (absent on legacy rows). */
  revision_id?: string;
  /** Monotonic revision number for this spec task (1, 2, ...). */
  version?: number;
  /** Set once approved: the ids of the code tasks created from `subtasks`. */
  children?: string[];
  /** Set once approved for mono-repo plans (ADR 0042). */
  approved_at_ms?: number;
}

/** One immutable plan snapshot submitted for a planning task. */
export interface PlanRevision {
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
}

/** One inline reviewer comment anchored to a quoted passage in a plan revision. */
export interface PlanReviewComment {
  section: string;
  repo?: string | null;
  quote: string;
  body: string;
}

/** One submitted batch of revision feedback sent back to a spec agent. */
export interface PlanReview {
  id: string;
  task_id: string;
  revision_id: string;
  note: string;
  comments: PlanReviewComment[];
  created_ms: number;
}

/** Matches a GitHub pull request or GitLab merge request URL. */
export const PR_URL_RE = /^https?:\/\/[^\s/]+\/[^\s]+?(?:\/pull\/|\/-\/merge_requests\/)\d+\/?$/;

/** A file attached to a task's prompt. The bytes stay in the database: this is
 *  the metadata the API returns. */
export interface TaskAttachment {
  id: string;
  task_id: string;
  filename: string;
  content_type: string;
  bytes: number;
  created_ms: number;
}

/** A Jira epic mirrored in Corral. `description` is the epic's text (design v1). */
export interface Epic {
  id: string;
  jira_key: string;
  title: string;
  description: string;
  /** Set when the last sync found a problem (a dependency cycle); null when fine. */
  error: string | null;
  /** Hash of the design block as Corral last wrote it into the epic description. */
  design_block_hash?: string | null;
  /** Favorite and working directory picked on the Epic page, reused on later requests. */
  favorite_name?: string | null;
  repo_path?: string | null;
  synced_ms: number;
  created_ms: number;
}

/** One version of an epic's design. v1 is the epic's Jira text at import. */
export interface EpicDesign {
  epic_id: string;
  version: number;
  body: string;
  reason: string;
  author: string;
  created_ms: number;
}

/** A proposed change to one task after a design revision, waiting for the human. */
export interface EpicAmendment {
  id: string;
  epic_id: string;
  task_id: string;
  design_version: number;
  body: string;
  status: "proposed" | "applied" | "rejected";
  item_id: string | null;
  created_ms: number;
}

/** "task_key is blocked by blocked_by_key", both Jira keys of the same epic. */
export interface EpicLink {
  epic_id: string;
  task_key: string;
  blocked_by_key: string;
}

/** One autonomous epic agent cycle, kept for its usage window (ADR 0036). */
export interface EpicAgentCycle {
  id: string;
  epic_id: string;
  started_ms: number;
  finished_ms: number | null;
}

/** A Jira child ticket of an epic, synced as reference data without creating a Corral task. */
export interface EpicTicket {
  epic_id: string;
  jira_key: string;
  title: string;
  description: string;
  jira_url: string;
  jira_status: string | null;
  jira_parent_key: string | null;
  suggested_repo_path: string;
  updated_ms: number;
}

export interface Task {
  id: string;
  title: string;
  prompt: string;
  /** Absent on rows written before the column existed: treat as "code". */
  kind?: TaskKind;
  repo_path: string;
  target: AgentTarget;
  target_state: TargetState;
  agent?: string | null;
  model?: string | null;
  reasoning?: string | null;
  /** Resolved review command line, frozen at dispatch (a named reviewer's command). */
  review?: string | null;
  base_branch: string | null;
  branch: string | null;
  worktree_path: string | null;
  assignee: string | null;
  jira_key: string | null;
  jira_url: string | null;
  jira_parent_key: string | null;
  /** Jira status name last reached by the status sync (cached: it is both the
   *  dedupe for later stages and what `GET /api/tasks` reports). */
  jira_status?: string | null;
  pr_url: string | null;
  /** JSON state for the PR loop, e.g. {"pushed":"<thread ids>"} (dedupe). */
  pr_meta: string | null;
  /** When the task's PR merged: the platform's merge time, else when the PR
   *  loop first saw the merge. Null until then. */
  merged_ms?: number | null;
  /** JSON {@link MergeReadiness}: the readiness gate's last state seen before
   *  the merge. Null when no open snapshot preceded the merge. */
  merge_readiness?: string | null;
  /** How the task ended: its PR merged or closed unmerged, or the agent
   *  reported done with no PR. Null while open, or when done another way. */
  outcome?: TaskOutcome | null;
  /** Handoff document from the last completed run — injected into follow-up sessions. */
  handoff?: string | null;
  /** The spec task that created this one (multi-repo): its contract is injected at dispatch. */
  parent_task_id?: string | null;
  /** Spec tasks only: JSON {@link TaskSpec}. */
  spec?: string | null;
  /** The Epic this task belongs to (its ticket is a child of the epic in Jira). */
  epic_id?: string | null;
  /** 1 once the ticket left the epic in Jira: kept, but no longer in its graph. */
  epic_out?: number;
  /** Design version of its epic when the task was dispatched. */
  design_version?: number | null;
  /** The amendment written into the Jira ticket (current one only) and the hash of that block. */
  amendment?: string | null;
  amendment_hash?: string | null;
  /** Review tasks: whether the drafted comments were posted (see review-outcome.ts). Null while unknown. */
  review_outcome?: ReviewOutcome | null;
  /** A done task in the same repo with a near-identical label: this task
   *  probably repeats it (see server/repeat.ts). Set once, at creation. */
  repeat_of?: string | null;
  /** A task archived or failed in the 24 h before this one was created, with
   *  the same normalized label: the human gave up on it and started over. */
  retry_of?: string | null;
  /** JSON array of the task ids this task absorbed (see server/task-merge.ts):
   *  the merged task carries their work in its prompt. */
  merged_from?: string | null;
  /** The merged task that absorbed this one: this task is superseded. */
  merged_into?: string | null;
  /** A deliberate wake-up the human (or an agent parking work) set. */
  reminder_until_ms?: number | null;
  /** Optional note shown with the reminder. */
  reminder_note?: string | null;
  /** Deliberate reminders set, tracked apart from the inbox `snooze_count`. */
  reminder_count?: number;
  /** The task this one forks: a second attempt at the same work, on its own
   *  branch and PR, branched from that task's branch (server/task-fork.ts). */
  forked_from?: string | null;
  /** The task this side question belongs to: a read-only `ops` task opened on
   *  that task's folder or worktree, answered in the inbox (server/task-fork.ts). */
  tangent_of?: string | null;
  /** Unified workflow lifecycle stage (ADR 0042). */
  stage?: TaskStage | null;
  /** Detected workspace mode: repo, multi-repo, or folder (ADR 0042). */
  workspace_mode?: WorkspaceMode | null;
  /** JSON {@link TaskWorkflow}: preset, challenge depth, docs_only (ADR 0042). */
  workflow_json?: string | null;
  /** JSON {@link TaskProgress}: passive build step progress (ADR 0042). */
  progress_json?: string | null;
  /** Aggregated child task progress for multi-repo parents (populated on read). */
  child_summary?: ChildProgressSummary | null;
  status: TaskStatus;
  terminal_address: string | null;
  exit_code: number | null;
  created_ms: number;
  updated_ms: number;
}

/** The readiness gate as last seen while the PR was open, kept at merge time
 *  so "merged before green" is measurable. */
export interface MergeReadiness {
  ready: boolean;
  reasons: string[];
  failing_checks: number;
  pending_checks: boolean;
  unresolved_threads: number;
  review_decision: string | null;
  /** When that state was observed (compare with merged_ms for staleness). */
  checked_ms: number;
}

/** Display label: the task title, or the prompt's first line while the
 *  title is pending (omnigent names the session after dispatch). */
export function taskLabel(task: Pick<Task, "title" | "prompt">): string {
  return task.title.trim() || task.prompt.trim().split("\n")[0].slice(0, 80) || "Untitled task";
}

export type ItemKind = "question" | "pr" | "digest" | "plan" | "agreement" | "launch" | "amendment" | "escalation" | "wait";
export type ItemStatus = "open" | "resolved" | "archived";

export interface Item {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  title: string;
  summary: string;
  body: string;
  /** Raw recent terminal output captured at report time (context drawer). */
  context: string;
  /** JSON array of quick-reply options the agent offered, e.g. ["all","none"]. */
  options: string | null;
  source_ref: string | null;
  task_id: string | null;
  structured: number;
  /** For pr items: 1 = the review gate passes (threads resolved, checks green). */
  ready: number;
  /** For pr items: 1 while the agent has the PR work in flight (merge
   *  conflicts, review comments). The item waits under "In progress" instead
   *  of asking the human for something it cannot act on yet. Absent on rows
   *  written before the column existed: treat as 0. */
  handling?: number;
  /** Captured from a backend elicitation: JSON {id, kind}. Replies answer it
   *  through resolveElicitation instead of a new conversation message. */
  elicitation?: string | null;
  /** Observe-only PR risk triage JSON ({tier, depth, mode, reasons, source}). */
  triage?: string | null;
  /** JSON {@link ChecklistStatusItem}[]: aspect coverage reported by an interview round (ADR 0042). */
  checklist_status?: string | null;
  created_ms: number;
  updated_ms: number;
  resolved_ms: number | null;
  snooze_until_ms: number | null;
  /** How many times the human snoozed this item; 2+ is flagged in the inbox. */
  snooze_count?: number;
  /** The decision this item needs, in the human's own words (focus view). */
  decision?: string | null;
  /** One line saying where to resume next time (focus view). Cleared once
   *  the item is answered, acknowledged or archived. */
  next_step?: string | null;
  /** A deliberate wake-up, distinct from a procrastination snooze: it hides the
   *  item until then and does not increment `snooze_count`. */
  reminder_until_ms?: number | null;
  /** Optional note shown with the reminder. */
  reminder_note?: string | null;
  /** Deliberate reminders set, tracked apart from `snooze_count`. */
  reminder_count?: number;
}

export interface TrackedTerminal {
  address: string;
  task_id: string | null;
  name: string | null;
  agent: string | null;
  last_status: string | null;
  last_turn: number;
  updated_ms: number;
  /** Why the session is parked instead of running: `quota` today (ADR 0035). */
  paused_reason?: string | null;
  /** When Corral probes the park again and may auto-resume the task. */
  paused_until_ms?: number | null;
}

export interface Repo {
  id: string;
  name: string;
  path: string;
  jira_prefix: string | null;
  /** null reads as professional. */
  context: "professional" | "personal" | null;
  source: "manual" | "scan";
  created_ms: number;
}

/** Facts about a terminal, as herdr reports them (subset we care about). */
export interface HcTerminal {
  address: string;
  name: string | null;
  title: string;
  cwd: string;
  state: string;
  status: { app?: string; state?: string; title?: string } | null;
  status_ms: number | null;
  turn: number;
  parent: string | null;
  labels: Record<string, string>;
  exit_code: number | null;
  reason: string | null;
  agent?: string;
  records?: Record<string, { app?: string; state?: string; title?: string }>;
}

export type HcEventType =
  | "created"
  | "lost"
  | "restarted"
  | "keep"
  | "finished"
  | "removed"
  | "status"
  | "turn"
  | "title"
  | "labels"
  | "size"
  | "foreground";

export interface HcEvent {
  type: HcEventType;
  terminal: string;
  seq: number;
  data: Record<string, unknown>;
}

export interface MetricEvent {
  id: number;
  ts: number;
  name: string;
  ref: string | null;
  data: string | null;
}

export interface SessionInfo {
  address: string;
  name: string | null;
  agent: string | null;
  task_id: string | null;
  task_title: string | null;
  /** OSC 7501 state: working | blocked | idle | done | error (null when none reported). */
  status: string | null;
  /** live | finished */
  state: string;
  turn: number;
  cwd: string;
  created_ms: number;
  updated_ms: number;
  exit_code: number | null;
}

export interface BenchmarkJudgeConf {
  label: string;
  harness: string;
  agent?: string | null;
  model?: string | null;
  reasoning?: string | null;
}

export interface BenchmarkCandidateConf {
  key: string;
  label: string;
  favorite?: string | null;
  harness: string;
  agent?: string | null;
  model?: string | null;
  reasoning?: string | null;
  review?: string | null;
}

export interface BenchmarkTaskAttachment {
  filename: string;
  content_type: string;
  bytes: number;
  /** Base64-encoded attachment bytes frozen at pin time. */
  data_base64: string;
}

export interface BenchmarkSuite {
  id: string;
  name: string;
  description: string;
  judges: BenchmarkJudgeConf[];
  default_timeout_ms: number;
  default_concurrency: number;
  runs_per_task: number;
  created_ms: number;
  updated_ms: number;
}

export interface BenchmarkTask {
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
  attachments: BenchmarkTaskAttachment[];
  created_ms: number;
  updated_ms: number;
}

export interface BenchmarkRepoSetting {
  repo_path: string;
  check_command: string;
  updated_ms: number;
}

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

export interface BenchmarkRun {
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
}

export interface BenchmarkAttempt {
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
}

export interface BenchmarkJudgment {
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
}

export interface BenchmarkLeaderboardCell {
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
}

export interface BenchmarkLeaderboardRow {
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
}

export interface BenchmarkLeaderboard {
  suite_id: string;
  suite_name: string;
  run_id: string | null;
  tasks: { id: string; title: string; repo_path: string }[];
  rows: BenchmarkLeaderboardRow[];
}

/** Observe-only Agreement -> Diff -> Proof lineage persisted in `tasks.pr_meta.lineage`. */
export interface PrBuildLineage {
  agreement_id?: string | null;
  agreement_version?: number | null;
  agreement_sha256?: string | null;
  plan_revision_id?: string | null;
  plan_version?: number | null;
  plan_sha256?: string | null;
  builder_family?: string | null;
  dispatched_ms?: number | null;
  reviewed_head_sha?: string | null;
  reviewer_family?: string | null;
  reviewed_ms?: number | null;
}

/** Computed observe-only lineage & proof alignment summary for PR inbox cards. */
export interface PrLineageSummary {
  agreement_version: number | null;
  agreement_aligned: boolean | null;
  agreement_drifted: boolean;
  agreement_drift_reason?: string | null;
  plan_version: number | null;
  plan_aligned: boolean | null;
  plan_drifted: boolean;
  plan_drift_reason?: string | null;
  builder_family: string | null;
  reviewer_family: string | null;
  reviewed_head_sha: string | null;
  same_family_review: boolean;
  stale_review_head: boolean;
  out_of_scope_cues: string[];
  verify_cues: string[];
}
