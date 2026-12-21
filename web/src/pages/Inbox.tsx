// Inbox — mail-style two-pane dispatch-and-review view.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { ApiError, api } from "../api";
import type { Item, Repo, SessionInfo, Task, TrackedTerminal } from "../types";
import { errText, formatTs, itemPrUrl, prLabel, shortWhen, snoozeUntil, timeAgo } from "../util";
import { ActionIcon, Callout, ExternalLinkIcon, MetricChip, FocusIcon, JiraPill, KindIcon, RefreshIcon, Spinner } from "../ui";
import { Markdown } from "../markdown";
import { ItemBody } from "../item-body";
import { PlanView, type PlanStaleConflict } from "../PlanView";
import { AgreementView } from "../AgreementView";
import type { ChecklistStatusItem } from "../types";
import { clearPlanDraft } from "../plan-draft";
import { agentRunStatus, focusInboxItem, inProgressInboxItems, inProgressInboxTasks, isHandlingItem, isRepeatSnoozed, openInboxItems, selectedInboxItem, taskLocation, type AgentRunStatus } from "../inbox-selection";
import { browserStorage, readInboxFocus, rememberInboxFocus } from "../inbox-focus";
import { INBOX_ACTION_COOLDOWN_MS, inboxActionsLocked } from "../inbox-action-lock";
import { useVisibleInboxItems } from "../use-visible-inbox-items";
import { inboxRowSubtitle, inboxTitle, itemDisplayTitle } from "../inbox-title";
import { isItemUnread, markAllRead, markItemRead, markItemUnread, readInboxReadMap, writeInboxReadMap } from "../inbox-read";
import { replyQuestions } from "../question-reply";
import { formatGrillAnswers, grillPreamble, parseGrillRound } from "../grill-format";
import { QuestionReply } from "../QuestionReply";
import { GrillRoundReply } from "../GrillRoundReply";
import { TaskActionsMenu, useTaskHistory } from "../TaskHistory";
import { ForkTaskDialog } from "../ForkTaskDialog";
import { TangentDialog } from "../TangentDialog";
import { ActionStatus, ActionsMenu, type ActionItem } from "../ActionsMenu";
import { useMarkdownCopy } from "../RedactedMarkdown";
import { SnoozeButton } from "../SnoozeButton";
import { ReminderDialog } from "../ReminderDialog";
import { inboxReportMarkdown } from "../redacted-export";
import { ResizeHandle } from "../ResizeHandle";
import { usePaneWidth } from "../use-pane-size";
import type { PaneLimits } from "../pane-size";
import { visiblePins, type QuickJumpRef } from "../pins";
import { usePins } from "../use-pins";
import { PinButton, PinnedStrip, type StripEntry } from "../PinnedStrip";
import { SessionTodosPanel, SessionTodosSummary } from "../SessionTodos";

type StatusFilter = "open" | "snoozed" | "in-progress";

const LIST_LIMITS: PaneLimits = { min: 260, max: 640 };
const LIST_DEFAULT_WIDTH = 380;
/** The detail pane never gets squeezed below this. */
const DETAIL_MIN_WIDTH = 320;

/** Omnigent has no page to open: the session was deleted, so say what happened
 *  instead of leaving the human on a "session not found" tab (ADR 0040). */
const SESSION_GONE =
  "Omnigent no longer has this session: cleaning up a finished task's worktree used to delete it. "
  + "Corral's task history and this report are what remain.";

const STATUS_FILTERS: { key: StatusFilter; label: string }[] = [
  { key: "open", label: "Open" },
  { key: "snoozed", label: "Snoozed" },
  { key: "in-progress", label: "In progress" },
];

type PrTriageView = {
  tier: "routine" | "deep";
  depth: "quick" | "standard" | "deep";
  mode: "observe";
  reasons: string[];
  source: "policy" | "default";
};

function parseItemTriage(raw: string | null | undefined): PrTriageView | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PrTriageView>;
    if ((v.tier !== "routine" && v.tier !== "deep") || !Array.isArray(v.reasons)) return null;
    return {
      tier: v.tier,
      depth: v.depth === "quick" || v.depth === "standard" || v.depth === "deep" ? v.depth : v.tier === "deep" ? "deep" : "standard",
      mode: "observe",
      reasons: v.reasons.filter((r): r is string => typeof r === "string"),
      source: v.source === "policy" ? "policy" : "default",
    };
  } catch {
    return null;
  }
}

function PrTriageBadge({ raw, detailed = false }: { raw: string | null | undefined; detailed?: boolean }) {
  const triage = parseItemTriage(raw);
  if (!triage) return null;
  const label = triage.tier === "deep" ? "deep review" : "routine skim";
  const reason = triage.reasons.join("; ");
  const tooltip = reason
    ? `Observe-only triage (${triage.depth} depth): ${reason}`
    : `Observe-only triage (${triage.depth} depth)`;
  return (
    <span className={`badge badge-triage-${triage.tier}`} title={tooltip}>
      {detailed && reason ? `${label} — ${reason}` : label}
    </span>
  );
}

function AgentRunBadge({ status }: { status: AgentRunStatus }) {
  const label = status === "running"
    ? "agent running"
    : status === "paused"
      ? "paused on quota"
      : status === "stopped"
        ? "agent stopped"
        : "agent status unknown";
  const title = status === "running"
    ? "Omnigent session is working or waiting on you."
    : status === "paused"
      ? "The provider's quota or rate limit stopped this run. Corral parks the task and resumes it automatically when headroom returns."
      : status === "stopped"
        ? "Omnigent session stopped while this task is still dispatched."
        : "No Omnigent session status is available for this task.";
  return <span className={`badge badge-agent-${status}`} title={title}>{label}</span>;
}

/** Block-level twin of the "paused on quota" badge for the task detail: the
 *  run is parked, not stopped, so the human should not restart it. */
function QuotaPauseCallout({ until }: { until: number | null }) {
  return (
    <Callout tone="warn" role="status" className="quota-pause-callout">
      <strong className="callout-title">Paused on quota</strong>
      <p>
        The provider's quota or rate limit stopped this run. Corral parks the task and resumes it automatically when headroom returns
        {until ? <>; next check <time dateTime={new Date(until).toISOString()} title={formatTs(until)}>{shortWhen(until)}</time></> : null}.
      </p>
    </Callout>
  );
}

/** Force refresh: re-check the task's PR/MR now and hand any unaddressed
 *  review comments or merge conflicts to the agent — the manual escape hatch
 *  of the PR loop when an automatic hand-off did not land. */
