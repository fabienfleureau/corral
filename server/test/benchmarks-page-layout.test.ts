// Regression guard for the Benchmarks page layout, scroll container,
// shared Corral surface classes, and CSS custom property references.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const benchmarksTsx = readFileSync(join(process.cwd(), "web/src/pages/Benchmarks.tsx"), "utf8");
const stylesCss = readFileSync(join(process.cwd(), "web/src/styles.css"), "utf8");

test("BenchmarksPage uses the standard .page > .page-scroll shell and .panel-form surfaces", () => {
  // Both loading and main returns must render inside .page > .page-scroll so vertical scrolling works inside .app.
  const pageScrollMatches = benchmarksTsx.match(/className="page-scroll"/g) ?? [];
  assert.equal(pageScrollMatches.length, 2, "expected .page-scroll in both loading and loaded states");
  assert.match(benchmarksTsx, /className="page benchmarks-page"/);
  assert.match(benchmarksTsx, /className="page-toolbar bench-toolbar-top"/);
  assert.match(benchmarksTsx, /className="page-title">Benchmarks<\/h1>/);

  // Never fall back to the undefined `.card` class.
  assert.doesNotMatch(benchmarksTsx, /className="(?:[^"]*\s)?card(?:\s[^"]*)?"/);
});

test("Benchmarks CSS section only references defined :root custom properties", () => {
  const rootMatch = stylesCss.match(/:root\s*\{([\s\S]*?)\n\}/);
  assert.ok(rootMatch, "expected :root block in web/src/styles.css");
  const definedVars = new Set(
    Array.from(rootMatch[1].matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]),
  );

  const marker = "/* ---- Benchmarks (#/benchmarks, ADR 0041) ---- */";
  const idx = stylesCss.indexOf(marker);
  assert.ok(idx >= 0, "expected Benchmarks CSS section marker");
  const benchCss = stylesCss.slice(idx);

  const referencedVars = Array.from(benchCss.matchAll(/var\((--[a-z0-9-]+)/gi), (m) => m[1]);
  const undefinedVars = referencedVars.filter((v) => !definedVars.has(v));
  assert.deepEqual(
    undefinedVars,
    [],
    `Benchmarks CSS references undefined custom properties: ${undefinedVars.join(", ")}`,
  );
});

test("The leaderboard matrix does not swallow wheel scrolling of the page", () => {
  // The matrix wrap covers most of the viewport. `overscroll-behavior: contain`
  // kept the wheel inside it, so the benchmarks page could not be scrolled at
  // all whenever the table had nothing left to scroll.
  const wrapRule = stylesCss.match(/\n\.bench-table-wrap\s*\{([\s\S]*?)\n\}/);
  assert.ok(wrapRule, "expected a .bench-table-wrap rule");
  assert.match(wrapRule[1], /overflow:\s*auto/, "the matrix keeps its own scroll container");
  assert.doesNotMatch(wrapRule[1], /overscroll-behavior\s*:/, "the wrap must chain wheel scrolling to the page");
});

test("Benchmarks run and attempt statuses have .status-* styles", () => {
  const statuses = [
    "completed",
    "running",
    "judging",
    "pending",
    "cancelled",
    "interrupted",
    "failed",
    "timeout",
    "errored",
    "paused_quota",
  ];
  for (const status of statuses) {
    assert.match(
      stylesCss,
      new RegExp(`\\.status-${status}\\b`),
      `missing .status-${status} CSS rule`,
    );
  }
});
