# A finished task keeps its omnigent session

Status: Proposed

[ADR 0012](0012-terminal-tasks-release-worktrees.md) removes a task's worktree
once it reaches a terminal state, and recorded the consequence: with the
omnigent backend the only way to free the directory was to delete the session,
so a cleaned task's Omnigent link stopped working. Every question and digest
item carries its session address, and the inbox's "Open conversation" button
opens `<omnigent>/c/<address>` — which then lands on "session not found". A
human reading a done digest asked whether Corral had deleted the session. It
had, and the transcript is what a digest is a summary of.

Corral now keeps the session. Finished-task cleanup asks the backend to release
the worktree instead of destroying it with the session: `releaseWorktree` on the
`WorkerBackend` seam, which omnigent answers with
`PATCH /v1/sessions/{id} {archived: true, delete_worktree: true}`. Omnigent
archives the session after its Undo grace, hides it from the default listing,
keeps it readable at `/c/<address>`, and removes the worktree directory. The
manual `POST /api/tasks/:id/cleanup` follows the same path. `cleanup` (the
session-deleting call) stays on the seam only for a backend that cannot remove a
worktree any other way.

An omnigent too old for `delete_worktree` refuses the PATCH. Corral then archives
the session alone and reports the cleanup as failed, so the worktree stays on
disk and a later sweep retries. It never falls back to deleting the transcript:
losing the agent's reasoning to free disk space is the worse trade.

The open-session route also checks that the session still exists. When it does
not — a session deleted before this change — it answers `gone: true` instead of
a URL, and the inbox says the session is gone. A backend that cannot look a
session up keeps the link: a broken omnigent must not read as data loss.

Alternatives considered: keep deleting (cheap, and destroys the record the
inbox points at), archive without removing the worktree (leaks a checkout per
finished task, the leak ADR 0012 exists to fix), or have Corral run
`git worktree remove` itself (rejected in ADR 0012: it duplicates omnigent's git
ownership and its branch bookkeeping).

Consequences:

- Corral no longer deletes an agent session it dispatched. Archived sessions
  accumulate in omnigent, hidden from its default lists, bounded by omnigent's
  own retention rather than by Corral.
- The local branch stays, because omnigent's archive teardown keeps it; only the
  worktree directory goes. Delivered branches therefore accumulate in the
  repository, and a PR's branch remains checkable after merge.
- A digest or question item keeps a working Omnigent link for as long as the
  session exists.
