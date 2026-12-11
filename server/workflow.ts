// Unified composable task workflow helpers (ADR 0042).
// Handles workspace auto-detection (repo / multi-repo / folder), preset
// validation, legacy kind mapping, interview challenge depth & checklist
// defaults, and multi-repo parent aggregation.

import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Hub } from "./capture.ts";
import type { Db } from "./db.ts";
import { gitToplevel, isGitRepo } from "./repos.ts";
import { logTaskEvent } from "./task-events.ts";
import type {
  ChallengeDepth,
  ChallengeDomain,
  ChallengeLevel,
  ChecklistStatusItem,
  ChecklistTemplateItem,
  ChildProgressSummary,
  InterviewSettings,
  Task,
  TaskStage,
  TaskWorkflow,
  WorkflowPreset,
  WorkspaceDetection,
  WorkspaceMode,
} from "./types.ts";

export const CHALLENGE_DOMAINS: ChallengeDomain[] = ["product", "ux", "planning", "technical"];
export const CHALLENGE_LEVELS: ChallengeLevel[] = ["light", "balanced", "deep"];

export const DEFAULT_CHALLENGE_DEPTH: ChallengeDepth = {
  product: "balanced",
  ux: "balanced",
  planning: "balanced",
  technical: "balanced",
};

export const DEFAULT_CHECKLIST: ChecklistTemplateItem[] = [
  { id: "product-goal", domain: "product", aspect: "Problem & goal", prompt: "What user or business outcome defines success, and what is explicitly out of scope?" },
  { id: "product-edge", domain: "product", aspect: "Edge cases", prompt: "What happens on empty, error, partial, or concurrent inputs?" },
  { id: "ux-flow", domain: "ux", aspect: "User flow", prompt: "Where does the user start, what feedback do they see, and how do they recover from errors?" },
  { id: "ux-states", domain: "ux", aspect: "Empty & loading states", prompt: "Are loading, empty, disabled, and worst-case data states handled?" },
  { id: "planning-scope", domain: "planning", aspect: "Rollout & slices", prompt: "Can this ship incrementally or behind a safe fallback, and what is the blast radius?" },
  { id: "planning-verify", domain: "planning", aspect: "Verification", prompt: "Which automated tests and manual checks prove the change works?" },
  { id: "tech-boundaries", domain: "technical", aspect: "Boundaries & data", prompt: "Which API contracts, schemas, or migrations change, and are they backwards-compatible?" },
  { id: "tech-ops", domain: "technical", aspect: "Failure & security", prompt: "What fails if a dependency is slow or untrusted, and how are permissions/inputs validated?" },
];

export function defaultInterviewSettings(): InterviewSettings {
  return {
    default_depth: { ...DEFAULT_CHALLENGE_DEPTH },
    repo_depths: {},
    checklist: DEFAULT_CHECKLIST.map((c) => ({ ...c })),
  };
}

function isChallengeLevel(v: unknown): v is ChallengeLevel {
  return v === "light" || v === "balanced" || v === "deep";
}

export function normalizeChallengeDepth(raw: unknown, fallback: ChallengeDepth = DEFAULT_CHALLENGE_DEPTH): ChallengeDepth {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    product: isChallengeLevel(obj.product) ? obj.product : fallback.product,
    ux: isChallengeLevel(obj.ux) ? obj.ux : fallback.ux,
    planning: isChallengeLevel(obj.planning) ? obj.planning : fallback.planning,
    technical: isChallengeLevel(obj.technical) ? obj.technical : fallback.technical,
  };
}

