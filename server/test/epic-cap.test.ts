// Epic concurrency cap (ADR 0032): the epic's own tasks may not fan out past
// `maxConcurrentTasks`. The cap lives on the launch endpoints the epic agent
// calls, so a launch past it is refused with a queue signal instead of starting
// another session.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpServer, type AppState } from "../api.ts";
import type { Config } from "../config.ts";
import { Db } from "../db.ts";
import { DEFAULT_MAX_CONCURRENT_TASKS, capFromSettings, epicCapMessage, epicConcurrency, normalizeMaxConcurrentTasks } from "../epic-cap.ts";
import type { Task } from "../types.ts";
import type { WorkerBackend, WorkerSession, WorkerStart } from "../worker.ts";

const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, title: `${id} title`, prompt: "work", repo_path: "/sample/repo", target: "claude", target_state: "confirmed",
  base_branch: null, branch: null, worktree_path: null, assignee: null, jira_key: id, jira_url: null,
  jira_parent_key: null, jira_status: null, pr_url: null, pr_meta: null, status: "open",
  terminal_address: null, exit_code: null, created_ms: 1, updated_ms: 1, epic_id: "e", epic_out: 0, ...over,
});

test("cap settings default, validate and survive legacy settings JSON", () => {
  assert.equal(DEFAULT_MAX_CONCURRENT_TASKS, 3);
  assert.equal(normalizeMaxConcurrentTasks(undefined), 3);
  assert.equal(normalizeMaxConcurrentTasks(null), 3);
  assert.equal(normalizeMaxConcurrentTasks(1), 1);
  assert.equal(normalizeMaxConcurrentTasks("4"), 4);
  assert.throws(() => normalizeMaxConcurrentTasks(0), /between 1 and 10/);
  assert.throws(() => normalizeMaxConcurrentTasks(11), /between 1 and 10/);
  assert.throws(() => normalizeMaxConcurrentTasks(1.5), /whole number/);
  assert.throws(() => normalizeMaxConcurrentTasks("many"), /whole number/);

  // Settings saved before the cap existed read as the default, not as 0.
  assert.equal(capFromSettings(JSON.stringify({ repoPath: "/w", favorite: "F" })), DEFAULT_MAX_CONCURRENT_TASKS);
  assert.equal(capFromSettings(JSON.stringify({ maxConcurrentTasks: 2 })), 2);
  assert.equal(capFromSettings("not json"), DEFAULT_MAX_CONCURRENT_TASKS);
});

test("epicConcurrency counts dispatched tasks only, oldest first", () => {
  const tasks = [
    task("E-3", { created_ms: 30, status: "dispatched" }),
    task("E-1", { created_ms: 10, status: "dispatched" }),
    task("E-2", { created_ms: 20, status: "open" }),
    task("E-4", { created_ms: 40, status: "done" }),
  ];
  const two = epicConcurrency(tasks, 3);
  assert.equal(two.running, 2);
  assert.equal(two.at_limit, false);
  assert.deepEqual(two.running_tasks.map((t) => t.id), ["E-1", "E-3"]);

  const capped = epicConcurrency(tasks, 2);
  assert.equal(capped.at_limit, true, "a launch is refused once running reaches the cap");

  assert.equal(epicConcurrency([], 1).at_limit, false, "an idle epic is never at its cap");
  assert.match(epicCapMessage(capped), /2 of 2 task slots busy \(E-1, E-3\)/);
  assert.match(epicCapMessage(epicConcurrency([task("E-1", { status: "dispatched" })], 1)), /1 of 1 task slot busy/);
  // A task created from the Epic page has no Jira key: its title names the slot.
  assert.match(epicCapMessage(epicConcurrency([task("x", { jira_key: null, status: "dispatched" })], 1)), /\(x title\)/);
});

