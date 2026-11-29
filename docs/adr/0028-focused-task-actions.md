# Keep task review surfaces focused

Status: Proposed

## Context

Inbox reports, in-progress tasks and task rows grew a row of secondary controls:
History, Copy Markdown, Download .md and a Previews toggle with thumbnails and
artifact badges. The text-selection pill also appeared on any substantial quote,
including inbox reports and plan sections, although a new task should start from
the task description under review. These controls compete with the decisions the
human is on the page to make, and the preview strip needed an API route serving
stored attachment bytes back to the browser (ADR 0025).

## Decision

A new task is offered only when both ends of the selection stay inside one task
description, marked `data-task-description`. An active plan revision keeps its
inline **Comment** action, but a plan quote cannot spawn a task. History and copy
sit behind one overflow menu on task rows and inbox details; the primary actions
stay visible. The redacted evidence export copies to the clipboard only: no
`.md` download. Row previews, artifact badges, the lightbox and the attachment
byte route are removed; task attachments are still stored and sent to agents at
dispatch.

This supersedes the export actions in [ADR 0025](0025-redacted-evidence-export.md).

## Alternatives and trade-offs

- **Keep every action visible**: one click less, but the action row dominates
  narrow panes and a fresh PR or question is read among unrelated controls.
- **Offer the selection pill everywhere**: more entry points, but a report quote
  is evidence about a task, not the task description itself, and plan revisions
  already have their own comment action.
- **Keep Download .md and previews**: a local file and image browsing in the
  list, at the cost of another browser download path, a byte-serving endpoint
  and persistent list noise. Copying keeps the export in the clipboard, where
  the human decides the destination. Superseded ADR 0025 explains the redaction
  rules, which are unchanged.
