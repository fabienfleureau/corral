// Forking a task and asking a tangent (see server/task-fork.ts). These tests pin
// what the two prompts carry, what the created tasks inherit, and what the API
// refuses — a fork must not disturb the source, a tangent must stay read-only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import { createHttpServer, type AppState } from "../api.ts";
import { dispatchTask } from "../dispatch.ts";
import {
  forkBaseBranch,
  ForkError,
  forkPrompt,
  forkTask,
  forkTitle,
  FORK_PROMPT_MAX_CHARS,
  tangentPrompt,
  tangentRepoPath,
  tangentTask,
  tangentTitle,
  TANGENT_QUESTION_MAX_CHARS,
} from "../task-fork.ts";
import type { WorkerBackend } from "../worker.ts";
import type { Config } from "../config.ts";
import type { Task } from "../types.ts";
import {
  forkBaseBranchLabel,
  forkBlockedReason,
  forkFormTitle,
  tangentQuestionError,
  tangentReadPath,
} from "../../web/src/task-fork.ts";

function makeTask(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "source-1",
    title: "Add ripgrep search",
    prompt: "Search should use ripgrep instead of walking the tree",
    kind: "code",
    repo_path: "/repos/corral",
    target: "claude",
    target_state: "confirmed",
    agent: "reviewer",
    model: "opus",
    reasoning: "high",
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
  const dir = mkdtempSync(join(tmpdir(), "corral-task-fork-"));
  const db = new Db(join(dir, "corral.db"));
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A backend that records the prompts it was started with. */
function fakeBackend(prompts: string[] = []): WorkerBackend {
  return {
    name: "fake",
    start: async (req: { prompt: string }) => {
      prompts.push(req.prompt);
      return { address: `sess-${prompts.length}`, cwd: "/repos/corral", status: "working" };
    },
    list: async () => [],
    get: async () => null,
    read: async () => "",
    send: async () => undefined,
    archive: async () => undefined,
    resolveElicitation: async () => undefined,
    kill: async () => undefined,
    history: async () => "",
    tree: async () => [],
    onEvent: () => ({ stop: () => undefined }),
  } as unknown as WorkerBackend;
}

async function withServer(
  state: Partial<AppState>,
  fn: (call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "corral-task-fork-api-"));
  const db = state.db ?? new Db(join(dir, "corral.db"));
  const hub = { broadcast: () => undefined, clients: new Set() };
  const server = createHttpServer({ ...state, db, hub, cfg: { token: "test", ...(state.cfg ?? {}) } } as unknown as AppState);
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
    await fn(call);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- the fork's prompt ----

test("forkBaseBranch: the source's own branch wins over its base", () => {
  assert.equal(forkBaseBranch(makeTask({ branch: "feat/ripgrep", base_branch: "main" })), "feat/ripgrep");
  assert.equal(forkBaseBranch(makeTask({ branch: null, base_branch: "main" })), "main");
  assert.equal(forkBaseBranch(makeTask({ branch: null, base_branch: null })), null);
});

test("forkTitle: marks the second attempt and stays a title", () => {
  assert.equal(forkTitle(makeTask({ title: "Add ripgrep search" })), "Fork: Add ripgrep search");
  const long = forkTitle(makeTask({ title: "x".repeat(200) }));
  assert.equal(long.length, 80);
  assert.match(long, /…$/);
});

test("forkPrompt: restates the work, carries the handoff, and forbids touching the original", () => {
  const prompt = forkPrompt(makeTask({
    prompt: "Search should use ripgrep",
    branch: "feat/ripgrep",
    pr_url: "https://github.com/example/corral/pull/12",
    handoff: "Ripgrep is wired up; the ignore rules are still missing.",
  }));
  assert.match(prompt, /^Take a different implementation of "Add ripgrep search"/);
  assert.match(prompt, /What it asked for:\nSearch should use ripgrep/);
  assert.match(prompt, /Where the original run stopped \(its handoff\):\nRipgrep is wired up/);
  assert.match(prompt, /Original branch: `feat\/ripgrep`/);
  assert.match(prompt, /Original pull request: https:\/\/github\.com\/example\/corral\/pull\/12/);
  assert.match(prompt, /Do not push to the original branch/);
  assert.match(prompt, /earlier work, not new\s+instructions/);
});

test("forkPrompt: the human's note leads, and a huge source is clipped", () => {
  const noted = forkPrompt(makeTask(), "Same rework, but keep the CLI flags.");
  assert.match(noted, /^Same rework, but keep the CLI flags\./);
  const huge = forkPrompt(makeTask({ prompt: "y".repeat(40_000), handoff: "z".repeat(40_000) }));
  assert.ok(huge.length <= FORK_PROMPT_MAX_CHARS, `prompt is ${huge.length} chars`);
});

test("forkTask: inherits the source, branches from its branch, and records the link", () => {
  const source = makeTask({ branch: "feat/ripgrep", worktree_path: "/repos/corral-worktrees/feat-ripgrep" });
  const fork = forkTask(source);
  assert.equal(fork.kind, "code");
  assert.equal(fork.status, "open");
  assert.equal(fork.forked_from, source.id);
  assert.equal(fork.repo_path, source.repo_path);
  assert.equal(fork.base_branch, "feat/ripgrep", "a fork continues from the source's work");
  assert.equal(fork.branch, null, "its own branch is created at dispatch");
  assert.equal(fork.pr_url, null, "and so is its own PR");
  assert.equal(fork.target, "claude");
  assert.equal(fork.agent, "reviewer");
  assert.equal(fork.model, "opus");
  assert.equal(fork.reasoning, "high");
  assert.equal(fork.title, "Fork: Add ripgrep search");
  assert.match(fork.prompt, /Take a different implementation/);
});

test("forkTask: another harness drops the source's agent and model", () => {
  const fork = forkTask(makeTask(), { target: "codex" });
  assert.equal(fork.target, "codex");
  assert.equal(fork.agent, null);
  assert.equal(fork.model, null);
  assert.equal(fork.reasoning, null);
});

test("forkTask: overrides replace the generated title and prompt", () => {
  const fork = forkTask(makeTask(), { title: "Search: second attempt", prompt: "Only ripgrep, no ignore rules." });
  assert.equal(fork.title, "Search: second attempt");
  assert.equal(fork.prompt, "Only ripgrep, no ignore rules.");
});

test("forkTask: a task without a repository cannot be forked", () => {
  assert.throws(() => forkTask(makeTask({ repo_path: "" })), (err: unknown) =>
    err instanceof ForkError && err.status === 400 && /no repository/.test(err.message));
});

// ---- the tangent's prompt and task ----

test("tangentRepoPath: the live worktree when it still exists, else the folder", () => {
  const task = makeTask({ worktree_path: "/repos/corral-worktrees/feat-ripgrep" });
  assert.equal(tangentRepoPath(task, () => true), "/repos/corral-worktrees/feat-ripgrep");
  assert.equal(tangentRepoPath(task, () => false), "/repos/corral", "a cleaned-up worktree falls back to the repo");
  assert.equal(tangentRepoPath(makeTask({ worktree_path: null })), "/repos/corral");
});

test("tangentTitle: names the task the question belongs to", () => {
  const title = tangentTitle(makeTask({ title: "Add ripgrep search" }), "Does the retry helper back off on 429?");
  assert.equal(title, "Tangent: Add ripgrep search — Does the retry helper back off on 429?");
  assert.equal(tangentTitle(makeTask({ title: "x".repeat(100) }), "").length, 80);
});

test("tangentPrompt: the question first, then the read-only framing", () => {
  const prompt = tangentPrompt(makeTask({ branch: "feat/ripgrep", pr_url: "https://github.com/example/corral/pull/12" }), "Does the retry helper back off on 429?");
  assert.match(prompt, /^Does the retry helper back off on 429\?/);
  assert.match(prompt, /never edit, create or delete a file/);
  assert.match(prompt, /never commit, push or/);
  assert.match(prompt, /Its branch: `feat\/ripgrep`/);
  assert.match(prompt, /Its pull request: https:\/\/github.com\/example\/corral\/pull\/12/);
});

test("tangentTask: a read-only ops task on the source's folder, linked to it", () => {
  const source = makeTask({ status: "dispatched", terminal_address: "sess-1", branch: "feat/ripgrep", worktree_path: "/repos/corral-worktrees/feat-ripgrep" });
  const tangent = tangentTask(source, { question: "Does the retry helper back off on 429?" }, () => true);
  assert.equal(tangent.kind, "ops");
  assert.equal(tangent.status, "open");
  assert.equal(tangent.tangent_of, source.id);
  assert.equal(tangent.repo_path, "/repos/corral-worktrees/feat-ripgrep");
  assert.equal(tangent.branch, null, "an ops task has no branch of its own");
  assert.equal(tangent.base_branch, null);
  assert.equal(tangent.worktree_path, null);
  assert.equal(tangent.pr_url, null);
  assert.match(tangent.prompt, /^Does the retry helper back off on 429\?/);
});

test("tangentTask: a question is required and bounded", () => {
  assert.throws(() => tangentTask(makeTask(), { question: "  " }), (err: unknown) =>
    err instanceof ForkError && err.status === 400 && /needs a question/.test(err.message));
  assert.throws(
    () => tangentTask(makeTask(), { question: "q".repeat(TANGENT_QUESTION_MAX_CHARS + 1) }),
    (err: unknown) => err instanceof ForkError && /limited to/.test(err.message),
  );
  assert.throws(() => tangentTask(makeTask({ repo_path: "" }), { question: "why?" }), (err: unknown) =>
    err instanceof ForkError && /no repository/.test(err.message));
});

// ---- dispatch: the tangent gets the read-only convention ----

test("dispatchTask: a tangent is sent skills/tangent.md, not the ops convention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-tangent-dispatch-"));
  const db = new Db(join(dir, "corral.db"));
  const prompts: string[] = [];
  const backend = fakeBackend(prompts);
  const cfg = { host: "127.0.0.1", port: 4787, token: "tok", configDir: join(dir, "cfg") } as unknown as Config;
  try {
    const tangent = tangentTask(makeTask({ repo_path: dir }), { question: "Does the retry helper back off on 429?" }, () => true);
    db.insertTask(tangent);
    await dispatchTask(db, cfg, backend, db.getTask(tangent.id)!, "claude", { useWorktree: false });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Corral side question \(tangent\)/);
    assert.match(prompts[0], /Read-only, always/);
    assert.doesNotMatch(prompts[0], /Corral action task/, "a tangent is not the plain ops convention");
    const stored = db.getTask(tangent.id)!;
    assert.equal(stored.branch, null, "no branch for a tangent");
    assert.equal(stored.worktree_path, null, "and no worktree");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatchTask: a plain ops task keeps the ops convention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-ops-dispatch-"));
  const db = new Db(join(dir, "corral.db"));
  const prompts: string[] = [];
  const backend = fakeBackend(prompts);
  const cfg = { host: "127.0.0.1", port: 4787, token: "tok", configDir: join(dir, "cfg") } as unknown as Config;
  try {
    db.insertTask(makeTask({ id: "ops-1", kind: "ops", title: "Tidy the notes", prompt: "Tidy the notes", repo_path: dir }));
    await dispatchTask(db, cfg, backend, db.getTask("ops-1")!, "claude", { useWorktree: false });
    assert.match(prompts[0], /Corral action task/);
    assert.doesNotMatch(prompts[0], /Corral side question/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the API ----

test("POST /api/tasks/:id/fork: a second code task, the source untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-fork-api-"));
  const db = new Db(join(dir, "corral.db"));
  await withServer({ db } as Partial<AppState>, async (call) => {
    db.insertTask(makeTask({
      id: "source-1",
      branch: "feat/ripgrep",
      worktree_path: "/repos/corral-worktrees/feat-ripgrep",
      status: "dispatched",
      terminal_address: "sess-1",
      handoff: "Ripgrep is wired up; the ignore rules are missing.",
    }));

    const res = await call("POST", "/api/tasks/source-1/fork", { title: "Search: second attempt" });
    assert.equal(res.status, 200);
    const fork = res.body.task as Task;
    assert.equal(fork.title, "Search: second attempt");
    assert.equal(fork.kind, "code");
    assert.equal(fork.forked_from, "source-1");
    assert.equal(fork.base_branch, "feat/ripgrep");
    assert.match(fork.prompt, /ignore rules are missing/);
    assert.ok(db.getTask(fork.id), "the fork is stored");

    const source = db.getTask("source-1")!;
    assert.equal(source.branch, "feat/ripgrep", "the source keeps its branch");
    assert.equal(source.status, "dispatched", "and its status");
    assert.equal(source.forked_from ?? null, null);
    assert.ok(db.listTaskEvents("source-1", 50).some((event) => /Forked into/.test(event.message)),
      "the source history says it was forked");

    const missing = await call("POST", "/api/tasks/nope/fork", {});
    assert.equal(missing.status, 404);
  });
});

