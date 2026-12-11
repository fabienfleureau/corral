import { Db } from "../server/db.ts";
import type { Favorite } from "../server/favorites.ts";
import { prItemBody, type PrInfo } from "../server/pr.ts";
import type { PrCheckRecurrence } from "../server/pr-ci-recurrence.ts";
import { classifyPrTriage } from "../server/pr-triage.ts";
import { STOPPED_RETRY_PIVOT_MS } from "../server/improvement-metrics.ts";
import { STOPPED_ESCALATED_METRIC } from "../server/stopped-retry.ts";
import type { Pull } from "../server/pulls.ts";
import type { Item, Task } from "../server/types.ts";
import type { TaskEvent } from "../server/task-events.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Worktree of the seeded epic's dispatched task: the epic rollup's task spend. */
export const SCREENSHOT_EPIC_WORKTREE = "/sample/worktrees/ex-102";

/** Written by scripts/capture-screenshot.sh so the Markdown-path link has a file. */
export const SCREENSHOT_MARKDOWN_PATH = "/tmp/corral-screenshot-plan.md";

/** The fixture's interview round: numbered context above lettered answers, and a
 *  numbered sub-list nested under one choice. */
const GRILL_ROUND = `Round 2 trims the last open questions. Answer a question at a time, or accept the recommendations.

---

❓ **Q7** - **Plan format for mono-repo and multi-repo tasks**

Today only the multi-repo flow keeps a plan: immutable revisions, a contract and one sub-task per repository. The mono-repo flow jumps straight to code.

Both flows would share one record:
1. A human plan: the decisions, in prose
2. An agent plan: the sub-tasks, one per repository
3. Immutable revisions, so an approved plan stays readable

How should the unified plan be stored?
- **A. One \`plan_revisions\` table for both flows** — always a human plan, agent sub-tasks only when the task spans repositories.
- **B. Keep the multi-repo contract and sub-tasks**, and let mono-repo tasks carry free Markdown with no structure.
- **C. Two tables**, one per flow, joined only when a task changes shape.

➡️ **Option A** — one shared table with optional sub-tasks. Confirm?

---

❓ **Q8** - **Build modes and check-ins**

Once a plan is approved, how much should the agent stop to report?
- **A. Build mode chosen at approval**:
  1. **Straight through** — one report at the end.
  2. **Step by step** — report between plan sub-tasks.
  3. **TDD** — report on each red/green pair.
- **B. No build mode**: the agent reports whenever it thinks the human is needed.

➡️ **Option A** — the build mode is part of the approval, so the human sets the pace before the run starts.`;

/** One favorite per context, plus more professional ones, to show the task form filter
 *  and (the OpenCode DeepSeek one) the peak-hours tag. */
export const screenshotFavorites: Favorite[] = [
  { name: "Careful review", harness: "claude", agent: "", model: "opus", reasoning: "high", context: "professional", review: "cubic" },
  { name: "Quick fix", harness: "codex", agent: "", model: "gpt-6.1-sol", reasoning: "low", context: "professional", review: "" },
  { name: "Bulk Go work", harness: "opencode", agent: "", model: "opencode-go/kimi-k3.1-pro", reasoning: "", context: "professional", review: "" },
  { name: "Cheap bulk", harness: "opencode", agent: "", model: "opencode-go/deepseek-v4.1-flash", reasoning: "", context: "professional", review: "" },
  { name: "Side project", harness: "opencode", agent: "", model: "opencode-go/claude-haiku-5-5", reasoning: "high", context: "personal", review: "" },
];

