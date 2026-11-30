// Ask a tangent: one side question answered next to a task, not in it. Corral
// opens a read-only ops task on the task's folder (or live worktree) and starts
// it, so the answer arrives in the inbox and the coding session keeps its
// context. The prompt and the read-only convention are the server's job
// (server/task-fork.ts, skills/tangent.md).

import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { hasLiveSession, MAX_TANGENT_QUESTION, tangentQuestionError, tangentReadPath, taskLabelOf } from "./task-fork";
import type { Task } from "./types";
import { errText } from "./util";

export function TangentDialog({ source, onClose, onDone }: {
  source: Task;
  onClose: () => void;
  /** Called with the new task's id and, when its dispatch failed, the reason. */
  onDone: (taskId: string, dispatchError: string | null) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const headingId = useId();
  const questionId = useId();
  const dispatchId = useId();
  const [question, setQuestion] = useState("");
  const [dispatch, setDispatch] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const blocked = tangentQuestionError(question, source);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const submit = async () => {
    if (busy) return;
    if (blocked) {
      setError(blocked);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await api.askTangent(source.id, { question, dispatch });
      onDone(res.task.id, res.dispatch_error);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog ref={dialogRef} className="artifact-dialog tangent-dialog" aria-labelledby={headingId} onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="history-head">
          <div>
            <h2 id={headingId} className="history-title">Ask a tangent</h2>
            <p className="history-sub">A side question answered next to the task, without touching its session.</p>
          </div>
          <button className="btn" type="button" onClick={() => dialogRef.current?.close()}>Close</button>
        </div>
        <div className="artifact-dialog-body">
          <p className="tangent-source">
            About <strong>{taskLabelOf(source)}</strong>, read-only in <span className="mono">{tangentReadPath(source)}</span>
            {hasLiveSession(source) ? " — the live worktree, uncommitted work included." : "."}
          </p>

          <label className="field" htmlFor={questionId}>
            Your question
            <textarea id={questionId} rows={4} maxLength={MAX_TANGENT_QUESTION} value={question} disabled={busy}
              placeholder="e.g. does the existing retry helper already back off on 429, or do I need to add that?"
              onChange={(event) => setQuestion(event.target.value)} />
            <small className="muted">
              The agent reads the code and answers in the inbox. It cannot edit files, commit, push or open a PR, so the
              coding session's context stays on the code.
            </small>
          </label>

          <label className="check-inline" htmlFor={dispatchId}>
            <input id={dispatchId} type="checkbox" checked={dispatch} disabled={busy}
              onChange={(event) => setDispatch(event.target.checked)} />
            <span>Start it now</span>
          </label>

          {error ? <div className="inline-error" role="alert">{error}</div> : null}
        </div>
        <div className="form-foot artifact-dialog-foot">
          <button type="button" className="btn" disabled={busy} onClick={() => dialogRef.current?.close()}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || blocked !== null}>
            {busy ? "Asking…" : dispatch ? "Ask and start" : "Create the tangent"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
