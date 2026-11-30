# Merging tasks into one task

Status: Proposed

## Context

Several tasks on one topic — three attempts at the same refactor, a follow-up
that repeated a first one, work split by mistake — leave the human with a list
where no row is the topic. They wanted to put together what the tasks did and
continue from that state as a single task. Corral had no notion of relation
between tasks beyond `repeat_of` and `retry_of`, which are labels, not work.

The information needed to resume exists, scattered: each task has its
description, its branch, its PR/MR, the instructions the human added while it
ran, and the agent's `handoff`. The agent transcripts live in omnigent and are
not something Corral reads.

## Decision

Merging creates **one new `code` task** that absorbs the others. It never
rewrites an existing task's prompt: a merge is a new work unit, the sources are
superseded.

- `POST /api/tasks/merge {ids, title?, prompt?, archive_sources?}` builds the new
  task from a **deterministic digest** (`mergePrompt()` in
  `server/task-merge.ts`), not from an LLM call. Per source, oldest first: state
  and outcome, PR/MR URL, branch, Jira link, what was asked, the instructions the
  human added while it ran, and the handoff. The digest is framed as a record of
  earlier work, not as instructions: it cannot widen the scope of the merged
  task.
- The digest is **written into the merged task's prompt at creation**, after the
  human's note — not injected at dispatch. The human reads exactly what the
  agent will receive, can edit it, and the merge result is stable: later edits to
  a source do not silently change what was already merged. It also makes chained
  merges work without flattening: merging a task that is itself a merge carries
  its digest along.
- Sources get `merged_into` = the new task. With `archive_sources` (the form's
  default) they also become `archived`, and a still-running session is archived
  like the row's own archive action. Their worktrees are deliberately **not**
  cleaned: the merged agent may want to read that code, and the digest tells it
  the branch is the durable record if the worktree is gone.
- A merge stays in one repository, up to 12 tasks, and produces no cross-repo
  behaviour. The merged task starts `open`: dispatching is still the human's
  call, with the usual harness/model/reviewer choices.

The human did not answer this choice explicitly. The agent took the reading that
matches the request — *combine what several tasks did into one task and resume
from there* — and kept the destructive part (archiving the sources) behind a
checkbox that is on by default, so it is visible and reversible in the form. It
is open to revision.

## Consequences

- A merged task is an ordinary code task: one branch, one PR, the normal
  readiness gate. Nothing downstream (PR loop, worktree cleanup, epic graph)
  needed a new case.
- The sources keep their history, their outcome and their PR link as archived
  rows, reachable with "Show done & archived" and linked from the merged row.
- A source whose PR is still open stops being watched by the PR loop (archived
  tasks are not PR-synced), which is intended: the merged task owns the topic.
  The digest asks the agent to say in the merged PR what supersedes the older
  ones instead of closing them silently.
- Merging is not a git operation. Corral never runs `git merge` or cherry-picks;
  the agent decides how to combine the branches, which keeps multi-repo and
  uncommitted-worktree cases out of Corral.
- The prompt grows: a merge of twelve tasks is capped at 16 000 characters, with
  each source clipped and the truncation stated.

## Alternatives

- **Fold the sources into an existing task's prompt**: fewer rows, but it
  rewrites a description the human already approved, and the task may be
  dispatched, so its prompt is no longer what the running agent was told.
- **An LLM-written summary of the transcripts**: richer than the digest, but it
  costs a call, is not reproducible, and can invent work. The handoffs and the
  history Corral already stores are the agent's own words.
- **Inject the digest at dispatch like the multi-repo contract**: keeps the
  description short, but the human can no longer read or fix what the agent
  receives, and a merge of merges would lose the earlier digest.
- **A `parent_task_id`/`children` tree instead of two columns**: closer to the
  spec→children shape, but a merge is many-to-one with no ordering, and the spec
  tree already means something else (ADR 0023).
