# Inbox items carry an agent recap and can be handed off

Status: Accepted — agreed with the human on 2026-12-01, before implementation.
The code follows in a separate task.

## Context

[The inbox focus study](../superpowers/specs/2026-11-30-inbox-focus-study.md)
dealt with the two points where an inbox session stalls: the whole queue before
anything is opened, and a long request with no obvious first move. It answered
the second with a note the human writes — the decision the item asks for and the
first action to take — shipped with the focus view in
[ADR 0029](0029-inbox-focus-view.md).

The note does not survive a complicated item. The expensive part there is not
choosing a first action but rebuilding the context already established, and the
honest move is often to hand the item to an agent. A note asks the human to
write the cheapest part and carries none of the expensive one. It also went
unused: no item in the human's database ever carried a note.

## Decision

An item carries an **agent recap** and can be **handed off**:

- `items.recap` holds a reconstruction of the thread — what the item asks, what
  has been established, what is pending, and the state of the linked task and
  PR. It is generated when the item is opened, cached against a fingerprint of
  the thread, labelled when the thread has moved on since, and regenerated on
  demand. It describes; it never proposes, ranks or speaks in the reader's voice.
- The recap covers `question` and `digest` items that the agent is not handling.
  `pr` items already show checks and threads; `launch` and `amendment` already
  carry their own actions.
- A wrong recap is corrected by **That's not it** plus one line that steers the
  regeneration. The line is not stored: it lives for one request.
- The recap is cleared when the item is answered, acknowledged or archived. It
  is a starting point for an open item, not a record of the work.
- **Hand off** has an agent write a task prompt from the item body, the recap and
  an optional intent line. The human reviews and edits that draft and presses
  **Dispatch**; nothing is dispatched unread. The dispatched prompt carries the
  recap explicitly labelled as an agent reconstruction to verify.
- Handoff is offered only when no agent is running on the item: a live session
  already has its reply path, and a second task there would put two runs on the
  same subject.
- On dispatch the item is resolved and a snapshot of the recap and the final
  prompt is written into the task's events, so the link from question to work
  survives.
- `items.touched_ms` replaces the note as the focus view's "started" signal. It
  is written by snoozing, replying or handing off — never by opening — and the
  focus order becomes: touched most recently, then repeatedly snoozed, then the
  oldest waiting.
- The note leaves the interface and its route is removed. `items.decision` and
  `items.next_step` stay in the schema, unused, with no backfill.

## Alternatives and trade-offs

- **Keep the human's note, add the recap beside it**: two fields asking the human
  for the same thing, and the note's real problem — writing the cheapest part —
  stays. The trial that was meant to settle the note never ran: no item carried
  one.
- **Let the recap be dispatched as the prompt**: zero writing, but an unread
  agent text becomes the task's brief, which is the failure 0029 warned about.
  The draft step costs one review and removes that failure.
- **Offer handoff on items with a live agent too**: convenient, but two sessions
  on one subject cannot be reconciled, and the item's reply box already reaches
  that agent.
- **Store the recap permanently and keep it after the item closes**: it would
  read as an account of the work. The task's events already hold that, and a
  stale recap kept next to a closed item invites answering from it.
- **Generate recaps for every item kind**: `pr`, `launch` and `amendment` panes
  already state their facts verbatim; a recap there is an assistant call and a
  text to verify for information already on screen.

## Consequences

Corral's own assistant command is called once per opened item, so the inbox now
depends on it for something other than **Summarize**; a slow or missing
assistant degrades the pane, not the item. The inbox gains a way to create work:
an item can become a task, which `docs/architecture.md` records as a new flow. A
recap that reads well and is wrong remains possible; the correction line and the
dispatch snapshot bound it but do not remove it. Snoozing now counts as having
started an item, a deliberate departure from the first study.

Implementation: [PR #273](https://github.com/fabienfleureau/corral/pull/273)
removes the detail-pane form, its queue line, the browser call and the
`next-step` route. The columns stay in the schema, unused; the focus order still
reads them until `touched_ms` lands with the recap.

Design spec:
[2026-12-01-inbox-item-recap-study.md](../superpowers/specs/2026-12-01-inbox-item-recap-study.md).