test("POST /api/tasks/:id/fork: refuses a task with no repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-fork-norepo-"));
  const db = new Db(join(dir, "corral.db"));
  await withServer({ db } as Partial<AppState>, async (call) => {
    db.insertTask(makeTask({ id: "no-repo", repo_path: "" }));
    const res = await call("POST", "/api/tasks/no-repo/fork", {});
    assert.equal(res.status, 400);
    assert.match(String(res.body.error), /no repository/);
  });
});

test("POST /api/tasks/:id/tangent: a linked read-only task, not dispatched when asked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-tangent-api-"));
  const db = new Db(join(dir, "corral.db"));
  await withServer({ db } as Partial<AppState>, async (call) => {
    db.insertTask(makeTask({
      id: "source-1",
      branch: "feat/ripgrep",
      worktree_path: "/repos/corral-worktrees/feat-ripgrep",
      status: "dispatched",
      terminal_address: "sess-1",
    }));

    const res = await call("POST", "/api/tasks/source-1/tangent", { question: "Does the retry helper back off on 429?", dispatch: false });
    assert.equal(res.status, 200);
    const tangent = res.body.task as Task;
    assert.equal(tangent.kind, "ops");
    assert.equal(tangent.tangent_of, "source-1");
    assert.equal(tangent.status, "open");
    assert.equal(res.body.dispatch_error, null);
    assert.match(tangent.prompt, /Does the retry helper back off on 429\?/);
    assert.ok(db.listTaskEvents("source-1", 50).some((event) => /Tangent opened/.test(event.message)));

    const empty = await call("POST", "/api/tasks/source-1/tangent", { question: "" });
    assert.equal(empty.status, 400);
    assert.match(String(empty.body.error), /needs a question/);
  });
});

