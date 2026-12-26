// Observe-only Agreement -> Diff -> Proof lineage helpers (ADR 0019 & ADR 0042).
// Computes canonical SHA-256 digests of active Agreements and PlanRevisions,
// normalizes model families, merges lineage into `tasks.pr_meta`, and summarizes
// alignment, drift, same-family review, and stale-head proof for PR cards.

import { createHash } from "node:crypto";
import type { PlanRevision, PrBuildLineage, PrLineageSummary, TaskAgreement } from "./types.ts";

/** Recursive deterministic JSON serializer: sorts object keys, omits `undefined`
 *  properties, and preserves array order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(",")}}`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Canonical SHA-256 digest of a TaskAgreement's substantive fields. */
export function agreementDigest(
  agreement: Pick<TaskAgreement, "headline" | "decisions" | "out_of_scope" | "risks">,
): string {
  const payload = {
    headline: (agreement.headline ?? "").trim(),
    decisions: (agreement.decisions ?? []).map((d) => ({
      domain: (d.domain ?? "").trim(),
      summary: (d.summary ?? "").trim(),
      decided_by: d.decided_by,
    })),
    out_of_scope: (agreement.out_of_scope ?? "").trim(),
    risks: (agreement.risks ?? "").trim(),
  };
  return sha256Hex(canonicalJson(payload));
}

/** Canonical SHA-256 digest of a PlanRevision's substantive fields. */
export function planRevisionDigest(
  plan: Pick<PlanRevision, "title" | "human_plan" | "agent_plan" | "contract" | "subtasks">,
): string {
  const payload = {
    title: (plan.title ?? "").trim(),
    human_plan: (plan.human_plan ?? "").trim(),
    agent_plan: (plan.agent_plan ?? []).map((s) => ({
      step: (s.step ?? "").trim(),
      verify: (s.verify ?? "").trim(),
    })),
    contract: (plan.contract ?? "").trim(),
    subtasks: (plan.subtasks ?? []).map((st) => ({
      repo: (st.repo ?? "").trim(),
      title: (st.title ?? "").trim(),
      prompt: (st.prompt ?? "").trim(),
    })),
  };
  return sha256Hex(canonicalJson(payload));
}

function matchFamily(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (/claude|anthropic|sonnet|opus|haiku/.test(s)) return "claude";
  if (/codex|openai|\bgpt\b|gpt-|o1\b|o3\b|o4\b|chatgpt/.test(s)) return "openai";
  if (/gemini|google|antigravity/.test(s)) return "gemini";
  if (/deepseek/.test(s)) return "deepseek";
  if (/qwen/.test(s)) return "qwen";
  if (/llama|meta/.test(s)) return "llama";
  if (/mistral|codestral|devstral/.test(s)) return "mistral";
  if (/grok|\bxai\b/.test(s)) return "xai";
  return null;
}

/** Normalize a model identifier and/or harness name into a canonical model family. */
export function normalizeModelFamily(model?: string | null, harness?: string | null): string | null {
  const m = (model ?? "").trim();
  if (m) {
    const matched = matchFamily(m);
    if (matched) return matched;
    const stripped = m.split(/[/:]/).pop() ?? m;
    const token = stripped.toLowerCase().match(/[a-z0-9]+/)?.[0];
    if (token) return token;
  }
  const h = (harness ?? "").trim();
  if (h) {
    const matched = matchFamily(h);
    if (matched) return matched;
    return h.toLowerCase();
  }
  return null;
}

/** Return the short 7-char prefix of a commit SHA, or null when blank. */
export function shortSha(sha: string | null | undefined): string | null {
  const trimmed = (sha ?? "").trim();
  return trimmed ? trimmed.slice(0, 7) : null;
}

/** Compare two commit SHAs case-insensitively, allowing prefix matches when both are >= 7 chars. */
export function shasMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const sa = (a ?? "").trim().toLowerCase();
  const sb = (b ?? "").trim().toLowerCase();
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  if (sa.length >= 7 && sb.length >= 7) {
    return sa.startsWith(sb) || sb.startsWith(sa);
  }
  return false;
}

