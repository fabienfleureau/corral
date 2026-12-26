// Tests for observe-only Agreement -> Diff -> Proof lineage, canonical SHA-256
// digests, drift detection, pre-PR review tracking, and PR card rendering.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import { CaptureEngine } from "../capture.ts";
import { dispatchTask, startBuildingSession } from "../dispatch.ts";
import { notePrePrReview, prItemBody, prReady, syncTaskPr, type PrInfo } from "../pr.ts";
import {
  agreementDigest,
  buildLineageSummary,
  canonicalJson,
  mergePrMetaLineage,
  normalizeModelFamily,
  planRevisionDigest,
} from "../pr-lineage.ts";
import type { WorkerBackend, WorkerEvent, WorkerSession, WorkerStart } from "../worker.ts";
import type { PlanRevision, Task, TaskAgreement } from "../types.ts";

function makeTask(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "task-lineage-1",
    title: "Implement lineage",
    prompt: "Implement observe-only lineage",
    kind: "code",
    repo_path: "/tmp/repo",
    target: "claude",
    target_state: "confirmed",
    base_branch: "main",
    branch: "feat/lineage",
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

function makeAgreement(over: Partial<TaskAgreement> = {}): TaskAgreement {
  return {
    id: "agr-1",
    task_id: "task-lineage-1",
    version: 1,
    headline: "Observe-only PR lineage",
    decisions: [{ domain: "technical", summary: "Store in tasks.pr_meta", decided_by: "human" }],
    out_of_scope: "- Do not touch `web/` UI\n- No schema migrations",
    risks: "Low risk",
    recommended_next: "build",
    chosen_next: "build",
    created_ms: Date.now(),
    ...over,
  };
}

function makePlan(over: Partial<PlanRevision> = {}): PlanRevision {
  return {
    id: "plan-1",
    task_id: "task-lineage-1",
    version: 1,
    title: "Lineage Plan",
    human_plan: "Add pr-lineage.ts and wire dispatch/pr.",
    agent_plan: [
      { step: "Add pr-lineage.ts", verify: "npx tsc --noEmit -p tsconfig.server.json" },
      { step: "Add unit tests", verify: "npm test" },
    ],
    contract: "",
    subtasks: [],
    markdown: "# Plan",
    created_ms: Date.now(),
    ...over,
  };
}

function makePr(over: Partial<PrInfo> = {}): PrInfo {
  return {
    url: "https://github.com/example/repo/pull/42",
    title: "feat: observe-only lineage",
    state: "OPEN",
    number: 42,
    description: "Adds observe-only lineage",
    additions: 40,
    deletions: 5,
    changed_files: 2,
    changed_file_paths: ["server/pr.ts", "server/test/pr-lineage.test.ts"],
    head_sha: "abc1234567890def",
    mergeable: "MERGEABLE",
    base_ref: "main",
    review_decision: null,
    checks: { total: 2, failed: 0, pending: false },
    threads: [],
    ...over,
  };
}

function initGitRepo(dir: string): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "README.md"), "init\n");
  git("add", "README.md");
  git("-c", "commit.gpgsign=false", "commit", "-m", "init");
  return git("rev-parse", "HEAD");
}

function fakeBackend(sessions: Record<string, WorkerSession> = {}) {
  let listener: ((e: WorkerEvent) => void) | null = null;
  const backend: WorkerBackend = {
    name: "fake",
    async start(s: WorkerStart): Promise<WorkerSession> {
      const sess: WorkerSession = {
        address: "sess-build-1",
        task_id: s.taskId,
        name: s.name,
        harness: s.harness,
        model: s.model,
        status: "working",
        blocked_kind: null,
        state: "live",
        turn: 1,
        cwd: s.repoPath,
        created_ms: Date.now(),
        exit_code: null,
        parent: null,
      };
      sessions[sess.address] = sess;
      return sess;
    },
    list: async () => Object.values(sessions),
    get: async (address: string) => sessions[address] ?? null,
    read: async () => "",
    send: async () => undefined,
    resolveElicitation: async () => undefined,
    kill: async () => undefined,
    history: async () => "",
    tree: async () => [],
    onEvent: (cb) => {
      listener = cb;
      return { stop: () => { listener = null; } };
    },
  };
  return { backend, emit: (e: WorkerEvent) => listener?.(e) };
}

const cfg = (dir: string) => ({
  agents: { claude: {}, codex: {} },
  reviewers: [
    { name: "ocr-claude", delegate: "claude" as const },
    { name: "ocr-codex", delegate: "codex" as const },
  ],
  configDir: dir,
  host: "127.0.0.1",
  port: 4787,
  token: "t",
}) as never;