function ForcePrRefresh({ task, onChecked }: { task: Task; onChecked: () => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    setError(null);
    try {
      const res = await api.checkPr(task.id, { force: true });
      const delivered = res.delivered;
      if (!delivered) {
        setNote(res.pr ? "Checked — nothing new to hand to the agent." : "No PR/MR found for this branch yet.");
      } else if (!delivered.address) {
        // The PR loop could not reach an agent: retryable, so say what failed.
        setError("Could not hand the work to an agent. Check the session, then retry.");
      } else {
        const what = [
          delivered.comments ? "review comments" : "",
          delivered.conflict ? "merge conflicts" : "",
          delivered.checks ? "failing checks" : "",
        ]
          .filter(Boolean)
          .join(" and ");
        setNote(`Sent ${what} to the agent.`);
      }
      onChecked();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="force-refresh">
      <button
        type="button"
        className="force-refresh-btn"
        onClick={() => void run()}
        disabled={busy}
        aria-label="Force refresh PR/MR"
        title="Check this PR/MR now and hand unaddressed review comments, merge conflicts, or failing checks to the agent"
      >
        {busy ? <Spinner /> : <RefreshIcon />}
      </button>
      {note ? <span className="force-refresh-note inline-ok" role="status">{note}</span> : null}
      {error ? <span className="force-refresh-note inline-error" role="alert">{error}</span> : null}
    </span>
  );
}

function useRequestArtifact(task: Task | null): { item: ActionItem | null; note: string | null; error: string | null } {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setNote(null);
    setError(null);
  }, [task?.id]);

  if (!task || task.target !== "claude" || task.status !== "dispatched" || !task.terminal_address) {
    return { item: null, note: null, error: null };
  }

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    setError(null);
    try {
      await api.requestArtifact(task.id);
      setNote("Request sent. Claude will report the artifact link in the inbox.");
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return {
    item: {
      label: busy ? "Requesting artifact…" : "Ask Claude for an artifact",
      disabled: busy,
      onSelect: () => void run(),
      title: "Ask Claude to publish an artifact link to the inbox",
    },
    note,
    error,
  };
}

/** Report-level actions: history, unread toggle, artifact request, and the redacted copy share one overflow button. */
function ReportActionsMenu({ item, task, version = 0, disabled = false, isUnread = false, onMarkUnread, onFork, onTangent }: {
  item: Item;
  task: Task | null;
  version?: number;
  disabled?: boolean;
  isUnread?: boolean;
  onMarkUnread?: (itemId: string) => void;
  onFork?: (task: Task) => void;
  onTangent?: (task: Task) => void;
}) {
  const title = task ? task.title || task.prompt.trim().split("\n")[0] || "Untitled task" : itemDisplayTitle(item.title);
  const { show, dialog } = useTaskHistory(task?.id ?? "", title, version);
  const { copy, status } = useMarkdownCopy(useMemo(() => inboxReportMarkdown(item, task), [item, task]));
  const artifact = useRequestArtifact(task);
  const items: ActionItem[] = [];
  if (item.status === "open" && !isUnread && onMarkUnread) {
    items.push({ label: "Mark as unread", onSelect: () => onMarkUnread(item.id), title: "Mark this item as unread" });
  }
  if (task) items.push({ label: "History", onSelect: show, title: "Every recorded event on this task" });
  if (task && onFork) items.push({ label: "Fork task…", onSelect: () => onFork(task), title: "Start a second attempt on its own branch and PR, in a sibling worktree" });
  if (task && onTangent) items.push({ label: "Ask a tangent…", onSelect: () => onTangent(task), title: "Ask a side question in a read-only task: the answer arrives here, the coding session is left alone" });
  if (artifact.item) items.push(artifact.item);
  items.push({ label: "Copy Markdown", onSelect: copy, title: "Copy redacted Markdown for Slack, Jira or GitHub" });
  return (
    <>
      <ActionsMenu items={items} disabled={disabled} title="Report actions" />
      <ActionStatus>{status}</ActionStatus>
      {artifact.note ? <span className="inline-ok" role="status">{artifact.note}</span> : null}
      {artifact.error ? <span className="inline-error" role="alert">{artifact.error}</span> : null}
      {dialog}
    </>
  );
}

