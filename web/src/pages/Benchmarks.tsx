// Benchmarks page (#/benchmarks): curate replay suites from completed Corral
// tasks, configure a blind multi-judge ensemble, run candidate confs (Favorites
// or ad-hoc), and compare results in a responsive leaderboard matrix.

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { api } from "../api";
import type {
  BenchmarkAttempt,
  BenchmarkCandidateConf,
  BenchmarkJudgeConf,
  BenchmarkJudgment,
  BenchmarkLeaderboard,
  BenchmarkRepoSetting,
  BenchmarkRun,
  BenchmarkSuite,
  BenchmarkTask,
  Favorite,
  Repo,
} from "../types";
import { Callout, MetricChip, Spinner } from "../ui";
import type { MetricTone } from "../ui";
import { errText, formatTs } from "../util";
import type { ModelOption } from "../task-page";
import { ModelSettings } from "./Tasks";

type BenchTab = "leaderboard" | "runs" | "suites" | "judges";

const BENCH_TABS: { key: BenchTab; label: string }[] = [
  { key: "leaderboard", label: "Leaderboard" },
  { key: "runs", label: "Runs" },
  { key: "suites", label: "Suites & Tasks" },
  { key: "judges", label: "Judge Panel" },
];

let lastCopyAnnouncement = "";

function formatDuration(ms: number | null): string {
  if (ms == null) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
}

function formatCost(usd: number | null): string {
  if (usd == null) return "—";
  return `$${usd.toFixed(3)}`;
}

/** Harness → model → reasoning selectors, same controls as task dispatch.
 *  Changing harness resets model and reasoning, since catalogs differ. */
function ConfFields({
  catalog,
  harnesses,
  harness,
  model,
  reasoning,
  onChange,
}: {
  catalog: Record<string, ModelOption[]>;
  harnesses: string[];
  harness: string;
  model: string;
  reasoning: string;
  onChange: (next: { harness: string; model: string; reasoning: string }) => void;
}) {
  const id = useId();
  return (
    <div className="bench-conf-row">
      <label className="field" htmlFor={`${id}-harness`}>
        <span>Harness</span>
        <select
          id={`${id}-harness`}
          value={harness}
          onChange={(e) => onChange({ harness: e.target.value, model: "", reasoning: "" })}
        >
          {harnesses.length === 0 ? <option value="">No configured harnesses</option> : null}
          {harness && !harnesses.includes(harness) ? <option value={harness}>{harness}</option> : null}
          {harnesses.map((h) => <option key={h} value={h}>{h}</option>)}
        </select>
      </label>
      <ModelSettings
        models={catalog[harness] ?? []}
        model={model}
        reasoning={reasoning}
        setModel={(next) => onChange({ harness, model: next, reasoning })}
        setReasoning={(next) => onChange({ harness, model, reasoning: next })}
        fieldClass="field"
      />
    </div>
  );
}

function confSummary(c: { harness: string; model: string | null; reasoning: string | null }): string {
  return [c.harness, c.model ?? "harness default", c.reasoning ?? null].filter(Boolean).join(" · ");
}

function runStatusTone(status: string): MetricTone {
  if (status === "completed") return "ok";
  if (status === "running" || status === "judging") return "accent";
  if (status === "failed" || status === "interrupted" || status === "timeout" || status === "errored") return "danger";
  if (status === "cancelled" || status === "paused_quota") return "warn";
  return "neutral";
}

