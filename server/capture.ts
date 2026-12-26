// Capture & lifecycle: turn worker events into inbox items and auto-resolve
// them.
//
//  - session blocked on an elicitation -> question item (prompt + choices as
//    quick-reply buttons) — the structured path
//  - session blocked without elicitation data -> question item with a raw
//    output tail — the fallback path
//  - session leaves blocked -> its captured question auto-resolves, but an
//    agent-reported question posted during the block stays open
//  - session finished -> linked task marked done, open questions resolve
//  - a `kind=done` report stores the handoff document and marks the task done,
//    or, for a task with a PR, leaves it to the PR sync (ADR 0022)

import { randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import type { JiraTransitionGateway } from "./jira-status.ts";
import type { WorkerBackend, WorkerElicitation, WorkerEvent, WorkerRunOutcome, WorkerSession } from "./worker.ts";
import { clearItemHandling, completeTask, doneReported, isPrSyncedTask, noteClaims, noteDoneReport, notePrePrReview, setItemHandling, syncTaskPr, type SyncOptions } from "./pr.ts";
import { normalizeModelFamily } from "./pr-lineage.ts";
import { runAsync } from "./exec.ts";
import { claimsInReport } from "./claim-check.ts";
import { cleanupFinishedTask } from "./worktree-cleanup.ts";
import { logTaskEvent, oneLine, promptData } from "./task-events.ts";
import { PlanConflictError, planMarkdown, readSpec } from "./multi-repo.ts";
import {
  STOPPED_STATUSES,
  QUOTA_PAUSE_METRIC,
  QUOTA_RESUME_METRIC,
  STOPPED_RETRY_METRIC,
  classifyStoppedRun,
  quotaPausePrompt,
  quotaProbeDelayMs,
  resolveStoppedRetryConfig,
  stoppedEscalationContent,
  STOPPED_ESCALATED_METRIC,
  stoppedRetryBudget,
  stoppedRetryDelayMs,
  stoppedRetryPrompt,
  type StoppedCategory,
  type StoppedRetryConfig,
} from "./stopped-retry.ts";
import { quotaAgentForHarness, quotaExhaustion, type AgentQuota, type QuotaExhaustion } from "./usage.ts";
import type { AgreementDecision, AgreementExit, ChecklistStatusItem, Item, Task, TaskAgreement, TaskSpec } from "./types.ts";
import { reviewReportedDone } from "./review-outcome.ts";
import { pullUrlForRemotes } from "./repo-match.ts";
import { gitRemoteUrls } from "./repos.ts";
import { syncMultiRepoParent } from "./workflow.ts";

/** Task kinds a reported PR link may attach to (see linkReportedPr). */
const LINKABLE_KINDS = new Set(["grill", "ops", "analysis", "spec"]);

/** Any GitHub PR or GitLab MR link. */
const ANY_PR_URL = /https?:\/\/[^\s<>()]+?(?:\/pull\/|\/-\/merge_requests\/|\/merge_requests\/)\d+/i;

export type Hub = { broadcast: (type: string, data: unknown) => void };

const TAIL_LINES = 40;
const STOPPED_TEXT_MAX = 6000;
const DEFAULT_RETRY_STALL_MS = 30_000;

/** Human-scale delay for a task-history line ("in 15m", "in 4h"). */
function describeDelay(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export interface CaptureEngineOptions {
  /** Override stopped-run retry policy (takes precedence over cfg.stoppedRetry). */
  stoppedRetry?: Partial<StoppedRetryConfig>;
  /** How long a session may stay stopped after an auto-retry send before another poll treats it as stopped again. */
  retryStallMs?: number;
  /** PR lookup used by the PR syncs capture starts (injected for tests). */
  prFinder?: SyncOptions["finder"];
  /** Quota snapshots used to decide when a quota-parked task may resume. */
  quotaSnapshot?: () => Promise<AgentQuota[]>;
}

export class CaptureEngine {
  private db: Db;
  private backend: WorkerBackend;
  private hub: Hub;
  private cfg: Config | null;
  /** Jira status sync for PR-stage transitions (null = build one from cfg). */
  private jira: JiraTransitionGateway | null;
  private retryPolicy: StoppedRetryConfig;
  private retryStallMs: number;
  private prFinder: SyncOptions["finder"];
  private quotaSnapshot: (() => Promise<AgentQuota[]>) | null;
  private retrying = new Set<string>();
  /** Sessions that stopped but whose last run could not be read: retried on the next idle poll. */
  private unreadStops = new Set<string>();
  /** Pending delayed auto-retries, keyed by session address. */
  private pendingRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Timestamp when an auto-retry was sent to a session that has not yet transitioned to working. */
  private retrySentAt = new Map<string, number>();
  /** Monotonic metrics_events.id watermark per session after a manual human intervention. */
  private resetAfterId = new Map<string, number>();
  /** Sessions currently being archived (prevents pending retries/events from reviving them). */
  private archiving = new Set<string>();

  constructor(
    db: Db,
    backend: WorkerBackend,
    hub: Hub,
    cfg: Config | null = null,
    jira: JiraTransitionGateway | null = null,
    opts: CaptureEngineOptions = {},
  ) {
    this.db = db;
    this.backend = backend;
    this.hub = hub;
    this.cfg = cfg;
    this.jira = jira;
    this.retryPolicy = resolveStoppedRetryConfig(opts.stoppedRetry ?? cfg?.stoppedRetry);
    this.retryStallMs = opts.retryStallMs ?? DEFAULT_RETRY_STALL_MS;
    this.prFinder = opts.prFinder;
    this.quotaSnapshot = opts.quotaSnapshot ?? null;
  }

  private prSyncOptions(): SyncOptions {
    return { backend: this.backend, cfg: this.cfg ?? undefined, jira: this.jira, ...(this.prFinder ? { finder: this.prFinder } : {}) };
  }

  /** Install the quota feed later: the Usage scanner it reads is built after
   *  the engine (ADR 0035). */
  setQuotaSnapshot(provider: (() => Promise<AgentQuota[]>) | null): void {
    this.quotaSnapshot = provider;
  }

  /** Cancel any pending retry timer and clear stop-tracking state for this session. */
  cancelStoppedRetries(address: string): void {
    this.cancelPendingRetry(address);
    this.retrySentAt.delete(address);
    this.unreadStops.delete(address);
    this.db.clearTerminalPause(address);
  }

  /** Suppress retries and cancel pending timers while an archive request is in flight. */
  beginArchiving(address: string): void {
    this.archiving.add(address);
    this.cancelStoppedRetries(address);
  }

  /** Clear the in-flight archive guard after the archive request completes or fails. */
  endArchiving(address: string): void {
    this.archiving.delete(address);
  }

  /** Cancel any pending retry timer and start a fresh retry episode for this session
   *  (called when the human manually replies or sends a new instruction). */
  resetStoppedRetries(address: string): void {
    this.cancelStoppedRetries(address);
    this.resetAfterId.set(address, this.latestMetricId());
  }

  /** Cancel all pending retry timers (for clean shutdown / tests). */
  dispose(): void {
    for (const timer of this.pendingRetries.values()) clearTimeout(timer);
    this.pendingRetries.clear();
  }

  async handleEvent(e: WorkerEvent): Promise<void> {
    try {
      switch (e.type) {
        case "created": {
          // First sight carries the current status: a session already
          // blocked at startup must still produce its question.
          await this.onStatus(e);
          break;
        }
        case "status": {
          await this.onStatus(e);
          break;
        }
        case "todos": {
          const tracked = this.db.getTerminal(e.address);
          const taskId = e.task_id ?? tracked?.task_id ?? null;
          if (tracked || taskId) {
            this.hub.broadcast("session.updated", { address: e.address, task_id: taskId });
          }
          break;
        }
        case "finished": {
          await this.onFinished(e);
          break;
        }
        default:
          break;
      }
    } catch (err) {
      console.error("corral: capture event error", err);
    }
  }

  private async maybeRecordPrePrReview(e: WorkerEvent): Promise<boolean> {
    let session: WorkerSession | null = null;
    let parentAddr = e.parent ?? null;
    if (!parentAddr && !this.db.getTerminal(e.address)) {
      session = await this.backend.get(e.address).catch(() => null);
      parentAddr = session?.parent ?? null;
    }
    if (!parentAddr) return false;
    if (!session) {
      session = await this.backend.get(e.address).catch(() => null);
    }
    const parentTaskId = this.db.getTerminal(parentAddr)?.task_id ?? null;
    const parentTask = parentTaskId ? this.db.getTask(parentTaskId) : null;
    if (!parentTask) return true;

    const reviewMatch = parentTask.review?.match(/^sub-agent\s+(ocr_[a-z0-9_-]+)$/i) ?? null;
    const isDelegateReview = Boolean(
      (session?.name && /\bocr_(claude|codex)\b/i.test(session.name)) ||
      reviewMatch,
    );
    if (!isDelegateReview) return true;

    const reviewerFamily =
      normalizeModelFamily(session?.model, session?.harness) ??
      (reviewMatch ? normalizeModelFamily(null, reviewMatch[1].replace(/^ocr_/i, "")) : null);

    let reviewedHeadSha: string | null = null;
    const cwd = session?.cwd || parentTask.worktree_path || parentTask.repo_path;
    if (cwd) {
      try {
        const sha = (await runAsync("git", ["-C", cwd, "rev-parse", "HEAD"], { timeout: 5_000 })).trim();
        if (/^[0-9a-f]{7,40}$/i.test(sha)) reviewedHeadSha = sha;
      } catch {
        /* best effort — git metadata may be absent */
      }
    }
    notePrePrReview(this.db, parentTask.id, {
      reviewed_head_sha: reviewedHeadSha,
      reviewer_family: reviewerFamily,
    });
    return true;
  }

  private async onStatus(e: WorkerEvent): Promise<void> {
    if (e.parent && (e.status === "done" || e.status === "idle")) {
      await this.maybeRecordPrePrReview(e);
    }
    const tracked = this.db.getTerminal(e.address);
    const taskId = e.task_id ?? tracked?.task_id ?? null;
    if (!tracked && !taskId) return; // not a Corral session
    const task = taskId ? this.db.getTask(taskId) : null;
    const isCurrentSession = !task?.terminal_address || task.terminal_address === e.address;
    const blocked = e.status === "blocked";
    const wasBlocked = tracked?.last_status === "blocked";
    const status = e.status ?? null;
    // A run ended: the PR item the agent was handling goes back to the inbox.
    const runEnded = tracked?.last_status === "working" && (status === "idle" || status === "done" || status === "error");
    // A stopped session started acting again: any snoozed item moves to in progress.
    const runResumed = status === "working" && (tracked?.last_status === "idle" || tracked?.last_status === "done" || tracked?.last_status === "error");
    this.db.upsertTerminal({
      address: e.address,
      task_id: taskId,
      name: tracked?.name ?? null,
      agent: tracked?.agent ?? null,
      last_status: e.status ?? null,
      last_turn: e.turn ?? tracked?.last_turn ?? 0,
      updated_ms: Date.now(),
    });
    if (tracked?.last_status !== (e.status ?? null)) {
      this.hub.broadcast("session.updated", { address: e.address, task_id: taskId, status: e.status ?? null });
    }
    if (task?.status === "archived" || this.archiving.has(e.address)) {
      this.cancelStoppedRetries(e.address);
      if (runEnded && taskId && isCurrentSession) clearItemHandling(this.db, this.hub, taskId);
      return;
    }

    // A failed lookup must not abort the rest of the handler: the stop below would be lost.
    const retried = ["idle", "done", "error"].includes(e.status ?? "")
      ? await this.retryInitialFailure(e.address, taskId).catch((err) => {
        console.error("corral: initial-failure check failed", err);
        return false;
      })
      : false;
    if (runEnded && taskId && isCurrentSession) clearItemHandling(this.db, this.hub, taskId);
    if (runResumed) {
      resumeSnoozedItems(this.db, this.hub, { taskId, address: e.address });
      this.resolveWaitItems({ address: e.address, taskId });
    }
    if (status === "working" && taskId && isCurrentSession) setItemHandling(this.db, this.hub, taskId, true);

    if (blocked) {
      this.cancelPendingRetry(e.address);
      this.retrySentAt.delete(e.address);
      this.db.clearTerminalPause(e.address);
      await this.ensureQuestionItem(e, taskId);
    } else {
      if (wasBlocked) this.resolveCapturedBlockedQuestion(e.address);
      // A run ended (a status change into idle/done/error), or first sight of a
      // stopped session whose task nobody has heard about: retry boundedly, then
      // surface to the inbox.
      const stopped = status !== null && STOPPED_STATUSES.has(status);
      if (!stopped) {
        this.unreadStops.delete(e.address);
        this.cancelPendingRetry(e.address);
        this.retrySentAt.delete(e.address);
        this.db.clearTerminalPause(e.address);
      }
      const sentAt = this.retrySentAt.get(e.address);
      const stalledAfterRetry = sentAt !== undefined && Date.now() - sentAt >= this.retryStallMs;
      const wasStopped = tracked?.last_status != null && STOPPED_STATUSES.has(tracked.last_status);
      const newlyStopped = e.type === "created"
        ? (!wasStopped && tracked?.last_status != null) || !this.hasDismissedQuestion(e.address)
        : !wasStopped || (status === "error" && tracked?.last_status !== "error");
      const ended = newlyStopped || this.unreadStops.has(e.address) || stalledAfterRetry;
      if (stopped && ended && !retried && taskId) await this.handleStoppedRun(e, taskId);
    }
  }

  /** The agent's turn ended and nothing in the inbox says why: no report, no
   *  question. Without this the task reads "in progress" forever. Bounded
   *  automatic retries absorb transient failures and silent stops (ADR 0016);
   *  once the budget is spent (or on a fatal error), an inbox item hands control
   *  back to the human. Nothing is closed on the agent's behalf. */
  private async handleStoppedRun(e: WorkerEvent, taskId: string): Promise<void> {
    this.unreadStops.delete(e.address);
    if (this.archiving.has(e.address) || !this.awaitingNobody(e.address, taskId) || this.pendingRetries.has(e.address)) return;
    if (typeof this.backend.get === "function") {
      try {
        const live = await this.backend.get(e.address, { strict: true });
        if (live?.state === "finished") return;
        if (live?.status && !STOPPED_STATUSES.has(live.status)) return;
      } catch {
        this.unreadStops.add(e.address);
        return;
      }
    }
    if (this.archiving.has(e.address) || !this.awaitingNobody(e.address, taskId) || this.pendingRetries.has(e.address)) return;
    let outcome: WorkerRunOutcome | null = null;
    if (this.backend.lastRunOutcome) {
      try {
        outcome = await this.backend.lastRunOutcome(e.address);
      } catch {
        this.unreadStops.add(e.address); // the stop is not consumed: look again on the next stopped poll
        return;
      }
    }
    // While the session was being read the agent may have reported, or started a new run.
    if (this.archiving.has(e.address) || !this.awaitingNobody(e.address, taskId) || this.db.getTerminal(e.address)?.last_status !== e.status) return;
    if (this.pendingRetries.has(e.address)) return;

    const initialRetryExhausted = Boolean(
      this.db.stmt("SELECT 1 FROM metrics_events WHERE name = ? AND ref = ? LIMIT 1").get("task.initial_retry", e.address),
    );
    const category = classifyStoppedRun(e.status ?? null, outcome, { initialRetryExhausted });
    // A temporary provider cap is not a failure to escalate: park the task and
    // probe for headroom instead (ADR 0035).
    if (category === "quota") {
      await this.scheduleQuotaPause(e, taskId, outcome);
      return;
    }
    const budget = stoppedRetryBudget(this.retryPolicy, category);
    const used = category === "fatal" ? 0 : this.episodeAttempts(e.address, category);

    if (category !== "fatal" && used < budget) {
      const delayMs = stoppedRetryDelayMs(this.retryPolicy, category, used);
      const timer = setTimeout(() => {
        this.pendingRetries.delete(e.address);
        void this.executeStoppedRetry(e, taskId, category, outcome, budget).catch((err) => {
          console.error("corral: stopped-run retry failed", err);
        });
      }, delayMs);
      timer.unref?.();
      this.pendingRetries.set(e.address, timer);
      return;
    }

    await this.escalateStoppedRun(e, taskId, outcome, category, used);
  }

  /** Park a quota-capped run: no inbox item, a pause marker the inbox can show,
   *  and one delayed probe. The probe either resumes the task or parks it again
   *  with the next backoff, so the wait stays bounded by the pause budget. */
  private async scheduleQuotaPause(e: WorkerEvent, taskId: string, outcome: WorkerRunOutcome | null): Promise<void> {
    const used = this.episodeAttempts(e.address, "quota");
    const budget = this.retryPolicy.quotaPauseAttempts;
    const pausedSince = this.episodeStartedAt(e.address, QUOTA_PAUSE_METRIC) ?? Date.now();
    const capReached = Date.now() - pausedSince >= this.retryPolicy.quotaPauseMaxSec * 1000;
    if (used >= budget || capReached) {
      await this.escalateStoppedRun(e, taskId, outcome, "quota", used);
      return;
    }
    const task = this.db.getTask(taskId);
    const exhaustion = await this.quotaExhaustion(task?.target ?? task?.agent ?? null);
    const delayMs = quotaProbeDelayMs(this.retryPolicy, used, {
      pausedSinceMs: pausedSince,
      resetsMs: exhaustion?.resets_ms ?? null,
    });
    const resumeAt = Date.now() + delayMs;
    // Record before the timer so a restart resumes the same episode instead of
    // restarting the budget.
    this.db.recordMetric(QUOTA_PAUSE_METRIC, e.address, {
      task_id: taskId,
      attempt: used + 1,
      max_attempts: budget,
      resume_at_ms: resumeAt,
      delay_ms: delayMs,
      window: exhaustion?.window ?? null,
      reason: outcome?.text ? oneLine(outcome.text, 200) : null,
    });
    this.db.setTerminalPause(e.address, "quota", resumeAt);
    this.hub.broadcast("session.updated", { address: e.address, task_id: taskId, status: e.status ?? null, paused_reason: "quota", paused_until_ms: resumeAt });
    logTaskEvent(
      this.db,
      taskId,
      "status",
      `Paused on quota (probe ${used + 1}/${budget} in ${describeDelay(delayMs)})`,
      { paused_reason: "quota", resume_at_ms: resumeAt, window: exhaustion?.window ?? null, reason: outcome?.text ? oneLine(outcome.text, 200) : null },
    );
    const timer = setTimeout(() => {
      this.pendingRetries.delete(e.address);
      void this.executeQuotaResume(e, taskId, outcome).catch((err) => {
        console.error("corral: quota resume failed", err);
      });
    }, delayMs);
    timer.unref?.();
    this.pendingRetries.set(e.address, timer);
  }

  /** Probe fired: resume the task when headroom is back, park it again otherwise. */
  private async executeQuotaResume(e: WorkerEvent, taskId: string, outcome: WorkerRunOutcome | null): Promise<void> {
    if (this.archiving.has(e.address)) return;
    const currentStatus = this.db.getTerminal(e.address)?.last_status ?? null;
    if (!this.awaitingNobody(e.address, taskId) || !STOPPED_STATUSES.has(currentStatus ?? "")) return;
    if (typeof this.backend.get === "function") {
      let live: WorkerSession | null;
      try {
        live = await this.backend.get(e.address, { strict: true });
      } catch {
        this.unreadStops.add(e.address);
        return;
      }
      if (!live || live.state === "finished") return;
      if (live.status && !STOPPED_STATUSES.has(live.status)) return;
      const statusAfter = this.db.getTerminal(e.address)?.last_status ?? null;
      if (this.archiving.has(e.address) || !this.awaitingNobody(e.address, taskId) || !STOPPED_STATUSES.has(statusAfter ?? "")) return;
    }
    const task = this.db.getTask(taskId);
    const exhaustion = await this.quotaExhaustion(task?.target ?? task?.agent ?? null);
    if (exhaustion?.exhausted) {
      await this.scheduleQuotaPause(e, taskId, outcome);
      return;
    }
    const budget = this.retryPolicy.quotaPauseAttempts;
    const used = this.episodeAttempts(e.address, "quota");
    const prompt = quotaPausePrompt(outcome, used, budget);
    this.db.clearTerminalPause(e.address);
    this.db.recordMetric(QUOTA_RESUME_METRIC, e.address, {
      task_id: taskId,
      attempt: used,
      max_attempts: budget,
      window: exhaustion?.window ?? null,
    });
    this.retrySentAt.set(e.address, Date.now());
    this.hub.broadcast("session.updated", { address: e.address, task_id: taskId, status: e.status ?? null, paused_reason: null, paused_until_ms: null });
    try {
      await this.backend.send(e.address, prompt);
    } catch (err) {
      this.retrySentAt.delete(e.address);
      await this.escalateStoppedRun(e, taskId, outcome, "quota", used, err instanceof Error ? err.message : String(err));
      return;
    }
    logTaskEvent(
      this.db,
      taskId,
      "prompt",
      `Auto-resume after quota pause (probe ${used}/${budget})`,
      promptData(prompt, { source: "quota-resume", attempt: used, max_attempts: budget, session: e.address }),
    );
  }

  /** Whether the provider of this task is capped right now. No quota feed, an
   *  unknown harness or a failed read all read as "no cap": a probe then falls
   *  back to the backoff window instead of parking forever. */
  private async quotaExhaustion(agent: string | null): Promise<QuotaExhaustion | null> {
    if (!this.quotaSnapshot) return null;
    const quotaAgent = quotaAgentForHarness(agent);
    if (!quotaAgent) return null;
    try {
      return quotaExhaustion(await this.quotaSnapshot(), quotaAgent);
    } catch {
      return null;
    }
  }

  private async executeStoppedRetry(
    e: WorkerEvent,
    taskId: string,
    category: "error" | "silent",
    outcome: WorkerRunOutcome | null,
    budget: number,
  ): Promise<void> {
    if (this.archiving.has(e.address)) return;
    const currentStatus = this.db.getTerminal(e.address)?.last_status ?? null;
    if (!this.awaitingNobody(e.address, taskId) || !STOPPED_STATUSES.has(currentStatus ?? "")) return;
    if (typeof this.backend.get === "function") {
      let live: WorkerSession | null;
      try {
        live = await this.backend.get(e.address, { strict: true });
      } catch {
        this.unreadStops.add(e.address);
        return;
      }
      if (!live || live.state === "finished") return;
      if (live.status && !STOPPED_STATUSES.has(live.status)) return;
      const statusAfter = this.db.getTerminal(e.address)?.last_status ?? null;
      if (this.archiving.has(e.address) || !this.awaitingNobody(e.address, taskId) || !STOPPED_STATUSES.has(statusAfter ?? "")) return;
    }
    const used = this.episodeAttempts(e.address, category);
    if (used >= budget) {
      await this.escalateStoppedRun(e, taskId, outcome, category, used);
      return;
    }
    const attempt = used + 1;
    const prompt = stoppedRetryPrompt(category, outcome, attempt, budget);
    // Record before sending so an uncertain delivery never exceeds the retry budget.
    this.db.recordMetric("task.stopped_retry", e.address, {
      task_id: taskId,
      category,
      attempt,
      max_attempts: budget,
      status: e.status ?? null,
    });
    this.retrySentAt.set(e.address, Date.now());
    try {
      await this.backend.send(e.address, prompt);
    } catch (err) {
      this.retrySentAt.delete(e.address);
      await this.escalateStoppedRun(e, taskId, outcome, category, attempt, err instanceof Error ? err.message : String(err));
      return;
    }
    const label = category === "silent" ? "nudge" : "retry";
    const reason = outcome?.text ? ` (${oneLine(outcome.text, 80)})` : "";
    logTaskEvent(
      this.db,
      taskId,
      "prompt",
      `Auto-${label} ${attempt}/${budget} after agent stopped${reason}`,
      promptData(prompt, { source: "stopped-retry", category, attempt, max_attempts: budget, session: e.address }),
    );
  }

  private async escalateStoppedRun(
    e: WorkerEvent,
    taskId: string,
    outcome: WorkerRunOutcome | null,
    category: StoppedCategory,
    attemptsUsed: number,
    sendError: string | null = null,
  ): Promise<void> {
    this.retrySentAt.delete(e.address);
    this.db.clearTerminalPause(e.address);
    if (this.archiving.has(e.address) || !this.awaitingNobody(e.address, taskId)) return;
    const task = this.db.getTask(taskId);
    const content = stoppedEscalationContent({
      label: task?.title.trim(),
      status: e.status ?? null,
      outcome,
      category,
      attemptsUsed,
      maxTextLen: STOPPED_TEXT_MAX,
      sendError,
    });
    const item = await this.ensureQuestionItem(e, taskId, content);
    if (item) {
      this.db.recordMetric(STOPPED_ESCALATED_METRIC, taskId, { item_id: item.id, category, attempts: attemptsUsed, address: e.address });
    }
  }

  private cancelPendingRetry(address: string): void {
    const timer = this.pendingRetries.get(address);
    if (timer) {
      clearTimeout(timer);
      this.pendingRetries.delete(address);
    }
  }

  private latestMetricId(): number {
    const row = this.db.stmt("SELECT COALESCE(MAX(id), 0) AS id FROM metrics_events").get() as { id: number };
    return row.id;
  }

  private lastResetMetricId(address: string): number {
    let since = this.resetAfterId.get(address) ?? 0;
    const rows = this.db
      .stmt("SELECT id, data FROM metrics_events WHERE name = 'item.replied' AND id > ? ORDER BY id DESC LIMIT 50")
      .all(since) as { id: number; data: string | null }[];
    for (const row of rows) {
      if (!row.data) continue;
      try {
        const parsed = JSON.parse(row.data) as { address?: unknown };
        if (parsed.address === address) {
          since = Math.max(since, row.id);
          break;
        }
      } catch { /* ignore malformed metric data */ }
    }
    return since;
  }

  private episodeAttempts(address: string, category: "error" | "silent" | "quota"): number {
    const rows = this.episodeMetricRows(address, category === "quota" ? QUOTA_PAUSE_METRIC : STOPPED_RETRY_METRIC);
    if (category === "quota") return rows.length;
    let count = 0;
    for (const row of rows) {
      if (row.category === category) count++;
    }
    return count;
  }

  /** When the first event of this metric name happened since the human's last
   *  intervention, or null when there is none yet. */
  private episodeStartedAt(address: string, metric: string): number | null {
    const rows = this.episodeMetricRows(address, metric);
    return rows.length > 0 ? rows[0].ts : null;
  }

  private episodeMetricRows(address: string, metric: string): { ts: number; category: unknown }[] {
    const sinceId = this.lastResetMetricId(address);
    const rows = this.db
      .stmt("SELECT ts, data FROM metrics_events WHERE name = ? AND ref = ? AND id > ? ORDER BY id")
      .all(metric, address, sinceId) as { ts: number; data: string | null }[];
    return rows.map((row) => {
      if (!row.data) return { ts: row.ts, category: undefined };
      try {
        const parsed = JSON.parse(row.data) as { category?: unknown };
        return { ts: row.ts, category: parsed.category };
      } catch {
        return { ts: row.ts, category: undefined };
      }
    });
  }

  /** True when the terminal's latest question item was dismissed or archived without a reply,
   *  so a server restart does not re-surface a stop the human already acknowledged. */
  private hasDismissedQuestion(address: string): boolean {
    const existing = this.db.latestQuestionItemForTerminal(address);
    if (!existing) return false;
    if (existing.status === "open" || existing.status === "archived") return true;
    const replied = this.db
      .stmt("SELECT 1 FROM metrics_events WHERE name = 'item.replied' AND ref = ? LIMIT 1")
      .get(existing.id);
    return !replied;
  }

  /** True while the task is in flight on this session and no open item asks the human anything. */
  private awaitingNobody(address: string, taskId: string): boolean {
    const task = this.db.getTask(taskId);
    if (!task || task.status !== "dispatched" || task.terminal_address !== address) return false;
    return !this.db.hasOpenItemFor(address, taskId);
  }

  private async retryInitialFailure(address: string, taskId: string | null): Promise<boolean> {
    const task = taskId ? this.db.getTask(taskId) : null;
    if (this.archiving.has(address) || !task || task.status !== "dispatched" || task.terminal_address !== address ||
        Date.now() - task.updated_ms > 10 * 60_000 ||
        !this.backend.initialFailurePrompt || this.retrying.has(address) ||
        this.db.stmt("SELECT 1 FROM metrics_events WHERE name = ? AND ref = ? LIMIT 1").get("task.initial_retry", address)) return false;
    this.retrying.add(address);
    try {
      if (typeof this.backend.get === "function") {
        const live = await this.backend.get(address, { strict: true });
        if (live?.state === "finished") return false;
      }
      const prompt = await this.backend.initialFailurePrompt(address);
      const current = this.db.getTask(task.id);
      if (this.archiving.has(address) || !prompt || current?.status !== "dispatched" || current.terminal_address !== address) return false;
      // Claim before sending: an uncertain delivery must never trigger duplicates.
      this.db.recordMetric("task.initial_retry", address, { task_id: task.id });
      await this.backend.send(address, prompt);
      logTaskEvent(this.db, task.id, "prompt", "Initial prompt re-sent (the run failed to start)", promptData(prompt, { source: "retry", session: address }));
      return true;
    } finally {
      this.retrying.delete(address);
    }
  }

  private async ensureQuestionItem(e: WorkerEvent, taskId: string | null, stopped?: { title: string; body: string }): Promise<Item | null> {
    const existing = this.db.openQuestionItemForTerminal(e.address);
    if (existing) {
      const first = e.elicitations?.[0];
      if (first && existing.elicitation) {
        try {
          const old = JSON.parse(existing.elicitation) as { id?: string };
          if (old.id === first.id) {
            const elicitation = JSON.stringify({ id: first.id, kind: first.kind, field: first.field ?? null, ...(first.questions ? { questions: first.questions } : {}), ...(first.persistPattern ? { persistPattern: first.persistPattern } : {}) });
            if (existing.elicitation !== elicitation) {
              this.db.updateItem(existing.id, { elicitation, ...(first.questions ? {
                title: first.prompt.split("\n")[0].slice(0, 120),
                options: first.choices.length ? JSON.stringify(first.choices.slice(0, 8)) : null,
                body: `${existing.body}\n\n---\n\n${first.questions.map((q) => [q.prompt, ...q.choices.map((c) => `- ${c}`)].join("\n")).join("\n\n")}`,
              } : {}) });
              this.hub.broadcast("item.updated", this.db.getItem(existing.id));
            }
          }
        } catch { /* Keep an unrecognized existing item intact. */ }
      }
      return existing;
    }

    const task = taskId ? this.db.getTask(taskId) : null;
    const elicitations: WorkerElicitation[] = e.elicitations ?? [];
    let title: string;
    let summary = "";
    let body: string;
    let options: string | null = null;
    let structured = 0;
    let elicitation: string | null = null;

    if (elicitations.length > 0) {
      structured = 1;
      const first = elicitations[0];
      title = first.prompt.split("\n")[0].slice(0, 120) || (task ? `${task.title} — needs you` : "Agent needs you");
      body = elicitations
        .map((el) => {
          const lines = [`**${el.kind}**: ${el.prompt}`];
          if (el.choices.length > 0) lines.push("", ...el.choices.map((c) => `- ${c}`));
          return lines.join("\n");
        })
        .join("\n\n---\n\n");
      if (first.choices.length > 0) options = JSON.stringify(first.choices.slice(0, 8));
      elicitation = JSON.stringify({ id: first.id, kind: first.kind, field: first.field ?? null, ...(first.questions ? { questions: first.questions } : {}), ...(first.persistPattern ? { persistPattern: first.persistPattern } : {}) });
    } else if (stopped) {
      ({ title, body } = stopped);
    } else {
      try {
        body = (await this.backend.read(e.address, TAIL_LINES)) || "(output unavailable)";
      } catch {
        body = "(output unavailable)";
      }
      title = task ? `${task.title} — needs you` : `Agent ${e.address} needs you`;
    }

    const previous = this.db.questionItemForTerminal(e.address) ?? (taskId ? this.db.openQuestionItemForTask(taskId) : null);
    if (previous) {
      const reopened = previous.status === "resolved";
      this.db.updateItem(previous.id, {
        status: "open", resolved_ms: null, snooze_until_ms: null, title, summary, body: `${previous.body}\n\n---\n\n${body}`,
        options, structured, elicitation, source_ref: e.address, task_id: taskId ?? previous.task_id,
        ...(reopened ? { created_ms: Date.now() } : {}),
      });
      const updated = this.db.getItem(previous.id)!;
      this.hub.broadcast("item.updated", updated);
      return updated;
    }

    const capture = elicitations.length > 0 ? "elicitation" : stopped ? "idle-fallback" : "blocked-fallback";
    const item: Item = {
      id: randomUUID(),
      kind: "question",
      status: "open",
      title,
      summary,
      body,
      context: "",
      options,
      ready: 1,
      source_ref: e.address,
      task_id: taskId,
      structured,
      elicitation,
      created_ms: Date.now(),
      updated_ms: Date.now(),
      resolved_ms: null,
      snooze_until_ms: null,
    };
    this.db.insertItem(item);
    this.db.recordMetric("item.created", item.id, {
      kind: "question",
      capture,
      task_id: taskId,
    });
    if (taskId) {
      logTaskEvent(this.db, taskId, "question", `Agent asked: ${oneLine(title, 110)}`, {
        item_id: item.id,
        capture,
      });
    }
    this.hub.broadcast("item.created", item);
    return item;
  }

  /** Leaving blocked closes the capture that caused it, not a question the
   *  agent reported after the block began. A report reuses the same item and
   *  clears its elicitation, so that is the distinction that survives.
   *  A fallback capture has no elicitation and is still structured=0. */
  private resolveCapturedBlockedQuestion(address: string): void {
    const item = this.db.openQuestionItemForTerminal(address);
    if (item && (!item.elicitation && item.structured === 1)) return;
    this.resolveOpenQuestion(address, "auto");
  }

  resolveOpenQuestion(address: string, how: "auto" | "manual"): void {
    this.resolveOpenQuestions({ address }, how);
  }

  private resolveOpenQuestions(opts: { address?: string | null; taskId?: string | null }, how: "auto" | "manual"): void {
    const now = Date.now();
    for (const item of this.db.openQuestionItemsFor(opts)) {
      this.db.updateItem(item.id, { status: "resolved", resolved_ms: now, snooze_until_ms: null, decision: null, next_step: null });
      this.db.recordMetric("item.resolved", item.id, { how });
      this.hub.broadcast("item.updated", this.db.getItem(item.id));
    }
  }

  private async onFinished(e: WorkerEvent): Promise<void> {
    const isChild = await this.maybeRecordPrePrReview(e);
    const tracked = this.db.getTerminal(e.address);
    if (isChild && !tracked) return;
    this.cancelPendingRetry(e.address);
    this.retrySentAt.delete(e.address);
    this.unreadStops.delete(e.address);
    const taskId = e.task_id ?? tracked?.task_id ?? null;
    if (tracked) {
      this.db.upsertTerminal({
        ...tracked,
        last_status: e.exit_code && e.exit_code !== 0 ? "error" : "done",
        updated_ms: Date.now(),
      });
    }
    const task = taskId ? this.db.getTask(taskId) : null;
    this.resolveOpenQuestions({
      address: e.address,
      taskId: task && task.terminal_address === e.address ? task.id : null,
    }, "auto");
    if (taskId) {
      // The session is gone: whatever it was handling is the human's again.
      clearItemHandling(this.db, this.hub, taskId);
      if (task && (task.status === "dispatched" || task.status === "open")) {
        this.db.recordMetric("task.finished", task.id, { exit_code: e.exit_code ?? null });
        // A task with a PR of its own stays in its status while the PR is
        // open (ADR 0022): look the PR up before deciding.
        const pr = isPrSyncedTask(task) && (task.pr_url || task.branch)
          ? await syncTaskPr(this.db, this.hub, task, this.prSyncOptions()).catch(() => null)
          : null;
        const current = this.db.getTask(task.id);
        const held = pr?.state === "OPEN" && (current?.status === "dispatched" || current?.status === "open");
        if (current && (current.status === "dispatched" || current.status === "open") && !held) {
          this.db.updateTask(task.id, {
            status: "done",
            ...(current.stage ? { stage: "done" as const } : {}),
            exit_code: e.exit_code ?? null,
            ...(pr?.state === "CLOSED" ? { outcome: "closed" as const } : doneReported(current) && !pr ? { outcome: "reported" as const } : {}),
          });
        } else if (current && held) {
          this.db.updateTask(task.id, { exit_code: e.exit_code ?? null });
        }
        logTaskEvent(this.db, task.id, "session", held ? "Agent session finished — task stays open until its PR merges or closes" : "Agent session finished", {
          exit_code: e.exit_code ?? null,
          session: e.address,
          ...(held ? { pr: pr?.url } : {}),
        });
        const updatedTask = this.db.getTask(task.id);
        this.hub.broadcast("task.updated", updatedTask);
        if (!held) syncMultiRepoParent(this.db, this.hub, updatedTask);
        // Release the worktree only after the PR lookup had a chance to
        // attach an open PR item to the task.
        void cleanupFinishedTask(this.db, this.backend, task.id, { hub: this.hub, reason: "session-finished" });
      }
    }
  }

  /** Called from POST /api/reports: a structured report from an agent.
   *  kind "question" -> question item; kind "done"/"pr" -> pr item + task
   *  completion (with its handoff document stored for follow-up sessions). */
  async createStructuredQuestion(opts: {
    kind?: string;
    taskId?: string | null;
    terminal?: string | null;
    title: string;
    body: string;
    options?: string[];
    checklistStatus?: ChecklistStatusItem[] | null;
  }): Promise<Item> {
    const isDone = opts.kind === "done" || opts.kind === "pr";
    const taskId = opts.taskId ?? null;
    // A task without a PR of its own reports into the inbox as information.
    const taskKind = taskId ? this.db.getTask(taskId)?.kind : undefined;
    const noPr = taskKind === "review" || taskKind === "spec" || taskKind === "analysis" || taskKind === "ops" || taskKind === "grill" || (taskKind === "grill-docs" && !/\bPR:\s*https?:\/\/[^\s)]+\/(?:pull|merge_requests)\/\d+/i.test(opts.body));
    // A `pr` report that names no PR (analysis, no code) is information, not
    // a PR to gate: unless the task already knows its PR.
    const prWithoutUrl = opts.kind === "pr" && !ANY_PR_URL.test(opts.body) && !(taskId && this.db.getTask(taskId)?.pr_url);
    const itemKind: Item["kind"] = isDone ? (noPr || prWithoutUrl ? "digest" : "pr") : "question";
    if (taskId && itemKind !== "pr") this.linkReportedPr(taskId, opts.body);
    const address =
      opts.terminal ??
      (taskId ? this.db.getTask(taskId)?.terminal_address ?? null : null);
    if (address) {
      this.cancelPendingRetry(address);
      this.retrySentAt.delete(address);
    }
    // A real report means any parked wait is over.
    this.resolveWaitItems({ address, taskId });
    let context = "";
    if (address) {
      try {
        context = (await this.backend.read(address, 60)) ?? "";
      } catch {
        context = "";
      }
    }
    const optionsJson = opts.options?.length ? JSON.stringify(opts.options) : null;
    const checklistJson = opts.checklistStatus?.length ? JSON.stringify(opts.checklistStatus) : null;

    // Completion: the task is done, and its handoff document lives on for any
    // fresh session that continues the work (PR loop).
    if (isDone && taskId) {
      const task = this.db.getTask(taskId);
      if (task) {
        const handoff = /##\s*handoff/i.test(opts.body)
          ? opts.body.split(/##\s*handoff/i).slice(1).join("## Handoff").trim()
          : opts.body.trim();
        // A task with a PR of its own stays in its status until the PR merges
        // or closes; the PR sync below settles it (ADR 0022). A merged PR
        // already archived the task: keep it archived.
        const hold = itemKind === "pr" && task.status !== "done" && task.status !== "archived";
        this.db.updateTask(task.id, task.status === "archived" || hold
          ? { handoff }
          : { status: "done", handoff, ...(task.stage ? { stage: "done" as const } : {}), ...(task.status === "done" ? {} : { outcome: "reported" as const }) });
        if (hold) noteDoneReport(this.db, task.id);
        // What the report claims stays on record so the PR sync can test it
        // against the checks and changed paths (claim-check.ts).
        noteClaims(this.db, task.id, claimsInReport(opts.body));
        reviewReportedDone(this.db, this.hub, task.id);
        this.resolveOpenQuestions({
          taskId: task.id,
          address: address && address === task.terminal_address ? address : null,
        }, "auto");
        logTaskEvent(this.db, task.id, "session", `Agent reported done: ${oneLine(opts.title, 100)}`, {
          report: opts.kind ?? "done",
          item_kind: itemKind,
          ...(hold ? { held: "until the PR merges or closes" } : {}),
        });
        const updatedTask = this.db.getTask(task.id);
        this.hub.broadcast("task.updated", updatedTask);
        if (!hold) syncMultiRepoParent(this.db, this.hub, updatedTask);
      }
    }

    // A structured question supersedes any pending capture for this terminal
    // or open question for this task — the agent's own framing is authoritative.
    if (itemKind === "question") {
      const existing = (address ? this.db.questionItemForTerminal(address) : null)
        ?? (taskId ? this.db.openQuestionItemForTask(taskId) : null);
      if (existing) {
        const reopened = existing.status === "resolved";
        this.db.updateItem(existing.id, {
          title: opts.title,
          summary: opts.body,
          body: reopened ? `${existing.body}\n\n---\n\n${opts.body}` : opts.body,
          status: "open",
          resolved_ms: null,
          snooze_until_ms: null,
          elicitation: null,
          context: context || existing.body,
          options: optionsJson,
          ...(checklistJson !== null ? { checklist_status: checklistJson } : {}),
          source_ref: address ?? existing.source_ref,
          task_id: taskId ?? existing.task_id,
          structured: 1,
          ...(reopened ? { created_ms: Date.now() } : {}),
        });
        this.db.recordMetric("item.structured_report", existing.id, { task_id: taskId });
        const updated = this.db.getItem(existing.id);
        this.hub.broadcast("item.updated", updated);
        return updated!;
      }
    }
    // Completion: one open digest per task while unacknowledged.
    if (itemKind === "digest" && taskId) {
      const existing = this.db.findOpenItemForTask(taskId, "digest");
      if (existing) {
        this.db.updateItem(existing.id, {
          title: opts.title,
          summary: opts.body,
          body: opts.body,
          context: context || existing.context,
          options: optionsJson,
          ...(checklistJson !== null ? { checklist_status: checklistJson } : {}),
          source_ref: address ?? existing.source_ref,
          structured: 1,
        });
        this.db.recordMetric("item.structured_report", existing.id, { task_id: taskId, kind: "digest" });
        const updated = this.db.getItem(existing.id)!;
        this.hub.broadcast("item.updated", updated);
        if (isDone) void cleanupFinishedTask(this.db, this.backend, taskId, { hub: this.hub, reason: "done-report" });
        return updated;
      }
    }
    // Completion: one PR item per task. Reuse the one the periodic sync may
    // have created; stay unready until syncTaskPr verifies the gate.
    if (itemKind === "pr" && taskId) {
      const existing = this.db.findPrItemForTask(taskId);
      if (existing) {
        this.db.updateItem(existing.id, {
          title: opts.title,
          summary: "checking the PR",
          body: opts.body,
          context: context || existing.context,
          source_ref: address ?? existing.source_ref,
          ready: 0,
          handling: 0,
          status: "open",
          resolved_ms: null,
        });
        this.db.recordMetric("item.structured_report", existing.id, { task_id: taskId, kind: "pr" });
        const updated = this.db.getItem(existing.id)!;
        this.hub.broadcast("item.updated", updated);
        this.syncPrSoon(taskId);
        return updated;
      }
    }
    const item: Item = {
      id: randomUUID(),
      kind: itemKind,
      status: "open",
      title: opts.title,
      summary: itemKind === "pr" ? "checking the PR" : opts.body,
      body: opts.body,
      context,
      options: optionsJson,
      ready: itemKind === "pr" ? 0 : 1,
      handling: 0,
      source_ref: address,
      task_id: taskId,
      structured: 1,
      created_ms: Date.now(),
      updated_ms: Date.now(),
      resolved_ms: null,
      snooze_until_ms: null,
      ...(checklistJson !== null ? { checklist_status: checklistJson } : {}),
    };
    this.db.insertItem(item);
    this.db.recordMetric("item.created", item.id, { kind: itemKind, capture: "structured", task_id: taskId });
    this.hub.broadcast("item.created", item);
    if (itemKind === "pr" && taskId) this.syncPrSoon(taskId);
    if (isDone && taskId) void cleanupFinishedTask(this.db, this.backend, taskId, { hub: this.hub, reason: "done-report" });
    return item;
  }

  /** Called from POST /api/reports with kind "wait": an agent parks work that
   *  depends on something external (a deploy, CI, a vendor) instead of idling or
   *  polling. One open wait item per session/task is kept and refreshed, and the
   *  task carries the same reminder so the Tasks page shows it. */
  async createStructuredWait(opts: {
    taskId?: string | null;
    terminal?: string | null;
    title: string;
    body: string;
    untilMs: number;
    note?: string;
  }): Promise<Item> {
    const taskId = opts.taskId ?? null;
    const address =
      opts.terminal ??
      (taskId ? this.db.getTask(taskId)?.terminal_address ?? null : null);
    if (address) {
      this.cancelPendingRetry(address);
      this.retrySentAt.delete(address);
    }
    const note = opts.note?.trim() ? opts.note.trim().slice(0, 500) : null;
    const now = Date.now();
    const existing = this.db.openWaitItemFor({ address, taskId });
    if (existing) {
      this.db.updateItem(existing.id, {
        title: opts.title,
        summary: opts.body,
        body: opts.body,
        status: "open",
        resolved_ms: null,
        snooze_until_ms: null,
        reminder_until_ms: opts.untilMs,
        reminder_note: note,
        reminder_count: (existing.reminder_count ?? 0) + 1,
        source_ref: address ?? existing.source_ref,
        task_id: taskId ?? existing.task_id,
        structured: 1,
      });
      this.db.recordMetric("item.reminded", existing.id, { until_ms: opts.untilMs, source: "agent" });
      const updated = this.db.getItem(existing.id)!;
      this.hub.broadcast("item.updated", updated);
      this.parkTask(taskId, opts.untilMs, note);
      return updated;
    }
    const item: Item = {
      id: randomUUID(),
      kind: "wait",
      status: "open",
      title: opts.title,
      summary: opts.body,
      body: opts.body,
      context: "",
      options: null,
      ready: 1,
      handling: 0,
      source_ref: address,
      task_id: taskId,
      structured: 1,
      created_ms: now,
      updated_ms: now,
      resolved_ms: null,
      snooze_until_ms: null,
      reminder_until_ms: opts.untilMs,
      reminder_note: note,
      reminder_count: 1,
    };
    this.db.insertItem(item);
    this.db.recordMetric("item.created", item.id, { kind: "wait", capture: "structured", task_id: taskId });
    this.db.recordMetric("item.reminded", item.id, { until_ms: opts.untilMs, source: "agent" });
    this.hub.broadcast("item.created", item);
    this.parkTask(taskId, opts.untilMs, note);
    return item;
  }

  /** Put the same wake-up on the task behind the wait, and record it in its history. */
  private parkTask(taskId: string | null, untilMs: number, note: string | null): void {
    if (!taskId || !this.db.getTask(taskId)) return;
    this.db.remindTask(taskId, untilMs, note);
    this.db.recordMetric("task.reminded", taskId, { until_ms: untilMs, source: "agent" });
    logTaskEvent(this.db, taskId, "session", `Agent parked until ${new Date(untilMs).toISOString()}${note ? `: ${oneLine(note, 100)}` : ""}`);
    this.hub.broadcast("task.updated", this.db.getTask(taskId));
  }

  /** A structured report ended any parked wait: close its item and clear the
   *  task reminder the agent set. */
  private resolveWaitItems(opts: { address?: string | null; taskId?: string | null }): void {
    const existing = this.db.openWaitItemFor(opts);
    if (!existing) return;
    this.db.updateItem(existing.id, { status: "resolved", resolved_ms: Date.now(), reminder_until_ms: null, reminder_note: null });
    if (existing.task_id) {
      this.db.remindTask(existing.task_id, null, null);
      this.hub.broadcast("task.updated", this.db.getTask(existing.task_id));
    }
    this.hub.broadcast("item.updated", this.db.getItem(existing.id));
  }

  /** Called from POST /api/reports with kind "plan": a spec task's contract and
   *  proposed sub-tasks (already validated). Appends an immutable revision row,
   *  keeps `tasks.spec` synced to the latest revision, and creates or refreshes
   *  the single open plan item with `handling = 0`. */
  async createPlan(taskId: string, title: string, spec: TaskSpec): Promise<Item> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error("task not found");
    if (task.terminal_address) {
      this.cancelPendingRetry(task.terminal_address);
      this.retrySentAt.delete(task.terminal_address);
    }
    const prevSpec = readSpec(task);
    if (prevSpec?.children?.length || prevSpec?.approved_at_ms) {
      throw new PlanConflictError("this plan was already approved", {
        currentRevisionId: prevSpec.revision_id ?? null,
        currentVersion: prevSpec.version ?? null,
      });
    }
    const latest = this.db.getLatestPlanRevision(taskId);
    const version = (latest?.version ?? prevSpec?.version ?? 0) + 1;
    const revisionId = randomUUID();
    const now = Date.now();
    const body = planMarkdown(spec);
    this.db.insertPlanRevision({
      id: revisionId,
      task_id: taskId,
      version,
      title,
      human_plan: spec.human_plan ?? "",
      agent_plan: spec.agent_plan ?? [],
      contract: spec.contract,
      subtasks: spec.subtasks,
      markdown: body,
      created_ms: now,
    });
    const storedSpec: TaskSpec = {
      ...(spec.human_plan ? { human_plan: spec.human_plan } : {}),
      ...(spec.agent_plan?.length ? { agent_plan: spec.agent_plan } : {}),
      contract: spec.contract,
      subtasks: spec.subtasks,
      revision_id: revisionId,
      version,
    };
    this.db.updateTask(taskId, { spec: JSON.stringify(storedSpec), stage: "awaiting_approval" });
    const detail = spec.subtasks.length > 0
      ? `Agent proposed plan v${version}: ${spec.subtasks.length} sub-tasks`
      : `Agent proposed plan v${version}${spec.agent_plan?.length ? `: ${spec.agent_plan.length} steps` : ""}`;
    logTaskEvent(this.db, taskId, "session", detail, {
      revision_id: revisionId,
      version,
      repos: spec.subtasks.map((s) => s.repo),
    });
    const updatedTask = this.db.getTask(taskId);
    if (updatedTask) this.hub.broadcast("task.updated", updatedTask);
    const existing = this.db.findOpenItemForTask(taskId, "plan");
    if (existing) {
      this.db.updateItem(existing.id, {
        title,
        summary: body,
        body,
        handling: 0,
        snooze_until_ms: null,
        source_ref: existing.source_ref ?? task.terminal_address,
        updated_ms: now,
      });
      const updated = this.db.getItem(existing.id)!;
      this.hub.broadcast("item.updated", updated);
      return updated;
    }
    const item: Item = {
      id: randomUUID(),
      kind: "plan",
      status: "open",
      title,
      summary: body,
      body,
      context: "",
      options: null,
      ready: 1,
      handling: 0,
      source_ref: task.terminal_address,
      task_id: taskId,
      structured: 1,
      created_ms: now,
      updated_ms: now,
      resolved_ms: null,
      snooze_until_ms: null,
    };
    this.db.insertItem(item);
    this.db.recordMetric("item.created", item.id, { kind: "plan", capture: "structured", task_id: taskId });
    this.hub.broadcast("item.created", item);
    return item;
  }

  /** Called from POST /api/reports with kind "agreement": stores an immutable
   *  TaskAgreement snapshot, sets task.stage = "agreement", and opens/refreshes
   *  the single open agreement inbox item. */
  async createAgreement(
    taskId: string,
    opts: {
      headline: string;
      decisions: AgreementDecision[];
      out_of_scope: string;
      risks: string;
      recommended_next?: AgreementExit | null;
    },
  ): Promise<{ agreement: TaskAgreement; item: Item }> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error("task not found");
    if (task.terminal_address) {
      this.cancelPendingRetry(task.terminal_address);
      this.retrySentAt.delete(task.terminal_address);
    }
    this.resolveWaitItems({ address: task.terminal_address, taskId });
    const latest = this.db.getLatestTaskAgreement(taskId);
    const version = (latest?.version ?? 0) + 1;
    const now = Date.now();
    const agreement: TaskAgreement = {
      id: randomUUID(),
      task_id: taskId,
      version,
      headline: opts.headline,
      decisions: opts.decisions,
      out_of_scope: opts.out_of_scope,
      risks: opts.risks,
      recommended_next: opts.recommended_next ?? null,
      chosen_next: null,
      created_ms: now,
    };
    this.db.insertTaskAgreement(agreement);
    this.db.updateTask(taskId, { stage: "agreement" });
    logTaskEvent(this.db, taskId, "session", `Agent proposed Agreement v${version}: ${oneLine(opts.headline, 100)}`, {
      agreement_id: agreement.id,
      version,
      recommended_next: opts.recommended_next ?? null,
    });
    const updatedTask = this.db.getTask(taskId);
    if (updatedTask) this.hub.broadcast("task.updated", updatedTask);

    const decLines = opts.decisions.map((d) => `- **${d.domain}:** ${d.summary} (${d.decided_by})`);
    const body = [
      opts.headline,
      ...(decLines.length ? ["", "### Decisions", ...decLines] : []),
      ...(opts.out_of_scope.trim() ? ["", "### Out of scope", opts.out_of_scope.trim()] : []),
      ...(opts.risks.trim() ? ["", "### Risks", opts.risks.trim()] : []),
    ].join("\n");

    const existing = this.db.findOpenItemForTask(taskId, "agreement");
    if (existing) {
      this.db.updateItem(existing.id, {
        title: `Agreement: ${opts.headline}`,
        summary: opts.headline,
        body,
        handling: 0,
        snooze_until_ms: null,
        source_ref: existing.source_ref ?? task.terminal_address,
      });
      const updated = this.db.getItem(existing.id)!;
      this.hub.broadcast("item.updated", updated);
      return { agreement, item: updated };
    }
    const item: Item = {
      id: randomUUID(),
      kind: "agreement",
      status: "open",
      title: `Agreement: ${opts.headline}`,
      summary: opts.headline,
      body,
      context: "",
      options: null,
      ready: 1,
      handling: 0,
      source_ref: task.terminal_address,
      task_id: taskId,
      structured: 1,
      created_ms: now,
      updated_ms: now,
      resolved_ms: null,
      snooze_until_ms: null,
    };
    this.db.insertItem(item);
    this.db.recordMetric("item.created", item.id, { kind: "agreement", task_id: taskId });
    this.hub.broadcast("item.created", item);
    return { agreement, item };
  }

  /** A digest or question that mentions a PR/MR of the task's own repo links
   *  it to the task, when the task has none (an interview that opened a PR).
   *  Only for kinds the PR loop never follows: a code task finds its PR through
   *  its branch, and a PR it merely cites must not become the PR it delivers. */
  private linkReportedPr(taskId: string, body: string): void {
    const task = this.db.getTask(taskId);
    if (!task || task.pr_url || !task.repo_path || !LINKABLE_KINDS.has(task.kind ?? "code")) return;
    const url = pullUrlForRemotes(body, gitRemoteUrls(task.repo_path));
    if (!url) return;
    this.db.updateTask(task.id, { pr_url: url });
    this.db.recordMetric("task.pr_found", task.id, { url, how: "report" });
    this.hub.broadcast("task.updated", this.db.getTask(task.id));
  }

  /** Verify the PR gate right after a completion report (best effort). An
   *  open PR keeps the task in its status; a merged or closed one completes it
   *  in the sync; no PR at all completes it as reported. */
  private syncPrSoon(taskId: string): void {
    const task = this.db.getTask(taskId);
    if (!task) return;
    void syncTaskPr(this.db, this.hub, task, this.prSyncOptions())
      .catch(() => null)
      .then((pr) => {
        if (!pr) this.completeReported(taskId);
      })
      .finally(() => void cleanupFinishedTask(this.db, this.backend, taskId, { hub: this.hub, reason: "done-report" }));
  }

  /** A held done report whose task has no PR to wait for. */
  private completeReported(taskId: string): void {
    try {
      const task = this.db.getTask(taskId);
      if (!task) return;
      if (doneReported(task)) {
        completeTask(this.db, this.hub, taskId, "reported", "done-report", "No PR found for the done report — task done");
      }
      this.settleUnmatchedPrItem(task);
    } catch {
      /* best effort (e.g. shutting down): the session's end completes it */
    }
  }

  /** When no PR exists for a done report, convert the "checking the PR"
   *  placeholder into a ready digest so it does not stay stuck unready. */
  private settleUnmatchedPrItem(task: Task): void {
    if (task.pr_url) return;
    const item = this.db.findPrItemForTask(task.id);
    if (!item || item.status !== "open" || item.ready !== 0 || item.summary !== "checking the PR") return;
    const now = Date.now();
    for (const oldDigest of this.db.listOpenItemsForTask(task.id, "digest")) {
      this.db.updateItem(oldDigest.id, { status: "resolved", resolved_ms: now });
      const updatedDigest = this.db.getItem(oldDigest.id);
      if (updatedDigest) this.hub.broadcast("item.updated", updatedDigest);
    }
    this.db.updateItem(item.id, { kind: "digest", summary: item.body, ready: 1, handling: 0 });
    const settled = this.db.getItem(item.id);
    if (settled) this.hub.broadcast("item.updated", settled);
  }
}

