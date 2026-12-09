import { test } from "node:test";
import assert from "node:assert/strict";
import { inboxRowSubtitle, inboxTitle, itemDisplayTitle } from "../../web/src/inbox-title.ts";

test("inbox list identifies the source session and falls back to the report title", () => {
  const sessions = [{ address: "session-1", name: "Omnigent session" }, { address: "session-2", name: null }];
  assert.equal(inboxTitle({ source_ref: "session-1", title: "Question first line" }, sessions), "Omnigent session");
  assert.equal(inboxTitle({ source_ref: "session-2", title: "Report title" }, sessions), "Report title");
  assert.equal(inboxTitle({ source_ref: null, title: "No session" }, sessions), "No session");
});

test("inbox titles drop the gate status the row badge already shows", () => {
  const sessions: { address: string; name: string | null }[] = [];
  const title = (value: string) => inboxTitle({ source_ref: null, title: value }, sessions);
  assert.equal(title("PR ready for review: feat(search): rank by recency"), "feat(search): rank by recency");
  assert.equal(title("PR ready to merge: feat(search): rank by recency"), "feat(search): rank by recency");
  assert.equal(title("PR needs work: feat(search): rank by recency"), "feat(search): rank by recency");
  // Terminal states have no badge: their prefix is the only outcome shown.
  assert.equal(title("PR merged: feat(search): rank by recency"), "PR merged: feat(search): rank by recency");
  assert.equal(title("PR closed: feat(search): rank by recency"), "PR closed: feat(search): rank by recency");
  // A title that merely starts with "PR" is left alone.
  assert.equal(title("PR review comments need handling"), "PR review comments need handling");
});

test("display titles never repeat a status that is already a chip or badge", () => {
  assert.equal(
    itemDisplayTitle("PR ready for review: fix(delivery): surface sink delivery failures"),
    "fix(delivery): surface sink delivery failures",
  );
  assert.equal(itemDisplayTitle("PR merged: fix(delivery): surface sink delivery failures"), "PR merged: fix(delivery): surface sink delivery failures");
});

test("inboxRowSubtitle summarizes the human action without technical capture jargon", () => {
  const base = {
    kind: "question" as const,
    status: "open" as const,
    structured: 1,
    ready: 1,
    handling: 0,
    summary: "",
    body: "",
    elicitation: null,
  };
  assert.equal(inboxRowSubtitle(base, { grillCount: 4 }), "Interview · 4 questions");
  assert.equal(inboxRowSubtitle(base, { questionCount: 1 }), "1 question to answer");
  assert.equal(inboxRowSubtitle({ ...base, elicitation: JSON.stringify({ kind: "permission" }) }), "Permission requested");
  assert.equal(inboxRowSubtitle({ ...base, structured: 0 }), "Agent stopped · needs reply");
  assert.equal(inboxRowSubtitle(base), "Question · needs reply");

  assert.equal(inboxRowSubtitle({ ...base, kind: "pr", handling: 1 }), "PR · agent working");
  assert.equal(inboxRowSubtitle({ ...base, kind: "pr", ready: 1, summary: "ready to merge" }), "PR · ready to merge");
  assert.equal(inboxRowSubtitle({ ...base, kind: "pr", ready: 1 }), "PR · ready for review");
  assert.equal(inboxRowSubtitle({ ...base, kind: "pr", ready: 0 }), "PR · needs work");

  assert.equal(inboxRowSubtitle({ ...base, kind: "plan" }), "Plan · awaiting approval");
  assert.equal(inboxRowSubtitle({ ...base, kind: "plan", handling: 1 }), "Plan · agent revising");
  assert.equal(inboxRowSubtitle({ ...base, kind: "launch" }), "Ready to launch");
  assert.equal(inboxRowSubtitle({ ...base, kind: "amendment" }), "Jira amendment · review");
  assert.equal(inboxRowSubtitle({ ...base, kind: "escalation" }), "Epic agent · needs answer");
});
