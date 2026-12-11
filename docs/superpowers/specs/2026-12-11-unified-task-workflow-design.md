# Unified composable task workflow (`Code change` + `Multi-repo` + `Grill me`)

Status: approved by the human on 2026-12-11 (Corral `grill-with-docs` interview, Rounds 1–3, Q1–Q15).  
Related: [ADR 0042](../../adr/0042-unified-task-workflow.md) · [ADR 0009](../../adr/0009-interview-working-directory.md) · [ADR 0015](../../adr/0015-annotated-multi-repo-plan-revisions.md) · [ADR 0023](../../adr/0023-approve-plan-dispatches-children.md) · [Glossary](../../../GLOSSARY.md).

## Intent & guiding principles

Corral currently exposes three separate task creation flows for engineering work: `Code change` (`code`, single git repo), `Multi-repo` (`spec`, parent folder of git repos), and `Grill me` (`grill` / `grill-docs`, any folder). Because they are modeled as disjoint `TaskKind` values, a `grill` interview cannot flow into a `Plan` or `Build`, mono-repo tasks cannot use annotated plan revisions, and the user must pick a workflow type before selecting the target workspace.

This design unifies `Code change`, `Multi-repo`, and `Grill me` into one composable `Task` workflow inspired by Invariant's staged session model while preserving Corral's core principles:

1. **Corral = work layer, omnigent = agent layer.** `Task` remains Corral's central work unit; `Session` remains an omnigent agent run.
2. **Front-load decisions, then build autonomously.** Use `Interview`, `Agreement`, and `Plan` to settle product, UX, planning, and technical choices upfront so `Building` always runs straight through (`Straight through`) with zero blocking mid-build check-ins.
3. **Composable stages with fast defaults.** Routine tasks stay one-click (`Direct`), while complex mono-repo or multi-repo tasks can opt into `Plan` or `Interview → Agreement → Plan → Build`.

## Confirmed decisions (Q1–Q15)

1. **Q1 — Single target field with auto-detection:** One workspace target field accepts a registered repo, a multi-repo parent folder, or a plain folder. Corral inspects the path (`repo`, `multi-repo`, `folder`), displays the detected badge, and adapts available stages and exits.
2. **Q2 — Composable stages with 3 presets:** `Direct` (straight to `Building`), `Plan` (`Planning → Awaiting approval → Building`), and `Interview` (`Interview → Agreement →` dynamic exit).
3. **Q3 — `Task` vs `Session`:** Keep `Task` as Corral's unified work unit enriched with `Stage`; reserve `Session` for omnigent. Update `GLOSSARY.md`.
4. **Q4 — Scope:** Include Invariant's 5 core building blocks (`Static`/`Interactive` + `Agreement`, per-domain `Challenge depth`, structured `Human plan` + `Agent plan`, autonomous execution, parallel worktrees). Keep `Review a PR/MR`, `Epics`, `ops`, `analysis`, and multi-user/org features out of scope.
5. **Q5 — Documentation deliverables:** `GLOSSARY.md` + `ADR 0042` (`Proposed`) + this design spec. Do not update `docs/architecture.md` or `API.md` before implementation lands.
6. **Q6 — On-demand worktree creation:** `Interview` and `Planning` run read-only in place (no worktree). Transitioning to `Building` (or `Docs` in a git repo) creates the worktree on demand and starts an execution session seeded with the confirmed `Agreement` and approved `Plan` (allowing optional harness/model override). `Direct` mode creates the worktree at dispatch. Multi-repo approval fans out into child tasks per ADR 0023.
7. **Q7 — Dynamic `Agreement` exit:** When confirming an `Agreement` in the inbox, the human picks the next step dynamically: *Finish* (discussion-only `Done`), *Write docs* (worktree + PR in a git repo, in-place digest in a plain folder), *Generate plan*, or (mono-repo only) *Build directly*.
8. **Q8 — Unified `Plan` schema:** Generalize `plan_revisions` and `plan_reviews` (ADR 0015) to both mono-repo and multi-repo. Every plan includes `human_plan` (one-screen summary) and `agent_plan` (numbered execution steps); multi-repo plans additionally include `contract` and `subtasks[]`.
9. **Q9 — Per-domain `Challenge depth` & checklist:** Configure defaults (`Light` / `Balanced` / `Deep` across `Product`, `UX/UI`, `Planning`, `Technical`) and an editable decision checklist in `Settings` (with optional per-repo override). Expose a collapsible `Challenge depth` panel in New Task only when `Interview` is active, and render a clickable aspect progress rail in the inbox.
10. **Q10 & Q12 — Maximum build autonomy, zero blocking check-ins:** Omit `Step by step`, `TDD`, and blocking `kind: "checkin"` cards. `Building` always runs `Straight through`. Agents interrupt via `kind: "question"` only on genuine unexpected blockers, and may send optional non-blocking `kind: "progress"` updates against `agent_plan`.
11. **Q11 — Additive SQLite migration & backwards compatibility:** Add `stage`, `workspace_mode`, `workflow_json`, and `progress_json` to `tasks`; keep legacy `spec`, `grill`, and `grill-docs` rows and API/MCP inputs readable and mapped into the unified workflow.
12. **Q13 — Multi-repo parent aggregation:** Refine ADR 0023 so the multi-repo parent task enters `stage: "building"` on plan approval, displays aggregated child progress (e.g. `2/3 PRs merged`), and transitions to `stage: "done"` once all children reach terminal states, without duplicating child inbox items.
13. **Q14 — Canonical glossary:** Define `Task`, `Stage`, `Agreement`, `Plan`, and `Challenge depth` in `GLOSSARY.md`, keeping `Plan` distinct from an `Epic`'s living `Design`.
14. **Q15 — Four-phase rollout:** Deliver implementation in 4 incremental PRs/phases.