function fakeBackend(started: WorkerStart[]): WorkerBackend {
  return {
    name: "fake",
    async start(s: WorkerStart): Promise<WorkerSession> {
      started.push(s);
      return {
        address: `session-${started.length}`, task_id: s.taskId, name: s.name, harness: s.harness,
        status: "working", blocked_kind: null, state: "live", turn: 1, cwd: s.repoPath,
        created_ms: Date.now(), exit_code: null, parent: null,
      };
    },
    list: async () => [], get: async () => null, read: async () => "", send: async () => undefined,
    resolveElicitation: async () => undefined, kill: async () => undefined, history: async () => "",
    tree: async () => [], onEvent: () => ({ stop: () => undefined }),
  } as unknown as WorkerBackend;
}

test("a launch past the epic cap is refused with a queue signal, and a finished task frees the slot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-epic-cap-"));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-q", "-m", "init"]);
  const db = new Db(":memory:");
  const started: WorkerStart[] = [];
  const server = createHttpServer({
    db,
    cfg: { token: "test", configDir: dir, host: "localhost", port: 4787 } as Config,
    backend: fakeBackend(started),
    hub: { broadcast() { /* no clients */ } },
  } as unknown as AppState);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const now = Date.now();
    db.insertEpic({ id: "e", jira_key: "E-1", title: "E", description: "", error: null, favorite_name: null, repo_path: dir, synced_ms: now, created_ms: now });
    db.insertTask(task("E-1", { status: "dispatched", branch: "feat/e1", terminal_address: "s0", repo_path: dir }));
    db.insertTask(task("E-2", { repo_path: dir }));
    db.replaceEpicLinks("e", [{ task_key: "E-2", blocked_by_key: "E-1" }]);

    // Default cap is 3: one running task leaves room.
    const view = await call("GET", "/api/epics/e/agent");
    assert.equal(view.status, 200);
    assert.equal((view.body.concurrency as { limit: number }).limit, DEFAULT_MAX_CONCURRENT_TASKS);
    assert.equal((view.body.concurrency as { running: number }).running, 1);

    // Lower the cap to 1: E-1 now holds the only slot.
    const configured = await call("PUT", "/api/epics/e/agent", { repoPath: dir, favorite: "", intervalHours: 0, context: "", maxConcurrentTasks: 1 });
    assert.equal(configured.status, 200);
    assert.equal((configured.body.concurrency as { at_limit: boolean }).at_limit, true);

    // E-2 becomes ready (its blocker merged) but must queue instead of starting.
    db.updateTask("E-1", { status: "done" }, false);
    db.updateTask("E-2", { status: "open" }, false);
    const blocked = await call("POST", "/api/epics/e/tasks/E-2/launch", { repo_path: dir });
    assert.equal(blocked.status, 200, "the slot is free once the blocker is done");
    assert.equal(started.length, 1);

    // E-3 is ready too, and E-2 now holds the single slot.
    db.insertTask(task("E-3", { repo_path: dir }));
    db.updateTask("E-3", { branch: "feat/e3" }, false);
    const refused = await call("POST", "/api/epics/e/tasks/E-3/launch", { repo_path: dir });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.epic_concurrency_cap, true);
    assert.match(String(refused.body.error), /concurrency cap reached: 1 of 1 task slot busy \(E-2\)/i);
    assert.equal(started.length, 1, "a refused launch starts no session");

    // Raising the cap unblocks it.
    const raised = await call("PUT", "/api/epics/e/agent", { repoPath: dir, favorite: "", intervalHours: 0, context: "", maxConcurrentTasks: 2 });
    assert.equal(raised.status, 200);
    const allowed = await call("POST", "/api/epics/e/tasks/E-3/launch", { repo_path: dir });
    assert.equal(allowed.status, 200);
    assert.equal(started.length, 2);

    // A ticket launch is refused the same way, before it creates a task.
    db.replaceEpicTickets("e", [{
      epic_id: "e", jira_key: "E-9", title: "E-9 Ticket", description: "", jira_url: "",
      jira_status: "To Do", jira_parent_key: "E-1", suggested_repo_path: dir, updated_ms: now,
    }]);
    const ticket = await call("POST", "/api/epics/e/tickets/E-9/launch", { repo_path: dir });
    assert.equal(ticket.status, 409);
    assert.equal(ticket.body.epic_concurrency_cap, true);
    assert.equal(db.getTaskByJiraKey("E-9"), null, "a queued ticket is not created ahead of its slot");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
