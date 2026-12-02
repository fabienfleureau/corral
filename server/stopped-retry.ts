// Automatic retry policy for dispatched tasks whose agent session stopped
// without reporting (ADR 0016, refined by ADR 0035).
//
// - Fatal errors (auth, billing/insufficient quota, invalid model, context
//   limit) escalate to the inbox immediately (0 retries).
// - Temporary quota caps (429 rate limits, rolling/weekly usage limits) park
//   the task as `paused_quota` instead of escalating: it is probed on a backoff
//   window, resumed as soon as the provider reports headroom, and only
//   escalated to the inbox once the pause budget is spent.
// - Transient errors and mid-run crashes (including `lastRunOutcome === null`
//   and `done` / `error` statuses) retry up to `maxAttempts` times with
//   backoff (`delaysSec`), then escalate to the inbox.
// - Silent stops (assistant message without calling `/api/reports`) get up to
//   `silentStopAttempts` short nudge(s) before escalating to the inbox.

import { oneLine } from "./task-events.ts";
import type { WorkerRunOutcome } from "./worker.ts";

export interface StoppedRetryConfig {
  /** Max automatic retries for transient errors and mid-run crashes. */
  maxAttempts: number;
  /** Backoff delays in seconds between retries. Last entry repeats if needed. */
  delaysSec: number[];
  /** Max automatic nudges when an agent stops with a closing message but no report. */
  silentStopAttempts: number;
  /** Max quota probes in one pause episode before escalating to the inbox. */
  quotaPauseAttempts: number;
  /** Backoff between quota probes, in seconds. Last entry repeats if needed. */
  quotaPauseDelaysSec: number[];
  /** Hard cap on a single quota pause, in seconds; past it the pause escalates. */
  quotaPauseMaxSec: number;
}

export const DEFAULT_STOPPED_RETRY: StoppedRetryConfig = {
  maxAttempts: 2,
  delaysSec: [15, 60],
  silentStopAttempts: 1,
  // 15 min, 1 h, 4 h, 6 h: a rolling cap usually clears inside an hour, a
  // weekly one needs the whole budget before the human hears about it.
  quotaPauseAttempts: 4,
  quotaPauseDelaysSec: [900, 3600, 14_400, 21_600],
  quotaPauseMaxSec: 86_400,
};

/** Session statuses that mean the agent is no longer actively running. */
export const STOPPED_STATUSES = new Set(["idle", "done", "error"]);

export type StoppedCategory = "fatal" | "error" | "silent" | "quota";

/** Metric recorded on every escalation to the inbox, a reopened item included:
 *  the structural marker the stopped-run rate counts (ref = task id). */
export const STOPPED_ESCALATED_METRIC = "task.stopped_escalated";

/** Metric recorded when a quota-capped run is parked, one per probe (ref = session address). */
export const QUOTA_PAUSE_METRIC = "task.quota_pause";

/** Metric recorded when a parked run is resumed with a prompt (ref = session address). */
export const QUOTA_RESUME_METRIC = "task.quota_resume";

/** Metric recorded for the retries and nudges of ADR 0016 (ref = session address). */
export const STOPPED_RETRY_METRIC = "task.stopped_retry";

function clampInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(value)));
}

function clampDelayList(raw: unknown, fallback: number[], maxSec: number): number[] {
  const list = Array.isArray(raw)
    ? raw.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0).map((n) => Math.min(maxSec, n))
    : [];
  return list.length > 0 ? list : [...fallback];
}

