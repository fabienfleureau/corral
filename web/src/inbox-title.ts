import type { Item, SessionInfo } from "./types.js";

// Corral composes a PR item title as "PR <gate status>: <pr title>" so API
// consumers see the gate in one string. The inbox row and its detail header
// already render that status as a badge, so the title drops it here instead of
// repeating it. Terminal states stay: "PR merged: …" has no badge to carry the
// outcome.
const GATE_PREFIX = /^PR (?:ready for review|ready to merge|needs work):\s*/;

/** The item title as the inbox shows it — without the status the badge carries. */
export function itemDisplayTitle(title: string): string {
  return title.replace(GATE_PREFIX, "");
}

export function inboxTitle(item: Pick<Item, "source_ref" | "title">, sessions: Pick<SessionInfo, "address" | "name">[]): string {
  return itemDisplayTitle(sessions.find((session) => session.address === item.source_ref)?.name?.trim() || item.title);
}

function isPermissionElicitation(elicitation: string | null): boolean {
  if (!elicitation) return false;
  try {
    const parsed = JSON.parse(elicitation) as { kind?: unknown };
    return parsed?.kind === "permission";
  } catch {
    return false;
  }
}

export function inboxRowSubtitle(
  item: Pick<Item, "kind" | "status" | "structured" | "ready" | "handling" | "summary" | "body" | "elicitation">,
  opts?: { grillCount?: number; questionCount?: number },
): string {
  switch (item.kind) {
    case "question": {
      const grillCount = opts?.grillCount ?? 0;
      if (grillCount > 0) return `Interview · ${grillCount} ${grillCount === 1 ? "question" : "questions"}`;
      const questionCount = opts?.questionCount ?? 0;
      if (questionCount > 0) return `${questionCount} ${questionCount === 1 ? "question" : "questions"} to answer`;
      if (isPermissionElicitation(item.elicitation)) return "Permission requested";
      if (!item.structured) return "Agent stopped · needs reply";
      return "Question · needs reply";
    }
    case "pr":
      if (item.status === "open") {
        if (item.handling === 1) return "PR · agent working";
        if (item.ready === 1) return item.summary === "ready to merge" ? "PR · ready to merge" : "PR · ready for review";
        return "PR · needs work";
      }
      return "Pull request";
    case "plan":
      return item.handling === 1 ? "Plan · agent revising" : "Plan · awaiting approval";
    case "launch":
      return "Ready to launch";
    case "amendment":
      return "Jira amendment · review";
    case "escalation":
      return "Epic agent · needs answer";
    case "digest":
      return "Digest";
    case "wait":
      return "Waiting";
    default: {
      const kind: string = item.kind;
      return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : "";
    }
  }
}
