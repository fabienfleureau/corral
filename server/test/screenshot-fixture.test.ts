import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Db } from "../db.ts";
import { seedScreenshotData } from "../../scripts/screenshot-fixture.ts";

test("screenshot fixture includes representative synthetic task settings", () => {
  const db = new Db(":memory:");
  try {
    seedScreenshotData(db);
    const tasks = db.listTasks();
    assert.deepEqual(new Set(tasks.map(t => t.status)), new Set(["open", "dispatched", "done", "archived"]));
    assert.ok(tasks.some(t => t.model && t.reasoning));
    assert.ok(tasks.some(t => t.model === null && t.reasoning === null));
    assert.ok(tasks.every(t => t.repo_path.startsWith("/sample/")));
    assert.equal(db.getEpic("sample-epic")?.favorite_name, "Careful review", "the Epic page shows a saved favorite");
    assert.equal(db.getEpic("sample-epic")?.repo_path, "/sample/example-project", "the Epic page shows a saved working directory");
    assert.ok(db.listEpicTickets("sample-epic").some(t => t.jira_key === "EX-106"), "the Epic page includes a synced Jira ticket without a task yet");
    assert.ok(db.listEpicTasks("sample-epic").some(t => !t.jira_key), "the Epic page has a prompt task to keep off the board");
    assert.ok(tasks.some(t => t.jira_key && t.jira_url), "a Jira-imported task carries its ticket link");
    assert.ok(tasks.some(t => t.repeat_of === "sample-done"), "a task is tagged as a probable repeat of a done one");
    assert.ok(tasks.some(t => t.retry_of === "sample-archived"), "a task retries an archived one");
    assert.ok(tasks.some(t => t.merged_into === "sample-merged"), "a merged source points at the task that absorbed it");
    assert.ok(tasks.some(t => t.id === "sample-merged" && (t.merged_from ?? "").includes("sample-merge-a")), "the merged task lists what it absorbed");
    assert.ok(tasks.some(t => t.forked_from === "sample-running"), "a fork links back to the task it forked");
    assert.ok(tasks.some(t => t.tangent_of === "sample-running"), "a tangent links back to its task");
    assert.equal(db.getTerminal("fixture-session-quota")?.paused_reason, "quota", "a dispatched task is parked on quota for the In progress badge");
    assert.ok(db.listItems({ status: "open" }).some(i => i.task_id === "sample-running"), "an open item from that task");
    const stopped = db.listItems({ status: "open" }).find(i => i.id === "sample-stopped-question");
    assert.ok(stopped && stopped.structured === 0 && stopped.body.includes("**Evidence checks out**"), "an auto-captured item carries Markdown for the inbox screenshots");
    assert.ok(stopped.body.includes("https://claude.ai/public/artifacts/"), "an auto-captured item includes a Claude KPI artifact link");
    assert.equal(db.listItems({ kind: "launch" }).length, 0, "a ready epic task waits on the Epic page, not in the inbox");
    const escalation = db.listItems({ kind: "escalation", status: "open" });
    assert.equal(escalation.length, 1, "the Epic page shows the open inbox escalation it raised");
    assert.equal(escalation[0].source_ref, "epic-agent:sample-epic");
    assert.match(escalation[0].body, /## Clarifications needed/, "the escalation item renders Markdown in the inbox");
    assert.deepEqual(db.listRepos().map(r => [r.name, r.context]), [["example-project", null], ["side-project", "personal"]]);
    const pulls = JSON.parse((db.raw.prepare("SELECT pulls FROM pull_snapshot WHERE id = 1").get() as { pulls: string }).pulls) as { awaitingMe: boolean; isMine: boolean }[];
    assert.ok(pulls.some((p) => p.awaitingMe && p.isMine), "the human's own PR is listed");
    assert.ok(pulls.some((p) => p.awaitingMe && !p.isMine), "a requested review is listed");
    assert.ok(pulls.some((p) => !p.awaitingMe && !p.isMine), "a colleague's PR is listed");
  } finally { db.close(); }
});
