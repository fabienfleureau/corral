// Tasks — dispatch queue grouped by repository.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { filterTasks, groupTasks, harnessLabel, sortRepos, lastHarnessSettings, recentSpecFolders, modelChoices, reasoningChoices } from "../task-page";
import { browserStorage, folderKey, loadSpecFolderUses, rememberSpecFolderUse } from "../spec-folder";
import type { SpecFolderUse } from "../spec-folder";
import type { ModelOption } from "../task-page";
import { api } from "../api";
import { TaskActionsMenu } from "../TaskHistory";
import { MergeTasksDialog } from "../MergeTasksDialog";
import { ForkTaskDialog } from "../ForkTaskDialog";
import { TangentDialog } from "../TangentDialog";
import { PinBenchmarkDialog } from "../PinBenchmarkDialog";
import { mergedFromIds, mergeSelectionError } from "../task-merge";
import { toAttachmentInputs } from "../attachment-input";
import { PromptAttachments } from "../PromptAttachments";
import type { DispatchResult, NewTaskInput } from "../api";
import type { AgentQuota, ChallengeDepth, ChallengeDomain, ChallengeLevel, Context, Favorite, InterviewSettings, JiraSearchResult, ModelAvailability, ModelCatalog, Repo, Reviewer, Task, TaskProgress, TaskStage, WorkflowPreset, WorkspaceDetection } from "../types";
import { modelFactsReport, retentionLabel } from "../model-indicators";
import { usePeakNow } from "../use-peak-now";
import type { HarnessModels, ModelFactsReport, ModelSelection } from "../model-indicators";
import { favoritesFor, repoContext } from "../favorite-context";
import { reviewerBlocked, reviewerBySummary, reviewerOptionLabel } from "../reviewers";
import { errText, formatTs, isPrUrl, prLabel, shortWhen, timeAgo } from "../util";
import { Callout, Chevron, ExternalLinkIcon, MetricChip, Spinner, type MetricTone } from "../ui";
import { batchImportItems } from "../jira-import";
import type { ImportSettings } from "../jira-import";
import { taskFocusFromHash, taskPrefillFromHash } from "../selection-task";
import { repoMismatch } from "../repo-mismatch";
import type { TaskPrefill } from "../selection-task";
import { visiblePins, type QuickJumpRef } from "../pins";
import { usePins } from "../use-pins";
import { PinButton, PinnedStrip, type StripEntry } from "../PinnedStrip";
import { SessionTodosPanel } from "../SessionTodos";
import { taskRef } from "../../../shared/task-id";

const OUTCOME_LABEL: Record<NonNullable<Task["outcome"]>, string> = {
  merged: "PR merged",
  closed: "PR closed",
  reported: "reported",
};

const OUTCOME_TITLE: Record<NonNullable<Task["outcome"]>, string> = {
  merged: "The task's PR merged",
  closed: "The task's PR was closed without merging",
  reported: "The agent reported done; the task had no PR",
};

const STAGE_LABEL: Record<TaskStage, string> = {
  draft: "Draft",
  interview: "Interview",
  agreement: "Agreement",
  planning: "Planning",
  awaiting_approval: "Awaiting approval",
  approved: "Approved",
  building: "Building",
  done: "Done",
};

function parseProgress(raw: string | null | undefined): TaskProgress | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<TaskProgress>;
    if (typeof p.completed === "number" && typeof p.total === "number" && p.total > 0) {
      return { completed: p.completed, total: p.total, current_step: p.current_step, updated_ms: p.updated_ms ?? 0 };
    }
  } catch { /* ignore */ }
  return null;
}

function stageBadge(task: Task): { label: string; title?: string; tone: string } | null {
  if (task.kind === "review" || task.kind === "ops" || task.kind === "analysis") return null;
  const stage: TaskStage | null = task.stage ?? null;
  if (!stage && task.kind !== "spec" && task.kind !== "grill" && task.kind !== "grill-docs") return null;
  const effective: TaskStage = stage ?? (
    task.status === "done" || task.status === "archived"
      ? "done"
      : task.status === "open"
      ? "draft"
      : task.kind === "spec"
      ? "planning"
      : task.kind === "grill" || task.kind === "grill-docs"
      ? "interview"
      : "building"
  );
  if (effective === "building") {
    if (task.child_summary && task.child_summary.total > 0) {
      const s = task.child_summary;
      const label = s.waiting_question > 0
        ? `Building · ${s.waiting_question}/${s.total} waiting`
        : s.merged > 0
        ? `Building · ${s.merged}/${s.total} PRs`
        : `Building · ${s.done}/${s.total} done`;
      return { label, title: `${s.done}/${s.total} child tasks done, ${s.merged} PRs merged`, tone: "stage-building" };
    }
    const prog = parseProgress(task.progress_json);
    if (prog) {
      return {
        label: `Building ${prog.completed}/${prog.total}`,
        title: prog.current_step ? `Current step: ${prog.current_step}` : undefined,
        tone: "stage-building",
      };
    }
  }
  return { label: STAGE_LABEL[effective], tone: `stage-${effective}` };
}

