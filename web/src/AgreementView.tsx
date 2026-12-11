// Agreement review card for unified Interview tasks (ADR 0042).
// Displays settled decisions grouped by domain, out-of-scope, risks,
// dynamic exit selector (Finish / Write docs / Generate plan / Build directly),
// optional harness/model override, and Request changes.

import { useEffect, useState } from "react";
import { api } from "./api";
import type { AgreementDecision, AgreementExit, Item, Task, TaskAgreement, WorkspaceMode } from "./types";
import { Markdown } from "./markdown";
import { Callout, Spinner } from "./ui";
import { errText } from "./util";

const EXIT_LABELS: Record<AgreementExit, string> = {
  finish: "Finish (discussion only)",
  docs: "Write docs",
  plan: "Generate plan",
  build: "Build directly",
};

const DECIDED_BY_LABEL: Record<AgreementDecision["decided_by"], string> = {
  human: "human",
  recommended: "recommended",
  delegated: "delegated",
};

function availableExitsForMode(mode: WorkspaceMode | null | undefined): AgreementExit[] {
  if (mode === "folder") return ["finish", "docs"];
  if (mode === "multi-repo") return ["finish", "docs", "plan"];
  return ["finish", "docs", "plan", "build"];
}

export function AgreementView({
  item,
  task,
  availableTargets,
  onConfirmed,
  onChangesRequested,
}: {
  item: Item;
  task: Task;
  availableTargets: string[];
  onConfirmed: (next: AgreementExit) => void;
  onChangesRequested: (updatedItem: Item | null) => void;
}) {
  const [agreement, setAgreement] = useState<TaskAgreement | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nextExit, setNextExit] = useState<AgreementExit>("build");
  const [overrideTarget, setOverrideTarget] = useState("");
  const [overrideModel, setOverrideModel] = useState("");
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [changeNote, setChangeNote] = useState("");
  const [changeBusy, setChangeBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const exits = availableExitsForMode(task.workspace_mode);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setNotice(null);
    api.getAgreements(task.id)
      .then((res) => {
        if (cancelled) return;
        setAgreement(res.current);
        const preferred = res.current?.chosen_next ?? res.current?.recommended_next;
        if (preferred && exits.includes(preferred)) {
          setNextExit(preferred);
        } else {
          setNextExit(exits.includes("build") ? "build" : exits.includes("plan") ? "plan" : "finish");
        }
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errText(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [task.id, item.updated_ms]);

  if (loading && !agreement) {
    return <div className="pane-note"><Spinner label="Loading agreement…" /></div>;
  }

  if (loadError && !agreement) {
    return (
      <div className="agreement-view">
        <Callout tone="danger" role="alert">{loadError}</Callout>
        <Markdown text={item.body} className="body-text" />
      </div>
    );
  }

  if (!agreement) {
    return <Markdown text={item.body} className="body-text" />;
  }

  const byDomain = new Map<string, AgreementDecision[]>();
  for (const d of agreement.decisions) {
    const list = byDomain.get(d.domain) ?? [];
    list.push(d);
    byDomain.set(d.domain, list);
  }

  const confirm = async () => {
    if (confirmBusy) return;
    setConfirmBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.confirmAgreement(task.id, {
        next: nextExit,
        ...(overrideTarget.trim() ? { target: overrideTarget.trim() } : {}),
        ...(overrideModel.trim() ? { model: overrideModel.trim() } : {}),
      });
      setNotice(`Confirmed Agreement v${agreement.version} → ${EXIT_LABELS[nextExit]}.`);
      onConfirmed(nextExit);
    } catch (err) {
      setError(errText(err));
    } finally {
      setConfirmBusy(false);
    }
  };

  const requestChanges = async () => {
    if (!changeNote.trim() || changeBusy) return;
    setChangeBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.requestAgreementChanges(task.id, changeNote.trim());
      setChangeNote("");
      setNotice(`Requested changes (sent to ${res.sent_to}).`);
      onChangesRequested(res.item);
    } catch (err) {
      setError(errText(err));
    } finally {
      setChangeBusy(false);
    }
  };

  const showOverrides = nextExit === "docs" || nextExit === "build";

  return (
    <div className="agreement-view">
      <div className="agreement-header">
        <span className="badge badge-stage stage-agreement">Agreement v{agreement.version}</span>
        {agreement.chosen_next ? (
          <span className="badge badge-ready">Confirmed → {EXIT_LABELS[agreement.chosen_next]}</span>
        ) : null}
      </div>
      <h3 className="agreement-headline">{agreement.headline}</h3>

      {byDomain.size > 0 ? (
        <section className="plan-section">
          <h4 className="plan-section-heading">Settled decisions</h4>
          <div className="agreement-domains">
            {Array.from(byDomain.entries()).map(([domain, list]) => (
              <div key={domain} className="agreement-domain-group">
                <div className="agreement-domain-title">{domain}</div>
                <ul className="agreement-decision-list">
                  {list.map((d, i) => (
                    <li key={i}>
                      <span>{d.summary}</span>
                      <span className={`badge badge-decided-${d.decided_by}`}>{DECIDED_BY_LABEL[d.decided_by]}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {agreement.out_of_scope.trim() ? (
        <section className="plan-section">
          <h4 className="plan-section-heading">Out of scope</h4>
          <Markdown text={agreement.out_of_scope} className="body-text" />
        </section>
      ) : null}

      {agreement.risks.trim() ? (
        <section className="plan-section">
          <h4 className="plan-section-heading">Risks</h4>
          <Markdown text={agreement.risks} className="body-text" />
        </section>
      ) : null}

      {notice ? <Callout tone="tip" role="status">{notice}</Callout> : null}
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}

      {item.status === "open" ? (
        <div className="agreement-actions">
          <div className="agreement-confirm-row">
            <label className="field">
              <span>Next step</span>
              <select value={nextExit} onChange={(e) => setNextExit(e.target.value as AgreementExit)} disabled={confirmBusy}>
                {exits.map((ex) => (
                  <option key={ex} value={ex}>{EXIT_LABELS[ex]}</option>
                ))}
              </select>
            </label>
            {showOverrides ? (
              <div className="plan-approve-overrides">
                <select
                  aria-label="Override harness"
                  value={overrideTarget}
                  onChange={(e) => setOverrideTarget(e.target.value)}
                  disabled={confirmBusy}
                >
                  <option value="">Harness: {task.target || "default"}</option>
                  {availableTargets.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
                <input
                  aria-label="Override model"
                  value={overrideModel}
                  onChange={(e) => setOverrideModel(e.target.value)}
                  placeholder={task.model ? `Model: ${task.model}` : "Model (optional)"}
                  disabled={confirmBusy}
                />
              </div>
            ) : null}
            <button type="button" className="btn btn-primary" disabled={confirmBusy} onClick={() => void confirm()}>
              {confirmBusy ? <Spinner /> : null}
              {confirmBusy ? "Confirming…" : `Confirm & ${EXIT_LABELS[nextExit]}`}
            </button>
          </div>

          <details className="context-drawer">
            <summary>Request changes to Agreement</summary>
            <div className="agreement-changes-body">
              <textarea
                rows={3}
                value={changeNote}
                onChange={(e) => setChangeNote(e.target.value)}
                placeholder="What should be revisited in the interview or Agreement?"
                disabled={changeBusy}
              />
              <button type="button" className="btn" disabled={changeBusy || !changeNote.trim()} onClick={() => void requestChanges()}>
                {changeBusy ? <Spinner /> : null}
                {changeBusy ? "Sending…" : "Send feedback"}
              </button>
            </div>
          </details>
        </div>
      ) : null}
    </div>
  );
}