export function seedScreenshotData(db: Db): void {
  const rows: (Pick<Task, "id" | "title" | "status" | "target" | "model" | "reasoning" | "review"> & Partial<Pick<Task, "jira_key" | "jira_url" | "branch" | "pr_url" | "repeat_of" | "retry_of">>)[] = [
    { id: "sample-open", title: "Improve search results", status: "open", target: "codex", model: "gpt-5.4", reasoning: "high" },
    // A second task on the same topic: the two are what the merge form is for.
    { id: "sample-open-2", title: "Improve search ranking", status: "open", target: "claude", model: null, reasoning: null },
    { id: "sample-running", title: "Add keyboard navigation", status: "dispatched", target: "claude", model: null, reasoning: null, review: "cubic review --base main --json", jira_key: "EX-1234", jira_url: "https://jira.example.com/browse/EX-1234" },
    { id: "sample-done", title: "Update project documentation", status: "done", target: "codex", model: null, reasoning: null },
    // The task behind the "PR needs work" inbox item: the PR loop's escape
    // hatch (force refresh) lives on that row's detail pane.
    { id: "sample-pr-task", title: "fix(auth): refresh expired session tokens", status: "done", target: "claude", model: null, reasoning: null, branch: "fix/auth-refresh", pr_url: "https://gitlab.com/example/platform/-/merge_requests/29" },
    // The task behind the auto-captured question: its closing message carries
    // Markdown, which must render as prose and not as a raw code block.
    { id: "sample-stopped-task", title: "Investigate proposed KPI improvement", status: "dispatched", target: "claude", model: null, reasoning: null },
    // A task parked on a temporary provider quota: it stays under In progress
    // with the paused badge instead of reading as a stopped run (ADR 0035).
    { id: "sample-quota-paused", title: "Backfill the invoice export", status: "dispatched", target: "claude", model: null, reasoning: null },
    // A task whose label nearly matches a done one: the row shows the probable-repeat link.
    { id: "sample-repeat", title: "Update the project documentation again", status: "open", target: "codex", model: null, reasoning: null, repeat_of: "sample-done" },
    // A task archived (wrong repo) and recreated with the same label: the new row links its retry.
    { id: "sample-archived", title: "Fix widget size rounding", status: "archived", target: "claude", model: null, reasoning: null },
    { id: "sample-retry", title: "Fix widget size rounding", status: "open", target: "codex", model: null, reasoning: null, retry_of: "sample-archived" },
  ];
  const now = Date.UTC(2025, 0, 15, 12);
  rows.forEach((row, index) => db.insertTask({
    ...row,
    prompt: row.id === "sample-running" ? `${row.title}\n\nSpec: ${SCREENSHOT_MARKDOWN_PATH}` : row.title,
    repo_path: "/sample/example-project", target_state: "confirmed",
    base_branch: "main", branch: row.branch ?? null, worktree_path: null, assignee: null, jira_key: row.jira_key ?? null,
    jira_url: row.jira_url ?? null, jira_parent_key: null, pr_url: row.pr_url ?? null, pr_meta: null, terminal_address: null,
    exit_code: null, created_ms: now - index * 60000, updated_ms: now - index * 60000,
  }));
  // A review whose publish question was archived without a reply.
  db.insertTask({
    id: "sample-review", title: "Review feat(billing): prorate plan upgrades", prompt: "Review the MR", kind: "review",
    repo_path: "/sample/example-project", target: "claude", target_state: "confirmed", base_branch: "main", branch: null,
    worktree_path: null, assignee: null, jira_key: null, jira_url: null, jira_parent_key: null,
    pr_url: "https://gitlab.com/example/platform/-/merge_requests/31", pr_meta: null, status: "done", terminal_address: null,
    exit_code: null, created_ms: now - rows.length * 60000, updated_ms: now - rows.length * 60000,
  });
  db.updateTask("sample-review", { review_outcome: "skipped" }, false);
  // The interview behind the fixture's round: a grill task in flight, so its
  // inbox item renders as question cards instead of raw Markdown.
  db.insertTask({
    id: "sample-grill", title: "Grill: unify plan, build modes and check-ins", kind: "grill",
    prompt: "Interview me on the unified task workflow",
    repo_path: "/sample/example-project", target: "claude", target_state: "confirmed", base_branch: "main", branch: null,
    worktree_path: null, assignee: null, jira_key: null, jira_url: null, jira_parent_key: null,
    pr_url: null, pr_meta: null, status: "dispatched", terminal_address: "fixture-session-grill",
    exit_code: null, created_ms: now - 8 * 60_000, updated_ms: now - 8 * 60_000,
  });
  // How the done task ended: the task row shows it next to the status.
  db.updateTask("sample-done", { outcome: "merged" }, false);
  // A topic the human merged into one task: the two sources keep their trail as
  // archived rows, and the merged task shows what it absorbed.
  const mergeSources = [
    { id: "sample-merge-a", title: "Search: try ripgrep", offset: 16 },
    { id: "sample-merge-b", title: "Search: skip ignored paths", offset: 15 },
  ];
  for (const source of mergeSources) {
    db.insertTask({
      id: source.id, title: source.title, prompt: source.title, kind: "code",
      repo_path: "/sample/example-project", target: "claude", target_state: "confirmed",
      base_branch: "main", branch: null, worktree_path: null, assignee: null,
      jira_key: null, jira_url: null, jira_parent_key: null, pr_url: null, pr_meta: null,
      status: "archived", terminal_address: null, exit_code: null,
      created_ms: now - source.offset * 60_000, updated_ms: now - source.offset * 60_000,
    });
    db.updateTask(source.id, { merged_into: "sample-merged" }, false);
  }
  db.insertTask({
    id: "sample-merged", title: "Search rework: ripgrep, ignore rules", kind: "code",
    prompt: "One PR that lands the search rework: ripgrep, then the ignore rules.",
    repo_path: "/sample/example-project", target: "claude", target_state: "confirmed",
    base_branch: "main", branch: null, worktree_path: null, assignee: null,
    jira_key: null, jira_url: null, jira_parent_key: null, pr_url: null, pr_meta: null,
    status: "open", terminal_address: null, exit_code: null,
    merged_from: JSON.stringify(mergeSources.map((source) => source.id)),
    created_ms: now - 14 * 60_000, updated_ms: now - 14 * 60_000,
  });

  // A deliberate reminder on a running task (ADR 0035): the row shows it and
  // the overflow menu offers to change or clear it.
  db.updateTask("sample-running", {
    reminder_until_ms: Date.now() + 3 * 3_600_000,
    reminder_note: "Check the review comments after the deploy",
    reminder_count: 1,
  }, false);
  // A fork and a tangent on the running task: the two workflow actions, with
  // their relation badges on the rows they produced.
  db.insertTask({
    id: "sample-fork", title: "Fork: Add keyboard navigation", kind: "code",
    prompt: "Take a different implementation of \"Add keyboard navigation\" on its own branch and open one pull request.",
    repo_path: "/sample/example-project", target: "codex", target_state: "suggested",
    base_branch: "corral/keyboard-navigation-b4c0cc", branch: null, worktree_path: null, assignee: null,
    jira_key: null, jira_url: null, jira_parent_key: null, pr_url: null, pr_meta: null,
    forked_from: "sample-running", status: "open", terminal_address: null, exit_code: null,
    created_ms: now - 55_000, updated_ms: now - 55_000,
  });
  db.insertTask({
    id: "sample-tangent", title: "Tangent: Add keyboard navigation — does the focus trap already handle Escape?", kind: "ops",
    prompt: "Does the focus trap already handle Escape?\n\n## Side question on \"Add keyboard navigation\"",
    repo_path: "/sample/example-project", target: "claude", target_state: "confirmed",
    base_branch: null, branch: null, worktree_path: null, assignee: null,
    jira_key: null, jira_url: null, jira_parent_key: null, pr_url: null, pr_meta: null,
    tangent_of: "sample-running", status: "open", terminal_address: null, exit_code: null,
    created_ms: now - 50_000, updated_ms: now - 50_000,
  });

  db.insertSessionCleanupRun({
    id: "sample-cleanup-1",
    ran_ms: now - 12 * 60_000,
    dry_run: false,
    trigger: "scheduled",
    scanned: 6,
    corral_owned: 5,
    external_ignored: 1,
    kept_active: 2,
    cleaned: 2,
    would_clean: 0,
    failed: 0,
    warnings: 1,
    by_reason: { terminal_task: 1, finished_kpi: 1, stale_dispatched: 1 },
    items: [
      {
        address: "sess-orphan-done",
        name: "corral-update-docs",
        harness: "codex",
        status: "done",
        task_id: "sample-done",
        task_title: "Update project documentation",
        created_ms: now - 3_600_000,
        reason: "terminal_task",
        detail: "Task is done without a worktree; session was never archived",
        action: "archived",
      },
      {
        address: "sess-orphan-kpi",
        name: "KPI: Review turnaround · a1b2c3d4",
        harness: "claude",
        status: "done",
        task_id: null,
        task_title: null,
        created_ms: now - 7_200_000,
        reason: "finished_kpi",
        detail: "KPI cycle finished without archiving its session",
        action: "archived",
      },
      {
        address: "sess-stale-1",
        name: "corral-investigate-kpi",
        harness: "claude",
        status: "idle",
        task_id: "sample-stopped-task",
        task_title: "Investigate proposed KPI improvement",
        created_ms: now - 30 * 3_600_000,
        reason: "stale_dispatched",
        detail: "Dispatched task is idle for >24h with no open inbox item",
        action: "warning",
      },
    ],
  });
  seedMultiRepo(db, now);
  db.insertRepo({ id: "sample-work", name: "example-project", path: "/sample/example-project", jira_prefix: "EX", context: null, source: "manual", created_ms: now });
  db.insertRepo({ id: "sample-home", name: "side-project", path: "/sample/side-project", jira_prefix: null, context: "personal", source: "manual", created_ms: now });
  db.raw.exec("CREATE TABLE IF NOT EXISTS analysis_agent_settings (id INTEGER PRIMARY KEY CHECK(id = 1), repo TEXT NOT NULL DEFAULT '', favorite TEXT NOT NULL DEFAULT '')");
  db.raw.exec("INSERT OR REPLACE INTO analysis_agent_settings (id, repo, favorite) VALUES (1, '/sample/side-project', '')");
  seedInboxItems(db, now);
  seedEpic(db, now);
  seedTaskHistory(db, now);
  seedPulls(db, now);
  seedKpis(db, now);
  seedAgentRuns(db, now);
  seedStoppedRuns(db);
  seedPrWaits(db);
}

/** Dispatch, ready-for-review and resolution times for the Improve page's PR
 *  wait table. Its window ends at the real now, so these follow Date.now();
 *  merged PRs are archived items on tasks no board lists them for; the open
 *  one reuses the epic's existing PR item and only gains events. */
function seedPrWaits(db: Db): void {
  const now = Date.now();
  const hour = 3_600_000;
  const insert = db.raw.prepare("INSERT INTO metrics_events (ts, name, ref, data) VALUES (?, ?, ?, ?)");
  const waits: { task: string; item: string; dispatched: number; ready: number; merged: number | null }[] = [
    { task: "sample-running", item: "fixture-pr-merged-1", dispatched: 80, ready: 74, merged: 50 },
    { task: "sample-epic-request", item: "fixture-pr-merged-2", dispatched: 60, ready: 58, merged: 20 },
    { task: "sample-open", item: "fixture-pr-merged-3", dispatched: 40, ready: 31, merged: 29 },
    { task: "sample-epic-EX-102", item: "sample-epic-pr-EX-102", dispatched: 30, ready: 26, merged: null },
  ];
  for (const w of waits) {
    if (w.merged !== null) {
      db.insertItem({
        id: w.item, kind: "pr", status: "archived", title: "PR merged", summary: "", body: "", context: "", options: null,
        ready: 1, handling: 0, source_ref: null, task_id: w.task, structured: 1, created_ms: now - w.ready * hour,
        updated_ms: now - w.merged * hour, resolved_ms: now - w.merged * hour, snooze_until_ms: null,
      });
    }
    insert.run(now - w.dispatched * hour, "task.dispatched", w.task, JSON.stringify({ target: "claude" }));
    insert.run(now - w.ready * hour, "item.ready_for_review", w.item, JSON.stringify({ task_id: w.task }));
  }
}