export function TasksPage({ eventVersion, refresh }: { eventVersion: number; refresh: () => void }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [showDoneArchived, setShowDoneArchived] = useState(false);
  const [showImport, setShowImport] = useState(() => {
    // Deep link: #/tasks?import=1 opens the Jira import panel directly.
    const q = window.location.hash.split("?")[1] ?? "";
    return new URLSearchParams(q).get("import") === "1";
  });
  const [repos, setRepos] = useState<Repo[]>([]);
  const [catalog, setCatalog] = useState<Record<string, ModelOption[]>>({});
  const [targets, setTargets] = useState<string[]>([]);
  const [quotas, setQuotas] = useState<AgentQuota[]>([]);
  const [agentOptions, setAgentOptions] = useState<Record<string, { id: string; name: string }[]>>({});
  const [modelFacts, setModelFacts] = useState<ModelCatalog>({});
  const [providerModels, setProviderModels] = useState<Record<string, ModelAvailability>>({});
  const [reviewers, setReviewers] = useState<Reviewer[]>([]);
  /** Something picked elsewhere (an inbox selection, a PR from the Pulls page). */
  const [prefill, setPrefill] = useState<TaskPrefill | null>(() => taskPrefillFromHash(window.location.hash));
  const clearPrefill = useMemo(() => () => setPrefill(null), []);
  /** A link with `#/tasks?task=<id>` focuses this task. */
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(() => taskFocusFromHash(window.location.hash));
  /** Merge mode: rows become pickable and a bar offers to merge the picks. */
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeIds, setMergeIds] = useState<string[]>([]);
  const [mergeDialog, setMergeDialog] = useState(false);
  /** The task a fork or tangent dialog is open on, and what the last one did. */
  const [forkSource, setForkSource] = useState<Task | null>(null);
  const [tangentSource, setTangentSource] = useState<Task | null>(null);
  const [pinSource, setPinSource] = useState<Task | null>(null);
  const [workflowNotice, setWorkflowNotice] = useState<{ kind: "ok" | "warn"; text: string } | null>(null);
  const { pins, togglePin, isPinned } = usePins("corral.taskPins");

  // A deep link (#/tasks?prompt=… or #/tasks?review=…) becomes form state, then
  // leaves the URL so a reload or a shared link does not resurrect a stale one.
  useEffect(() => {
    const read = () => {
      const next = taskPrefillFromHash(window.location.hash);
      const focus = taskFocusFromHash(window.location.hash);
      if (next) {
        setPrefill(next);
        history.replaceState(null, "", "#/tasks");
      }
      setFocusedTaskId(focus);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  useEffect(() => {
    api
      .listHarnesses()
      .then((res) => {
        const list = res.harnesses.map((h) => h.harness);
        setTargets(list);
        setCatalog(Object.fromEntries(res.harnesses.map((h) => [h.harness, h.models ?? []])));
        setAgentOptions(Object.fromEntries(res.harnesses.map((h) => [h.harness, h.agents])));
      })
      .catch(() => undefined);
  }, []);

  // Model facts and local-server availability: a page that cannot read them
  // still renders, the choices just say "no data" / "unknown".
  useEffect(() => {
    api.getModels().then((res) => setModelFacts(res.models)).catch(() => undefined);
    api.getModelAvailability().then((res) => setProviderModels(res.providers)).catch(() => undefined);
    api.getConfig().then((cfg) => setReviewers(cfg.reviewers ?? [])).catch(() => undefined);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.getUsageQuota().then((res) => {
      if (!cancelled) setQuotas(res.quota);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [eventVersion]);

  useEffect(() => {
    api
      .listRepos()
      .then(setRepos)
      .catch(() => setRepos([]));
  }, [eventVersion]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .listTasks()
      .then((list) => {
        if (!cancelled) {
          setTasks(list);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errText(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [eventVersion]);

  const visibleTasks = useMemo(() => filterTasks(tasks, showDoneArchived), [tasks, showDoneArchived]);
  const groups = useMemo(() => groupTasks(visibleTasks), [visibleTasks]);
  const sortedRepos = useMemo(() => sortRepos(repos, tasks), [repos, tasks]);
  const tasksById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const inspectTask = useCallback((taskId: string) => setFocusedTaskId(taskId), []);

  const toggleMergeId = useCallback((taskId: string) => {
    setMergeIds((prev) => (prev.includes(taskId) ? prev.filter((id) => id !== taskId) : [...prev, taskId]));
  }, []);

  const exitMerge = useCallback(() => {
    setMergeMode(false);
    setMergeIds([]);
    setMergeDialog(false);
  }, []);

  const mergeCandidates = useMemo(
    () => mergeIds.map((id) => tasksById.get(id)).filter((task): task is Task => task !== undefined),
    [mergeIds, tasksById],
  );
  const mergeBlocker = mergeSelectionError(mergeCandidates);

  const openFork = useCallback((task: Task) => {
    setWorkflowNotice(null);
    setForkSource(task);
  }, []);

  const openTangent = useCallback((task: Task) => {
    setWorkflowNotice(null);
    setTangentSource(task);
  }, []);

  const toggleTaskPin = useCallback((taskId: string) => {
    togglePin({ kind: "task", id: taskId });
  }, [togglePin]);

  const pinnedEntries = useMemo(() => {
    const visible = visiblePins(pins, (ref) => ref.kind === "task" && tasksById.has(ref.id));
    const toEntry = (ref: QuickJumpRef): StripEntry | null => {
      const task = tasksById.get(ref.id);
      if (!task) return null;
      return {
        ref,
        label: task.title.trim() || firstLine(task.prompt) || "Untitled task",
        badge: task.status,
      };
    };
    return visible.map(toEntry).filter((entry): entry is StripEntry => entry !== null);
  }, [pins, tasksById]);

  // Reveal a task linked from another page: done tasks are hidden by default,
  // and its repo group may be collapsed.
  useEffect(() => {
    if (!focusedTaskId || loading) return;
    const target = tasks.find((task) => task.id === focusedTaskId);
    if (!target) return;
    if ((target.status === "done" || target.status === "archived") && !showDoneArchived) {
      setShowDoneArchived(true);
      return;
    }
    const key = target.repo_path || "";
    setCollapsed((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, [focusedTaskId, tasks, loading, showDoneArchived]);

  useEffect(() => {
    if (!focusedTaskId || loading) return;
    const rows = document.querySelectorAll<HTMLElement>(".task-row[data-task-id]");
    for (const row of rows) {
      if (row.dataset.taskId === focusedTaskId) {
        row.scrollIntoView({ block: "center" });
        break;
      }
    }
  }, [focusedTaskId, tasks, loading, showDoneArchived, collapsed]);

  const toggleGroup = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderGroup = (key: string, members: Task[], label: string) => {
    const open = !collapsed.has(key);
    return (
      <section className="task-group" key={key || "ungrouped"}>
        <div
          className="task-group-head"
          role="button"
          tabIndex={0}
          onClick={() => toggleGroup(key)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") toggleGroup(key);
          }}
        >
          <Chevron open={open} />
          <span className="task-group-title">{label}</span>
          <span className="task-group-stats">
            {GROUP_STATUSES.map(({ status, label: statusLabel, tone }) => {
              const count = members.filter((t) => t.status === status).length;
              return count ? <MetricChip key={status} label={statusLabel} value={count} tone={tone} /> : null;
            })}
          </span>
        </div>
        {open ? (
          <div className="task-group-body">
            {members.map((task) => (
              <TaskRow key={task.id} task={task} focused={task.id === focusedTaskId} pinned={isPinned({ kind: "task", id: task.id })} onTogglePin={toggleTaskPin} onInspect={inspectTask} repos={sortedRepos} targets={targets} quotas={quotas} agentOptions={agentOptions} catalog={catalog} modelFacts={modelFacts} providerModels={providerModels} reviewers={reviewers} version={eventVersion} refresh={refresh} parentTitle={task.parent_task_id ? parentLabel(tasks, task.parent_task_id) : null} repeatTitle={task.repeat_of ? repeatLabel(tasks, task.repeat_of) : null} retryTitle={task.retry_of ? repeatLabel(tasks, task.retry_of) : null} mergedIntoTitles={task.merged_into ? repeatLabel(tasks, task.merged_into) : null} mergedFromTitles={mergedFromIds(task).map((id) => repeatLabel(tasks, id))} forkedFromTitle={task.forked_from ? repeatLabel(tasks, task.forked_from) : null} tangentOfTitle={task.tangent_of ? repeatLabel(tasks, task.tangent_of) : null} onFork={openFork} onTangent={openTangent} onPinBenchmark={(t) => setPinSource(t)} selectable={mergeMode} selected={mergeIds.includes(task.id)} onToggleSelect={toggleMergeId} />
            ))}
          </div>
        ) : null}
      </section>
    );
  };

  return (
    <div className="page tasks-page">
      <div className="page-scroll">
        <div className="page-toolbar">
          <h1 className="page-title">Tasks</h1>
          <div className="toolbar-actions">
            <button
              className="btn"
              aria-pressed={mergeMode}
              title="Pick several tasks on one topic and continue their work as a single task"
              onClick={() => (mergeMode ? exitMerge() : setMergeMode(true))}
            >
              {mergeMode ? "Cancel merge" : "Merge tasks…"}
            </button>
            <button className="btn" onClick={() => setShowImport((v) => !v)}>
              {showImport ? "Close import" : "Import from Jira"}
            </button>
          </div>
        </div>

        {showImport ? <JiraImport repos={sortedRepos} targets={targets} quotas={quotas} agentOptions={agentOptions} catalog={catalog} modelFacts={modelFacts} providerModels={providerModels} onImported={refresh} onClose={() => setShowImport(false)} /> : null}
        <NewTaskForm tasks={tasks} repos={sortedRepos} targets={targets} quotas={quotas} agentOptions={agentOptions} catalog={catalog} modelFacts={modelFacts} providerModels={providerModels} reviewers={reviewers} prefill={prefill} onPrefillHandled={clearPrefill} onDone={refresh} />

        <div className="task-list-controls">
            <label className="check-inline">
              <input
                type="checkbox"
                checked={showDoneArchived}
                onChange={(e) => setShowDoneArchived(e.target.checked)}
              />
              <span>Show done &amp; archived</span>
            </label>
        </div>
        <PinnedStrip
          className="pinned-strip-card"
          pinned={pinnedEntries}
          activeRef={focusedTaskId ? { kind: "task", id: focusedTaskId } : null}
          onSelect={(ref) => inspectTask(ref.id)}
          onUnpin={togglePin}
        />

        {error ? <Callout tone="danger" role="alert" className="page-callout">{error}</Callout> : null}
        {loading && tasks.length === 0 ? (
          <div className="pane-note">
            <Spinner label="Loading…" />
          </div>
        ) : tasks.length === 0 ? (
          <Callout tone="tip" className="empty-state">No tasks yet. Create one or import from Jira.</Callout>
        ) : visibleTasks.length === 0 ? (
          <Callout tone="tip" className="empty-state">All tasks are done or archived. Check “Show done &amp; archived” to view them.</Callout>
        ) : (
          <div className="task-groups">
            {groups.map(([key, members]) =>
              renderGroup(key, members, key ? (repos.find((r) => r.path === key)?.name ?? key) : "No repository"),
            )}
          </div>
        )}

        {mergeMode ? (
          <div className="merge-bar" role="region" aria-label="Merge tasks">
            <span className="merge-bar-count">
              {mergeCandidates.length === 0 ? "Pick two or more tasks on one topic" : `${mergeCandidates.length} selected`}
            </span>
            {mergeCandidates.length > 0 && mergeBlocker ? <span className="muted">{mergeBlocker}</span> : null}
            <span className="merge-bar-actions">
              {mergeIds.length > 0 ? <button className="btn" onClick={() => setMergeIds([])}>Clear</button> : null}
              <button className="btn btn-primary" disabled={mergeBlocker !== null} onClick={() => setMergeDialog(true)}>
                Merge into one task…
              </button>
            </span>
          </div>
        ) : null}
      </div>
      {mergeDialog && mergeCandidates.length >= 2 ? (
        <MergeTasksDialog
          tasks={mergeCandidates}
          onClose={() => setMergeDialog(false)}
          onMerged={(taskId) => {
            exitMerge();
            refresh();
            inspectTask(taskId);
          }}
        />
      ) : null}
      {forkSource ? (
        <ForkTaskDialog
          source={forkSource}
          onClose={() => setForkSource(null)}
          onDone={(taskId, dispatchError) => {
            setForkSource(null);
            refresh();
            setWorkflowNotice(dispatchError
              ? { kind: "warn", text: `Fork created, but it did not start: ${dispatchError}` }
              : { kind: "ok", text: "Fork created." });
            inspectTask(taskId);
          }}
        />
      ) : null}
      {tangentSource ? (
        <TangentDialog
          source={tangentSource}
          onClose={() => setTangentSource(null)}
          onDone={(taskId, dispatchError) => {
            setTangentSource(null);
            refresh();
            setWorkflowNotice(dispatchError
              ? { kind: "warn", text: `Tangent created, but it did not start: ${dispatchError}` }
              : { kind: "ok", text: "Tangent asked — its answer arrives in the inbox." });
            inspectTask(taskId);
          }}
        />
      ) : null}
      {pinSource ? (
        <PinBenchmarkDialog
          task={pinSource}
          onClose={() => setPinSource(null)}
          onPinned={(suiteName) => {
            setPinSource(null);
            setWorkflowNotice({ kind: "ok", text: `Pinned task to benchmark suite "${suiteName}".` });
          }}
        />
      ) : null}
      {workflowNotice ? (
        <Callout
          tone={workflowNotice.kind === "warn" ? "warn" : "insight"}
          role={workflowNotice.kind === "warn" ? "alert" : "status"}
          className="plan-approve-notice"
          actions={<button type="button" className="btn" onClick={() => setWorkflowNotice(null)}>Dismiss</button>}
        >
          <p>{workflowNotice.text}</p>
        </Callout>
      ) : null}
    </div>
  );
}

// ---- one task row ----

function TaskRow({
  task,
  focused,
  pinned,
  onTogglePin,
  onInspect,
  repos,
  targets,
  quotas,
  agentOptions,
  catalog,
  modelFacts,
  providerModels,
  reviewers,
  version,
  refresh,
  parentTitle,
  repeatTitle,
  retryTitle,
  mergedIntoTitles,
  mergedFromTitles,
  forkedFromTitle,
  tangentOfTitle,
  onFork,
  onTangent,
  onPinBenchmark,
  selectable,
  selected,
  onToggleSelect,
}: {
  task: Task;
  /** Focused through `#/tasks?task=<id>`: highlight this row. */
  focused: boolean;
  pinned: boolean;
  onTogglePin: (taskId: string) => void;
  onInspect: (taskId: string) => void;
  /** Title of the spec task this one was created from (multi-repo), or null. */
  parentTitle: string | null;
  /** Label of the done task this one probably repeats, or null. */
  repeatTitle: string | null;
  /** Label of the archived or failed task this one retries, or null. */
  retryTitle: string | null;
  /** Label of the merged task that absorbed this one, or null. */
  mergedIntoTitles: string | null;
  /** Labels of the tasks this one absorbed by merging them. */
  mergedFromTitles: string[];
  /** Label of the task this one forks, or null. */
  forkedFromTitle: string | null;
  /** Label of the task this tangent answers, or null. */
  tangentOfTitle: string | null;
  /** Open the fork dialog: a second attempt on its own branch and PR. */
  onFork: (task: Task) => void;
  /** Open the tangent dialog: a read-only side question. */
  onTangent: (task: Task) => void;
  /** Pin a completed code task into a benchmark suite. */
  onPinBenchmark: (task: Task) => void;
  /** Merging: rows can be picked instead of opened. */
  selectable: boolean;
  selected: boolean;
  onToggleSelect: (taskId: string) => void;
  repos: Repo[];
  targets: string[];
  quotas: AgentQuota[];
  agentOptions: Record<string, { id: string; name: string }[]>;
  catalog: Record<string, ModelOption[]>;
  modelFacts: ModelCatalog;
  providerModels: Record<string, ModelAvailability>;
  reviewers: Reviewer[];
  /** SSE-driven counter: an open history refetches when the task moves. */
  version: number;
  refresh: () => void;
}) {
  const now = usePeakNow();
  const [showDispatch, setShowDispatch] = useState(task.status === "open" || (task.status === "dispatched" && !task.terminal_address));
  const [editingPrompt, setEditingPrompt] = useState(false);
  const [prompt, setPrompt] = useState(task.prompt);
  const [baseBranch, setBaseBranch] = useState(task.base_branch ?? "");
  const [target, setTarget] = useState(task.target || "claude");
  const [model, setModel] = useState(task.model ?? "");
  const [reasoning, setReasoning] = useState(task.reasoning ?? "");
  const [agent, setAgent] = useState(task.agent ?? "");
  const [reviewName, setReviewName] = useState(() => reviewerBySummary(task.review, reviewers)?.name ?? "");
  const [useWorktree, setUseWorktree] = useState(true);
  const [dispatchResult, setDispatchResult] = useState<DispatchResult | null>(null);
  const [showComment, setShowComment] = useState(false);
  const [commentText, setCommentText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setShowDispatch(task.status === "open" || (task.status === "dispatched" && !task.terminal_address));
  }, [task.status, task.terminal_address]);

  useEffect(() => {
    if (task.status !== "open") return;
    setTarget(task.target || "claude");
    setModel(task.model ?? "");
    setReasoning(task.reasoning ?? "");
    setAgent(task.agent ?? "");
    setReviewName(reviewerBySummary(task.review, reviewers)?.name ?? "");
  }, [task.status, task.target, task.agent, task.model, task.reasoning, task.review, reviewers]);

  const run = async (label: string, fn: () => Promise<unknown>, okMsg?: string) => {
    if (busy) return;
    setBusy(label);
    setError(null);
    setMsg(null);
    try {
      await fn();
      if (okMsg) setMsg(okMsg);
      refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const review = task.kind === "review";
  const spec = task.kind === "spec";
  // Reviews, specs and interviews have no editable worktree or base branch.
  // A docs interview may still get a worktree at dispatch when its folder is a git repo.
  const inPlace = review || spec || task.kind === "grill" || task.kind === "grill-docs";
  const rowTargets = targets;
  const selectedTarget = rowTargets.includes(target) ? target : rowTargets[0] ?? "";

  const dispatch = async () => {
    if (busy) return;
    setBusy("dispatch");
    setError(null);
    setMsg(null);
    try {
      const base = baseBranch.trim() || null;
      if (!inPlace && base !== task.base_branch) await api.patchTask(task.id, { base_branch: base });
      const result = await api.dispatchTask(task.id, {
        target: selectedTarget,
        use_worktree: inPlace ? false : useWorktree,
        agent: agent || null,
        model: model.trim() || null,
        reasoning: reasoning.trim() || null,
        review: inPlace ? null : reviewName || null,
      });
      setDispatchResult(result);
      setShowDispatch(false);
      refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const savePrompt = async () => {
    if (busy) return;
    setBusy("prompt");
    setError(null);
    try {
      await api.patchTask(task.id, { prompt });
      setEditingPrompt(false);
      refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const submitComment = async () => {
    if (!commentText.trim()) return;
    await run("comment", () => api.jiraComment(task.id, commentText), "Comment added.");
    setCommentText("");
    setShowComment(false);
  };

  const rowLabel = task.title || firstLine(task.prompt) || "Untitled task";

  return (
    <div
      className={`task-row${focused ? " task-row-focused" : ""}${selected ? " task-row-selected" : ""}`}
      data-task-id={task.id}
      onClick={(event) => {
        if (!selectable) {
          onInspect(task.id);
          return;
        }
        // Picking is the row's action while merging; its controls keep theirs.
        if ((event.target as HTMLElement).closest("button, a, input, select, textarea, label")) return;
        onToggleSelect(task.id);
      }}
    >
      {selectable ? (
        <input
          type="checkbox"
          className="merge-pick"
          checked={selected}
          aria-label={`Merge ${rowLabel}`}
          onChange={() => onToggleSelect(task.id)}
        />
      ) : null}
      <div className="task-main">
        <div className="task-title">
          {task.title ? (
            <span>{task.title}</span>
          ) : (
            <span className="muted" title="Title comes from the agent session once dispatched">
              {firstLine(task.prompt) || "Untitled task"}
            </span>
          )}
          <PinButton pinned={pinned} label={rowLabel} onToggle={() => onTogglePin(task.id)} />
          {task.jira_key && task.jira_url ? (
            <a href={task.jira_url} target="_blank" rel="noreferrer" className="meta-link" title={task.jira_url} onClick={(e) => e.stopPropagation()}>
              {task.jira_key}
              <ExternalLinkIcon />
            </a>
          ) : null}
        </div>
        <div className="task-sub">
          <span className={`badge status-${task.status}`} title={task.worktree_path ? `Worktree: ${task.worktree_path}` : undefined}>{task.status}</span>
          {(() => {
            const sb = stageBadge(task);
            return sb ? <span className={`badge badge-stage ${sb.tone}`} title={sb.title}>{sb.label}</span> : null;
          })()}
          <TaskIdButton id={task.id} />
          {task.outcome ? <span className={`badge outcome-${task.outcome}`} title={OUTCOME_TITLE[task.outcome]}>{OUTCOME_LABEL[task.outcome]}</span> : null}
          {task.reminder_until_ms ? (
            <span
              className={`badge ${task.reminder_until_ms > now.getTime() ? "badge-reminder" : "badge-reminder badge-reminder-due"}`}
              title={task.reminder_note ? `${task.reminder_note} · ${formatTs(task.reminder_until_ms)}` : formatTs(task.reminder_until_ms)}
            >
              {task.reminder_until_ms > now.getTime() ? `reminder ${shortWhen(task.reminder_until_ms)}` : "reminder due"}
            </span>
          ) : null}
          {review ? <span className="badge badge-review" title="Reviews the linked PR/MR; comments are published after your approval">review</span> : null}
          {review && task.review_outcome === "published" ? <span className="badge badge-ready" title="You approved comments and the agent reported the review done">comments published</span> : null}
          {review && task.review_outcome === "skipped" ? <span className="badge badge-mute" title="Declined, or the publish question was closed without a reply: no comments were approved">comments not published</span> : null}
          {task.kind === "grill" || task.kind === "grill-docs" ? <span className="badge badge-review">{task.kind === "grill" ? "grill" : "grill with docs"}</span> : null}
          {spec ? <span className="badge badge-review" title="Writes the contract between the sub-projects in repo_path; approving its plan in the inbox creates and dispatches one task per sub-project">multi-repo spec</span> : null}
          {parentTitle ? <span className="badge badge-review" title="Created from a multi-repo plan; the contract is appended to this task's prompt">from {parentTitle}</span> : null}
          {task.retry_of && retryTitle ? (
            <a href={`#/tasks?task=${encodeURIComponent(task.retry_of)}`} className="badge badge-mute" title="Same label as a task archived or failed in the 24 hours before this one was created">
              retry of {retryTitle}
            </a>
          ) : null}
          {task.repeat_of && repeatTitle ? (
            <a href={`#/tasks?task=${encodeURIComponent(task.repeat_of)}`} className="badge badge-warn" title="A done task in this repo has a near-identical label: the same problem may be back">
              probable repeat of {repeatTitle}
            </a>
          ) : null}
          {task.merged_into && mergedIntoTitles ? (
            <a href={`#/tasks?task=${encodeURIComponent(task.merged_into)}`} className="badge badge-mute" title="Merged into another task: its work is summarized in that task's description">
              merged into {mergedIntoTitles}
            </a>
          ) : null}
          {task.forked_from && forkedFromTitle ? (
            <a href={`#/tasks?task=${encodeURIComponent(task.forked_from)}`} className="badge badge-review" title="A second attempt at another task's work: it branches from that task's branch and opens its own PR">
              fork of {forkedFromTitle}
            </a>
          ) : null}
          {task.tangent_of && tangentOfTitle ? (
            <a href={`#/tasks?task=${encodeURIComponent(task.tangent_of)}`} className="badge badge-mute" title="A read-only side question asked next to that task; its answer is reported here">
              tangent on {tangentOfTitle}
            </a>
          ) : null}
          {mergedFromTitles.length > 0 ? (
            <a href={`#/tasks?task=${encodeURIComponent(task.id)}`} className="badge badge-review" title={`Merged from: ${mergedFromTitles.join(" · ")}`}>
              merges {mergedFromTitles.length} {mergedFromTitles.length === 1 ? "task" : "tasks"}
            </a>
          ) : null}
          {task.target ? <span className="badge badge-target">{task.target}</span> : null}
          {task.attachment_count ? <span className="badge badge-target" title="Files sent to the agent with the prompt">{task.attachment_count} {task.attachment_count === 1 ? "attachment" : "attachments"}</span> : null}
          {task.terminal_address ? <>
            <span className="muted">Model: {task.session_model || "Unknown"}</span>
            <span className="muted">Reasoning: {task.session_reasoning || "Unknown"}</span>
          </> : null}
          {task.branch ? <span className="mono">{task.branch}</span> : null}
          {task.review ? <span className="mono muted" title="Review command (frozen at dispatch)">review: {task.review}</span> : null}
          {task.pr_url ? (
            <a href={task.pr_url} target="_blank" rel="noreferrer" className="pr-pill" title={task.pr_url}>
              {prLabel(task.pr_url)}
              <ExternalLinkIcon />
            </a>
          ) : null}
          {task.terminal_address ? (
            <button className="btn" onClick={() => void run("session", async () => {
              const result = await api.openSession(task.terminal_address!);
              if (result.url) window.open(result.url, "_blank", "noopener");
            })} disabled={busy !== null}>Open session</button>
          ) : null}
          <TaskActionsMenu
            task={task}
            version={version}
            disabled={busy !== null}
            onFork={onFork}
            onTangent={onTangent}
            extraItems={
              task.status === "done" && (task.kind ?? "code") === "code"
                ? [{
                    label: "Pin to benchmark suite…",
                    onSelect: () => onPinBenchmark(task),
                    title: "Snapshot this task's prompt, base commit SHA, and reference diff into a benchmark suite",
                  }]
                : []
            }
          />
          <span className="time muted" title={formatTs(task.updated_ms)}>
            {timeAgo(task.updated_ms)}
          </span>
        </div>
        {task.session_todos?.length ? (
          <div className="task-todos-wrap" onClick={(e) => e.stopPropagation()}>
            <SessionTodosPanel todos={task.session_todos} collapsible />
          </div>
        ) : null}
        {task.status === "open" || (!task.repo_path && task.status !== "archived") ? (
          <div className="task-sub">
            <label className="field-inline">
              <span>Repo</span>
              <select
                value={task.repo_path || ""}
                onChange={(e) => {
                  const path = e.target.value;
                  if (path && path !== task.repo_path) void run("repo", () => api.patchTask(task.id, { repo_path: path }), "Repo updated.");
                }}
                disabled={busy !== null}
              >
                <option value="" disabled>{repos.length ? "assign a repo…" : "no repos registered (Settings)"}</option>
                {task.repo_path && !repos.some((r) => r.path === task.repo_path) ? (
                  <option value={task.repo_path}>{task.repo_path} (not registered)</option>
                ) : null}
                {repos.map((r) => (
                  <option key={r.id} value={r.path}>
                    {r.name} — {r.path}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}
        {dispatchResult ? (
          <div className="task-sub">
            <span className="inline-ok">Dispatched</span>
            {dispatchResult.branch ? <span className="mono">branch: {dispatchResult.branch}</span> : null}
            <span className="mono">terminal: {dispatchResult.address}</span>
          </div>
        ) : null}
        {msg ? <div className="inline-ok">{msg}</div> : null}
        {error ? <div className="inline-error">{error}</div> : null}

        {showDispatch ? (
          <div className="inline-form">
            {!task.repo_path ? (
              <div className="inline-error">Assign a repo before dispatching.</div>
            ) : null}
            {editingPrompt ? (
              <>
                <textarea aria-label="Task prompt" className="comment-input" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
                <button className="btn" onClick={() => void savePrompt()} disabled={busy !== null}>Save prompt</button>
                <button className="btn" onClick={() => { setPrompt(task.prompt); setEditingPrompt(false); }} disabled={busy !== null}>Cancel</button>
              </>
            ) : (
              <>

                <button className="btn" onClick={() => { setPrompt(task.prompt); setEditingPrompt(true); }} disabled={busy !== null}>Modify prompt</button>
              </>
            )}
            <label className="field-inline">
              <span>Harness</span>
              <select value={selectedTarget} onChange={(e) => { setTarget(e.target.value); setAgent(""); setModel(e.target.value === task.target ? task.model ?? "" : ""); setReasoning(e.target.value === task.target ? task.reasoning ?? "" : ""); }}>
                {rowTargets.length === 0 ? <option value="">No configured harnesses</option> : null}
                {rowTargets.map((t) => (
                  <option key={t} value={t}>
                    {harnessLabel(t, quotas)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-inline">
              <span>Agent</span>
              <select value={agent} onChange={(e) => setAgent(e.target.value)}>
                <option value="">— none (bare harness) —</option>
                {agent && !(agentOptions[selectedTarget] ?? []).some((a) => a.id === agent) ? <option value={agent}>{agent} (unavailable for this harness)</option> : null}
                {(agentOptions[selectedTarget] ?? []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            {inPlace ? null : <label className="field-inline">
              <span>Reviewer</span>
              <select value={reviewName} onChange={(e) => setReviewName(e.target.value)}>
                <option value="">— none —</option>
                {reviewName && !reviewers.some((r) => r.name === reviewName) ? <option value={reviewName}>{reviewName} (unavailable)</option> : null}
                {reviewers.map((r) => <option key={r.name} value={r.name} disabled={reviewerBlocked(r, selectedTarget, agent)}>{reviewerOptionLabel(r, selectedTarget, agent)}</option>)}
              </select>
            </label>}
            <ModelSettings models={catalog[selectedTarget] ?? []} model={model} reasoning={reasoning} setModel={setModel} setReasoning={setReasoning} fieldClass="field-inline" />
            <ModelFactsLine report={modelFactsReport({
              selection: { harness: selectedTarget, model, reasoning },
              catalog: modelFacts,
              quota: quotas,
              harnesses: harnessModels(catalog),
              context: repoContext(repos, task.repo_path),
              providers: providerModels,
              now,
            })} />
            {inPlace ? null : <>
            <label className="field-inline">
              <span>Base branch (optional)</span>
              <input value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} placeholder="Default branch" disabled={busy !== null} />
            </label>
            <button className="btn" onClick={() => void run("base", () => api.patchTask(task.id, { base_branch: baseBranch.trim() || null }), "Base branch saved.")} disabled={busy !== null || (baseBranch.trim() || null) === task.base_branch}>Save base branch</button>
            <label className="check-inline">
              <input
                type="checkbox"
                checked={task.kind === "grill-docs" || useWorktree}
                disabled={task.kind === "grill-docs"}
                onChange={(e) => setUseWorktree(e.target.checked)}
              />
              <span>Create worktree</span>
            </label>
            </>}
            <button
              className="btn btn-primary"
              onClick={() => void dispatch()}
              disabled={busy !== null || editingPrompt || !task.repo_path || !selectedTarget || (!!agent && !(agentOptions[selectedTarget] ?? []).some((a) => a.id === agent))}
            >
              {busy === "dispatch" ? <Spinner /> : null}
              {busy === "dispatch" ? "Dispatching…" : "Dispatch"}
            </button>
          </div>
        ) : null}

        {showComment ? (
          <div className="inline-form">
            <textarea
              className="comment-input"
              rows={2}
              placeholder="Comment for the Jira issue…"
              value={commentText}
              onChange={(e) => setCommentText(e.target.value)}
            />
            <div className="inline-form-foot">
              <button className="btn btn-primary" onClick={() => void submitComment()} disabled={busy !== null || !commentText.trim()}>
                {busy === "comment" ? <Spinner /> : null}
                Comment
              </button>
              <button className="btn" onClick={() => setShowComment(false)} disabled={busy !== null}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="task-actions">
        {task.status === "open" ? <button className="btn" disabled={busy !== null} onClick={() => void run("cancel", () => api.patchTask(task.id, { status: "archived" }))}>Cancel task</button> : null}
        {task.status === "dispatched" && !!task.terminal_address ? <button
          className="btn"
          onClick={() => setShowDispatch((v) => !v)}
          disabled={busy !== null}
          title="Already dispatched"
        >
          Dispatched
        </button> : null}
        {task.jira_key ? (
          <>
            <button
              className="btn"
              onClick={() => void run("done", () => api.jiraDone(task.id), "Marked done in Jira.")}
              disabled={busy !== null}
            >
              {busy === "done" ? "Working…" : "Mark done"}
            </button>
            <button className="btn" onClick={() => setShowComment((v) => !v)} disabled={busy !== null}>
              Add comment
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function FavoritesTitle({ context }: { context: Context | null }) {
  return <span>Favorites{context ? <> <span className="badge badge-mute">{context}</span></> : null}</span>;
}

/** Harness catalogs as the indicators expect them (empty models = not reported). */
function harnessModels(catalog: Record<string, ModelOption[]>): HarnessModels[] {
  return Object.entries(catalog).map(([harness, models]) => ({ harness, models }));
}

/** Every fact and warning for a choice, one line, full detail in the tooltip. */
export function ModelFactsLine({ report }: { report: ModelFactsReport }) {
  const asOf = report.indicators.find((row) => row.key === "asOf")?.value;
  return (
    <div className="model-facts" title={report.title}>
      <span className="model-facts-label">Model facts</span>
      <span className={`model-facts-values${report.hasFacts ? "" : " muted"}`}>{report.summary}</span>
      {report.peak ? <span className="badge badge-peak" title={`Peak hours: the rate is doubled until ${report.peak.until}`}>2× peak until {report.peak.until}</span> : null}
      {report.retention ?
        <span className={`badge retention-${report.retention}`} title={`Data retention: ${retentionLabel(report.retention)}`}>retention {retentionLabel(report.retention)}</span> : null}
      {report.warnings.map((warning) => (
        <span key={warning.key} className="badge badge-warn" title={warning.message}>⚠ {warning.label}</span>
      ))}
      {asOf ? <span className="model-facts-asof">as of {asOf}</span> : null}
    </div>
  );
}

/** A saved combination with its facts: one click still picks exactly it. */
function FavoriteChip({ favorite, disabled, report, onPick }: { favorite: Favorite; disabled: boolean; report: ModelFactsReport; onPick: () => void }) {
  return (
    <button
      type="button"
      className="chip chip-favorite"
      disabled={disabled}
      title={disabled ? `Harness unavailable\n${report.title}` : report.title}
      onClick={onPick}
    >
      <span className="chip-name">{favorite.name}</span>
      <span className="chip-facts">{report.summary}</span>
      {report.peak ? <span className="badge badge-peak" title={`Peak hours: the rate is doubled until ${report.peak.until}`}>2× peak</span> : null}
      {report.retention ? <span className={`badge retention-${report.retention}`} title={`Data retention: ${retentionLabel(report.retention)}`}>{retentionLabel(report.retention)}</span> : null}
      {report.warnings.map((warning) => (
        <span key={warning.key} className="badge badge-warn" title={warning.message}>⚠ {warning.label}</span>
      ))}
    </button>
  );
}

// ---- new task form ----

function parentLabel(tasks: Task[], id: string): string {
  const parent = tasks.find((t) => t.id === id);
  return parent ? (parent.title.trim() || firstLine(parent.prompt) || "spec") : "plan";
}

/** Status chips in a repo group's header, in lifecycle order. */
const GROUP_STATUSES: readonly { status: Task["status"]; label: string; tone: MetricTone }[] = [
  { status: "open", label: "open", tone: "warn" },
  { status: "dispatched", label: "in progress", tone: "accent" },
  { status: "done", label: "done", tone: "ok" },
  { status: "archived", label: "archived", tone: "neutral" },
];

function repeatLabel(tasks: Task[], id: string): string {
  const done = tasks.find((t) => t.id === id);
  const label = done ? (done.title.trim() || firstLine(done.prompt)) : "";
  if (!label) return "an earlier task";
  return label.length > 60 ? `${label.slice(0, 59)}…` : label;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0].slice(0, 120);
}

/** Short reference plus click-to-copy full id, so a task can be cited by id. */
function TaskIdButton({ id }: { id: string }) {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  const [announcement, setAnnouncement] = useState("");
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);

  const copy = async () => {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(id);
        ok = true;
      } else ok = copyWithExecCommand(id);
    } catch {
      ok = copyWithExecCommand(id);
    }
    const message = ok ? "Task ID copied" : "Could not copy task ID";
    // VoiceOver skips a repeat announcement from the same live region.
    setAnnouncement((previous) => previous.replace(/\u00a0$/, "") === message ? `${message}\u00a0` : message);
    setState(ok ? "ok" : "fail");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { setState("idle"); setAnnouncement(""); timer.current = null; }, 2000);
  };

  return <>
    <button type="button" className={`badge badge-mute mono task-id-button${state === "fail" ? " task-id-failed" : ""}`}
      title={`Task ID ${id}. Click to copy.`} onClick={() => void copy()}>
      {state === "ok" ? "Copied" : state === "fail" ? "Copy failed" : `ID ${taskRef(id)}`}
    </button>
    <span className="visually-hidden" role="status">{announcement}</span>
  </>;
}

/** Legacy clipboard fallback for contexts without the async Clipboard API. */
function copyWithExecCommand(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  document.body.appendChild(ta);
  try {
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

// No title (omnigent names the session) and no target (picked at dispatch).
function NewTaskForm({ tasks, repos, targets, quotas, agentOptions, catalog, modelFacts, providerModels, reviewers, prefill, onPrefillHandled, onDone }: { tasks: Task[]; repos: Repo[]; targets: string[]; quotas: AgentQuota[]; agentOptions: Record<string, { id: string; name: string }[]>; catalog: Record<string, ModelOption[]>; modelFacts: ModelCatalog; providerModels: Record<string, ModelAvailability>; reviewers: Reviewer[]; prefill: TaskPrefill | null; onPrefillHandled: () => void; onDone: () => void }) {
  const now = usePeakNow();
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [interviewCfg, setInterviewCfg] = useState<InterviewSettings | null>(null);
  const [challengeDepth, setChallengeDepth] = useState<ChallengeDepth>({ product: "balanced", ux: "balanced", planning: "balanced", technical: "balanced" });
  const [depthTouched, setDepthTouched] = useState(false);
  useEffect(() => {
    api.getConfig().then((cfg) => {
      setFavorites(cfg.favorites ?? []);
      if (cfg.interview) {
        setInterviewCfg(cfg.interview);
        setChallengeDepth(cfg.interview.default_depth);
      }
    }).catch(() => undefined);
  }, []);
  const [mode, setMode] = useState<"task" | "review">("task");
  const [preset, setPreset] = useState<WorkflowPreset>("direct");
  const [prUrl, setPrUrl] = useState("");
  const [prompt, setPrompt] = useState(prefill?.text ?? "");
  /** Files dropped, pasted or picked for the prompt; sent with the task. */
  const [files, setFiles] = useState<File[]>([]);
  /** An explicit workspace path wins over the default repo. */
  const [workspaceInput, setWorkspaceInput] = useState<string | null>(null);
  const [autoRepo, setAutoRepo] = useState<string | null>(null);
  const [repoMatch, setRepoMatch] = useState<{ name: string; via: "remote" | "name" } | null>(null);
  const [detection, setDetection] = useState<WorkspaceDetection | null>(null);
  const [detectBusy, setDetectBusy] = useState(false);
  const [target, setTarget] = useState("");
  const [agent, setAgent] = useState("");
  const [settings, setSettings] = useState<Record<string, { model: string; reasoning: string }>>({});
  /** Folders this browser used for multi-repo tasks, last used first. */
  const [specFolderUses, setSpecFolderUses] = useState<SpecFolderUse[]>(() => loadSpecFolderUses(browserStorage()));
  const [baseBranch, setBaseBranch] = useState("");
  const [reviewName, setReviewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What the deep link that filled the form was: a selection or a PR to review. */
  const [prefilled, setPrefilled] = useState<"selection" | "review" | null>(() => (prefill ? (prefill.prUrl ? "review" : "selection") : null));
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const prUrlRef = useRef<HTMLInputElement | null>(null);

  // Picked elsewhere: a passage becomes the prompt, a PR/MR becomes a review.
  useEffect(() => {
    if (!prefill) return;
    onPrefillHandled();
    if (prefill.prUrl) {
      setMode("review");
      setPrUrl(prefill.prUrl);
      setPrefilled("review");
      const frame = requestAnimationFrame(() => {
        prUrlRef.current?.scrollIntoView({ block: "center" });
        prUrlRef.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
    setMode("task");
    setPrompt(prefill.text ?? "");
    setPrefilled("selection");
    const frame = requestAnimationFrame(() => {
      promptRef.current?.scrollIntoView({ block: "center" });
      promptRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [prefill, onPrefillHandled]);

  const clear = () => {
    setPrompt("");
    setFiles([]);
    setPrUrl("");
    setWorkspaceInput(null);
    setAutoRepo(null);
    setRepoMatch(null);
    setBaseBranch("");
    setError(null);
    setPrefilled(null);
  };

  const review = mode === "review";
  const workingPath = workspaceInput ?? autoRepo ?? (repos[0]?.path ?? "");
  const trimmedPath = workingPath.trim();

  // Sync default Challenge depth from Settings (including per-repo override) until customized.
  useEffect(() => {
    if (!interviewCfg || depthTouched) return;
    const repoOverride = trimmedPath ? interviewCfg.repo_depths?.[trimmedPath] : undefined;
    setChallengeDepth(repoOverride ?? interviewCfg.default_depth);
  }, [interviewCfg, trimmedPath, depthTouched]);
  const detectedMode = detection?.exists ? detection.mode : null;
  const directDisabled = detectedMode === "multi-repo" || detectedMode === "folder";
  const planDisabled = detectedMode === "folder";

  // Auto-detect workspace mode (repo / multi-repo / folder) as the path changes.
  useEffect(() => {
    if (!trimmedPath) {
      setDetection(null);
      setDetectBusy(false);
      return;
    }
    let cancelled = false;
    setDetectBusy(true);
    const timer = setTimeout(() => {
      api.detectWorkspace(trimmedPath)
        .then((res) => {
          if (cancelled) return;
          setDetection(res);
          setDetectBusy(false);
        })
        .catch(() => {
          if (cancelled) return;
          setDetection(null);
          setDetectBusy(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmedPath]);

  // Keep preset valid when workspace detection narrows available stages.
  useEffect(() => {
    if (review) return;
    if (detectedMode === "folder" && preset !== "interview") setPreset("interview");
    else if (detectedMode === "multi-repo" && preset === "direct") setPreset("plan");
  }, [detectedMode, preset, review]);

  const formContext = repoContext(repos, workingPath);
  const shownFavorites = favoritesFor(favorites, formContext);
  const specFolders = useMemo(() => recentSpecFolders(tasks, specFolderUses), [tasks, specFolderUses]);
  const otherSpecFolders = specFolders.filter((folder) => folderKey(folder) !== folderKey(workingPath));
  const formTargets = targets;
  const selectedTarget = formTargets.includes(target) ? target : formTargets[0] ?? "";
  const prUrlValid = isPrUrl(prUrl);
  const hasContent = review ? prUrlValid : !!prompt.trim();
  const isRegistered = repos.some((r) => r.path === trimmedPath);
  // A code task whose prompt targets another registered repo: warn, never block.
  const mismatch = useMemo(
    () => (review || preset === "interview" || !isRegistered ? null : repoMismatch(prompt, trimmedPath, repos, tasks)),
    [prompt, trimmedPath, repos, tasks, review, preset, isRegistered],
  );

  // A pasted PR/MR URL picks its repo when the registry recognizes the project.
  // The lookup is best effort: no match keeps the default or the manual pick.
  useEffect(() => {
    setAutoRepo(null);
    setRepoMatch(null);
    const url = prUrl.trim();
    if (!review || !isPrUrl(url)) return;
    let cancelled = false;
    api.matchRepoForPull(url).then((match) => {
      if (cancelled || !match.repo_path) return;
      setAutoRepo(match.repo_path);
      setRepoMatch({ name: match.repo_name ?? match.repo_path, via: match.via ?? "name" });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [prUrl, review]);

  const selectedSettings = settings[selectedTarget] ?? lastHarnessSettings(tasks, selectedTarget);
  const setSetting = (key: "model" | "reasoning", value: string) => setSettings((prev) => ({ ...prev, [selectedTarget]: { ...selectedSettings, [key]: value } }));

  const submit = async (dispatch: boolean) => {
    if (!hasContent || busy) return;
    setBusy(true);
    setError(null);
    try {
      const input: NewTaskInput = {
        ...(review
          ? { kind: "review", pr_url: prUrl.trim(), title: `Review ${prLabel(prUrl.trim())}` }
          : {
              kind: "code",
              workflow: {
                preset,
                ...(preset === "interview" ? { challenge_depth: challengeDepth } : {}),
              },
              ...(detectedMode ? { workspace_mode: detectedMode } : {}),
            }),
        prompt,
        ...(files.length ? { attachments: await toAttachmentInputs(files) } : {}),
        target: selectedTarget,
        model: selectedSettings.model.trim() || null,
        reasoning: selectedSettings.reasoning.trim() || null,
        repo_path: trimmedPath,
        base_branch: review || preset !== "direct" ? null : baseBranch.trim() || null,
      };
      const task = await api.createTask(input);
      if (!review && detectedMode === "multi-repo") {
        setSpecFolderUses(rememberSpecFolderUse(browserStorage(), trimmedPath));
      }
      clear();
      onDone();
      if (dispatch) {
        try {
          await api.dispatchTask(task.id, {
            target: selectedTarget,
            use_worktree: !review && preset === "direct",
            agent: agent || null,
            review: review || preset !== "direct" ? null : reviewName || null,
          });
          onDone();
        } catch (err) {
          setError(`Task created, but dispatch failed: ${errText(err)}`);
        }
      }
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const detectionBadge = detection
    ? !detection.exists
      ? { label: "Path not found", tone: "badge-warn" }
      : detection.mode === "repo"
      ? { label: "Git repo", tone: "badge-ready" }
      : detection.mode === "multi-repo"
      ? { label: `Multi-repo · ${detection.repo_count} ${detection.repo_count === 1 ? "repo" : "repos"}`, tone: "badge-review" }
      : { label: "Folder", tone: "badge-mute" }
    : null;

  return (
    <div className="panel-form">
      <div className="new-task-head">
        <h2 className="panel-title">New task</h2>
        <button
          type="button"
          className={`btn btn-sm${review ? " btn-primary" : ""}`}
          onClick={() => setMode(review ? "task" : "review")}
          aria-pressed={review}
        >
          {review ? "Back to task" : "Review a PR/MR"}
        </button>
      </div>
      {prefilled ? (
        <p className="inline-ok" role="status">
          {prefilled === "review"
            ? "PR/MR prefilled from the Pull Requests page — check the harness, then create or dispatch."
            : "Prompt prefilled from your selection — edit it, then create or dispatch."}
        </p>
      ) : null}
      {!review ? (
        <div className="seg" role="radiogroup" aria-label="Workflow preset">
          <button
            type="button"
            role="radio"
            aria-checked={preset === "direct"}
            className={`seg-btn${preset === "direct" ? " active" : ""}`}
            disabled={directDisabled}
            title={directDisabled ? "Direct requires a single git repository" : "Create worktree and build straight through"}
            onClick={() => setPreset("direct")}
          >
            Direct
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={preset === "plan"}
            className={`seg-btn${preset === "plan" ? " active" : ""}`}
            disabled={planDisabled}
            title={planDisabled ? "Plan requires a git repository or multi-repo folder" : "Generate a plan for approval before building"}
            onClick={() => setPreset("plan")}
          >
            Plan
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={preset === "interview"}
            className={`seg-btn${preset === "interview" ? " active" : ""}`}
            title="Interview in rounds, settle an Agreement, then choose the next step"
            onClick={() => setPreset("interview")}
          >
            Interview
          </button>
        </div>
      ) : null}
      {!review && preset === "interview" ? (
        <details className="context-drawer challenge-depth-panel">
          <summary>
            Challenge depth ({challengeDepth.product} / {challengeDepth.ux} / {challengeDepth.planning} / {challengeDepth.technical})
          </summary>
          <div className="challenge-depth-body">
            <div className="chip-row" role="group" aria-label="Challenge depth quick profile">
              {(["light", "balanced", "deep"] as ChallengeLevel[]).map((lvl) => {
                const active = challengeDepth.product === lvl && challengeDepth.ux === lvl && challengeDepth.planning === lvl && challengeDepth.technical === lvl;
                return (
                  <button
                    key={lvl}
                    type="button"
                    className={`chip${active ? " chip-active" : ""}`}
                    onClick={() => {
                      setDepthTouched(true);
                      setChallengeDepth({ product: lvl, ux: lvl, planning: lvl, technical: lvl });
                    }}
                  >
                    {lvl[0].toUpperCase() + lvl.slice(1)}
                  </button>
                );
              })}
            </div>
            <div className="depth-grid">
              {([
                ["product", "Product"],
                ["ux", "UX/UI"],
                ["planning", "Planning"],
                ["technical", "Technical"],
              ] as [ChallengeDomain, string][]).map(([domain, label]) => (
                <label key={domain} className="field">
                  <span>{label}</span>
                  <select
                    value={challengeDepth[domain]}
                    onChange={(e) => {
                      setDepthTouched(true);
                      setChallengeDepth((prev) => ({ ...prev, [domain]: e.target.value as ChallengeLevel }));
                    }}
                    disabled={busy}
                  >
                    <option value="light">Light</option>
                    <option value="balanced">Balanced</option>
                    <option value="deep">Deep</option>
                  </select>
                </label>
              ))}
            </div>
          </div>
        </details>
      ) : null}
      {!review ? (
        <p className="muted form-hint">
          {preset === "direct"
            ? "Creates a worktree immediately and builds straight through."
            : preset === "plan"
            ? detectedMode === "multi-repo"
              ? "Reads the sub-projects in place, writes a contract + sub-tasks plan, and dispatches child tasks on approval."
              : "Reads the repo in place, proposes a Human + Agent plan, and creates a worktree on approval."
            : "Runs a read-only interview in rounds, proposes an Agreement, and lets you finish, write docs, plan, or build."}
        </p>
      ) : (
        <>
          <label className="field">
            <span>PR/MR URL</span>
            <input ref={prUrlRef} value={prUrl} onChange={(e) => setPrUrl(e.target.value)} placeholder="https://gitlab.com/group/project/-/merge_requests/123" />
          </label>
          {prUrl.trim() && !prUrlValid ? <div className="inline-error">Paste a GitHub pull request or GitLab merge request URL.</div> : null}
          {prUrlValid && repoMatch && workspaceInput === null ? <p className="inline-ok" role="status">Repo detected from URL: {repoMatch.name} ({repoMatch.via === "remote" ? "git remote" : "name"})</p> : null}
          <p className="muted form-hint">The agent reviews with the fabien-reviewer skill on any configured harness and posts comments as drafts. Nothing is published until you approve the list in the inbox. No branch, no code changes.</p>
        </>
      )}
      <PromptAttachments files={files} onChange={setFiles} disabled={busy}>
        <label className="field">
          <span>{review ? "Focus (optional)" : "Prompt"}</span>
          <textarea
            ref={promptRef}
            rows={review ? 3 : 6}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={review ? "Anything to look at in particular?" : "What should the agent do?"}
          />
        </label>
      </PromptAttachments>
      <div className="field-row">
        <label className="field workspace-field" htmlFor="new-task-workspace">
          <span className="workspace-label-row">
            <span>Target workspace</span>
            {detectBusy ? <span className="muted">Detecting…</span> : null}
            {!detectBusy && detectionBadge ? (
              <span className={`badge ${detectionBadge.tone}`} role="status" aria-live="polite">{detectionBadge.label}</span>
            ) : null}
          </span>
          <input
            id="new-task-workspace"
            list="workspace-targets"
            value={workingPath}
            onChange={(e) => setWorkspaceInput(e.target.value)}
            placeholder="/path/to/repo-or-folder"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={busy}
          />
          <datalist id="workspace-targets">
            {repos.map((r) => <option key={r.id} value={r.path}>{r.name} — {r.path}</option>)}
          </datalist>
        </label>
        {review || preset !== "direct" ? null : (
          <label className="field">
            <span>Base branch (optional)</span>
            <input value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} placeholder="main" />
          </label>
        )}
      </div>
      {!review && otherSpecFolders.length > 0 ? (
        <div className="field">
          <span>Recent multi-repo folders</span>
          <div className="chip-row" role="group" aria-label="Recently used folders">
            {otherSpecFolders.map((folder) => (
              <button key={folder} type="button" className="chip chip-path" title={folder} onClick={() => setWorkspaceInput(folder)}>{folder}</button>
            ))}
          </div>
        </div>
      ) : null}
      {mismatch ? (
        <Callout tone="warn" role="status" actions={<button type="button" className="btn" onClick={() => setWorkspaceInput(mismatch.path)}>Use {mismatch.name}</button>}>
          <p>{mismatch.reason === "named"
            ? <>This prompt names <b>{mismatch.name}</b>, not the selected repo.</>
            : <>This prompt uses words from <b>{mismatch.name}</b> tasks ({mismatch.terms.slice(0, 4).join(", ")}), none from the selected repo.</>}</p>
        </Callout>
      ) : null}
      {favorites.length > 0 ? <div className="field"><FavoritesTitle context={formContext} /><div className="chip-row">{shownFavorites.length === 0 ? <span className="muted">No {formContext} favorites</span> : null}{shownFavorites.map((f, i) => (
        <FavoriteChip
          key={i}
          favorite={f}
          disabled={!formTargets.includes(f.harness)}
          report={modelFactsReport({ selection: { harness: f.harness, model: f.model, reasoning: f.reasoning }, catalog: modelFacts, quota: quotas, harnesses: harnessModels(catalog), context: formContext, providers: providerModels, now })}
          onPick={() => { setTarget(f.harness); setAgent(f.agent); setReviewName(f.review ?? ""); setSettings((prev) => ({ ...prev, [f.harness]: { model: f.model, reasoning: f.reasoning } })); }}
        />
      ))}</div></div> : null}
      <div className="field-row">
        <label className="field"><span>Harness</span><select value={selectedTarget} onChange={(e) => { setTarget(e.target.value); setAgent(""); }}>
          {formTargets.length === 0 ? <option value="">No configured harnesses</option> : null}
          {formTargets.map((t) => <option key={t} value={t}>{harnessLabel(t, quotas)}</option>)}
        </select></label>
        <label className="field"><span>Agent</span><select value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">— none (bare harness) —</option>
          {agent && !(agentOptions[selectedTarget] ?? []).some((a) => a.id === agent) ? <option value={agent}>{agent} (unavailable)</option> : null}
          {(agentOptions[selectedTarget] ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select></label>
      </div>
      {review || preset !== "direct" ? null : <div className="field-row">
        <label className="field"><span>Reviewer</span><select value={reviewName} onChange={(e) => setReviewName(e.target.value)}>
          <option value="">— none —</option>
          {reviewName && !reviewers.some((r) => r.name === reviewName) ? <option value={reviewName}>{reviewName} (unavailable)</option> : null}
          {reviewers.map((r) => <option key={r.name} value={r.name} disabled={reviewerBlocked(r, selectedTarget, agent)}>{reviewerOptionLabel(r, selectedTarget, agent)}</option>)}
        </select></label>
      </div>}
      <div className="field-row">
        <ModelSettings models={catalog[selectedTarget] ?? []} model={selectedSettings.model} reasoning={selectedSettings.reasoning} setModel={(value) => setSetting("model", value)} setReasoning={(value) => setSetting("reasoning", value)} fieldClass="field" />
      </div>
      <ModelFactsLine report={modelFactsReport({
        selection: { harness: selectedTarget, model: selectedSettings.model, reasoning: selectedSettings.reasoning },
        catalog: modelFacts,
        quota: quotas,
        harnesses: harnessModels(catalog),
        context: formContext,
        providers: providerModels,
        now,
      })} />
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      <div className="form-foot">
        <button type="button" className="btn btn-primary" onClick={() => void submit(true)} disabled={busy || !hasContent || !selectedTarget || (!!agent && !(agentOptions[selectedTarget] ?? []).some((a) => a.id === agent)) || !trimmedPath}>
          Create and dispatch
        </button>
        <button type="button" className="btn" onClick={() => void submit(false)} disabled={busy || !hasContent || !trimmedPath}>
          {busy ? <Spinner /> : null}
          {busy ? "Creating…" : "Create task"}
        </button>
        <button type="button" className="btn" onClick={clear} disabled={busy}>
          Clear
        </button>
      </div>
    </div>
  );
}

// ---- jira import ----

function JiraImport({ repos, targets, quotas, agentOptions, catalog, modelFacts, providerModels, onImported, onClose }: { repos: Repo[]; targets: string[]; quotas: AgentQuota[]; agentOptions: Record<string, { id: string; name: string }[]>; catalog: Record<string, ModelOption[]>; modelFacts: ModelCatalog; providerModels: Record<string, ModelAvailability>; onImported: () => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<JiraSearchResult[] | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState<"search" | "import" | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = usePeakNow();
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [values, setSettings] = useState<ImportSettings>({ repo_path: "", base_branch: "", target: "", agent: "", model: "", reasoning: "" });
  const update = (patch: Partial<ImportSettings>) => setSettings((prev) => ({ ...prev, ...patch }));
  const importContext = repoContext(repos, values.repo_path);
  const shownFavorites = favoritesFor(favorites, importContext);

  const selected = useMemo(
    () => (results ?? []).filter((r) => selectedKeys.has(r.jira_key)),
    [results, selectedKeys],
  );

  // Prefill with the configured default JQL (Settings) so it is visible and
  // editable instead of hidden server-side behavior.
  useEffect(() => {
    let cancelled = false;
    api
      .getConfig()
      .then((cfg) => {
        if (!cancelled && cfg.jiraJql) setQ((prev) => prev || cfg.jiraJql);
        if (!cancelled) setFavorites(cfg.favorites ?? []);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const search = async () => {
    if (busy) return;
    setBusy("search");
    setError(null);
    setMsg(null);
    try {
      setResults(await api.jiraSearch(q));
      setSelectedKeys(new Set());
      setExpandedKeys(new Set());
      setReviewing(false);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const toggle = (set: (fn: (prev: Set<string>) => Set<string>) => void, key: string) => {
    set((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const importSelected = async () => {
    if (busy || selected.length === 0) return;
    setBusy("import");
    setError(null);
    setMsg(null);
    try {
      const res = await api.jiraImport(batchImportItems(selected, values));
      const createdIds = new Map(res.created.map((t) => [t.jira_key, t.id]));
      const fresh = new Map(res.changed.map((r) => [r.jira_key, r]));
      const skipped = new Set(res.skipped);
      // Keep the list: imported rows flip to "already imported", changed rows
      // show their new content and stay selected for another review.
      setResults((prev) =>
        (prev ?? []).map((r) => {
          const id = createdIds.get(r.jira_key) ?? (skipped.has(r.jira_key) ? "existing" : null);
          return fresh.get(r.jira_key) ?? (id ? { ...r, existing_task_id: id } : r);
        }),
      );
      setSelectedKeys(new Set(fresh.keys()));
      setReviewing(fresh.size > 0);
      const notes = [
        res.skipped.length ? `${res.skipped.length} already imported` : "",
        res.failed.length ? `${res.failed.length} failed (see server log): ${res.failed.join(", ")}` : "",
      ].filter(Boolean);
      setMsg(
        `Imported ${res.created.length} of ${selected.length} task${selected.length === 1 ? "" : "s"}` +
          (notes.length ? ` · ${notes.join(" · ")}` : "") +
          ".",
      );
      if (fresh.size > 0) {
        setError(
          `${fresh.size} ticket${fresh.size === 1 ? "" : "s"} changed since you reviewed ` +
            `${fresh.size === 1 ? "it" : "them"}. Check the updated preview below and confirm again.`,
        );
      }
      if (res.created.length) onImported();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const repoBadge = (r: JiraSearchResult) =>
    r.repo_name ? (
      <span className="badge badge-target" title={r.repo_path ?? undefined}>
        → {r.repo_name}
      </span>
    ) : (
      <span className="badge badge-mute" title="No repo mapped to this Jira prefix; pick one after import">
        no repo
      </span>
    );

  return (
    <div className="panel-form">
      <h2 className="panel-title">Import from Jira</h2>
      {reviewing ? null : (
        <div className="search-row">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Text or JQL…"
            onKeyDown={(e) => {
              if (e.key === "Enter") void search();
            }}
          />
          <button className="btn" onClick={() => void search()} disabled={busy !== null || !q.trim()}>
            {busy === "search" ? <Spinner /> : null}
            Search
          </button>
        </div>
      )}
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      {msg ? <div className="inline-ok">{msg}</div> : null}
      {results === null ? null : reviewing ? (
        <>
          <div className="muted import-summary">
            {selected.length} task{selected.length === 1 ? "" : "s"} will be created:
          </div>
          <div className="import-review">
                <div className="muted">Settings apply to all selected tasks.</div>
                <div className="field-row">
                  <label className="field"><span>Repo</span><select value={values.repo_path} onChange={(e) => update({ repo_path: e.target.value })}>
                    <option value="">Use Jira prefix mappings</option>
                    {repos.map((repo) => <option key={repo.id} value={repo.path}>{repo.name} — {repo.path}</option>)}
                  </select></label>
                  <label className="field"><span>Base branch (optional)</span><input value={values.base_branch} onChange={(e) => update({ base_branch: e.target.value })} placeholder="main" /></label>
                </div>
                {favorites.length > 0 ? <div className="field"><FavoritesTitle context={importContext} /><div className="chip-row">{shownFavorites.length === 0 ? <span className="muted">No {importContext} favorites</span> : null}{shownFavorites.map((f, i) => (
                  <FavoriteChip
                    key={i}
                    favorite={f}
                    disabled={!targets.includes(f.harness)}
                    report={modelFactsReport({ selection: { harness: f.harness, model: f.model, reasoning: f.reasoning }, catalog: modelFacts, quota: quotas, harnesses: harnessModels(catalog), context: importContext, providers: providerModels, now })}
                    onPick={() => update({ target: f.harness, agent: f.agent, model: f.model, reasoning: f.reasoning })}
                  />
                ))}</div></div> : null}
                <div className="field-row">
                  <label className="field"><span>Harness</span><select value={values.target} onChange={(e) => update({ target: e.target.value, agent: "", model: "", reasoning: "" })}><option value="">Choose at dispatch</option>{targets.map((t) => <option key={t} value={t}>{harnessLabel(t, quotas)}</option>)}</select></label>
                  <label className="field"><span>Agent</span><select value={values.agent} onChange={(e) => update({ agent: e.target.value })} disabled={!values.target}><option value="">— none (bare harness) —</option>{values.agent && !(agentOptions[values.target] ?? []).some((a) => a.id === values.agent) ? <option value={values.agent}>{values.agent} (unavailable)</option> : null}{(agentOptions[values.target] ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
                </div>
                {values.target ? <div className="field-row"><ModelSettings models={catalog[values.target] ?? []} model={values.model} reasoning={values.reasoning} setModel={(model) => update({ model })} setReasoning={(reasoning) => update({ reasoning })} fieldClass="field" /></div> : null}
                {values.target ? <ModelFactsLine report={modelFactsReport({ selection: { harness: values.target, model: values.model, reasoning: values.reasoning }, catalog: modelFacts, quota: quotas, harnesses: harnessModels(catalog), context: importContext, providers: providerModels, now })} /> : null}
          </div>
          <div className="import-list">
            {selected.map((r) => (
              <div className="import-review" key={r.jira_key}>
                <div className="import-row-head">
                  <span className="import-title">{r.title}</span>
                  {r.jira_status ? <span className="badge">{r.jira_status}</span> : null}
                  {!values.repo_path ? repoBadge(r) : null}
                </div>
                <pre className="import-prompt">{r.prompt || "No description."}</pre>
              </div>
            ))}
          </div>
          <div className="form-foot">
            <button className="btn btn-primary" onClick={() => void importSelected()} disabled={busy !== null}>
              {busy === "import" ? <Spinner /> : null}
              Confirm import ({selected.length})
            </button>
            <button className="btn" onClick={() => setReviewing(false)} disabled={busy !== null}>
              Back
            </button>
          </div>
        </>
      ) : results.length === 0 ? (
        <div className="pane-note">No issues found.</div>
      ) : (
        <>
          <div className="import-list">
            {results.map((r) => {
              const imported = r.existing_task_id !== null;
              const open = expandedKeys.has(r.jira_key);
              return (
                <div className={`import-item ${imported ? "import-item-done" : ""}`} key={r.jira_key}>
                  <div className="import-row">
                    <button
                      type="button"
                      className="import-toggle"
                      onClick={() => toggle(setExpandedKeys, r.jira_key)}
                      aria-label={open ? "Hide description" : "Show description"}
                      aria-expanded={open}
                    >
                      <Chevron open={open} />
                    </button>
                    <label className="import-row-head">
                      <input
                        type="checkbox"
                        checked={selectedKeys.has(r.jira_key)}
                        disabled={imported}
                        onChange={() => toggle(setSelectedKeys, r.jira_key)}
                      />
                      <span className="import-title">{r.title}</span>
                    </label>
                    {r.jira_status ? <span className="badge">{r.jira_status}</span> : null}
                    {imported ? <span className="badge badge-mute">already imported</span> : repoBadge(r)}
                    {r.jira_parent_key ? <span className="badge">{r.jira_parent_key}</span> : null}
                    <a href={r.jira_url} target="_blank" rel="noreferrer" className="meta-link">
                      {r.jira_key}
                      <ExternalLinkIcon />
                    </a>
                  </div>
                  {open ? <pre className="import-prompt">{r.prompt || "No description."}</pre> : null}
                </div>
              );
            })}
          </div>
          <div className="form-foot">
            <button
              className="btn btn-primary"
              onClick={() => setReviewing(true)}
              disabled={busy !== null || selected.length === 0}
            >
              Review import ({selected.length})
            </button>
            <button className="btn" onClick={onClose} disabled={busy !== null}>
              Close
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function ModelSettings({ models, model, reasoning, setModel, setReasoning, fieldClass }: { models: ModelOption[]; model: string; reasoning: string; setModel: (value: string) => void; setReasoning: (value: string) => void; fieldClass: string }) {
  const levels = reasoningChoices(models, model, reasoning);
  const hasLevels = model ? (models.find((m) => m.id === model)?.reasoning.length ?? 0) > 0 : models.some((m) => m.reasoning.length > 0);
  return <>
    <label className={fieldClass}><span>Model</span>{models.length ? <select value={model} onChange={(e) => setModel(e.target.value)}><option value="">Harness default</option>{modelChoices(models, model).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select> : <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="Harness default" />}</label>
    <label className={fieldClass}><span>Reasoning level</span>{hasLevels ? <select value={reasoning} onChange={(e) => setReasoning(e.target.value)}><option value="">Harness default</option>{levels.map((level) => <option key={level} value={level}>{level}</option>)}</select> : <input value={reasoning} onChange={(e) => setReasoning(e.target.value)} placeholder="Harness default" />}</label>
  </>;
}
