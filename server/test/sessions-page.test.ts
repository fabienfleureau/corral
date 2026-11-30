// The Sessions page reaches old sessions: GET /api/sessions?state=all asks the
// backend for archived ones too, and a backend that does not answer says so
// instead of returning an empty list that reads as "no sessions yet".

import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../db.ts";
import { createHttpServer, type AppState } from "../api.ts";
import { OmnigentBackend } from "../omnigent.ts";
import type { Config } from "../config.ts";
import type { Task } from "../types.ts";
import type { WorkerBackend, WorkerSession } from "../worker.ts";

function makeTask(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "task-1",
    title: "Update search ranking",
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
    status: "done",
    terminal_address: "old-session",
    exit_code: 0,
    handoff: null,
    created_ms: now - 30 * 86_400_000,
    updated_ms: now - 30 * 86_400_000,
    ...over,
  };
}

function makeSession(over: Partial<WorkerSession> = {}): WorkerSession {
  return {
    address: "s1",
    task_id: "task-1",
    name: "corral-test",
    harness: "claude",
    status: "done",
    blocked_kind: null,
    state: "live",
    turn: 1,
    cwd: "/tmp/repo",
    created_ms: Date.now() - 3_600_000,
    exit_code: 0,
    parent: null,
    ...over,
  };
}

const cfg = {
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

/** Backend stub: records the options each list() call used. */
function makeBackend(opts: { fail?: boolean } = {}) {
  const calls: ({ includeFinished?: boolean } | undefined)[] = [];
  const sessions = [
    makeSession({ address: "live-1", task_id: "task-1", state: "live", status: "working" }),
    makeSession({ address: "old-1", task_id: null, state: "finished", status: "done", created_ms: Date.now() - 30 * 86_400_000 }),
  ];
  const backend: WorkerBackend = {
    name: "fake",
    list: async (listOpts: { includeFinished?: boolean } | undefined) => {
      calls.push(listOpts);
      if (opts.fail) throw new Error("backend down");
      return listOpts?.includeFinished ? sessions : sessions.filter((s) => s.state === "live");
    },
    start: async () => makeSession(),
    get: async () => null,
    read: async () => "",
    send: async () => undefined,
    resolveElicitation: async () => undefined,
    history: async () => "",
    tree: async () => [],
    onEvent: () => ({ stop() {} }),
  } as unknown as WorkerBackend;
  return { backend, calls };
}

async function withServer(backend: WorkerBackend, run: (port: number) => Promise<void>) {
  const db = new Db(":memory:");
  db.insertTask(makeTask());
  // An old session no longer carries its label: the tracked terminal is what
  // still ties it to the task.
  db.upsertTerminal({ address: "old-1", task_id: "task-1", name: "corral-test", agent: "claude", last_status: "done", last_turn: 1, updated_ms: Date.now() });
  const server = createHttpServer({
    db,
    cfg,
    backend,
    capture: {} as never,
    jira: { configured: false } as never,
    hub: { broadcast() {}, clients: new Set() },
  } as unknown as AppState);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
}

const headers = { Authorization: "Bearer tok" };

test("GET /api/sessions stays live-only by default", async () => {
  const { backend, calls } = makeBackend();
  await withServer(backend, async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { address: string; state: string }[];
    assert.deepEqual(body.map((s) => s.address), ["live-1"]);
    assert.equal(calls[0]?.includeFinished, false);
  });
});

test("GET /api/sessions?state=all returns finished sessions with their task title", async () => {
  const { backend, calls } = makeBackend();
  await withServer(backend, async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions?state=all`, { headers });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { address: string; state: string; task_id: string | null; task_title: string | null }[];
    assert.deepEqual(body.map((s) => [s.address, s.state]), [["live-1", "live"], ["old-1", "finished"]]);
    assert.equal(calls[0]?.includeFinished, true, "the page asks the backend for archived sessions");
    // The old session is still tied to its Corral task through the terminals table.
    const old = body.find((s) => s.address === "old-1");
    assert.equal(old?.task_title, "Update search ranking");
  });
});

test("GET /api/sessions?state=bogus is rejected", async () => {
  const { backend } = makeBackend();
  await withServer(backend, async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions?state=bogus`, { headers });
    assert.equal(res.status, 400);
  });
});

test("GET /api/sessions answers 504 when the backend does not answer", async () => {
  const { backend } = makeBackend({ fail: true });
  await withServer(backend, async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions?state=all`, { headers });
    assert.equal(res.status, 504, "an unreachable backend must not look like an empty session list");
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /did not answer/);
  });
});

test("OmnigentBackend.list() asks omnigent for archived sessions only when asked", async () => {
  const backend = new OmnigentBackend({ baseUrl: "http://x", token: "", hostId: "", agents: {} });
  const paths: string[] = [];
  (backend as unknown as { request: (m: string, p: string) => Promise<unknown> }).request = async (_m, path) => {
    paths.push(path);
    return {
      data: [
        { id: "live-1", live_status: "running" },
        { id: "old-1", status: "idle", archived: true },
      ],
    };
  };

  const live = await backend.list();
  assert.deepEqual(paths.at(-1), "/v1/sessions?limit=200");
  assert.deepEqual(live.map((s) => s.address), ["live-1", "old-1"]);

  const all = await backend.list({ includeFinished: true });
  assert.equal(paths.at(-1), "/v1/sessions?limit=200&include_archived=true");
  assert.deepEqual(all.map((s) => [s.address, s.state]), [["live-1", "live"], ["old-1", "finished"]]);
});