## Domain model & state machine

### Task lifecycle stages

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Building: Preset = Direct (repo)
    Draft --> Planning: Preset = Plan (repo / multi-repo)
    Draft --> Interview: Preset = Interview (any workspace)

    Interview --> Interview: Next round / Request changes
    Interview --> Agreement: Agent proposes Agreement
    Agreement --> Interview: Request changes
    Agreement --> Done: Confirm -> Finish (discussion)
    Agreement --> Building: Confirm -> Write docs / Build directly
    Agreement --> Planning: Confirm -> Generate plan

    Planning --> AwaitingApproval: Agent submits Plan revision
    AwaitingApproval --> Planning: Request changes (revision_id)
    AwaitingApproval --> Building: Approve plan (worktree or fan-out)

    Building --> Building: Passive progress / PR loop
    Building --> Done: PR merged / docs reported / all children terminal
```

### Workspace mode × preset matrix

Auto-detection inspects `repo_path` when selected or edited:
- **`repo`**: `git rev-parse --show-toplevel` succeeds and equals the path (or the path is a registered repo). Supports `Direct`, `Plan`, and `Interview` (all Agreement exits, worktree + PR for `Building` and `Docs`).
- **`multi-repo`**: not a single git root, and contains `>= 1` immediate subdirectories that are git roots. Supports `Plan` and `Interview` (no `Direct` preset because multi-repo changes require a contract/sub-task split; `Agreement` exits: *Finish*, *Write docs* in place, *Generate plan*). Approving the plan fans out into child `repo` tasks.
- **`folder`**: plain directory without git roots. Supports `Interview` only (`Agreement` exits: *Finish* or *Write docs* in place with an inbox digest and no PR).

### Multi-repo parent aggregation (refines ADR 0023)

1. Approving a `multi-repo` plan creates and dispatches `N` child `repo` tasks (`parent_task_id` set, inheriting `target`, `agent`, `model`, `reasoning`, `assignee`, `jira_parent_key`), resolves the parent's `plan` inbox item, and moves the parent task to `stage: "building"` (instead of immediately `done`).
2. Child tasks keep their own PRs, questions, and inbox items; the parent never duplicates child inbox items.
3. The parent task displays an aggregated readout derived from its children (e.g. `Building · 2/3 PRs merged` or `1/3 waiting on question`).
4. When every child task reaches a terminal state (`done` or `archived`), the parent automatically transitions to `stage: "done"` with `outcome: "reported"`.

## SQLite schema & additive migrations (`server/db.ts`)

All schema changes are additive in `Db.migrate()`:

### 1. New columns on `tasks`

| Column | Type | Notes |
|---|---|---|
| `stage` | `TEXT` | `"draft" \| "interview" \| "agreement" \| "planning" \| "awaiting_approval" \| "approved" \| "building" \| "done"` |
| `workspace_mode` | `TEXT` | `"repo" \| "multi-repo" \| "folder"` |
| `workflow_json` | `TEXT` | JSON `{ preset, challenge_depth, docs_only? }` |
| `progress_json` | `TEXT` | JSON `{ completed: number, total: number, current_step?: string, updated_ms: number }` |

### 2. New table `task_agreements`

| Column | Type | Notes |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | UUID |
| `task_id` | `TEXT NOT NULL` | References `tasks.id` |
| `version` | `INTEGER NOT NULL` | Monotonic per task (`1, 2, ...`), unique on `(task_id, version)` |
| `headline` | `TEXT NOT NULL` | One-line summary of the agreed scope |
| `decisions_json` | `TEXT NOT NULL` | JSON array of `{ domain, summary, decided_by: "human" \| "recommended" \| "delegated" }` |
| `out_of_scope` | `TEXT NOT NULL` | Markdown list of explicit exclusions |
| `risks` | `TEXT NOT NULL` | Markdown list of identified risks |
| `chosen_next` | `TEXT` | `"finish" \| "docs" \| "plan" \| "build"` (null while awaiting confirmation) |
| `created_ms` | `INTEGER NOT NULL` | Submission timestamp |

### 3. Generalized `plan_revisions`

Extend `plan_revisions` (ADR 0015) with additive columns:

| Column | Type | Notes |
|---|---|---|
| `human_plan` | `TEXT` | One-screen human summary shown first |
| `agent_plan_json` | `TEXT` | JSON array of `{ step: string, verify?: string }` |

`contract` and `subtasks_json` remain `""` / `"[]"` for `workspace_mode: "repo"` and required for `workspace_mode: "multi-repo"`.

### 4. Backwards compatibility for legacy `TaskKind`

Unified tasks use canonical `kind: "code"` (while `review`, `ops`, and `analysis` remain distinct). Legacy rows and API/MCP callers (`POST /api/tasks`, `corral_create_task`) sending `kind: "spec" | "grill" | "grill-docs"` are mapped transparently:

| Legacy `kind` | Mapped `workspace_mode` | Mapped `workflow.preset` | Initial `stage` |
|---|---|---|---|
| `"code"` | `"repo"` | `"direct"` | `"building"` (on dispatch) |
| `"spec"` | `"multi-repo"` | `"plan"` | `"planning"` (on dispatch) |
| `"grill"` | detected (`repo` / `multi-repo` / `folder`) | `"interview"` | `"interview"` (on dispatch) |
| `"grill-docs"` | detected (`repo` / `folder`) | `"interview"` (`docs_only: true`) | `"interview"` (on dispatch) |

## Worktree & omnigent session lifecycle

- **Read-only stages (`Interview`, `Planning`):** Run in place on `task.repo_path` with `git: null` (no worktree, no branch).
- **Write boundary (`Building` or `Docs` in `workspace_mode: "repo"`):**
  - In `Direct` mode, `dispatchTask()` creates the worktree at initial dispatch (unchanged).
  - When transitioning from `Agreement` (*Write docs* or *Build directly*) or from `AwaitingApproval` (`Approve & build`), Corral creates the worktree on demand and starts a fresh omnigent session seeded with the confirmed `Agreement` and/or approved `Plan` (`human_plan`, `agent_plan`, plus `contract` if child of a `multi-repo` task).
  - Because `Building` starts a fresh session on the worktree, the human can optionally override `harness` / `model` / `reasoning` at approval time.
- **Plain folder `Docs`:** Writes directly in `task.repo_path` with no worktree or PR and reports changed files as an inbox digest (ADR 0009).
- **Cleanup:** Terminal tasks with no open PR release their worktree via `WorkerBackend.cleanup` per ADR 0012.

## Agent contracts & prompt conventions

### `POST /api/reports` extensions

1. **`kind: "question"` (optional extension):** Accepts `checklist_status?: Array<{ aspect: string; status: "open" | "discussing" | "settled" | "na" }>` so interview rounds drive the inbox aspect rail.
2. **`kind: "agreement"`:** Submits `{ task_id, kind: "agreement", headline, decisions, out_of_scope, risks, recommended_next }`. Creates/updates an open `agreement` inbox item and sets `task.stage = "agreement"`. The agent waits idle for confirmation or `Request changes`.
3. **`kind: "plan"` (generalized):** Accepts `{ task_id, kind: "plan", title, human_plan, agent_plan, contract?, subtasks? }`. Validates `contract` + `subtasks` only when `workspace_mode === "multi-repo"`. Creates an immutable `plan_revisions` row and sets `task.stage = "awaiting_approval"`.
4. **`kind: "progress"` (non-blocking):** Accepts `{ task_id, kind: "progress", completed, total, current_step? }`. Updates `tasks.progress_json` and broadcasts `task.updated` over SSE. Never creates an inbox item and never pauses the agent session.

### Prompt conventions (to be updated in implementation PRs + `docs/prompts.md`)

- `skills/grill.md`: Inject per-domain `Challenge depth` (`Product`, `UX/UI`, `Planning`, `Technical`) and the configured decision checklist; instruct the agent to emit `checklist_status` per round and finish with `kind: "agreement"` instead of editing files directly.
- `skills/spec.md` (generalized to unified planning): Instruct both mono-repo and multi-repo planning agents to produce `human_plan` + `agent_plan` (plus `contract` + `subtasks` for multi-repo) and wait idle for approval or `Request changes`.
- `skills/question-report.md`: Document optional `kind: "progress"` reporting during `Building` when executing an `agent_plan`.

## UX specification

### `#/tasks` — New Task