/** Build the build-time lineage snapshot for `tasks.pr_meta.lineage`. */
export function buildBuildLineage(opts: {
  agreement?: TaskAgreement | null;
  plan?: PlanRevision | null;
  model?: string | null;
  harness?: string | null;
  now?: number;
}): PrBuildLineage {
  const lineage: PrBuildLineage = {
    agreement_id: opts.agreement?.id ?? null,
    agreement_version: opts.agreement?.version ?? null,
    agreement_sha256: opts.agreement ? agreementDigest(opts.agreement) : null,
    plan_revision_id: opts.plan?.id ?? null,
    plan_version: opts.plan?.version ?? null,
    plan_sha256: opts.plan ? planRevisionDigest(opts.plan) : null,
    builder_family: normalizeModelFamily(opts.model, opts.harness),
    dispatched_ms: opts.now ?? Date.now(),
  };
  return lineage;
}

const BUILD_SNAPSHOT_KEYS: (keyof PrBuildLineage)[] = [
  "agreement_id",
  "agreement_version",
  "agreement_sha256",
  "plan_revision_id",
  "plan_version",
  "plan_sha256",
  "builder_family",
  "dispatched_ms",
];

/** Merge a lineage patch into a serialized `tasks.pr_meta` JSON string while
 *  preserving all existing `pr_meta` keys. */
export function mergePrMetaLineage(
  rawPrMeta: string | null,
  patch: Partial<PrBuildLineage>,
  opts: { resetBuildSnapshot?: boolean } = {},
): string {
  let meta: Record<string, unknown> = {};
  if (rawPrMeta) {
    try {
      const parsed = JSON.parse(rawPrMeta);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      meta = {};
    }
  }

  const prevLineage: PrBuildLineage =
    meta.lineage && typeof meta.lineage === "object" && !Array.isArray(meta.lineage)
      ? { ...(meta.lineage as PrBuildLineage) }
      : {};

  if (opts.resetBuildSnapshot) {
    for (const k of BUILD_SNAPSHOT_KEYS) {
      delete prevLineage[k];
    }
  }

  const nextLineage: Record<string, unknown> = { ...prevLineage };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) {
      nextLineage[k] = v;
    }
  }

  meta.lineage = nextLineage;
  return JSON.stringify(meta);
}

function extractOutOfScopeCues(outOfScope: string | null | undefined): string[] {
  const text = (outOfScope ?? "").trim();
  if (!text) return [];
  const cues: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine.trim().replace(/^[-*•]\s+|^\d+[.)]\s+/, "").trim();
    if (!cleaned) continue;
    cues.push(cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned);
    if (cues.length >= 3) break;
  }
  return cues;
}

function extractVerifyCues(plan: PlanRevision | null | undefined): string[] {
  if (!plan?.agent_plan?.length) return [];
  const cues: string[] = [];
  for (const step of plan.agent_plan) {
    const verify = (step.verify ?? "").trim();
    if (!verify) continue;
    cues.push(verify.length > 120 ? `${verify.slice(0, 117)}...` : verify);
    if (cues.length >= 3) break;
  }
  return cues;
}

/** Summarize Agreement -> Diff -> Proof alignment, drift, and verification cues.
 *  Returns null for tasks that have no agreement, plan, lineage, or cues. */