/** Dispatches and stopped-run escalations around the default pivot, so the
 *  Improve page's stopped-run table has rows. The pivot is fixed, unlike `now`. */
function seedStoppedRuns(db: Db): void {
  const hour = 3_600_000;
  const insert = db.raw.prepare("INSERT INTO metrics_events (ts, name, ref, data) VALUES (?, ?, ?, ?)");
  const runs: [number, string, string, boolean][] = [
    [-90, "sample-done", "codex", true], [-80, "sample-done", "codex", false], [-70, "sample-pr-task", "claude", true],
    [-60, "sample-pr-task", "claude", true], [-50, "sample-stopped-task", "claude", false], [-40, "sample-open", "codex", true],
    [2, "sample-done", "codex", false], [4, "sample-pr-task", "claude", true], [6, "sample-stopped-task", "claude", false],
  ];
  for (const [offset, taskId, target, escalated] of runs) {
    const ts = STOPPED_RETRY_PIVOT_MS + offset * hour;
    insert.run(ts, "task.dispatched", taskId, JSON.stringify({ target }));
    if (escalated) insert.run(ts + hour, STOPPED_ESCALATED_METRIC, taskId, JSON.stringify({ item_id: `fixture-stop-${offset}`, category: "silent", attempts: 1 }));
  }
}

/** The fixture has no worker, so seed the tracked terminals Corral would have
 *  recorded from session events: the in-progress badge reads their last status. */
function seedAgentRuns(db: Db, now: number): void {
  const runs = [
    { task_id: "sample-running", address: "fixture-session-running", agent: "claude", last_status: "working" },
    { task_id: "sample-spec", address: "fixture-session-stopped", agent: "claude", last_status: "idle" },
    { task_id: "sample-stopped-task", address: "fixture-session-stopped-2", agent: "claude", last_status: "idle" },
    { task_id: "sample-epic-EX-102", address: "fixture-session-blocked", agent: "codex", last_status: "blocked" },
    { task_id: "sample-grill", address: "fixture-session-grill", agent: "claude", last_status: "blocked" },
    // Parked on a quota cap, probed again in three hours (ADR 0035).
    { task_id: "sample-quota-paused", address: "fixture-session-quota", agent: "claude", last_status: "error" },
  ];
  for (const run of runs) {
    db.updateTask(run.task_id, { terminal_address: run.address }, false);
    db.upsertTerminal({ ...run, name: null, last_turn: 3, updated_ms: now });
  }
  db.setTerminalPause("fixture-session-quota", "quota", Date.now() + 3 * 3_600_000);
}

/** Defined KPIs with a report, so the KPI page shows the two-column layout. */
export function seedKpis(db: Db, now: number): void {
  const settings = {
    name: "Weekly active reporters",
    definition: "Count distinct accounts that submitted a report during the week, UTC.",
    unit: "accounts", sources: "warehouse.reports, dashboard/activity",
    repoPath: "/sample/example-project", favorite: "Careful review",
    intervalHours: 24, context: "Exclude test accounts.",
    goal: { target: 1800, direction: "increase", deadline: "2025-06-30", why: "Reporting volume drives the quarterly renewal review." },
  };
  const report = {
    summary: "Reporting is steady week over week, but **mobile submissions dropped** in the latest window.\n\n- The events table has no device field\n- Weekend coverage is incomplete\n\nSee the [activity dashboard](https://example.com/activity) for the daily breakdown.",
    measurement: { value: 1420, from: "2025-01-06", to: "2025-01-13", sources: ["warehouse.reports", "[dashboard/activity](https://example.com/activity)"] },
    dataNeeds: ["Add a `device` field to mobile submission events; see the [event schema](https://example.com/schema)."],
    productQuestions: ["Should **trial accounts** count as reporters?"],
    proposals: [{ title: "Add device field to submission events", rationale: "Would explain the **mobile gap** and sharpen the weekly count:\n\n- Split mobile and desktop trends\n- Confirm the drop is real", evidence: "`dashboard/activity`, panel 3" }],
    memory: "Previous cycles confirmed the warehouse job completes by 06:00 UTC.\n\n- Keep that cut-off in mind for the next window",
    trajectory: { onTrack: "no", confidence: "medium", rationale: "Growth of about 20 accounts a week reaches roughly 1,900 only if the mobile gap closes; at the current pace the target lands in August." },
    goalReview: { verdict: "ambitious", rationale: "Needs +27% in six months; reachable only if mobile submissions recover." },
  };
  db.raw.prepare(`INSERT OR REPLACE INTO kpi_monitors
    (id, settings, run_state, report, report_ms, last_measurement, finished_ms)
    VALUES (?, ?, 'complete', ?, ?, ?, ?)`).run(
    "kpi-1", JSON.stringify(settings), JSON.stringify(report), now, JSON.stringify(report.measurement), now,
  );
  db.raw.prepare("UPDATE kpi_monitors SET goal_baseline = ? WHERE id = 'kpi-1'").run(JSON.stringify({ value: 1300, to: "2024-11-11" }));
  const weekly = [1300, 1315, 1340, 1332, 1360, 1371, 1388, 1395, 1410, 1420];
  weekly.forEach((value, index) => {
    const from = new Date(Date.UTC(2024, 10, 4) + index * 7 * 86_400_000).toISOString().slice(0, 10);
    const to = new Date(Date.UTC(2024, 10, 11) + index * 7 * 86_400_000).toISOString().slice(0, 10);
    db.raw.prepare("INSERT OR REPLACE INTO kpi_measurements (kpi_id, from_day, to_day, value, sources, recorded_ms) VALUES ('kpi-1', ?, ?, ?, ?, ?)")
      .run(from, to, value, JSON.stringify(["warehouse.reports"]), now);
  });
  db.raw.prepare("INSERT OR REPLACE INTO kpi_monitors (id, settings) VALUES (?, ?)").run("kpi-2", JSON.stringify({
    name: "Median review time",
    definition: "Median hours from review request to first substantive review.",
    unit: "hours", sources: "", repoPath: "", favorite: "", intervalHours: 0, context: "",
  }));
}

/** A multi-repo spec with its plan waiting for approval, and a code task a
 *  previous plan created. */