export function resolveStoppedRetryConfig(raw?: Partial<StoppedRetryConfig> | null): StoppedRetryConfig {
  return {
    maxAttempts: clampInt(raw?.maxAttempts, DEFAULT_STOPPED_RETRY.maxAttempts, 10),
    delaysSec: clampDelayList(raw?.delaysSec, DEFAULT_STOPPED_RETRY.delaysSec, 3600),
    silentStopAttempts: clampInt(raw?.silentStopAttempts, DEFAULT_STOPPED_RETRY.silentStopAttempts, 5),
    quotaPauseAttempts: clampInt(raw?.quotaPauseAttempts, DEFAULT_STOPPED_RETRY.quotaPauseAttempts, 12),
    quotaPauseDelaysSec: clampDelayList(raw?.quotaPauseDelaysSec, DEFAULT_STOPPED_RETRY.quotaPauseDelaysSec, 86_400),
    quotaPauseMaxSec: clampInt(raw?.quotaPauseMaxSec, DEFAULT_STOPPED_RETRY.quotaPauseMaxSec, 7 * 86_400),
  };
}

const FATAL_ERROR_PATTERNS: RegExp[] = [
  /\b(?:status|http|error)\s*:?\s*(?:401|402|403)\b/i,
  /\b(?:401|402|403)\s*:/,
  /\b(?:unauthorized|forbidden|payment\s+required)\b/i,
  /\b(?:invalid[ _-]?api[ _-]?key|authentication[ _-]?(?:error|failed)|auth[ _-]?failed)\b/i,
  // Permanent money/auth problems: a retry cannot fix them, the human must.
  /\b(?:insufficient[ _-]?(?:balance|credits|funds|quota)|credit\s+balance|billing\s+(?:error|limit|disabled|account|quota))\b/i,
  /\bexceeded\s+your\s+current\s+quota\b/i,
  /\b(?:model[ _-]?not[ _-]?found|unknown\s+model|invalid\s+model)\b/i,
];

const CONTEXT_FULL_PATTERNS: RegExp[] = [
  /\b(?:context[ _-]?(?:length|window)[ _-]?exceeded|maximum\s+context\s+length)\b/i,
  /\bcontinued_session_context_full\b/i,
  /\bcontext\s+(?:window|limit)\s+(?:is\s+)?(?:full|reached|exhausted)\b/i,
  /\bprompt\s+is\s+too\s+long\b/i,
];

const SANDBOX_POLICY_PATTERNS: RegExp[] = [
  /\b(?:cannot|can't|could\s+not|couldn't|unable\s+to|refus(?:ed|ing)\s+to)\s+(?:enforce|prepare|start|launch)\b[^.\n]{0,80}\bsandbox\b/i,
  /\bsandbox(?:ed)?\s+policy\b[^.\n]{0,80}\b(?:(?:cannot|could\s+not)\s+be\s+enforced|unenforceable|unsupported|rejected|refused|invalid|failed)\b/i,
  /\b(?:unsupported|unenforceable|invalid)\s+(?:worker|sandbox|os)\s+polic(?:y|ies)\b/i,
  /\binherited\s+web_fetch\s+confinement\b/i,
  /\bsandbox\.type\s*:\s*none\b/i,
];

/** Temporary provider caps: they clear on their own, so the task waits instead
 *  of asking the human. Fatal billing patterns win over these. */
const QUOTA_PAUSE_PATTERNS: RegExp[] = [
  /\b429\b/,
  /\b(?:rate[ _-]?limit(?:ed|ing|s)?|too\s+many\s+requests)\b/i,
  /\b(?:weekly|daily|hourly|rolling|monthly|5[- ]?hour)\s+(?:usage\s+)?(?:limit|quota|cap)\b/i,
  /\b(?:usage|quota|request|token|message)\s+(?:limit|cap)\s+(?:reached|exceeded|hit)\b/i,
  /\b(?:limit|quota|cap)\s+(?:reached|exceeded|exhausted|hit)\b/i,
  /\bquota\s+(?:exceeded|exhausted|reached)\b/i,
  /\b(?:out\s+of|no)\s+(?:quota|credits)\b/i,
  /\bresets?\s+(?:at|in|on)\b/i,
  /\btry\s+again\s+(?:later|in\s+\d)/i,
];

/** True when the stop was caused by a full context window that cannot accept more turns. */
export function isContextFullError(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return CONTEXT_FULL_PATTERNS.some((re) => re.test(trimmed));
}

