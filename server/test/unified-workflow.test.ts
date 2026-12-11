// End-to-end tests for ADR 0042: unified composable task workflow (Phases 1-4).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import { createHttpServer, type AppState } from "../api.ts";
import { CaptureEngine, type Hub } from "../capture.ts";
import { defaultConfig } from "../config.ts";
import { handleMcp } from "../agent-control.ts";
import { detectWorkspace } from "../workflow.ts";
import type { Item, Task, WorkspaceDetection } from "../types.ts";
import type { WorkerBackend, WorkerSession, WorkerStart } from "../worker.ts";

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init"],
    { stdio: "ignore" },
  );
}

async function withServer(
  fn: (ctx: {
    dir: string;
    repoDir: string;
    multiDir: string;
    plainDir: string;
    db: Db;
    started: WorkerStart[];
    sent: { address: string; message: string }[];
    events: { event: string; data: unknown }[];
    call: (method: string, path: string, body?: unknown) => Promise<Response>;
    state: AppState;
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "corral-unified-"));
  const repoDir = join(dir, "single-repo");
  const multiDir = join(dir, "multi");
  const plainDir = join(dir, "plain-folder");
  initGitRepo(repoDir);
  initGitRepo(join(multiDir, "api"));
  initGitRepo(join(multiDir, "web"));
  mkdirSync(plainDir, { recursive: true });

  const db = new Db(join(dir, "corral.db"));
  const started: WorkerStart[] = [];
  const sent: { address: string; message: string }[] = [];
  const events: { event: string; data: unknown }[] = [];
  let seq = 0;

  const backend: WorkerBackend = {
    name: "fake",
    async list(): Promise<WorkerSession[]> { return []; },
    async get(): Promise<WorkerSession | null> { return null; },
    async start(opts: WorkerStart): Promise<WorkerSession> {
      started.push(opts);
      const addr = `s${++seq}`;
      return {
        address: addr,
        name: opts.name ?? addr,
        task_id: opts.taskId ?? null,
        harness: opts.harness,
        status: "working",
        blocked_kind: null,
        state: "live",
        turn: 1,
        cwd: opts.git ? join(dir, "wt", addr) : opts.repoPath,
        created_ms: Date.now(),
        exit_code: null,
        parent: null,
      };
    },
    async send(address: string, message: string): Promise<void> {
      sent.push({ address, message });
    },
    async resolveElicitation(): Promise<void> {},
    async kill(): Promise<void> {},
    async read(): Promise<string> { return ""; },
    async history() { return ""; },
    async tree() { return []; },
    onEvent() { return { stop() {} }; },
  };

  const hub: Hub & { clients: Set<import("node:http").ServerResponse> } = {
    clients: new Set(),
    broadcast(event: string, data: unknown) {
      events.push({ event, data });
    },
  };

  const cfg = {
    ...defaultConfig(),
    token: "test",
    configDir: dir,
    dataDir: dir,
    assistant: [],
  };
  // Write config.json so PUT /api/config can persist.
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(dir, "config.json"), JSON.stringify(cfg, null, 2));

  const capture = new CaptureEngine(db, backend, hub, cfg);

  const state: AppState = {
    db,
    cfg,
    backend,
    hub,
    capture,
    jira: { configured: false } as unknown as AppState["jira"],
  };

  const server = createHttpServer(state);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  try {
    await fn({ dir, repoDir, multiDir, plainDir, db, started, sent, events, call, state });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Phase 1: workspace detection, preset validation, legacy mapping, and MCP", async () => {
  await withServer(async ({ repoDir, multiDir, plainDir, dir, call, state }) => {
    const dRepo = await (await call("GET", `/api/workspace/detect?path=${encodeURIComponent(repoDir)}`)).json() as WorkspaceDetection;
    assert.equal(dRepo.mode, "repo");
    assert.equal(dRepo.repo_count, 1);

    const dMulti = await (await call("GET", `/api/workspace/detect?path=${encodeURIComponent(multiDir)}`)).json() as WorkspaceDetection;
    assert.equal(dMulti.mode, "multi-repo");
    assert.deepEqual(dMulti.repos, ["api", "web"]);

    const dFolder = await (await call("GET", `/api/workspace/detect?path=${encodeURIComponent(plainDir)}`)).json() as WorkspaceDetection;
    assert.equal(dFolder.mode, "folder");

    const dMissing = detectWorkspace(join(dir, "nope"));
    assert.equal(dMissing.exists, false);
    assert.equal(dMissing.mode, null);

    // Invalid preset/workspace combinations return 400.
    assert.equal((await call("POST", "/api/tasks", { prompt: "x", repo_path: multiDir, workflow: { preset: "direct" } })).status, 400);
    assert.equal((await call("POST", "/api/tasks", { prompt: "x", repo_path: plainDir, workflow: { preset: "plan" } })).status, 400);

    // Unified Plan task on single repo succeeds.
    const planTask = await (await call("POST", "/api/tasks", { prompt: "Refactor auth", repo_path: repoDir, workflow: { preset: "plan" } })).json() as Task;
    assert.equal(planTask.kind, "code");
    assert.equal(planTask.stage, "draft");
    assert.equal(planTask.workspace_mode, "repo");

    // Legacy kind mapping keeps kind intact while populating unified columns.
    const legacyGrill = await (await call("POST", "/api/tasks", { kind: "grill", prompt: "Discuss", repo_path: plainDir })).json() as Task;
    assert.equal(legacyGrill.kind, "grill");
    assert.equal(legacyGrill.workspace_mode, "folder");
    assert.equal(JSON.parse(legacyGrill.workflow_json!).preset, "interview");

    // MCP corral_create_task supports preset.
    const mcpRes = await handleMcp(state, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "corral_create_task",
        arguments: {
          title: "MCP Interview",
          prompt: "Explore options",
          repo: plainDir,
          preset: "interview",
        },
      },
    }) as { result?: { isError?: boolean } };
    assert.equal(mcpRes.result?.isError, undefined);
    const mcpTasks = state.db.listTasks().filter((t) => t.title === "MCP Interview");
    assert.equal(mcpTasks.length, 1);
    assert.equal(mcpTasks[0].workspace_mode, "folder");
    assert.equal(JSON.parse(mcpTasks[0].workflow_json!).preset, "interview");
  });
});