- **Target field:** Single workspace picker/input suggesting registered repos, recent multi-repo folders, and custom paths. Displays a live auto-detected badge (`Git repo`, `Multi-repo · N repos`, or `Folder`).
- **Preset selector:** Three segmented presets (`Direct`, `Plan`, `Interview`) replacing `Code change` / `Multi-repo` / `Grill me`. Presets incompatible with the detected workspace mode are disabled with a brief explanation (e.g. `Direct` disabled on `multi-repo` / `folder`; `Plan` disabled on `folder`). `Review a PR/MR` remains a separate entry.
- **Challenge depth panel:** Collapsible section visible only when `Interview` is selected. Quick profiles (`Light`, `Balanced`, `Deep`, `Custom`) plus per-domain selectors (`Product`, `UX/UI`, `Planning`, `Technical`), initialized from `Settings`.

### `#/tasks` — Task List

- Each unified task shows a stage badge (`Interview`, `Agreement`, `Planning`, `Awaiting approval`, `Building`, `Building 3/8`, `Building · 2/3 PRs`, `Done`) derived from `task.stage`, `progress_json`, and child task state.

### `#/inbox`

- **Interview rounds:** Existing multi-question round UI enriched with a clickable **checklist aspect rail** (`Open`, `Discussing`, `Settled`, `N/A`) to filter or scan aspect coverage.
- **Agreement card:** Displays `headline`, decisions grouped by domain (with attribution: human, recommended, delegated), `out_of_scope`, and `risks`. Primary action pairs **Confirm & …** with the dynamic exit selector (*Finish*, *Write docs*, *Generate plan*, *Build directly*, defaulted from `workspace_mode`), alongside **Request changes**.
- **Unified Plan card:** Shows `Human plan` first, followed by collapsible `Agent plan` steps (and `Contract` + `Sub-tasks` in `multi-repo` mode). Preserves ADR 0015 inline comments, revision switcher, and Markdown diff. The **Approve & build** action includes an optional harness/model override for the upcoming `Building` session.