/** Move any snoozed open items for a task or session into "In progress" once
 *  the session is acting again: PR items enter the agent-handling phase, and
 *  other items resolve (reopening a done task so it surfaces under In progress). */
export function resumeSnoozedItems(
  db: Db,
  hub: Hub,
  target: { taskId?: string | null; address?: string | null },
  now = Date.now(),
): Item[] {
  const { taskId = null, address = null } = target;
  if (!taskId && !address) return [];
  const snoozed = db.listSnoozedOpenItemsFor({ taskId, address, now });
  if (snoozed.length === 0) return [];
  const updated: Item[] = [];
  let reopenTaskId: string | null = null;
  const clearedTaskIds = new Set<string>();
  for (const item of snoozed) {
    if (item.kind === "pr") {
      db.updateItem(item.id, { handling: 1, snooze_until_ms: null, reminder_until_ms: null, reminder_note: null });
    } else {
      db.updateItem(item.id, { status: "resolved", resolved_ms: now, snooze_until_ms: null, reminder_until_ms: null, reminder_note: null });
      if (item.kind === "wait" && item.task_id) {
        db.remindTask(item.task_id, null, null);
        clearedTaskIds.add(item.task_id);
      }
    }
    if (item.task_id) reopenTaskId ??= item.task_id;
    const next = db.getItem(item.id);
    if (next) {
      hub.broadcast("item.updated", next);
      updated.push(next);
    }
  }
  const taskToReopen = reopenTaskId ? db.getTask(reopenTaskId) : null;
  if (taskToReopen && taskToReopen.status === "done") {
    db.updateTask(taskToReopen.id, { status: "dispatched" });
    hub.broadcast("task.updated", db.getTask(taskToReopen.id));
    clearedTaskIds.delete(taskToReopen.id);
  }
  for (const tid of clearedTaskIds) {
    hub.broadcast("task.updated", db.getTask(tid));
  }
  return updated;
}
