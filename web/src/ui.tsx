// Small shared presentational components.

import type { ReactNode } from "react";
import type { Item } from "./types";

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner-wrap">
      <span className="spinner" aria-hidden="true" />
      {label ? <span className="spinner-label">{label}</span> : null}
    </span>
  );
}

const iconPaths: Record<Item["kind"], ReactNode> = {
  amendment: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </>
  ),
  launch: (
    <>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </>
  ),
  question: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.2 9.2a2.8 2.8 0 0 1 5.5.9c0 1.9-2.8 2.4-2.8 4" />
      <path d="M12 17.2h.01" />
    </>
  ),
  pr: (
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="18" r="2.5" />
      <path d="M6 8.5V21" />
      <path d="M15 6h1a2 2 0 0 1 2 2v7.5" />
    </>
  ),
  plan: (
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <circle cx="12" cy="18" r="2.5" />
      <path d="M6 8.5v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-2" />
      <path d="M12 13.5v2" />
    </>
  ),
  agreement: (
    <>
      <path d="M9 11l3 3L22 4" />
      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
    </>
  ),
  digest: (
    <>
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <path d="M14 3v6h6" />
      <path d="M8 13h8" />
      <path d="M8 17h6" />
    </>
  ),
  escalation: (
    <>
      <path d="M12 3 2.5 20h19L12 3Z" />
      <path d="M12 9.5v4.5" />
      <path d="M12 17.2h.01" />
    </>
  ),
  wait: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
};

export function KindIcon({ kind }: { kind: Item["kind"] }) {
  return (
    <svg
      className={`kind-icon kind-${kind}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {iconPaths[kind]}
    </svg>
  );
}

export function RefreshIcon() {
  return (
    <svg
      className="refresh-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
      <path d="M16 16h5v5" />
    </svg>
  );
}

/** One item at a time: a target, so the inbox view reads at a glance. */
export function FocusIcon() {
  return (
    <svg
      className="focus-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  );
}

/** Stroke icons that stand in for a button label when the pane is too narrow
 *  for labels. Hidden by default; the narrow container query in styles.css
 *  swaps them for the label. */
const actionIconPaths: Record<string, ReactNode> = {
  acknowledge: <path d="m4.5 12.5 4.5 4.5L19.5 6.5" />,
  archive: (
    <>
      <rect x="3" y="4" width="18" height="4.5" rx="1.2" />
      <path d="M5 8.5V19a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19V8.5" />
      <path d="M10 12.5h4" />
    </>
  ),
  snooze: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
};

export function ActionIcon({ name }: { name: string }) {
  return (
    <svg
      className="btn-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {actionIconPaths[name] ?? null}
    </svg>
  );
}

export function ExternalLinkIcon() {
  return (
    <svg
      className="ext-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
    </svg>
  );
}

/** The Jira ticket a task was imported from. A null key/url (hand-created
 *  task) renders nothing, so callers can mount it unconditionally. Rows are
 *  clickable: the click on the link must not also select the row. */
export function JiraPill({ jiraKey, jiraUrl }: { jiraKey: string | null | undefined; jiraUrl: string | null | undefined }) {
  if (!jiraKey || !jiraUrl) return null;
  return (
    <a
      href={jiraUrl}
      target="_blank"
      rel="noreferrer"
      className="jira-pill"
      title={`Jira ticket ${jiraKey}`}
      onClick={(e) => e.stopPropagation()}
    >
      {jiraKey}
      <ExternalLinkIcon />
    </a>
  );
}

export function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`chevron ${open ? "chevron-open" : ""}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

export type CalloutTone = "warn" | "danger" | "tip" | "insight";

const calloutIcons: Record<CalloutTone, ReactNode> = {
  warn: (
    <>
      <path d="M12 3.5 2.8 19.5h18.4L12 3.5Z" />
      <path d="M12 10v4" />
      <path d="M12 17h.01" />
    </>
  ),
  danger: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5" />
      <path d="M12 16.5h.01" />
    </>
  ),
  tip: (
    <>
      <path d="M9 18h6" />
      <path d="M10 21h4" />
      <path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1 2V16h5.2v-.2c0-.8.4-1.5 1-2A6 6 0 0 0 12 3Z" />
    </>
  ),
  insight: (
    <>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </>
  ),
};

/** Tinted card with a bordered square icon tile. The icon is decorative: the
 *  message stays in the DOM, and callers keep any live-region role. */
export function Callout({
  tone,
  role,
  className,
  children,
  actions,
}: {
  tone: CalloutTone;
  role?: "alert" | "status";
  className?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className={`callout callout-${tone}${className ? ` ${className}` : ""}`} role={role}>
      <span className="callout-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          {calloutIcons[tone]}
        </svg>
      </span>
      <div className="callout-body">{children}</div>
      {actions ? <div className="callout-actions">{actions}</div> : null}
    </div>
  );
}

export type MetricTone = "neutral" | "ok" | "warn" | "danger" | "accent";

/** Status or metric chip: colored left edge, mono eyebrow, tabular value. */
export function MetricChip({
  label,
  value,
  tone = "neutral",
  title,
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  tone?: MetricTone;
  title?: string;
  className?: string;
}) {
  return (
    <span className={`metric-chip metric-${tone}${className ? ` ${className}` : ""}`} title={title}>
      <span className="metric-chip-label">{label}</span>
      <span className="metric-chip-value">{value}</span>
    </span>
  );
}
