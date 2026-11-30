# Inbox focus view: one item, with the human's own next step

Status: Superseded by [ADR 0031](0031-inbox-item-recap-and-handoff.md) for the note this record introduced. The focus view it added still stands.

## Context

[The inbox focus study](../superpowers/specs/2026-11-30-inbox-focus-study.md)
interviewed how a long queue stalls work: seeing the whole list is discouraging
before anything is opened, and a long request has the same effect when the first
step is unclear. It compared a personal note-keeping routine, a guided Corral
view, and agent-prepared first steps, and recorded a resume order: continue what
you started when you can act on it, otherwise open the oldest request still
waiting.

Corral already had the raw parts (per-item snooze, a summary action) but nowhere
to record the reader's intended next step, so a resumed item restarted from
rereading its thread.

## Decision

Add an opt-in focus view to the inbox and a note the human writes on an item.

- `items.decision` and `items.next_step` are additive columns the human fills
  from the item's detail pane; `POST /api/items/:id/next-step` saves one or both
  (max 500 characters each, blank clears). Nothing else writes them, and no
  agent, model or heuristic proposes the text: a plausible suggestion that drops
  a condition would stand in for the reader's own intent.
- Answering, acknowledging, archiving or the agent resuming the item clears the
  note. It is a starting point for one open item, not a record of the work.
- Focus mode (`Focus` in the inbox toolbar, remembered in `corral.inboxFocus`)
  hides the queue and shows one item: the most recently updated one carrying a
  note, then repeatedly snoozed items, then the oldest request. `Skip` passes on
  the item in front for this session without touching it; `Full queue` leaves
  the view. Items the agent is handling and snoozed items stay out.
- The queue also shows a saved next step under the item's title, so resuming does
  not require focus mode.

The study recommends trying the personal routine first and keeping the guided
view as the next experiment. The view therefore ships off by default: the queue
stays the landing view, and the study's five-session trial decides whether it
stays.

## Alternatives and trade-offs

- **Replace the queue on arrival**: every reader would lose the scan, including
  the ones the queue works for, and a hidden deadline elsewhere is easy to miss.
  An escape hatch is not enough for a default that starts wrong.
- **Store the note in browser storage**: cheap, but it would not survive a
  different machine or the desktop app, and the note would vanish with site data
  while the item stayed open.
- **Ask an agent to prepare the decision and first step** (the study's third
  approach): it costs a run per item, including for items that only need a short
  reply, and the study flags a suggestion that quietly omits a condition. Left
  out of this change; it can be added later as a suggestion the human edits.
