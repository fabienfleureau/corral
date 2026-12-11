# 0042 — Unified composable task workflow

Status: Accepted

## Context

Corral currently splits work creation into three siloed task kinds: `Code change` (`code`, single git repo), `Multi-repo` (`spec`, parent folder of git repos), and `Grill me` (`grill` and `grill-docs`, any folder). Each kind has its own form, capabilities, and dead ends: a `grill` interview cannot transition into a plan or build, mono-repo tasks cannot use annotated plan revisions ([ADR 0015](0015-annotated-multi-repo-plan-revisions.md)), and the user must pick the workflow type before choosing the target folder.

Inspired by Invariant's composable session model while preserving Corral's work-layer / omnigent agent-layer boundary and bias toward autonomous execution, we want one unified `Task` workflow that front-loads decisions before building.

## Decision

1. **Unify `code`, `spec`, `grill`, and `grill-docs` into one composable `Task` workflow.** Keep `Task` as Corral's work unit and reserve `Session` for omnigent agent runs. A `Task` moves through composable `Stages` (`draft → interview → agreement → planning → awaiting_approval → approved → building → done`), steered by three creation presets: **Direct** (straight to `building`), **Plan** (`planning → awaiting_approval → building`), and **Interview** (`interview → agreement`, then dynamic continuation). Keep `Review a PR/MR`, `Epics`, `ops`, and `analysis` outside this unification.
2. **Single target field with automatic workspace detection.** Building on [ADR 0009](0009-interview-working-directory.md), a single target field accepts a registered repo, a multi-repo parent folder, or a plain folder. Corral inspects the path (`repo`, `multi-repo`, or `folder`), displays the detected mode, and adapts available stages and exits.
3. **On-demand worktree creation at the write boundary.** `Interview` and `Planning` run read-only in place with no worktree. Transitioning to `Building` (or `Docs` in a git repo) creates the worktree on demand and starts an execution session seeded with the confirmed Agreement and approved Plan (allowing an optional harness/model override at approval). `Direct` mode creates the worktree at dispatch as before. In `multi-repo` mode, approving a plan creates and dispatches child tasks per [ADR 0023](0023-approve-plan-dispatches-children.md), refined so the parent task remains in `stage: "building"` aggregating child progress until all children reach terminal states.
4. **Dynamic Agreement exit in the inbox.** Confirming an `Agreement` lets the human choose the next step on the spot: *Finish* (discussion-only `done`), *Write docs* (worktree + PR in a git repo, in-place digest in a plain folder), *Generate plan*, or (mono-repo only) *Build directly*.
5. **Generalize `plan_revisions` and `plan_reviews` to mono-repo and multi-repo.** Extend [ADR 0015](0015-annotated-multi-repo-plan-revisions.md) so every plan carries a one-screen `human_plan` and an `agent_plan` checklist (plus `contract` and `subtasks[]` in `multi-repo` mode), sharing immutable revisions, inline comments, diffs, and `revision_id` conflict checks.
6. **Per-domain Challenge depth and editable decision checklist.** Configure `Light` / `Balanced` / `Deep` defaults per domain (`Product`, `UX/UI`, `Planning`, `Technical`) and an editable decision checklist in Settings, exposed via a collapsible panel in New Task when `Interview` is selected, with an aspect progress rail in the inbox.
7. **Autonomous `Building` with zero blocking check-ins.** Decisions are front-loaded into `Interview`, `Agreement`, and `Plan` so `Building` always runs straight through (`Straight through`) with minimal back-and-forth. Blocking mid-build check-ins (`Step by step`, `TDD`, `kind: "checkin"`) are explicitly omitted. Agents interrupt via `kind: "question"` only on genuine unexpected blockers, and may emit optional non-blocking passive step updates against `agent_plan`.
8. **Additive SQLite evolution and backwards compatibility.** Add `stage`, `workspace_mode`, `workflow_json`, and `progress_json` on `tasks` while keeping legacy `spec`, `grill`, and `grill-docs` rows and API/MCP inputs readable and mapped into the unified workflow.

## Alternatives considered

- **Mandatory planning gate on every task (Invariant-style):** Rejected because routine fixes rely on Corral's fast `Direct` flow without an extra approval round-trip.
- **Blocking mid-build check-ins (`Step by step` / `TDD`):** Rejected because Corral optimizes for agent autonomy and minimal human interruptions once upfront decisions are settled.
- **Introducing a `Session` entity in Corral or replacing `kind` across `review`/`ops`/`analysis`:** Rejected to preserve the Corral/omnigent boundary and avoid unnecessary churn on unrelated workflows.
- **Creating worktrees upfront for read-only interviews:** Rejected to avoid orphaned worktrees on discussion-only tasks and to allow switching harness or model between planning and building.

## Consequences

- Generalizes [ADR 0009](0009-interview-working-directory.md) (target detection for all unified tasks) and [ADR 0015](0015-annotated-multi-repo-plan-revisions.md) (mono- and multi-repo plan revisions), and refines [ADR 0023](0023-approve-plan-dispatches-children.md) (multi-repo parent stays in `building` until all children complete).
- Implementation is broken into four incremental phases in [the unified task workflow design spec](../superpowers/specs/2026-12-11-unified-task-workflow-design.md).
