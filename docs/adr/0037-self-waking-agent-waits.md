# Self-waking agent waits via durable backend timers

Status: Proposed

## Context

ADR 0033 introduced `kind: "wait"` reports so an agent waiting on an external
event parks its task instead of idling or polling. At that time, Corral could
not wake a finished coding session automatically because neither Corral nor the
backend persisted session timers across runner restarts or idle exits.

Omnigent v0.24.0 (`#14760`, `#14867`) makes `sys_timer_set` timers of two
minutes or more durable on its server scheduler, firing back into the session
when due.

## Decision

Keep the boundary between work-layer visibility and session scheduling:

- **Omnigent owns session wake-ups:** When an agent is waiting on something it
  can re-check itself (a deploy finishing, CI running, a timed check) and
  `sys_timer_set` is available, it pairs `POST /api/reports` (`kind: "wait"`)
  with a durable `sys_timer_set` timer (>= 2 minutes) before ending its turn.
  When human action or decision is required (e.g. chasing a vendor), the agent
  reports `kind: "wait"` without a timer so Corral surfaces it to the inbox when
  due.
- **Corral owns work-layer wait state:** Reporting `kind: "wait"` continues to
  park the inbox item and task reminder (suppressing ADR 0016 stopped-run
  retries while parked). When `CaptureEngine` observes the session resume
  `working`, it resolves any open `wait` item (whether `reminder_until_ms` is
  still in the future or already due) and clears the task's reminder, broadcasting
  `task.updated` so the UI clears immediately.

## Alternatives and trade-offs

- **Have Corral schedule `backend.send` wakes itself:** Duplicates omnigent's
  persistent scheduler in Corral's in-process Node timer loop (which does not
  survive restarts without extra persistence) and blurs the work-layer vs.
  agent-layer boundary.
- **Let agents use `sys_timer_set` without `kind: "wait"`:** Corral would see
  the session stop without a report and treat it as a silent stop (ADR 0016),
  nudging or escalating the agent immediately instead of letting it park.