/** One epic: a merged task, a PR ready, a task ready to launch (stacked), a blocked one and a killed ticket. */
export function seedEpic(db: Db, now = Date.UTC(2025, 0, 15, 12)): void {
  db.insertEpic({ id: "sample-epic", jira_key: "EX-100", title: "Widget sizes across the platform", description: "Design v1", error: null,
    favorite_name: "Careful review", repo_path: "/sample/example-project", synced_ms: now, created_ms: now - 86_400_000 });
  const rows: { key: string; title: string; status: Task["status"]; repo: string; branch?: string; pr?: string; jiraStatus?: string; worktree?: string }[] = [
    { key: "EX-101", title: "Add a size field to the widget API", status: "done", repo: "/sample/example-project", branch: "feat/widget-size-api", pr: "https://gitlab.com/example/platform/-/merge_requests/31" },
    { key: "EX-102", title: "Store widget sizes", status: "dispatched", repo: "/sample/example-project", branch: "feat/widget-size-store", pr: "https://gitlab.com/example/platform/-/merge_requests/32", worktree: SCREENSHOT_EPIC_WORKTREE },
    { key: "EX-103", title: "Show the size in the console", status: "open", repo: "/sample/side-project" },
    { key: "EX-104", title: "Document widget sizes", status: "open", repo: "/sample/example-project" },
    { key: "EX-105", title: "Keep legacy size labels in sync", status: "open", repo: "/sample/example-project", jiraStatus: "Killed" },
  ];
  rows.forEach((r, i) => db.insertTask({
    id: `sample-epic-${r.key}`, title: `${r.key} ${r.title}`, prompt: r.title, repo_path: r.repo, target: "claude", target_state: "confirmed",
    base_branch: null, branch: r.branch ?? null, worktree_path: r.worktree ?? null, assignee: null, jira_key: r.key, jira_url: `https://jira.example.com/browse/${r.key}`,
    jira_parent_key: "EX-100", jira_status: r.jiraStatus ?? null, pr_url: r.pr ?? null, pr_meta: null, status: r.status, terminal_address: null, exit_code: null,
    created_ms: now - (10 - i) * 60_000, updated_ms: now - (10 - i) * 60_000, epic_id: "sample-epic",
  }));
  // A task created from the Epic page's request field: tracked on the Tasks
  // page, but it has no Jira ticket and must not appear on the epic board.
  db.insertTask({
    id: "sample-epic-request", title: "Draft a note on widget sizes", prompt: "Draft a note on widget sizes",
    repo_path: "/sample/example-project", target: "claude", target_state: "confirmed",
    base_branch: null, branch: null, worktree_path: null, assignee: null, jira_key: null,
    jira_url: null, jira_parent_key: null, jira_status: null, pr_url: null, pr_meta: null,
    status: "open", terminal_address: null, exit_code: null,
    created_ms: now - 30_000, updated_ms: now - 30_000, epic_id: "sample-epic",
  });
  db.replaceEpicTickets("sample-epic", [
    ...rows.map((r) => ({
      epic_id: "sample-epic",
      jira_key: r.key,
      title: `${r.key} ${r.title}`,
      description: r.title,
      jira_url: `https://jira.example.com/browse/${r.key}`,
      jira_status: r.jiraStatus ?? "To Do",
      jira_parent_key: "EX-100",
      suggested_repo_path: r.repo,
      updated_ms: now,
    })),
    // Synced Jira ticket with no Corral task yet: appears in "ready to launch"
    // so the Epic page shows the repository picker and "Create & dispatch".
    {
      epic_id: "sample-epic",
      jira_key: "EX-106",
      title: "EX-106 Validate widget size units in CLI",
      description: "Validate numeric widget size units in the CLI before sending requests.",
      jira_url: "https://jira.example.com/browse/EX-106",
      jira_status: "To Do",
      jira_parent_key: "EX-100",
      suggested_repo_path: "",
      updated_ms: now,
    },
  ]);
  db.replaceEpicLinks("sample-epic", [
    { task_key: "EX-102", blocked_by_key: "EX-101" },
    { task_key: "EX-105", blocked_by_key: "EX-101" },
    { task_key: "EX-103", blocked_by_key: "EX-102" },
    { task_key: "EX-104", blocked_by_key: "EX-103" },
    { task_key: "EX-106", blocked_by_key: "EX-101" },
  ]);
  const pr = (key: string, ready: number): Item => ({
    id: `sample-epic-pr-${key}`, kind: "pr", status: "open", title: `PR ${ready ? "ready for review" : "needs work"}: ${key}`, summary: ready ? "ready for review" : "checks pending", body: "", context: "",
    options: null, ready, handling: 0, source_ref: null, task_id: `sample-epic-${key}`, structured: 1, created_ms: now, updated_ms: now, resolved_ms: null, snooze_until_ms: null,
  });
  db.insertItem(pr("EX-102", 1));
  // The design changed after EX-102 started: it is impacted; EX-104 has a proposed amendment.
  db.insertDesign({ epic_id: "sample-epic", version: 1, body: "Widgets get a `size` field (small, medium, large).", reason: "Imported from Jira", author: "jira", created_ms: now - 86_400_000 });
  db.insertDesign({ epic_id: "sample-epic", version: 2, body: "Widgets get a numeric `size` in millimetres instead of named sizes.", reason: "Named sizes were too coarse", author: "human", created_ms: now - 3_600_000 });
  db.updateTask("sample-epic-EX-102", { design_version: 1 }, false);
  const amendmentItem: Item = {
    id: "sample-epic-amendment", kind: "amendment", status: "open", title: "Amend EX-104 Document widget sizes", summary: "Epic EX-100, design v2",
    body: "Document `size` as a number of millimetres, not small/medium/large. Update the examples and the API reference accordingly.", context: "", options: null, ready: 1, handling: 0,
    source_ref: null, task_id: "sample-epic-EX-104", structured: 1, created_ms: now, updated_ms: now, resolved_ms: null, snooze_until_ms: null,
  };
  db.insertItem(amendmentItem);
  db.insertAmendment({ id: "sample-amendment", epic_id: "sample-epic", task_id: "sample-epic-EX-104", design_version: 2, body: amendmentItem.body, status: "proposed", item_id: amendmentItem.id, created_ms: now });
  const agentSettings = {
    repoPath: "/sample/example-project",
    favorite: "Careful review",
    intervalHours: 24,
    context: "Use millimetres everywhere; keep legacy size labels read-only during migration.",
    escalation: "blockers_only",
    // One running task fills the cap: the Epic page shows the queue instead of a launch.
    maxConcurrentTasks: 1,
  };
  const agentReport = {
    summary: "Implemented the widget storage layer and verified the API + storage flow end-to-end.\n\n- **2 of 4** discovered steps are complete\n- Waiting on a clarification before updating the console form",
    steps: [
      { title: "Add numeric size field to widget API", status: "done", details: "Merged on `feat/widget-size-api` with schema validation.", ticketKey: "EX-101" },
      { title: "Persist widget sizes in SQLite and update read endpoints", status: "done", details: "Implemented migration and unit tests on `feat/widget-size-store`.", ticketKey: "EX-102" },
      { title: "Render size input and millimetre formatting in the console", status: "blocked", details: "Blocked on clarification about decimal precision in the UI.", ticketKey: "EX-103" },
      { title: "Update API documentation and migration examples", status: "pending", details: "Queued once console formatting is settled.", ticketKey: "EX-104" },
    ],
    actionsTaken: [
      "Added `size_mm` column migration and storage tests in `example-project`.",
      "Updated `POST /v1/widgets` and `GET /v1/widgets` serializers to return `size_mm`.",
    ],
    problems: [
      "`side-project` console build failed on an unrelated Node 20 lockfile check; needs lockfile refresh before UI PR.",
    ],
    specGaps: [
      "Design v2 specifies millimetres but does not define minimum/maximum allowed values or rounding rules.",
    ],
    clarifications: [
      "Should the console accept decimal millimetres (e.g. `12.5 mm`) or whole integers only?",
    ],
    e2e: {
      status: "passed",
      summary: "Verified widget creation, persistence and retrieval with `size_mm` against a local fixture server.",
      commands: ["npm test -- server/test/widgets-e2e.test.ts"],
      gaps: ["Console UI E2E not yet run because `EX-103` is waiting on decimal-precision clarification."],
    },
    nextSteps: [
      "Implement `EX-103` console input once decimal precision is confirmed.",
      "Run full browser E2E across API and console.",
    ],
    memory: "API and storage use integer/float `size_mm`.\n\n- Console repo lives at `/sample/side-project`\n- Run `npm test -- server/test/widgets-e2e.test.ts` for API E2E",
  };
  db.raw.prepare(`INSERT OR REPLACE INTO epic_agents
    (epic_id, settings, run_state, report, report_ms, finished_ms)
    VALUES (?, ?, 'complete', ?, ?, ?)`).run(
    "sample-epic", JSON.stringify(agentSettings), JSON.stringify(agentReport), now, now,
  );
  // The last cycle flagged a clarification, so the epic has an inbox escalation
  // waiting: the item the human answers instead of opening the Epic page.
  const escalationItem: Item = {
    id: "sample-epic-escalation", kind: "escalation", status: "open", title: "Epic EX-100 needs an answer",
    summary: "1 clarification · 1 problem · 1 missing spec",
    body: [
      "**EX-100 · Widget sizes across the platform**",
      "",
      `The cycle that finished ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC reported 1 clarification · 1 problem · 1 missing spec and 2/4 steps done.`,
      "",
      "## Clarifications needed",
      "",
      "- Should the console accept decimal millimetres (e.g. `12.5 mm`) or whole integers only?",
      "",
      "## Problems & blockers",
      "",
      "- `side-project` console build failed on an unrelated Node 20 lockfile check; needs lockfile refresh before the UI PR.",
      "",
      "## Missing specs & info",
      "",
      "- Design v2 specifies millimetres but does not define minimum/maximum allowed values or rounding rules.",
      "",
      "---",
      "Reply here to answer: your reply becomes the next cycle's one-time instruction and starts it. Standing constraints belong in the epic agent's persistent context on the Epic page.",
    ].join("\n"),
    context: "", options: null, ready: 1, handling: 0,
    source_ref: "epic-agent:sample-epic", task_id: null, structured: 1,
    created_ms: now, updated_ms: now, resolved_ms: null, snooze_until_ms: null,
  };
  db.insertItem(escalationItem);
  // Coordinator cycle windows over the synthetic usage logs, which are written
  // relative to the real clock (seedScreenshotUsage), so the Epic and Usage
  // pages show cycle spend next to child task spend.
  for (const hoursAgo of [24, 72]) {
    db.insertEpicAgentCycle({
      id: `sample-epic-cycle-${hoursAgo}`,
      epic_id: "sample-epic",
      started_ms: Date.now() - hoursAgo * 3_600_000 - 1_800_000,
      finished_ms: Date.now() - hoursAgo * 3_600_000 + 1_800_000,
    });
  }
}

