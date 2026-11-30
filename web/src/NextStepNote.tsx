// The human's own starting point for one inbox item: the decision it needs and
// one line saying where to resume (docs/superpowers/specs/2026-11-30-inbox-
// focus-study.md). Only the human writes it — nothing suggests or fills it in,
// so a wrong guess never stands in for the reader's own intent. The note is
// stored on the item and cleared once the item is answered or archived.

import { useState } from "react";
import type { KeyboardEvent } from "react";
import { api } from "./api";
import type { Item } from "./types";
import { Spinner } from "./ui";
import { errText } from "./util";

export function NextStepNote({ item, onSaved }: { item: Item; onSaved: (updated: Item) => void }) {
  const [decision, setDecision] = useState(item.decision ?? "");
  const [step, setStep] = useState(item.next_step ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentDecision = (item.decision ?? "").trim();
  const currentStep = (item.next_step ?? "").trim();
  const dirty = decision.trim() !== currentDecision || step.trim() !== currentStep;

  const save = async () => {
    if (busy || !dirty) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const updated = await api.saveNextStep(item.id, { decision: decision.trim(), next_step: step.trim() });
      setDecision(updated.decision ?? "");
      setStep(updated.next_step ?? "");
      setSaved(true);
      onSaved(updated);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (ev: KeyboardEvent<HTMLInputElement>) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void save();
    }
  };

  return (
    <div className="next-step-note">
      <div className="next-step-note-head">
        <span className="next-step-note-title">Next step</span>
        <span className="muted" title="Kept on the item until you answer or archive it">The decision this asks you for, then one action.</span>
      </div>
      <label className="next-step-field">
        <span className="next-step-label">Decision</span>
        <input
          className="next-step-input"
          value={decision}
          placeholder="Can I confirm Friday's launch?"
          maxLength={500}
          onChange={(e) => { setDecision(e.target.value); setSaved(false); }}
          onKeyDown={onKeyDown}
        />
      </label>
      <label className="next-step-field">
        <span className="next-step-label">First action</span>
        <input
          className="next-step-input"
          value={step}
          placeholder="Check whether support cover is confirmed"
          maxLength={500}
          onChange={(e) => { setStep(e.target.value); setSaved(false); }}
          onKeyDown={onKeyDown}
        />
      </label>
      <div className="next-step-foot">
        <button type="button" className="btn" onClick={() => void save()} disabled={busy || !dirty}>
          {busy ? <Spinner /> : null}
          {busy ? "Saving…" : "Save step"}
        </button>
        {saved && !dirty ? <span className="inline-ok" role="status">Saved — it comes back with this item.</span> : null}
        {error ? <span className="inline-error" role="alert">{error}</span> : null}
      </div>
    </div>
  );
}
