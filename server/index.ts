// Corral server entry point: config -> db -> worker backend -> HTTP.

import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { OmnigentBackend } from "./omnigent.ts";
import { CaptureEngine } from "./capture.ts";
import { JiraClient } from "./jira.ts";
import { prCandidateTasks, syncAllPrs, syncTaskPr } from "./pr.ts";
import { primePullCache, refreshPulls } from "./pulls.ts";
import { createHttpServer, SKILLS_ANALYSIS_TIMEOUT_MS, type AppState } from "./api.ts";
import { SessionFacts } from "./session-facts.ts";
import type { ServerResponse } from "node:http";
import { DEFAULT_PRICES, UsageScanner, claudeQuota, codexQuota, defaultSources, GoQuotaCache } from "./usage.ts";
import { GoogleQuotaCache, stopTemporaryAgy } from "./google-quota.ts";
import { KpiMonitor } from "./kpi.ts";
import { EpicAgentRunner } from "./epic-agent.ts";
import { AnalysisAgent } from "./analysis-agent.ts";
import { ImprovementAnalysis } from "./improvement.ts";
import { SessionCleanupRunner } from "./session-cleanup.ts";
import { SkillsAnalysis } from "./skills-analysis.ts";
import { skillsEvidenceSource } from "./skills-evidence.ts";
import { llmComplete } from "./llm.ts";
import { withDeadline } from "./deadline.ts";
import { BenchmarkRunner } from "./benchmark.ts";

const cfg = loadConfig();
const db = new Db(join(cfg.dataDir, "corral.db"));
const backend = new OmnigentBackend(cfg.omnigent);
const jira = new JiraClient(cfg.jira);