export function seedMultiRepo(db: Db, now = Date.UTC(2025, 0, 15, 12)): void {
  const v1Contract = "`POST /v1/widgets` accepts `{size: \"s\" | \"m\" | \"l\"}` and returns it unchanged.\n\n### Delivery order\n\n`api-spec` first, then `core`.";
  const v1Subtasks = [
    { repo: "api-spec", title: "Add `size` to the Widget schema", prompt: "Add the `size` enum to `openapi.yaml` and bump the spec version." },
    { repo: "core", title: "Persist and return `size`", prompt: "Store `size` on widgets and return it from `POST /v1/widgets`." },
  ];
  const contract = "`POST /v1/widgets` accepts `{size: \"s\" | \"m\" | \"l\"}` with an optional `Idempotency-Key` header and returns it unchanged (`409` on key reuse with a different payload).\n\n### Delivery order\n\n`api-spec` first, then `core`.";
  const subtasks = [
    { repo: "api-spec", title: "Add `size` and `Idempotency-Key` to the Widget schema", prompt: "Add the `size` enum and `Idempotency-Key` header to `openapi.yaml` and bump the spec version." },
    { repo: "core", title: "Persist and return `size` with idempotency", prompt: "Store `size` on widgets, enforce `Idempotency-Key` on `POST /v1/widgets`, and return `409` on conflicting retries." },
  ];
  const base = {
    prompt: "Add a size to widgets", repo_path: "/sample/workspace", target: "claude", target_state: "confirmed" as const, base_branch: null,
    branch: null, worktree_path: null, assignee: null, jira_key: null, jira_url: null, jira_parent_key: null, pr_url: null, pr_meta: null,
    terminal_address: null, exit_code: null, created_ms: now - 2 * 60_000, updated_ms: now - 2 * 60_000,
  };
  const v1Id = "sample-plan-rev-1";
  const v2Id = "sample-plan-rev-2";
  db.insertTask({
    ...base,
    id: "sample-spec",
    title: "Add a size to widgets",
    kind: "spec",
    status: "dispatched",
    model: null,
    reasoning: null,
    spec: JSON.stringify({ contract, subtasks, revision_id: v2Id, version: 2 }),
  });
  db.insertTask({ ...base, id: "sample-child", title: "Expose widget colors", kind: "code", status: "open", repo_path: "/sample/workspace/core", model: null, reasoning: null, parent_task_id: "sample-spec", created_ms: now - 3 * 60_000, updated_ms: now - 3 * 60_000 });
  const render = (c: string, subs: typeof subtasks) =>
    ["## Contract", "", c, "", "## Sub-tasks", "", ...subs.flatMap((s, i) => [`### ${i + 1}. ${s.title} — \`${s.repo}\``, "", s.prompt, ""])].join("\n").trimEnd();
  const v1Body = render(v1Contract, v1Subtasks);
  const body = render(contract, subtasks);
  db.insertPlanRevision({
    id: v1Id, task_id: "sample-spec", version: 1, title: "Add a size to widgets",
    contract: v1Contract, subtasks: v1Subtasks, markdown: v1Body, created_ms: now - 150_000,
  });
  db.insertPlanRevision({
    id: v2Id, task_id: "sample-spec", version: 2, title: "Add a size to widgets",
    contract, subtasks, markdown: body, created_ms: now - 90_000,
  });
  db.insertPlanReview({
    id: "sample-plan-review-1",
    task_id: "sample-spec",
    revision_id: v1Id,
    note: "Define retry behavior before splitting repo work.",
    comments: [{
      section: "Contract",
      repo: null,
      quote: '`POST /v1/widgets` accepts `{size: "s" | "m" | "l"}` and returns it unchanged.',
      body: "Require an optional Idempotency-Key header and return 409 on conflicting retries.",
    }],
    created_ms: now - 120_000,
  });
  db.insertItem({
    id: "sample-plan", kind: "plan", status: "open", title: "Add a size to widgets", summary: body, body, context: "", options: null,
    ready: 1, handling: 0, source_ref: null, task_id: "sample-spec", structured: 1,
    created_ms: now - 90_000, updated_ms: now - 90_000, resolved_ms: null, snooze_until_ms: null,
  });
}

/** The Pull Requests listing: what awaits the human (their own PRs, a requested
 *  review) plus colleagues' open PRs in the repos they can push to. */
export function seedPulls(db: Db, now = Date.UTC(2025, 0, 15, 12)): void {
  const minute = 60_000;
  const pulls: Pull[] = [
    {
      id: "https://github.com/example/project/pull/312", host: "github", number: 312, repo: "example/project",
      title: "feat(cli): add a --json flag to task history", author: "fabienf", isMine: true, awaitingMe: true,
      state: "open", url: "https://github.com/example/project/pull/312", color: "orange",
      reason: "checks running", updated_ms: now - 8 * minute,
    },
    {
      id: "https://github.com/example/project/pull/289", host: "github", number: 289, repo: "example/project",
      title: "fix(auth): refresh expired session tokens", author: "camille", isMine: false, awaitingMe: true,
      state: "open", url: "https://github.com/example/project/pull/289", color: "red",
      reason: "1 failing check", updated_ms: now - 24 * minute,
    },
    {
      id: "https://github.com/example/project/pull/303", host: "github", number: 303, repo: "example/project",
      title: "refactor(inbox): split the item pane into components", author: "thomas", isMine: false, awaitingMe: false,
      state: "open", url: "https://github.com/example/project/pull/303", color: "green",
      reason: "checks green, reviewed", updated_ms: now - 95 * minute,
    },
    {
      id: "https://gitlab.com/example/platform/-/merge_requests/31", host: "gitlab", number: 31, repo: "example/platform",
      title: "Draft: stream usage events instead of polling", author: "lea", isMine: false, awaitingMe: false,
      state: "draft", url: "https://gitlab.com/example/platform/-/merge_requests/31", color: "orange",
      reason: "draft", updated_ms: now - 3 * 60 * minute,
    },
    {
      id: "https://gitlab.com/example/platform/-/merge_requests/28", host: "gitlab", number: 28, repo: "example/platform",
      title: "chore(deps): bump the worker base image", author: "yuki", isMine: false, awaitingMe: false,
      state: "open", url: "https://gitlab.com/example/platform/-/merge_requests/28", color: "orange",
      reason: "2 unresolved review comments", updated_ms: now - 5 * 60 * minute,
    },
  ];
  db.raw.prepare("INSERT INTO pull_snapshot (id, fetched_ms, pulls) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET fetched_ms=excluded.fetched_ms, pulls=excluded.pulls")
    .run(now, JSON.stringify(pulls));
}

