// Worker seam: one interface for "run an agent and talk to it", so the
// execution base (today omnigent, previously herdr-core) is an adapter, not a
// foundation. Everything above this line is Corral's domain: the inbox, Jira,
// the PR loop, confs/rules.

/** A file that goes to the agent with the first prompt (an image, a PDF, a
 *  text or code file). The backend decides how to deliver it. */
export interface WorkerAttachment {
  filename: string;
  /** MIME type, already checked against the supported set (see attachments.ts). */
  contentType: string;
  data: Uint8Array;
}

/** A sub-agent a session may hand work to: it runs on `harness`, follows `prompt`,
 *  and works in the session's own directory. */
export interface WorkerDelegate {
  /** The name the session calls it by (letters, digits, underscore). */
  name: string;
  /** Short harness id: "claude" | "codex" | … */
  harness: string;
  /** The sub-agent's standing instructions. */
  prompt: string;
}

export interface WorkerStart {
  taskId: string | null;
  /** Display name of the task group, when available. */
  project?: string | null;
  /** Human label for the session (task slug etc.) — null = let the backend
   *  generate a title (untitled tasks). */
  name: string | null;
  /** Source repo directory (or a direct working directory when no git request). */
  repoPath: string;
  /** Worktree request: the backend prepares the worktree (omnigent does it
   *  as part of session creation). null = run in repoPath directly.
   *  existingWorktree: repoPath IS the worktree already (bind mode). */
  git: { branch: string; base: string | null; existingWorktree?: boolean } | null;
  prompt: string;
  /** Files delivered with the prompt. Absent = text only. */
  attachments?: WorkerAttachment[];
  /** Harness id: "claude" | "codex" | "opencode" | … (bare harness by default). */
  harness: string;
  /** Explicit agent choice (omnigent registry name/id) — null = bare harness. */
  agent?: string | null;
  /** Sub-agents the session may delegate to (a delegate reviewer). The backend
   *  picks an agent that can call them, so this excludes an explicit `agent`. */
  delegates?: WorkerDelegate[];
  /** Model pin — null = "let the backend route it" (omnigent smart routing). */
  model: string | null;
  /** Raw per-harness reasoning value — null = backend decides. */
  reasoning: string | null;
  env?: Record<string, string>;
}

export type WorkerTodoStatus = "pending" | "in_progress" | "completed" | "failed" | "skipped";

export interface WorkerTodo {
  content: string;
  status: WorkerTodoStatus;
  activeForm?: string | null;
}

export interface WorkerSession {
  address: string;
  /** Session-reported settings, when available. */
  model?: string | null;
  reasoning?: string | null;
  todos?: WorkerTodo[];
  task_id: string | null;
  name: string | null;
  harness: string | null;
  /** working | blocked | idle | done | error | null */
  status: string | null;
  /** permission | question | auth | null — why it is blocked. */
  blocked_kind: string | null;
  /** live | finished */
  state: string;
  turn: number;
  /** Actual working directory (the worktree, when one was requested). */
  cwd: string;
  created_ms: number;
  exit_code: number | null;
  /** Parent session address in a sub-agent tree (null = top). */
  parent: string | null;
}

export interface WorkerQuestion {
  id: string;
  prompt: string;
  choices: string[];
  multiple: boolean;
}

export interface WorkerElicitation {
  id: string;
  /** permission | question | auth | unknown */
  kind: string;
  /** The prompt / question text shown to the human. */
  prompt: string;
  /** Choice labels when the elicitation offers options. */
  choices: string[];
  /** First requestedSchema property: where a typed answer goes on accept. */
  field?: string | null;
  questions?: WorkerQuestion[];
  persistPattern?: string;
}

export type WorkerEventType = "created" | "status" | "todos" | "finished" | "removed";

export interface WorkerEvent {
  type: WorkerEventType;
  address: string;
  task_id?: string | null;
  /** Present on status events. */
  status?: string | null;
  blocked_kind?: string | null;
  /** Present on status events: outstanding asks needing the human. */
  elicitations?: WorkerElicitation[];
  /** Present on todos events: current native Plan/TODO items. */
  todos?: WorkerTodo[];
  exit_code?: number | null;
  parent?: string | null;
  turn?: number;
}

export interface WorkerEventSubscription {
  stop(): void;
}

export interface WorkerModel { id: string; label: string; reasoning: string[] }

/** Availability of a local model server (the GPU box), when one is configured. */
export interface ModelAvailability {
  /** "up": the server listed its models. "down": it refused or errored.
   *  "unknown": it did not answer in time — never read as down. */
  status: "up" | "down" | "unknown";
  models: string[];
}

/** How the session's last run ended, for a run that stopped without a report. */
export interface WorkerRunOutcome {
  /** message: the agent's closing words. error: the run died on a backend error. */
  kind: "message" | "error";
  text: string;
}

export interface WorkerBackend {
  name: string;

  /** Start an agent for a task (worktrees included when start.git is set). */
  start(start: WorkerStart): Promise<WorkerSession>;
  /** Live sessions by default; `includeFinished` adds the ones the backend
   *  already archived, which is the only way the history stays reachable. */
  list(options?: { includeFinished?: boolean }): Promise<WorkerSession[]>;
  /** Strict lookup propagates backend failures and uses null for a missing session. */
  get(address: string, options?: { strict?: boolean }): Promise<WorkerSession | null>;
  /** Original prompt if the first turn failed before the worker started. */
  initialFailurePrompt?(address: string): Promise<string | null>;
  /** The newest thing in the session when it is the agent's (closing message or
   *  error). null = the human spoke last, or the run stopped mid-work. */
  lastRunOutcome?(address: string): Promise<WorkerRunOutcome | null>;
  /** Recent output (screen + history) as plain text. */
  read(address: string, lines: number): Promise<string>;
  /** Deliver input to a live session (reply to a question). */
  send(address: string, text: string): Promise<void>;
  /** Answer a structured ask (elicitation) directly: accept/decline/cancel. */
  resolveElicitation(
    address: string,
    elicitationId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): Promise<void>;
  kill(address: string): Promise<void>;
  /** Archive a resolved session without deleting its worktree. Backends may
   *  also detach it from any grouping and remove an empty group. */
  archive?(address: string): Promise<void>;
  /** Remove the worktree a finished task created and destroy the session with
   *  it (best effort). Losing the transcript is the caller's explicit choice:
   *  prefer `releaseWorktree` when the backend has it. */
  cleanup?(address: string): Promise<void>;
  /** Remove the worktree a finished task created while keeping the session
   *  readable (archived, not deleted). Inbox items keep a working link to the
   *  agent's transcript. Throws when the worktree is left on disk. */
  releaseWorktree?(address: string): Promise<void>;
  /** Session transcript — for the context drawer and handoff synthesis. */
  history(address: string): Promise<string>;
  /** Session tree: top-level sessions with children (task attribution). */
  tree(): Promise<{ address: string; children: string[] }[]>;
  /** Where to inspect this session in the backend's own UI (null = none). */
  inspectUrl?(address: string): string | null;
  /** Harness dimension of the backend's registry (for target pickers). */
  registryAgents?(): Promise<{ id: string; name: string }[]>;
  harnesses?(): Promise<{ harness: string; agents: { id: string; name: string }[]; models?: WorkerModel[] }[]>;
  /** Probe a local model server (provider id -> base URL lives in config). */
  providerModels?(provider: string): Promise<ModelAvailability>;
  onEvent(cb: (e: WorkerEvent) => void): WorkerEventSubscription;
}
