import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Db } from "../db.ts";
import { createHttpServer, type AppState } from "../api.ts";
import { CaptureEngine } from "../capture.ts";
import { OmnigentBackend, normalizeTodos } from "../omnigent.ts";
import { SessionFacts } from "../session-facts.ts";
import type { Config } from "../config.ts";
import type { Task } from "../types.ts";
import type { WorkerBackend, WorkerEvent, WorkerSession, WorkerTodo } from "../worker.ts";

function makeTask(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "task-1",
    title: "Add omnigent todos",
    prompt: "Test prompt",
    repo_path: "/tmp/repo",
    target: "claude",
    target_state: "confirmed",
    base_branch: null,
    branch: null,
    worktree_path: null,
    assignee: null,
    jira_key: null,
    jira_url: null,
    jira_parent_key: null,
    pr_url: null,
    pr_meta: null,
    status: "dispatched",
    terminal_address: "s-1",
    exit_code: null,
    handoff: null,
    created_ms: now,
    updated_ms: now,
    ...over,
  };
}

function makeSession(over: Partial<WorkerSession> = {}): WorkerSession {
  return {
    address: "s-1",
    task_id: "task-1",
    name: "corral-test",
    harness: "claude",
    status: "working",
    blocked_kind: null,
    state: "live",
    turn: 1,
    cwd: "/tmp/repo",
    created_ms: Date.now(),
    exit_code: null,
    parent: null,
    ...over,
  };
}

const baseCfg = {
  port: 0,
  host: "127.0.0.1",
  token: "tok",
  agents: {},
  omnigent: { baseUrl: "http://127.0.0.1:1", token: "", hostId: "", agents: {} },
  jira: { baseUrl: "", email: "", token: "", jql: "" },
  assistant: [],
  workspaceRoots: [],
  configDir: "/tmp",
  dataDir: "/tmp",
  worktreesDir: "/tmp",
  herdrSocket: "",
  usage: { prices: {} },
} as unknown as Config;

test("normalizeTodos handles canonical statuses, aliases, fallbacks, and invalid entries", () => {
  assert.deepEqual(normalizeTodos(null), []);
  assert.deepEqual(normalizeTodos("not-an-array"), []);
  assert.deepEqual(
    normalizeTodos([
      null,
      42,
      { status: "pending" }, // missing content/title/text
      { content: "  " }, // empty
      { content: "Step 1", status: "done", activeForm: "Finishing step 1" },
      { title: "Step 2", status: "running", active_form: "Running step 2" },
      { text: "Step 3", status: "cancelled" },
      { content: "Step 4", status: "error" },
      { content: "Step 5", status: "unknown_status" },
      { content: "Step 6", status: "in-progress" },
    ]),
    [
      { content: "Step 1", status: "completed", activeForm: "Finishing step 1" },
      { content: "Step 2", status: "in_progress", activeForm: "Running step 2" },
      { content: "Step 3", status: "skipped" },
      { content: "Step 4", status: "failed" },
      { content: "Step 5", status: "pending" },
      { content: "Step 6", status: "in_progress" },
    ],
  );
});