/** History for the tasks the inbox screenshots open: the dispatch timeline of
 *  the Jira-imported task (the one whose question is in the inbox) and the PR
 *  loop of the task behind the "PR needs work" row. */
export function seedTaskHistory(db: Db, now = Date.UTC(2025, 0, 15, 12)): void {
  const hour = 60 * 60_000;
  const events: { task: string; at: number; kind: TaskEvent["kind"]; message: string; data?: Record<string, unknown> }[] = [
    { task: "sample-running", at: now - 50 * hour, kind: "created", message: "Imported from Jira EX-1234", data: { source: "jira", key: "EX-1234", jira_status: "To Do" } },
    { task: "sample-running", at: now - 26 * hour, kind: "updated", message: "Model: sonnet", data: { field: "model", to: "sonnet" } },
    { task: "sample-running", at: now - 25 * hour, kind: "prompt", message: "Initial prompt sent to claude", data: { source: "dispatch", harness: "claude", model: "sonnet", reasoning: "high", chars: 1834, text: "Add keyboard navigation\n\nEvery list in the app is tab-navigable except the inbox: j/k should move the selection and enter should open the item." } },
    { task: "sample-running", at: now - 25 * hour, kind: "status", message: "Status: open → dispatched", data: { from: "open", to: "dispatched" } },
    { task: "sample-running", at: now - 25 * hour, kind: "session", message: "Worktree: /sample/example-project-worktrees/feat-keyboard-nav", data: { to: "/sample/example-project-worktrees/feat-keyboard-nav" } },
    { task: "sample-running", at: now - 25 * hour, kind: "jira", message: "Jira: To Do → In Progress", data: { from: "To Do", to: "In Progress" } },
    { task: "sample-running", at: now - 4 * hour, kind: "prompt", message: "Review comments sent to the agent (2)", data: { source: "pr-comments", threads: 2, pr: "https://github.com/example/project/pull/58" } },
    { task: "sample-running", at: now - 30_000, kind: "question", message: "Agent asked: Which keyboard shortcut should open the command palette?", data: { capture: "elicitation" } },
    { task: "sample-done", at: now - 47 * hour, kind: "created", message: "Task created", data: { source: "manual" } },
    { task: "sample-done", at: now - 46 * hour, kind: "status", message: "Status: open → dispatched", data: { from: "open", to: "dispatched" } },
    { task: "sample-done", at: now - 6 * hour, kind: "status", message: "Status: dispatched → done", data: { from: "dispatched", to: "done" } },
    { task: "sample-done", at: now - 5 * hour, kind: "prompt", message: "Merge conflicts sent to the agent (base main)", data: { source: "pr-conflict", base: "main", pr: "https://github.com/example/project/pull/57" } },
    { task: "sample-pr-task", at: now - 5 * hour, kind: "created", message: "Task created", data: { source: "manual" } },
    { task: "sample-pr-task", at: now - 4 * hour, kind: "pr", message: "PR linked: https://gitlab.com/example/platform/-/merge_requests/29", data: { to: "https://gitlab.com/example/platform/-/merge_requests/29" } },
    { task: "sample-pr-task", at: now - 3 * hour, kind: "pr", message: "PR no longer ready: 1 unresolved review comment, 1 failing check", data: { pr: "https://gitlab.com/example/platform/-/merge_requests/29" } },
  ];
  for (const event of events) {
    db.insertTaskEvent({
      task_id: event.task,
      ts: event.at,
      kind: event.kind,
      message: event.message,
      data: event.data ? JSON.stringify(event.data) : null,
    });
  }
}

/** Open inbox items: a ready PR, a PR still needing work, two questions — the
 *  first snoozed twice, the last one from the Jira-imported task, so rows show ticket provenance. Plus,
 *  for the in-progress view, a PR item the agent is handling (merge conflicts)
 *  whose task has already reported done. */
