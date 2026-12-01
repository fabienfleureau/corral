// A deliberate reminder: pick an exact time and leave a note. Unlike the
// preset snooze, this is not read as putting the work off (ADR 0033), so it is
// offered on both inbox items and tasks.

import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { defaultReminderTime, errText, fromDateTimeLocal, toDateTimeLocal } from "./util";

export function ReminderDialog({
  kind,
  id,
  title,
  untilMs,
  note,
  onSaved,
  onClose,
}: {
  /** Which entity the reminder belongs to. */
  kind: "item" | "task";
  id: string;
  /** What the reminder is for, shown in the heading. */
  title: string;
  /** The reminder already set, if any. */
  untilMs?: number | null;
  note?: string | null;
  onSaved: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const headingId = useId();
  const whenId = useId();
  const noteId = useId();
  const [when, setWhen] = useState(() => toDateTimeLocal(untilMs && untilMs > Date.now() ? untilMs : defaultReminderTime()));
  const [text, setText] = useState(note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const save = async (value: number | null) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (kind === "item") await api.remindItem(id, value, text.trim() || null);
      else await api.remindTask(id, value, text.trim() || null);
      onSaved();
      onClose();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    const ms = fromDateTimeLocal(when);
    if (ms === null) return setError("Pick a date and time.");
    if (ms <= Date.now()) return setError("Pick a time in the future.");
    void save(ms);
  };

  return (
    <dialog ref={dialogRef} className="artifact-dialog reminder-dialog" aria-labelledby={headingId} onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <div className="history-head">
          <div>
            <h2 id={headingId} className="history-title">Remind me</h2>
            <p className="history-sub">{title}</p>
          </div>
          <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
        </div>
        <div className="artifact-dialog-body">
          <label className="field" htmlFor={whenId}>
            <span>When</span>
            <input
              id={whenId}
              type="datetime-local"
              value={when}
              onChange={(event) => setWhen(event.target.value)}
              required
            />
          </label>
          <label className="field" htmlFor={noteId}>
            <span>Note (optional)</span>
            <textarea
              id={noteId}
              rows={3}
              maxLength={500}
              placeholder="What are you waiting for?"
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          {error ? <div className="inline-error">{error}</div> : null}
        </div>
        <div className="form-foot artifact-dialog-foot">
          {untilMs ? (
            <button type="button" className="btn" disabled={busy} onClick={() => void save(null)}>
              Clear reminder
            </button>
          ) : null}
          <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Saving…" : "Set reminder"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
