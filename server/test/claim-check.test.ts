// Claim check: a done report's checkable claims ("tests pass", "docs only",
// "no new dependencies", "no migrations") tested against the PR's checks and
// changed paths. Observe-only: a mismatch annotates the item and never changes
// the readiness gate.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import {
  agreementScopeWarnings,
  checkDoneReportClaims,
  claimWarnings,
  claimsInReport,
  isDependencyPath,
  isDocPath,
  isMigrationPath,
} from "../claim-check.ts";
import { prItemBody, prReady, syncTaskPr, type PrInfo } from "../pr.ts";
import type { Task } from "../types.ts";

test("claimsInReport reads the checkable claims a done report makes", () => {
  const cases: { report: string; claims: string[] }[] = [
    { report: "npm test 761 passing, typecheck green.", claims: ["tests"] },
    { report: "All tests pass.", claims: ["tests"] },
    { report: "Only touched the docs: one Markdown file.", claims: ["docs-only"] },
    { report: "Docs-only change, no code path.", claims: ["docs-only"] },
    { report: "No new dependencies.", claims: ["no-new-deps"] },
    { report: "No schema changes, no migrations.", claims: ["no-migrations"] },
    { report: "Tests pass, docs only, no new dependencies, no migrations.", claims: ["tests", "docs-only", "no-new-deps", "no-migrations"] },
    { report: "Refactored the parser and left the suite alone.", claims: [] },
    { report: "", claims: [] },
  ];
  for (const c of cases) {
    assert.deepEqual(claimsInReport(c.report), c.claims, c.report);
  }
});

test("claimWarnings reports only claims the evidence contradicts", () => {
  const failing = { total: 2, failed: 1, pending: false };
  const pending = { total: 2, failed: 0, pending: true };
  const green = { total: 2, failed: 0, pending: false };
  const noChecks = { total: 0, failed: 0, pending: false };

  assert.deepEqual(claimWarnings(["tests"], { checks: green }), []);
  assert.match(claimWarnings(["tests"], { checks: failing, failed_checks: [{ name: "unit-tests" }] })[0], /tests pass.*1 check fail.*unit-tests/);
  assert.match(claimWarnings(["tests"], { checks: pending })[0], /still running/);
  assert.match(claimWarnings(["tests"], { checks: noChecks })[0], /no checks configured/);
  // No check data at all: nothing to say.
  assert.deepEqual(claimWarnings(["tests"], { checks: null }), []);

  assert.deepEqual(claimWarnings(["docs-only"], { files: ["docs/a.md", "README.md", "LICENSE"] }), []);
  assert.match(
    claimWarnings(["docs-only"], { files: ["docs/a.md", "server/pr.ts", "web/src/App.tsx"] })[0],
    /docs only.*2 non-doc files.*server\/pr\.ts, web\/src\/App\.tsx/,
  );
  // Unknown paths: no warning rather than a guess.
  assert.deepEqual(claimWarnings(["docs-only"], { files: null }), []);

  assert.deepEqual(claimWarnings(["no-new-deps"], { files: ["src/a.ts"] }), []);
  assert.match(claimWarnings(["no-new-deps"], { files: ["package-lock.json"] })[0], /no new dependencies.*package-lock\.json/);

  assert.deepEqual(claimWarnings(["no-migrations"], { files: ["server/pr.ts"] }), []);
  assert.match(claimWarnings(["no-migrations"], { files: ["server/db/migrations/003_add.sql"] })[0], /no migrations.*003_add\.sql/);

  assert.deepEqual(claimWarnings([], { checks: failing, files: ["src/a.ts"] }), []);
});

test("path classifiers cover the usual layouts", () => {
  assert.equal(isDocPath("docs/adr/0001-x.md"), true);
  assert.equal(isDocPath("server/pr.ts"), false);
  assert.equal(isDependencyPath("web/package.json"), true);
  assert.equal(isDependencyPath("Cargo.toml"), true);
  assert.equal(isDependencyPath("src/package.json.ts"), false);
  assert.equal(isMigrationPath("server/db/migrations/003_add.sql"), true);
  assert.equal(isMigrationPath("src/sql-parser.ts"), false);
});

test("checkDoneReportClaims combines the two steps", () => {
  assert.deepEqual(
    checkDoneReportClaims("Only touched the docs.", { files: ["server/capture.ts"] }),
    ["the report says docs only, but the PR changes 1 non-doc file (server/capture.ts)"],
  );
});