/** True when the harness refused to start because its requested sandbox policy could not be enforced. */
export function isSandboxPolicyError(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return SANDBOX_POLICY_PATTERNS.some((re) => re.test(trimmed));
}

/** True when retrying the same session cannot fix the failure (auth, billing,
 *  unsupported model, exhausted context, unenforceable sandbox policy). */
export function isFatalStopError(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    FATAL_ERROR_PATTERNS.some((re) => re.test(trimmed)) ||
    isContextFullError(trimmed) ||
    isSandboxPolicyError(trimmed)
  );
}

/** True when the stop is a temporary quota/rate-limit cap: waiting and probing
 *  for headroom is the fix, not a human decision. */
export function isQuotaPauseError(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || isFatalStopError(trimmed)) return false;
  return QUOTA_PAUSE_PATTERNS.some((re) => re.test(trimmed));
}

export function classifyStoppedRun(
  status: string | null,
  outcome: WorkerRunOutcome | null,
  opts: { initialRetryExhausted?: boolean } = {},
): StoppedCategory {
  if (outcome?.kind === "error") {
    if (opts.initialRetryExhausted && outcome.text.trim() === "native_terminal_start_failed") {
      return "fatal";
    }
    if (isFatalStopError(outcome.text)) return "fatal";
    if (isQuotaPauseError(outcome.text)) return "quota";
    return "error";
  }
  if (status === "error") return "error";
  if (outcome?.kind === "message") return "silent";
  return "error";
}

export function stoppedRetryBudget(policy: StoppedRetryConfig, category: StoppedCategory): number {
  if (category === "fatal") return 0;
  if (category === "quota") return policy.quotaPauseAttempts;
  return category === "silent" ? policy.silentStopAttempts : policy.maxAttempts;
}

/** Backoff before the next retry/nudge/quota probe. `attemptIndex` counts the
 *  attempts already spent in the episode. */
export function stoppedRetryDelayMs(
  policy: StoppedRetryConfig,
  category: "error" | "silent" | "quota",
  attemptIndex: number,
): number {
  const list = category === "quota" ? policy.quotaPauseDelaysSec : policy.delaysSec;
  const idx = category === "silent" ? 0 : Math.min(Math.max(0, attemptIndex), list.length - 1);
  const fallback = category === "quota" ? DEFAULT_STOPPED_RETRY.quotaPauseDelaysSec[0] : DEFAULT_STOPPED_RETRY.delaysSec[0];
  const sec = list[idx] ?? fallback;
  return Math.max(0, Math.round(sec * 1000));
}

/** Delay before the next quota probe, honouring a known reset time and the
 *  pause cap. A provider that says when headroom returns is believed, as long
 *  as the wait stays inside the cap; otherwise the backoff window applies. */
export function quotaProbeDelayMs(
  policy: StoppedRetryConfig,
  attemptIndex: number,
  opts: { now?: number; pausedSinceMs?: number; resetsMs?: number | null } = {},
): number {
  const now = opts.now ?? Date.now();
  const base = stoppedRetryDelayMs(policy, "quota", attemptIndex);
  const capMs = Math.max(0, (opts.pausedSinceMs ?? now) + policy.quotaPauseMaxSec * 1000 - now);
  let delay = base;
  if (typeof opts.resetsMs === "number" && Number.isFinite(opts.resetsMs)) {
    // One minute of slack past the reset: providers clear the window lazily.
    const untilReset = opts.resetsMs - now + 60_000;
    if (untilReset > delay) delay = untilReset;
  }
  return Math.max(0, Math.min(Math.round(delay), capMs));
}

/** Prompt sent to a quota-parked session once headroom is back. Registered in docs/prompts.md. */
export function quotaPausePrompt(
  outcome: WorkerRunOutcome | null,
  attempt: number,
  maxAttempts: number,
): string {
  const detail = outcome?.text ? ` (${oneLine(outcome.text, 200)})` : "";
  return `Your previous turn stopped on a temporary provider quota or rate limit${detail} (automatic quota resume ${attempt}/${maxAttempts}). Check the current workspace state and continue the task. If the provider still refuses you, stop and report a question instead of retrying in a loop; when finished, commit, push, open the PR/MR if applicable, and report done.`;
}