export function InboxPage({ active, eventVersion, refresh, onSeen }: { active: boolean; eventVersion: number; refresh: () => void; onSeen: (items: Item[]) => void }) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("open");
  const [allItems, setAllItems] = useState<Item[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [terminals, setTerminals] = useState<TrackedTerminal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncRequest, setSyncRequest] = useState<"idle" | "requesting" | "requested" | "error">("idle");
  const [selected, setSelected] = useState<Item | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const listSize = usePaneWidth("corral.inboxListWidth", LIST_DEFAULT_WIDTH, LIST_LIMITS);
  const { pins, togglePin, isPinned } = usePins("corral.inboxPins");
  const [focusMode, setFocusMode] = useState(() => readInboxFocus(browserStorage()));
  const [skippedFocusIds, setSkippedFocusIds] = useState<string[]>([]);
  const [readMap, setReadMap] = useState(() => readInboxReadMap(browserStorage()));
  const [unreadOnly, setUnreadOnly] = useState(false);

  const [replyText, setReplyText] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [replyOk, setReplyOk] = useState<string | null>(null);
  const [summarizeBusy, setSummarizeBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionUnlockAt, setActionUnlockAt] = useState(0);
  const [actionClock, setActionClock] = useState(0);
  const actionsLocked = inboxActionsLocked(actionBusy, actionUnlockAt, actionClock);
  const [actionError, setActionError] = useState<string | null>(null);
  const [openBusy, setOpenBusy] = useState(false);
  const [attachCmd, setAttachCmd] = useState<string | null>(null);
  const [reminderOpen, setReminderOpen] = useState(false);
  const [planViewing, setPlanViewing] = useState<{ revisionId: string | null; version: number | null }>({ revisionId: null, version: null });
  const [planConflict, setPlanConflict] = useState<PlanStaleConflict | null>(null);
  const [approvePlanBusy, setApprovePlanBusy] = useState(false);
  const [planOverrideTarget, setPlanOverrideTarget] = useState("");
  const [planOverrideModel, setPlanOverrideModel] = useState("");
  const [availableTargets, setAvailableTargets] = useState<string[]>([]);
  const [planNotice, setPlanNotice] = useState<{ kind: "ok" | "warn"; text: string } | null>(null);
  /** The task a fork or tangent dialog is open on, and what the last one did. */
  const [forkSource, setForkSource] = useState<Task | null>(null);
  const [tangentSource, setTangentSource] = useState<Task | null>(null);
  const [workflowNotice, setWorkflowNotice] = useState<{ kind: "ok" | "warn"; text: string } | null>(null);

  const replyRef = useRef<HTMLTextAreaElement | null>(null);

  const handlePlanViewingChange = useCallback((revisionId: string | null, version: number | null) => {
    setPlanViewing((prev) => (prev.revisionId === revisionId && prev.version === version ? prev : { revisionId, version }));
  }, []);

  const clearPlanConflict = useCallback(() => setPlanConflict(null), []);

  const openFork = useCallback((task: Task) => {
    setWorkflowNotice(null);
    setForkSource(task);
  }, []);

  const openTangent = useCallback((task: Task) => {
    setWorkflowNotice(null);
    setTangentSource(task);
  }, []);

  useEffect(() => {
    api.getConfig().then((cfg) => setAvailableTargets(cfg.agents ?? [])).catch(() => undefined);
  }, []);

  // A different item must not inherit a stale plan notice.
  useEffect(() => {
    setPlanConflict(null);
    setPlanViewing({ revisionId: null, version: null });
    setPlanOverrideTarget("");
    setPlanOverrideModel("");
  }, [selected?.id]);

  useEffect(() => {
    writeInboxReadMap(browserStorage(), readMap);
  }, [readMap]);

  // The cooldown outlives the selected item: the next one moves under the
  // same buttons as soon as the current item leaves the list.
  useEffect(() => {
    if (actionUnlockAt <= actionClock) return;
    const timer = setTimeout(() => setActionClock(Date.now()), actionUnlockAt - actionClock);
    return () => clearTimeout(timer);
  }, [actionUnlockAt, actionClock]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setLoading(true);
    // Decorations: a slow agent backend must not hold the queue back.
    const fill = <T,>(load: Promise<T[]>, set: (rows: T[]) => void) =>
      void load.catch(() => [] as T[]).then((rows) => { if (!cancelled) set(rows); });
    fill<Repo>(api.listRepos(), setRepos);
    fill<SessionInfo>(api.listSessions(), setSessions);
    fill<TrackedTerminal>(api.listTerminals(), setTerminals);
    // Items wait for tasks: the reply form of an item depends on its task.
    Promise.all([api.listItems(), api.listTasks()])
      .then(([itemList, taskList]) => {
        if (cancelled) return;
        setAllItems(itemList);
        setTasks(taskList);
        setError(null);
        setSelected((prev) => selectedInboxItem(prev, itemList, statusFilter));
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
  }, [active, eventVersion, statusFilter]);

  // Opening the inbox re-checks PRs: merged ones get resolved (server
  // broadcasts the changes, which bumps eventVersion and reloads the list).
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const sync = () => {
      if (document.visibilityState !== "visible") return;
      setSyncRequest("requesting");
      void api.syncPrs().then(() => { if (!cancelled) setSyncRequest("requested"); })
        .catch(() => { if (!cancelled) setSyncRequest("error"); });
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => { cancelled = true; document.removeEventListener("visibilitychange", sync); };
  }, [active]);

  const visibleItems = useVisibleInboxItems(allItems);
  const snoozedItems = useVisibleInboxItems(allItems, "snoozed");
  const inProgressItems = useMemo(() => inProgressInboxItems(allItems, tasks), [allItems, tasks]);
  const inProgressTasks = useMemo(
    () => inProgressInboxTasks(tasks, allItems, sessions, terminals),
    [tasks, allItems, sessions, terminals],
  );
  const openItems = useMemo(() => openInboxItems(visibleItems), [visibleItems]);
  const items = statusFilter === "snoozed" ? snoozedItems : statusFilter === "in-progress" ? inProgressItems : openItems;
  const unreadOpenCount = useMemo(
    () => openItems.filter((item) => isItemUnread(item, readMap)).length,
    [openItems, readMap],
  );
  const displayedItems = useMemo(
    () => (statusFilter === "open" && unreadOnly ? openItems.filter((item) => isItemUnread(item, readMap)) : items),
    [items, openItems, readMap, statusFilter, unreadOnly],
  );
  useEffect(() => {
    const acknowledge = () => {
      if (active && !loading && !error && statusFilter === "open" && document.visibilityState === "visible") onSeen(items);
    };
    acknowledge();
    document.addEventListener("visibilitychange", acknowledge);
    return () => document.removeEventListener("visibilitychange", acknowledge);
  }, [active, items, loading, error, statusFilter, onSeen]);

  const counts: Record<StatusFilter, number> = { open: openItems.length, snoozed: snoozedItems.length, "in-progress": inProgressItems.length + inProgressTasks.length };

  // Auto-select the first row when nothing is selected. Focus mode picks its
  // own item below: the started one, not the newest.
  useEffect(() => {
    if (focusMode) return;
    if (selectedTaskId && statusFilter === "in-progress" && inProgressTasks.some((task) => task.id === selectedTaskId)) return;
    if (selectedTaskId) setSelectedTaskId(null);
    const current = selectedInboxItem(selected, items, statusFilter);
    if (current !== selected) setSelected(current ?? items[0] ?? null);
    else if (selected === null && items.length > 0) setSelected(items[0]);
  }, [items, selected, selectedTaskId, inProgressTasks, statusFilter, focusMode]);

  // Focus mode answers "what do I move forward now": the item with a saved
  // step, else the oldest open request. Answering it brings the next one up.
  const focusTarget = useMemo(() => focusInboxItem(openItems, skippedFocusIds), [openItems, skippedFocusIds]);
  useEffect(() => {
    if (!focusMode) return;
    setSelectedTaskId(null);
    if (focusTarget?.id !== selected?.id) setSelected(focusTarget);
  }, [focusMode, focusTarget, selected?.id]);

  const tasksById = useMemo(() => {
    const map: Record<string, Task> = {};
    for (const t of tasks) map[t.id] = t;
    return map;
  }, [tasks]);

  const itemsById = useMemo(() => {
    const map = new Map<string, Item>();
    for (const item of allItems) map.set(item.id, item);
    return map;
  }, [allItems]);

  const inProgressItemIds = useMemo(() => new Set(inProgressItems.map((i) => i.id)), [inProgressItems]);
  const snoozedItemIds = useMemo(() => new Set(snoozedItems.map((i) => i.id)), [snoozedItems]);
  const inProgressTaskIds = useMemo(() => new Set(inProgressTasks.map((t) => t.id)), [inProgressTasks]);

  const selectInboxEntry = useCallback((entry: QuickJumpRef) => {
    if (entry.kind === "task") {
      if (!inProgressTaskIds.has(entry.id)) return;
      setStatusFilter("in-progress");
      setSelected(null);
      setSelectedTaskId(entry.id);
      setPlanNotice(null);
      return;
    }
    const item = itemsById.get(entry.id);
    if (!item) return;
    const nextFilter: StatusFilter = inProgressItemIds.has(item.id)
      ? "in-progress"
      : snoozedItemIds.has(item.id)
        ? "snoozed"
        : "open";
    setStatusFilter(nextFilter);
    setSelectedTaskId(null);
    setSelected(item);
    setPlanNotice(null);
  }, [inProgressItemIds, inProgressTaskIds, itemsById, snoozedItemIds]);

  const resolveStripEntry = useCallback((ref: QuickJumpRef): StripEntry | null => {
    if (ref.kind === "task") {
      const task = tasksById[ref.id];
      if (!task) return null;
      return {
        ref,
        label: task.title || task.prompt.trim().split("\n")[0] || "Untitled task",
        badge: "task",
      };
    }
    const item = itemsById.get(ref.id);
    if (!item) return null;
    return {
      ref,
      label: inboxTitle(item, sessions),
      badge: item.kind,
    };
  }, [itemsById, sessions, tasksById]);

  const pinnedEntries = useMemo(() => {
    const visible = visiblePins(pins, (ref) => (ref.kind === "task" ? inProgressTaskIds.has(ref.id) : itemsById.has(ref.id)));
    return visible.map(resolveStripEntry).filter((entry): entry is StripEntry => entry !== null);
  }, [inProgressTaskIds, itemsById, pins, resolveStripEntry]);

  const activeStripRef: QuickJumpRef | null = selectedTaskId
    ? { kind: "task", id: selectedTaskId }
    : selected
      ? { kind: "item", id: selected.id }
      : null;

  const applyItem = (updated: Item) => {
    setSelected(updated);
    setAllItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
    setReadMap((prev) => markItemRead(prev, updated));
    refresh();
  };

  const lockActions = () => {
    const now = Date.now();
    setActionUnlockAt(now + INBOX_ACTION_COOLDOWN_MS);
    setActionClock(now);
  };

  const runAction = async (fn: () => Promise<Item>) => {
    if (actionsLocked) return;
    setActionBusy(true);
    setActionError(null);
    try {
      applyItem(await fn());
      lockActions();
    } catch (err) {
      setActionError(errText(err));
    } finally {
      setActionBusy(false);
    }
  };

  const sendReply = async (override?: string, permission?: string, answers?: Record<string, string | string[]>) => {
    const text = (override ?? replyText).trim();
    if (!selected || (!text && !permission && !answers) || replyBusy || actionsLocked) return;
    setReplyBusy(true);
    setReplyError(null);
    setReplyOk(null);
    try {
      const res = answers ? await api.replyAnswers(selected.id, answers) : permission ? await api.replyPermission(selected.id, permission) : await api.replyItem(selected.id, text);
      setReplyOk(res.sent_to ? `Sent to ${res.sent_to}` : "Sent to the epic agent");
      setReplyText("");
      applyItem(res.item ?? { ...selected, status: "resolved", resolved_ms: Date.now(), snooze_until_ms: null });
      lockActions();
    } catch (err) {
      setReplyError(errText(err));
    } finally {
      setReplyBusy(false);
    }
  };

  const openConversation = async () => {
    if (!selected?.source_ref || openBusy) return;
    setOpenBusy(true);
    setActionError(null);
    setAttachCmd(null);
    try {
      const res = await api.openSession(selected.source_ref);
      if (res.gone) setActionError(SESSION_GONE);
      else if (res.url) window.open(res.url, "_blank", "noopener");
    } catch (err) {
      setActionError(errText(err));
    } finally {
      setOpenBusy(false);
    }
  };

  const archiveTask = async (task: Task) => {
    if (actionsLocked) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const updated = await api.archiveTask(task);
      setTasks((prev) => prev.map((entry) => entry.id === updated.id ? updated : entry));
      setSelectedTaskId(null);
      refresh();
    } catch (err) {
      setActionError(errText(err));
    } finally {
      setActionBusy(false);
    }
  };

  const openTaskSession = async (address: string) => {
    if (openBusy) return;
    setOpenBusy(true);
    setActionError(null);
    try {
      const result = await api.openSession(address);
      if (result.gone) setActionError(SESSION_GONE);
      else if (result.url) window.open(result.url, "_blank", "noopener");
    } catch (err) {
      setActionError(errText(err));
    } finally {
      setOpenBusy(false);
    }
  };

  const onReplyKeyDown = (ev: KeyboardEvent<HTMLTextAreaElement>) => {
    if (ev.nativeEvent.isComposing) return;
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      void sendReply();
    }
  };

  const summarize = async () => {
    if (!selected || summarizeBusy) return;
    setSummarizeBusy(true);
    setActionError(null);
    try {
      applyItem(await api.summarizeItem(selected.id));
    } catch (err) {
      setActionError(errText(err));
    } finally {
      setSummarizeBusy(false);
    }
  };

  const changeFilter = (next: StatusFilter) => {
    if (next === statusFilter) return;
    setStatusFilter(next);
    setSelected(null);
    setSelectedTaskId(null);
    setPlanNotice(null);
  };

  const changeFocus = (on: boolean) => {
    setFocusMode(on);
    setSkippedFocusIds([]);
    rememberInboxFocus(browserStorage(), on);
    if (!on) return;
    // One item at a time reads the queue the human can actually answer.
    setStatusFilter("open");
    setSelected(null);
    setSelectedTaskId(null);
    setPlanNotice(null);
  };

  /** Pass on the item in front, without touching it: the next one shows up. */
  const skipFocusItem = () => {
    if (!selected) return;
    setSkippedFocusIds((prev) => (prev.includes(selected.id) ? prev : [...prev, selected.id]));
  };

  const linkedTask = selected?.task_id ? tasksById[selected.task_id] ?? null : null;
  const selectedTask = selectedTaskId ? inProgressTasks.find((task) => task.id === selectedTaskId) ?? null : null;
  const taskArtifact = useRequestArtifact(selectedTask);
  const selectedTaskLocation = taskLocation(selectedTask, repos);
  const linkedTaskLocation = taskLocation(linkedTask, repos);
  const isInterviewTask = (t: Task | undefined | null): boolean => {
    if (!t) return false;
    if (t.kind === "grill" || t.kind === "grill-docs" || t.stage === "interview") return true;
    if (t.workflow_json) {
      try {
        return (JSON.parse(t.workflow_json) as { preset?: string }).preset === "interview";
      } catch { /* ignore */ }
    }
    return false;
  };
  const grillSource = selected ? (selected.structured ? (selected.summary || selected.body) : selected.body) : "";
  const grillRound = selected && isInterviewTask(linkedTask) && !selected.elicitation
    ? parseGrillRound(grillSource)
    : [];
  const checklistItems: ChecklistStatusItem[] = (() => {
    if (!selected?.checklist_status) return [];
    try {
      const parsed = JSON.parse(selected.checklist_status) as ChecklistStatusItem[];
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  })();
  const [checklistFilter, setChecklistFilter] = useState<string | null>(null);
  const structuredQuestions = selected ? replyQuestions(selected.elicitation) : [];
  const showReplyComposer = selected !== null
    && selected.kind !== "launch"
    && selected.kind !== "amendment"
    && selected.kind !== "wait"
    && selected.kind !== "agreement"
    && !(selected.kind === "plan" && linkedTask)
    && grillRound.length === 0
    && structuredQuestions.length === 0;
  const prUrl = selected ? itemPrUrl(selected.body, linkedTask?.pr_url) : null;
  /** An item the agent is handling reads as "in progress", not "open". */
  const selectedInProgress = selected !== null && isHandlingItem(selected) && selected.status === "open";
  const now = Date.now();
  const refreshStatus = `${loading ? "Refreshing inbox" : error ? "Inbox refresh failed" : "Inbox up to date"}. ${syncRequest === "requesting" ? "Requesting GitHub/GitLab PR sync" : syncRequest === "requested" ? "GitHub/GitLab PR sync requested; completion status unavailable" : syncRequest === "error" ? "GitHub/GitLab PR sync request failed" : "GitHub/GitLab PR sync not requested"}`;

  return (
    <div className={`page inbox-page${focusMode ? " inbox-focus" : ""}`} style={active ? undefined : { display: "none" }}>
      <div className="list-pane" style={{ width: listSize.width }}>
        <div className="list-toolbar">
          <div className="chip-row">
            {STATUS_FILTERS.map((f) => (
              <button
                key={f.key}
                className={`chip ${statusFilter === f.key ? "chip-active" : ""}`}
                onClick={() => changeFilter(f.key)}
              >
                {f.label}
                <span className="chip-count">{counts[f.key]}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            className="focus-toggle"
            aria-pressed={focusMode}
            aria-label="Focus on one item"
            title="One item at a time: the item you started, else the oldest request"
            onClick={() => changeFocus(!focusMode)}
          >
            <FocusIcon />
          </button>
          <ActionsMenu
            label="⋯"
            title="Inbox list options"
            items={[
              {
                label: unreadOnly ? "✓ Unread only" : "Unread only",
                title: "Show only unread open items",
                onSelect: () => {
                  const next = !unreadOnly;
                  setUnreadOnly(next);
                  if (next && statusFilter !== "open") changeFilter("open");
                },
              },
              {
                label: "Mark all as read",
                title: "Mark every open item as read",
                disabled: unreadOpenCount === 0,
                onSelect: () => setReadMap((prev) => markAllRead(prev, openItems)),
              },
            ]}
          />
          <span className={`inbox-refresh-status ${error || syncRequest === "error" ? "inbox-refresh-error" : ""}`}
            role="status" aria-label={refreshStatus} title={refreshStatus}>
            {loading || syncRequest === "requesting" ? <Spinner /> : error || syncRequest === "error" ? "!" : "✓"}
          </span>
        </div>
        <PinnedStrip
          pinned={pinnedEntries}
          activeRef={activeStripRef}
          onSelect={selectInboxEntry}
          onUnpin={togglePin}
        />
        {error ? <Callout tone="danger" role="alert" className="list-error">{error}</Callout> : null}
        <div className="item-list">
          {statusFilter === "in-progress" && inProgressTasks.map((task) => {
            const location = taskLocation(task, repos);
            const taskRef: QuickJumpRef = { kind: "task", id: task.id };
            const taskTitleText = task.title || task.prompt.trim().split("\n")[0] || "Untitled task";
            return (
              <div key={task.id} role="button" tabIndex={0}
                className={`item-row ${selectedTaskId === task.id ? "selected" : ""}`}
                onClick={() => { setSelected(null); setSelectedTaskId(task.id); }}
                onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelected(null); setSelectedTaskId(task.id); } }}>
                <span className="item-row-main">
                  <span className="item-row-title">{taskTitleText}</span>
                  {location ? (
                    <span className="item-row-context" title={location.path}>
                      {location.isRepo ? location.label : location.path}
                    </span>
                  ) : null}
                  <span className="item-row-sub">
                    <span>Task · in progress</span>
                    <AgentRunBadge status={agentRunStatus(task, sessions, terminals)} />
                    {task.session_todos?.length ? <SessionTodosSummary todos={task.session_todos} /> : null}
                  </span>
                </span>
                <span className="item-row-side">
                  <span className="item-row-side-top">
                    <PinButton pinned={isPinned(taskRef)} label={taskTitleText} onToggle={() => togglePin(taskRef)} />
                    <span className="time" title={formatTs(task.created_ms)}>{timeAgo(task.created_ms)}</span>
                  </span>
                  <JiraPill jiraKey={task.jira_key} jiraUrl={task.jira_url} />
                </span>
              </div>
            );
          })}
          {loading && displayedItems.length === 0 && (statusFilter !== "in-progress" || inProgressTasks.length === 0) ? (
            <div className="pane-note">
              <Spinner label="Loading…" />
            </div>
          ) : displayedItems.length === 0 && (statusFilter !== "in-progress" || inProgressTasks.length === 0) ? (
            statusFilter === "open" && unreadOnly && openItems.length > 0 ? (
              <Callout
                tone="tip"
                className="empty-state"
                actions={<button type="button" className="btn btn-sm" onClick={() => setUnreadOnly(false)}>Show all open</button>}
              >
                All caught up — no unread items.
              </Callout>
            ) : (
              <Callout tone="tip" className="empty-state">{statusFilter === "open" ? "Nothing needs you." : "Nothing here."}</Callout>
            )
          ) : (
            displayedItems.map((item) => {
              const needsYou = item.status === "open" && (item.kind === "question" || item.kind === "plan" || item.kind === "agreement" || item.kind === "launch" || item.kind === "amendment" || item.kind === "escalation");
              const unread = isItemUnread(item, readMap);
              const snoozed = item.status === "open" && !isHandlingItem(item) && item.snooze_until_ms !== null && item.snooze_until_ms > Date.now();
              const rowTask = item.task_id ? tasksById[item.task_id] : undefined;
              const rowLocation = statusFilter === "in-progress" ? taskLocation(rowTask, repos) : null;
              const rowPr = itemPrUrl(item.body, rowTask?.pr_url);
              const itemRef: QuickJumpRef = { kind: "item", id: item.id };
              const titleText = inboxTitle(item, sessions);
              const rowGrillCount = item.kind === "question" && isInterviewTask(rowTask) && !item.elicitation
                ? parseGrillRound(item.structured ? (item.summary || item.body) : item.body).length
                : 0;
              const rowQuestionCount = item.kind === "question" ? replyQuestions(item.elicitation).length : 0;
              const rowSubtitle = inboxRowSubtitle(item, { grillCount: rowGrillCount, questionCount: rowQuestionCount });
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  className={`item-row ${needsYou ? "needs-you" : ""} ${unread ? "unread" : ""} ${selected?.id === item.id ? "selected" : ""}`}
                  onClick={() => {
                    setSelectedTaskId(null);
                    setSelected(item);
                    setReadMap((prev) => markItemRead(prev, item));
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedTaskId(null);
                      setSelected(item);
                      setReadMap((prev) => markItemRead(prev, item));
                    }
                  }}
                >
                  <KindIcon kind={item.kind} />
                  <span className="item-row-main">
                    <span className="item-row-title">
                      {unread ? (
                        <>
                          <span className="item-unread-dot" aria-hidden="true" />
                          <span className="visually-hidden">Unread: </span>
                        </>
                      ) : null}
                      <span className="item-row-title-text">{titleText}</span>
                    </span>
                    {rowLocation ? (
                      <span className="item-row-context" title={rowLocation.path}>
                        {rowLocation.isRepo ? rowLocation.label : rowLocation.path}
                      </span>
                    ) : null}
                    <span className="item-row-sub">
                      <span>{rowSubtitle}</span>
                      {item.kind === "pr" && item.status === "open" && item.ready === 1 && item.handling !== 1 ? (
                        <PrTriageBadge raw={item.triage} />
                      ) : null}
                    </span>
                  </span>
                  <span className="item-row-side">
                    <span className="item-row-side-top">
                      <PinButton pinned={isPinned(itemRef)} label={titleText} onToggle={() => togglePin(itemRef)} />
                      <span className="time" title={formatTs(item.created_ms)}>
                        {timeAgo(item.created_ms)}
                      </span>
                    </span>
                    {item.reminder_until_ms ? (
                      <span
                        className={`badge ${item.reminder_until_ms > now ? "badge-reminder" : "badge-reminder badge-reminder-due"}`}
                        title={item.reminder_note ? `${item.reminder_note} · ${formatTs(item.reminder_until_ms)}` : formatTs(item.reminder_until_ms)}
                      >
                        {item.reminder_until_ms > now ? `reminder ${shortWhen(item.reminder_until_ms)}` : "reminder due"}
                      </span>
                    ) : isRepeatSnoozed(item) ? (
                      <span className="badge badge-snoozed" title="Snoozed again and again: decide, delegate or archive it">
                        snoozed {item.snooze_count}×
                      </span>
                    ) : snoozed ? <span className="badge badge-snoozed">snoozed</span> : null}
                    <JiraPill jiraKey={rowTask?.jira_key} jiraUrl={rowTask?.jira_url} />
                    {rowPr ? (
                      <a
                        href={rowPr}
                        target="_blank"
                        rel="noreferrer"
                        className="pr-pill"
                        title={rowPr}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {prLabel(rowPr)}
                        <ExternalLinkIcon />
                      </a>
                    ) : null}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </div>

      <ResizeHandle
        label="Resize inbox list"
        width={listSize.width}
        limits={LIST_LIMITS}
        reserve={DETAIL_MIN_WIDTH}
        onChange={listSize.setWidth}
        onReset={listSize.reset}
      />

      <div className="detail-pane">
        {focusMode ? (
          <div className="focus-bar">
            <span className="focus-bar-label">
              <FocusIcon />
              One item at a time
            </span>
            <span className="muted focus-bar-count">
              {openItems.length - skippedFocusIds.filter((id) => openItems.some((item) => item.id === id)).length} left
            </span>
            <button
              type="button"
              className="btn"
              onClick={skipFocusItem}
              disabled={!selected}
              title="Leave this item untouched and show the next one"
            >
              Skip
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => changeFocus(false)}
              title="Back to the full queue"
            >
              Full queue
            </button>
          </div>
        ) : null}
        {planNotice ? (
          <Callout
            tone={planNotice.kind === "warn" ? "warn" : "insight"}
            role={planNotice.kind === "warn" ? "alert" : "status"}
            className="plan-approve-notice"
            actions={
              <button type="button" className="btn" onClick={() => setPlanNotice(null)}>
                Dismiss
              </button>
            }
          >
            <p>
              {planNotice.text} <a href="#/tasks">Open tasks</a>
            </p>
          </Callout>
        ) : null}
        {selectedTask ? (
          <>
            <div className="detail-head">
              <div className="detail-title-row">
                <h2 className="detail-title">{selectedTask.title || selectedTask.prompt.trim().split("\n")[0] || "Untitled task"}</h2>
                <div className="detail-title-utils">
                  <PinButton
                    pinned={isPinned({ kind: "task", id: selectedTask.id })}
                    label={selectedTask.title || selectedTask.prompt.trim().split("\n")[0] || "Untitled task"}
                    onToggle={() => togglePin({ kind: "task", id: selectedTask.id })}
                  />
                  {selectedTask.branch ? <ForcePrRefresh task={selectedTask} onChecked={refresh} /> : null}
                </div>
              </div>
              <div className="detail-meta">
                <span className="chip chip-static status-dispatched">in progress</span>
                <AgentRunBadge status={agentRunStatus(selectedTask, sessions, terminals)} />
                {selectedTaskLocation ? (
                  <span className="task-context" title={selectedTaskLocation.path}>
                    <span className={`chip chip-static${selectedTaskLocation.isRepo ? "" : " mono"}`}>
                      {selectedTaskLocation.isRepo ? selectedTaskLocation.label : selectedTaskLocation.path}
                    </span>
                    {selectedTaskLocation.isRepo ? <span className="mono muted task-context-path">{selectedTaskLocation.path}</span> : null}
                  </span>
                ) : null}
                <JiraPill jiraKey={selectedTask.jira_key} jiraUrl={selectedTask.jira_url} />
              </div>
              <div className="detail-toolbar">
                {selectedTask.terminal_address ? (
                  <div className="detail-toolbar-primary">
                    <button className="btn btn-primary" disabled={openBusy} onClick={() => void openTaskSession(selectedTask.terminal_address!)}>
                      {openBusy ? "Opening…" : "View task"}
                    </button>
                  </div>
                ) : null}
                <div className="detail-toolbar-triage">
                  <button className="btn" disabled={actionsLocked} onClick={() => void archiveTask(selectedTask)} title="Archive this task and its session in Omnigent when it has one">
                    Archive task
                  </button>
                  <TaskActionsMenu
                    task={selectedTask}
                    version={eventVersion}
                    disabled={actionsLocked}
                    onFork={openFork}
                    onTangent={openTangent}
                    extraItems={taskArtifact.item ? [taskArtifact.item] : undefined}
                  />
                  {taskArtifact.note ? <span className="inline-ok" role="status">{taskArtifact.note}</span> : null}
                  {taskArtifact.error ? <span className="inline-error" role="alert">{taskArtifact.error}</span> : null}
                </div>
              </div>
            </div>
            <div className="detail-body">
              {actionError ? <Callout tone="danger" role="alert" className="action-error">{actionError}</Callout> : null}
              {agentRunStatus(selectedTask, sessions, terminals) === "paused" ? (
                <QuotaPauseCallout until={terminals.find((t) => selectedTask.terminal_address ? t.address === selectedTask.terminal_address : t.task_id === selectedTask.id)?.paused_until_ms ?? null} />
              ) : null}
              {selectedTask.session_todos?.length ? <SessionTodosPanel todos={selectedTask.session_todos} /> : null}
              <div className="detail-task-description" data-task-description="true">
                <Markdown text={selectedTask.prompt} className="body-text" />
              </div>
            </div>
          </>
        ) : !selected ? (
          <Callout tone="tip" className="empty-state">
            {focusMode
              ? skippedFocusIds.length > 0 && openItems.length > 0
                ? "Nothing left to start here. Open the full queue to pick one yourself."
                : "Nothing needs you."
              : "Select an item to review it."}
          </Callout>
        ) : (
          <>
            <div className="detail-head">
              <div className="detail-title-row">
                <h2 className="detail-title">{itemDisplayTitle(selected.title)}</h2>
                <div className="detail-title-utils">
                  <PinButton
                    pinned={isPinned({ kind: "item", id: selected.id })}
                    label={itemDisplayTitle(selected.title)}
                    onToggle={() => togglePin({ kind: "item", id: selected.id })}
                  />
                  {selected.kind === "pr" && linkedTask?.branch ? <ForcePrRefresh task={linkedTask} onChecked={refresh} /> : null}
                </div>
              </div>
              <div className="detail-meta">
                <span className="chip chip-static">{selected.kind}</span>
                {!selected.structured ? (
                  <span className="chip chip-static">auto-captured</span>
                ) : null}
                {selected.kind === "pr" && selected.status === "open" ? (
                  <>
                    {selected.handling === 1 ? (
                      <MetricChip label="PR readiness" tone="accent" value={`agent working — ${selected.summary || "PR loop"}`} />
                    ) : selected.ready === 1 ? (
                      <MetricChip
                        label="PR readiness"
                        tone={selected.summary === "ready to merge" ? "ok" : "accent"}
                        value={selected.summary === "ready to merge" ? "ready to merge" : "ready for review"}
                      />
                    ) : (
                      <MetricChip label="PR readiness" tone="warn" value={`needs work — ${selected.summary || "see body"}`} />
                    )}
                    <PrTriageBadge raw={selected.triage} detailed />
                  </>
                ) : null}
                {(selectedInProgress || selected.status !== "open") ? (
                  <span className={`chip chip-static status-${selectedInProgress ? "dispatched" : selected.status}`}>
                    {selectedInProgress ? "in progress" : selected.status === "resolved" ? "acknowledged" : selected.status}
                  </span>
                ) : null}
                {linkedTask ? (
                  <span className="meta-task">
                    Task: <strong>{linkedTask.title || linkedTask.prompt.trim().split("\n")[0].slice(0, 120) || "Untitled task"}</strong>
                    {selectedInProgress && linkedTaskLocation ? (
                      <span className={`chip chip-static${linkedTaskLocation.isRepo ? "" : " mono"}`} title={linkedTaskLocation.path}>
                        {linkedTaskLocation.isRepo ? linkedTaskLocation.label : linkedTaskLocation.path}
                      </span>
                    ) : null}
                    <JiraPill jiraKey={linkedTask.jira_key} jiraUrl={linkedTask.jira_url} />
                  </span>
                ) : null}
                <span className="time muted" title={formatTs(selected.created_ms)}>
                  {selected.status === "open" && !selectedInProgress ? `Waiting ${timeAgo(selected.created_ms)}` : timeAgo(selected.created_ms)}
                </span>
              </div>
              <div className="detail-toolbar">
                {Boolean(
                  prUrl
                  || (selected.source_ref && selected.kind !== "escalation")
                  || (selected.kind === "plan" && selected.status === "open" && linkedTask)
                  || (selected.kind === "launch" && selected.status === "open" && linkedTask)
                  || (selected.kind === "amendment" && selected.status === "open")
                ) ? (
                  <div className="detail-toolbar-primary">
                    {prUrl ? (
                      <a href={prUrl} target="_blank" rel="noreferrer" className="btn btn-primary pr-open" title={prUrl}>
                        Open {prLabel(prUrl)}
                        <ExternalLinkIcon />
                      </a>
                    ) : null}
                    {selected.source_ref && selected.kind !== "escalation" ? (
                      <button className="btn btn-primary" onClick={() => void openConversation()} disabled={openBusy}>
                        {openBusy ? <Spinner /> : null}
                        {openBusy ? "Opening…" : "Open conversation"}
                      </button>
                    ) : null}
                    {selected.kind === "plan" && selected.status === "open" && linkedTask ? (
                      <>
                        <div className="plan-approve-overrides">
                          <select
                            aria-label="Override harness for Building"
                            value={planOverrideTarget}
                            onChange={(e) => setPlanOverrideTarget(e.target.value)}
                            disabled={actionsLocked}
                          >
                            <option value="">Harness: {linkedTask.target || "default"}</option>
                            {availableTargets.map((t) => <option key={t} value={t}>{t}</option>)}
                          </select>
                          <input
                            aria-label="Override model for Building"
                            value={planOverrideModel}
                            onChange={(e) => setPlanOverrideModel(e.target.value)}
                            placeholder={linkedTask.model ? `Model: ${linkedTask.model}` : "Model (optional)"}
                            disabled={actionsLocked}
                          />
                        </div>
                        <button
                          className="btn btn-primary"
                          onClick={() => void (async () => {
                            if (actionsLocked) return;
                            setActionBusy(true);
                            setApprovePlanBusy(true);
                            setActionError(null);
                            setPlanConflict(null);
                            setPlanNotice(null);
                            try {
                              const overrides = {
                                ...(planOverrideTarget.trim() ? { target: planOverrideTarget.trim() } : {}),
                                ...(planOverrideModel.trim() ? { model: planOverrideModel.trim() } : {}),
                              };
                              const res = await api.approvePlan(
                                linkedTask.id,
                                planViewing.revisionId ?? undefined,
                                Object.keys(overrides).length ? overrides : undefined,
                              );
                              if (planViewing.revisionId) clearPlanDraft(window.localStorage, linkedTask.id, planViewing.revisionId);
                              if (res.mode === "repo") {
                                setPlanNotice({ kind: "ok", text: `Plan approved: Building session started${res.dispatch?.branch ? ` on ${res.dispatch.branch}` : ""}.` });
                              } else {
                                const total = res.children.length;
                                const errors = res.dispatch_errors ?? [];
                                const dispatched = total - errors.length;
                                const noun = total === 1 ? "task" : "tasks";
                                if (errors.length === 0) {
                                  setPlanNotice({ kind: "ok", text: `Plan approved: ${total} ${noun} created and dispatched.` });
                                } else {
                                  setPlanNotice({
                                    kind: "warn",
                                    text: `Plan approved: ${total} ${noun} created (${dispatched} dispatched). Dispatch failed for ${errors.map((e) => `${e.title}: ${e.error}`).join("; ")}`,
                                  });
                                }
                              }
                              applyItem({ ...selected, status: "resolved", resolved_ms: Date.now() });
                              lockActions();
                            } catch (err: unknown) {
                              if (err instanceof ApiError && err.status === 409 && err.data?.current_revision_id) {
                                setPlanConflict({
                                  fromRevisionId: planViewing.revisionId ?? "",
                                  fromVersion: planViewing.version ?? 1,
                                  toRevisionId: typeof err.data.current_revision_id === "string" ? err.data.current_revision_id : null,
                                  toVersion: typeof err.data.current_version === "number" ? err.data.current_version : null,
                                });
                              } else {
                                setActionError(errText(err));
                              }
                            } finally {
                              setApprovePlanBusy(false);
                              setActionBusy(false);
                            }
                          })()}
                          disabled={actionsLocked}
                          title={linkedTask.workspace_mode === "repo" && linkedTask.kind !== "spec"
                            ? "Create worktree on demand and start Building session"
                            : "Create and dispatch one task per sub-project, each carrying the contract"}
                        >
                          {approvePlanBusy ? <Spinner /> : null}
                          {approvePlanBusy ? "Approving…" : "Approve & build"}
                        </button>
                      </>
                    ) : null}
                    {selected.kind === "launch" && selected.status === "open" && linkedTask ? (
                      <button
                        className="btn btn-primary"
                        onClick={() => linkedTask.target && linkedTask.repo_path
                          ? void runAction(async () => { await api.dispatchTask(linkedTask.id, {}); return api.resolveItem(selected.id); })
                          : void (window.location.hash = "/tasks")}
                        disabled={actionsLocked}
                        title={linkedTask.target && linkedTask.repo_path ? "Start the agent on this task" : "Pick a repository and a harness on the task first"}
                      >
                        {actionBusy ? <Spinner /> : null}
                        {linkedTask.target && linkedTask.repo_path ? "Launch" : "Open task"}
                      </button>
                    ) : null}
                    {selected.kind === "amendment" && selected.status === "open" ? (
                      <>
                        <button className="btn btn-primary" disabled={actionsLocked} title="Write this amendment into the Jira ticket and onto the task"
                          onClick={() => void runAction(() => api.applyAmendment(selected.id))}>
                          {actionBusy ? <Spinner /> : null}Apply to Jira
                        </button>
                        <button className="btn" disabled={actionsLocked}
                          onClick={() => void runAction(() => api.rejectAmendment(selected.id))}>Reject</button>
                      </>
                    ) : null}
                  </div>
                ) : null}
                <div className="detail-toolbar-triage">
                  <button
                    className="btn btn-compact"
                    onClick={() => void runAction(() => api.resolveItem(selected.id))}
                    disabled={actionsLocked || selected.status === "resolved"}
                    aria-label="Acknowledge"
                    title="Acknowledge: the item leaves the open queue"
                  >
                    <ActionIcon name="acknowledge" />
                    <span className="btn-label">Acknowledge</span>
                  </button>
                  <button
                    className="btn btn-compact"
                    onClick={() => void runAction(() => api.archiveItem(selected.id))}
                    disabled={actionsLocked || selected.status === "archived"}
                    aria-label="Archive"
                    title="Archive the item without acting on it"
                  >
                    <ActionIcon name="archive" />
                    <span className="btn-label">Archive</span>
                  </button>
                  <SnoozeButton
                    key={selected.id}
                    disabled={actionsLocked}
                    onSnooze={(preset) => void runAction(() => api.snoozeItem(selected.id, snoozeUntil(preset)))}
                    onRemind={() => setReminderOpen(true)}
                  />
                  <ReportActionsMenu
                    item={selected}
                    task={linkedTask}
                    version={eventVersion}
                    disabled={actionsLocked}
                    isUnread={isItemUnread(selected, readMap)}
                    onMarkUnread={(id) => setReadMap((prev) => markItemUnread(prev, id))}
                    onFork={openFork}
                    onTangent={openTangent}
                  />
                </div>
              </div>
              {reminderOpen ? (
                <ReminderDialog
                  key={selected.id}
                  kind="item"
                  id={selected.id}
                  title={selected.title}
                  untilMs={selected.reminder_until_ms ?? null}
                  note={selected.reminder_note ?? null}
                  onSaved={() => undefined}
                  onClose={() => setReminderOpen(false)}
                />
              ) : null}
            </div>

            <div className="detail-body">
              {actionError ? <Callout tone="danger" role="alert" className="action-error">{actionError}</Callout> : null}
              {attachCmd ? (
                <div className="inline-ok">
                  Open it yourself: <code className="mono">{attachCmd}</code>
                </div>
              ) : null}
              {linkedTask?.session_todos?.length ? (
                <SessionTodosPanel todos={linkedTask.session_todos} collapsible defaultOpen={selectedInProgress} />
              ) : null}
              {checklistItems.length > 0 ? (
                <div className="checklist-rail" role="group" aria-label="Decision checklist progress">
                  {checklistItems.map((ci) => {
                    const active = checklistFilter === ci.aspect;
                    return (
                      <button
                        key={ci.aspect}
                        type="button"
                        className={`chip checklist-chip status-${ci.status}${active ? " chip-active" : ""}`}
                        onClick={() => setChecklistFilter((prev) => (prev === ci.aspect ? null : ci.aspect))}
                        title={`${ci.aspect}: ${ci.status}`}
                      >
                        <span>{ci.aspect}</span>
                        <span className="checklist-status-tag">{ci.status === "na" ? "N/A" : ci.status}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {selected.kind === "agreement" && linkedTask ? (
                <AgreementView
                  item={selected}
                  task={linkedTask}
                  availableTargets={availableTargets}
                  onConfirmed={() => {
                    applyItem({ ...selected, status: "resolved", resolved_ms: Date.now() });
                    lockActions();
                    refresh();
                  }}
                  onChangesRequested={(updated) => {
                    if (updated) applyItem(updated);
                    else refresh();
                  }}
                />
              ) : selected.kind === "plan" && linkedTask ? (
                <PlanView
                  item={selected}
                  task={linkedTask}
                  eventVersion={eventVersion}
                  externalConflict={planConflict}
                  onClearExternalConflict={clearPlanConflict}
                  onViewingRevisionChange={handlePlanViewingChange}
                  onChangesRequested={(updated) => {
                    if (updated) applyItem(updated);
                    else refresh();
                  }}
                />
              ) : grillRound.length > 0 ? (
                <>
                  {grillPreamble(grillSource) ? <Markdown text={grillPreamble(grillSource)} className="body-text" /> : null}
                  <GrillRoundReply
                    key={selected.id + selected.updated_ms}
                    questions={grillRound}
                    disabled={replyBusy || actionsLocked || selected.status !== "open"}
                    error={replyError}
                    onSend={(answers, extraNote) => sendReply(formatGrillAnswers(grillRound, answers, extraNote))}
                  />
                </>
              ) : structuredQuestions.length > 0 ? (
                <>
                  <ItemBody item={selected} />
                  <QuestionReply
                    key={selected.id + selected.elicitation}
                    questions={structuredQuestions}
                    disabled={replyBusy || actionsLocked || selected.status !== "open"}
                    error={replyError}
                    onSend={(answers) => sendReply("", undefined, answers)}
                  />
                </>
              ) : (
                <ItemBody item={selected} />
              )}
              {selected.context ? (
                <details className="context-drawer">
                  <summary>{selected.kind === "digest" && !selected.task_id ? "Analysis evidence" : "Recent agent output"}</summary>
                  <div className="disclosure-body"><pre className="body-text body-raw">{selected.context}</pre></div>
                </details>
              ) : null}
              {!selected.summary && selected.kind === "question" ? (
                <div className="summarize-row">
                  <button className="btn" onClick={() => void summarize()} disabled={summarizeBusy}>
                    {summarizeBusy ? <Spinner /> : null}
                    {summarizeBusy ? "Summarizing…" : "Summarize"}
                  </button>
                  <span className="muted">Runs an LLM summary of the body (~10s).</span>
                </div>
              ) : null}
            </div>

            {showReplyComposer ? (
              <div className="detail-actions">
                <div className="reply-block">
                  {(() => {
                    try {
                      const elicitation = selected.elicitation ? JSON.parse(selected.elicitation) as { kind?: string; persistPattern?: string } : null;
                      if (elicitation?.kind !== "permission") return null;
                      const choices = [
                        { value: "approve", label: "Approve" },
                        ...(elicitation.persistPattern ? [
                          { value: "session", label: `Allow commands starting with ${elicitation.persistPattern} for this session` },
                          { value: "always", label: `Always allow commands starting with ${elicitation.persistPattern}` },
                        ] : []),
                        { value: "reject", label: "Reject" },
                      ];
                      return <div className="option-row">{choices.map(({ value, label }) => (
                        <button key={value} className={value === "approve" ? "btn btn-primary" : "btn option-btn"}
                          onClick={() => void sendReply("", value)} disabled={replyBusy || actionsLocked || selected.status !== "open"}>{label}</button>
                      ))}</div>;
                    } catch { return null; }
                  })()}
                  {(() => {
                    let options: string[] = [];
                    try {
                      options = selected.options ? (JSON.parse(selected.options) as string[]) : [];
                    } catch {
                      options = [];
                    }
                    return options.length > 0 ? (
                      <div className="option-row">
                        {options.map((opt) => (
                          <button
                            key={opt}
                            className="btn option-btn"
                            onClick={() => void sendReply(opt)}
                            disabled={replyBusy || actionsLocked || selected.status !== "open"}
                          >
                            {opt}
                          </button>
                        ))}
                        <span className="muted">…or type below</span>
                      </div>
                    ) : null;
                  })()}
                  <textarea
                    ref={replyRef}
                    className="reply-input"
                    placeholder={selected.kind === "escalation"
                      ? "Answer the epic agent — your reply starts the next cycle…  (Cmd/Ctrl+Enter to send)"
                      : "Reply to the agent's terminal…  (Cmd/Ctrl+Enter to send)"}
                    value={replyText}
                    rows={2}
                    onChange={(e) => setReplyText(e.target.value)}
                    onKeyDown={onReplyKeyDown}
                  />
                  <div className="reply-foot">
                    <button className="btn btn-primary" onClick={() => void sendReply()} disabled={replyBusy || actionsLocked || !replyText.trim()}>
                      {replyBusy ? <Spinner /> : null}
                      {replyBusy ? "Sending…" : "Send & acknowledge"}
                      <kbd className="kbd" aria-hidden="true">⌘↵</kbd>
                    </button>
                    {replyOk ? <span className="inline-ok">{replyOk}</span> : null}
                    {replyError ? <span className="inline-error">{replyError}</span> : null}
                    {selected.snooze_until_ms !== null && selected.snooze_until_ms > now ? (
                      <span className="muted">Snoozed until {formatTs(selected.snooze_until_ms)}</span>
                    ) : null}
                    {selected.reminder_until_ms ? (
                      <span className="muted" title={selected.reminder_note ?? undefined}>
                        Reminder {shortWhen(selected.reminder_until_ms)}{selected.reminder_note ? `: ${selected.reminder_note}` : ""}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
      {forkSource ? (
        <ForkTaskDialog
          source={forkSource}
          onClose={() => setForkSource(null)}
          onDone={(taskId, dispatchError) => {
            setForkSource(null);
            refresh();
            setWorkflowNotice(dispatchError
              ? { kind: "warn", text: `Fork created, but it did not start: ${dispatchError}` }
              : { kind: "ok", text: `Fork created — its task is ${taskId.slice(0, 8)}.` });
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
              : { kind: "ok", text: `Tangent asked — its answer arrives here as a new item (task ${taskId.slice(0, 8)}).` });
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