function makeTask(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "task-1", title: "Fix parser", prompt: "Fix parser", kind: "code", repo_path: "/tmp/repo",
    target: "claude", target_state: "suggested", base_branch: "main", branch: "fix/parser", worktree_path: null,
    assignee: null, jira_key: null, jira_url: null, jira_parent_key: null, pr_url: null, pr_meta: null,
    status: "dispatched", terminal_address: "s1", exit_code: null, created_ms: now, updated_ms: now, ...over,
  };
}

function pr(over: Partial<PrInfo> = {}): PrInfo {
  return {
    url: "https://github.com/example/repo/pull/99",
    title: "docs: teardown",
    state: "OPEN",
    number: 99,
    description: "Adds a study",
    additions: 10,
    deletions: 0,
    changed_files: 1,
    changed_file_paths: ["docs/study.md"],
    head_sha: "sha-1",
    mergeable: "MERGEABLE",
    base_ref: "main",
    review_decision: null,
    checks: { total: 2, failed: 0, pending: false },
    threads: [],
    ...over,
  };
}

function withDb(fn: (db: Db) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "corral-claim-check-"));
    const db = new Db(join(dir, "test.db"));
    try {
      await fn(db);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("a claim the PR contradicts is shown on the item and never changes the gate", withDb(async (db) => {
  db.insertTask(makeTask({ pr_meta: JSON.stringify({ claims: ["docs-only"] }) }));
  const hub = { broadcast: () => undefined };
  // Green PR: the gate passes, so the item is ready even though the claim fails.
  const open = await syncTaskPr(db, hub, db.getTask("task-1")!, {
    finder: async () => pr({ changed_file_paths: ["docs/study.md", "server/pr.ts"] }),
  });
  assert.equal(prReady(open!).ready, true);
  const item = db.findPrItemForTask("task-1")!;
  assert.equal(item.ready, 1);
  assert.match(item.body, /claim vs evidence/);
  assert.match(item.body, /docs only.*server\/pr\.ts/);

  // A claim the PR supports adds nothing.
  db.updateTask("task-1", { pr_meta: JSON.stringify({ claims: ["docs-only"] }) });
  await syncTaskPr(db, hub, db.getTask("task-1")!, { finder: async () => pr() });
  assert.doesNotMatch(db.findPrItemForTask("task-1")!.body, /claim vs evidence/);
}));

test("prItemBody lists each claim mismatch once, above the PR link", () => {
  const body = prItemBody(pr(), null, null, ["the report says tests pass, but 1 check fails"]);
  assert.match(body, /\| Claim vs evidence \| 1 mismatch \|/);
  assert.match(body, /> \*\*claim vs evidence\*\* — the report says tests pass, but 1 check fails/);
  assert.ok(body.indexOf("claim vs evidence") < body.indexOf("PR: https://"));
  assert.equal(prItemBody(pr(), null, null, []).includes("Claim vs evidence"), false);
});

test("agreementScopeWarnings flags concrete path/glob/structural violations without false positives on prose", () => {
  // Concrete path, dir prefix, and glob contradictions.
  const warnings = agreementScopeWarnings(
    "- Do not modify `server/db.ts`\n- Leave web/ untouched\n- Avoid server/auth/** changes",
    ["server/db.ts", "web/src/App.tsx", "server/auth/login.ts", "server/pr.ts"],
  );
  assert.equal(warnings.length, 3);
  assert.ok(warnings.some((w) => w.includes("server/db.ts")));
  assert.ok(warnings.some((w) => w.includes("web/") && w.includes("web/src/App.tsx")));
  assert.ok(warnings.some((w) => w.includes("server/auth/**") && w.includes("server/auth/login.ts")));

  // Structural exclusions.
  const structural = agreementScopeWarnings(
    "No database migrations, no new dependencies, and no UI changes.",
    ["server/db/migrations/004.sql", "package.json", "web/src/styles.css"],
  );
  assert.equal(structural.length, 3);

  // Free-form prose with slash pairs and URLs produces zero false positives.
  assert.deepEqual(
    agreementScopeWarnings(
      "UI/UX improvements, PR/MR polish, CI/CD tweaks, and/or future work (see https://example.com/docs/spec).",
      ["server/pr.ts", "web/src/App.tsx"],
    ),
    [],
  );
  assert.deepEqual(agreementScopeWarnings("", ["server/pr.ts"]), []);
  assert.deepEqual(agreementScopeWarnings("No migrations", null), []);
});