/** Prompt sent to a stopped session on automatic retry/nudge. Registered in docs/prompts.md. */
export function stoppedRetryPrompt(
  category: "error" | "silent",
  outcome: WorkerRunOutcome | null,
  attempt: number,
  maxAttempts: number,
): string {
  if (category === "silent") {
    return `You stopped without reporting to the Corral inbox (automatic nudge ${attempt}/${maxAttempts}). If the task is still in progress, continue it. If you need input from the human, report a question via POST /api/reports; if the work is complete, finish the handoff steps and report done.`;
  }
  const detail = outcome?.text ? ` (${oneLine(outcome.text, 200)})` : "";
  return `Your previous turn stopped unexpectedly${detail} (automatic retry ${attempt}/${maxAttempts}). Check the current workspace state and continue the task. If you are blocked on a decision or missing prerequisite, report a question to the Corral inbox; when finished, commit, push, open the PR/MR if applicable, and report done.`;
}

export function stoppedEscalationContent(opts: {
  label: string | undefined;
  status: string | null;
  outcome: WorkerRunOutcome | null;
  category: StoppedCategory;
  attemptsUsed: number;
  maxTextLen: number;
  sendError?: string | null;
}): { title: string; body: string } {
  const { label, outcome, category, attemptsUsed, maxTextLen, sendError } = opts;
  const rawText = outcome?.text ?? "";
  const text = rawText.length > maxTextLen ? `${rawText.slice(0, maxTextLen)}…` : rawText;
  const retrySuffix = attemptsUsed > 0
    ? category === "silent"
      ? ` after ${attemptsUsed} automatic ${attemptsUsed === 1 ? "nudge" : "nudges"}`
      : category === "quota"
        ? ` after ${attemptsUsed} quota ${attemptsUsed === 1 ? "probe" : "probes"}`
        : ` after ${attemptsUsed} automatic ${attemptsUsed === 1 ? "retry" : "retries"}`
    : "";
  const sendNote = sendError ? `\n\nAutomatic retry could not be delivered: ${oneLine(sendError, 300)}` : "";

  if (category === "quota") {
    const title = label ? `${label} — paused on quota` : "Agent paused on quota";
    const lead = `**The agent hit a temporary quota or rate limit${retrySuffix} and is still capped.** Reply to resume it once headroom returns, or mark the task done.`;
    return { title, body: text ? `${lead}${sendNote}\n\n${text}` : `${lead}${sendNote}` };
  }
  if (outcome?.kind === "error" || opts.status === "error") {
    const title = label ? `${label} — run failed` : "Agent run failed";
    const lead = isContextFullError(rawText)
      ? "**The session's context window is full.** Replying to this session will fail again — fork the task (or start a fresh session with a handoff) to continue, or mark the task done."
      : isSandboxPolicyError(rawText)
        ? "**The harness refused to start because its sandbox policy could not be enforced.** Fix the sandbox configuration (or opt out with `sandbox.type: none`) before retrying, or mark the task done."
        : `**The run failed${retrySuffix}.** Fix the cause, then reply to resume it, or mark the task done.`;
    const body = text ? `${lead}${sendNote}\n\n${text}` : `${lead}${sendNote}`;
    return { title, body };
  }
  if (outcome?.kind === "message") {
    const title = label ? `${label} — stopped without reporting` : "Agent stopped without reporting";
    const lead = `**The agent stopped without reporting${retrySuffix}.** Reply to continue it, or mark the task done.`;
    return { title, body: `${lead}${sendNote}\n\n${text}` };
  }
  const title = label ? `${label} — stopped unexpectedly` : "Agent stopped unexpectedly";
  const lead = `**The agent stopped unexpectedly without reporting${retrySuffix}.** Reply to continue it, or mark the task done.`;
  return { title, body: `${lead}${sendNote}` };
}