test("OmnigentBackend.get() parses todos and polling emits todos only when changed", async () => {
  let todosPayload: unknown[] = [
    { content: "Read codebase", status: "in_progress", activeForm: "Reading codebase" },
    { content: "Write tests", status: "pending" },
  ];
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    res.writeHead(200, { "Content-Type": "application/json" });
    if (url.startsWith("/v1/sessions?")) {
      res.end(
        JSON.stringify({
          data: [
            {
              id: "s-live",
              title: "Live session",
              status: "running",
              labels: { "corral.task": "task-1", "corral.harness": "claude" },
            },
          ],
        }),
      );
      return;
    }
    if (url === "/v1/sessions/s-live") {
      res.end(
        JSON.stringify({
          id: "s-live",
          title: "Live session",
          status: "running",
          labels: { "corral.task": "task-1", "corral.harness": "claude" },
          todos: todosPayload,
        }),
      );
      return;
    }
    res.end(JSON.stringify({}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const backend = new OmnigentBackend({ baseUrl: `http://127.0.0.1:${port}`, token: "", hostId: "", agents: {} });
    const session = await backend.get("s-live");
    assert.deepEqual(session?.todos, [
      { content: "Read codebase", status: "in_progress", activeForm: "Reading codebase" },
      { content: "Write tests", status: "pending" },
    ]);

    const events: WorkerEvent[] = [];
    let firstTodoResolve!: () => void;
    const firstTodoSeen = new Promise<void>((resolve) => {
      firstTodoResolve = resolve;
    });
    const sub = backend.onEvent((e) => {
      events.push(e);
      if (e.type === "todos") firstTodoResolve();
    });
    try {
      // Wait for initial tick from onEvent()
      await firstTodoSeen;
      const todoEvents1 = events.filter((e) => e.type === "todos");
      assert.equal(todoEvents1.length, 1);
      assert.equal(todoEvents1[0].todos?.length, 2);

      // Same todos -> no duplicate event
      await (backend as unknown as { tick: () => Promise<void> }).tick();
      assert.equal(events.filter((e) => e.type === "todos").length, 1);

      // Updated todos -> emits a new event
      todosPayload = [
        { content: "Read codebase", status: "completed" },
        { content: "Write tests", status: "in_progress", activeForm: "Writing tests" },
      ];
      await (backend as unknown as { tick: () => Promise<void> }).tick();
      const todoEvents2 = events.filter((e) => e.type === "todos");
      assert.equal(todoEvents2.length, 2);
      assert.deepEqual(todoEvents2[1].todos, [
        { content: "Read codebase", status: "completed" },
        { content: "Write tests", status: "in_progress", activeForm: "Writing tests" },
      ]);
    } finally {
      sub.stop();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("CaptureEngine broadcasts session.updated on todos event without changing task status", async () => {
  const db = new Db(":memory:");
  db.insertTask(makeTask({ id: "task-1", status: "dispatched", terminal_address: "s-1" }));
  db.upsertTerminal({
    address: "s-1",
    task_id: "task-1",
    name: "corral-test",
    agent: "claude",
    last_status: "working",
    last_turn: 1,
    updated_ms: Date.now(),
  });
  const broadcasts: { event: string; payload: unknown }[] = [];
  const backend = {
    name: "fake",
    onEvent: () => ({ stop() {} }),
  } as unknown as WorkerBackend;
  const capture = new CaptureEngine(db, backend, {
    broadcast(event: string, payload: unknown) {
      broadcasts.push({ event, payload });
    },
  } as never);

  await capture.handleEvent({
    type: "todos",
    address: "s-1",
    task_id: "task-1",
    todos: [{ content: "Run checks", status: "in_progress" }],
  });

  assert.equal(broadcasts.length, 1);
  assert.deepEqual(broadcasts[0], {
    event: "session.updated",
    payload: { address: "s-1", task_id: "task-1" },
  });
  assert.equal(db.getTask("task-1")?.status, "dispatched");
  assert.equal(db.listItems({ status: "open" }).length, 0);
});

test("SessionFacts.forAddresses & forTasks carry todos when present and omit when absent", async () => {
  let reads = 0;
  let liveTodos: WorkerTodo[] = [{ content: "Step 1", status: "in_progress" }];
  const backend = {
    name: "fake",
    async get(address: string) {
      reads++;
      if (address === "live-with-todos") {
        return makeSession({ address, state: "live", model: "sonnet", todos: liveTodos });
      }
      if (address === "settled-with-todos") {
        return makeSession({ address, state: "finished", model: "opus", todos: [{ content: "Done", status: "completed" }] });
      }
      return makeSession({ address, state: "finished", model: "haiku" });
    },
  } as unknown as WorkerBackend;

  const facts = new SessionFacts(backend);
  const first = await facts.forAddresses(["live-with-todos", "settled-with-todos", "no-todos"]);
  assert.equal(reads, 3);
  assert.deepEqual(first.get("live-with-todos"), {
    model: "sonnet",
    reasoning: null,
    todos: [{ content: "Step 1", status: "in_progress" }],
  });
  assert.deepEqual(first.get("settled-with-todos"), {
    model: "opus",
    reasoning: null,
    todos: [{ content: "Done", status: "completed" }],
  });
  assert.deepEqual(first.get("no-todos"), { model: "haiku", reasoning: null });
  assert.equal("todos" in (first.get("no-todos") ?? {}), false);

  // Settled is cached; live refreshes
  liveTodos = [{ content: "Step 1", status: "completed" }];
  const second = await facts.forTasks([
    { terminal_address: "live-with-todos" },
    { terminal_address: "settled-with-todos" },
  ]);
  assert.equal(reads, 4);
  assert.deepEqual(second.get("live-with-todos")?.todos, [{ content: "Step 1", status: "completed" }]);
});

test("GET /api/tasks and GET /api/sessions expose todos when present and omit when absent", async () => {
  const db = new Db(":memory:");
  db.insertTask(makeTask({ id: "t-with", title: "With todos", terminal_address: "s-with" }));
  db.insertTask(makeTask({ id: "t-without", title: "Without todos", terminal_address: "s-without" }));

  const sessions = [
    makeSession({ address: "s-with", task_id: "t-with", todos: [{ content: "Implement", status: "in_progress", activeForm: "Implementing" }] }),
    makeSession({ address: "s-without", task_id: "t-without" }),
  ];
  const backend: WorkerBackend = {
    name: "fake",
    list: async () => sessions,
    get: async (addr) => sessions.find((s) => s.address === addr) ?? null,
    start: async () => makeSession(),
    read: async () => "",
    send: async () => undefined,
    resolveElicitation: async () => undefined,
    kill: async () => undefined,
    history: async () => "",
    tree: async () => [],
    onEvent: () => ({ stop() {} }),
  };

  const server = createHttpServer({
    db,
    cfg: baseCfg,
    backend,
    capture: {} as never,
    jira: { configured: false } as never,
    hub: { broadcast() {}, clients: new Set() },
  } as unknown as AppState);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const auth = { Authorization: "Bearer tok" };
    const tasksRes = await fetch(`http://127.0.0.1:${port}/api/tasks`, { headers: auth });
    assert.equal(tasksRes.status, 200);
    const tasksBody = (await tasksRes.json()) as { id: string; session_todos?: unknown[] }[];
    assert.deepEqual(tasksBody.find((t) => t.id === "t-with")?.session_todos, [
      { content: "Implement", status: "in_progress", activeForm: "Implementing" },
    ]);
    assert.equal("session_todos" in (tasksBody.find((t) => t.id === "t-without") ?? {}), false);

    const sessionsRes = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: auth });
    assert.equal(sessionsRes.status, 200);
    const sessionsBody = (await sessionsRes.json()) as { address: string; todos?: unknown[] }[];
    assert.deepEqual(sessionsBody.find((s) => s.address === "s-with")?.todos, [
      { content: "Implement", status: "in_progress", activeForm: "Implementing" },
    ]);
    assert.equal("todos" in (sessionsBody.find((s) => s.address === "s-without") ?? {}), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
