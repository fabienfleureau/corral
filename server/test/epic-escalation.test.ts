// Epic agent escalation: a finished cycle raises one deduplicated inbox item
// under the configured policy, and answering it starts the next cycle.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { epicEscalationRef, type EpicAgentReport } from "../../shared/epic-agent.ts";
import { createHttpServer, type AppState } from "../api.ts";
import type { Config } from "../config.ts";
import { Db } from "../db.ts";
import { EpicAgentRunner, epicEscalationContent, type EpicAgentDeps } from "../epic-agent.ts";
import type { Favorite } from "../favorites.ts";
import type { Item, Repo } from "../types.ts";
import type { WorkerBackend, WorkerSession, WorkerStart } from "../worker.ts";

const start = Date.UTC(2026, 10, 23, 12);
const workspace = mkdtempSync(join(tmpdir(), "corral-epic-escalation-"));
const work: Repo = { id: "work", name: "work", path: workspace, jira_prefix: "EX", context: null, source: "manual", created_ms: 0 };
const favorites: Favorite[] = [
  { name: "Careful", harness: "claude", agent: "builder", model: "opus", reasoning: "high", context: "professional", review: "" },
];
const deps: EpicAgentDeps = { favorites: () => favorites, repos: () => [work] };
const settings = { favorite: "Careful", repoPath: work.path, intervalHours: 0 as const, context: "", escalation: "blockers_only" as const };

const blockingReport: EpicAgentReport = {
  summary: "Storage landed; the console form is blocked.",
  steps: [
    { title: "Add storage migration", status: "done", details: "", ticketKey: "EX-101" },
    { title: "Update console form", status: "blocked", details: "", ticketKey: "EX-102" },
  ],
  actionsTaken: [],
  problems: ["Console lint fails on a Node 20 lockfile mismatch."],
  specGaps: ["Minimum and maximum `size_mm` values are not specified."],
  clarifications: ["Decimal millimetres or integers only?"],
  e2e: null,
  nextSteps: [],
  memory: "",
};
const cleanReport: EpicAgentReport = {
  ...blockingReport, summary: "All discovered steps are done.", problems: [], specGaps: [], clarifications: [],
};

function seedEpic(db: Db, id = "epic-1", jiraKey = "EX-100"): void {
  db.insertEpic({
    id, jira_key: jiraKey, title: "Widget sizes", description: "Design v1", error: null,
    favorite_name: "Careful", repo_path: work.path, synced_ms: start, created_ms: start,
  });
}

/** A worker whose single session reports whatever `output` holds. */
function fakeWorker() {
  const state = {
    launches: [] as WorkerStart[],
    output: JSON.stringify(blockingReport),
    session: null as WorkerSession | null,
    failStart: false,
  };
  const worker = {
    start: async (input: WorkerStart) => {
      state.launches.push(input);
      state.session = { address: `sess-${state.launches.length}`, name: input.name, status: "working", state: "live" } as WorkerSession;
      if (state.failStart) throw new Error("Connection dropped after creation");
      return state.session;
    },
    get: async () => state.session,
    list: async () => (state.session ? [state.session] : []),
    lastRunOutcome: async () => ({ kind: "message" as const, text: state.output }),
    inspectUrl: (address: string) => `http://omnigent.local/sessions/${address}`,
    archive: async () => undefined,
  };
  return { state, worker };
}

const escalations = (db: Db): Item[] => db.listItems({ kind: "escalation" });