test("Phase 2: mono-repo plan revisions, on-demand worktree, and multi-repo parent aggregation", async () => {
  await withServer(async ({ repoDir, multiDir, db, started, sent, call }) => {
    // 1. Mono-repo Plan -> Planning (no worktree) -> Plan report -> Request changes -> Approve & build (on-demand worktree + override).
    const task = await (await call("POST", "/api/tasks", {
      title: "Mono plan",
      prompt: "Add rate limiting",
      repo_path: repoDir,
      target: "claude",
      workflow: { preset: "plan" },
    })).json() as Task;

    const disp = await call("POST", `/api/tasks/${task.id}/dispatch`, { target: "claude" });
    if (disp.status !== 200) assert.fail(`dispatch failed (${disp.status}): ${await disp.text()}`);
    assert.equal(started[0].git, null, "Planning runs read-only without a worktree");
    assert.equal(db.getTask(task.id)?.stage, "planning");

    const planRes = await call("POST", "/api/reports", {
      task_id: task.id,
      kind: "plan",
      title: "Rate limit plan",
      human_plan: "Add token-bucket limiter to API gateway.",
      agent_plan: [{ step: "Add limiter middleware", verify: "npm test" }],
    });
    if (planRes.status !== 200) assert.fail(`planRes failed (${planRes.status}): ${await planRes.text()}`);
    const planItem = await planRes.json() as Item;
    assert.equal(planItem.kind, "plan");
    assert.equal(db.getTask(task.id)?.stage, "awaiting_approval");

    const revs = await (await call("GET", `/api/tasks/${task.id}/plan-revisions`)).json() as { current_revision_id: string; revisions: { human_plan: string; agent_plan: { step: string }[] }[] };
    assert.equal(revs.revisions.length, 1);
    assert.equal(revs.revisions[0].human_plan, "Add token-bucket limiter to API gateway.");
    assert.equal(revs.revisions[0].agent_plan.length, 1);

    // Request changes sets stage back to planning.
    const rcRes = await call("POST", `/api/tasks/${task.id}/request-plan-changes`, {
      revision_id: revs.current_revision_id,
      note: "Also add burst config",
    });
    assert.equal(rcRes.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(db.getTask(task.id)?.stage, "planning");

    // Approve & build with harness/model override creates worktree on demand.
    const appRes = await call("POST", `/api/tasks/${task.id}/approve-plan`, {
      revision_id: revs.current_revision_id,
      target: "codex",
      model: "gpt-5",
    });
    assert.equal(appRes.status, 200);
    const appData = await appRes.json() as { mode: string; task: Task; dispatch: { branch: string } };
    assert.equal(appData.mode, "repo");
    assert.equal(appData.task.stage, "building");
    assert.equal(appData.task.target, "codex");
    assert.equal(appData.task.model, "gpt-5");
    assert.ok(appData.dispatch.branch);
    assert.notEqual(started[1].git, null, "Building creates worktree on demand");
    assert.match(started[1].prompt, /Approved Plan/);
    assert.match(started[1].prompt, /Add limiter middleware/);

    // 2. Multi-repo parent aggregation (Q13).
    const mTask = await (await call("POST", "/api/tasks", {
      title: "Multi plan",
      prompt: "Sync schema",
      repo_path: multiDir,
      target: "claude",
      workflow: { preset: "plan" },
    })).json() as Task;
    await call("POST", "/api/reports", {
      task_id: mTask.id,
      kind: "plan",
      title: "Cross-repo plan",
      contract: "Shared JSON schema v2",
      subtasks: [
        { repo: "api", title: "Update API", prompt: "Update api" },
        { repo: "web", title: "Update Web", prompt: "Update web" },
      ],
    });
    const mRevs = await (await call("GET", `/api/tasks/${mTask.id}/plan-revisions`)).json() as { current_revision_id: string };
    const mApp = await (await call("POST", `/api/tasks/${mTask.id}/approve-plan`, { revision_id: mRevs.current_revision_id })).json() as { mode: string; children: Task[] };
    assert.equal(mApp.mode, "multi-repo");
    assert.equal(mApp.children.length, 2);
    assert.equal(db.getTask(mTask.id)?.stage, "building");
    assert.equal(db.getTask(mTask.id)?.status, "dispatched");

    // Mark first child done -> parent still building, child_summary reflects 1/2.
    await call("PATCH", `/api/tasks/${mApp.children[0].id}`, { status: "done" });
    assert.equal(db.getTask(mTask.id)?.stage, "building");
    const list1 = await (await call("GET", "/api/tasks")).json() as Task[];
    const parentRow = list1.find((t) => t.id === mTask.id)!;
    assert.equal(parentRow.child_summary?.total, 2);
    assert.equal(parentRow.child_summary?.done, 1);

    // Mark second child done -> parent automatically transitions to done.
    await call("PATCH", `/api/tasks/${mApp.children[1].id}`, { status: "done" });
    assert.equal(db.getTask(mTask.id)?.status, "done");
    assert.equal(db.getTask(mTask.id)?.stage, "done");
  });
});

test("Phase 3 & 4: interview settings, checklist rail, agreement exits, and passive build progress", async () => {
  await withServer(async ({ repoDir, plainDir, db, started, sent, call }) => {
    // Save custom interview settings.
    const cfgBefore = await (await call("GET", "/api/config")).json() as { interview: { default_depth: Record<string, string>; checklist: unknown[] } };
    assert.equal(cfgBefore.interview.default_depth.product, "balanced");
    const putRes = await call("PUT", "/api/config", {
      interview: {
        default_depth: { product: "deep", ux: "light", planning: "balanced", technical: "deep" },
        checklist: [{ id: "c1", domain: "product", aspect: "Scope", prompt: "What is out of scope?" }],
      },
    });
    assert.equal(putRes.status, 200);

    // Dispatch Interview task in repoDir.
    const t = await (await call("POST", "/api/tasks", {
      title: "Interview feature",
      prompt: "Design onboarding",
      repo_path: repoDir,
      target: "claude",
      workflow: { preset: "interview", challenge_depth: { product: "deep", ux: "balanced", planning: "light", technical: "deep" } },
    })).json() as Task;
    const dRes = await call("POST", `/api/tasks/${t.id}/dispatch`, { target: "claude" });
    if (dRes.status !== 200) assert.fail(`dispatch failed (${dRes.status}): ${await dRes.text()}`);
    assert.equal(started[0].git, null);
    assert.match(started[0].prompt, /\*\*Product:\*\* deep/);
    assert.match(started[0].prompt, /\*\*Scope\*\* \(product\): What is out of scope\?/);

    // Interview round with checklist_status.
    const qRes = await call("POST", "/api/reports", {
      task_id: t.id,
      kind: "question",
      title: "Round 1",
      body: "1. What is out of scope?",
      checklist_status: [{ aspect: "Scope", status: "discussing" }],
    });
    if (qRes.status !== 200) assert.fail(`qRes failed (${qRes.status}): ${await qRes.text()}`);
    const qItem = await qRes.json() as Item;
    assert.ok(qItem.checklist_status?.includes("Scope"));

    // Agreement report.
    const agRes = await call("POST", "/api/reports", {
      task_id: t.id,
      kind: "agreement",
      headline: "Scoped onboarding v1",
      decisions: [{ domain: "Product", summary: "Skip SSO for v1", decided_by: "human" }],
      out_of_scope: "- SSO",
      risks: "- Drop-off on step 2",
      recommended_next: "build",
    });
    assert.equal(agRes.status, 200);
    assert.equal(db.getTask(t.id)?.stage, "agreement");

    // Request agreement changes.
    const agChangeRes = await call("POST", `/api/tasks/${t.id}/request-agreement-changes`, { note: "Add telemetry" });
    assert.equal(agChangeRes.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(db.getTask(t.id)?.stage, "interview");

    // Confirm Agreement -> Build directly (creates worktree on demand, seeds Agreement).
    const confRes = await call("POST", `/api/tasks/${t.id}/confirm-agreement`, { next: "build", target: "codex" });
    assert.equal(confRes.status, 200);
    assert.equal(db.getTask(t.id)?.stage, "building");
    assert.notEqual(started[1].git, null, "Build directly creates worktree on demand");
    assert.match(started[1].prompt, /Confirmed Agreement/);
    assert.match(started[1].prompt, /Skip SSO for v1/);

    // Phase 4: Passive build progress updates progress_json without creating inbox items.
    const openItemsBefore = db.listItems({ status: "open" }).length;
    const progRes = await call("POST", "/api/reports", {
      task_id: t.id,
      kind: "progress",
      completed: 3,
      total: 8,
      current_step: "Write onboarding tests",
    });
    assert.equal(progRes.status, 200);
    assert.equal(db.listItems({ status: "open" }).length, openItemsBefore);
    const prog = JSON.parse(db.getTask(t.id)!.progress_json!);
    assert.equal(prog.completed, 3);
    assert.equal(prog.total, 8);
    assert.equal(prog.current_step, "Write onboarding tests");

    // Plain folder Agreement refuses `build` and `plan`, allows `finish` and `docs`.
    const fTask = await (await call("POST", "/api/tasks", {
      title: "Folder interview",
      prompt: "Notes",
      repo_path: plainDir,
      target: "claude",
      workflow: { preset: "interview" },
    })).json() as Task;
    await call("POST", "/api/reports", {
      task_id: fTask.id,
      kind: "agreement",
      headline: "Notes settled",
      decisions: [],
      out_of_scope: "",
      risks: "",
    });
    assert.equal((await call("POST", `/api/tasks/${fTask.id}/confirm-agreement`, { next: "build" })).status, 400);
    assert.equal((await call("POST", `/api/tasks/${fTask.id}/confirm-agreement`, { next: "plan" })).status, 400);
    const finRes = await call("POST", `/api/tasks/${fTask.id}/confirm-agreement`, { next: "finish" });
    assert.equal(finRes.status, 200);
    assert.equal(db.getTask(fTask.id)?.status, "done");
    assert.equal(db.getTask(fTask.id)?.stage, "done");
  });
});