export function BenchmarksPage({ eventVersion }: { eventVersion: number }) {
  const [suites, setSuites] = useState<BenchmarkSuite[]>([]);
  const [selectedSuiteId, setSelectedSuiteId] = useState<string>("");
  const [subTab, setSubTab] = useState<BenchTab>("leaderboard");
  const [tasks, setTasks] = useState<BenchmarkTask[]>([]);
  const [runs, setRuns] = useState<BenchmarkRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [leaderboard, setLeaderboard] = useState<BenchmarkLeaderboard | null>(null);
  const [repoSettings, setRepoSettings] = useState<BenchmarkRepoSetting[]>([]);
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [catalog, setCatalog] = useState<Record<string, ModelOption[]>>({});
  const [harnesses, setHarnesses] = useState<string[]>(["claude", "codex", "opencode", "antigravity"]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // New suite modal/inline state
  const [creatingSuite, setCreatingSuite] = useState(false);
  const [newSuiteName, setNewSuiteName] = useState("");
  const [newSuiteDesc, setNewSuiteDesc] = useState("");

  // Cell drill-down dialog state
  const [drillAttemptId, setDrillAttemptId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [suiteList, repoSettingList, cfg, repoList] = await Promise.all([
        api.listBenchmarkSuites(),
        api.listBenchmarkRepoSettings(),
        api.getConfig(),
        api.listRepos(),
      ]);
      setSuites(suiteList);
      setRepoSettings(repoSettingList);
      setFavorites(cfg.favorites ?? []);
      setRepos(repoList);
      const hKeys = Object.keys(cfg.agents ?? {});
      if (hKeys.length > 0) setHarnesses(hKeys);
      // Model catalog per harness, same source as the task dispatch picker.
      // Not awaited: page must not wait on the worker backend (up to its
      // deadline) just to show suites. Falls back to configured harness
      // names with free-text model entry when the backend does not answer.
      void api.listHarnesses()
        .then((res) => {
          const names = res.harnesses.map((h) => h.harness);
          if (names.length > 0) {
            setHarnesses(names);
            setCatalog(Object.fromEntries(res.harnesses.map((h) => [h.harness, h.models ?? []])));
          }
        })
        .catch(() => {
          setCatalog((prev) => (Object.keys(prev).length > 0 ? prev : Object.fromEntries((hKeys.length > 0 ? hKeys : ["claude", "codex", "opencode", "antigravity"]).map((h) => [h, []]))));
        });
      setSelectedSuiteId((prev) => (prev && suiteList.some((s) => s.id === prev) ? prev : suiteList[0]?.id ?? ""));
      setError(null);
    } catch (err: unknown) {
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll, eventVersion]);

  const loadSuiteDetails = useCallback(async (suiteId: string, runIdFilter: string) => {
    if (!suiteId) {
      setTasks([]);
      setRuns([]);
      setLeaderboard(null);
      return;
    }
    try {
      const [taskList, runList, board] = await Promise.all([
        api.listBenchmarkTasks(suiteId),
        api.listBenchmarkRuns(suiteId),
        api.getBenchmarkLeaderboard(suiteId, runIdFilter || null),
      ]);
      setTasks(taskList);
      setRuns(runList);
      setLeaderboard(board);
    } catch (err: unknown) {
      setError(errText(err));
    }
  }, []);

  useEffect(() => {
    void loadSuiteDetails(selectedSuiteId, selectedRunId);
  }, [selectedSuiteId, selectedRunId, eventVersion, loadSuiteDetails]);

  const activeSuite = useMemo(
    () => suites.find((s) => s.id === selectedSuiteId) ?? null,
    [suites, selectedSuiteId],
  );

  const handleCreateSuite = async (ev: FormEvent) => {
    ev.preventDefault();
    const name = newSuiteName.trim();
    if (!name) return;
    try {
      const created = await api.createBenchmarkSuite({ name, description: newSuiteDesc.trim() });
      setNewSuiteName("");
      setNewSuiteDesc("");
      setCreatingSuite(false);
      await loadAll();
      setSelectedSuiteId(created.id);
      setNotice(`Suite "${created.name}" created.`);
    } catch (err: unknown) {
      setError(errText(err));
    }
  };

  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectSubTab = (key: BenchTab, index: number, focusTab = false) => {
    setSubTab(key);
    const el = tabRefs.current[index];
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (focusTab) el?.focus();
  };

  const onTabKeyDown = (index: number, ev: KeyboardEvent<HTMLButtonElement>) => {
    let next = index;
    if (ev.key === "ArrowRight") next = (index + 1) % BENCH_TABS.length;
    else if (ev.key === "ArrowLeft") next = (index - 1 + BENCH_TABS.length) % BENCH_TABS.length;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = BENCH_TABS.length - 1;
    else return;
    ev.preventDefault();
    selectSubTab(BENCH_TABS[next].key, next, true);
  };

  if (loading) {
    return (
      <div className="page benchmarks-page">
        <div className="page-scroll">
          <div className="bench-page">
            <div className="page-loading" role="status"><Spinner label="Loading benchmarks…" /></div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page benchmarks-page">
      <div className="page-scroll">
        <section className="bench-page">
          <div className="page-toolbar bench-toolbar-top">
            <div className="bench-title-group">
              <h1 className="page-title">Benchmarks</h1>
              <p className="muted bench-subtitle">Replay completed Corral tasks across models and harnesses with deterministic checks and a blind multi-judge ensemble.</p>
            </div>
            <div className="toolbar-actions bench-suite-bar">
              {suites.length > 0 ? (
                <label className="field-inline">
                  <span>Suite</span>
                  <select
                    value={selectedSuiteId}
                    onChange={(e) => { setSelectedSuiteId(e.target.value); setSelectedRunId(""); }}
                  >
                    {suites.map((s) => (
                      <option key={s.id} value={s.id}>{s.name} ({s.task_count ?? 0} tasks)</option>
                    ))}
                  </select>
                </label>
              ) : null}
              <button type="button" className="btn" onClick={() => setCreatingSuite((v) => !v)}>
                {creatingSuite ? "Cancel" : "+ New suite"}
              </button>
            </div>
          </div>

          {error ? <div className="inline-error" role="alert">{error}</div> : null}
          {notice ? (
            <Callout tone="insight" role="status" actions={<button type="button" className="btn" onClick={() => setNotice(null)}>Dismiss</button>}>
              <p>{notice}</p>
            </Callout>
          ) : null}

          {activeSuite ? (
            <div className="metric-row bench-stats" aria-label="Suite summary">
              <MetricChip label="Tasks" value={tasks.length} />
              <MetricChip
                label="Judges"
                value={activeSuite.judges.length}
                tone={activeSuite.judges.length >= 2 ? "ok" : "warn"}
              />
              <MetricChip label="Runs" value={runs.length} />
              <MetricChip
                label="Latest run"
                value={runs[0]?.status ?? "—"}
                tone={runs[0] ? runStatusTone(runs[0].status) : "neutral"}
              />
              <MetricChip label="Repeats / task" value={activeSuite.runs_per_task || 1} />
            </div>
          ) : null}

          {creatingSuite ? (
            <form className="panel-form bench-new-suite" onSubmit={handleCreateSuite}>
              <h2 className="panel-title">New benchmark suite</h2>
              <div className="bench-form-grid">
                <label className="field">
                  <span>Suite name</span>
                  <input value={newSuiteName} onChange={(e) => setNewSuiteName(e.target.value)} placeholder="e.g. Core Corral (12 tasks)" required />
                </label>
                <label className="field">
                  <span>Description</span>
                  <input value={newSuiteDesc} onChange={(e) => setNewSuiteDesc(e.target.value)} placeholder="Optional scope or purpose" />
                </label>
              </div>
              <div className="form-foot">
                <button type="submit" className="btn btn-primary">Create suite</button>
              </div>
            </form>
          ) : null}

          {!activeSuite ? (
            <div className="panel-form bench-empty">
              <p>No benchmark suites yet. Create a suite above or pin any completed <code>code</code> task from <strong>Tasks</strong>.</p>
            </div>
          ) : (
            <>
              <div className="bench-tablist" role="tablist" aria-label="Benchmark sections">
                {BENCH_TABS.map((t, i) => {
                  const selected = subTab === t.key;
                  return (
                    <button
                      key={t.key}
                      ref={(el) => { tabRefs.current[i] = el; }}
                      type="button"
                      role="tab"
                      id={`bench-tab-${t.key}`}
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      className="bench-tab"
                      onClick={() => selectSubTab(t.key, i)}
                      onKeyDown={(e) => onTabKeyDown(i, e)}
                    >
                      {t.label}
                      {t.key === "runs" && runs.length > 0 ? <span className="bench-tab-count">{runs.length}</span> : null}
                      {t.key === "suites" ? <span className="bench-tab-count">{tasks.length}</span> : null}
                      {t.key === "judges" ? <span className="bench-tab-count">{activeSuite.judges.length}</span> : null}
                    </button>
                  );
                })}
              </div>

              <div
                role="tabpanel"
                aria-labelledby={`bench-tab-${subTab}`}
                className="bench-tabpanel"
              >
                {subTab === "leaderboard" ? (
                  <LeaderboardPanel
                    suite={activeSuite}
                    runs={runs}
                    selectedRunId={selectedRunId}
                    onSelectRun={setSelectedRunId}
                    leaderboard={leaderboard}
                    onInspectAttempt={setDrillAttemptId}
                  />
                ) : null}

                {subTab === "runs" ? (
                  <RunsPanel
                    suite={activeSuite}
                    tasks={tasks}
                    runs={runs}
                    favorites={favorites}
                    harnesses={harnesses}
                    catalog={catalog}
                    onRefresh={() => void loadSuiteDetails(activeSuite.id, selectedRunId)}
                    onNotify={setNotice}
                    onError={setError}
                    onInspectAttempt={setDrillAttemptId}
                  />
                ) : null}

                {subTab === "suites" ? (
                  <SuitesTasksPanel
                    suite={activeSuite}
                    tasks={tasks}
                    repos={repos}
                    repoSettings={repoSettings}
                    onRefresh={async () => {
                      await loadAll();
                      await loadSuiteDetails(activeSuite.id, selectedRunId);
                    }}
                    onNotify={setNotice}
                    onError={setError}
                  />
                ) : null}

                {subTab === "judges" ? (
                  <JudgePanelView
                    suite={activeSuite}
                    favorites={favorites}
                    harnesses={harnesses}
                    catalog={catalog}
                    onSaved={async () => {
                      await loadAll();
                      setNotice("Judge panel saved.");
                    }}
                    onError={setError}
                  />
                ) : null}
              </div>
            </>
          )}

          {drillAttemptId ? (
            <AttemptDetailDialog
              attemptId={drillAttemptId}
              runs={runs}
              tasks={tasks}
              onClose={() => setDrillAttemptId(null)}
              onRejudged={() => void loadSuiteDetails(selectedSuiteId, selectedRunId)}
            />
          ) : null}
        </section>
      </div>
    </div>
  );
}

function LeaderboardPanel({
  suite,
  runs,
  selectedRunId,
  onSelectRun,
  leaderboard,
  onInspectAttempt,
}: {
  suite: BenchmarkSuite;
  runs: BenchmarkRun[];
  selectedRunId: string;
  onSelectRun: (runId: string) => void;
  leaderboard: BenchmarkLeaderboard | null;
  onInspectAttempt: (attemptId: string) => void;
}) {
  const captionId = useId();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [liveText, setLiveText] = useState("");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const copyMarkdown = async () => {
    if (!leaderboard?.markdown) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    let ok = false;
    try {
      await navigator.clipboard.writeText(leaderboard.markdown);
      ok = true;
    } catch {
      ok = false;
    }
    setCopyState(ok ? "copied" : "failed");
    let msg = ok ? "Copied" : "Copy failed";
    if (msg === lastCopyAnnouncement) msg += "\u00A0";
    lastCopyAnnouncement = msg;
    setLiveText(msg);
    timerRef.current = setTimeout(() => {
      setCopyState("idle");
      setLiveText("");
    }, 2000);
  };

  return (
    <div className="bench-section">
      <div className="bench-toolbar">
        <label className="field-inline">
          <span>Scope</span>
          <select value={selectedRunId} onChange={(e) => onSelectRun(e.target.value)}>
            <option value="">Latest per conf &amp; task</option>
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                Run {formatTs(r.created_ms)} ({r.status})
              </option>
            ))}
          </select>
        </label>
        <span className="bench-copy-wrap">
          <button
            type="button"
            className="btn"
            data-copied={copyState === "copied" ? "" : undefined}
            data-failed={copyState === "failed" ? "" : undefined}
            onClick={() => void copyMarkdown()}
            disabled={!leaderboard || leaderboard.rows.length === 0}
          >
            {copyState === "copied" ? "Copied ✓" : copyState === "failed" ? "Copy failed" : "Copy Markdown table"}
          </button>
          <span className="sr-only" role="status">{liveText}</span>
        </span>
      </div>

      {!leaderboard || leaderboard.rows.length === 0 ? (
        <div className="panel-form bench-empty">
          <p>No benchmark results for <strong>{suite.name}</strong> yet. Start a run in the <strong>Runs</strong> tab.</p>
        </div>
      ) : (
        <div tabIndex={0} role="region" aria-labelledby={captionId} className="bench-table-wrap">
          <table
            className="bench-table"
            style={{
              ["--label-1" as string]: '"Candidate"',
              ["--label-2" as string]: '"Composite"',
              ["--label-3" as string]: '"Pass Rate"',
              ["--label-4" as string]: '"Raw Judge"',
              ["--label-5" as string]: '"Avg Time"',
              ["--label-6" as string]: '"Total Cost"',
            }}
          >
            <caption id={captionId} className="sr-only">Benchmark leaderboard for {suite.name}</caption>
            <thead>
              <tr>
                <th><span className="sr-only">Rank</span></th>
                <th>Candidate Conf</th>
                <th>Composite</th>
                <th>Pass Rate</th>
                <th>Raw Judge</th>
                <th>Avg Time</th>
                <th>Cost</th>
                {leaderboard.tasks.map((t) => (
                  <th key={t.id} title={t.title}>{t.title}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {leaderboard.rows.map((row, rowIdx) => (
                <tr key={row.candidate_key}>
                  <td className="bench-rank" data-label="Rank">{rowIdx + 1}</td>
                  <th>
                    <div className="bench-cand-name">{row.candidate_label}</div>
                    <div className="muted mono bench-cand-meta">
                      {row.candidate.harness}
                      {row.candidate.model ? ` · ${row.candidate.model}` : ""}
                      {row.candidate.reasoning ? ` (${row.candidate.reasoning})` : ""}
                    </div>
                  </th>
                  <td data-label="Composite" className={`bench-score-${row.avg_composite == null ? "none" : row.avg_composite >= 85 ? "high" : row.avg_composite >= 70 ? "mid" : "low"}`}>
                    <span className="bench-score-pill">{row.avg_composite != null ? row.avg_composite.toFixed(1) : "—"}</span>
                    {row.avg_composite != null ? (
                      <span className="bench-score-bar" aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(100, row.avg_composite))}%` }} /></span>
                    ) : null}
                  </td>
                  <td data-label="Pass Rate">{row.pass_rate != null ? `${row.pass_rate.toFixed(0)}%` : "—"}</td>
                  <td data-label="Raw Judge">{row.avg_raw_judge != null ? row.avg_raw_judge.toFixed(1) : "—"}</td>
                  <td data-label="Avg Time">{formatDuration(row.avg_duration_ms)}</td>
                  <td data-label="Cost">{formatCost(row.total_cost_usd)}</td>
                  {leaderboard.tasks.map((t) => {
                    const cell = row.cells[t.id];
                    if (!cell) return <td key={t.id} data-label={t.title}><span className="muted">—</span></td>;
                    return (
                      <td key={t.id} data-label={t.title}>
                        <button
                          type="button"
                          className="bench-cell-btn"
                          onClick={() => cell.attempt_ids[0] && onInspectAttempt(cell.attempt_ids[0])}
                          title="Inspect diff, check output, and judge rationales"
                        >
                          <span className="bench-cell-score">
                            {cell.mean_composite != null ? cell.mean_composite.toFixed(1) : "—"}
                            {cell.spread_composite != null ? <small className="muted"> ±{cell.spread_composite.toFixed(1)}</small> : null}
                          </span>
                          <span className="bench-cell-badges">
                            {cell.check_status !== "none" ? (
                              <span className={`badge ${cell.check_status === "pass" ? "bench-badge-pass" : cell.check_status === "fail" ? "bench-badge-fail" : "badge-mute"}`}>
                                Checks: {cell.check_status.toUpperCase()}
                              </span>
                            ) : null}
                            {cell.disagreement ? (
                              <span className="badge bench-badge-warn" title="Judge spread > 20 pts">Disagreement</span>
                            ) : null}
                            {cell.judge_warning ? (
                              <span className="badge bench-badge-warn" title="At least one judge errored">Judge warn</span>
                            ) : null}
                          </span>
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function RunsPanel({
  suite,
  tasks,
  runs,
  favorites,
  harnesses,
  catalog,
  onRefresh,
  onNotify,
  onError,
  onInspectAttempt,
}: {
  suite: BenchmarkSuite;
  tasks: BenchmarkTask[];
  runs: BenchmarkRun[];
  favorites: Favorite[];
  harnesses: string[];
  catalog: Record<string, ModelOption[]>;
  onRefresh: () => void;
  onNotify: (msg: string) => void;
  onError: (msg: string) => void;
  onInspectAttempt: (attemptId: string) => void;
}) {
  const [selectedFavorites, setSelectedFavorites] = useState<string[]>(() =>
    favorites.slice(0, 2).map((f) => f.name),
  );
  const [adHocCandidates, setAdHocCandidates] = useState<BenchmarkCandidateConf[]>([]);
  const [adHocHarness, setAdHocHarness] = useState(harnesses[0] ?? "claude");
  const [adHocModel, setAdHocModel] = useState("");
  const [adHocReasoning, setAdHocReasoning] = useState("");
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [runsPerTask, setRunsPerTask] = useState(suite.runs_per_task || 1);
  const [timeoutMin, setTimeoutMin] = useState(Math.round((suite.default_timeout_ms || 900_000) / 60_000));
  const [concurrency, setConcurrency] = useState(suite.default_concurrency || 2);
  const [includeReviewer, setIncludeReviewer] = useState(false);
  const [pauseOnQuota, setPauseOnQuota] = useState(true);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (harnesses.length > 0 && !harnesses.includes(adHocHarness)) setAdHocHarness(harnesses[0]);
  }, [harnesses, adHocHarness]);

  const toggleFav = (name: string) => {
    setSelectedFavorites((prev) =>
      prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name],
    );
  };

  const addAdHoc = () => {
    const label = [adHocHarness, adHocModel.trim() || "default", adHocReasoning.trim()].filter(Boolean).join(" / ");
    const key = `adhoc:${adHocHarness}:${adHocModel.trim()}:${adHocReasoning.trim()}`;
    if (adHocCandidates.some((c) => c.key === key)) return;
    setAdHocCandidates((prev) => [
      ...prev,
      {
        key,
        label,
        harness: adHocHarness,
        model: adHocModel.trim() || null,
        reasoning: adHocReasoning.trim() || null,
      },
    ]);
    setAdHocModel("");
    setAdHocReasoning("");
  };

  const startRun = async (ev: FormEvent) => {
    ev.preventDefault();
    const candidates: BenchmarkCandidateConf[] = [
      ...selectedFavorites.flatMap((name) => {
        const fav = favorites.find((f) => f.name === name);
        if (!fav) return [];
        return [{
          key: `fav:${fav.name}`,
          label: fav.name,
          favorite: fav.name,
          harness: fav.harness,
          agent: fav.agent || null,
          model: fav.model || null,
          reasoning: fav.reasoning || null,
          review: fav.review || null,
        }];
      }),
      ...adHocCandidates,
    ];
    if (candidates.length === 0) {
      onError("Pick at least one Favorite or ad-hoc candidate configuration.");
      return;
    }
    setStarting(true);
    try {
      await api.startBenchmarkRun({
        suite_id: suite.id,
        candidates,
        task_ids: selectedTaskIds.length > 0 ? selectedTaskIds : undefined,
        runs_per_task: runsPerTask,
        timeout_ms: Math.max(1, timeoutMin) * 60_000,
        concurrency,
        include_reviewer: includeReviewer,
        pause_on_quota: pauseOnQuota,
      });
      onNotify("Benchmark run started.");
      onRefresh();
    } catch (err: unknown) {
      onError(errText(err));
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="bench-section">
      <form className="panel-form bench-run-form" onSubmit={startRun}>
        <h2 className="panel-title">Start benchmark run</h2>
        {suite.judges.length === 0 ? (
          <Callout tone="warn" role="status">
            <p>No judges configured on this suite yet. Configure 2–3 judges in the <strong>Judge Panel</strong> tab so non-empty diffs are scored.</p>
          </Callout>
        ) : null}

        <div className="bench-form-block">
          <strong>Saved Favorites</strong>
          <div className="bench-check-grid">
            {favorites.length === 0 ? <span className="muted">No favorites configured in Settings.</span> : null}
            {favorites.map((fav) => (
              <label key={fav.name} className="bench-checkbox">
                <input
                  type="checkbox"
                  checked={selectedFavorites.includes(fav.name)}
                  onChange={() => toggleFav(fav.name)}
                />
                <span>{fav.name}</span>
                <small className="muted mono">{fav.harness}{fav.model ? ` · ${fav.model}` : ""}</small>
              </label>
            ))}
          </div>
        </div>

        <div className="bench-form-block">
          <strong>Ad-hoc candidate conf</strong>
          <ConfFields
            catalog={catalog}
            harnesses={harnesses}
            harness={adHocHarness}
            model={adHocModel}
            reasoning={adHocReasoning}
            onChange={({ harness: h, model: m, reasoning: r }) => { setAdHocHarness(h); setAdHocModel(m); setAdHocReasoning(r); }}
          />
          <div>
            <button type="button" className="btn" onClick={addAdHoc} disabled={!adHocHarness}>Add conf</button>
          </div>
          {adHocCandidates.length > 0 ? (
            <div className="bench-chip-list">
              {adHocCandidates.map((c) => (
                <span key={c.key} className="badge">
                  {c.label}
                  <button
                    type="button"
                    className="bench-chip-remove"
                    aria-label={`Remove ${c.label}`}
                    onClick={() => setAdHocCandidates((prev) => prev.filter((x) => x.key !== c.key))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="bench-form-block">
          <strong>Tasks ({selectedTaskIds.length === 0 ? `All ${tasks.length}` : `${selectedTaskIds.length} selected`})</strong>
          <div className="bench-check-grid">
            {tasks.map((t) => (
              <label key={t.id} className="bench-checkbox">
                <input
                  type="checkbox"
                  checked={selectedTaskIds.includes(t.id)}
                  onChange={() => setSelectedTaskIds((prev) => prev.includes(t.id) ? prev.filter((x) => x !== t.id) : [...prev, t.id])}
                />
                <span>{t.title}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="bench-form-grid">
          <label className="field">
            <span>Repeats per task</span>
            <input type="number" min={1} max={10} value={runsPerTask} onChange={(e) => setRunsPerTask(Number(e.target.value) || 1)} />
          </label>
          <label className="field">
            <span>Timeout (minutes)</span>
            <input type="number" min={1} max={120} value={timeoutMin} onChange={(e) => setTimeoutMin(Number(e.target.value) || 15)} />
          </label>
          <label className="field">
            <span>Concurrency</span>
            <input type="number" min={1} max={4} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value) || 1)} />
            <small className="field-note">Fills different harness/model lanes before stacking one</small>
          </label>
        </div>

        <div className="bench-toggles">
          <label className="bench-checkbox">
            <input type="checkbox" checked={includeReviewer} onChange={(e) => setIncludeReviewer(e.target.checked)} />
            <span>Include Favorite&apos;s reviewer loop (off = benchmark raw model/harness)</span>
          </label>
          <label className="bench-checkbox">
            <input type="checkbox" checked={pauseOnQuota} onChange={(e) => setPauseOnQuota(e.target.checked)} />
            <span>Pause candidate conf queue on provider quota limit</span>
          </label>
        </div>

        <div className="form-foot">
          <button type="submit" className="btn btn-primary" disabled={starting || tasks.length === 0}>
            {starting ? <Spinner /> : null}
            {starting ? "Starting…" : "Run benchmark"}
          </button>
        </div>
      </form>

      <div className="bench-runs-list">
        <h2 className="panel-title">Run history</h2>
        {runs.length === 0 ? <p className="muted">No runs recorded for this suite yet.</p> : null}
        {runs.map((run) => {
          const attempts = run.attempts ?? [];
          const finishedCount = attempts.filter((a) => !["pending", "running", "judging"].includes(a.status)).length;
          return (
            <article key={run.id} className="panel-form bench-run-card">
              <div className="bench-run-head">
                <div>
                  <span className={`badge status-${run.status}`}>{run.status}</span>{" "}
                  <strong>{formatTs(run.created_ms)}</strong>{" "}
                  <span className="muted">({finishedCount}/{attempts.length} attempts)</span>
                </div>
                <div className="bench-run-actions">
                  {run.status === "running" ? (
                    <button type="button" className="btn" onClick={() => void api.cancelBenchmarkRun(run.id).then(onRefresh).catch((e) => onError(errText(e)))}>Cancel</button>
                  ) : null}
                  {run.status === "interrupted" || run.status === "cancelled" ? (
                    <button type="button" className="btn" onClick={() => void api.resumeBenchmarkRun(run.id).then(onRefresh).catch((e) => onError(errText(e)))}>Resume</button>
                  ) : null}
                  {run.status !== "running" ? (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void api.rejudgeBenchmarkRun(run.id, { use_suite_judges: true }).then(() => { onNotify("Re-judged run."); onRefresh(); }).catch((e) => onError(errText(e)))}
                    >
                      Re-judge
                    </button>
                  ) : null}
                  {run.status !== "running" ? (
                    <button type="button" className="btn" onClick={() => void api.deleteBenchmarkRun(run.id).then(onRefresh).catch((e) => onError(errText(e)))}>Delete</button>
                  ) : null}
                </div>
              </div>
              {attempts.length > 0 ? (
                <div className="bench-attempts-grid">
                  {attempts.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      className="bench-attempt-chip"
                      onClick={() => onInspectAttempt(a.id)}
                      title={`${a.candidate_label} · ${a.status}`}
                    >
                      <span>{a.candidate_label}</span>
                      <span className={`badge status-${a.status}`}>{a.status}</span>
                      {a.composite_score != null ? <strong>{a.composite_score.toFixed(1)}</strong> : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </div>
  );
}

function SuitesTasksPanel({
  suite,
  tasks,
  repos,
  repoSettings,
  onRefresh,
  onNotify,
  onError,
}: {
  suite: BenchmarkSuite;
  tasks: BenchmarkTask[];
  repos: Repo[];
  repoSettings: BenchmarkRepoSetting[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [repoPath, setRepoPath] = useState(repos[0]?.path ?? "");
  const [baseSha, setBaseSha] = useState("HEAD");
  const [checkCmd, setCheckCmd] = useState("");
  const [judgeNotes, setJudgeNotes] = useState("");

  const [repoCheckRepo, setRepoCheckRepo] = useState(repos[0]?.path ?? "");
  const [repoCheckCmd, setRepoCheckCmd] = useState(() =>
    repoSettings.find((s) => s.repo_path === (repos[0]?.path ?? ""))?.check_command ?? "",
  );

  const addSynthetic = async (ev: FormEvent) => {
    ev.preventDefault();
    try {
      await api.createBenchmarkTask(suite.id, {
        title: title.trim(),
        prompt: prompt.trim(),
        repo_path: repoPath.trim(),
        base_sha: baseSha.trim(),
        check_command: checkCmd.trim() || null,
        judge_notes: judgeNotes.trim(),
      });
      setTitle("");
      setPrompt("");
      setCheckCmd("");
      setJudgeNotes("");
      onNotify("Synthetic benchmark task added.");
      await onRefresh();
    } catch (err: unknown) {
      onError(errText(err));
    }
  };

  const saveRepoCheck = async (ev: FormEvent) => {
    ev.preventDefault();
    try {
      await api.setBenchmarkRepoSetting(repoCheckRepo.trim(), repoCheckCmd.trim());
      onNotify("Repository default check command saved.");
      await onRefresh();
    } catch (err: unknown) {
      onError(errText(err));
    }
  };

  return (
    <div className="bench-section">
      <div className="panel-form">
        <div className="bench-run-head">
          <div>
            <h2 className="panel-title">{suite.name}</h2>
            {suite.description ? <p className="muted">{suite.description}</p> : null}
          </div>
          <button
            type="button"
            className="btn"
            onClick={() => void api.deleteBenchmarkSuite(suite.id).then(onRefresh).catch((e) => onError(errText(e)))}
          >
            Delete suite
          </button>
        </div>
        <h3 className="panel-subtitle">Tasks in suite ({tasks.length})</h3>
        {tasks.length === 0 ? <p className="muted">No tasks yet. Pin a completed code task from Tasks or add a synthetic task below.</p> : null}
        <ul className="bench-task-list">
          {tasks.map((t) => (
            <li key={t.id} className="bench-task-item">
              <div>
                <strong>{t.title}</strong>
                <div className="muted mono">
                  {t.repo_path} · base {t.base_sha.slice(0, 8)}
                  {t.check_command ? ` · check: ${t.check_command}` : ""}
                </div>
                {t.judge_notes ? <div className="muted">Judge notes: {t.judge_notes}</div> : null}
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => void api.deleteBenchmarkTask(t.id).then(onRefresh).catch((e) => onError(errText(e)))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      </div>

      <form className="panel-form bench-run-form" onSubmit={addSynthetic}>
        <h3 className="panel-title">Add synthetic benchmark task</h3>
        <div className="bench-form-grid">
          <label className="field">
            <span>Title</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} required />
          </label>
          <label className="field">
            <span>Repository path</span>
            <input value={repoPath} onChange={(e) => setRepoPath(e.target.value)} required />
          </label>
          <label className="field">
            <span>Base commit SHA</span>
            <input value={baseSha} onChange={(e) => setBaseSha(e.target.value)} required />
          </label>
          <label className="field">
            <span>Check command override (optional)</span>
            <input value={checkCmd} onChange={(e) => setCheckCmd(e.target.value)} placeholder="e.g. npm test && npm run build" />
          </label>
        </div>
        <label className="field">
          <span>Prompt</span>
          <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} required />
        </label>
        <label className="field">
          <span>Judge notes (optional)</span>
          <input value={judgeNotes} onChange={(e) => setJudgeNotes(e.target.value)} placeholder="e.g. Must not add runtime dependencies" />
        </label>
        <div className="form-foot">
          <button type="submit" className="btn btn-primary">Add task</button>
        </div>
      </form>

      <form className="panel-form bench-run-form" onSubmit={saveRepoCheck}>
        <h3 className="panel-title">Default check command per repository</h3>
        <div className="bench-inline-row">
          <input
            value={repoCheckRepo}
            onChange={(e) => {
              const val = e.target.value;
              setRepoCheckRepo(val);
              setRepoCheckCmd(repoSettings.find((s) => s.repo_path === val)?.check_command ?? "");
            }}
            placeholder="/path/to/repo"
            aria-label="Repository path"
          />
          <input
            value={repoCheckCmd}
            onChange={(e) => setRepoCheckCmd(e.target.value)}
            placeholder="npm test && npm run build"
            aria-label="Default check command"
          />
          <button type="submit" className="btn">Save default</button>
        </div>
      </form>
    </div>
  );
}

function JudgePanelView({
  suite,
  favorites,
  harnesses,
  catalog,
  onSaved,
  onError,
}: {
  suite: BenchmarkSuite;
  favorites: Favorite[];
  harnesses: string[];
  catalog: Record<string, ModelOption[]>;
  onSaved: () => Promise<void>;
  onError: (msg: string) => void;
}) {
  const [judges, setJudges] = useState<BenchmarkJudgeConf[]>(suite.judges);
  const [harness, setHarness] = useState(harnesses[0] ?? "claude");
  const [model, setModel] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setJudges(suite.judges);
  }, [suite.id, suite.judges]);

  useEffect(() => {
    if (harnesses.length > 0 && !harnesses.includes(harness)) setHarness(harnesses[0]);
  }, [harnesses, harness]);

  const addFavJudge = (fav: Favorite) => {
    setJudges((prev) => [
      ...prev,
      {
        label: fav.name,
        harness: fav.harness,
        agent: fav.agent || null,
        model: fav.model || null,
        reasoning: fav.reasoning || null,
      },
    ]);
  };

  const addAdHocJudge = () => {
    const label = [harness, model.trim() || "default", reasoning.trim()].filter(Boolean).join(" / ");
    setJudges((prev) => [
      ...prev,
      { label, harness, model: model.trim() || null, reasoning: reasoning.trim() || null },
    ]);
    setModel("");
    setReasoning("");
  };

  const save = async () => {
    setSaving(true);
    try {
      await api.patchBenchmarkSuite(suite.id, { judges });
      await onSaved();
    } catch (err: unknown) {
      onError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  const judgeHarnesses = judges.map((j) => j.harness);
  const duplicateHarness = judgeHarnesses.some((h, i) => judgeHarnesses.indexOf(h) !== i);

  return (
    <div className="panel-form bench-section bench-judge-panel">
      <div>
        <h2 className="panel-title">Blind multi-judge panel ({judges.length})</h2>
        <p className="muted">Configure 2–3 diverse judges (e.g. Claude + Codex + Gemini). Judges never see which candidate model/harness produced the diff.</p>
      </div>
      {judges.length < 2 ? (
        <Callout tone="warn" role="status"><p>Add at least two judges so a single conf cannot swing the score.</p></Callout>
      ) : null}
      {duplicateHarness ? (
        <Callout tone="warn" role="status"><p>Two judges share a harness. Different harnesses catch different blind spots.</p></Callout>
      ) : null}

      <ol className="bench-judge-list">
        {judges.map((j, idx) => (
          <li key={`${j.label}-${idx}`} className="bench-judge-card">
            <span className="bench-judge-num" aria-hidden="true">{idx + 1}</span>
            <div className="bench-judge-main">
              <strong>{j.label}</strong>
              <span className="bench-judge-chips">
                <span className="badge">{j.harness}</span>
                <span className="badge badge-mute">{j.model ?? "harness default model"}</span>
                <span className="badge badge-mute">{j.reasoning ?? "default reasoning"}</span>
              </span>
            </div>
            <button type="button" className="btn" onClick={() => setJudges((prev) => prev.filter((_, i) => i !== idx))}>Remove</button>
          </li>
        ))}
      </ol>
      {judges.length === 0 ? <p className="muted">No judges yet. Add one below — runs without judges only get deterministic checks.</p> : null}

      {favorites.length > 0 ? (
        <div className="bench-form-block">
          <strong>Quick-add from Favorites</strong>
          <div className="bench-chip-list">
            {favorites.map((fav) => (
              <button key={fav.name} type="button" className="btn" onClick={() => addFavJudge(fav)}>+ {fav.name} <span className="muted mono">{confSummary(fav)}</span></button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="bench-form-block">
        <strong>Add ad-hoc judge</strong>
        <ConfFields
          catalog={catalog}
          harnesses={harnesses}
          harness={harness}
          model={model}
          reasoning={reasoning}
          onChange={({ harness: h, model: m, reasoning: r }) => { setHarness(h); setModel(m); setReasoning(r); }}
        />
        <div>
          <button type="button" className="btn" onClick={addAdHocJudge} disabled={!harness}>Add judge</button>
        </div>
      </div>

      <div className="form-foot">
        <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving}>
          {saving ? <Spinner /> : null}
          {saving ? "Saving…" : "Save judge panel"}
        </button>
      </div>
    </div>
  );
}

function AttemptDetailDialog({
  attemptId,
  runs,
  tasks,
  onClose,
  onRejudged,
}: {
  attemptId: string;
  runs: BenchmarkRun[];
  tasks: BenchmarkTask[];
  onClose: () => void;
  onRejudged: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const headingId = useId();
  const [attempt, setAttempt] = useState<BenchmarkAttempt | null>(null);
  const [judgments, setJudgments] = useState<BenchmarkJudgment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);

  const runContaining = useMemo(
    () => runs.find((r) => (r.attempts ?? []).some((a) => a.id === attemptId)) ?? null,
    [runs, attemptId],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    if ("closedBy" in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const outside = (ev: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
    };
    const down = (ev: PointerEvent) => { pressedOutside = outside(ev); };
    const up = (ev: PointerEvent) => { if (pressedOutside && outside(ev)) dialog.close(); };
    dialog.addEventListener("pointerdown", down);
    dialog.addEventListener("pointerup", up);
    return () => {
      dialog.removeEventListener("pointerdown", down);
      dialog.removeEventListener("pointerup", up);
    };
  }, []);

  const loadDetail = useCallback(async () => {
    if (!runContaining) { setLoading(false); return; }
    try {
      const full = await api.getBenchmarkRun(runContaining.id);
      const found = (full.attempts ?? []).find((a) => a.id === attemptId) ?? null;
      setAttempt(found);
      setJudgments((full.judgments ?? []).filter((j) => j.attempt_id === attemptId));
    } finally {
      setLoading(false);
    }
  }, [runContaining, attemptId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const taskTitle = tasks.find((t) => t.id === attempt?.task_id)?.title ?? attempt?.task_id ?? "Attempt";

  const rejudge = async () => {
    if (!runContaining) return;
    setBusy(true);
    try {
      await api.rejudgeBenchmarkRun(runContaining.id, { attempt_id: attemptId, use_suite_judges: true });
      await loadDetail();
      onRejudged();
    } finally {
      setBusy(false);
    }
  };

  const retryJudge = async (judgmentId: string) => {
    if (!runContaining) return;
    setRetryingId(judgmentId);
    setRetryError(null);
    try {
      await api.retryBenchmarkJudgment(runContaining.id, judgmentId);
      await loadDetail();
      onRejudged();
    } catch (err: unknown) {
      setRetryError(errText(err));
    } finally {
      setRetryingId(null);
    }
  };

  const canRetryJudge = runContaining?.status !== "running";

  return (
    <dialog
      ref={dialogRef}
      className="history-dialog bench-detail-dialog"
      aria-labelledby={headingId}
      {...({ closedby: "any" } as Record<string, string>)}
      onClose={onClose}
    >
      <div className="history-head">
        <div>
          <h1 id={headingId} className="bench-dialog-title">
            {attempt?.candidate_label ?? "Attempt"} — {taskTitle}
          </h1>
          {attempt ? (
            <p className="muted">
              Status: <strong>{attempt.status}</strong> · Composite:{" "}
              <strong>{attempt.composite_score != null ? attempt.composite_score.toFixed(1) : "—"}</strong>{" "}
              (Raw judge: {attempt.raw_judge_score != null ? attempt.raw_judge_score.toFixed(1) : "—"}) ·{" "}
              {formatDuration(attempt.duration_ms)} · {formatCost(attempt.cost_usd)}
            </p>
          ) : null}
        </div>
        <div className="bench-run-actions">
          <button type="button" className="btn" onClick={() => void rejudge()} disabled={busy || !runContaining}>
            {busy ? "Re-judging…" : "Re-judge"}
          </button>
          <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
        </div>
      </div>

      <div className="history-body bench-detail-body">
        {loading ? <Spinner label="Loading attempt…" /> : null}
        {attempt ? (
          <>
            <section>
              <h2 className="panel-title">Judgments ({judgments.length})</h2>
              {judgments.length === 0 ? <p className="muted">No judgments recorded.</p> : null}
              {retryError ? <div className="inline-error" role="alert">{retryError}</div> : null}
              <div className="bench-judgments-list">
                {judgments.map((j) => (
                  <article key={j.id} className="panel-form bench-judgment-card">
                    <div className="bench-run-head">
                      <strong>{j.judge_label}</strong>
                      {j.status === "ok" ? (
                        <span className="bench-score-pill">{j.score?.toFixed(1)}</span>
                      ) : (
                        <>
                          <span className="badge bench-badge-fail">Errored: {j.error}</span>
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void retryJudge(j.id)}
                            disabled={!canRetryJudge || retryingId !== null || busy}
                          >
                            {retryingId === j.id ? "Retrying…" : "Retry judge"}
                          </button>
                        </>
                      )}
                    </div>
                    {j.status === "ok" ? (
                      <>
                        <div className="muted mono">
                          Correctness: {j.correctness}/5 · Completeness: {j.completeness}/5 · Quality: {j.code_quality}/5 · Tests: {j.tests}/5
                        </div>
                        <p>{j.rationale}</p>
                      </>
                    ) : null}
                  </article>
                ))}
              </div>
            </section>

            <section>
              <h2 className="panel-title">Deterministic check ({attempt.check_status.toUpperCase()})</h2>
              {attempt.check_output ? (
                <pre className="bench-pre">{attempt.check_output}</pre>
              ) : (
                <p className="muted">No check output.</p>
              )}
            </section>

            <section>
              <h2 className="panel-title">Candidate diff</h2>
              {attempt.candidate_diff ? (
                <pre className="bench-pre">{attempt.candidate_diff}</pre>
              ) : (
                <p className="muted">Empty diff.</p>
              )}
            </section>
          </>
        ) : null}
      </div>
    </dialog>
  );
}
