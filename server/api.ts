import { favoriteForPath, isContext, parseFavorites } from "./favorites.ts";
import { delegateConflict, parseReviewers, reviewerBySummary, type Reviewer } from "./reviewers.ts";
import { errors } from "./errors.ts";
// HTTP API + static hosting. Token auth middleware (token-ready for LAN/team),
// SSE hub for live inbox updates.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import type { ModelAvailability, WorkerBackend, WorkerQuestion } from "./worker.ts";
import { resumeSnoozedItems, type CaptureEngine, type Hub } from "./capture.ts";
import { setItemHandling } from "./pr.ts";
import type { JiraClient, JiraIssue } from "./jira.ts";
import { syncJiraStage } from "./jira-status.ts";
import { syncEpic } from "./epic.ts";
import { EpicAgentRunner } from "./epic-agent.ts";
import { epicIdFromEscalationRef } from "../shared/epic-agent.ts";
import { applyEpicFavoriteToOpenTasks, createEpicAgentTask, createEpicRequestTask, createTaskFromEpicTicket, EpicRequestError, resolveAgentRepoPath, resolveEpicFavorite, resolveEpicLaunchOptions, resolveTaskPatch, saveEpicRequestSettings, type EpicAgentTaskInput, type EpicRequestSettings } from "./epic-request.ts";
import { orchestrationPrompt } from "./epic-orchestration.ts";
import { archiveEpicLaunchItems, epicSummary, epicViews, stackEpicTaskOnPrerequisite } from "./epic-graph.ts";
import { applyAmendment, impactedTaskIds, proposeAmendments, rejectAmendment, reviseDesign } from "./epic-design.ts";
import { BlockConflict } from "./jira-blocks.ts";
import { summarizeText, llmComplete } from "./llm.ts";
import { ensureTaskTitle, type TitleCompleter } from "./task-title.ts";
import { AnalysisAgent } from "./analysis-agent.ts";
import { ImprovementAnalysis } from "./improvement.ts";
import { DEFAULT_METRIC_DAYS, DEFAULT_WAIT_DAYS, STOPPED_RETRY_PIVOT_MS, prWaitSplit, stoppedRunRate } from "./improvement-metrics.ts";
import { SkillsAnalysis } from "./skills-analysis.ts";
import { skillsEvidenceSource } from "./skills-evidence.ts";
import { KPI_IDS } from "../shared/kpis.ts";
import { KpiMonitor, parseOneTimeInstruction } from "./kpi.ts";
import { ArtifactRequestError, artifactFavorite, kpiArtifactPrompt, parseArtifactRequest } from "./kpi-artifact.ts";
import { isInterval } from "./analysis-schedule.ts";
import { DATA_NOT_INSTRUCTIONS, dispatchTask, startBuildingSession, startPlanningSession } from "./dispatch.ts";
import { checkAttachments, MAX_TASK_BODY_BYTES } from "./attachments.ts";
import { MarkdownFileError, readMarkdownFile } from "./markdown-file.ts";
import { logTaskEvent, oneLine, promptData } from "./task-events.ts";
import { addRepo, gitRemoteUrls, gitToplevel, importFingerprint, importPreview, jiraKeyPrefix, scanWorkspaceRepos } from "./repos.ts";
import { matchRepoForPull } from "./repo-match.ts";
import { startSyncAllPrs, syncTaskPr, type PrDelivery } from "./pr.ts";
import { cachedPulls, platformRateLimits, refreshPulls } from "./pulls.ts";
import type { AgreementDecision, AgreementExit, EpicLink, EpicTicket, InterviewSettings, Item, Repo, Task, TaskAgreement, TaskWorkflow, WorkflowPreset, WorkspaceMode } from "./types.ts";
import { PR_URL_RE, taskLabel } from "./types.ts";
import { buildChildSummary, defaultInterviewSettings, detectWorkspace, effectiveStage, effectiveWorkspaceMode, normalizeChallengeDepth, parseChecklistStatus, parseInterviewSettings, readWorkflow, resolveChallengeDepth, syncMultiRepoParent, validatePresetForWorkspace } from "./workflow.ts";
import { PlanConflictError, PlanDeliveryError, PlanError, approvePlan, isDirectory, isPlanningCapable, listTaskPlanRevisions, requestPlanChanges, validateAgentPlan, validatePlanReviewInput, validateSubtasks } from "./multi-repo.ts";
import { DEFAULT_PRICES, USAGE_RANGES, UsageScanner, attachQuotaPredictions, buildReport, claudeQuota, codexQuota, defaultSources, GoQuotaCache, usageSince, type AgentQuota, type UsageRange } from "./usage.ts";
import { DEFAULT_MAX_CONCURRENT_TASKS, epicCapMessage, epicConcurrency } from "./epic-cap.ts";
import { epicUsageRows } from "./epic-usage.ts";
import { GoogleQuotaCache } from "./google-quota.ts";
import { SHIPPED_CATALOG, mergeCatalog, parseCatalog } from "./model-catalog.ts";
import { PrAdditionsCache } from "./usage-pr.ts";
import { withDeadline } from "./deadline.ts";
import { cacheControlFor, etagFor, isFresh } from "./static-cache.ts";
import { SessionFacts } from "./session-facts.ts";
import type { SessionFact } from "./session-facts.ts";
import { SessionCleanupRunner } from "./session-cleanup.ts";
import { handleMcp, instructTask, InstructError } from "./agent-control.ts";
import { cleanupFinishedTask } from "./worktree-cleanup.ts";
import { reviewQuestionClosed, reviewReplied } from "./review-outcome.ts";
import { findRepeatOf, findRetryOf, RETRY_WINDOW_MS } from "./repeat.ts";
import { defaultMergeTitle, mergePrompt, mergeSources, mergedIntoMessage, MergeError } from "./task-merge.ts";
import { forkTask, ForkError, tangentTask } from "./task-fork.ts";
import { BenchmarkRunner } from "./benchmark.ts";
import { leaderboardToMarkdown } from "./benchmark-scoring.ts";
import { snapshotTaskForBenchmark } from "./benchmark-snapshot.ts";
import type { BenchmarkCandidateConf, BenchmarkJudgeConf, BenchmarkTask } from "./types.ts";

/** The skills prompt carries more evidence than a summary: allow a longer assistant call. */
export const SKILLS_ANALYSIS_TIMEOUT_MS = 300_000;

/** History suffix naming the task a new task retries or probably repeats. */
function repeatNote(db: Db, repeatOf: string | null | undefined, retryOf: string | null | undefined = null): string {
  const retried = retryOf ? db.getTask(retryOf) : null;
  const done = repeatOf ? db.getTask(repeatOf) : null;
  const notes = [
    retried ? `retry of "${taskLabel(retried)}", ${retried.status === "archived" ? "archived" : "failed"}` : null,
    done ? `probable repeat of "${taskLabel(done)}"` : null,
  ].filter(Boolean);
  return notes.length ? ` (${notes.join("; ")})` : "";
}

const REMINDER_MAX_AHEAD_MS = 5 * 365 * 86_400_000;

/** A reminder time from epoch milliseconds or an ISO timestamp, or null when
 *  it is malformed, in the past, or absurdly far ahead. */
function reminderTime(value: unknown): number | null {
  const ms = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Date.parse(value)
      : Number.NaN;
  const now = Date.now();
  return Number.isSafeInteger(ms) && ms > now && ms <= now + REMINDER_MAX_AHEAD_MS ? ms : null;
}

function reminderNote(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 500) : null;
}

export interface AppState {
  db: Db;
  cfg: Config;
  backend: WorkerBackend;
  capture: CaptureEngine;
  jira: JiraClient;
  hub: Hub & { clients: Set<ServerResponse> };
  /** Agent usage scanner (Claude/Codex logs); created on first use when absent. */
  improvement?: ImprovementAnalysis;
  /** Skills analysis (installed skills vs. session use); created on first use when absent. */
  skills?: SkillsAnalysis;
  engineeringSkills?: ImprovementAnalysis;
  kpis?: KpiMonitor;
  epicAgents?: EpicAgentRunner;
  usage?: UsageScanner;
  /** Cached OpenCode Go quota snapshot (external HTTPS call, polled by the UI). */
  goQuota?: GoQuotaCache;
  /** Cached Google quota snapshot (Antigravity local language server, polled by the UI). */
  googleQuota?: GoogleQuotaCache;
  /** Model/reasoning per task session: finished sessions are read once. */
  sessionFacts?: SessionFacts;
  sessionCleanup?: SessionCleanupRunner;
  prAdditions?: PrAdditionsCache;
  benchmarks?: BenchmarkRunner;
  /** Names untitled tasks (see titleCompleter); null disables it. */
  titleAssistant?: TitleCompleter | null;
}

/** The assistant call that names untitled tasks: injected in tests, null to
 *  disable, else the configured assistant command when there is one. */
function titleCompleter(state: AppState): TitleCompleter | null {
  if (state.titleAssistant !== undefined) return state.titleAssistant;
  return state.cfg.assistant?.[0] ? (prompt) => llmComplete(state.cfg, prompt, 60_000) : null;
}

/** A Jira issue as the import would create it, plus the fingerprint of those fields. */
function jiraImportCandidate(state: AppState, issue: JiraIssue) {
  const f = state.jira.issueToTaskFields(issue);
  const preview = importPreview(state.db, f.jira_key);
  return { ...f, ...preview, fingerprint: importFingerprint({ ...f, repo_path: preview.repo_path }) };
}

/** Model/reasoning of the tasks' sessions. The backend's `finished` sessions
 *  are read once and kept, everything else through one shared pass per burst of
 *  requests (see session-facts.ts) — the enricher is lazily created so a state
 *  built without a worker backend keeps answering. */
async function taskSessionFacts(state: AppState, tasks: Task[]): Promise<Map<string, SessionFact>> {
  if (!tasks.some((task) => task.terminal_address) || typeof state.backend?.get !== "function") return new Map();
  try {
    return await (state.sessionFacts ??= new SessionFacts(state.backend)).forTasks(tasks);
  } catch {
    return new Map();
  }
}

async function sessionFactsFor(state: AppState, addresses: string[]): Promise<Map<string, SessionFact>> {
  if (addresses.length === 0 || typeof state.backend?.get !== "function") return new Map();
  try {
    return await (state.sessionFacts ??= new SessionFacts(state.backend)).forAddresses(addresses);
  } catch {
    return new Map();
  }
}

/** True only when the backend says the session does not exist. A backend that
 *  cannot look one up, or a failed lookup, keeps the link: a broken omnigent
 *  must not turn into "this session is gone". */
async function sessionGone(backend: WorkerBackend, address: string): Promise<boolean> {
  if (typeof backend.get !== "function") return false;
  try {
    return (await backend.get(address, { strict: true })) === null;
  } catch {
    return false;
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse, ctx: { body: unknown; params: Record<string, string>; url: URL }) => void | Promise<void>;

function json(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data ?? null);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(body);
}

const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;

function readBody(req: IncomingMessage, limit = DEFAULT_BODY_LIMIT): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function tokenOf(req: IncomingMessage, url: URL): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const q = url.searchParams.get("token");
  if (q) return q;
  const cookie = req.headers.cookie ?? "";
  const m = cookie.match(/corral_token=([^;]+)/);
  return m ? m[1] : null;
}

interface ItemElicitation {
  id: string;
  kind: string;
  field?: string | null;
  persistPattern?: string;
  questions?: WorkerQuestion[];
}

function parseElicitation(raw: string | null | undefined): ItemElicitation | null {
  if (!raw) return null;
  try {
    const e = JSON.parse(raw) as ItemElicitation;
    return e?.id ? e : null;
  } catch {
    return null;
  }
}

/** Map an inbox reply onto an elicitation verdict. Free text that is not a
 *  plain yes/no on a binary ask declines it and is forwarded as a message. */
export function elicitationVerdict(
  e: ItemElicitation,
  text: string,
): { action: "accept" | "decline"; content?: Record<string, unknown>; forward: boolean } {
  const t = text.trim().toLowerCase();
  if (e.field && e.kind !== "permission") return { action: "accept", content: { [e.field]: text.trim() }, forward: false };
  if (/^(y|yes|ok|allow|approve|accept|accepted)\b/.test(t)) return { action: "accept", forward: false };
  if (/^(n|no|deny|decline|reject|refuse)\b/.test(t)) return { action: "decline", forward: false };
  return { action: "decline", forward: true };
}

export function permissionVerdict(e: ItemElicitation, choice: string): { action: "accept" | "decline"; meta?: Record<string, unknown> } | null {
  if (e.kind !== "permission") return null;
  if (choice === "approve") return { action: "accept" };
  if (choice === "reject") return { action: "decline" };
  if (e.persistPattern && (choice === "session" || choice === "always")) {
    return { action: "accept", meta: { persist: choice } };
  }
  return null;
}

/** Reads a page load depends on (sessions, tasks, harnesses) get a bounded
 *  wait: an unreachable worker backend must not hang the request. */
const BACKEND_LIST_MS = 4000;
const BACKEND_HARNESSES_MS = 6000;

