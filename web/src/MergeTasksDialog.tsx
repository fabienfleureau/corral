// Merge several tasks opened on one topic into a single task. The form names
// the merged task, says in the human's words what the merge is for, and decides
// whether the sources are archived. The digest of what each source did is built
// by the server (server/task-merge.ts) and lands in the merged description, so
// it can be read and edited before the task is dispatched.

import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { hasLiveSession, mergeFormTitle, taskRowLabel } from "./task-merge";
import type { Task } from "./types";
import { errText } from "./util";

const STATUS_LABEL: Record<Task["status"], string> = {
  open: "not started",
  dispatched: "running",
  done: "done",
  archived: "archived",
};

export function MergeTasksDialog({ tasks, onClose, onMerged }: {
  /** The tasks the human selected, in any order. */
  tasks: Task[];
  onClose: () => void;
  onMerged: (taskId: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const headingId = useId();
  const titleId = useId();
  const noteId = useId();
  const archiveId = useId();
  // The digest reads oldest first: the list matches it so the human can follow.
  const sources = [...tasks].sort((a, b) => a.created_ms - b.created_ms);
  const [title, setTitle] = useState(() => mergeFormTitle(sources));
  const [note, setNote] = useState("");
  const [archiveSources, setArchiveSources] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const running = sources.filter(hasLiveSession).length;

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await api.mergeTasks({
        ids: sources.map((task) => task.id),
        title: title.trim(),
        prompt: note,
        archive_sources: archiveSources,
      });
      onMerged(result.task.id);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog ref={dialogRef} className="artifact-dialog merge-dialog" aria-labelledby={headingId} onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="history-head">
          <div>
            <h2 id={headingId} className="history-title">Merge {sources.length} tasks</h2>
            <p className="history-sub">One task carries what they did, and you continue from there.</p>
          </div>
          <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
        </div>
        <div className="artifact-dialog-body">
          <div className="merge-sources">
            <span className="field">Merged in this order</span>
            <ol className="merge-source-list">
              {sources.map((task) => (
                <li key={task.id}>
                  <span className="merge-source-label">{taskRowLabel(task)}</span>
                  <span className={`badge status-${task.status}`}>{STATUS_LABEL[task.status]}</span>
                  {task.pr_url ? <span className="badge badge-mute">has a PR</span> : null}
                </li>
              ))}
            </ol>
          </div>

          <label className="field" htmlFor={titleId}>
            Title of the merged task
            <input id={titleId} type="text" value={title} maxLength={200} disabled={busy}
              onChange={(event) => setTitle(event.target.value)} />
          </label>

          <label className="field" htmlFor={noteId}>
            What the merged task is for (optional)
            <textarea id={noteId} rows={3} maxLength={4000} value={note} disabled={busy}
              placeholder="e.g. one PR that lands the search rework: ripgrep, ignore rules and the CLI flag"
              onChange={(event) => setNote(event.target.value)} />
            <small className="muted">
              A summary of what each task did is added below your note when the task is created. You can edit it afterwards.
            </small>
          </label>

          <label className="check-inline" htmlFor={archiveId}>
            <input id={archiveId} type="checkbox" checked={archiveSources} disabled={busy}
              onChange={(event) => setArchiveSources(event.target.checked)} />
            <span>
              Archive the {sources.length} merged tasks
              {running > 0 ? ` and stop ${running === 1 ? "the running one" : `the ${running} running ones`}` : ""}
            </span>
          </label>
          <small className="muted">
            Archived tasks stay readable, with their history and PR links, under “Show done &amp; archived”.
          </small>

          {error ? <div className="inline-error" role="alert">{error}</div> : null}
        </div>
        <div className="form-foot artifact-dialog-foot">
          <button type="button" className="btn" disabled={busy} onClick={() => dialogRef.current?.close()}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Merging…" : "Merge into one task"}</button>
        </div>
      </form>
    </dialog>
  );
}
