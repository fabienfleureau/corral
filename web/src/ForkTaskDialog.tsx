// Fork a task: a second attempt at the same work, on its own branch and PR, in
// a sibling worktree. The form names it, says in the human's words what the
// fork is for, and picks the harness to compare — the prompt itself is built by
// the server (server/task-fork.ts) from the source description and handoff.

import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { forkBaseBranchLabel, forkBlockedReason, forkFormTitle, taskLabelOf } from "./task-fork";
import type { Task } from "./types";
import { errText } from "./util";

export function ForkTaskDialog({ source, onClose, onDone }: {
  source: Task;
  onClose: () => void;
  /** Called with the new task's id once it exists (and its dispatch result). */
  onDone: (taskId: string, dispatchError: string | null) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const headingId = useId();
  const titleId = useId();
  const harnessId = useId();
  const noteId = useId();
  const dispatchId = useId();
  const [title, setTitle] = useState(() => forkFormTitle(source));
  const [note, setNote] = useState("");
  const [target, setTarget] = useState(source.target);
  const [harnesses, setHarnesses] = useState<string[]>([]);
  const [dispatch, setDispatch] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const blocked = forkBlockedReason(source);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    api.listHarnesses()
      .then((res) => setHarnesses(res.harnesses.map((h) => h.harness)))
      .catch(() => undefined);
  }, []);

  const submit = async () => {
    if (busy || blocked) return;
    setBusy(true);
    setError("");
    try {
      const { task } = await api.forkTask(source.id, {
        title: title.trim(),
        prompt: note,
        ...(target && target !== source.target ? { target } : {}),
      });
      let dispatchError: string | null = null;
      if (dispatch) {
        try {
          await api.dispatchTask(task.id, { use_worktree: true });
        } catch (err) {
          dispatchError = errText(err);
        }
      }
      onDone(task.id, dispatchError);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog ref={dialogRef} className="artifact-dialog fork-dialog" aria-labelledby={headingId} onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="history-head">
          <div>
            <h2 id={headingId} className="history-title">Fork this task</h2>
            <p className="history-sub">A second attempt on its own branch and PR, next to the original.</p>
          </div>
          <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
        </div>
        <div className="artifact-dialog-body">
          <p className="fork-source">
            Forking <strong>{taskLabelOf(source)}</strong>, branching from <span className="mono">{forkBaseBranchLabel(source)}</span>.
          </p>

          <label className="field" htmlFor={titleId}>
            Title of the fork
            <input id={titleId} type="text" value={title} maxLength={200} disabled={busy}
              onChange={(event) => setTitle(event.target.value)} />
          </label>

          <label className="field" htmlFor={noteId}>
            What this attempt should do differently (optional)
            <textarea id={noteId} rows={3} maxLength={4000} value={note} disabled={busy}
              placeholder="e.g. same rework, but keep the existing CLI flags and skip the ignore rules"
              onChange={(event) => setNote(event.target.value)} />
            <small className="muted">
              Left empty, the fork restates the original work. The original description and its latest handoff are added
              below your note when the task is created, and you can edit it afterwards.
            </small>
          </label>

          <label className="field" htmlFor={harnessId}>
            Harness to compare on
            <select id={harnessId} value={target} disabled={busy} onChange={(event) => setTarget(event.target.value)}>
              {[...new Set([source.target, ...harnesses].filter(Boolean))].map((harness) => (
                <option key={harness} value={harness}>
                  {harness}{harness === source.target ? " (same as the original)" : ""}
                </option>
              ))}
            </select>
          </label>

          <label className="check-inline" htmlFor={dispatchId}>
            <input id={dispatchId} type="checkbox" checked={dispatch} disabled={busy}
              onChange={(event) => setDispatch(event.target.checked)} />
            <span>Start it now in a sibling worktree</span>
          </label>
          <small className="muted">
            The original task keeps its branch, its worktree and its PR. Both stay readable so you can compare them.
          </small>

          {blocked ? <div className="inline-error" role="alert">{blocked}</div> : null}
          {error ? <div className="inline-error" role="alert">{error}</div> : null}
        </div>
        <div className="form-foot artifact-dialog-foot">
          <button type="button" className="btn" disabled={busy} onClick={() => dialogRef.current?.close()}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || blocked !== null}>
            {busy ? "Forking…" : dispatch ? "Fork and start" : "Create fork"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
