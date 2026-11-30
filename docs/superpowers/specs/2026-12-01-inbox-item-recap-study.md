# Resuming or handing off a complicated inbox item

Status: agreed with the human on 2026-12-01, after
[the inbox focus study](2026-11-30-inbox-focus-study.md) shipped as
[ADR 0029](../adr/0029-inbox-focus-view.md). This study keeps the focus view and
replaces the note it introduced. Implementation follows in a separate task;
[ADR 0031](../adr/0031-inbox-item-recap-and-handoff.md) records the decision.

## What the first study got wrong

The focus study placed two stalls in the inbox: the whole queue discourages a
session before anything is opened, and a long request has no obvious first move.
It answered the second one by having the reader write a **Decision** and a
**First action** on the item, and showed that line back on return.

The human's report after using it: on a complicated item the note does not help.
The study assumed the hard part is naming a first action. It is not. On a
complicated item the expensive part is **rebuilding the context already
established** — which checks ran, which condition holds, what is still missing —
and the honest move is often to **hand the item to an agent** rather than work
it by hand. A note asks the reader to write the cheapest part of that and
carries nothing of the expensive part.

The note also went unused: in the human's own database, `0` of 645 items carry a
`decision` or a `next_step`. A field nobody fills cannot be the fix.

What still holds from the first study: seeing one item instead of the queue
removes the scan, so the focus view stays.

## Two things a complicated item needs

1. **The state of the thread, written down somewhere.** Re-reading the item, its
   agent output, its task events and its PR to find out where it stands is the
   cost that stops the session.
2. **A way out.** A complicated item is usually work for an agent: find out,
   check, report back. Today the inbox offers reply, acknowledge, snooze and
   archive, plus per-kind actions, and nothing that turns an item into a task.

## The recap

An **agent recap** is the second kind of help the first study listed but did not
build: Corral reconstructs where the item stands from the thread, and the human
reads instead of re-reading.

It has three parts: what the item asks, what has been established so far, and
what is still pending or that the item waits on. State of the linked task and PR
belongs in it, because those are the facts nobody wants to recheck.

It is a description, not a proposal. It never says what to do, never ranks the
options and never speaks in the reader's voice: the first study warned that a
plausible suggestion standing in for the reader's own intent is worse than no
text, and that warning still applies. The recap reports the thread; the human
decides.

Behaviour:

- **Generated when the item is opened**, not before. The item body renders
  immediately and the recap appears in its place under a heading that says it is
  being written (the assistant call takes about ten seconds).
- **Cached** with the timestamp and a fingerprint of the thread it was written
  from (latest task event, item update, PR state). A recap whose fingerprint no
  longer matches stays readable and is labelled `thread changed since`; it is
  regenerated in the background, or on demand with a **Regenerate** action.
- **Scope: `question` and `digest` items** that the agent is not handling. `pr`
  items already show their checks and threads, `launch` and `amendment` already
  carry their own actions; a recap there would add an assistant call and a text
  to verify for information the pane shows verbatim.
- **Correctable.** When it is wrong, **That's not it** plus one short line
  steers the regeneration. That line is not stored: it lives for one request, so
  a wrong reading of the thread never becomes a durable one.
- **It dies with the item**: cleared when the item is answered, acknowledged or
  archived, like the note it replaces. It is a starting point for an open item,
  not a record of the work.

The call runs through the configured `assistant` command, the same seam as the
existing **Summarize** button (`llmComplete()` in `server/llm.ts`), so it bills
to the subscription rather than to an API key.

## The handoff

The recap answers "where does this stand". The handoff answers "there is work in
it, give it to an agent".

- **A draft, written by an agent and read by the human.** On **Hand off**,
  Corral writes a task prompt from the item body, the recap and an optional
  one-line intent. The draft appears in an editable box and nothing is
  dispatched until the human presses **Dispatch**: an agent-written prompt that
  nobody read is the same failure the first study warned about.
- **The prompt** carries the item body, the recap marked as `reconstruction of
  the thread by an agent, verify it`, and the intent line. Never the recap
  alone, never the recap unlabelled.
- **Only when no agent is running on the item.** An item with a live session
  already has its own path back to the agent — the reply box — and dispatching a
  second task there would put two runs on the same subject. `launch` and
  `amendment` keep their own actions and gain this one.
- **On dispatch**, the task is created through the existing task path, the item
  is resolved, and a snapshot of the recap and the final prompt is written into
  the task's events. The link between the question that started the work and the
  work itself stays where history already lives.
- **If dispatch fails**, the item stays open and the draft stays on screen.
  Half a handoff is worse than none: an item resolved with no task behind it is
  untraceable.

## The focus view without the note

- The note leaves the interface: its panel is replaced by the recap, and
  `POST /api/items/:id/next-step` is removed.
- `items.decision` and `items.next_step` stay in the schema, unused and without
  a backfill. Storage changes are additive, and there is nothing to migrate:
  no item ever carried a note.
- **`items.touched_ms`** replaces the note as the "started" signal. It is
  written when the human snoozes, replies to or hands off an item — actions, not
  the act of opening it, so opening stays free, as the first study intended. The
  focus order becomes: touched most recently, then repeatedly snoozed, then the
  oldest waiting.
- The queue keeps showing where an item stands without opening it: the first
  line of the recap, truncated, under the title. It is the old next-step line,
  written by the agent instead of the human.

## A small trial

Same shape as the first study's, with the measures that match this design: over
five comparable sessions, record the time from opening a complicated item to the
first useful action **without reopening the thread**, whether the item was handed
off or handled by hand, and whether the recap turned out to be wrong or
incomplete. "Time to the first action" alone is dropped: it would reward exactly
the behaviour the human objected to — moving fast on an item whose state nobody
had checked.

## What the implementation adds

This study and ADR 0031 ship no code. The pages that describe the app as it is
keep describing it until the change exists, so the implementing task adds them
with the code, not before:

| Piece | Detail |
|---|---|
| Columns | `items.recap TEXT`, `items.recap_ms INTEGER`, `items.recap_source TEXT` (thread fingerprint), `items.touched_ms INTEGER`; one additive migration each |
| Routes | `POST /api/items/:id/recap` (generate or regenerate, optional `correct` line), `POST /api/items/:id/handoff` (draft prompt) and `POST /api/items/:id/dispatch` (task from a reviewed draft); `POST /api/items/:id/next-step` removed |
| Server | `server/llm.ts` gains the two prompt builders; the dispatch path reuses task creation, resolves the item and writes the snapshot event; `focusQueue()` in `web/src/inbox-selection.ts` reads `touched_ms` instead of `hasNextStep()` |
| Docs | `docs/prompts.md` rows for both builders **and** the builder list in `server/test/prompts-doc.test.ts`, the inbox section of `docs/product-guide.md`, the item contract in `API.md`, and the inbox flow in `docs/architecture.md` |

## Limits

- An assistant call per opened item costs something, including on items that
  needed no help. The cache and the `question`/`digest` scope bound it; the trial
  says whether it earns its keep.
- The recap can be wrong in a way that reads well. The correction line and the
  snapshot on dispatch limit the damage; they do not remove it.
- Snoozing now counts as having started an item, which the first study excluded
  on purpose. It is the only human action the inbox records today, and it is a
  better signal than nothing.
- The trial is a personal comparison across different days, not an experiment:
  it can guide the next change without proving a general effect.
