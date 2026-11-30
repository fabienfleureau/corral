# Forking a task and asking a tangent

Status: Proposed

## Context

Two needs kept coming back on a running task, and both were served by hand:

1. **A second attempt at the same work.** "Do it again, differently", "try this
   on another favorite/harness", "let a second agent have a go and I'll pick the
   better PR". The human copied the description, retyped it, and lost the state
   the first agent had reached. The pieces to resume exist on the task: its
   description, its branch, its PR and the agent's latest `handoff`.
2. **A side question about the work in progress.** "Does the retry helper
   already back off on 429?" Typing that into the coding session costs it its
   context, mixes a question with the change in flight, and the answer is then
   buried in a transcript the human never reads.

Corral had no relation between tasks other than `repeat_of`/`retry_of` (label
heuristics) and the merge (ADR 0030, many-to-one into one deliverable).

## Decision

Two new actions, both creating an **ordinary task** with a link back to the
source. Neither mutates the source's prompt, branch or session.

**Fork task** — `POST /api/tasks/:id/fork` creates a `code` task with
`forked_from` = the source, the same `repo_path`, and `base_branch` = the
source's own `branch` (its `base_branch` when it has none), so it branches from
the work in progress in a sibling worktree and opens its own PR. Its prompt is
built at creation (`forkPrompt()` in `server/task-fork.ts`): the human's note, a
record of the source (state, branch, PR, what was asked, its `handoff`) framed
as earlier work rather than instructions, then the rule that the original branch
and PR must be left alone. The harness can be switched to compare; the source's
`agent`/`model`/`reasoning` are not carried over to a different harness.

**Ask a tangent** — `POST /api/tasks/:id/tangent` creates a read-only `ops` task
with `tangent_of` = the source and `repo_path` = the source's live
`worktree_path` when it still exists (uncommitted work included), else its
`repo_path`. No branch, no worktree of its own, no PR. Its prompt is the
question plus the source's context (`tangentPrompt()`); the read-only rule is the
dispatch convention `skills/tangent.md`, which replaces `skills/ops.md` for a
task with `tangent_of`. It is dispatched immediately so the answer arrives in the
inbox as a new item.

Both prompts are written into the created task's description, like a merge, so
the human reads and edits what the agent will get. Both are refused for a task
with no `repo_path`; the source gets a history line and nothing else.

## Consequences

- A fork is a normal code task: one branch, one PR, the normal readiness gate and
  worktree cleanup. A tangent is a normal ops task: no PR, reports back. Neither
  added a case downstream (PR loop, cleanup, epic graph, Jira sync).
- The two links are single columns (`forked_from`, `tangent_of`), shown as
  badges on the row and as a line in the source's history. There is no children
  list to keep in sync and no tree to render.
- A fork of a task whose branch was never pushed resolves that branch locally
  (`worktreeBase()` already falls back to a local ref), so forking works on an
  open task as well as a dispatched one.
- A tangent reads the live worktree, so its answer reflects uncommitted work —
  which is usually the point. If the worktree was cleaned up it falls back to the
  repo folder and says so in its prompt.
- A tangent is read-only by convention, not by sandbox: nothing stops the agent
  from editing a file. It is a small ops task on the same folder, and the
  alternative (a separate checkout, or a permission sandbox per harness) costs
  more than the risk of a stray edit by a task asked one question.
- Cost: a tangent starts a session. Asking three side questions starts three.

## Alternatives

- **Reply inside the running session** (`POST /api/tasks/:id/instruct`): no new
  task, but it is the pollution the human wants to avoid, and the answer lands in
  a transcript instead of the inbox.
- **A tangent as a `question` item only, with no task**: cheaper, but the answer
  has to come from somewhere, and items have no agent, no history and no
  worktree.
- **A fork that reuses the source's branch**: no second worktree to manage, but
  the two attempts then fight over one branch and one PR, which is exactly what
  comparing them needs to avoid.
- **A children list on the source** (`fork_ids`, `tangent_ids`): renders a tree
  without a query, but adds a second source of truth to keep in sync on delete,
  merge and archive. The row badge plus the history line answer the same question.
- **Fork from the default branch instead of the source's branch**: simpler to
  explain, but throws away the state the first agent reached — the reason to
  fork rather than start a new task.
