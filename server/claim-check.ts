// Claim check: a done report makes checkable statements ("tests pass", "docs
// only", "no new dependencies", "no migrations") and Corral already holds the
// evidence to test them — the PR's checks and changed paths. This module reads
// the report, then compares each claim with that evidence.
//
// Observe-only, like triage (ADR 0019): it annotates the PR item, it never
// touches `prReady()`. Nothing here executes the agent's text; a claim we
// cannot test against known evidence stays silent rather than guessing.

/** Claims a done report can make that the PR snapshot can check. */
export type ClaimId = "tests" | "docs-only" | "no-new-deps" | "no-migrations";

export interface ClaimEvidence {
  /** Check rollup for the PR head, or null when the platform said nothing. */
  checks?: { total: number; failed: number; pending: boolean } | null;
  /** Names of the failing checks, for the message. */
  failed_checks?: { name: string }[] | null;
  /** Repo-relative paths the PR changes, or null when unknown. */
  files?: string[] | null;
}

interface ClaimPattern {
  id: ClaimId;
  /** How the report words it, used in the warning text. */
  says: string;
  test: RegExp;
}

const CLAIM_PATTERNS: ClaimPattern[] = [
  {
    id: "tests",
    says: "tests pass",
    test: /\btests?\b[^.\n]{0,40}\b(?:pass|passes|passing|green|succeed)\b|\b\d+\s+(?:tests?\s+)?passing\b|\b(?:npm test|test suite)\b[^.\n]{0,20}\b(?:green|passes)\b/i,
  },
  {
    id: "docs-only",
    says: "docs only",
    test: /\bdocs?[-\s]only\b|\bdocumentation[-\s]only\b|\bonly\s+(?:touch(?:es|ed)?|change[sd]?|edit(?:s|ed)?|add(?:s|ed)?)\s+(?:the\s+)?(?:docs?|documentation|markdown|readme)\b/i,
  },
  {
    id: "no-new-deps",
    says: "no new dependencies",
    test: /\bno\s+new\s+(?:runtime\s+)?dependenc(?:y|ies)\b|\bno\s+(?:new\s+)?deps\b/i,
  },
  {
    id: "no-migrations",
    says: "no migrations",
    test: /\bno\s+(?:new\s+)?(?:database\s+)?(?:migrations?|schema\s+changes?)\b/i,
  },
];

/** Claim ids the report makes, in a stable order, without duplicates. */
export function claimsInReport(report: string): ClaimId[] {
  const text = report ?? "";
  return CLAIM_PATTERNS.filter((p) => p.test.test(text)).map((p) => p.id);
}

const DOC_PATH = /^(?:docs?|documentation)\/|\.(?:md|mdx|markdown|txt|rst|adoc)$|^(?:README|CHANGELOG|CONTRIBUTING|LICENSE|AGENTS|ARCHITECTURE)(?:\.|$)/i;

const DEPENDENCY_FILES = new Set([
  "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb",
  "cargo.toml", "cargo.lock", "go.mod", "go.sum", "requirements.txt", "poetry.lock",
  "pyproject.toml", "gemfile", "gemfile.lock", "composer.json", "composer.lock",
  "pom.xml", "build.gradle", "build.gradle.kts",
]);

const MIGRATION_PATH = /(?:^|\/)(?:migrations?|migrate|alembic)\/|\.sql$|(?:^|\/)schema\.(?:prisma|sql)$/i;

export function isDocPath(path: string): boolean {
  return DOC_PATH.test(path);
}

export function isDependencyPath(path: string): boolean {
  return DEPENDENCY_FILES.has(path.split("/").pop()!.toLowerCase()) || /\.csproj$/i.test(path);
}

export function isMigrationPath(path: string): boolean {
  return MIGRATION_PATH.test(path);
}

function list(paths: string[], max = 3): string {
  const shown = paths.slice(0, max).join(", ");
  return paths.length > max ? `${shown} and ${paths.length - max} more` : shown;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Warnings for claims the evidence contradicts. Empty when the report claims
 *  nothing checkable, or when the evidence is unknown. */
export function claimWarnings(claims: readonly ClaimId[], evidence: ClaimEvidence): string[] {
  const warnings: string[] = [];
  const set = new Set(claims);
  const checks = evidence.checks ?? null;
  const files = evidence.files ?? null;

  if (set.has("tests") && checks) {
    if (checks.failed > 0) {
      const names = (evidence.failed_checks ?? []).map((c) => c.name).filter(Boolean);
      warnings.push(
        `the report says tests pass, but ${plural(checks.failed, "check")} fail${names.length ? ` (${list(names, 3)})` : ""}`,
      );
    } else if (checks.pending) {
      warnings.push("the report says tests pass, but the PR checks are still running");
    } else if (checks.total === 0) {
      warnings.push("the report says tests pass, but the PR has no checks configured");
    }
  }

  if (set.has("docs-only") && files) {
    const others = files.filter((path) => !isDocPath(path));
    if (others.length > 0) {
      warnings.push(`the report says docs only, but the PR changes ${plural(others.length, "non-doc file")} (${list(others)})`);
    }
  }

  if (set.has("no-new-deps") && files) {
    const deps = files.filter(isDependencyPath);
    if (deps.length > 0) {
      warnings.push(`the report says no new dependencies, but the PR changes ${list(deps)}`);
    }
  }

  if (set.has("no-migrations") && files) {
    const migrations = files.filter(isMigrationPath);
    if (migrations.length > 0) {
      warnings.push(`the report says no migrations, but the PR changes ${list(migrations)}`);
    }
  }

  return warnings;
}

/** One call for the common case: read a report and check it against evidence. */
export function checkDoneReportClaims(report: string, evidence: ClaimEvidence): string[] {
  return claimWarnings(claimsInReport(report), evidence);
}