test("escalation content follows the policy: blockers only, every cycle, or off", () => {
  const epic = { jira_key: "EX-100", title: "Widget sizes" };
  assert.equal(epicEscalationContent({ epic, report: blockingReport, error: null, policy: "off", now: start }), null);
  assert.equal(epicEscalationContent({ epic, report: cleanReport, error: null, policy: "blockers_only", now: start }), null);
  assert.equal(epicEscalationContent({ epic, report: null, error: null, policy: "blockers_only", now: start }), null);

  const blocking = epicEscalationContent({ epic, report: blockingReport, error: null, policy: "blockers_only", now: start })!;
  assert.equal(blocking.title, "Epic EX-100 needs an answer");
  assert.equal(blocking.summary, "1 clarification · 1 problem · 1 missing spec");
  assert.match(blocking.body, /## Clarifications needed\n\n- Decimal millimetres or integers only\?/);
  assert.match(blocking.body, /## Problems & blockers/);
  assert.match(blocking.body, /## Missing specs & info/);
  assert.match(blocking.body, /1\/2 steps done/);
  assert.match(blocking.body, /Reply here to answer/, "the item says what a reply does");

  const failed = epicEscalationContent({ epic, report: null, error: "The agent returned an invalid epic report.", policy: "blockers_only", now: start })!;
  assert.equal(failed.title, "Epic EX-100 cycle failed");
  assert.equal(failed.summary, "cycle failed");
  assert.match(failed.body, /invalid epic report/);

  const everyCycle = epicEscalationContent({ epic, report: cleanReport, error: null, policy: "every_cycle", now: start })!;
  assert.equal(everyCycle.title, "Epic EX-100 needs you");
  assert.equal(everyCycle.summary, "cycle report");
  assert.match(everyCycle.body, /All discovered steps are done/);

  const noProblems = epicEscalationContent({
    epic, report: { ...blockingReport, problems: [], specGaps: [], clarifications: [] }, error: null, policy: "blockers_only", now: start,
  });
  assert.equal(noProblems, null, "a clean cycle escalates nothing under blockers_only");
});

test("a flagged cycle raises one item, a second flagged cycle updates it, and a clean cycle resolves it", async () => {
  const db = new Db(":memory:");
  try {
    seedEpic(db);
    let now = start;
    const { state, worker } = fakeWorker();
    const broadcast: string[] = [];
    const runner = new EpicAgentRunner(db, worker, { ...deps, onItem: (_item, created) => broadcast.push(created ? "created" : "updated") }, () => now);
    runner.configure("epic-1", settings);

    runner.runNow("epic-1");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(escalations(db).length, 0, "an unfinished cycle escalates nothing");
    state.session = { ...state.session!, status: "done" };
    await runner.tick();

    const [first] = escalations(db);
    assert.ok(first, "the flagged cycle raised an inbox item");
    assert.equal(first.kind, "escalation");
    assert.equal(first.status, "open");
    assert.equal(first.source_ref, epicEscalationRef("epic-1"));
    assert.equal(first.task_id, null);
    assert.match(first.body, /Decimal millimetres/);
    assert.match(first.body, /http:\/\/omnigent\.local\/sessions\/sess-1/, "the item links the session to inspect");
    assert.equal(runner.view("epic-1")!.escalationItemId, first.id);
    assert.deepEqual(broadcast, ["created"]);

    // The next flagged cycle keeps one item instead of adding a second.
    now += 1_000;
    state.output = JSON.stringify({ ...blockingReport, clarifications: ["Integers only, or decimals too?"] });
    runner.runNow("epic-1");
    await new Promise((resolve) => setImmediate(resolve));
    state.session = { ...state.session!, status: "done" };
    await runner.tick();
    const afterSecond = escalations(db);
    assert.equal(afterSecond.length, 1, "the open escalation is deduplicated");
    assert.equal(afterSecond[0].id, first.id);
    assert.match(afterSecond[0].body, /Integers only, or decimals too\?/);
    assert.deepEqual(broadcast, ["created", "updated"]);

    // A clean cycle answers it: the open item is resolved, not left hanging.
    now += 1_000;
    state.output = JSON.stringify(cleanReport);
    runner.runNow("epic-1");
    await new Promise((resolve) => setImmediate(resolve));
    state.session = { ...state.session!, status: "done" };
    await runner.tick();
    assert.equal(db.getItem(first.id)!.status, "resolved");
    assert.equal(runner.view("epic-1")!.escalationItemId, null);
    assert.deepEqual(broadcast, ["created", "updated", "updated"]);
  } finally {
    db.close();
  }
});

test("escalation policy off keeps the inbox empty, and every_cycle raises an item even when nothing is flagged", async () => {
  const db = new Db(":memory:");
  try {
    seedEpic(db);
    const { state, worker } = fakeWorker();
    state.output = JSON.stringify(cleanReport);
    const runner = new EpicAgentRunner(db, worker, deps, () => start);

    runner.configure("epic-1", { ...settings, escalation: "off" });
    runner.runNow("epic-1");
    await new Promise((resolve) => setImmediate(resolve));
    state.session = { ...state.session!, status: "done" };
    await runner.tick();
    assert.equal(escalations(db).length, 0, "off never escalates");

    runner.configure("epic-1", { ...settings, escalation: "every_cycle" });
    runner.runNow("epic-1");
    await new Promise((resolve) => setImmediate(resolve));
    state.session = { ...state.session!, status: "done" };
    await runner.tick();
    const [item] = escalations(db);
    assert.ok(item, "every_cycle escalates a clean cycle too");
    assert.equal(item.status, "open");
    assert.match(item.body, /All discovered steps are done/);
  } finally {
    db.close();
  }
});

test("a failed cycle escalates its error", async () => {
  const db = new Db(":memory:");
  try {
    seedEpic(db);
    const { state, worker } = fakeWorker();
    state.output = "no report json here";
    const runner = new EpicAgentRunner(db, worker, deps, () => start);
    runner.configure("epic-1", settings);
    runner.runNow("epic-1");
    await new Promise((resolve) => setImmediate(resolve));
    state.session = { ...state.session!, status: "done" };
    await runner.tick();
    assert.equal(runner.view("epic-1")!.runState, "failed");
    const [item] = escalations(db);
    assert.ok(item, "a failed cycle is escalated");
    assert.equal(item.title, "Epic EX-100 cycle failed");
    assert.match(item.body, /invalid epic report/i);
  } finally {
    db.close();
  }
});

test("an answer becomes the next one-time instruction: immediately when idle, queued while a cycle runs", async () => {
  const db = new Db(":memory:");
  try {
    seedEpic(db);
    let now = start;
    const { state, worker } = fakeWorker();
    const runner = new EpicAgentRunner(db, worker, deps, () => now);
    runner.configure("epic-1", settings);

    // Idle: the answer starts a cycle at once, carrying the reply as its instruction.
    runner.answer("epic-1", "Integers only for size_mm.");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.launches.length, 1);
    assert.match(state.launches[0].prompt, /One-time operator instruction/);
    assert.match(state.launches[0].prompt, /Integers only for size_mm\./);
    assert.equal(runner.view("epic-1")!.runState, "running");

    // Busy: the answer waits for the running cycle, then starts the next one on the next tick.
    runner.answer("epic-1", "Also refresh the console lockfile.");
    assert.equal(state.launches.length, 1, "a running cycle is never interrupted");
    state.session = { ...state.session!, status: "done" };
    now += 1_000;
    await runner.tick();
    assert.equal(state.launches.length, 2);
    assert.match(state.launches[1].prompt, /Also refresh the console lockfile\./);
    assert.doesNotMatch(state.launches[1].prompt, /Integers only for size_mm\./, "the first answer was consumed by the cycle it started");
    assert.equal(db.listItems({ kind: "escalation" }).length, 1, "the cycle's own report still escalates");

    // The queue is consumed once: another tick without an answer does not launch.
    state.session = { ...state.session!, status: "done" };
    await runner.tick();
    assert.equal(state.launches.length, 2);
  } finally {
    db.close();
  }
});

test("POST /api/items/:id/reply answers the epic agent and resolves the escalation", async () => {
  const db = new Db(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "corral-epic-answer-"));
  const cfg = {
    host: "127.0.0.1", port: 0, token: "test-token", configDir: dir, dataDir: dir,
    favorites, reviewers: [], agents: { claude: ["claude"] },
  } as unknown as Config;
  const { state: workerState, worker } = fakeWorker();
  db.insertRepo(work);
  seedEpic(db);
  const state = {
    db, cfg, backend: worker as unknown as WorkerBackend,
    capture: {} as AppState["capture"],
    jira: {} as AppState["jira"],
    hub: { clients: new Set(), broadcast: () => undefined },
  } as AppState;
  const server = createHttpServer(state);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

  try {
    await fetch(`${base}/api/epics/epic-1/agent`, { method: "PUT", headers, body: JSON.stringify(settings) });
    // Raise an escalation the way a finished cycle does.
    await fetch(`${base}/api/epics/epic-1/agent/run`, { method: "POST", headers, body: "{}" });
    await new Promise((resolve) => setImmediate(resolve));
    workerState.session = { ...workerState.session!, status: "done" };
    const runner = state.epicAgents!;
    await runner.tick();
    const item = db.listItems({ kind: "escalation" })[0];
    assert.ok(item, "the API cycle raised the escalation");

    const invalid = await fetch(`${base}/api/items/${item.id}/reply`, {
      method: "POST", headers, body: JSON.stringify({ text: "   " }),
    });
    assert.equal(invalid.status, 400);
    const structured = await fetch(`${base}/api/items/${item.id}/reply`, {
      method: "POST", headers, body: JSON.stringify({ content: { q1: "yes" } }),
    });
    assert.equal(structured.status, 400, "an escalation only takes free text");

    const launchesBefore = workerState.launches.length;
    const reply = await fetch(`${base}/api/items/${item.id}/reply`, {
      method: "POST", headers, body: JSON.stringify({ text: "Whole millimetres only." }),
    });
    assert.equal(reply.status, 200);
    const body = await reply.json() as { ok: boolean; epic_id: string; item: Item };
    assert.equal(body.ok, true);
    assert.equal(body.epic_id, "epic-1");
    assert.equal(body.item.status, "resolved");
    assert.match(body.item.body, /\*\*Reply:\*\* Whole millimetres only\./);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(workerState.launches.length, launchesBefore + 1, "the reply starts the next cycle");
    assert.match(workerState.launches.at(-1)!.prompt, /Whole millimetres only\./);
  } finally {
    server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting an epic archives its open escalation item", async () => {
  const db = new Db(":memory:");
  try {
    seedEpic(db);
    const { state, worker } = fakeWorker();
    const runner = new EpicAgentRunner(db, worker, deps, () => start);
    runner.configure("epic-1", settings);
    runner.runNow("epic-1");
    await new Promise((resolve) => setImmediate(resolve));
    state.session = { ...state.session!, status: "done" };
    await runner.tick();
    const [item] = escalations(db);
    assert.equal(item.status, "open");
    db.deleteEpic("epic-1");
    assert.equal(db.getItem(item.id)!.status, "archived");
  } finally {
    db.close();
  }
});

test("configure rejects an unknown escalation policy and defaults an omitted one to blockers_only", () => {
  const db = new Db(":memory:");
  try {
    seedEpic(db);
    const { worker } = fakeWorker();
    const runner = new EpicAgentRunner(db, worker, deps, () => start);
    assert.throws(
      () => runner.configure("epic-1", { ...settings, escalation: "sometimes" as never }),
      /Invalid escalation policy/,
    );
    runner.configure("epic-1", { repoPath: work.path, favorite: "Careful", intervalHours: 0, context: "" });
    assert.equal(runner.view("epic-1")!.settings.escalation, "blockers_only");
  } finally {
    db.close();
  }
});