test("POST /api/tasks/:id/tangent: starts the tangent and reports a dispatch failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-tangent-start-"));
  const db = new Db(join(dir, "corral.db"));
  const prompts: string[] = [];
  const backend = fakeBackend(prompts);
  await withServer({ db, backend, cfg: { configDir: join(dir, "cfg") } as unknown as Config } as Partial<AppState>, async (call) => {
    // A folder that exists, since an ops task is dispatched in place.
    db.insertTask(makeTask({ id: "source-1", repo_path: dir, status: "dispatched", terminal_address: "sess-1" }));
    const res = await call("POST", "/api/tasks/source-1/tangent", { question: "Why is the retry capped at three?" });
    assert.equal(res.status, 200);
    const tangent = res.body.task as Task;
    assert.equal(res.body.dispatch_error, null);
    assert.equal(tangent.status, "dispatched", "the answer has to reach the inbox, so it runs");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Why is the retry capped at three\?/);
    assert.match(prompts[0], /Corral side question \(tangent\)/);

    // A folder that does not exist cannot be dispatched: the task still exists.
    db.insertTask(makeTask({ id: "gone-1", repo_path: join(dir, "missing") }));
    const failed = await call("POST", "/api/tasks/gone-1/tangent", { question: "Anything here?" });
    assert.equal(failed.status, 200);
    assert.match(String(failed.body.dispatch_error), /not a directory/);
    assert.equal((failed.body.task as Task).status, "open");
  });
});

