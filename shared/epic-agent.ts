export type EpicAgentStepStatus = "done" | "in_progress" | "pending" | "blocked";
export type EpicAgentE2eStatus = "passed" | "failed" | "skipped" | "not_applicable";
export type EpicAgentRunState = "starting" | "running" | "blocked" | "complete" | "failed";

/**
 * When a finished cycle raises an inbox escalation: only when it flags
 * clarifications, problems, missing specs or a failed run (`blockers_only`),
 * after every cycle (`every_cycle`), or never (`off`).
 */
export type EpicAgentEscalation = "blockers_only" | "every_cycle" | "off";

/** The inbox item an epic's escalation lives in is found by this source_ref. */
export const EPIC_ESCALATION_REF_PREFIX = "epic-agent:";

export function epicEscalationRef(epicId: string): string {
  return `${EPIC_ESCALATION_REF_PREFIX}${epicId}`;
}

/** The epic an escalation item belongs to, or null when it is not an escalation. */
export function epicIdFromEscalationRef(ref: string | null | undefined): string | null {
  if (!ref || !ref.startsWith(EPIC_ESCALATION_REF_PREFIX)) return null;
  const epicId = ref.slice(EPIC_ESCALATION_REF_PREFIX.length).trim();
  return epicId || null;
}

export interface EpicAgentSettings {
  /** Working directory for the autonomous epic cycle; any absolute folder path. */
  repoPath: string;
  /** Coordinator favorite: harness, agent, model and reasoning for the cycle itself. */
  favorite: string;
  /** Automatic run cadence: 0 off, 1 hourly, 24 daily. */
  intervalHours: 0 | 1 | 24;
  /** Persistent operator context, conventions and constraints saved across cycles. */
  context: string;
  /** Inbox escalation policy for finished cycles (default `blockers_only`). */
  escalation: EpicAgentEscalation;
  /** How many epic tasks may run at once; a launch past it is refused (ADR 0036). */
  maxConcurrentTasks: number;
}

/** Slots taken by the epic's running tasks, so the agent and the UI can queue. */
export interface EpicConcurrency {
  /** Configured cap for this epic. */
  limit: number;
  /** Epic tasks holding a slot now (dispatched, not finished). */
  running: number;
  at_limit: boolean;
  /** The tasks holding the slots, oldest first. */
  running_tasks: { id: string; jira_key: string | null; title: string }[];
}

export interface EpicAgentStep {
  title: string;
  status: EpicAgentStepStatus;
  details: string;
  ticketKey: string | null;
}

export interface EpicAgentE2e {
  status: EpicAgentE2eStatus;
  summary: string;
  commands: string[];
  gaps: string[];
}

/** A parked external wait: the next autonomous cycle should not start before
 *  `until`, and the inbox surfaces the wait at that time. */
export interface EpicAgentWait {
  /** ISO timestamp. */
  until: string;
  note: string;
}

export interface EpicAgentReport {
  summary: string;
  steps: EpicAgentStep[];
  actionsTaken: string[];
  problems: string[];
  specGaps: string[];
  clarifications: string[];
  e2e: EpicAgentE2e | null;
  nextSteps: string[];
  memory: string;
  /** Set when the only remaining work is an external wait. */
  wait?: EpicAgentWait | null;
}

export interface EpicAgentView {
  epicId: string;
  settings: EpicAgentSettings;
  /** Current slot usage against `settings.maxConcurrentTasks`. */
  concurrency: EpicConcurrency;
  runState: EpicAgentRunState | null;
  address: string | null;
  sessionUrl: string | null;
  error: string | null;
  startedMs: number | null;
  reportMs: number | null;
  nextRunMs: number | null;
  report: EpicAgentReport | null;
  /** Open inbox escalation waiting for the human, if one exists. */
  escalationItemId: string | null;
}