export function parseInterviewSettings(raw: unknown): InterviewSettings {
  if (!raw || typeof raw !== "object") throw new Error("Invalid interview settings");
  const obj = raw as Record<string, unknown>;
  const default_depth = normalizeChallengeDepth(obj.default_depth, DEFAULT_CHALLENGE_DEPTH);
  const repo_depths: Record<string, ChallengeDepth> = {};
  if (obj.repo_depths && typeof obj.repo_depths === "object" && !Array.isArray(obj.repo_depths)) {
    for (const [path, val] of Object.entries(obj.repo_depths as Record<string, unknown>)) {
      if (path.trim()) repo_depths[path.trim()] = normalizeChallengeDepth(val, default_depth);
    }
  }
  const checklist: ChecklistTemplateItem[] = [];
  if (Array.isArray(obj.checklist)) {
    for (const entry of obj.checklist) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const aspect = typeof item.aspect === "string" ? item.aspect.trim() : "";
      const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
      const domain = CHALLENGE_DOMAINS.includes(item.domain as ChallengeDomain) ? (item.domain as ChallengeDomain) : "technical";
      if (!aspect || !prompt) continue;
      const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `${domain}-${checklist.length + 1}`;
      checklist.push({ id, domain, aspect, prompt });
    }
  }
  return {
    default_depth,
    repo_depths,
    checklist: checklist.length > 0 || Array.isArray(obj.checklist) ? checklist : defaultInterviewSettings().checklist,
  };
}

export function resolveChallengeDepth(settings: InterviewSettings | undefined, repoPath?: string | null, override?: ChallengeDepth | null): ChallengeDepth {
  const base = settings?.default_depth ?? DEFAULT_CHALLENGE_DEPTH;
  const repoOverride = repoPath && settings?.repo_depths ? settings.repo_depths[repoPath] : undefined;
  const merged = repoOverride ? normalizeChallengeDepth(repoOverride, base) : base;
  return override ? normalizeChallengeDepth(override, merged) : merged;
}

/** Detect whether a directory is a single git repo, a multi-repo parent folder, or a plain folder. */
export function detectWorkspace(rawPath: string, db?: Db): WorkspaceDetection {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { exists: false, mode: null, repo_count: 0, repos: [], is_registered: false, canonical_path: "" };
  }
  let canonical = trimmed;
  try {
    const st = statSync(trimmed);
    if (!st.isDirectory()) {
      return { exists: false, mode: null, repo_count: 0, repos: [], is_registered: false, canonical_path: trimmed };
    }
    canonical = realpathSync(trimmed);
  } catch {
    return { exists: false, mode: null, repo_count: 0, repos: [], is_registered: false, canonical_path: trimmed };
  }

  const isRegistered = Boolean(db?.getRepoByPath(trimmed) || db?.getRepoByPath(canonical));
  try {
    const top = realpathSync(gitToplevel(canonical));
    if (top === canonical) {
      return {
        exists: true,
        mode: "repo",
        repo_count: 1,
        repos: [basename(canonical)],
        is_registered: isRegistered,
        canonical_path: canonical,
      };
    }
  } catch {
    /* not a git repo root */
  }

  const repos: string[] = [];
  try {
    for (const entry of readdirSync(canonical)) {
      if (entry.startsWith(".") || entry === "node_modules" || entry === "vendor") continue;
      const sub = join(canonical, entry);
      try {
        if (!statSync(sub).isDirectory()) continue;
        if (!isGitRepo(sub)) continue;
        const top = realpathSync(gitToplevel(sub));
        if (top === realpathSync(sub)) repos.push(entry);
      } catch {
        /* ignore unreadable entries */
      }
    }
  } catch {
    /* ignore */
  }

  if (repos.length > 0) {
    repos.sort();
    return {
      exists: true,
      mode: "multi-repo",
      repo_count: repos.length,
      repos,
      is_registered: isRegistered,
      canonical_path: canonical,
    };
  }

  return {
    exists: true,
    mode: "folder",
    repo_count: 0,
    repos: [],
    is_registered: isRegistered,
    canonical_path: canonical,
  };
}

/** Whether a task participates in the unified workflow (code, spec, grill, grill-docs). */
export function isUnifiedKind(kind?: string | null): boolean {
  return !kind || kind === "code" || kind === "spec" || kind === "grill" || kind === "grill-docs";
}

export function readWorkflow(task: Pick<Task, "kind" | "workflow_json">): TaskWorkflow {
  if (task.workflow_json) {
    try {
      const parsed = JSON.parse(task.workflow_json) as Partial<TaskWorkflow>;
      if (parsed.preset === "direct" || parsed.preset === "plan" || parsed.preset === "interview") {
        return {
          preset: parsed.preset,
          ...(parsed.challenge_depth ? { challenge_depth: normalizeChallengeDepth(parsed.challenge_depth) } : {}),
          ...(parsed.docs_only !== undefined ? { docs_only: Boolean(parsed.docs_only) } : {}),
        };
      }
    } catch {
      /* fall through to kind mapping */
    }
  }
  if (task.kind === "spec") return { preset: "plan" };
  if (task.kind === "grill") return { preset: "interview", docs_only: false };
  if (task.kind === "grill-docs") return { preset: "interview", docs_only: true };
  return { preset: "direct" };
}