export function buildLineageSummary(opts: {
  lineage?: PrBuildLineage | null;
  agreement?: TaskAgreement | null;
  plan?: PlanRevision | null;
  headSha?: string | null;
}): PrLineageSummary | null {
  const lineage = opts.lineage ?? null;
  const agreement = opts.agreement ?? null;
  const plan = opts.plan ?? null;
  const headSha = opts.headSha ?? null;

  let agreementVersion: number | null = null;
  let agreementAligned: boolean | null = null;
  let agreementDrifted = false;
  let agreementDriftReason: string | null = null;

  if (agreement && lineage?.agreement_sha256) {
    agreementVersion = agreement.version;
    const digestMatches = agreementDigest(agreement) === lineage.agreement_sha256;
    const idMatches = !lineage.agreement_id || lineage.agreement_id === agreement.id;
    if (digestMatches && idMatches) {
      agreementAligned = true;
    } else {
      agreementAligned = false;
      agreementDrifted = true;
      if (lineage.agreement_version != null && lineage.agreement_version !== agreement.version) {
        agreementDriftReason = `Agreement changed since dispatch (v${lineage.agreement_version} -> v${agreement.version})`;
      } else {
        agreementDriftReason = `Agreement v${agreement.version} modified since dispatch`;
      }
    }
  } else if (agreement) {
    agreementVersion = agreement.version;
    if (lineage?.dispatched_ms) {
      agreementAligned = false;
      agreementDrifted = true;
      agreementDriftReason = `Agreement v${agreement.version} added after build dispatch`;
    } else {
      agreementAligned = null;
    }
  } else if (lineage?.agreement_sha256) {
    agreementVersion = lineage.agreement_version ?? null;
    agreementAligned = true;
  }

  let planVersion: number | null = null;
  let planAligned: boolean | null = null;
  let planDrifted = false;
  let planDriftReason: string | null = null;

  if (plan && lineage?.plan_sha256) {
    planVersion = plan.version;
    const digestMatches = planRevisionDigest(plan) === lineage.plan_sha256;
    const idMatches = !lineage.plan_revision_id || lineage.plan_revision_id === plan.id;
    if (digestMatches && idMatches) {
      planAligned = true;
    } else {
      planAligned = false;
      planDrifted = true;
      if (lineage.plan_version != null && lineage.plan_version !== plan.version) {
        planDriftReason = `Plan changed since dispatch (v${lineage.plan_version} -> v${plan.version})`;
      } else {
        planDriftReason = `Plan v${plan.version} modified since dispatch`;
      }
    }
  } else if (plan) {
    planVersion = plan.version;
    if (lineage?.dispatched_ms) {
      planAligned = false;
      planDrifted = true;
      planDriftReason = `Plan v${plan.version} added after build dispatch`;
    } else {
      planAligned = null;
    }
  } else if (lineage?.plan_sha256) {
    planVersion = lineage.plan_version ?? null;
    planAligned = true;
  }

  const builderFamily = lineage?.builder_family ?? null;
  const reviewerFamily = lineage?.reviewer_family ?? null;
  const reviewedHeadSha = lineage?.reviewed_head_sha ?? null;

  const sameFamilyReview = Boolean(builderFamily && reviewerFamily && builderFamily === reviewerFamily);
  const staleReviewHead = Boolean(reviewedHeadSha && headSha && !shasMatch(reviewedHeadSha, headSha));

  const outOfScopeCues = extractOutOfScopeCues(agreement?.out_of_scope);
  const verifyCues = extractVerifyCues(plan);

  const hasAnySignal =
    agreementVersion !== null ||
    planVersion !== null ||
    builderFamily !== null ||
    reviewerFamily !== null ||
    reviewedHeadSha !== null ||
    outOfScopeCues.length > 0 ||
    verifyCues.length > 0;

  if (!hasAnySignal) return null;

  return {
    agreement_version: agreementVersion,
    agreement_aligned: agreementAligned,
    agreement_drifted: agreementDrifted,
    agreement_drift_reason: agreementDriftReason,
    plan_version: planVersion,
    plan_aligned: planAligned,
    plan_drifted: planDrifted,
    plan_drift_reason: planDriftReason,
    builder_family: builderFamily,
    reviewer_family: reviewerFamily,
    reviewed_head_sha: reviewedHeadSha,
    same_family_review: sameFamilyReview,
    stale_review_head: staleReviewHead,
    out_of_scope_cues: outOfScopeCues,
    verify_cues: verifyCues,
  };
}
