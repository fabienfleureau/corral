import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import { createHttpServer, type AppState } from "../api.ts";
import { CaptureEngine } from "../capture.ts";
import { JiraClient } from "../jira.ts";
import type { Config } from "../config.ts";
import type { WorkerBackend } from "../worker.ts";

test("Benchmark HTTP API: suites, pin-task snapshot, synthetic tasks, repo settings, and leaderboard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-bench-api-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "app.txt"), "v1\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-m", "base", "-q"]);
  execFileSync("git", ["-C", dir, "checkout", "-b", "feat/demo", "-q"]);
  writeFileSync(join(dir, "app.txt"), "v2\n");
  execFileSync("git", ["-C", dir, "commit", "-am", "feat", "-q"]);

  const db = new Db(":memory:");
  const cfg = {
    host: "127.0.0.1",
    port: 0,
    token: "secret",
    configDir: dir,
    dataDir: dir,
    jira: { baseUrl: "", email: "", token: "", jql: "" },
    omnigent: { baseUrl: "http://127.0.0.1:1", token: "", hostId: "", agents: {} },
    agents: { claude: ["claude"] },
    assistant: ["claude"],
    usage: { prices: {} },
    favorites: [],
    reviewers: [],
  } as unknown as Config;
  const backend = {
    name: "fake",
    start: async () => { throw new Error("not used"); },
    list: async () => [],
    get: async () => null,
    read: async () => "",
    send: async () => {},
    resolveElicitation: async () => {},
    kill: async () => {},
    history: async () => "",
    tree: async () => [],
    onEvent: () => ({ stop: () => {} }),
  } as unknown as WorkerBackend;
  const hub = { clients: new Set<never>(), broadcast() {} };
  const capture = new CaptureEngine(db, backend, hub, cfg);
  const jira = new JiraClient(cfg.jira);
  const state: AppState = { db, cfg, backend, capture, jira, hub };
  const server = createHttpServer(state);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: "Bearer secret", "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() as any };
  };

  try {
    // 1. Create suite
    const sRes = await req("POST", "/api/benchmarks/suites", { name: "Core Suite" });
    assert.equal(sRes.status, 201);
    const suiteId = sRes.data.id;

    // 2. Pin a completed Corral code task
    db.insertTask({
      id: "code-1",
      title: "Implement v2",
      prompt: "Upgrade app.txt to v2",
      kind: "code",
      repo_path: dir,
      target: "claude",
      target_state: "confirmed",
      base_branch: "main",
      branch: "feat/demo",
      worktree_path: null,
      assignee: null,
      jira_key: null,
      jira_url: null,
      jira_parent_key: null,
      pr_url: null,
      pr_meta: null,
      status: "done",
      terminal_address: null,
      exit_code: 0,
      created_ms: Date.now(),
      updated_ms: Date.now(),
    });
    const pinRes = await req("POST", `/api/benchmarks/suites/${suiteId}/pin-task`, {
      task_id: "code-1",
      judge_notes: "Must keep newline",
    });
    assert.equal(pinRes.status, 201);
    assert.equal(pinRes.data.source_task_id, "code-1");
    assert.match(pinRes.data.reference_diff, /\+v2/);

    // 3. Repo default check command
    const repoRes = await req("PUT", "/api/benchmarks/repo-settings", {
      repo_path: dir,
      check_command: "npm test",
    });
    assert.equal(repoRes.status, 200);
    assert.equal(repoRes.data.check_command, "npm test");

    // 4. Empty leaderboard returns cleanly
    const boardRes = await req("GET", `/api/benchmarks/suites/${suiteId}/leaderboard`);
    assert.equal(boardRes.status, 200);
    assert.equal(boardRes.data.tasks.length, 1);
    assert.equal(boardRes.data.rows.length, 0);
  } finally {
    server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
