// Modal dialog to snapshot a completed `code` task into a BenchmarkSuite.
// Native <dialog> opened with showModal(): browser owns top layer, inert page,
// focus containment, Esc, and focus return (see `dialog` guide).

import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api } from "./api";
import type { BenchmarkSuite, Task } from "./types";
import { Spinner } from "./ui";
import { errText } from "./util";

export function PinBenchmarkDialog({
  task,
  onPinned,
  onClose,
}: {
  task: Task;
  onPinned: (suiteName: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const headingId = useId();
  const [suites, setSuites] = useState<BenchmarkSuite[]>([]);
  const [loading, setLoading] = useState(true);
  const [suiteId, setSuiteId] = useState<string>("");
  const [newSuiteName, setNewSuiteName] = useState("");
  const [title, setTitle] = useState(task.title || "");
  const [baseSha, setBaseSha] = useState("");
  const [checkCommand, setCheckCommand] = useState("");
  const [judgeNotes, setJudgeNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    if ("closedBy" in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const outside = (ev: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
    };
    const down = (ev: PointerEvent) => { pressedOutside = outside(ev); };
    const up = (ev: PointerEvent) => { if (pressedOutside && outside(ev)) dialog.close(); };
    dialog.addEventListener("pointerdown", down);
    dialog.addEventListener("pointerup", up);
    return () => {
      dialog.removeEventListener("pointerdown", down);
      dialog.removeEventListener("pointerup", up);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.listBenchmarkSuites()
      .then((list) => {
        if (cancelled) return;
        setSuites(list);
        setSuiteId(list[0]?.id ?? "__new__");
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(errText(err));
          setLoading(false);
        }
      });
    return () => { cancelled = true; };
  }, []);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    setError(null);
    setBusy(true);
    try {
      let targetSuiteId = suiteId;
      let targetSuiteName = suites.find((s) => s.id === suiteId)?.name ?? "";
      if (suiteId === "__new__") {
        const name = newSuiteName.trim();
        if (!name) throw new Error("Enter a name for the new suite");
        const created = await api.createBenchmarkSuite({ name });
        targetSuiteId = created.id;
        targetSuiteName = created.name;
      }
      await api.pinTaskToBenchmark(targetSuiteId, {
        task_id: task.id,
        title: title.trim() || undefined,
        base_sha: baseSha.trim() || undefined,
        check_command: checkCommand.trim() ? checkCommand.trim() : null,
        judge_notes: judgeNotes.trim() || undefined,
      });
      onPinned(targetSuiteName);
    } catch (err: unknown) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="history-dialog bench-dialog"
      aria-labelledby={headingId}
      {...({ closedby: "any" } as Record<string, string>)}
      onClose={onClose}
    >
      <div className="history-head">
        <div>
          <h1 id={headingId} className="bench-dialog-title">Pin task to benchmark suite</h1>
          <p className="muted">Snapshots prompt, attachments, base commit SHA, and reference PR diff.</p>
        </div>
        <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
      </div>
      <form className="history-body bench-dialog-form" onSubmit={submit}>
        {loading ? (
          <div className="muted"><Spinner label="Loading suites…" /></div>
        ) : (
          <>
            <label className="field">
              <span>Benchmark suite</span>
              <select value={suiteId} onChange={(e) => setSuiteId(e.target.value)} autoFocus>
                {suites.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} ({s.task_count ?? 0} tasks)</option>
                ))}
                <option value="__new__">+ Create new suite…</option>
              </select>
            </label>
            {suiteId === "__new__" ? (
              <label className="field">
                <span>New suite name</span>
                <input
                  value={newSuiteName}
                  onChange={(e) => setNewSuiteName(e.target.value)}
                  placeholder="e.g. Core Corral Smoke"
                  required
                />
              </label>
            ) : null}
            <label className="field">
              <span>Task title</span>
              <input value={title} onChange={(e) => setTitle(e.target.value)} required />
            </label>
            <label className="field">
              <span>Base commit SHA (optional — auto-resolved from PR/branch if blank)</span>
              <input value={baseSha} onChange={(e) => setBaseSha(e.target.value)} placeholder="Auto-resolve from PR or base branch" />
            </label>
            <label className="field">
              <span>Check command override (optional — uses repo default if blank)</span>
              <input value={checkCommand} onChange={(e) => setCheckCommand(e.target.value)} placeholder="e.g. npm test && npm run build" />
            </label>
            <label className="field">
              <span>Judge notes (optional task-specific constraints)</span>
              <textarea rows={2} value={judgeNotes} onChange={(e) => setJudgeNotes(e.target.value)} placeholder="e.g. Must not add runtime dependencies" />
            </label>
            {error ? <p className="inline-error" role="alert">{error}</p> : null}
            <div className="form-foot">
              <button type="button" className="btn" onClick={() => dialogRef.current?.close()}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? <Spinner /> : null}
                {busy ? "Pinning…" : "Pin snapshot"}
              </button>
            </div>
          </>
        )}
      </form>
    </dialog>
  );
}
