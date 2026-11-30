// Observe-only signal for a named CI check that keeps failing as a PR moves
// through distinct head commits. Corral polls PRs repeatedly, so the same head
// must count once; a successful rerun ends the episode. Nothing here changes
// readiness, retries, or what the agent is told (ADR 0019 and ADR 0016).

export type CheckResult = "pass" | "failure" | "pending" | "ambiguous";

export interface PrObservedCheck {
  /** Provider check id when available, otherwise a lowercase name key. */
  key: string;
  name: string;
  state: CheckResult;
  url?: string;
}

export interface PrHeadChecks {
  sha: string;
  checks: PrObservedCheck[];
}

export interface PrCheckRecurrence {
  /** Stable across an episode even when more failing heads are observed. */
  episode: string;
  key: string;
  name: string;
  shas: string[];
  urls: string[];
}

export const CI_RECURRENCE_THRESHOLD = 3;

/** Enough room to see a run across several pushes without growing pr_meta forever. */
const MAX_HEADS = 10;
const MAX_CHECKS_PER_HEAD = 30;

export interface RecurrencePrInput {
  head_sha?: string | null;
  provider?: "github" | "gitlab";
  head_checks?: PrObservedCheck[];
  failed_checks?: { name: string; conclusion: string; url?: string | null }[];
}

function nameKey(name: string): string {
  return `name:${(name.trim() || "check").toLowerCase()}`;
}

/** Fold this poll into the history. Repeated polls and reruns of one head
 *  replace that head instead of adding another observation. */
export function observeHead(history: PrHeadChecks[], pr: RecurrencePrInput): PrHeadChecks[] {
  const sha = pr.head_sha?.trim();
  if (!sha || pr.provider === "gitlab") return history;
  // Older callers and injected finders may supply only failing checks.
  const raw = pr.head_checks ?? (pr.failed_checks ?? []).map((c) => ({
    key: nameKey(c.name),
    name: c.name,
    state: "failure" as const,
    url: c.url ?? undefined,
  }));
  const byKey = new Map<string, PrObservedCheck>();
  for (const check of raw.slice(0, MAX_CHECKS_PER_HEAD)) {
    const name = check.name.trim().slice(0, 200) || "check";
    const key = check.key.trim() || nameKey(name);
    const url = check.url?.trim() || undefined;
    const prior = byKey.get(key);
    if (!prior) {
      byKey.set(key, { key, name, state: check.state, ...(url ? { url } : {}) });
    } else if (prior.state !== check.state) {
      // Two results for one identity on the same head are not conclusive.
      byKey.set(key, { ...prior, state: "ambiguous" });
    } else if (!prior.url && url) {
      byKey.set(key, { ...prior, url });
    }
  }
  const index = history.findIndex((h) => h.sha === sha);
  const kept = index >= 0 ? history.slice(0, index) : history;
  const next = [...kept.slice(-(MAX_HEADS - 1)), { sha, checks: [...byKey.values()] }];
  return next;
}

/** Find the trailing run of conclusive failures for one check. A missing,
 *  pending or ambiguous result on a head breaks the run. */
export function findRecurrence(history: PrHeadChecks[], active: PrCheckRecurrence | null = null): PrCheckRecurrence | null {
  const last = history[history.length - 1];
  if (!last) return null;
  if (last.checks.length > 0 && last.checks.every((c) => c.state === "pass")) return null;
  const passKeys = new Set(last.checks.filter((c) => c.state === "pass").map((c) => c.key));

  let best: PrCheckRecurrence | null = null;
  for (const check of last.checks) {
    if (check.state !== "failure") continue;
    const shas: string[] = [];
    const urls: string[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const observed = history[i].checks.find((c) => c.key === check.key);
      if (!observed || observed.state !== "failure") break;
      shas.unshift(history[i].sha);
      urls.unshift(observed.url ?? "");
      if (shas.length >= MAX_HEADS) break;
    }
    if (shas.length < CI_RECURRENCE_THRESHOLD) continue;
    // A longer run of the same episode keeps its original id: the alert is
    // logged once, but the readout grows with the evidence.
    const episode = active?.key === check.key && active.shas.some((sha) => shas.includes(sha)) && active.episode
      ? active.episode
      : `${check.key}|${shas[0]}`;
    const candidate: PrCheckRecurrence = { episode, key: check.key, name: check.name, shas, urls };
    if (!best || shas.length > best.shas.length || (shas.length === best.shas.length && episode < best.episode)) {
      best = candidate;
    }
  }
  if (best) return best;
  // Pending or missing results cannot establish a new run, but they are not a
  // confirmed pass either: keep the evidence already shown until a pass lands.
  return active && !passKeys.has(active.key) ? active : null;
}

/** Markdown link destination from platform data: no whitespace or characters
 *  that would break a link in the rendered inbox item. */
export function safeRunUrl(url: string | null | undefined): string | null {
  const value = url?.trim();
  if (!value || !/^https?:\/\//i.test(value)) return null;
  const clean = value
    .replace(/[\s<>|]/g, "")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
  return /^https?:\/\/\S+$/i.test(clean) ? clean : null;
}

/** Readout for the PR item: named check, distinct heads, and the run links
 *  the provider exposed for those heads. */
export function formatCheckRecurrence(rec: PrCheckRecurrence): string {
  const heads = rec.shas.map((sha, i) => {
    const short = sha.slice(0, 7);
    const url = safeRunUrl(rec.urls[i]);
    return url ? `[${short}](${url})` : `\`${short}\``;
  });
  return `${rec.name} failed on ${rec.shas.length} consecutive heads: ${heads.join(", ")}`;
}