function withDb(fn: (db: Db, dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "corral-lineage-"));
    const db = new Db(join(dir, "test.db"));
    try {
      await fn(db, dir);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("canonicalJson and digests are deterministic and detect modifications", () => {
  assert.equal(canonicalJson({ b: 2, a: 1, c: undefined }), '{"a":1,"b":2}');
  const a1 = makeAgreement();
  const a2 = makeAgreement({ created_ms: a1.created_ms + 9999 });
  assert.equal(agreementDigest(a1), agreementDigest(a2));

  const aModified = makeAgreement({ out_of_scope: "Changed out of scope" });
  assert.notEqual(agreementDigest(a1), agreementDigest(aModified));

  const p1 = makePlan();
  const p2 = makePlan({ created_ms: p1.created_ms + 9999, markdown: "# Different raw markdown" });
  assert.equal(planRevisionDigest(p1), planRevisionDigest(p2));

  const pModified = makePlan({
    agent_plan: [{ step: "Add pr-lineage.ts", verify: "npm run build" }],
  });
  assert.notEqual(planRevisionDigest(p1), planRevisionDigest(pModified));
});

test("normalizeModelFamily normalizes model ids and harnesses", () => {
  assert.equal(normalizeModelFamily("claude-sonnet-4-5", "claude"), "claude");
  assert.equal(normalizeModelFamily("anthropic/claude-opus-4", "opencode"), "claude");
  assert.equal(normalizeModelFamily("gpt-5.3-codex", "codex"), "openai");
  assert.equal(normalizeModelFamily("openai/o3-mini", "opencode"), "openai");
  assert.equal(normalizeModelFamily("gemini-2.5-pro", "opencode"), "gemini");
  assert.equal(normalizeModelFamily(null, "claude"), "claude");
  assert.equal(normalizeModelFamily(null, "codex"), "openai");
  assert.equal(normalizeModelFamily(null, null), null);
});

test("dispatchTask and startBuildingSession record lineage in tasks.pr_meta and preserve existing keys", withDb(async (db, dir) => {
  initGitRepo(dir);
  const task = makeTask({
    repo_path: dir,
    model: "claude-sonnet-4-5",
    pr_meta: JSON.stringify({ pushed: "t1,t2", claims: ["tests"] }),
  });
  db.insertTask(task);
  const agr = makeAgreement({ task_id: task.id });
  db.insertTaskAgreement(agr);
  const plan = makePlan({ task_id: task.id });
  db.insertPlanRevision(plan);

  const { backend } = fakeBackend();
  await dispatchTask(db, cfg(dir), backend, task, "claude", {
    useWorktree: false,
    review: "ocr-claude",
  });

  const updated = db.getTask(task.id)!;
  const meta = JSON.parse(updated.pr_meta ?? "{}") as {
    pushed?: string;
    claims?: string[];
    lineage?: {
      agreement_id?: string;
      agreement_version?: number;
      agreement_sha256?: string;
      plan_revision_id?: string;
      plan_version?: number;
      plan_sha256?: string;
      builder_family?: string;
    };
  };
  assert.equal(meta.pushed, "t1,t2");
  assert.deepEqual(meta.claims, ["tests"]);
  assert.equal(meta.lineage?.agreement_id, agr.id);
  assert.equal(meta.lineage?.agreement_version, 1);
  assert.equal(meta.lineage?.agreement_sha256, agreementDigest(agr));
  assert.equal(meta.lineage?.plan_revision_id, plan.id);
  assert.equal(meta.lineage?.plan_version, 1);
  assert.equal(meta.lineage?.plan_sha256, planRevisionDigest(plan));
  assert.equal(meta.lineage?.builder_family, "claude");

  // Same-family pre-PR delegate reviewer logs an observe-only warning without blocking dispatch.
  const events = db.listTaskEvents(task.id);
  assert.ok(events.some((ev) => /Observe-only warning:.*shares the builder model family/i.test(ev.message)));

  // Re-run via startBuildingSession with a new Agreement v2 updates the snapshot and keeps existing pr_meta keys.
  const agr2 = makeAgreement({ id: "agr-2", task_id: task.id, version: 2, headline: "Updated agreement" });
  db.insertTaskAgreement(agr2);
  await startBuildingSession(db, cfg(dir), backend, { broadcast: () => undefined }, updated, {
    target: "codex",
    model: "gpt-5",
  });
  const meta2 = JSON.parse(db.getTask(task.id)!.pr_meta ?? "{}") as {
    pushed?: string;
    lineage?: { agreement_id?: string; agreement_version?: number; agreement_sha256?: string; builder_family?: string };
  };
  assert.equal(meta2.pushed, "t1,t2");
  assert.equal(meta2.lineage?.agreement_id, "agr-2");
  assert.equal(meta2.lineage?.agreement_version, 2);
  assert.equal(meta2.lineage?.agreement_sha256, agreementDigest(agr2));
  assert.equal(meta2.lineage?.builder_family, "openai");
}));

test("Direct tasks without Agreement/Plan dispatch cleanly without false drift", withDb(async (db, dir) => {
  initGitRepo(dir);
  const task = makeTask({ id: "task-direct", repo_path: dir, model: null });
  db.insertTask(task);

  const { backend } = fakeBackend();
  await dispatchTask(db, cfg(dir), backend, task, "codex", { useWorktree: false });

  const updated = db.getTask("task-direct")!;
  const meta = JSON.parse(updated.pr_meta ?? "{}") as { lineage?: Record<string, unknown> };
  assert.equal(meta.lineage?.agreement_sha256, null);
  assert.equal(meta.lineage?.plan_sha256, null);
  assert.equal(meta.lineage?.builder_family, "openai");

  const summary = buildLineageSummary({
    lineage: meta.lineage as never,
    agreement: null,
    plan: null,
    headSha: "abc1234",
  });
  assert.ok(summary);
  assert.equal(summary.agreement_version, null);
  assert.equal(summary.agreement_drifted, false);
  assert.equal(summary.plan_drifted, false);
  assert.equal(summary.same_family_review, false);
}));

test("notePrePrReview and Capture child delegate review completion record reviewed_head_sha and reviewer_family", withDb(async (db, dir) => {
  const headSha = initGitRepo(dir);
  const task = makeTask({
    id: "task-rev",
    repo_path: dir,
    status: "dispatched",
    terminal_address: "parent-sess",
    review: "sub-agent ocr_codex",
    pr_meta: mergePrMetaLineage(null, { builder_family: "claude", dispatched_ms: Date.now() }),
  });
  db.insertTask(task);
  db.upsertTerminal({
    address: "parent-sess",
    task_id: task.id,
    name: "corral-impl",
    agent: "claude",
    last_status: "working",
    last_turn: 1,
    updated_ms: Date.now(),
  });

  const sessions: Record<string, WorkerSession> = {
    "child-ocr": {
      address: "child-ocr",
      task_id: null,
      name: "ocr_codex",
      harness: "codex",
      model: "gpt-5-codex",
      status: "done",
      blocked_kind: null,
      state: "finished",
      turn: 1,
      cwd: dir,
      created_ms: Date.now(),
      exit_code: 0,
      parent: "parent-sess",
    },
  };
  const { backend } = fakeBackend(sessions);
  const capture = new CaptureEngine(db, backend, { broadcast: () => undefined });
  await capture.handleEvent({
    type: "finished",
    address: "child-ocr",
    parent: "parent-sess",
    exit_code: 0,
  });

  // Child session finishing must NOT mark the parent task done.
  const afterChild = db.getTask(task.id)!;
  assert.equal(afterChild.status, "dispatched");
  const meta = JSON.parse(afterChild.pr_meta ?? "{}") as {
    lineage?: { reviewed_head_sha?: string; reviewer_family?: string; builder_family?: string };
  };
  assert.equal(meta.lineage?.reviewed_head_sha, headSha);
  assert.equal(meta.lineage?.reviewer_family, "openai");
  assert.equal(meta.lineage?.builder_family, "claude");

  // Direct helper works even when git/session metadata is absent.
  notePrePrReview(db, task.id, { reviewer_family: "claude" });
  const meta2 = JSON.parse(db.getTask(task.id)!.pr_meta ?? "{}") as {
    lineage?: { reviewer_family?: string };
  };
  assert.equal(meta2.lineage?.reviewer_family, "claude");
}));

test("prItemBody and syncTaskPr render Agreement -> Diff -> Proof block with drift, stale review, same-family, and verification cues", withDb(async (db, dir) => {
  const agr = makeAgreement();
  const plan = makePlan();
  const pr = makePr();

  // 1. Aligned Agreement + Plan + cross-family review on current head.
  const alignedSummary = buildLineageSummary({
    lineage: {
      agreement_id: agr.id,
      agreement_version: agr.version,
      agreement_sha256: agreementDigest(agr),
      plan_revision_id: plan.id,
      plan_version: plan.version,
      plan_sha256: planRevisionDigest(plan),
      builder_family: "claude",
      reviewer_family: "openai",
      reviewed_head_sha: "abc1234567890def",
      dispatched_ms: Date.now(),
    },
    agreement: agr,
    plan,
    headSha: pr.head_sha,
  })!;
  const alignedBody = prItemBody(pr, null, null, [], alignedSummary);
  assert.match(alignedBody, /### Agreement -> Diff -> Proof/);
  assert.match(alignedBody, /- \*\*Agreement:\*\* v1 aligned/);
  assert.match(alignedBody, /- \*\*Plan:\*\* v1 aligned/);
  assert.match(alignedBody, /- \*\*Proof:\*\* CI green @ abc1234 · builder: claude · pre-PR review: openai @ abc1234/);
  assert.match(alignedBody, /\*\*Human verification cues:\*\*/);
  assert.match(alignedBody, /- Out of scope: Do not touch `web\/` UI/);
  assert.match(alignedBody, /- Verify: npx tsc --noEmit -p tsconfig\.server\.json/);
  assert.doesNotMatch(alignedBody, /\*\*observe-only lineage\*\*/);
  assert.doesNotMatch(alignedBody, /\*\*observe-only proof\*\*/);

  // 2. Drifted Agreement/Plan + same-family review + stale head SHA.
  const agrV2 = makeAgreement({ id: "agr-2", version: 2, headline: "Expanded scope" });
  const driftedSummary = buildLineageSummary({
    lineage: {
      agreement_id: agr.id,
      agreement_version: 1,
      agreement_sha256: agreementDigest(agr),
      plan_revision_id: plan.id,
      plan_version: 1,
      plan_sha256: planRevisionDigest(plan),
      builder_family: "claude",
      reviewer_family: "claude",
      reviewed_head_sha: "deadbeef1234567",
      dispatched_ms: Date.now(),
    },
    agreement: agrV2,
    plan: makePlan({ agent_plan: [{ step: "Changed", verify: "npm test" }] }),
    headSha: pr.head_sha,
  })!;
  const driftedBody = prItemBody(pr, null, null, [], driftedSummary);
  assert.match(driftedBody, /> \*\*observe-only lineage\*\* — Agreement changed since dispatch \(v1 -> v2\)/);
  assert.match(driftedBody, /> \*\*observe-only lineage\*\* — Plan v1 modified since dispatch/);
  assert.match(driftedBody, /> \*\*observe-only proof\*\* — pre-PR reviewer \(claude\) shares the builder model family \(claude\)/);
  assert.match(driftedBody, /> \*\*observe-only proof\*\* — pre-PR review ran on `deadbee`, but PR head is now `abc1234`/);

  // 3. Direct task without Agreement/Plan.
  const directBody = prItemBody(pr, null, null, [], buildLineageSummary({
    lineage: { builder_family: "openai", dispatched_ms: Date.now() },
    agreement: null,
    plan: null,
    headSha: pr.head_sha,
  }));
  assert.match(directBody, /- \*\*Agreement:\*\* none \(direct\)/);
  assert.doesNotMatch(directBody, /- \*\*Plan:\*\*/);

  // 4. syncTaskPr wires lineage + scope warnings without affecting prReady().
  const task = makeTask({
    id: "task-sync-1",
    repo_path: dir,
    status: "dispatched",
    pr_meta: mergePrMetaLineage(null, {
      agreement_id: agr.id,
      agreement_version: 1,
      agreement_sha256: agreementDigest(agr),
      builder_family: "claude",
      reviewer_family: "claude",
      reviewed_head_sha: "deadbeef1234567",
      dispatched_ms: Date.now(),
    }),
  });
  db.insertTask(task);
  db.insertTaskAgreement(makeAgreement({ task_id: task.id }));
  const openPr = makePr({ changed_file_paths: ["server/pr.ts", "web/src/App.tsx"] });
  assert.equal(prReady(openPr).ready, true);
  await syncTaskPr(db, { broadcast: () => undefined }, task, { finder: () => openPr });
  const item = db.findPrItemForTask(task.id)!;
  assert.equal(item.ready, 1, "observe-only lineage and scope warnings never block prReady()");
  assert.match(item.body, /### Agreement -> Diff -> Proof/);
  assert.match(item.body, /claim vs evidence/);
  assert.match(item.body, /web\/src\/App\.tsx/);
}));