export function seedInboxItems(db: Db, now = Date.UTC(2025, 0, 15, 12)): void {
  const pr = (overrides: Partial<PrInfo>): PrInfo => ({
    url: "https://github.com/example/project/pull/42",
    title: "feat(search): rank results by recency",
    state: "OPEN",
    number: 42,
    description: "## Why\n\nRecent results are buried under old but heavily linked ones.\n\n## What\n\nRank by recency and show why a result matched.",
    additions: 142,
    deletions: 38,
    changed_files: 6,
    mergeable: "MERGEABLE",
    base_ref: "main",
    review_decision: null,
    human_approvals: null,
    checks: { total: 3, failed: 0, pending: false },
    threads: [],
    ...overrides,
  });
  const readyPr = pr({
    changed_file_paths: ["server/search.ts", "server/test/search.test.ts", "web/src/pages/Search.tsx", "web/src/styles.css", "docs/search.md", "server/api.ts"],
  });
  const readyTriage = classifyPrTriage(readyPr);
  const workPr = pr({
    url: "https://gitlab.com/example/platform/-/merge_requests/29",
    title: "fix(auth): refresh expired session tokens",
    number: 29,
    description: "## Why\n\nLong-lived tabs lost their session after the access token expired.\n\n## What\n\nRefresh the token before the request and retry once on 401.",
    additions: 64,
    deletions: 12,
    changed_files: 3,
    changed_file_paths: ["server/auth/session.ts", "server/test/auth.test.ts", "web/src/api.ts"],
    checks: { total: 3, failed: 1, pending: false },
    threads: [{ id: "note-1", author: "reviewer", body: "Please cover the concurrent refresh case." }],
  });
  const workTriage = classifyPrTriage(workPr);
  // A named check that failed on three distinct heads: the observe-only PR
  // item readout from the Liza study's first experiment.
  const workRecurrence: PrCheckRecurrence = {
    episode: "name:unit-tests|b1a9e4c",
    key: "name:unit-tests",
    name: "unit-tests",
    shas: ["b1a9e4c", "7d0f2ab", "e53c981"],
    urls: [
      "https://github.com/example/project/actions/runs/101",
      "https://github.com/example/project/actions/runs/102",
      "https://github.com/example/project/actions/runs/103",
    ],
  };
  const items: Item[] = [
    {
      id: "sample-pr-ready",
      kind: "pr",
      status: "open",
      title: "PR ready for review: feat(search): rank results by recency",
      summary: "ready for review",
      body: prItemBody(readyPr, readyTriage),
      context: "",
      options: null,
      ready: 1,
      triage: JSON.stringify(readyTriage),
      source_ref: null,
      task_id: null,
      structured: 1,
      created_ms: now - 20 * 60_000,
      updated_ms: now - 20 * 60_000,
      resolved_ms: null,
      snooze_until_ms: null,
    },
    {
      id: "sample-pr-work",
      kind: "pr",
      status: "open",
      title: "PR needs work: fix(auth): refresh expired session tokens",
      summary: "1 unresolved review comment, 1 failing check",
      body: prItemBody(workPr, workTriage, workRecurrence),
      context: "",
      options: null,
      ready: 0,
      triage: JSON.stringify(workTriage),
      // Its task is dispatched, so the item was captured from a session: the
      // header shows both primary actions (PR and conversation).
      source_ref: "fixture-session-pr-work",
      task_id: "sample-pr-task",
      structured: 1,
      created_ms: now - 3 * 60 * 60_000,
      updated_ms: now - 3 * 60 * 60_000,
      resolved_ms: null,
      snooze_until_ms: null,
    },
    {
      id: "sample-question",
      kind: "question",
      status: "open",
      title: "Which page size should the search endpoint default to?",
      summary: "",
      body: "Both clients paginate, but they disagree on the default.\n\n- `20` keeps the first response small.\n- `50` halves the number of round trips for bulk imports.\n\nThe endpoint is not public yet, so either default is cheap to change later.",
      context: "",
      options: JSON.stringify(["20", "50", "none"]),
      ready: 1,
      source_ref: null,
      task_id: null,
      structured: 1,
      created_ms: now - 26 * 60 * 60_000,
      updated_ms: now - 26 * 60 * 60_000,
      resolved_ms: null,
      snooze_until_ms: null,
    },
    {
      id: "sample-jira-question",
      kind: "question",
      status: "open",
      title: "Which keyboard shortcut should open the command palette?",
      summary: "",
      body: "Two shortcuts are already taken on this platform. Pick the one the new palette grabs.",
      context: "",
      options: JSON.stringify(["Cmd/Ctrl+K", "Cmd/Ctrl+Shift+P", "none"]),
      ready: 0,
      source_ref: null,
      task_id: "sample-running",
      structured: 1,
      created_ms: now - 30_000,
      updated_ms: now - 30_000,
      resolved_ms: null,
      snooze_until_ms: null,
      // A deliberate reminder that came due: the row says so instead of
      // looking like a fresh question.
      reminder_until_ms: now - 60_000,
      reminder_note: "Waiting on the platform team's shortcut decision",
      reminder_count: 1,
    },
    {
      id: "sample-wait",
      kind: "wait",
      status: "open",
      title: "Waiting for the staging deploy to finish",
      summary: "Check the deploy before the next cycle",
      body: "The agent parked this work until the staging deploy finishes instead of polling it.",
      context: "",
      options: null,
      ready: 1,
      source_ref: null,
      task_id: null,
      structured: 1,
      created_ms: now - 4 * 60 * 60_000,
      updated_ms: now - 4 * 60 * 60_000,
      resolved_ms: null,
      snooze_until_ms: null,
      // Future, so the item waits under Snoozed until it is due.
      reminder_until_ms: Date.now() + 4 * 3_600_000,
      reminder_note: "Check the deploy before the next cycle",
      reminder_count: 1,
    },
    {
      id: "sample-stopped-question",
      kind: "question",
      status: "open",
      title: "Agent stopped without reporting",
      summary: "",
      body: "**Evidence checks out** (fixture snapshot 2025-01-15T12:00Z): 30d = 202 failed / 3112.\n\n- Qovery-side failures explain most of the gap\n- The engine root cause is still unknown\n\nReview the [evidence](https://example.com/evidence) or the [Weekly KPI artifact](https://claude.ai/public/artifacts/kpi-weekly-reporters-fixture) before replying.",
      context: "",
      options: null,
      ready: 1,
      // The focus view resumes this one: a saved decision and first action.
      decision: "Is the evidence enough to reply to the customer?",
      next_step: "Check the 30-day failure numbers against the weekly KPI report",
      source_ref: "fixture-session-stopped-2",
      task_id: "sample-stopped-task",
      structured: 0,
      created_ms: now - 10 * 60 * 60_000,
      updated_ms: now - 10 * 60 * 60_000,
      resolved_ms: null,
      snooze_until_ms: null,
    },
    {
      id: "sample-pr-rebase",
      kind: "pr",
      status: "open",
      title: "PR needs work: chore(ci): bump the release workflow to Node 22",
      summary: "merge conflicts",
      body: prItemBody(pr({
        url: "https://github.com/example/project/pull/57",
        title: "chore(ci): bump the release workflow to Node 22",
        number: 57,
        description: "## Why\n\nRelease builds still run on Node 20.\n\n## What\n\nMove the release job to Node 22.",
        additions: 9,
        deletions: 7,
        changed_files: 1,
        mergeable: "CONFLICTING",
        checks: { total: 2, failed: 0, pending: false },
      })),
      context: "",
      options: null,
      ready: 0,
      handling: 1,
      source_ref: null,
      task_id: "sample-done",
      structured: 1,
      created_ms: now - 45 * 60_000,
      updated_ms: now - 5 * 60_000,
      resolved_ms: null,
      snooze_until_ms: null,
    },
  ];
  for (const item of items) db.insertItem(item);
  // An interview round: agents number the things a question is about right
  // above the lettered answers, so the detail pane has to tell context lists
  // and nested sub-lists from the choices themselves.
  db.insertItem({
    id: "sample-grill-round",
    kind: "question",
    status: "open",
    title: "Round 2 — Plan format, challenge depth and check-ins",
    summary: "",
    body: GRILL_ROUND,
    context: "",
    options: null,
    ready: 0,
    source_ref: "fixture-session-grill",
    task_id: "sample-grill",
    structured: 0,
    created_ms: now - 8 * 60_000,
    updated_ms: now - 8 * 60_000,
    resolved_ms: null,
    snooze_until_ms: null,
  });
  // A question put off twice already: the inbox flags it and lists it first.
  db.snoozeItem("sample-question", now - 2 * 60 * 60_000);
  db.snoozeItem("sample-question", now - 60 * 60_000);

  // Synthetic benchmark suite, tasks, run, attempts, and multi-judge scores (#/benchmarks, ADR 0041).
  if (typeof (db as unknown as { insertBenchmarkSuite?: unknown }).insertBenchmarkSuite === "function") {
    const judges = [
      { label: "Claude Opus Judge", harness: "claude", model: "opus", reasoning: "high" },
      { label: "Codex Sol Judge", harness: "codex", model: "gpt-6.1-sol", reasoning: "medium" },
    ];
    db.insertBenchmarkSuite({
      id: "bench-suite-smoke",
      name: "Core Corral Smoke",
      description: "Representative bugfix, feature, and refactor tasks from merged PRs",
      judges,
      default_timeout_ms: 900_000,
      default_concurrency: 2,
      runs_per_task: 1,
      created_ms: now - 3_600_000,
      updated_ms: now - 1_800_000,
    });
    const benchTasks = [
      { id: "bench-task-1", title: "Fix auth token refresh", check_command: "npm test" },
      { id: "bench-task-2", title: "Add keyboard navigation", check_command: "npm test && npm run build" },
      { id: "bench-task-3", title: "Prorate plan upgrades", check_command: "npm test" },
    ];
    for (const bt of benchTasks) {
      db.insertBenchmarkTask({
        id: bt.id,
        suite_id: "bench-suite-smoke",
        source_task_id: null,
        title: bt.title,
        prompt: bt.title,
        repo_path: "/sample/example-project",
        base_sha: "a1b2c3d4e5f60000",
        reference_diff: "diff --git a/src/index.ts b/src/index.ts\n+export const ok = true;\n",
        pr_url: null,
        check_command: bt.check_command,
        judge_notes: "",
        attachments: [],
        created_ms: now - 3_500_000,
        updated_ms: now - 3_500_000,
      });
    }
    const candidates = [
      { key: "fav:Careful review", label: "Careful review", favorite: "Careful review", harness: "claude", model: "opus", reasoning: "high" },
      { key: "fav:Quick fix", label: "Quick fix", favorite: "Quick fix", harness: "codex", model: "gpt-6.1-sol", reasoning: "low" },
      { key: "adhoc:opencode:deepseek-v4.1", label: "opencode / deepseek-v4.1", harness: "opencode", model: "opencode-go/deepseek-v4.1-flash", reasoning: null },
    ];
    db.insertBenchmarkRun({
      id: "bench-run-1",
      suite_id: "bench-suite-smoke",
      status: "completed",
      candidates,
      task_ids: benchTasks.map((t) => t.id),
      runs_per_task: 1,
      timeout_ms: 900_000,
      concurrency: 2,
      include_reviewer: false,
      pause_on_quota: true,
      judges,
      created_ms: now - 1_800_000,
      started_ms: now - 1_800_000,
      finished_ms: now - 1_200_000,
      error: null,
    });
    const matrix: [number, number, "pass" | "fail", number, number, boolean, number, number][] = [
      // [candIdx, taskIdx, check, raw, composite, disagreement, durMs, costUsd]
      [0, 0, "pass", 92.5, 92.5, false, 94_000, 0.142],
      [0, 1, "pass", 88.0, 88.0, false, 118_000, 0.185],
      [0, 2, "pass", 90.0, 90.0, false, 102_000, 0.156],
      [1, 0, "pass", 85.0, 85.0, false, 48_000, 0.064],
      [1, 1, "fail", 78.0, 40.0, true, 62_000, 0.078],
      [1, 2, "pass", 81.5, 81.5, false, 53_000, 0.069],
      [2, 0, "pass", 76.0, 76.0, false, 71_000, 0.021],
      [2, 1, "fail", 68.0, 40.0, false, 88_000, 0.026],
      [2, 2, "pass", 74.5, 74.5, false, 65_000, 0.019],
    ];
    matrix.forEach(([ci, ti, check, raw, comp, dis, dur, cost], idx) => {
      const attemptId = `bench-att-${idx + 1}`;
      const cand = candidates[ci];
      const bt = benchTasks[ti];
      db.insertBenchmarkAttempt({
        id: attemptId,
        run_id: "bench-run-1",
        task_id: bt.id,
        candidate_key: cand.key,
        candidate_label: cand.label,
        candidate: cand,
        repeat_index: 0,
        status: "completed",
        session_address: null,
        candidate_diff: `diff --git a/src/${bt.id}.ts b/src/${bt.id}.ts\n+// candidate ${cand.label}\n`,
        check_status: check,
        check_exit_code: check === "pass" ? 0 : 1,
        check_output: check === "pass" ? "All tests passed." : "FAIL: expected 200, got 401",
        raw_judge_score: raw,
        composite_score: comp,
        disagreement: dis,
        // First attempt carries a timed-out judge so captures show its retry.
        judge_warning: idx === 0,
        duration_ms: dur,
        input_tokens: 18_000,
        output_tokens: 2_400,
        cost_usd: cost,
        error: null,
        created_ms: now - 1_800_000 + idx * 1000,
        started_ms: now - 1_800_000 + idx * 1000,
        finished_ms: now - 1_800_000 + idx * 1000 + dur,
      });
      judges.forEach((j, ji) => {
        const timedOut = idx === 0 && ji === 1;
        db.insertBenchmarkJudgment({
          id: `bench-judg-${idx + 1}-${ji + 1}`,
          attempt_id: attemptId,
          judge_index: ji,
          judge_label: j.label,
          judge: j,
          status: timedOut ? "errored" : "ok",
          correctness: timedOut ? null : 4.5,
          completeness: timedOut ? null : 4,
          code_quality: timedOut ? null : 4.5,
          tests: timedOut ? null : check === "pass" ? 4.5 : 3,
          score: timedOut ? null : dis ? (ji === 0 ? raw + 12 : raw - 12) : raw,
          rationale: timedOut ? "" : "Clean change addressing the prompt requirements.",
          raw_output: "{}",
          error: timedOut ? "Judge timed out" : null,
          duration_ms: 4_200,
          created_ms: now - 1_200_000,
        });
      });
    });
  }
}