const clients = new Set<ServerResponse>();
const hub = {
  clients,
  broadcast(type: string, data: unknown) {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data ?? null)}\n\n`;
    for (const client of clients) {
      try {
        client.write(payload);
      } catch {
        clients.delete(client);
      }
    }
  },
};

const capture = new CaptureEngine(db, backend, hub, cfg, jira);
const usage = new UsageScanner(defaultSources());
const goQuota = new GoQuotaCache();
const googleQuota = new GoogleQuotaCache();
// A quota-parked task (ADR 0035) probes the same snapshots the Usage page
// shows, so it resumes when the provider's own numbers say headroom is back.
capture.setQuotaSnapshot(async () => {
  const now = Date.now();
  const [go, google] = await Promise.all([goQuota.get(), googleQuota.get()]);
  return [claudeQuota(usage.sources.claudeQuotaDir, now), codexQuota(usage.codexRateLimits(), now), go, google];
});
const analysisAgent = new AnalysisAgent(db, hub, cfg, backend);
const improvement = new ImprovementAnalysis(db, hub, (prompt) => llmComplete(cfg, prompt), {
  agent: analysisAgent,
  usage: async () => {
    // A first scan of large logs can take a while: the digest still gets the
    // records indexed so far and marks the snapshot as scanning.
    await withDeadline(usage.refresh(), 15_000, undefined);
    return {
      records: usage.records(),
      prices: { ...DEFAULT_PRICES, ...(cfg.usage?.prices ?? {}) },
      scanning: !usage.ready,
    };
  },
});
const skills = new SkillsAnalysis(db, hub, (prompt) => llmComplete(cfg, prompt, SKILLS_ANALYSIS_TIMEOUT_MS), { evidence: skillsEvidenceSource(db), agent: analysisAgent });
const engineeringSkills = new ImprovementAnalysis(db, hub, (prompt) => llmComplete(cfg, prompt), { agent: analysisAgent, mode: "engineering-skills" });
const sessionFacts = new SessionFacts(backend);
const sessionCleanup = new SessionCleanupRunner(db, backend, { hub, config: cfg.sessionCleanup });
const benchmarks = new BenchmarkRunner(db, backend, hub, cfg, { usage });
benchmarks.markInterruptedOnBoot();
const kpis = new KpiMonitor(db, backend, { favorites: () => cfg.favorites ?? [], repos: () => db.listRepos() });
const epicAgents = new EpicAgentRunner(db, backend, {
  favorites: () => cfg.favorites ?? [],
  repos: () => db.listRepos(),
  agents: () => Object.keys(cfg.agents ?? {}),
  corralUrl: () => `http://${cfg.host}:${cfg.port}`,
  corralToken: () => cfg.token,
  onUpdate: (epicId) => {
    const epic = db.getEpic(epicId);
    if (epic) hub.broadcast("epic.updated", epic);
  },
  onItem: (item, created) => hub.broadcast(created ? "item.created" : "item.updated", item),
});
const state: AppState = { kpis, epicAgents, db, cfg, backend, capture, jira, hub, usage, goQuota, googleQuota, improvement, skills, engineeringSkills, sessionFacts, sessionCleanup, benchmarks };
const tickKpis = () => void kpis.tick().catch((err) => console.error("corral: KPI poll failed", err));
setTimeout(tickKpis, 5_000);
setInterval(tickKpis, 30_000);
const tickEpicAgents = () => void epicAgents.tick().catch((err) => console.error("corral: epic agent poll failed", err));
setTimeout(tickEpicAgents, 7_000);
setInterval(tickEpicAgents, 30_000);
setTimeout(() => void improvement.runIfDue().catch(() => undefined), 10_000);
setInterval(() => void improvement.runIfDue().catch(() => undefined), 60_000);
setTimeout(() => void skills.runIfDue().catch(() => undefined), 20_000);
setInterval(() => void skills.runIfDue().catch(() => undefined), 60_000);
setTimeout(() => void engineeringSkills.runIfDue().catch(() => undefined), 30_000);
setInterval(() => void engineeringSkills.runIfDue().catch(() => undefined), 60_000);
const cleanupCfg = sessionCleanup.config();
if (cleanupCfg.enabled) {
  const runCleanup = () => void sessionCleanup.run({ trigger: "scheduled" }).catch((err) => console.error("corral: session cleanup failed", err));
  setTimeout(runCleanup, 45_000);
  setInterval(runCleanup, cleanupCfg.intervalMinutes * 60_000);
}
// Tasks page: the queue's session model/reasoning costs one backend round trip
// per task. Read them once in the background so the first list load is warm.
setTimeout(() => void sessionFacts.prime(db.listTasks()).catch(() => undefined), 1_000);
// Usage page: warm the log scan so the first visit is fast.
setTimeout(() => void usage.refresh().catch(() => undefined), 5_000);

// Worker events (omnigent polling loop) drive the inbox.
const subscription = backend.onEvent((e) => void capture.handleEvent(e));

// PR discovery + the PR loop: find review links, feed comments back to agents.
setInterval(() => void syncAllPrs(db, hub, { backend, cfg, jira }, 0).catch(() => undefined), 120_000);

// Pull Requests page: where the human is awaited, plus colleagues' open PRs in
// the repos they can push to (GitHub + GitLab). Show the last listing from disk
// right away, then refresh in the background; each refresh broadcasts
// "pulls.updated" so open pages reload.
primePullCache(db);
const pullRefresh = () => refreshPulls(hub, { repoPaths: db.listRepos().map((repo) => repo.path), db });
setTimeout(() => void pullRefresh().catch(() => undefined), 3_000);
setInterval(() => void pullRefresh().catch(() => undefined), 180_000);

const server = createHttpServer(state);
server.listen(cfg.port, cfg.host, () => {
  console.log(`corral listening on http://${cfg.host}:${cfg.port}`);
  console.log(`  backend: ${backend.name} (${cfg.omnigent.baseUrl})`);
  console.log(`  token: ${cfg.token.slice(0, 4)}… (in ${join(cfg.configDir, "config.json")})`);
  console.log(`  open:  http://${cfg.host}:${cfg.port}/?token=${cfg.token}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log("\ncorral: shutting down");
    subscription.stop();
    stopTemporaryAgy();
    server.close();
    db.close();
    process.exit(0);
  });
}