export function effectiveWorkspaceMode(task: Pick<Task, "kind" | "workspace_mode" | "repo_path">, db?: Db): WorkspaceMode {
  if (task.workspace_mode === "repo" || task.workspace_mode === "multi-repo" || task.workspace_mode === "folder") {
    return task.workspace_mode;
  }
  if (task.kind === "spec") return "multi-repo";
  if ((task.kind === "grill" || task.kind === "grill-docs") && task.repo_path) {
    return detectWorkspace(task.repo_path, db).mode ?? "folder";
  }
  return "repo";
}

export function effectiveStage(task: Pick<Task, "kind" | "stage" | "status" | "workflow_json">): TaskStage {
  if (task.stage) return task.stage;
  if (task.status === "done" || task.status === "archived") return "done";
  if (task.status === "open") return "draft";
  const preset = readWorkflow(task).preset;
  if (preset === "interview") return "interview";
  if (preset === "plan") return "planning";
  return "building";
}

export function validatePresetForWorkspace(preset: WorkflowPreset, mode: WorkspaceMode): string | null {
  if (preset === "direct" && mode !== "repo") {
    return mode === "multi-repo"
      ? "Direct preset requires a single git repo; multi-repo folders must use Plan or Interview."
      : "Direct preset requires a git repo; plain folders only support Interview.";
  }
  if (preset === "plan" && mode === "folder") {
    return "Plan preset requires a git repo or multi-repo folder; plain folders only support Interview.";
  }
  return null;
}

export function parseChecklistStatus(raw: unknown): ChecklistStatusItem[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ChecklistStatusItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const aspect = typeof e.aspect === "string" ? e.aspect.trim() : "";
    const status = e.status;
    if (!aspect) continue;
    if (status === "open" || status === "discussing" || status === "settled" || status === "na") {
      out.push({ aspect, status });
    }
  }
  return out.length > 0 ? out : null;
}

export function buildChildSummary(children: Task[], openQuestionTaskIds: Set<string>): ChildProgressSummary {
  let done = 0;
  let merged = 0;
  let waiting_question = 0;
  let building = 0;
  let open = 0;
  for (const c of children) {
    if (c.status === "done" || c.status === "archived") {
      done++;
      if (c.outcome === "merged") merged++;
    } else if (openQuestionTaskIds.has(c.id)) {
      waiting_question++;
    } else if (c.status === "dispatched") {
      building++;
    } else {
      open++;
    }
  }
  return { total: children.length, done, merged, waiting_question, building, open };
}

/**
 * Recompute a multi-repo parent's aggregated state when one of its child tasks
 * changes status (ADR 0042 / refines ADR 0023). Transitions the parent from
 * `building` to `done` once every child reaches a terminal state (`done` or
 * `archived`), and broadcasts `task.updated` so the parent progress readout stays live.
 */
export function syncMultiRepoParent(db: Db, hub: Hub, childTask: Task | null | undefined): void {
  if (!childTask?.parent_task_id) return;
  const parent = db.getTask(childTask.parent_task_id);
  if (!parent) return;
  const children = db.listChildTasks(parent.id);
  if (children.length === 0) return;

  const allTerminal = children.every((c) => c.status === "done" || c.status === "archived");
  if (allTerminal && parent.status !== "done" && parent.status !== "archived") {
    db.updateTask(parent.id, { status: "done", stage: "done", outcome: "reported" });
    db.recordMetric("task.done", parent.id, { how: "children_complete", outcome: "reported" });
    logTaskEvent(db, parent.id, "status", `All ${children.length} child tasks completed`, {
      children: children.map((c) => c.id),
    });
  }
  const updatedParent = db.getTask(parent.id);
  if (updatedParent) hub.broadcast("task.updated", updatedParent);
}