/** Synthetic Claude session logs so the Usage page has chart data in captures. */
export function seedScreenshotUsage(home: string): void {
  const models = [
    { id: "claude-opus-5-5", output: 18_000 },
    { id: "claude-sonnet-5-5", output: 32_000 },
    { id: "claude-haiku-5-5", output: 60_000 },
    { id: "claude-opus-4-7", output: 12_000 },
  ];
  const dir = join(home, ".claude", "projects", "corral-screenshot-fixture");
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  const now = Date.now();
  for (let day = 6; day >= 0; day--) {
    for (const [mi, model] of models.entries()) {
      for (let call = 0; call < 2 + (day % 2); call++) {
        lines.push(JSON.stringify({
          type: "assistant",
          requestId: `fixture-${day}-${mi}-${call}`,
          cwd: "/sample/example-project",
          timestamp: new Date(now - day * 86_400_000 - call * 3_600_000).toISOString(),
          message: {
            id: `msg-${day}-${mi}-${call}`,
            model: model.id,
            usage: {
              input_tokens: 1_000 + call * 400,
              output_tokens: model.output + call * 1_000,
              cache_read_input_tokens: model.output * 2,
            },
          },
        }));
      }
    }
  }
  // A child task of the seeded epic runs in its own worktree: exact rollup spend.
  for (let call = 0; call < 3; call++) {
    lines.push(JSON.stringify({
      type: "assistant",
      requestId: `fixture-epic-task-${call}`,
      cwd: SCREENSHOT_EPIC_WORKTREE,
      timestamp: new Date(now - 2 * 86_400_000 - call * 3_600_000).toISOString(),
      message: {
        id: `msg-epic-task-${call}`,
        model: "claude-opus-5-5",
        usage: { input_tokens: 4_000 + call * 500, output_tokens: 6_000, cache_read_input_tokens: 9_000 },
      },
    }));
  }
  writeFileSync(join(dir, "usage.jsonl"), lines.join("\n") + "\n");

  // Synthetic Antigravity transcript (one omnigent session) for the agent chart.
  const agyLogs = join(home, ".omnigent", "antigravity-native", "fixture", "agy-home", ".gemini", "antigravity-cli", "brain", "fixture-conversation", ".system_generated", "logs");
  mkdirSync(agyLogs, { recursive: true });
  const steps: string[] = [];
  for (let day = 6; day >= 0; day--) {
    for (let call = 0; call < 3; call++) {
      steps.push(JSON.stringify({
        step_index: steps.length,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(now - day * 86_400_000 - call * 3_600_000).toISOString(),
        model: call === 2 ? "gemini-4-hydrogen-high" : "gemini-4-neon-medium",
        input_tokens: 20_000 + call * 5_000,
        cache_read_tokens: 40_000,
        output_tokens: 6_000 + day * 500,
      }));
    }
  }
  writeFileSync(join(agyLogs, "transcript_full.jsonl"), steps.join("\n") + "\n");

  // Synthetic Claude quota snapshot (ccstatusline cache) for sidebar + Usage rings.
  const ccDir = join(home, ".cache", "ccstatusline");
  mkdirSync(ccDir, { recursive: true });
  writeFileSync(
    join(ccDir, "usage.json"),
    JSON.stringify({
      sessionUsage: 24,
      sessionResetAt: new Date(now + 2 * 3_600_000 + 15 * 60_000).toISOString(),
      weeklyUsage: 8,
      weeklyResetAt: new Date(now + 4 * 86_400_000).toISOString(),
    }) + "\n",
  );

  // Synthetic Codex session log with rate limits for sidebar + Usage rings.
  const codexDir = join(home, ".codex", "sessions", "2026", "11", "23");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(
    join(codexDir, "rollout-fixture.jsonl"),
    [
      JSON.stringify({ type: "turn_context", timestamp: new Date(now - 3 * 86_400_000).toISOString(), payload: { model: "gpt-6.1-sol" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(now - 3 * 86_400_000).toISOString(),
        payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100_000, cached_input_tokens: 50_000, output_tokens: 10_000 } } },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(now - 86_400_000).toISOString(),
        payload: { type: "token_count", info: { total_token_usage: { input_tokens: 350_000, cached_input_tokens: 150_000, output_tokens: 45_000 } } },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(now - 5 * 60_000).toISOString(),
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 900_000, cached_input_tokens: 400_000, output_tokens: 130_000 } },
          rate_limits: {
            plan_type: "Plus",
            primary: {
              used_percent: 42,
              window_minutes: 300,
              resets_at: Math.floor((now + 3 * 3_600_000) / 1000),
            },
            secondary: {
              used_percent: 68,
              window_minutes: 10080,
              resets_at: Math.floor((now + 3 * 86_400_000) / 1000),
            },
          },
        },
      }),
    ].join("\n") + "\n",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dbPath, configPath] = process.argv.slice(2);
  if (!dbPath) throw new Error("Pass a new fixture database path");
  const db = new Db(dbPath);
  try { seedScreenshotData(db); } finally { db.close(); }
  if (configPath) {
    // The config lives at <home>/.config/corral/config.json; the usage scanner
    // reads the same temporary home through the server's HOME.
    seedScreenshotUsage(dirname(dirname(dirname(configPath))));
    const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    writeFileSync(configPath, JSON.stringify({ ...config, favorites: screenshotFavorites }, null, 2) + "\n");
  }
}