### `#/settings`

- **Interview defaults:** Default `Challenge depth` per domain (`Product`, `UX/UI`, `Planning`, `Technical`), with optional per-repo overrides.
- **Decision checklist:** Editable list of aspects and prompts injected into `Interview` tasks, pre-populated with a sensible default checklist.

## Explicit non-goals

- **Blocking mid-build check-ins:** No `Step by step` or `TDD` build modes and no `kind: "checkin"` inbox cards.
- **Unifying unrelated workflows:** `Review a PR/MR`, `Epics`, `ops`, and `analysis` remain separate.
- **Multi-user / organization features:** No peer-approval gates, shared cloud sync, or multi-machine session locking.
- **Pre-implementation doc churn:** `docs/architecture.md` and `API.md` are updated only as each implementation phase ships.

## Phased implementation plan

1. **Phase 1 — Unified model, workspace detection & New Task form:** Additive `tasks` columns (`stage`, `workspace_mode`, `workflow_json`), path inspection endpoint, unified New Task form with 3 presets (`Direct` / `Plan` / `Interview`), and legacy `kind` compatibility in API/MCP.
2. **Phase 2 — Unified Plan & on-demand worktrees:** Generalize `plan_revisions` / `plan_reviews` (ADR 0015) to mono-repo (`human_plan` + `agent_plan`), create worktrees on demand at `Building` transition (with optional harness/model override), and implement multi-repo parent `building` aggregation (refining ADR 0023).
3. **Phase 3 — Enriched Interview & dynamic Agreement:** `Settings` challenge depth defaults and editable decision checklist, New Task collapsible depth panel, inbox checklist rail, `task_agreements` table, `kind: "agreement"` report, and dynamic exit actions.
4. **Phase 4 — Passive build progress:** `kind: "progress"` endpoint, `tasks.progress_json`, and non-blocking `3/8` step indicator on `#/tasks`.