export function createHttpServer(state: AppState): ReturnType<typeof createServer> {
  const routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler; bodyLimit: number }[] = [];

  /** `bodyLimit` raises the request size cap for the few routes that carry files. */
  const on = (method: string, path: string, handler: Handler, bodyLimit = DEFAULT_BODY_LIMIT) => {
    const keys: string[] = [];
    const pattern = new RegExp(
      "^" +
        path.replace(/:([A-Za-z_]+)/g, (_m, k: string) => {
          keys.push(k);
          return "([^/]+)";
        }) +
        "$",
    );
    routes.push({ method, pattern, keys, handler, bodyLimit });
  };

  const kpis = state.kpis ??= new KpiMonitor(state.db, state.backend, {
    favorites: () => state.cfg.favorites ?? [],
    repos: () => state.db.listRepos(),
  });
  on("GET", "/api/kpis", (_req, res) => json(res, 200, KPI_IDS.map((id) => kpis.view(id))));
  on("PUT", "/api/kpis/:id", (_req, res, { params, body }) => {
    const id = KPI_IDS.find((value) => value === params.id);
    if (!id) return json(res, 404, { error: "Unknown KPI" });
    try { json(res, 200, kpis.configure(id, body)); }
    catch (err) { json(res, 400, { error: (err as Error).message }); }
  });
  on("POST", "/api/kpis/:id/run", (_req, res, { params, body }) => {
    const id = KPI_IDS.find((value) => value === params.id);
    if (!id) return json(res, 404, { error: "Unknown KPI" });
    let instruction: string;
    try { instruction = parseOneTimeInstruction(body); }
    catch (err) { return json(res, 400, { error: (err as Error).message }); }
    try { json(res, 202, kpis.runNow(id, instruction)); }
    catch (err) { json(res, 409, { error: (err as Error).message }); }
  });

  const analysisAgent = new AnalysisAgent(state.db, state.hub, state.cfg, state.backend);
  on("POST", "/api/kpis/:id/artifact", async (req, res, { params, body }) => {
    const id = KPI_IDS.find((value) => value === params.id);
    if (!id) return json(res, 404, { error: "Unknown KPI" });
    try {
      const view = kpis.view(id);
      if (!view.settings.name || !view.settings.definition || !view.settings.repoPath) {
        throw new ArtifactRequestError("Set up this KPI before building an artifact", 409);
      }
      if (!view.report) throw new ArtifactRequestError("Run an analysis before building an artifact", 409);
      const request = parseArtifactRequest(body);
      const favorite = artifactFavorite(view, state.cfg.favorites ?? [], state.db.listRepos());
      if (!favorite) throw new ArtifactRequestError("Configure a Claude favorite in Settings to build artifacts", 409);
      const prompt = kpiArtifactPrompt(KPI_IDS.map((slot) => kpis.view(slot)), id, request, Date.now());
      const task = await analysisAgent.start(`KPI artifact — ${view.settings.name}`, prompt, {
        kind: "ops", repo: view.settings.repoPath, target: "claude",
        agent: favorite.agent || null, model: favorite.model || null, reasoning: favorite.reasoning || null,
        source: "kpi-artifact",
      });
      json(res, 202, { task });
    } catch (err) {
      if (err instanceof ArtifactRequestError) return json(res, err.status, { error: err.message });
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  on("GET", "/api/analysis-repo", (_req, res) => json(res, 200, analysisAgent.settings()));
  on("PUT", "/api/analysis-repo", (_req, res, { body }) => {
    const b = (body ?? null) as { repo?: unknown; favorite?: unknown } | null;
    if (!b || (b.repo === undefined && b.favorite === undefined) || (b.repo !== undefined && typeof b.repo !== "string") || (b.favorite !== undefined && typeof b.favorite !== "string")) {
      return json(res, 400, { error: "Repository path or favorite required" });
    }
    try {
      json(res, 200, analysisAgent.setSettings({
        ...(b.repo !== undefined ? { repo: b.repo } : {}),
        ...(b.favorite !== undefined ? { favorite: b.favorite } : {}),
      }));
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const improvement = state.improvement ??= new ImprovementAnalysis(state.db, state.hub, (prompt) => llmComplete(state.cfg, prompt), {
    agent: analysisAgent,
    usage: async () => {
      const scanner = (state.usage ??= new UsageScanner(defaultSources()));
      await withDeadline(scanner.refresh(), 15_000, undefined);
      return {
        records: scanner.records(),
        prices: { ...DEFAULT_PRICES, ...(state.cfg.usage?.prices ?? {}) },
        scanning: !scanner.ready,
      };
    },
  });
  on("GET", "/api/improvement", (_req, res) => json(res, 200, improvement.status()));
  on("PUT", "/api/improvement", (_req, res, { body }) => {
    const days = (body as { intervalDays?: unknown } | null)?.intervalDays;
    if (!isInterval(days)) return json(res, 400, { error: "Invalid interval" });
    improvement.setIntervalDays(days);
    json(res, 200, improvement.status());
  });
  on("GET", "/api/improvement/metrics", (_req, res, { url }) => {
    const days = Number(url.searchParams.get("days") ?? DEFAULT_METRIC_DAYS);
    const pivotRaw = url.searchParams.get("pivot");
    const pivot = pivotRaw === null ? STOPPED_RETRY_PIVOT_MS : /^\d+$/.test(pivotRaw) ? Number(pivotRaw) : Date.parse(pivotRaw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return json(res, 400, { error: "days must be an integer from 1 to 90" });
    if (!Number.isFinite(pivot)) return json(res, 400, { error: "Invalid pivot" });
    const waitDays = Number(url.searchParams.get("wait_days") ?? DEFAULT_WAIT_DAYS);
    if (!Number.isInteger(waitDays) || waitDays < 1 || waitDays > 365) return json(res, 400, { error: "wait_days must be an integer from 1 to 365" });
    json(res, 200, { stopped_runs: stoppedRunRate(state.db, { pivot_ms: pivot, days }), pr_wait: prWaitSplit(state.db, { days: waitDays }) });
  });
  on("POST", "/api/improvement/run", async (_req, res) => {
    try { json(res, 200, await improvement.run()); }
    catch (err) { json(res, 500, { error: err instanceof Error ? err.message : String(err) }); }
  });

  const engineeringSkills = state.engineeringSkills ??= new ImprovementAnalysis(state.db, state.hub, (prompt) => llmComplete(state.cfg, prompt), { agent: analysisAgent, mode: "engineering-skills" });
  on("GET", "/api/engineering-skills", (_req, res) => json(res, 200, engineeringSkills.status()));
  on("PUT", "/api/engineering-skills", (_req, res, { body }) => {
    const days = (body as { intervalDays?: unknown } | null)?.intervalDays;
    if (!isInterval(days)) return json(res, 400, { error: "Invalid interval" });
    engineeringSkills.setIntervalDays(days);
    json(res, 200, engineeringSkills.status());
  });
  on("POST", "/api/engineering-skills/run", async (_req, res) => {
    try { json(res, 200, await engineeringSkills.run()); }
    catch (err) { json(res, 500, { error: err instanceof Error ? err.message : String(err) }); }
  });

  const skills = state.skills ??= new SkillsAnalysis(state.db, state.hub, (prompt) => llmComplete(state.cfg, prompt, SKILLS_ANALYSIS_TIMEOUT_MS), { evidence: skillsEvidenceSource(state.db), agent: analysisAgent });
  on("GET", "/api/skills-analysis", (_req, res) => json(res, 200, skills.status()));
  on("PUT", "/api/skills-analysis", (_req, res, { body }) => {
    const days = (body as { intervalDays?: unknown } | null)?.intervalDays;
    if (!isInterval(days)) return json(res, 400, { error: "Invalid interval" });
    skills.setIntervalDays(days);
    json(res, 200, skills.status());
  });
  on("POST", "/api/skills-analysis/run", async (_req, res) => {
    try { json(res, 200, await skills.run()); }
    catch (err) { json(res, 500, { error: err instanceof Error ? err.message : String(err) }); }
  });

  // ---- health (unauthenticated) ----
  on("GET", "/api/health", (_req, res) => json(res, 200, { ok: true, name: "corral" }));

  // ---- MCP (stateless Streamable HTTP, same token as the rest of the API) ----
  on("GET", "/api/mcp", (_req, res) => {
    res.writeHead(405, { Allow: "POST", "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "MCP messages go to POST /api/mcp" }));
  });
  on("POST", "/api/mcp", async (req, res, { body }) => {
    const reply = await handleMcp(state, body);
    if (reply.status === 202) { res.writeHead(202); res.end(); return; }
    json(res, reply.status ?? 200, reply.body);
  });

  const epicAgents = state.epicAgents ??= new EpicAgentRunner(state.db, state.backend, {
    favorites: () => state.cfg.favorites ?? [],
    repos: () => state.db.listRepos(),
    agents: () => Object.keys(state.cfg.agents ?? {}),
    corralUrl: () => `http://${state.cfg.host}:${state.cfg.port}`,
    corralToken: () => state.cfg.token,
    onUpdate: (epicId) => {
      const epic = state.db.getEpic(epicId);
      if (epic) state.hub.broadcast("epic.updated", epic);
    },
    onItem: (item, created) => state.hub.broadcast(created ? "item.created" : "item.updated", item),
  });

  // ---- items (inbox) ----
  on("GET", "/api/items", (_req, res, { url }) => {
    const status = url.searchParams.get("status") ?? undefined;
    const kind = url.searchParams.get("kind") ?? undefined;
    json(res, 200, state.db.listItems({ status: status as never, kind: kind as never }));
  });

  on("POST", "/api/items/:id/reply", async (req, res, { body, params }) => {
    const item = state.db.getItem(params.id);
    if (!item) return json(res, 404, { error: "item not found" });
    const { text = "", permission, content } = (body ?? {}) as { text?: string; permission?: string; content?: unknown };
    if (typeof text !== "string" || (!text.trim() && !permission && content === undefined)) return json(res, 400, { error: "text or answers required" });
    if (item.kind === "escalation") {
      // No terminal: the answer is the epic agent's next one-time instruction.
      const epicId = epicIdFromEscalationRef(item.source_ref);
      if (!epicId) return json(res, 409, { error: "this escalation is not linked to an epic" });
      if (permission || content !== undefined) return json(res, 400, { error: "reply with text to answer an epic escalation" });
      try { epicAgents.answer(epicId, text); }
      catch (err) { return json(res, 409, { error: (err as Error).message }); }
      const replyBody = `${item.body}\n\n**Reply:** ${text.trim()}`;
      state.db.updateItem(item.id, { status: "resolved", resolved_ms: Date.now(), snooze_until_ms: null, body: replyBody, decision: null, next_step: null });
      state.db.reward("inbox", item.id);
      state.db.recordMetric("item.replied", item.id, { epic_id: epicId });
      const answered = state.db.getItem(item.id);
      state.hub.broadcast("item.updated", answered);
      return json(res, 200, { ok: true, epic_id: epicId, item: answered });
    }
    if ((permission || content !== undefined || item.elicitation) && item.status !== "open") return json(res, 409, { error: "item is not open" });
    const address = item.source_ref ?? (item.task_id ? state.db.getTask(item.task_id)?.terminal_address : null);
    if (!address) return json(res, 409, { error: "no terminal linked to this item" });
    const elicitation = parseElicitation(item.elicitation);
    if (content !== undefined) {
      if (permission || text.trim() || !elicitation?.questions?.length || !content || typeof content !== "object" || Array.isArray(content)) {
        return json(res, 400, { error: "invalid question answers" });
      }
      const answers = content as Record<string, unknown>;
      if (Object.keys(answers).length !== elicitation.questions.length || elicitation.questions.some((q) => {
        const answer = answers[q.id];
        return q.multiple
          ? !Array.isArray(answer) || !answer.length || answer.some((v) => typeof v !== "string" || !v.trim())
          : typeof answer !== "string" || !answer.trim();
      })) return json(res, 400, { error: "answer every question with the expected selection type" });
      await state.backend.resolveElicitation(address, elicitation.id, "accept", answers);
    } else if (elicitation?.questions?.length && !elicitation.field) {
      return json(res, 400, { error: "structured answers required for this question" });
    } else if (permission) {
      const verdict = elicitation && permissionVerdict(elicitation, permission);
      if (!verdict) return json(res, 400, { error: "invalid permission choice" });
      await state.backend.resolveElicitation(address, elicitation!.id, verdict.action, undefined, verdict.meta);
    } else if (elicitation) {
      // A captured permission/question is answered on the elicitation itself;
      // a plain message would leave it pending in the backend.
      const verdict = elicitationVerdict(elicitation, text);
      await state.backend.resolveElicitation(address, elicitation.id, verdict.action, verdict.content);
      if (verdict.forward) await state.backend.send(address, text);
    } else {
      await state.backend.send(address, text);
    }
    // A reply is a prompt to the agent: the task's history shows what the
    // human answered and which question it closed.
    if (item.task_id) {
      const answered = content !== undefined ? "answers to a question batch" : permission ? `permission: ${permission}` : oneLine(text, 110);
      logTaskEvent(state.db, item.task_id, "prompt", `Replied: ${answered}`, promptData(
        content !== undefined ? JSON.stringify(content) : permission || text.trim(),
        { item_id: item.id, item_kind: item.kind, session: address },
      ));
    }
    const replyBody = `${item.body}\n\n**Reply:** ${content !== undefined ? JSON.stringify(content) : permission || text.trim()}`;
    if (item.kind === "pr") {
      // The agent is working on the PR again: move it to "In progress" under
      // the handling phase and clear any snooze so it surfaces when done.
      state.db.updateItem(item.id, { status: "open", resolved_ms: null, handling: 1, snooze_until_ms: null, body: replyBody, decision: null, next_step: null });
    } else {
      state.db.updateItem(item.id, { status: "resolved", resolved_ms: Date.now(), snooze_until_ms: null, body: replyBody, decision: null, next_step: null });
    }
    if (item.task_id) {
      const linked = state.db.getTask(item.task_id);
      if (linked && linked.status === "done") {
        state.db.updateTask(linked.id, { status: "dispatched" });
        state.hub.broadcast("task.updated", state.db.getTask(linked.id));
      }
    }
    state.db.reward("inbox", item.id);
    state.db.recordMetric("item.replied", item.id, { address });
    if (content === undefined && !permission) reviewReplied(state.db, state.hub, item, text);
    state.capture?.resetStoppedRetries?.(address);
    const updatedItem = state.db.getItem(item.id);
    state.hub.broadcast("item.updated", updatedItem);
    json(res, 200, { ok: true, sent_to: address, item: updatedItem });
  });

  on("POST", "/api/items/:id/summarize", async (_req, res, { params }) => {
    const item = state.db.getItem(params.id);
    if (!item) return json(res, 404, { error: "item not found" });
    const text = item.body || item.summary;
    try {
      const summary = await summarizeText(state.cfg, text, item.title);
      state.db.updateItem(item.id, { summary });
      const updated = state.db.getItem(item.id);
      state.hub.broadcast("item.updated", updated);
      json(res, 200, updated);
    } catch (err) {
      json(res, 502, { error: String(err) });
    }
  });

  on("POST", "/api/items/:id/resolve", (_req, res, { params }) => {
    const item = state.db.getItem(params.id);
    if (!item) return json(res, 404, { error: "item not found" });
    state.db.updateItem(params.id, { status: "resolved", resolved_ms: Date.now(), snooze_until_ms: null, decision: null, next_step: null });
    const address = item.source_ref ?? (item.task_id ? state.db.getTask(item.task_id)?.terminal_address ?? null : null);
    if (address) state.capture?.cancelStoppedRetries?.(address);
    state.db.reward("inbox", item.id);
    state.db.recordMetric("item.resolved", params.id, { how: "manual" });
    reviewQuestionClosed(state.db, state.hub, item, "acknowledged");
    const updated = state.db.getItem(params.id);
    state.hub.broadcast("item.updated", updated);
    json(res, 200, updated);
  });

  on("POST", "/api/items/:id/archive", (_req, res, { params }) => {
    const existing = state.db.getItem(params.id);
    state.db.updateItem(params.id, { status: "archived", snooze_until_ms: null, decision: null, next_step: null });
    if (existing && existing.status !== "archived") reviewQuestionClosed(state.db, state.hub, existing, "archived");
    const address = existing?.source_ref ?? (existing?.task_id ? state.db.getTask(existing.task_id)?.terminal_address ?? null : null);
    if (address) state.capture?.cancelStoppedRetries?.(address);
    const updated = state.db.getItem(params.id);
    state.hub.broadcast("item.updated", updated);
    json(res, 200, updated);
  });

  on("POST", "/api/items/:id/snooze", (req, res, { body, params }) => {
    const until = Number((body as { until_ms?: number })?.until_ms ?? Date.now() + 3600_000);
    state.db.snoozeItem(params.id, until);
    state.db.recordMetric("item.snoozed", params.id, { until_ms: until });
    const updated = state.db.getItem(params.id);
    state.hub.broadcast("item.updated", updated);
    json(res, 200, updated);
  });

  // A deliberate reminder (custom time + optional note): it hides the item like
  // a snooze but is not a procrastination, so it does not count as one (ADR 0033).
  on("POST", "/api/items/:id/remind", (req, res, { body, params }) => {
    const item = state.db.getItem(params.id);
    if (!item) return json(res, 404, { error: "item not found" });
    const b = (body ?? {}) as { until_ms?: unknown; note?: unknown };
    if (b.until_ms === null) {
      state.db.remindItem(item.id, null, null);
      const cleared = state.db.getItem(item.id);
      state.hub.broadcast("item.updated", cleared);
      return json(res, 200, cleared);
    }
    const until = reminderTime(b.until_ms);
    if (until === null) return json(res, 400, { error: "until_ms must be a future epoch time or ISO timestamp" });
    state.db.remindItem(item.id, until, reminderNote(b.note));
    state.db.recordMetric("item.reminded", item.id, { until_ms: until });
    const updated = state.db.getItem(item.id);
    state.hub.broadcast("item.updated", updated);
    json(res, 200, updated);
  });

  on("GET", "/api/progression", (_req, res) => json(res, 200, state.db.progression()));

  // ---- tasks ----
  on("GET", "/api/workspace/detect", (_req, res, { url }) => {
    const path = url.searchParams.get("path") ?? "";
    json(res, 200, detectWorkspace(path, state.db));
  });

  on("GET", "/api/tasks", async (_req, res, { url }) => {
    const status = url.searchParams.get("status") ?? undefined;
    const tasks = state.db.listTasks(status as never);
    const allTasks = status ? state.db.listTasks() : tasks;
    const childrenByParent = new Map<string, Task[]>();
    for (const t of allTasks) {
      if (!t.parent_task_id) continue;
      const list = childrenByParent.get(t.parent_task_id) ?? [];
      list.push(t);
      childrenByParent.set(t.parent_task_id, list);
    }
    const openQuestionTaskIds = new Set(
      state.db.listItems({ status: "open", kind: "question" })
        .map((i) => i.task_id)
        .filter((id): id is string => Boolean(id)),
    );
    const facts = await taskSessionFacts(state, tasks);
    const attachments = state.db.attachmentCounts();
    json(res, 200, tasks.map((task) => {
      const fact = task.terminal_address ? facts.get(task.terminal_address) : undefined;
      const children = childrenByParent.get(task.id);
      return {
        ...task,
        session_model: fact?.model ?? null,
        session_reasoning: fact?.reasoning ?? null,
        ...(fact?.todos?.length ? { session_todos: fact.todos } : {}),
        ...(children?.length ? { child_summary: buildChildSummary(children, openQuestionTaskIds) } : {}),
        attachment_count: attachments.get(task.id) ?? 0,
      };
    }));
  });

  on("POST", "/api/tasks", (req, res, { body }) => {
    const b = body as Partial<Task> & {
      attachments?: unknown;
      workflow?: Partial<TaskWorkflow>;
      preset?: WorkflowPreset;
      workspace_mode?: WorkspaceMode;
    };
    const kind = b?.kind ?? "code";
    if (kind !== "code" && kind !== "review" && kind !== "spec" && kind !== "ops" && kind !== "grill" && kind !== "grill-docs") return json(res, 400, { error: "kind must be code, review, spec, ops, grill or grill-docs" });
    if (kind === "spec" || kind === "ops") {
      if (!b?.prompt?.trim()) return json(res, 400, { error: `${kind} tasks need a prompt` });
      if (!b.repo_path?.trim() || !isDirectory(b.repo_path)) return json(res, 400, { error: `${kind} tasks need an existing folder in repo_path` });
    }
    const prUrl = b?.pr_url?.trim() || null;
    if (kind === "review" && (!prUrl || !PR_URL_RE.test(prUrl))) {
      return json(res, 400, { error: "review tasks need a GitHub PR or GitLab MR URL" });
    }
    if (kind !== "review" && !b?.title?.trim() && !b?.prompt?.trim()) return json(res, 400, { error: "title or prompt required" });
    // Checked before anything is stored: a bad file must not leave a task behind.
    const attached = checkAttachments(b?.attachments);
    if (!attached.ok) return json(res, attached.status, { error: attached.error });
    const repoPath = b.repo_path ?? "";
    const detected = repoPath.trim() ? detectWorkspace(repoPath.trim(), state.db) : null;
    const rawPreset = b.workflow?.preset ?? b.preset;
    let workflow: TaskWorkflow | null = null;
    let workspaceMode: WorkspaceMode | null = b.workspace_mode ?? null;
    if (kind === "code") {
      const preset: WorkflowPreset = rawPreset === "plan" || rawPreset === "interview" || rawPreset === "direct" ? rawPreset : "direct";
      if (!workspaceMode && detected?.mode) workspaceMode = detected.mode;
      if (workspaceMode && (rawPreset !== undefined || b.workspace_mode !== undefined)) {
        const mismatch = validatePresetForWorkspace(preset, workspaceMode);
        if (mismatch) return json(res, 400, { error: mismatch });
      }
      workflow = {
        preset,
        ...(b.workflow?.challenge_depth ? { challenge_depth: normalizeChallengeDepth(b.workflow.challenge_depth) } : {}),
        ...(b.workflow?.docs_only !== undefined ? { docs_only: Boolean(b.workflow.docs_only) } : {}),
      };
    } else if (kind === "spec") {
      workspaceMode = workspaceMode ?? "multi-repo";
      workflow = { preset: "plan" };
    } else if (kind === "grill" || kind === "grill-docs") {
      workspaceMode = workspaceMode ?? detected?.mode ?? "folder";
      workflow = { preset: "interview", docs_only: kind === "grill-docs" };
    }
    const now = Date.now();
    const task: Task = {
      id: randomUUID(),
      // Empty title = derived from the prompt below (ensureTaskTitle).
      title: b.title?.trim() || (kind === "review" ? `Review ${prUrl}` : ""),
      prompt: b.prompt ?? "",
      kind,
      repo_path: repoPath,
      target: b.target ?? "",
      target_state: "suggested",
      model: b.model?.trim() || null,
      reasoning: b.reasoning?.trim() || null,
      base_branch: b.base_branch ?? null,
      branch: null,
      worktree_path: null,
      assignee: b.assignee ?? null,
      jira_key: b.jira_key ?? null,
      jira_url: b.jira_url ?? null,
      jira_parent_key: b.jira_parent_key ?? null,
      pr_url: kind === "review" ? prUrl : null,
      pr_meta: null,
      stage: workflow ? "draft" : null,
      workspace_mode: workspaceMode,
      workflow_json: workflow ? JSON.stringify(workflow) : null,
      status: "open",
      terminal_address: null,
      exit_code: null,
      created_ms: now,
      updated_ms: now,
    };
    task.repeat_of = findRepeatOf(task, state.db.listDoneTasksInRepo(task.repo_path));
    task.retry_of = findRetryOf(task, state.db.listEndedTasksSince(now - RETRY_WINDOW_MS), now);
    state.db.insertTaskWithAttachments(task, attached.files);
    state.db.reward("task", task.id);
    state.db.recordMetric("task.created", task.id, { source: b.jira_key ? "jira" : "manual" });
    logTaskEvent(state.db, task.id, "created", `${kind === "review" ? "Review task created" : kind === "spec" ? "Multi-repo spec task created" : kind === "ops" ? "Action task created" : "Task created"}${repeatNote(state.db, task.repeat_of, task.retry_of)}`, {
      source: b.jira_key ? "jira" : "manual",
      kind,
      repo: task.repo_path || null,
      target: task.target || null,
      pr: task.pr_url,
      attachments: attached.files.length || undefined,
      repeat_of: task.repeat_of,
      retry_of: task.retry_of,
    });
    // Untitled: a short title now, a better one from the assistant later.
    void ensureTaskTitle(state.db, state.hub, task.id, titleCompleter(state));
    const created = state.db.getTask(task.id) ?? task;
    state.hub.broadcast("task.updated", created);
    json(res, 200, created);
  }, MAX_TASK_BODY_BYTES);

  // Merge several tasks opened on one topic into one task that carries their
  // work, and supersede the sources (server/task-merge.ts).
  on("POST", "/api/tasks/merge", async (_req, res, { body }) => {
    const b = (body ?? {}) as { ids?: unknown; title?: unknown; prompt?: unknown; archive_sources?: unknown };
    let sources: Task[];
    try {
      sources = mergeSources(state.db, Array.isArray(b.ids) ? b.ids : []);
    } catch (err) {
      if (err instanceof MergeError) return json(res, err.status, { error: err.message });
      return json(res, 500, { error: String(err) });
    }
    const newest = [...sources].sort((a, b) => b.created_ms - a.created_ms)[0];
    // Sources are superseded by default: keeping both lists is the noise a
    // merge is meant to remove.
    const archiveSources = b.archive_sources !== false;
    const now = Date.now();
    const task: Task = {
      id: randomUUID(),
      title: (typeof b.title === "string" ? b.title.trim() : "") || defaultMergeTitle(sources),
      prompt: mergePrompt(state.db, sources, typeof b.prompt === "string" ? b.prompt : ""),
      // A merge converges work into one deliverable, so it lands as a code task
      // in the sources' repository whatever their kinds were.
      kind: "code",
      repo_path: newest.repo_path,
      target: newest.target,
      target_state: "suggested",
      agent: newest.agent ?? null,
      model: newest.model ?? null,
      reasoning: newest.reasoning ?? null,
      base_branch: newest.base_branch ?? null,
      branch: null,
      worktree_path: null,
      assignee: newest.assignee ?? null,
      jira_key: null,
      jira_url: null,
      jira_parent_key: null,
      pr_url: null,
      pr_meta: null,
      merged_from: JSON.stringify(sources.map((source) => source.id)),
      status: "open",
      terminal_address: null,
      exit_code: null,
      created_ms: now,
      updated_ms: now,
    };
    state.db.insertTaskWithAttachments(task, []);
    state.db.reward("task", task.id);
    state.db.recordMetric("task.created", task.id, { source: "merge", merged_from: sources.length });
    logTaskEvent(state.db, task.id, "created", `Task created by merging ${sources.length} tasks`, {
      source: "merge",
      kind: "code",
      repo: task.repo_path,
      merged_from: sources.map((source) => source.id).join(", "),
    });
    for (const source of sources) {
      const patch: Partial<Task> = { merged_into: task.id };
      if (archiveSources && source.status !== "archived") patch.status = "archived";
      state.db.updateTask(source.id, patch);
      logTaskEvent(state.db, source.id, "status", mergedIntoMessage(task), { merged_into: task.id, archive_sources: archiveSources });
      // An agent still running on a superseded task must not keep working on
      // it: archive its session like the task row's own archive action does.
      if (archiveSources && source.terminal_address && state.backend.archive) {
        await state.backend.archive(source.terminal_address).catch(() => undefined);
      }
      state.hub.broadcast("task.updated", state.db.getTask(source.id));
    }
    const created = state.db.getTask(task.id) ?? task;
    state.hub.broadcast("task.updated", created);
    json(res, 200, { task: created, merged: sources.map((source) => source.id) });
  });

  // A second attempt at the same work: a new code task in the same repository,
  // branched from this task's own branch, carrying its description and latest
  // handoff (server/task-fork.ts). It opens its own PR; the source is untouched.
  on("POST", "/api/tasks/:id/fork", (_req, res, { body, params }) => {
    const source = state.db.getTask(params.id);
    if (!source) return json(res, 404, { error: "task not found" });
    let task: Task;
    try {
      task = forkTask(source, (body ?? {}) as Record<string, unknown>);
    } catch (err) {
      if (err instanceof ForkError) return json(res, err.status, { error: err.message });
      return json(res, 500, { error: String(err) });
    }
    state.db.insertTaskWithAttachments(task, []);
    state.db.reward("task", task.id);
    state.db.recordMetric("task.created", task.id, { source: "fork", forked_from: source.id });
    logTaskEvent(state.db, task.id, "created", `Forked from "${oneLine(taskLabel(source), 80)}"`, {
      source: "fork",
      kind: "code",
      repo: task.repo_path,
      forked_from: source.id,
      base_branch: task.base_branch,
    });
    logTaskEvent(state.db, source.id, "updated", `Forked into "${oneLine(task.title, 80)}"`, { forked_from: task.id });
    state.hub.broadcast("task.updated", state.db.getTask(source.id));
    const created = state.db.getTask(task.id) ?? task;
    state.hub.broadcast("task.updated", created);
    json(res, 200, { task: created });
  });

  // A side question asked next to this task: a read-only ops task on the same
  // folder (or live worktree), answered in the inbox so the coding session's
  // context stays on the code. Dispatched right away unless `dispatch: false`.
  on("POST", "/api/tasks/:id/tangent", async (_req, res, { body, params }) => {
    const source = state.db.getTask(params.id);
    if (!source) return json(res, 404, { error: "task not found" });
    const input = (body ?? {}) as Record<string, unknown>;
    let task: Task;
    try {
      task = tangentTask(source, input, isDirectory);
    } catch (err) {
      if (err instanceof ForkError) return json(res, err.status, { error: err.message });
      return json(res, 500, { error: String(err) });
    }
    state.db.insertTaskWithAttachments(task, []);
    state.db.reward("task", task.id);
    state.db.recordMetric("task.created", task.id, { source: "tangent", tangent_of: source.id });
    logTaskEvent(state.db, task.id, "created", `Side question on "${oneLine(taskLabel(source), 80)}"`, {
      source: "tangent",
      kind: "ops",
      repo: task.repo_path,
      tangent_of: source.id,
    });
    logTaskEvent(state.db, source.id, "updated", `Tangent opened: "${oneLine(task.title, 80)}"`, { tangent_of: task.id });
    // The answer has to reach the inbox, so the tangent runs without being asked
    // to. A failed dispatch keeps the task: the human can start it by hand.
    let dispatchError: string | null = null;
    if (input.dispatch !== false) {
      try {
        await dispatchTask(state.db, state.cfg, state.backend, task, task.target || "claude", {
          useWorktree: false,
          model: task.model ?? null,
          reasoning: task.reasoning ?? null,
          agent: task.agent ?? null,
          jira: state.jira ?? null,
        });
      } catch (err) {
        dispatchError = String(err instanceof Error ? err.message : err);
      }
    }
    state.hub.broadcast("task.updated", state.db.getTask(source.id));
    const created = state.db.getTask(task.id) ?? task;
    state.hub.broadcast("task.updated", created);
    json(res, 200, { task: created, dispatch_error: dispatchError });
  });

  on("GET", "/api/tasks/:id/attachments", (_req, res, { params }) => {
    if (!state.db.getTask(params.id)) return json(res, 404, { error: "task not found" });
    json(res, 200, state.db.listTaskAttachments(params.id));
  });

  // Task-level reminder: the same deliberate wake-up as an inbox item, with a
  // note, tracked apart from the inbox snooze count (ADR 0033).
  on("POST", "/api/tasks/:id/remind", (req, res, { body, params }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    const b = (body ?? {}) as { until_ms?: unknown; note?: unknown };
    if (b.until_ms === null) {
      state.db.remindTask(task.id, null, null);
      const cleared = state.db.getTask(task.id);
      state.hub.broadcast("task.updated", cleared);
      return json(res, 200, cleared);
    }
    const until = reminderTime(b.until_ms);
    if (until === null) return json(res, 400, { error: "until_ms must be a future epoch time or ISO timestamp" });
    const note = reminderNote(b.note);
    state.db.remindTask(task.id, until, note);
    state.db.recordMetric("task.reminded", task.id, { until_ms: until });
    logTaskEvent(state.db, task.id, "updated", `Reminder set for ${new Date(until).toISOString()}${note ? `: ${oneLine(note, 100)}` : ""}`);
    const updated = state.db.getTask(task.id);
    state.hub.broadcast("task.updated", updated);
    json(res, 200, updated);
  });

  on("PATCH", "/api/tasks/:id", async (req, res, { body, params }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    let patch: Partial<Task>;
    try {
      const epicFavoriteName = task.epic_id ? state.db.getEpic(task.epic_id)?.favorite_name ?? null : null;
      patch = resolveTaskPatch(
        task,
        body ?? {},
        state.db.listRepos(),
        state.cfg.favorites ?? [],
        state.cfg.reviewers ?? [],
        Object.keys(state.cfg.agents ?? {}),
        epicFavoriteName,
      );
    } catch (err) {
      return epicRequestFailure(res, err);
    }
    const status = patch.status;
    state.db.updateTask(task.id, patch);
    const updated = state.db.getTask(task.id)!;
    state.hub.broadcast("task.updated", updated);
    if (
      status === "done" && task.status !== "done" &&
      updated.jira_key && updated.kind !== "review" && updated.kind !== "spec" &&
      state.jira && typeof state.jira.transitions === "function"
    ) {
      void syncJiraStage({ db: state.db, hub: state.hub, gateway: state.jira, statuses: state.cfg.jira?.statuses }, updated, "done").catch(() => undefined);
    }
    if (updated.epic_id) {
      if (status && status !== task.status) archiveEpicLaunchItems(state.db, state.hub);
      state.hub.broadcast("epic.updated", state.db.getEpic(updated.epic_id));
    }
    if (status === "done" || status === "archived") {
      if (task.stage && updated.stage !== "done") {
        state.db.updateTask(task.id, { stage: "done" });
      }
      const address = updated.terminal_address ?? task.terminal_address;
      if (address) state.capture?.cancelStoppedRetries?.(address);
      await cleanupFinishedTask(state.db, state.backend, task.id, { hub: state.hub, reason: `status-${status}` });
      syncMultiRepoParent(state.db, state.hub, state.db.getTask(task.id));
    }
    json(res, 200, state.db.getTask(task.id));
  });

  // An instruction is recorded in task history whether it lands in the prompt
  // of an open task or in the session of a running one.
  on("POST", "/api/tasks/:id/instruct", async (req, res, { body, params }) => {
    try {
      const mode = await instructTask(state, params.id, (body as { text?: unknown } | null)?.text);
      json(res, 200, { ok: true, mode, task: state.db.getTask(params.id) });
    } catch (err) {
      if (err instanceof InstructError) return json(res, err.status, { error: err.message });
      json(res, 500, { error: String(err) });
    }
  });

  // Local Markdown paths in task text are opened on demand, never fetched
  // from the text itself. Token auth and the .md-only check live here.
  on("GET", "/api/markdown-file", (_req, res, { url }) => {
    try {
      json(res, 200, readMarkdownFile(url.searchParams.get("path")));
    } catch (err) {
      if (err instanceof MarkdownFileError) return json(res, err.status, { error: err.message });
      json(res, 500, { error: "cannot read Markdown file" });
    }
  });

  on("GET", "/api/tasks/:id/events", (_req, res, { params, url }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    const requested = Number(url.searchParams.get("limit") ?? 0);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 2000) : 500;
    json(res, 200, state.db.listTaskEvents(task.id, limit));
  });

  on("POST", "/api/tasks/:id/artifact", async (_req, res, { params }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    if (task.target !== "claude" || task.status !== "dispatched" || !task.terminal_address) {
      return json(res, 409, { error: "task has no active Claude session" });
    }
    const prompt = "Create a Claude artifact that explains this task and its results to colleagues. Publish it privately and report the artifact URL in the Corral inbox. Do not share it publicly.";
    await state.backend.send(task.terminal_address, prompt);
    state.capture?.resetStoppedRetries?.(task.terminal_address);
    resumeSnoozedItems(state.db, state.hub, { taskId: task.id, address: task.terminal_address });
    setItemHandling(state.db, state.hub, task.id, true);
    logTaskEvent(state.db, task.id, "prompt", "Requested a Claude artifact", promptData(prompt, { session: task.terminal_address }));
    json(res, 200, { ok: true });
  });

  on("POST", "/api/tasks/:id/archive-session", async (_req, res, { params }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    if (task.status !== "dispatched" || !task.terminal_address) return json(res, 400, { error: "task has no active session" });
    if (!state.backend.archive) return json(res, 501, { error: "this backend cannot archive sessions" });
    state.capture?.beginArchiving?.(task.terminal_address);
    try {
      await state.backend.archive(task.terminal_address);
      state.db.updateTask(task.id, { status: "archived" });
      state.hub.broadcast("task.updated", state.db.getTask(task.id));
      await cleanupFinishedTask(state.db, state.backend, task.id, { hub: state.hub, reason: "archived" });
      json(res, 200, state.db.getTask(task.id));
    } catch (err) {
      json(res, 500, { error: String(err) });
    } finally {
      state.capture?.endArchiving?.(task.terminal_address);
    }
  });

  on("POST", "/api/tasks/:id/dispatch", async (req, res, { body, params }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    if (task.status === "dispatched") {
      // A task marked dispatched with no live session behind it (e.g. the
      // agent already finished, or the session vanished) is effectively still
      // open: reopen it instead of refusing to dispatch.
      let active = false;
      let archiveAddress: string | null = null;
      if (task.terminal_address && typeof state.backend.get === "function") {
        try {
          const session = await state.backend.get(task.terminal_address);
          active = !!session && session.state !== "finished"
            && session.status !== "done" && session.status !== "error";
          if (!active && session && session.state !== "finished") {
            archiveAddress = task.terminal_address;
          }
        } catch {
          active = false;
        }
      } else if (task.terminal_address) {
        active = true;
      }
      if (active) return json(res, 409, { error: "task already dispatched" });
      if (archiveAddress && state.backend.archive) {
        await state.backend.archive(archiveAddress).catch(() => undefined);
      }
      state.db.updateTask(task.id, { status: "open", terminal_address: null });
    }
    const b = (body ?? {}) as {
      target?: string;
      use_worktree?: boolean;
      model?: string | null;
      reasoning?: string | null;
      agent?: string | null;
      review?: string | null;
    };
    const epic = task.epic_id ? state.db.getEpic(task.epic_id) : null;
    const epicFavorite = epic && task.repo_path?.trim()
      ? resolveEpicFavorite(epic, task.repo_path, state.cfg.favorites ?? [], state.db.listRepos())
      : null;
    const useEpicFallback = b.target === undefined && !task.target && Boolean(epicFavorite);
    const target = b.target ?? (task.target || epicFavorite?.harness || "");
    if (!target) {
      if (epic?.favorite_name?.trim() && task.repo_path?.trim()) {
        return json(res, 400, { error: `epic favorite "${epic.favorite_name}" is not configured for this task's repository — pick a harness or assign a compatible favorite` });
      }
      return json(res, 400, { error: "target required (claude|codex|opencode)" });
    }
    if (!task.repo_path?.trim()) return json(res, 400, { error: "task has no repo — assign one before dispatching" });
    const agent = b.agent !== undefined ? b.agent : (task.agent ?? (useEpicFallback ? epicFavorite!.agent || null : null));
    const model = b.model !== undefined ? b.model : (task.model ?? (useEpicFallback ? epicFavorite!.model || null : null));
    const reasoning = b.reasoning !== undefined ? b.reasoning : (task.reasoning ?? (useEpicFallback ? epicFavorite!.reasoning || null : null));
    const reviewers = state.cfg.reviewers ?? [];
    let review: string | null = null;
    if (b.review !== undefined) {
      review = b.review;
      // A delegate reviewer needs the claude harness and no explicit agent: say so
      // as a bad request, not as a failed dispatch.
      if (review && task.kind !== "review" && task.kind !== "spec") {
        const reviewer = reviewers.find((r) => r.name === review);
        const conflict = reviewer ? delegateConflict(reviewer, target, agent) : null;
        if (conflict) return json(res, 400, { error: conflict });
      }
    } else if (useEpicFallback) {
      review = epicFavorite!.review || null;
      if (review && task.kind !== "review" && task.kind !== "spec") {
        const reviewer = reviewers.find((r) => r.name === review);
        const conflict = reviewer ? delegateConflict(reviewer, target, agent) : null;
        if (conflict) return json(res, 400, { error: conflict });
      }
    } else {
      const savedReviewer = reviewerBySummary(task.review, reviewers);
      review = savedReviewer && !delegateConflict(savedReviewer, target, agent) ? savedReviewer.name : null;
    }
    try {
      const result = await dispatchTask(state.db, state.cfg, state.backend, task, target, {
        useWorktree: b.use_worktree,
        model,
        reasoning,
        agent,
        review,
        jira: state.jira ?? null,
      });
      state.hub.broadcast("task.updated", state.db.getTask(task.id));
      if (task.epic_id) {
        archiveEpicLaunchItems(state.db, state.hub);
        state.hub.broadcast("epic.updated", state.db.getEpic(task.epic_id));
      }
      json(res, 200, result);
    } catch (err) {
      json(res, 500, { error: String(err) });
    }
  });

  on("GET", "/api/tasks/:id/plan-revisions", (_req, res, { params }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    try {
      json(res, 200, listTaskPlanRevisions(state.db, task));
    } catch (err) {
      if (err instanceof PlanError) return json(res, 400, { error: err.message });
      json(res, 500, { error: String(err) });
    }
  });

  on("POST", "/api/tasks/:id/request-plan-changes", async (_req, res, { params, body }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    try {
      const input = validatePlanReviewInput(body);
      const result = await requestPlanChanges(state.db, state.hub, state.backend, task, input);
      json(res, 200, result);
    } catch (err) {
      if (err instanceof PlanConflictError) {
        return json(res, 409, {
          error: err.message,
          current_revision_id: err.currentRevisionId,
          current_version: err.currentVersion,
        });
      }
      if (err instanceof PlanDeliveryError) return json(res, 502, { error: err.message });
      if (err instanceof PlanError) return json(res, 400, { error: err.message });
      json(res, 500, { error: String(err) });
    }
  });

  on("POST", "/api/tasks/:id/approve-plan", async (_req, res, { params, body }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    const b = (body ?? {}) as {
      revision_id?: unknown;
      target?: unknown;
      agent?: unknown;
      model?: unknown;
      reasoning?: unknown;
      review?: unknown;
    };
    const revisionId = typeof b.revision_id === "string" && b.revision_id.trim() ? b.revision_id.trim() : undefined;
    const overrides = {
      revisionId,
      ...(typeof b.target === "string" && b.target.trim() ? { target: b.target.trim() } : {}),
      ...(b.agent !== undefined ? { agent: typeof b.agent === "string" && b.agent.trim() ? b.agent.trim() : null } : {}),
      ...(b.model !== undefined ? { model: typeof b.model === "string" && b.model.trim() ? b.model.trim() : null } : {}),
      ...(b.reasoning !== undefined ? { reasoning: typeof b.reasoning === "string" && b.reasoning.trim() ? b.reasoning.trim() : null } : {}),
      ...(b.review !== undefined ? { review: typeof b.review === "string" && b.review.trim() ? b.review.trim() : null } : {}),
    };
    try {
      const result = await approvePlan(
        state.db,
        state.hub,
        task,
        overrides,
        (child, target) =>
          dispatchTask(state.db, state.cfg, state.backend, child, target, {
            agent: child.agent ?? null,
            model: child.model ?? null,
            reasoning: child.reasoning ?? null,
            jira: state.jira ?? null,
          }),
        (monoTask, monoOverrides) =>
          startBuildingSession(state.db, state.cfg, state.backend, state.hub, monoTask, {
            mode: "build",
            target: monoOverrides.target,
            agent: monoOverrides.agent,
            model: monoOverrides.model,
            reasoning: monoOverrides.reasoning,
            review: monoOverrides.review,
            jira: state.jira ?? null,
          }),
      );
      json(res, 200, result);
    } catch (err) {
      if (err instanceof PlanConflictError) {
        return json(res, 409, {
          error: err.message,
          current_revision_id: err.currentRevisionId,
          current_version: err.currentVersion,
        });
      }
      if (err instanceof PlanError) return json(res, 400, { error: err.message });
      json(res, 500, { error: String(err) });
    }
  });

  on("GET", "/api/tasks/:id/agreements", (_req, res, { params }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    const agreements = state.db.listTaskAgreements(task.id);
    json(res, 200, {
      current: agreements[agreements.length - 1] ?? null,
      agreements,
    });
  });

  on("POST", "/api/tasks/:id/confirm-agreement", async (_req, res, { params, body }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    const agreement = state.db.getLatestTaskAgreement(task.id);
    if (!agreement) return json(res, 400, { error: "task has no agreement yet" });
    const b = (body ?? {}) as {
      next?: unknown;
      target?: unknown;
      agent?: unknown;
      model?: unknown;
      reasoning?: unknown;
      review?: unknown;
    };
    const next = b.next;
    if (next !== "finish" && next !== "docs" && next !== "plan" && next !== "build") {
      return json(res, 400, { error: "next must be finish, docs, plan, or build" });
    }
    const mode = effectiveWorkspaceMode(task, state.db);
    if (next === "build" && mode !== "repo") {
      return json(res, 400, { error: "Build directly is only available for single git repo workspaces" });
    }
    if (next === "plan" && mode === "folder") {
      return json(res, 400, { error: "Generate plan requires a git repo or multi-repo workspace" });
    }
    const overrides = {
      ...(typeof b.target === "string" && b.target.trim() ? { target: b.target.trim() } : {}),
      ...(b.agent !== undefined ? { agent: typeof b.agent === "string" && b.agent.trim() ? b.agent.trim() : null } : {}),
      ...(b.model !== undefined ? { model: typeof b.model === "string" && b.model.trim() ? b.model.trim() : null } : {}),
      ...(b.reasoning !== undefined ? { reasoning: typeof b.reasoning === "string" && b.reasoning.trim() ? b.reasoning.trim() : null } : {}),
      ...(b.review !== undefined ? { review: typeof b.review === "string" && b.review.trim() ? b.review.trim() : null } : {}),
    };
    const now = Date.now();
    try {
      let dispatch: { address: string; worktreePath: string; branch: string } | undefined;
      if (next === "finish") {
        state.db.updateTask(task.id, { status: "done", stage: "done", outcome: "reported" });
        state.db.recordMetric("task.done", task.id, { how: "agreement_finish", outcome: "reported" });
        const finished = state.db.getTask(task.id);
        if (finished) state.hub.broadcast("task.updated", finished);
      } else if (next === "docs") {
        dispatch = await startBuildingSession(state.db, state.cfg, state.backend, state.hub, task, {
          mode: "docs",
          ...overrides,
          jira: state.jira ?? null,
        });
      } else if (next === "plan") {
        dispatch = await startPlanningSession(state.db, state.cfg, state.backend, state.hub, task, overrides);
      } else if (next === "build") {
        dispatch = await startBuildingSession(state.db, state.cfg, state.backend, state.hub, task, {
          mode: "build",
          ...overrides,
          jira: state.jira ?? null,
        });
      }
      state.db.updateTaskAgreement(agreement.id, { chosen_next: next });
      for (const item of state.db.listOpenItemsForTask(task.id, "agreement")) {
        state.db.updateItem(item.id, { status: "resolved", resolved_ms: now });
        state.hub.broadcast("item.updated", state.db.getItem(item.id));
      }
      logTaskEvent(state.db, task.id, "session", `Agreement v${agreement.version} confirmed → ${next}`, {
        agreement_id: agreement.id,
        next,
      });
      json(res, 200, { ok: true, next, task: state.db.getTask(task.id), ...(dispatch ? { dispatch } : {}) });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  on("POST", "/api/tasks/:id/request-agreement-changes", async (_req, res, { params, body }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    const agreement = state.db.getLatestTaskAgreement(task.id);
    if (!agreement) return json(res, 400, { error: "task has no agreement yet" });
    const note = typeof (body as { note?: unknown } | undefined)?.note === "string"
      ? (body as { note: string }).note.trim()
      : "";
    if (!note) return json(res, 400, { error: "note is required" });
    const openItem = state.db.findOpenItemForTask(task.id, "agreement");
    const address = task.terminal_address || openItem?.source_ref || null;
    if (!address) return json(res, 409, { error: "No active agent session for this task." });
    const prompt = [
      `The human requested changes to Agreement v${agreement.version} (${agreement.headline}).`,
      "",
      note,
      "",
      'Continue the interview or update the Agreement, then submit a revised `POST /api/reports` with `kind: "agreement"`. Do not edit repository files.',
    ].join("\n");
    try {
      await state.backend.send(address, prompt);
    } catch (err) {
      return json(res, 502, { error: `Failed to send agreement feedback: ${err instanceof Error ? err.message : String(err)}` });
    }
    state.db.updateTask(task.id, { stage: "interview" });
    const updatedTask = state.db.getTask(task.id);
    if (updatedTask) state.hub.broadcast("task.updated", updatedTask);
    let updatedItem: Item | null = null;
    if (openItem) {
      state.db.updateItem(openItem.id, { handling: 1, snooze_until_ms: null });
      updatedItem = state.db.getItem(openItem.id);
      if (updatedItem) state.hub.broadcast("item.updated", updatedItem);
    }
    logTaskEvent(state.db, task.id, "session", `Requested changes on Agreement v${agreement.version}`, {
      agreement_id: agreement.id,
    });
    json(res, 200, { ok: true, item: updatedItem, sent_to: address });
  });

  on("POST", "/api/tasks/:id/cleanup", async (req, res, { params }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    if (!task.worktree_path) return json(res, 400, { error: "task has no worktree" });
    const release = state.backend.releaseWorktree ?? state.backend.cleanup;
    if (!task.terminal_address || !release) {
      json(res, 501, { error: "this backend cannot remove worktrees" });
      return;
    }
    try {
      await release(task.terminal_address);
      state.db.updateTask(task.id, { worktree_path: null });
      state.db.recordMetric("task.worktree_removed", task.id, {});
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, 500, { error: String(err) });
    }
  });

  // Re-check one task's PR/MR now. `force: true` (inbox "force refresh") also
  // re-hands review comments and merge conflicts the loop already pushed, and
  // waits for the hand-off so the caller can report what it did.
  on("POST", "/api/tasks/:id/check-pr", async (req, res, { params, body }) => {
    const task = state.db.getTask(params.id);
    if (!task) return json(res, 404, { error: "task not found" });
    if (task.kind === "review") return json(res, 400, { error: "review tasks have no PR of their own" });
    if (task.kind === "spec") return json(res, 400, { error: "spec tasks have no PR of their own" });
    if (task.kind === "grill") return json(res, 400, { error: "interview tasks have no PR of their own" });
    if (task.kind === "ops") return json(res, 400, { error: "ops tasks have no PR of their own" });
    const hasPrItem = Boolean(state.db.findPrItemForTask(task.id));
    if (!task.branch && !task.pr_url && !hasPrItem) return json(res, 400, { error: "task has no branch or PR URL (dispatch it first)" });
    const force = (body as { force?: unknown } | undefined)?.force === true;
    const report: { delivered: PrDelivery | null } = { delivered: null };
    try {
      const pr = await syncTaskPr(state.db, state.hub, task, {
        backend: state.backend,
        cfg: state.cfg,
        jira: state.jira ?? null,
        force,
        onDelivered: (delivery) => { report.delivered = delivery; },
      });
      json(res, 200, { pr, task: state.db.getTask(task.id), delivered: report.delivered });
    } catch (err) {
      json(res, 500, { error: String(err) });
    }
  });

  // Inbox open: re-check PRs so merged ones are archived before the human looks.
  on("POST", "/api/prs/sync", (_req, res) => {
    const pending = startSyncAllPrs(state.db, state.hub, { backend: state.backend, cfg: state.cfg, jira: state.jira ?? null, knownPrsOnly: true });
    if (pending) void pending.catch(() => undefined);
    json(res, 200, { ok: true, ran: pending !== null });
  });

  // ---- structured agent reports ----
  on("POST", "/api/reports", async (req, res, { body }) => {
    const b = body as {
      task_id?: string;
      terminal?: string;
      kind?: string;
      title?: string;
      body?: string;
      options?: string[];
      contract?: string;
      subtasks?: unknown;
      /** Wait reports (kind "wait"): when to surface the parked work, and why. */
      until_ms?: unknown;
      wake_at?: unknown;
      note?: unknown;
      checklist_status?: unknown;
      /** Passive build progress (kind "progress"): step counter against agent_plan. */
      completed?: unknown;
      total?: unknown;
      current_step?: unknown;
    };
    if (b.kind === "progress") {
      const task = b.task_id ? state.db.getTask(b.task_id) : null;
      if (!task) return json(res, 400, { error: "a progress report needs a valid task_id" });
      const completed = typeof b.completed === "number" && Number.isFinite(b.completed) ? Math.floor(b.completed) : -1;
      const total = typeof b.total === "number" && Number.isFinite(b.total) ? Math.floor(b.total) : 0;
      if (completed < 0 || total <= 0 || completed > total) {
        return json(res, 400, { error: "completed (>= 0) and total (> 0, >= completed) are required" });
      }
      const current_step = typeof b.current_step === "string" && b.current_step.trim() ? b.current_step.trim().slice(0, 200) : undefined;
      const progress = {
        completed,
        total,
        ...(current_step ? { current_step } : {}),
        updated_ms: Date.now(),
      };
      state.db.updateTask(task.id, { progress_json: JSON.stringify(progress) });
      const updated = state.db.getTask(task.id);
      if (updated) state.hub.broadcast("task.updated", updated);
      return json(res, 200, { ok: true, progress });
    }
    if (b.kind === "agreement") {
      const ag = body as {
        task_id?: string;
        headline?: unknown;
        decisions?: unknown;
        out_of_scope?: unknown;
        risks?: unknown;
        recommended_next?: unknown;
      };
      const task = ag.task_id ? state.db.getTask(ag.task_id) : null;
      if (!task) return json(res, 400, { error: "an agreement report needs a valid task_id" });
      const headline = typeof ag.headline === "string" ? ag.headline.trim() : "";
      if (!headline) return json(res, 400, { error: "headline is required" });
      if (!Array.isArray(ag.decisions)) return json(res, 400, { error: "decisions must be an array" });
      const decisions: AgreementDecision[] = [];
      for (const entry of ag.decisions) {
        if (!entry || typeof entry !== "object") continue;
        const d = entry as Record<string, unknown>;
        const domain = typeof d.domain === "string" ? d.domain.trim() : "";
        const summary = typeof d.summary === "string" ? d.summary.trim() : "";
        const decided_by = d.decided_by === "recommended" || d.decided_by === "delegated" ? d.decided_by : "human";
        if (domain && summary) decisions.push({ domain, summary, decided_by });
      }
      const out_of_scope = typeof ag.out_of_scope === "string" ? ag.out_of_scope : "";
      const risks = typeof ag.risks === "string" ? ag.risks : "";
      const rec = ag.recommended_next;
      const recommended_next: AgreementExit | null =
        rec === "finish" || rec === "docs" || rec === "plan" || rec === "build" ? rec : null;
      const { agreement, item } = await state.capture.createAgreement(task.id, {
        headline,
        decisions,
        out_of_scope,
        risks,
        recommended_next,
      });
      return json(res, 200, { ...item, agreement });
    }
    if (b.kind === "plan") {
      const planBody = body as { subtasks?: unknown; contract?: string; human_plan?: string; agent_plan?: unknown };
      const task = b.task_id ? state.db.getTask(b.task_id) : null;
      if (!task || !isPlanningCapable(task)) {
        return json(res, 400, { error: "a plan report needs the task_id of a planning task" });
      }
      if (!b.title?.trim()) return json(res, 400, { error: "title is required" });
      try {
        const mode = effectiveWorkspaceMode(task, state.db);
        const humanPlan = typeof planBody.human_plan === "string" ? planBody.human_plan.trim() : "";
        const agentPlan = validateAgentPlan(planBody.agent_plan);
        if (mode === "multi-repo") {
          if (!planBody.contract?.trim()) return json(res, 400, { error: "title and contract required" });
          const subtasks = validateSubtasks(task.repo_path, planBody.subtasks);
          const item = await state.capture.createPlan(task.id, b.title, {
            ...(humanPlan ? { human_plan: humanPlan } : {}),
            ...(agentPlan.length ? { agent_plan: agentPlan } : {}),
            contract: planBody.contract,
            subtasks,
          });
          return json(res, 200, item);
        }
        if (!humanPlan && !planBody.contract?.trim()) {
          return json(res, 400, { error: "human_plan is required for mono-repo plans" });
        }
        const item = await state.capture.createPlan(task.id, b.title, {
          human_plan: humanPlan || planBody.contract?.trim() || "",
          agent_plan: agentPlan,
          contract: planBody.contract?.trim() ?? "",
          subtasks: [],
        });
        return json(res, 200, item);
      } catch (err) {
        if (err instanceof PlanConflictError) {
          return json(res, 409, {
            error: err.message,
            current_revision_id: err.currentRevisionId,
            current_version: err.currentVersion,
          });
        }
        if (err instanceof PlanError) return json(res, 400, { error: err.message });
        throw err;
      }
    }
    if (!b?.title || !b?.body) return json(res, 400, { error: "title and body required" });
    // A parked wait: the agent stops instead of idling or polling, and Corral
    // surfaces the item (and the task's reminder) at the chosen time.
    if (b.kind === "wait") {
      const until = reminderTime(b.until_ms ?? b.wake_at);
      if (until === null) return json(res, 400, { error: "a wait report needs a future until_ms or wake_at" });
      const item = await state.capture.createStructuredWait({
        taskId: b.task_id ?? null,
        terminal: b.terminal ?? null,
        title: b.title,
        body: b.body,
        untilMs: until,
        note: reminderNote(b.note) ?? "",
      });
      return json(res, 200, item);
    }
    const checklistStatus = parseChecklistStatus(b.checklist_status);
    const item = await state.capture.createStructuredQuestion({
      kind: b.kind ?? "question",
      taskId: b.task_id ?? null,
      terminal: b.terminal ?? null,
      title: b.title,
      body: b.body,
      options: Array.isArray(b.options) ? b.options.filter((o) => typeof o === "string").slice(0, 8) : undefined,
      checklistStatus,
    });
    json(res, 200, item);
  });

  // ---- sessions (live agent sessions) ----
  // `state=all` also returns the sessions the backend already archived: without
  // it the page only ever sees the live set, so older sessions are unreachable.
  // The default stays live-only because the sidebar counts poll this route.
  on("GET", "/api/sessions", async (_req, res, { url }) => {
    const stateFilter = url.searchParams.get("state") ?? "live";
    if (stateFilter !== "live" && stateFilter !== "all") return json(res, 400, { error: "state must be live or all" });
    let sessions: Awaited<ReturnType<WorkerBackend["list"]>> | null = null;
    try {
      sessions = await withDeadline(state.backend.list({ includeFinished: stateFilter === "all" }), BACKEND_LIST_MS, null);
      if (sessions === null) console.error(`corral: session list timed out after ${BACKEND_LIST_MS}ms`);
    } catch (err) {
      // Both cases answer the same 504 below: only the log tells them apart.
      console.error("corral: session list failed", err);
    }
    if (sessions === null) {
      // An empty list would read as "no sessions yet" and hide the failure.
      return json(res, 504, { error: "the agent backend did not answer — the session list is unavailable, try again in a moment" });
    }
    const terminalTaskByAddress = sessions.some((s) => !s.task_id)
      ? new Map(state.db.listTerminals().map((t) => [t.address, t.task_id]))
      : null;
    const taskIds = sessions
      .map((s) => s.task_id ?? terminalTaskByAddress?.get(s.address) ?? null)
      .filter((id): id is string => Boolean(id));
    const tasks = new Map(state.db.getTasksByIds(taskIds).map((t) => [t.id, t]));
    const facts = await sessionFactsFor(
      state,
      sessions.filter((s) => !s.todos?.length).map((s) => s.address),
    );
    const out = sessions.map((s) => {
      const taskId = s.task_id ?? terminalTaskByAddress?.get(s.address) ?? null;
      const task = taskId ? tasks.get(taskId) ?? null : null;
      const todos = s.todos?.length ? s.todos : facts.get(s.address)?.todos;
      return {
        address: s.address,
        name: s.name,
        agent: s.harness ?? s.name,
        task_id: taskId,
        task_title: task ? taskLabel(task) : null,
        status: s.status,
        state: s.state,
        turn: s.turn,
        cwd: s.cwd,
        created_ms: s.created_ms,
        updated_ms: Date.now(),
        exit_code: s.exit_code,
        ...(todos?.length ? { todos } : {}),
      };
    });
    json(res, 200, out);
  });

  on("POST", "/api/terminals/:address/open", async (_req, res, { params }) => {
    const url = state.backend.inspectUrl?.(params.address) ?? null;
    if (!url) return json(res, 200, { ok: true, opened: false });
    // A session a finished task's cleanup deleted (ADR 0012, before ADR 0040)
    // opens on omnigent's "session not found" page: say it is gone instead.
    if (await sessionGone(state.backend, params.address)) {
      return json(res, 200, { ok: true, opened: false, gone: true });
    }
    state.db.recordMetric("session.opened", params.address, { url });
    json(res, 200, { ok: true, opened: false, url });
  });

  const sessionCleanup = state.sessionCleanup ??= new SessionCleanupRunner(state.db, state.backend, {
    hub: state.hub,
    config: state.cfg.sessionCleanup,
  });
  on("GET", "/api/sessions/cleanup", (_req, res) => {
    json(res, 200, sessionCleanup.status());
  });
  on("POST", "/api/sessions/cleanup", async (_req, res, { body }) => {
    try {
      const dryRun = (body as { dryRun?: unknown } | undefined)?.dryRun === true;
      const report = await sessionCleanup.run({ dryRun, trigger: "manual" });
      json(res, 200, report);
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- worker harnesses (dispatch target picker) ----
  on("GET", "/api/harnesses", async (_req, res) => {
    try {
      const harnesses = state.backend.harnesses
        ? await withDeadline(state.backend.harnesses(), BACKEND_HARNESSES_MS, null)
        : Object.keys(state.cfg.agents).map((harness) => ({ harness, agents: [] }));
      if (!harnesses) return json(res, 504, { error: "the worker backend did not answer — try again in a moment" });
      const agents = state.backend.registryAgents
        ? await withDeadline(state.backend.registryAgents(), BACKEND_HARNESSES_MS, harnesses.flatMap((h) => h.agents))
        : harnesses.flatMap((h) => h.agents);
      json(res, 200, { harnesses, agents });
    } catch (err) {
      json(res, 500, { error: String(err) });
    }
  });

  on("GET", "/api/errors", (_req, res) => json(res, 200, errors.list()));

  // ---- model facts (quality, cost, quota, retention — data, never policy) ----
  const modelCatalog = () => mergeCatalog(SHIPPED_CATALOG, state.cfg.models);
  on("GET", "/api/models", (_req, res) => json(res, 200, { models: modelCatalog() }));
  // Local model servers (GPU box): configured providers are probed per request,
  // behind a 2 s probe + 30 s cache. Anything not answering in time is unknown.
  on("GET", "/api/models/availability", async (_req, res) => {
    const providers = Object.keys(state.cfg.omnigent.localProviders ?? {});
    const entries = await Promise.all(providers.map(async (provider): Promise<[string, ModelAvailability]> => {
      const unknown: ModelAvailability = { status: "unknown", models: [] };
      const result = state.backend.providerModels
        ? await withDeadline(state.backend.providerModels(provider).catch(() => unknown), 3000, unknown)
        : unknown;
      return [provider, result];
    }));
    json(res, 200, { providers: Object.fromEntries(entries) });
  });

  // ---- pull requests (where the human is awaited, plus colleagues' PRs) ----
  on("GET", "/api/pulls", (_req, res) => json(res, 200, cachedPulls()));

  on("POST", "/api/pulls/refresh", async (_req, res) => {
    await refreshPulls(state.hub, { repoPaths: state.db.listRepos().map((repo) => repo.path), db: state.db });
    json(res, 200, cachedPulls());
  });

  // Remaining GitHub/GitLab API quota, shown next to the agent quotas on Usage.
  on("GET", "/api/rate-limits", async (_req, res, { url }) => {
    json(res, 200, { limits: await platformRateLimits(url.searchParams.get("refresh") === "1"), fetched_ms: Date.now() });
  });

  // ---- repos ----
  on("GET", "/api/repos", (_req, res) => json(res, 200, state.db.listRepos()));

  // Best-effort repo suggestion for a pasted PR/MR URL. No match is a normal
  // answer: the form keeps the repo the human picked, or the default one.
  on("GET", "/api/repos/match", (_req, res, { url }) => {
    const candidates = state.db.listRepos().map((repo) => ({ ...repo, remotes: gitRemoteUrls(repo.path) }));
    const match = matchRepoForPull(url.searchParams.get("url") ?? "", candidates);
    json(res, 200, { repo_path: match?.path ?? null, repo_name: match?.name ?? null, via: match?.via ?? null });
  });

  on("POST", "/api/repos", (req, res, { body }) => {
    const b = body as { path?: string; name?: string; jira_prefix?: string };
    if (!b?.path) return json(res, 400, { error: "path required" });
    try {
      const toplevel = gitToplevel(b.path);
      const repo = addRepo(state.db, toplevel, {
        name: b.name,
        jiraPrefix: b.jira_prefix ?? null,
        source: "manual",
      });
      if (b.jira_prefix && repo.jira_prefix !== b.jira_prefix) {
        state.db.updateRepo(repo.id, { jira_prefix: b.jira_prefix });
        repo.jira_prefix = b.jira_prefix;
      }
      json(res, 200, repo);
    } catch {
      json(res, 400, { error: `not a git repository: ${b.path}` });
    }
  });

  on("PATCH", "/api/repos/:id", (req, res, { body, params }) => {
    const repo = state.db.getRepo(params.id);
    if (!repo) return json(res, 404, { error: "repo not found" });
    const b = (body ?? {}) as Record<string, unknown>;
    if (b.context !== undefined && b.context !== null && !isContext(b.context)) return json(res, 400, { error: "context must be professional, personal or null" });
    const patch: Partial<Repo> = {};
    if (typeof b.name === "string") patch.name = b.name;
    if (typeof b.jira_prefix === "string" || b.jira_prefix === null) patch.jira_prefix = b.jira_prefix;
    if (b.context !== undefined) patch.context = b.context as Repo["context"];
    state.db.updateRepo(repo.id, patch);
    json(res, 200, state.db.getRepo(repo.id));
  });

  on("DELETE", "/api/repos/:id", (_req, res, { params }) => {
    state.db.deleteRepo(params.id);
    json(res, 200, { ok: true });
  });

  on("POST", "/api/repos/scan", (_req, res) => {
    const added = scanWorkspaceRepos(state.db, state.cfg.workspaceRoots);
    json(res, 200, { added, total: state.db.listRepos().length, roots: state.cfg.workspaceRoots });
  });

  // ---- jira ----
  on("GET", "/api/jira/search", async (_req, res, { url }) => {
    const q = url.searchParams.get("q") ?? state.cfg.jira.jql;
    if (!q) return json(res, 400, { error: "q required (text or JQL)" });
    try {
      const issues = await state.jira.search(q);
      json(
        res,
        200,
        issues.map((i) => jiraImportCandidate(state, i)),
      );
    } catch (err) {
      console.error("corral: jira search failed:", String(err));
      json(res, 502, { error: String(err) });
    }
  });

  // ---- epics ----
  // Concurrency guardrail: a launch past the epic's cap is refused with a queue
  // signal instead of starting another session (ADR 0036).
  const epicCap = (epicId: string) =>
    epicConcurrency(state.db.listEpicTasks(epicId), epicAgents.limits().get(epicId) ?? DEFAULT_MAX_CONCURRENT_TASKS);

  /** Effective cap for every epic: its saved setting, else the default. */
  const epicLimits = () => {
    const limits = epicAgents.limits();
    for (const epic of state.db.listEpics()) if (!limits.has(epic.id)) limits.set(epic.id, DEFAULT_MAX_CONCURRENT_TASKS);
    return limits;
  };

  const epicDetail = (id: string) => {
    const epic = state.db.getEpic(id);
    if (!epic) return null;
    // The board data mirrors Jira: a prompt-created task stays on the Tasks page.
    const allTasks = state.db.listEpicTasks(id);
    const tasks = allTasks.filter((t) => t.jira_key), links = state.db.listEpicLinks(id);
    const tickets = state.db.listEpicTickets(id);
    const design = state.db.latestDesign(id);
    const impacted = impactedTaskIds(state.db, id, { tasks: allTasks, latestVersion: design?.version ?? 1 });
    const views = epicViews(tasks, links, state.db.listActivePrItems(), tickets).map((v) => ({
      ...v,
      impacted: v.has_task ? impacted.has(v.task.id) : false,
    }));
    return {
      epic, tasks, links, views, summary: epicSummary(views),
      design, design_versions: state.db.countDesigns(id),
      amendments: state.db.listAmendments(id, "proposed"),
      agent: epicAgents.view(id, epic),
    };
  };

  on("GET", "/api/epics", (_req, res) => {
    const epics = state.db.listEpics();
    const items = state.db.listActivePrItems();
    const tasksByEpic = new Map<string, Task[]>();
    for (const task of state.db.listAllEpicTasks()) {
      if (!task.epic_id) continue;
      const list = tasksByEpic.get(task.epic_id);
      if (list) list.push(task);
      else tasksByEpic.set(task.epic_id, [task]);
    }
    const linksByEpic = new Map<string, EpicLink[]>();
    for (const link of state.db.listAllEpicLinks()) {
      const list = linksByEpic.get(link.epic_id);
      if (list) list.push(link);
      else linksByEpic.set(link.epic_id, [link]);
    }
    const ticketsByEpic = new Map<string, EpicTicket[]>();
    for (const ticket of state.db.listAllEpicTickets()) {
      const list = ticketsByEpic.get(ticket.epic_id);
      if (list) list.push(ticket);
      else ticketsByEpic.set(ticket.epic_id, [ticket]);
    }
    const agentStates = epicAgents.runStates();
    json(res, 200, epics.map((epic) => ({
      ...epic,
      summary: epicSummary(epicViews(
        tasksByEpic.get(epic.id) ?? [],
        linksByEpic.get(epic.id) ?? [],
        items,
        ticketsByEpic.get(epic.id) ?? [],
      )),
      agent_state: agentStates.get(epic.id) ?? null,
    })));
  });

  on("GET", "/api/epics/:id", (_req, res, { params }) => {
    const detail = epicDetail(params.id);
    if (!detail) return json(res, 404, { error: "epic not found" });
    json(res, 200, detail);
  });

  on("GET", "/api/epics/:id/agent", (_req, res, { params }) => {
    const view = epicAgents.view(params.id);
    if (!view) return json(res, 404, { error: "epic not found" });
    json(res, 200, view);
  });

  on("PUT", "/api/epics/:id/agent", (_req, res, { params, body }) => {
    if (!state.db.getEpic(params.id)) return json(res, 404, { error: "epic not found" });
    try { json(res, 200, epicAgents.configure(params.id, body)); }
    catch (err) { json(res, 400, { error: (err as Error).message }); }
  });

  on("POST", "/api/epics/:id/agent/run", (_req, res, { params, body }) => {
    if (!state.db.getEpic(params.id)) return json(res, 404, { error: "epic not found" });
    let instruction: string;
    try { instruction = parseOneTimeInstruction(body); }
    catch (err) { return json(res, 400, { error: (err as Error).message }); }
    try { json(res, 202, epicAgents.runNow(params.id, instruction)); }
    catch (err) { json(res, 409, { error: (err as Error).message }); }
  });

  const epicRequestSettings = (body: unknown): EpicRequestSettings => {
    const b = (body ?? {}) as { favorite_name?: unknown; favorite?: unknown; repo_path?: unknown };
    const rawFav = b.favorite_name !== undefined ? b.favorite_name : b.favorite;
    if (rawFav !== undefined && typeof rawFav !== "string") throw new EpicRequestError("favorite_name must be a string");
    if (b.repo_path !== undefined && typeof b.repo_path !== "string") throw new EpicRequestError("repo_path must be a string");
    const out: EpicRequestSettings = {};
    if (rawFav !== undefined) out.favorite_name = rawFav;
    if (b.repo_path !== undefined) out.repo_path = b.repo_path;
    return out;
  };

  const epicRequestKind = (body: unknown, defaultKind: "code" | "ops" = "code"): "code" | "ops" => {
    const kind = (body as { kind?: unknown } | null)?.kind;
    if (kind === undefined || kind === null || kind === "") return defaultKind;
    if (kind !== "code" && kind !== "ops") throw new EpicRequestError("kind must be code or ops");
    return kind;
  };

  const epicRequestFailure = (res: ServerResponse, err: unknown) =>
    json(res, err instanceof EpicRequestError ? err.status : 500, { error: String(err instanceof Error ? err.message : err) });

  // Assigning a favorite on an epic saves it as the epic's default and updates
  // compatible open, unstarted epic tasks to run with its conf.
  on("PATCH", "/api/epics/:id", (_req, res, { params, body }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    try {
      const input = epicRequestSettings(body);
      const repos = state.db.listRepos();
      const favorites = state.cfg.favorites ?? [];
      const reviewers = state.cfg.reviewers ?? [];
      const nextRepoPath = input.repo_path !== undefined ? input.repo_path.trim() : (epic.repo_path ?? "");
      let appliedTasks: Task[] = [];
      if (input.favorite_name !== undefined) {
        saveEpicRequestSettings(state.db, epic, {
          favorite_name: input.favorite_name,
          repo_path: nextRepoPath,
        }, favorites);
        if (input.favorite_name.trim()) {
          const updatedEpic = state.db.getEpic(epic.id)!;
          const savedFav = resolveEpicFavorite(updatedEpic, nextRepoPath, favorites, repos);
          if (savedFav) {
            appliedTasks = applyEpicFavoriteToOpenTasks(state.db, epic.id, savedFav, favorites, repos, reviewers);
            for (const t of appliedTasks) state.hub.broadcast("task.updated", t);
          }
        }
      } else {
        const savedName = epic.favorite_name ?? "";
        const compatible = !savedName
          ? ""
          : nextRepoPath
            ? (favoriteForPath(savedName, nextRepoPath, favorites, repos)?.name ?? "")
            : (favorites.some((f) => f.name === savedName) ? savedName : "");
        saveEpicRequestSettings(state.db, epic, {
          favorite_name: compatible,
          repo_path: nextRepoPath,
        }, favorites);
      }
      state.hub.broadcast("epic.updated", state.db.getEpic(epic.id));
      json(res, 200, { ...epicDetail(epic.id)!, applied_tasks: appliedTasks.length });
    } catch (err) { epicRequestFailure(res, err); }
  });

  on("DELETE", "/api/epics/:id", (_req, res, { params }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    const { archivedItemIds, detachedTaskIds } = state.db.deleteEpic(epic.id);
    state.db.recordMetric("epic.deleted", epic.id, {
      key: epic.jira_key,
      detached_tasks: detachedTaskIds.length,
      archived_items: archivedItemIds.length,
    });
    for (const itemId of archivedItemIds) {
      const item = state.db.getItem(itemId);
      if (item) state.hub.broadcast("item.updated", item);
    }
    for (const taskId of detachedTaskIds) {
      const task = state.db.getTask(taskId);
      if (task) state.hub.broadcast("task.updated", task);
    }
    state.hub.broadcast("epic.deleted", { id: epic.id, jira_key: epic.jira_key });
    json(res, 200, { ok: true });
  });

  // One free-form field on the Epic page: every kind of request becomes a
  // tracked task, with the epic's saved dispatch choices. Nothing is launched.
  on("POST", "/api/epics/:id/requests", (_req, res, { params, body }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    const b = (body ?? {}) as { request?: unknown };
    if (typeof b.request !== "string") return json(res, 400, { error: "request required" });
    try {
      const input = epicRequestSettings(body);
      const task = createEpicRequestTask(state.db, epic, {
        request: b.request,
        favorite_name: input.favorite_name ?? epic.favorite_name ?? "",
        repo_path: input.repo_path ?? epic.repo_path ?? "",
        kind: epicRequestKind(body, "ops"),
      }, state.cfg.favorites ?? [], state.cfg.reviewers ?? [], state.cfg.jira?.baseUrl ?? "");
      state.hub.broadcast("task.updated", task);
      state.hub.broadcast("epic.updated", state.db.getEpic(epic.id));
      json(res, 200, task);
    } catch (err) { epicRequestFailure(res, err); }
  });

  // Create an open task linked to the epic with an explicit repository and
  // agent/favorite choice (used by the autonomous epic agent). Never dispatches.
  on("POST", "/api/epics/:id/tasks", (_req, res, { params, body }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    const b = (body ?? {}) as Record<string, unknown>;
    try {
      const input: EpicAgentTaskInput = {
        title: typeof b.title === "string" ? b.title : undefined,
        prompt: typeof b.prompt === "string" ? b.prompt : "",
        repo_path: typeof b.repo_path === "string" ? b.repo_path : (typeof b.repo === "string" ? b.repo : ""),
        favorite: typeof b.favorite === "string" ? b.favorite : (typeof b.favorite_name === "string" ? b.favorite_name : undefined),
        target: typeof b.target === "string" ? b.target : undefined,
        agent: typeof b.agent === "string" ? b.agent : undefined,
        model: typeof b.model === "string" ? b.model : undefined,
        reasoning: typeof b.reasoning === "string" ? b.reasoning : undefined,
        kind: epicRequestKind(body),
        jira_key: typeof b.jira_key === "string" ? b.jira_key : undefined,
        base_branch: typeof b.base_branch === "string" ? b.base_branch : undefined,
      };
      const task = createEpicAgentTask(
        state.db,
        epic,
        input,
        state.cfg.favorites ?? [],
        state.cfg.reviewers ?? [],
        Object.keys(state.cfg.agents ?? {}),
        state.cfg.jira?.baseUrl ?? "",
      );
      state.hub.broadcast("task.updated", task);
      state.hub.broadcast("epic.updated", state.db.getEpic(epic.id));
      json(res, 201, task);
    } catch (err) { epicRequestFailure(res, err); }
  });

  // Create and dispatch a ready synced Jira ticket directly from the Epic page.
  on("POST", "/api/epics/:id/tickets/:jiraKey/launch", async (_req, res, { params, body }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    if (epic.error) return json(res, 409, { error: epic.error });
    const jiraKey = decodeURIComponent(params.jiraKey).trim().toUpperCase();
    const ticket = state.db.getEpicTicket(epic.id, jiraKey);
    if (!ticket) return json(res, 404, { error: "ticket not in epic" });
    const existing = state.db.getTaskByJiraKey(jiraKey);
    if (existing && existing.status !== "archived") {
      return json(res, 409, { error: `a task for Jira ticket ${jiraKey} already exists` });
    }
    const tickets = state.db.listEpicTickets(epic.id);
    const view = epicViews(
      state.db.listEpicTasks(epic.id),
      state.db.listEpicLinks(epic.id),
      state.db.listActivePrItems(),
      tickets,
    ).find((v) => !v.has_task && v.task.jira_key === jiraKey);
    if (!view) return json(res, 404, { error: "ticket not in epic" });
    if (view.state !== "ready") return json(res, 409, { error: `ticket is ${view.state}, only ready tickets can be launched` });

    const concurrency = epicCap(epic.id);
    if (concurrency.at_limit) {
      return json(res, 409, { error: epicCapMessage(concurrency), epic_concurrency_cap: true, concurrency });
    }

    const repos = state.db.listRepos();
    let repoPath: string;
    let conf: ReturnType<typeof resolveEpicLaunchOptions>;
    try {
      if (body !== undefined && body !== null && (typeof body !== "object" || Array.isArray(body))) {
        throw new EpicRequestError("launch body must be an object");
      }
      const b = (body ?? {}) as Record<string, unknown>;
      if (("repo_path" in b && b.repo_path !== undefined && typeof b.repo_path !== "string") ||
          ("repo" in b && b.repo !== undefined && typeof b.repo !== "string")) {
        throw new EpicRequestError("repo_path must be a string");
      }
      const rawRepo = typeof b.repo_path === "string"
        ? b.repo_path
        : (typeof b.repo === "string" ? b.repo : ticket.suggested_repo_path);
      repoPath = resolveAgentRepoPath(rawRepo, repos);
      conf = resolveEpicLaunchOptions({
        epic,
        repoPath,
        body,
        favorites: state.cfg.favorites ?? [],
        repos,
        reviewers: state.cfg.reviewers ?? [],
        configuredAgents: Object.keys(state.cfg.agents ?? {}),
      });
    } catch (err) {
      return epicRequestFailure(res, err);
    }

    const createdTask = createTaskFromEpicTicket(state.db, epic, ticket, repoPath, conf);
    state.hub.broadcast("task.updated", createdTask);
    if (conf.baseBranch === undefined) {
      const createdView = epicViews(
        state.db.listEpicTasks(epic.id),
        state.db.listEpicLinks(epic.id),
        state.db.listActivePrItems(),
        tickets,
      ).find((v) => v.has_task && v.task.id === createdTask.id);
      if (createdView) stackEpicTaskOnPrerequisite(state.db, state.hub, createdView);
    }
    try {
      const result = await dispatchTask(
        state.db, state.cfg, state.backend, state.db.getTask(createdTask.id)!, conf.target, {
          agent: conf.agent,
          model: conf.model,
          reasoning: conf.reasoning,
          review: conf.reviewName,
          jira: state.jira ?? null,
        },
      );
      archiveEpicLaunchItems(state.db, state.hub);
      const latestTask = state.db.getTask(createdTask.id)!;
      state.hub.broadcast("task.updated", latestTask);
      state.hub.broadcast("epic.updated", state.db.getEpic(epic.id));
      json(res, 200, { ...result, task: latestTask });
    } catch (err) {
      state.hub.broadcast("epic.updated", state.db.getEpic(epic.id));
      json(res, 500, { error: String(err), task: state.db.getTask(createdTask.id) });
    }
  });

  // A ready epic task starts only when the human clicks on the Epic page.
  // Readiness is rechecked here: a stale page must not launch a blocked task.
  on("POST", "/api/epics/:id/tasks/:taskId/launch", async (_req, res, { params, body }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    if (epic.error) return json(res, 409, { error: epic.error });
    const linked = state.db.getTask(params.taskId);
    if (linked?.epic_id === epic.id && !linked.jira_key) {
      return json(res, 409, { error: "only Jira tickets can be launched from the epic; dispatch this task from the Tasks page" });
    }
    const tickets = state.db.listEpicTickets(epic.id);
    let view = epicViews(
      state.db.listEpicTasks(epic.id), state.db.listEpicLinks(epic.id), state.db.listActivePrItems(), tickets,
    ).find((v) => v.has_task && v.task.id === params.taskId);
    if (!view) return json(res, 404, { error: "task not in epic" });
    if (view.state !== "ready") return json(res, 409, { error: `task is ${view.state}, only ready tasks can be launched` });
    const concurrency = epicCap(epic.id);
    if (concurrency.at_limit) {
      return json(res, 409, { error: epicCapMessage(concurrency), epic_concurrency_cap: true, concurrency });
    }
    const task = view.task;

    const repos = state.db.listRepos();
    let repoPath: string;
    let conf: ReturnType<typeof resolveEpicLaunchOptions>;
    try {
      if (body !== undefined && body !== null && (typeof body !== "object" || Array.isArray(body))) {
        throw new EpicRequestError("launch body must be an object");
      }
      const b = (body ?? {}) as Record<string, unknown>;
      const hasRepo = "repo_path" in b || "repo" in b;
      const rawRepo = "repo_path" in b ? b.repo_path : b.repo;
      if (hasRepo && rawRepo !== undefined) {
        if (typeof rawRepo !== "string") throw new EpicRequestError("repo_path must be a string");
        repoPath = resolveAgentRepoPath(rawRepo, repos);
      } else {
        repoPath = task.repo_path?.trim() ?? "";
        if (!repoPath) return json(res, 400, { error: "task has no repo — set one on the task before launching" });
      }
      conf = resolveEpicLaunchOptions({
        epic,
        repoPath,
        existingTask: task,
        body,
        favorites: state.cfg.favorites ?? [],
        repos,
        reviewers: state.cfg.reviewers ?? [],
        configuredAgents: Object.keys(state.cfg.agents ?? {}),
      });
    } catch (err) {
      return epicRequestFailure(res, err);
    }

    if (repoPath !== task.repo_path || conf.explicitOverride) {
      const patch: Partial<Task> = {};
      if (repoPath !== task.repo_path) patch.repo_path = repoPath;
      if (conf.explicitOverride) {
        patch.target = conf.target;
        patch.agent = conf.agent;
        patch.model = conf.model;
        patch.reasoning = conf.reasoning;
        patch.review = conf.frozenReview;
        if (conf.baseBranch !== undefined) patch.base_branch = conf.baseBranch;
      }
      state.db.updateTask(task.id, patch);
      state.hub.broadcast("task.updated", state.db.getTask(task.id));
      view = epicViews(
        state.db.listEpicTasks(epic.id), state.db.listEpicLinks(epic.id), state.db.listActivePrItems(), tickets,
      ).find((v) => v.has_task && v.task.id === params.taskId) ?? view;
    }
    if (conf.baseBranch === undefined) {
      stackEpicTaskOnPrerequisite(state.db, state.hub, view);
    }
    try {
      const result = await dispatchTask(
        state.db, state.cfg, state.backend, state.db.getTask(task.id)!, conf.target, {
          agent: conf.agent,
          model: conf.model,
          reasoning: conf.reasoning,
          review: conf.reviewName,
          jira: state.jira ?? null,
        },
      );
      archiveEpicLaunchItems(state.db, state.hub);
      state.hub.broadcast("task.updated", state.db.getTask(task.id));
      state.hub.broadcast("epic.updated", state.db.getEpic(epic.id));
      json(res, 200, result);
    } catch (err) {
      json(res, 500, { error: String(err) });
    }
  });

  on("POST", "/api/epics/:id/orchestrate", async (_req, res, { params, body }) => {
    const detail = epicDetail(params.id);
    if (!detail) return json(res, 404, { error: "epic not found" });
    const request = (body as { request?: unknown } | null)?.request;
    if (typeof request !== "string" || !request.trim() || request.length > 8000) return json(res, 400, { error: "request must be between 1 and 8000 characters" });
    const existingKeys = new Set(detail.views.map((v) => v.task.jira_key).filter(Boolean));
    const tasks = [
      ...detail.views.map((v) => ({ key: v.task.jira_key ?? v.task.id, title: v.task.title, description: v.task.prompt, repo: v.task.repo_path, state: v.state, blockers: v.blockers.filter((b) => !b.satisfied).map((b) => b.key) })),
      ...state.db.listEpicTickets(params.id)
        .filter((t) => !existingKeys.has(t.jira_key))
        .map((t) => ({
          key: t.jira_key,
          title: t.title,
          description: t.description,
          repo: t.suggested_repo_path,
          state: t.jira_status ?? "jira_ticket",
          blockers: detail.links.filter((l) => l.task_key === t.jira_key).map((l) => l.blocked_by_key),
        })),
    ];
    try {
      const proposal = await llmComplete(state.cfg, orchestrationPrompt(DATA_NOT_INSTRUCTIONS, request.trim(), detail.epic, detail.design?.body ?? detail.epic.description, tasks), 180_000);
      json(res, 200, { proposal });
    } catch (err) {
      json(res, 502, { error: `Assistant failed: ${String(err)}` });
    }
  });

  // Import by epic key, or resync when it is already known: the same call.
  const runEpicSync = async (res: ServerResponse, key: string) => {
    if (!state.jira?.configured) return json(res, 400, { error: "Jira is not configured" });
    try {
      const result = await syncEpic(state.db, state.jira, key);
      archiveEpicLaunchItems(state.db, state.hub);
      state.hub.broadcast("epic.updated", result.epic);
      json(res, 200, { ...result, ...epicDetail(result.epic.id) });
    } catch (err) {
      console.error("corral: epic sync failed:", String(err));
      json(res, 502, { error: String(err) });
    }
  };

  on("POST", "/api/epics", async (_req, res, { body }) => {
    const key = String((body as { key?: unknown } | null)?.key ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]+-\d+$/.test(key)) return json(res, 400, { error: "key must be a Jira issue key, e.g. OPS-12" });
    await runEpicSync(res, key);
  });

  // Publish a new design version. The human submitting it is the validation:
  // the version goes into the epic's Jira description, then an assistant
  // proposes amendments for the unstarted tasks (inbox items to apply or reject).
  on("POST", "/api/epics/:id/design", async (_req, res, { body, params }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    const b = body as { body?: unknown; reason?: unknown } | null;
    const text = typeof b?.body === "string" ? b.body.trim() : "";
    if (!text) return json(res, 400, { error: "body required" });
    if (!state.jira?.configured) return json(res, 400, { error: "Jira is not configured" });
    const reason = typeof b?.reason === "string" ? b.reason : "";
    try {
      const design = await reviseDesign(state.db, state.jira, epic, { body: text, reason });
      void proposeAmendments(state.db, state.hub, epic, design.version, reason, DATA_NOT_INSTRUCTIONS, (prompt) => llmComplete(state.cfg, prompt, 180_000))
        .catch((err) => console.error("corral: amendment proposals failed:", String(err)));
      state.hub.broadcast("epic.updated", epic);
      json(res, 200, epicDetail(epic.id));
    } catch (err) {
      if (err instanceof BlockConflict) return json(res, 409, { error: err.message, conflict: true });
      console.error("corral: design revision failed:", String(err));
      json(res, 502, { error: String(err) });
    }
  });

  // The UI holds the inbox item, the API the amendment: both address the same one.
  const amendmentOf = (id: string, byItem: boolean) => (byItem ? state.db.getAmendmentByItem(id) : state.db.getAmendment(id));
  for (const [prefix, byItem] of [["/api/amendments/:id", false], ["/api/items/:id/amendment", true]] as const) {
    on("POST", `${prefix}/apply`, async (_req, res, { params }) => {
      const a = amendmentOf(params.id, byItem);
      if (!a) return json(res, 404, { error: "amendment not found" });
      if (a.status !== "proposed") return json(res, 409, { error: `amendment already ${a.status}` });
      if (!state.jira?.configured) return json(res, 400, { error: "Jira is not configured" });
      try {
        await applyAmendment(state.db, state.hub, state.jira, a);
        json(res, 200, byItem ? state.db.getItem(params.id) : state.db.getAmendment(a.id));
      } catch (err) {
        if (err instanceof BlockConflict) return json(res, 409, { error: err.message, conflict: true });
        json(res, 502, { error: String(err) });
      }
    });

    on("POST", `${prefix}/reject`, (_req, res, { params }) => {
      const a = amendmentOf(params.id, byItem);
      if (!a) return json(res, 404, { error: "amendment not found" });
      if (a.status !== "proposed") return json(res, 409, { error: `amendment already ${a.status}` });
      rejectAmendment(state.db, state.hub, a);
      json(res, 200, byItem ? state.db.getItem(params.id) : state.db.getAmendment(a.id));
    });
  }

  on("POST", "/api/epics/:id/sync", async (_req, res, { params }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    await runEpicSync(res, epic.jira_key);
  });

  on("POST", "/api/jira/import", async (req, res, { body }) => {
    // items carry the fingerprint the user reviewed; bare keys skip that check.
    const b = body as { items?: { key: string; fingerprint?: string; repo_path?: string; base_branch?: string | null; target?: string; agent?: string | null; model?: string | null; reasoning?: string | null }[]; keys?: string[] };
    const items: NonNullable<typeof b.items> = b?.items ?? (b?.keys ?? []).map((key) => ({ key }));
    if (!items.length) return json(res, 400, { error: "items or keys required" });
    const out: { created: Task[]; changed: ReturnType<typeof jiraImportCandidate>[]; skipped: string[]; failed: string[] } =
      { created: [], changed: [], skipped: [], failed: [] };
    for (const item of items) {
      const { key, fingerprint } = item;
      if (state.db.getTaskByJiraKey(key)) {
        out.skipped.push(key); // dedupe by issue key
        continue;
      }
      try {
        const f = jiraImportCandidate(state, await state.jira.getIssue(key));
        if (fingerprint !== undefined && fingerprint !== f.fingerprint) {
          out.changed.push(f); // ticket or repo mapping changed since review
          continue;
        }
        const now = Date.now();
        const task: Task = {
          id: randomUUID(),
          title: f.title,
          prompt: f.prompt,
          repo_path: item.repo_path ?? f.repo_path ?? "",
          target: item.target ?? "",
          target_state: "suggested",
          agent: item.agent?.trim() || null,
          model: item.model?.trim() || null,
          reasoning: item.reasoning?.trim() || null,
          base_branch: item.base_branch?.trim() || null,
          branch: null,
          worktree_path: null,
          assignee: null,
          jira_key: f.jira_key,
          jira_url: f.jira_url,
          jira_parent_key: f.jira_parent_key,
          jira_status: f.jira_status,
          pr_url: null,
          pr_meta: null,
          status: "open",
          terminal_address: null,
          exit_code: null,
          created_ms: now,
          updated_ms: now,
        };
        task.repeat_of = findRepeatOf(task, state.db.listDoneTasksInRepo(task.repo_path));
        state.db.insertTask(task);
        state.db.recordMetric("jira.imported", task.id, { key });
        logTaskEvent(state.db, task.id, "created", `Imported from Jira ${f.jira_key}${repeatNote(state.db, task.repeat_of)}`, {
          source: "jira",
          key: f.jira_key,
          jira_status: f.jira_status,
          repo: task.repo_path || null,
          repeat_of: task.repeat_of,
        });
        state.hub.broadcast("task.updated", task);
        out.created.push(task);
      } catch (err) {
        console.error(`corral: jira import ${key} failed`, err);
        out.failed.push(key);
      }
    }
    json(res, 200, out);
  });

  on("POST", "/api/jira/tasks/:id/done", async (req, res, { body, params }) => {
    const task = state.db.getTask(params.id);
    if (!task?.jira_key) return json(res, 404, { error: "task has no jira key" });
    try {
      const used = await state.jira.markDone(task.jira_key, (body as { transition_id?: string })?.transition_id);
      const reached = used.to?.name ?? used.name ?? "Done";
      state.db.updateTask(task.id, { jira_status: reached });
      state.db.recordMetric("jira.marked_done", task.id, { key: task.jira_key, transition: used.id });
      logTaskEvent(state.db, task.id, "jira", `Marked ${task.jira_key} done (${used.name ?? used.id})`, { key: task.jira_key, transition: used.id });
      const updated = state.db.getTask(task.id);
      state.hub.broadcast("task.updated", updated);
      if (updated?.epic_id) {
        archiveEpicLaunchItems(state.db, state.hub);
        state.hub.broadcast("epic.updated", state.db.getEpic(updated.epic_id));
      }
      json(res, 200, { ok: true, transition: used });
    } catch (err) {
      json(res, 502, { error: String(err) });
    }
  });

  on("POST", "/api/jira/tasks/:id/comment", async (req, res, { body, params }) => {
    const task = state.db.getTask(params.id);
    if (!task?.jira_key) return json(res, 404, { error: "task has no jira key" });
    const text = (body as { text?: string })?.text ?? "";
    if (!text.trim()) return json(res, 400, { error: "text required" });
    try {
      await state.jira.addComment(task.jira_key, text);
      state.db.recordMetric("jira.commented", task.id, { key: task.jira_key });
      logTaskEvent(state.db, task.id, "jira", `Commented on ${task.jira_key}`, { key: task.jira_key, chars: text.length });
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, 502, { error: String(err) });
    }
  });

  // ---- metrics / terminals / config ----
  on("GET", "/api/metrics/summary", (_req, res) => {
    json(res, 200, { by_name: state.db.metricSummary(), recent: state.db.recentMetrics(50) });
  });

  on("GET", "/api/terminals", (_req, res) => json(res, 200, state.db.listTerminals()));

  // ---- usage (Claude Code + Codex local logs) ----
  // The report never waits on a log scan or an external quota service. The UI
  // renders its cards from the first answer and polls while `scanning` is set.
  on("GET", "/api/usage", (_req, res, { url }) => {
    const raw = url.searchParams.get("range") ?? "7d";
    if (!USAGE_RANGES.includes(raw as UsageRange)) return json(res, 400, { error: `range must be one of ${USAGE_RANGES.join(", ")}` });
    const scanner = (state.usage ??= new UsageScanner(defaultSources()));
    const tasks = state.db.listTasks();
    const prices = { ...DEFAULT_PRICES, ...(state.cfg.usage?.prices ?? {}) };
    const prAdditions = (state.prAdditions ??= new PrAdditionsCache()).get(tasks, url.searchParams.get("refresh") === "1");
    void scanner.refresh(url.searchParams.get("refresh") === "1").catch(() => undefined);
    const report = buildReport({
      records: scanner.records(),
      tasks,
      worktrees: state.db.listTaskWorktrees(),
      prices,
      range: raw as UsageRange,
      scanning: scanner.scanning,
    });
    json(
      res,
      200,
      {
        ...report,
        // Epic rollup: exact for child tasks, estimated for agent cycles (ADR 0036).
        by_epic: epicUsageRows({
          records: scanner.records(),
          tasks,
          worktrees: state.db.listTaskWorktrees(),
          epics: state.db.listEpics().map((epic) => ({
            id: epic.id, jira_key: epic.jira_key, title: epic.title, repo_path: epic.repo_path ?? "",
          })),
          cycles: state.db.listEpicAgentCycles(),
          prices,
          since_ms: report.since_ms,
          limits: epicLimits(),
        }).filter((row) => row.total.calls > 0 || row.running_tasks > 0),
        pr_additions: prAdditions,
      },
    );
  });

  // One epic's spend, for the rollup card on the Epic page.
  on("GET", "/api/epics/:id/usage", (_req, res, { params, url }) => {
    const epic = state.db.getEpic(params.id);
    if (!epic) return json(res, 404, { error: "epic not found" });
    const raw = url.searchParams.get("range") ?? "7d";
    if (!USAGE_RANGES.includes(raw as UsageRange)) return json(res, 400, { error: `range must be one of ${USAGE_RANGES.join(", ")}` });
    const scanner = (state.usage ??= new UsageScanner(defaultSources()));
    void scanner.refresh(url.searchParams.get("refresh") === "1").catch(() => undefined);
    const row = epicUsageRows({
      records: scanner.records(),
      tasks: state.db.listTasks(),
      worktrees: state.db.listTaskWorktrees(),
      epics: [{ id: epic.id, jira_key: epic.jira_key, title: epic.title, repo_path: epic.repo_path ?? "" }],
      cycles: state.db.listEpicAgentCycles(epic.id),
      prices: { ...DEFAULT_PRICES, ...(state.cfg.usage?.prices ?? {}) },
      since_ms: usageSince(raw as UsageRange),
      limits: epicLimits(),
    });
    json(res, 200, { range: raw, since_ms: usageSince(raw as UsageRange), generated_ms: Date.now(), scanning: scanner.scanning, epic: row[0] });
  });

  // Quota has its own endpoint: Google can need ~10s to boot a language server,
  // which must not hold up the usage numbers or any other page using them.
  on("GET", "/api/usage/quota", async (_req, res, { url }) => {
    const scanner = (state.usage ??= new UsageScanner(defaultSources()));
    const refresh = url.searchParams.get("refresh") === "1";
    // Like the report, quota never waits on the log scan: a cold pass re-reads
    // hundreds of megabytes of local logs, and the sidebar polls this endpoint
    // on every page, so awaiting it stalled the whole app for seconds. The cards
    // answer from the records the last pass indexed; `scanning` asks for a
    // follow-up poll once the pass has landed.
    void scanner.refresh(refresh).catch(() => undefined);
    const [go, google] = await Promise.all([
      (state.goQuota ??= new GoQuotaCache()).get(refresh),
      (state.googleQuota ??= new GoogleQuotaCache()).get(refresh),
    ]);
    const now = Date.now();
    const prices = { ...DEFAULT_PRICES, ...(state.cfg.usage?.prices ?? {}) };
    const quota = attachQuotaPredictions(
      [claudeQuota(scanner.sources.claudeQuotaDir, now), codexQuota(scanner.codexRateLimits(), now), go, google],
      scanner.records(),
      prices,
      now,
    );
    json(res, 200, { quota, fetched_ms: now, scanning: scanner.scanning });
  });

  on("GET", "/api/config", (_req, res) => {
    const cfg = state.cfg;
    json(res, 200, {
      // Favorites saved before contexts existed read as professional.
      favorites: (cfg.favorites ?? []).map((f) => ({ ...f, context: isContext(f.context) ? f.context : "professional" })),
      reviewers: cfg.reviewers ?? [],
      port: cfg.port,
      host: cfg.host,
      agents: Object.keys(cfg.agents),
      assistant: cfg.assistant[0],
      backend: state.backend.name,
      models: state.cfg.models ?? {},
      interview: state.cfg.interview ?? defaultInterviewSettings(),
      omnigentUrl: cfg.omnigent.baseUrl,
      jiraConfigured: state.jira.configured,
      jiraJql: cfg.jira.jql,
      token: cfg.token.slice(0, 4) + "…", // masked
    });
  });

  on("PUT", "/api/config", (req, res, { body }) => {
    const b = body as { jira?: Record<string, string>; assistant?: string[]; agents?: Record<string, string[]>; favorites?: unknown; models?: unknown; reviewers?: unknown; interview?: unknown };
    if (b.favorites !== undefined) {
      try { b.favorites = parseFavorites(b.favorites); } catch { return json(res, 400, { error: "Invalid favorites" }); }
    }
    if (b.reviewers !== undefined) {
      try { b.reviewers = parseReviewers(b.reviewers); } catch { return json(res, 400, { error: "Invalid reviewers" }); }
    }
    if (b.models !== undefined) {
      try { b.models = parseCatalog(b.models); } catch (err) { return json(res, 400, { error: err instanceof Error ? err.message : String(err) }); }
    }
    if (b.interview !== undefined) {
      try { b.interview = parseInterviewSettings(b.interview); } catch (err) { return json(res, 400, { error: err instanceof Error ? err.message : String(err) }); }
    }
    if (b.jira) Object.assign(state.cfg.jira, b.jira);
    if (b.assistant) state.cfg.assistant = b.assistant;
    if (b.agents) Object.assign(state.cfg.agents, b.agents);
    try {
      const path = join(state.cfg.configDir, "config.json");
      readFileSync(path); // exists?
      const current = JSON.parse(readFileSync(path, "utf8"));
      const merged = { ...current, ...b, jira: { ...current.jira, ...b.jira } };
      writeFileSync(path, JSON.stringify(merged, null, 2) + "\n");
    } catch {
      if (b.favorites !== undefined) return json(res, 500, { error: "Could not save favorites" });
      if (b.reviewers !== undefined) return json(res, 500, { error: "Could not save reviewers" });
      if (b.models !== undefined) return json(res, 500, { error: "Could not save models" });
    }
    if (b.favorites !== undefined) state.cfg.favorites = b.favorites as import("./favorites.ts").Favorite[];
    if (b.reviewers !== undefined) state.cfg.reviewers = b.reviewers as Reviewer[];
    if (b.models !== undefined) state.cfg.models = b.models as import("./model-catalog.ts").ModelCatalog;
    if (b.interview !== undefined) state.cfg.interview = b.interview as InterviewSettings;
    json(res, 200, { ok: true });
  });

  // ---- benchmarks (ADR 0041) ----
  const getBenchmarks = () =>
    (state.benchmarks ??= new BenchmarkRunner(state.db, state.backend, state.hub, state.cfg, { usage: state.usage }));

  on("GET", "/api/benchmarks/suites", (_req, res) => {
    const suites = state.db.listBenchmarkSuites().map((s) => ({
      ...s,
      task_count: state.db.listBenchmarkTasks(s.id).length,
      run_count: state.db.listBenchmarkRuns(s.id).length,
    }));
    json(res, 200, suites);
  });

  on("POST", "/api/benchmarks/suites", (_req, res, { body }) => {
    const b = (body ?? {}) as {
      name?: string;
      description?: string;
      judges?: BenchmarkJudgeConf[];
      default_timeout_ms?: number;
      default_concurrency?: number;
      runs_per_task?: number;
    };
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name) return json(res, 400, { error: "Suite name is required" });
    const now = Date.now();
    const suite = state.db.insertBenchmarkSuite({
      id: randomUUID(),
      name,
      description: typeof b.description === "string" ? b.description.trim() : "",
      judges: Array.isArray(b.judges) ? b.judges : [],
      default_timeout_ms: typeof b.default_timeout_ms === "number" && b.default_timeout_ms >= 10_000 ? b.default_timeout_ms : 900_000,
      default_concurrency: typeof b.default_concurrency === "number" && b.default_concurrency >= 1 ? Math.min(4, Math.floor(b.default_concurrency)) : 2,
      runs_per_task: typeof b.runs_per_task === "number" && b.runs_per_task >= 1 ? Math.min(10, Math.floor(b.runs_per_task)) : 1,
      created_ms: now,
      updated_ms: now,
    });
    json(res, 201, suite);
  });

  on("PATCH", "/api/benchmarks/suites/:id", (_req, res, { body, params }) => {
    const b = (body ?? {}) as {
      name?: string;
      description?: string;
      judges?: BenchmarkJudgeConf[];
      default_timeout_ms?: number;
      default_concurrency?: number;
      runs_per_task?: number;
    };
    const updated = state.db.updateBenchmarkSuite(params.id, {
      name: typeof b.name === "string" ? b.name.trim() : undefined,
      description: typeof b.description === "string" ? b.description.trim() : undefined,
      judges: Array.isArray(b.judges) ? b.judges : undefined,
      default_timeout_ms: typeof b.default_timeout_ms === "number" ? Math.max(10_000, b.default_timeout_ms) : undefined,
      default_concurrency: typeof b.default_concurrency === "number" ? Math.max(1, Math.min(4, Math.floor(b.default_concurrency))) : undefined,
      runs_per_task: typeof b.runs_per_task === "number" ? Math.max(1, Math.min(10, Math.floor(b.runs_per_task))) : undefined,
    });
    if (!updated) return json(res, 404, { error: "Suite not found" });
    json(res, 200, updated);
  });

  on("DELETE", "/api/benchmarks/suites/:id", (_req, res, { params }) => {
    const ok = state.db.deleteBenchmarkSuite(params.id);
    if (!ok) return json(res, 404, { error: "Suite not found" });
    json(res, 200, { ok: true });
  });

  on("GET", "/api/benchmarks/suites/:id/tasks", (_req, res, { params }) => {
    if (!state.db.getBenchmarkSuite(params.id)) return json(res, 404, { error: "Suite not found" });
    json(res, 200, state.db.listBenchmarkTasks(params.id));
  });

  on("POST", "/api/benchmarks/suites/:id/tasks", (_req, res, { body, params }) => {
    if (!state.db.getBenchmarkSuite(params.id)) return json(res, 404, { error: "Suite not found" });
    const b = (body ?? {}) as {
      title?: string;
      prompt?: string;
      repo_path?: string;
      base_sha?: string;
      reference_diff?: string;
      pr_url?: string | null;
      check_command?: string | null;
      judge_notes?: string;
    };
    const title = typeof b.title === "string" ? b.title.trim() : "";
    const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
    const repo_path = typeof b.repo_path === "string" ? b.repo_path.trim() : "";
    const base_sha = typeof b.base_sha === "string" ? b.base_sha.trim() : "";
    if (!title || !prompt || !repo_path || !base_sha) {
      return json(res, 400, { error: "title, prompt, repo_path, and base_sha are required" });
    }
    const now = Date.now();
    const task: BenchmarkTask = {
      id: randomUUID(),
      suite_id: params.id,
      source_task_id: null,
      title,
      prompt,
      repo_path,
      base_sha,
      reference_diff: typeof b.reference_diff === "string" ? b.reference_diff : "",
      pr_url: typeof b.pr_url === "string" && b.pr_url.trim() ? b.pr_url.trim() : null,
      check_command: typeof b.check_command === "string" && b.check_command.trim() ? b.check_command.trim() : null,
      judge_notes: typeof b.judge_notes === "string" ? b.judge_notes.trim() : "",
      attachments: [],
      created_ms: now,
      updated_ms: now,
    };
    json(res, 201, state.db.insertBenchmarkTask(task));
  });

  on("POST", "/api/benchmarks/suites/:id/pin-task", (_req, res, { body, params }) => {
    const b = (body ?? {}) as {
      task_id?: string;
      title?: string;
      base_sha?: string;
      reference_diff?: string;
      check_command?: string | null;
      judge_notes?: string;
    };
    if (!b.task_id) return json(res, 400, { error: "task_id is required" });
    try {
      const snapshot = snapshotTaskForBenchmark(state.db, params.id, b.task_id, {
        title: b.title,
        base_sha: b.base_sha,
        reference_diff: b.reference_diff,
        check_command: b.check_command,
        judge_notes: b.judge_notes,
      });
      json(res, 201, state.db.insertBenchmarkTask(snapshot));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(res, msg.includes("not found") ? 404 : 400, { error: msg });
    }
  });

  on("PATCH", "/api/benchmarks/tasks/:id", (_req, res, { body, params }) => {
    const b = (body ?? {}) as Partial<Pick<BenchmarkTask, "title" | "prompt" | "repo_path" | "base_sha" | "reference_diff" | "check_command" | "judge_notes">>;
    const updated = state.db.updateBenchmarkTask(params.id, {
      title: typeof b.title === "string" ? b.title.trim() : undefined,
      prompt: typeof b.prompt === "string" ? b.prompt.trim() : undefined,
      repo_path: typeof b.repo_path === "string" ? b.repo_path.trim() : undefined,
      base_sha: typeof b.base_sha === "string" ? b.base_sha.trim() : undefined,
      reference_diff: typeof b.reference_diff === "string" ? b.reference_diff : undefined,
      check_command: b.check_command === null ? null : typeof b.check_command === "string" ? (b.check_command.trim() || null) : undefined,
      judge_notes: typeof b.judge_notes === "string" ? b.judge_notes.trim() : undefined,
    });
    if (!updated) return json(res, 404, { error: "Benchmark task not found" });
    json(res, 200, updated);
  });

  on("DELETE", "/api/benchmarks/tasks/:id", (_req, res, { params }) => {
    const ok = state.db.deleteBenchmarkTask(params.id);
    if (!ok) return json(res, 404, { error: "Benchmark task not found" });
    json(res, 200, { ok: true });
  });

  on("GET", "/api/benchmarks/repo-settings", (_req, res) => {
    json(res, 200, state.db.listBenchmarkRepoSettings());
  });

  on("PUT", "/api/benchmarks/repo-settings", (_req, res, { body }) => {
    const b = (body ?? {}) as { repo_path?: string; check_command?: string };
    const repoPath = typeof b.repo_path === "string" ? b.repo_path.trim() : "";
    if (!repoPath) return json(res, 400, { error: "repo_path is required" });
    const checkCommand = typeof b.check_command === "string" ? b.check_command.trim() : "";
    json(res, 200, state.db.setBenchmarkRepoSetting(repoPath, checkCommand));
  });

  on("GET", "/api/benchmarks/runs", (_req, res, { url }) => {
    const suiteId = url.searchParams.get("suite_id") ?? undefined;
    const runs = state.db.listBenchmarkRuns(suiteId).map((r) => ({
      ...r,
      attempts: state.db.listBenchmarkAttempts(r.id),
    }));
    json(res, 200, runs);
  });

  on("POST", "/api/benchmarks/runs", async (_req, res, { body }) => {
    const b = (body ?? {}) as {
      suite_id?: string;
      candidates?: BenchmarkCandidateConf[];
      task_ids?: string[];
      runs_per_task?: number;
      timeout_ms?: number;
      concurrency?: number;
      include_reviewer?: boolean;
      pause_on_quota?: boolean;
    };
    if (!b.suite_id) return json(res, 400, { error: "suite_id is required" });
    try {
      const run = await getBenchmarks().startRun(b.suite_id, {
        candidates: Array.isArray(b.candidates) ? b.candidates : [],
        task_ids: Array.isArray(b.task_ids) ? b.task_ids : undefined,
        runs_per_task: b.runs_per_task,
        timeout_ms: b.timeout_ms,
        concurrency: b.concurrency,
        include_reviewer: b.include_reviewer,
        pause_on_quota: b.pause_on_quota,
      });
      json(res, 201, run);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(res, msg.includes("not found") ? 404 : 400, { error: msg });
    }
  });

  on("GET", "/api/benchmarks/runs/:id", (_req, res, { params }) => {
    const run = state.db.getBenchmarkRun(params.id);
    if (!run) return json(res, 404, { error: "Benchmark run not found" });
    const attempts = state.db.listBenchmarkAttempts(run.id);
    const judgments = state.db.listBenchmarkJudgmentsForRun(run.id);
    json(res, 200, { ...run, attempts, judgments });
  });

  on("POST", "/api/benchmarks/runs/:id/cancel", (_req, res, { params }) => {
    try {
      json(res, 200, getBenchmarks().cancelRun(params.id));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(res, msg.includes("not found") ? 404 : 400, { error: msg });
    }
  });

  on("POST", "/api/benchmarks/runs/:id/resume", async (_req, res, { params }) => {
    try {
      json(res, 200, await getBenchmarks().resumeRun(params.id));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(res, msg.includes("not found") ? 404 : 400, { error: msg });
    }
  });

  on("POST", "/api/benchmarks/runs/:id/rejudge", async (_req, res, { body, params }) => {
    const b = (body ?? {}) as { attempt_id?: string; use_suite_judges?: boolean };
    try {
      json(
        res,
        200,
        await getBenchmarks().rejudgeRun(params.id, {
          attemptId: b.attempt_id,
          useSuiteJudges: b.use_suite_judges,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(res, msg.includes("not found") ? 404 : 400, { error: msg });
    }
  });

  on("POST", "/api/benchmarks/runs/:id/judgments/:judgment_id/retry", async (_req, res, { params }) => {
    try {
      json(res, 200, await getBenchmarks().retryJudgment(params.id, params.judgment_id));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(res, msg.includes("not found") ? 404 : 400, { error: msg });
    }
  });

  on("DELETE", "/api/benchmarks/runs/:id", (_req, res, { params }) => {
    const ok = state.db.deleteBenchmarkRun(params.id);
    if (!ok) return json(res, 404, { error: "Benchmark run not found" });
    json(res, 200, { ok: true });
  });

  on("GET", "/api/benchmarks/suites/:id/leaderboard", (_req, res, { params, url }) => {
    const runId = url.searchParams.get("run_id") ?? null;
    try {
      const board = getBenchmarks().leaderboard(params.id, runId);
      json(res, 200, { ...board, markdown: leaderboardToMarkdown(board) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(res, msg.includes("not found") ? 404 : 400, { error: msg });
    }
  });

  // ---- SSE ----
  on("GET", "/api/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
    state.hub.clients.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    req.on("close", () => {
      clearInterval(ping);
      state.hub.clients.delete(res);
    });
  });

  // ---- static (web/dist) ----
  const distDir = join(process.cwd(), "web", "dist");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;

    // Auth: API requires the token (health + SSE handled below).
    if (path.startsWith("/api/") && path !== "/api/health") {
      const token = tokenOf(req, url);
      if (!state.cfg.token || token !== state.cfg.token) {
        json(res, 401, { error: "unauthorized" });
        return;
      }
    }

    // Route matching
    for (const route of routes) {
      if (route.method !== req.method) continue;
      const m = path.match(route.pattern);
      if (!m) continue;
      const params: Record<string, string> = {};
      route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      let body: unknown;
      if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
        try {
          body = await readBody(req, route.bodyLimit);
        } catch (err) {
          json(res, 400, { error: String(err) });
          return;
        }
      }
      try {
        await route.handler(req, res, { body, params, url });
      } catch (err) {
        json(res, 500, { error: String(err) });
      }
      return;
    }

    // An unmatched API path is a missing endpoint, never a page: answering it
    // with the SPA shell (200 text/html) makes a stale server look like a
    // broken UI and surfaces as a raw "JSON.parse: unexpected character".
    if (path === "/api" || path.startsWith("/api/")) {
      json(res, 404, { error: `unknown endpoint: ${req.method} ${path}` });
      return;
    }

    // Static files
    if (req.method === "GET" || req.method === "HEAD") {
      if (path === "/" && url.searchParams.get("token")) {
        // Bootstrap: ?token=... sets the cookie and cleans the URL.
        res.writeHead(302, {
          "Set-Cookie": `corral_token=${url.searchParams.get("token")}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
          Location: "/",
        });
        res.end();
        return;
      }
      let file = normalize(join(distDir, path));
      if (!file.startsWith(distDir)) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      if (!existsSync(file) || statSync(file).isDirectory()) {
        // Missing hashed assets (e.g. a stale lazy chunk after a rebuild) must
        // 404 instead of receiving the SPA shell with immutable cache headers.
        if (path.startsWith("/assets/")) {
          json(res, 404, { error: "not found" });
          return;
        }
        file = join(distDir, "index.html"); // SPA fallback
      }
      if (existsSync(file)) {
        const ext = extname(file);
        const types: Record<string, string> = {
          ".html": "text/html; charset=utf-8",
          ".js": "text/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".svg": "image/svg+xml",
          ".woff2": "font/woff2",
          ".txt": "text/plain; charset=utf-8",
          ".json": "application/json",
          ".png": "image/png",
          ".ico": "image/x-icon",
        };
        const stat = statSync(file);
        const etag = etagFor(stat.size, stat.mtimeMs);
        const cacheControl = cacheControlFor(path);
        const head = { "Content-Type": types[ext] ?? "application/octet-stream", "Cache-Control": cacheControl, ETag: etag };
        // Revalidation is cheap and keeps a cached shell honest: 304 when the
        // file did not change, a full body when a deploy replaced it.
        if (isFresh(req.headers["if-none-match"], etag)) {
          res.writeHead(304, { "Cache-Control": cacheControl, ETag: etag });
          res.end();
          return;
        }
        res.writeHead(200, head);
        if (req.method === "HEAD") res.end();
        else res.end(readFileSync(file));
        return;
      }
    }

    json(res, 404, { error: "not found" });
  });

  return server;
}
