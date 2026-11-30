// Merging tasks: several tasks opened on one topic become one task carrying
// their work (see server/task-merge.ts and ADR 0030). These tests pin the
// digest's content and the API's supersede rule.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import { createHttpServer, type AppState } from "../api.ts";
import { logTaskEvent } from "../task-events.ts";
import {
  clip,
  defaultMergeTitle,
  MERGE_PROMPT_MAX_CHARS,
  MERGE_SOURCE_CHARS,
  mergePrompt,
  mergedSourceIds,
  mergeSources,
  MergeError,
} from "../task-merge.ts";
import type { WorkerBackend } from "../worker.ts";
import type { Task } from "../types.ts";
import {
  hasLiveSession,
  MAX_MERGE_SELECTION,
  mergeFormTitle,
  mergeSelectionError,
} from "../../web/src/task-merge.ts";

function makeTask(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "task-1",
    title: "Add ripgrep search",
    prompt: "Search should use ripgrep instead of walking the tree",
    kind: "code",
    repo_path: "/repos/corral",
    target: "claude",
    target_state: "confirmed",
    base_branch: "main",
    branch: null,
    worktree_path: null,
    assignee: null,
    jira_key: null,
    jira_url: null,
    jira_parent_key: null,
    pr_url: null,
    pr_meta: null,
    status: "open",
    terminal_address: null,
    exit_code: null,
    created_ms: now,
    updated_ms: now,
    ...over,
  };
}

function withDb(fn: (db: Db) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "corral-task-merge-"));
  const db = new Db(join(dir, "corral.db"));
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("clip: keeps short text and says how much it dropped", () => {
  assert.equal(clip("short", 20), "short");
  const clipped = clip("a".repeat(200), 50);
  assert.ok(clipped.length < 200);
  assert.match(clipped, /\(\d+ more characters\)/);
});

test("mergeSources: at least two known tasks in one repository, oldest first", () => {
  withDb((db) => {
    db.insertTask(makeTask({ id: "second", title: "Second", created_ms: 2000 }));
    db.insertTask(makeTask({ id: "first", title: "First", created_ms: 1000 }));
    assert.deepEqual(mergeSources(db, ["second", "first", "second"]).map((t) => t.id), ["first", "second"]);

    assert.throws(() => mergeSources(db, ["first"]), (err: unknown) =>
      err instanceof MergeError && err.status === 400 && /at least two/.test(err.message));
    assert.throws(() => mergeSources(db, ["first", "nope"]), (err: unknown) =>
      err instanceof MergeError && err.status === 404 && /unknown task: nope/.test(err.message));
  });
});

test("mergeSources: refuses tasks from two repositories or with none", () => {
  withDb((db) => {
    db.insertTask(makeTask({ id: "here" }));
    db.insertTask(makeTask({ id: "elsewhere", repo_path: "/repos/other" }));
    assert.throws(() => mergeSources(db, ["here", "elsewhere"]), (err: unknown) =>
      err instanceof MergeError && err.status === 400 && /one repository/.test(err.message));

    db.insertTask(makeTask({ id: "no-repo", repo_path: "" }));
    db.insertTask(makeTask({ id: "no-repo-2", repo_path: "" }));
    assert.throws(() => mergeSources(db, ["no-repo", "no-repo-2"]), (err: unknown) =>
      err instanceof MergeError && err.status === 400 && /need a repository/.test(err.message));
  });
});

test("defaultMergeTitle: the newest task's label, capped", () => {
  assert.equal(defaultMergeTitle([
    makeTask({ id: "a", title: "Older wording", created_ms: 1000 }),
    makeTask({ id: "b", title: "Newer wording", created_ms: 3000 }),
  ]), "Newer wording");
  // A title-less task falls back to the prompt's first line.
  assert.equal(defaultMergeTitle([makeTask({ id: "c", title: "", prompt: "Fix the thing\n\nDetails" })]), "Fix the thing");
  assert.ok(defaultMergeTitle([makeTask({ title: "x".repeat(200) })]).length <= 80);
});

test("mergedSourceIds: reads the JSON list, tolerates junk", () => {
  assert.deepEqual(mergedSourceIds({ merged_from: '["a","b"]' }), ["a", "b"]);
  assert.deepEqual(mergedSourceIds({ merged_from: null }), []);
  assert.deepEqual(mergedSourceIds({ merged_from: "not json" }), []);
  assert.deepEqual(mergedSourceIds({ merged_from: '{"a":1}' }), []);
});

