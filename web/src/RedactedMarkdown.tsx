// Copy the redacted Markdown built by redacted-export.ts. The text is generated
// here, not read from the DOM, so it is passed in directly; feedback stays
// outside the menu or button so a screen reader announces the same result a
// sighted user sees.

import { useCallback, useEffect, useRef, useState } from "react";

/** Copy-to-clipboard state, shared by the report menu and the history dialog. */
export function useMarkdownCopy(markdown: string) {
  const [status, setStatus] = useState("");
  const lastStatus = useRef("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const report = useCallback((message: string) => {
    // VoiceOver skips a repeated message from the same live region.
    const text = message === lastStatus.current ? `${message}\u00A0` : message;
    lastStatus.current = text;
    setStatus(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus(""), 2500);
  }, []);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      report("Copied");
    } catch {
      report("Copy failed");
    }
  }, [markdown, report]);

  return { copy: () => void copy(), status };
}

/** Kept inside the history dialog, where the action row is not crowded. */
export function CopyMarkdownButton({ markdown }: { markdown: string }) {
  const { copy, status } = useMarkdownCopy(markdown);
  return (
    <span className="redacted-export">
      <button type="button" className="btn" onClick={copy} title="Copy redacted Markdown for Slack, Jira or GitHub">
        Copy Markdown
      </button>
      <span className="redacted-export-status" role="status">{status}</span>
    </span>
  );
}
