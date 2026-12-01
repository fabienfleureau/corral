# Task-level reminders and agent wait timers

Status: Proposed

## Context

ADR 0021 counts every snooze on an inbox item and flags the item at two. That
works for work the human keeps putting off, but the same control also covers a
deliberate wait: "look at this after the deploy", "chase the vendor on
Thursday". Counting those as procrastination makes the flag lie, and the presets
(1h, 4h, tomorrow) cannot express an exact time. Tasks had no reminder at all,
and an agent waiting on an external event either idled, polled, or spent tokens
re-checking something it could not influence.

## Decision

Separate a deliberate reminder from a procrastination snooze, and let agents
park work with one.

- `items` and `tasks` gain `reminder_until_ms`, `reminder_note` and
  `reminder_count`. The count is incremented only by a deliberate reminder;
  `snooze_count` (ADR 0021) is incremented only by a preset snooze. Setting one
  clears the other timestamp, so an item is never hidden by both.
- An item with a future `reminder_until_ms` hides like a snoozed one (Inbox →
  Snoozed) and returns to Open when due. A task reminder shows as a badge on
  the Tasks page; it never hides the task.
- `POST /api/items/:id/remind` and `POST /api/tasks/:id/remind` take a future
  epoch time (or ISO timestamp) and an optional note. `{until_ms: null}` clears
  the reminder without touching either count.
- `POST /api/reports` accepts `kind: "wait"` with `until_ms` (or an ISO
  `wake_at`) and a note. It creates or refreshes one open `wait` item for the
  session/task and puts the same reminder on the task; a later structured
  report from that session resolves the item and clears the reminder.
- An autonomous epic cycle may end its report with `wait: {until, note}`. The
  next automatic cycle starts no earlier than `until`, and the wait becomes the
  same inbox reminder. A cycle with work to do closes it.

All schema changes are additive `ALTER TABLE` migrations; `reminder_count` is
backfilled once from the `item.reminded` / `task.reminded` metrics.

## Alternatives and trade-offs

- **Count reminders in `snooze_count`**: no new columns, but it makes the
  ADR 0021 flag meaningless — the exact thing this record exists to avoid.
- **Reuse `snooze_until_ms` with a "kind" flag**: one timestamp, but the two
  differ in counting, in what the badge says, and (for tasks) in whether the
  entity is hidden. Separate fields keep each rule readable in SQL.
- **Wake the agent automatically**: Corral has no scheduler that resumes a
  finished coding session. The reminder surfaces the item when due and lets the
  human reply or re-dispatch, while an autonomous epic cycle can wake itself
  because it owns its own cadence.