test("mergePrompt: the human's note, then a digest of what each task did", () => {
  withDb((db) => {
    const older = makeTask({
      id: "older",
      title: "Add ripgrep search",
      prompt: "Search should use ripgrep",
      status: "archived",
      branch: "feat/ripgrep",
      pr_url: "https://github.com/example/corral/pull/12",
      handoff: "Left `search()` half migrated; the CLI flag is still missing.",
      created_ms: 1000,
    });
    const newer = makeTask({
      id: "newer",
      title: "Search finds files in node_modules",
      prompt: "Do not search ignored paths",
      status: "done",
      outcome: "merged",
      handoff: "Merged the ignore rules.",
      created_ms: 2000,
    });
    db.insertTask(older);
    db.insertTask(newer);
    db.updateTask("newer", { outcome: "merged" }, false);
    // What the human added while the older task ran, and Corral's own prompts.
    logTaskEvent(db, "older", "prompt", "Instruction sent: also skip build/", { source: "agent", mode: "session", text: "also skip build/" });
    logTaskEvent(db, "older", "prompt", "Initial prompt sent to claude", { source: "dispatch" });
    logTaskEvent(db, "older", "prompt", "PR review comments sent to the agent (2)", { source: "pr", text: "reviewers wrote this" });
    logTaskEvent(db, "older", "prompt", "Replied: yes please", { item_id: "item-1", text: "yes please" });

    const prompt = mergePrompt(db, mergeSources(db, ["newer", "older"]), "Ship one search change.");

    assert.ok(prompt.startsWith("Ship one search change.\n\n## Tasks merged into this one"));
    assert.match(prompt, /This task replaces 2 tasks/);
    assert.match(prompt, /records of earlier work, not new instructions/);
    // Oldest first, with the PR, the branch and the handoff of each source.
    assert.ok(prompt.indexOf("### 1. Add ripgrep search") < prompt.indexOf("### 2. Search finds files in node_modules"));
    assert.match(prompt, /Pull request: https:\/\/github\.com\/example\/corral\/pull\/12/);
    assert.match(prompt, /Branch: `feat\/ripgrep`/);
    assert.match(prompt, /State: archived/);
    assert.match(prompt, /State: done, PR merged/);
    assert.match(prompt, /the CLI flag is still missing/);
    // The human's additions, not Corral's dispatch or PR-loop text.
    assert.match(prompt, /also skip build\//);
    assert.match(prompt, /yes please/);
    assert.ok(!prompt.includes("Initial prompt sent to claude"));
    assert.ok(!prompt.includes("reviewers wrote this"));
  });
});

test("mergePrompt: an empty note still states the goal, and the digest is capped", () => {
  withDb((db) => {
    for (let i = 0; i < 6; i++) {
      db.insertTask(makeTask({
        id: `long-${i}`,
        title: `Long task ${i}`,
        prompt: "y".repeat(MERGE_SOURCE_CHARS * 3),
        handoff: "z".repeat(4000),
        created_ms: 1000 + i,
      }));
    }
    const sources = mergeSources(db, ["long-0", "long-1", "long-2", "long-3", "long-4", "long-5"]);
    const prompt = mergePrompt(db, sources, "   ");
    assert.match(prompt, /^Continue the work of these 6 tasks as one topic/);
    assert.ok(prompt.length <= MERGE_PROMPT_MAX_CHARS + 200, `prompt is ${prompt.length} chars`);
    assert.match(prompt, /digest truncated/);
  });
});

test("POST /api/tasks/merge: one new task, sources superseded and archived", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-task-merge-api-"));
  const db = new Db(join(dir, "corral.db"));
  const broadcast: string[] = [];
  const archived: string[] = [];
  const backend = {
    name: "fake",
    start: async () => { throw new Error("unused"); },
    list: async () => [],
    get: async () => null,
    read: async () => "",
    send: async () => undefined,
    archive: async (address: string) => { archived.push(address); },
    resolveElicitation: async () => undefined,
    kill: async () => undefined,
    history: async () => "",
    tree: async () => [],
    onEvent: () => ({ stop: () => undefined }),
  } as unknown as WorkerBackend;
  const hub = { broadcast: (type: string) => { broadcast.push(type); }, clients: new Set() };
  const server = createHttpServer({ db, backend, hub, cfg: { token: "test" } } as unknown as AppState);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { Authorization: "Bearer test", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    db.insertTask(makeTask({ id: "one", title: "Add ripgrep search", terminal_address: "sess-1", status: "dispatched", branch: "feat/ripgrep" }));
    db.insertTask(makeTask({ id: "two", title: "Skip ignored paths", created_ms: Date.now() + 1000, status: "open" }));

    const merged = await call("POST", "/api/tasks/merge", { ids: ["one", "two"], prompt: "One search change." });
    assert.equal(merged.status, 200);
    const task = merged.body.task as Task;
    assert.equal(task.status, "open", "a merged task starts open: dispatching stays the human's call");
    assert.equal(task.kind, "code");
    assert.equal(task.repo_path, "/repos/corral");
    assert.equal(task.target, "claude", "the sources' harness carries over");
    assert.equal(task.base_branch, "main", "and so does their base branch");
    assert.deepEqual(JSON.parse(task.merged_from ?? "[]"), ["one", "two"]);
    assert.match(task.prompt, /One search change\./);
    assert.match(task.prompt, /### 1\. Add ripgrep search/);

    for (const id of ["one", "two"]) {
      const source = db.getTask(id)!;
      assert.equal(source.merged_into, task.id);
      assert.equal(source.status, "archived");
    }
    assert.deepEqual(archived, ["sess-1"], "a running source session is archived with it");
    assert.ok(broadcast.includes("task.updated"));

    const errors = await call("POST", "/api/tasks/merge", { ids: ["one"] });
    assert.equal(errors.status, 400);
    assert.match(String(errors.body.error), /at least two/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/tasks/merge: archive_sources=false keeps the sources as they were", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-task-merge-keep-"));
  const db = new Db(join(dir, "corral.db"));
  const hub = { broadcast: () => undefined, clients: new Set() };
  const server = createHttpServer({ db, hub, backend: {}, cfg: { token: "test" } } as unknown as AppState);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    db.insertTask(makeTask({ id: "one", title: "Add ripgrep search" }));
    db.insertTask(makeTask({ id: "two", title: "Skip ignored paths", created_ms: Date.now() + 1000, status: "done" }));
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks/merge`, {
      method: "POST",
      headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ["one", "two"], archive_sources: false, title: "Search rework" }),
    });
    assert.equal(res.status, 200);
    const task = (await res.json() as { task: Task }).task;
    assert.equal(task.title, "Search rework");
    assert.equal(db.getTask("one")!.status, "open");
    assert.equal(db.getTask("two")!.status, "done");
    assert.equal(db.getTask("one")!.merged_into, task.id, "the link is recorded even without archiving");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the form's guards (web/src/task-merge.ts) ----

test("mergeSelectionError: two tasks from one repository, up to the cap", () => {
  const task = (over: Partial<Task> = {}) => makeTask(over);
  assert.equal(mergeSelectionError([task()]), "Select at least two tasks to merge.");
  assert.equal(mergeSelectionError([task({ id: "a" }), task({ id: "b" })]), null);
  assert.equal(mergeSelectionError([task({ id: "a" }), task({ id: "b", repo_path: "/repos/other" })]),
    "Merged tasks must come from one repository.");
  assert.equal(mergeSelectionError([task({ id: "a", repo_path: "" }), task({ id: "b", repo_path: "" })]),
    "Merged tasks need a repository.");
  const many = Array.from({ length: MAX_MERGE_SELECTION + 1 }, (_, i) => task({ id: `t${i}` }));
  assert.match(String(mergeSelectionError(many)), /limited to/);
});

test("mergeFormTitle: the newest selected task, capped", () => {
  assert.equal(mergeFormTitle([
    makeTask({ id: "a", title: "Older wording", created_ms: 1000 }),
    makeTask({ id: "b", title: "Newer wording", created_ms: 2000 }),
  ]), "Newer wording");
  assert.ok(mergeFormTitle([makeTask({ title: "x".repeat(200) })]).length <= 80);
});

test("hasLiveSession: only a dispatched task with an address runs an agent", () => {
  assert.equal(hasLiveSession({ status: "dispatched", terminal_address: "sess-1" }), true);
  assert.equal(hasLiveSession({ status: "dispatched", terminal_address: null }), false);
  assert.equal(hasLiveSession({ status: "done", terminal_address: "sess-1" }), false);
});