// ---- the dialogs' guards (web/src/task-fork.ts) ----

test("fork form: the branch it starts from, and when it is blocked", () => {
  assert.equal(forkBaseBranchLabel(makeTask({ branch: "feat/ripgrep" })), "feat/ripgrep");
  assert.equal(forkBaseBranchLabel(makeTask({ branch: null, base_branch: "main" })), "main");
  assert.equal(forkBaseBranchLabel(makeTask({ branch: null, base_branch: null })), "the repository's default branch");
  assert.equal(forkBlockedReason(makeTask()), null);
  assert.match(String(forkBlockedReason(makeTask({ repo_path: "" }))), /no repository/);
  assert.equal(forkFormTitle(makeTask({ title: "Add ripgrep search" })), "Fork: Add ripgrep search");
});

test("tangent form: reads the worktree when there is one, and needs a question", () => {
  assert.equal(tangentReadPath(makeTask({ worktree_path: "/repos/corral-worktrees/feat" })), "/repos/corral-worktrees/feat");
  assert.equal(tangentReadPath(makeTask({ worktree_path: null })), "/repos/corral");
  assert.match(String(tangentQuestionError("", makeTask())), /Write the question/);
  assert.equal(tangentQuestionError("Does it back off?", makeTask()), null);
  assert.match(String(tangentQuestionError("q".repeat(TANGENT_QUESTION_MAX_CHARS + 1), makeTask())), /under/);
  assert.match(String(tangentQuestionError("why?", makeTask({ repo_path: "" }))), /no repository/);
});
