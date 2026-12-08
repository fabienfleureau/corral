// Omnigent session tasks (Plan/TODO items) — read-only display for Inbox,
// Tasks, and Sessions when the worker reports them.

import type { SessionTodo } from "./types";
import { Spinner } from "./ui";

function summarizeTodos(todos: SessionTodo[]) {
  const total = todos.length;
  let completed = 0;
  let running = 0;
  let failed = 0;
  let current: SessionTodo | null = null;
  for (const todo of todos) {
    if (todo.status === "completed") completed++;
    else if (todo.status === "in_progress") {
      running++;
      if (!current) current = todo;
    } else if (todo.status === "failed") {
      failed++;
    }
  }
  return { total, completed, running, failed, current };
}

function ChecklistIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 4.5 4 6l2.5-2.5" />
      <path d="M8.5 5h5" />
      <path d="M2.5 11.5 4 13l2.5-2.5" />
      <path d="M8.5 12h5" />
    </svg>
  );
}

function TodoStatusIcon({ status, index }: { status: SessionTodo["status"]; index: number }) {
  if (status === "in_progress") {
    return (
      <span className="session-todo-indicator is-running" aria-label="Running">
        <Spinner />
      </span>
    );
  }
  if (status === "completed") {
    return (
      <span className="session-todo-indicator is-done" aria-label="Completed">
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
        </svg>
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="session-todo-indicator is-failed" aria-label="Failed">
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4.5 4.5 11.5 11.5" />
          <path d="M11.5 4.5 4.5 11.5" />
        </svg>
      </span>
    );
  }
  if (status === "skipped") {
    return (
      <span className="session-todo-indicator is-skipped" aria-label="Skipped">
        —
      </span>
    );
  }
  return (
    <span className="session-todo-indicator is-pending" aria-label="Pending">
      {index + 1}
    </span>
  );
}

export function SessionTodosSummary({ todos }: { todos: SessionTodo[] }) {
  if (todos.length === 0) return null;
  const { total, completed, running, failed, current } = summarizeTodos(todos);
  const stateClass = failed > 0 ? "is-failed" : running > 0 ? "is-running" : completed === total ? "is-done" : "";
  const titleParts = [`Tasks ${completed}/${total}`];
  if (current) titleParts.push(current.content);
  return (
    <span className={`badge session-todos-pill ${stateClass}`} title={titleParts.join(" · ")}>
      <ChecklistIcon />
      <span>Tasks {completed}/{total}</span>
    </span>
  );
}

export function SessionTodosPanel({
  todos,
  collapsible = false,
  defaultOpen = false,
}: {
  todos: SessionTodo[];
  collapsible?: boolean;
  defaultOpen?: boolean;
}) {
  if (todos.length === 0) return null;
  const { total, completed, running, failed, current } = summarizeTodos(todos);

  const statsParts = [`${completed} of ${total} finished`];
  if (running > 0) statsParts.push(`${running} running`);
  if (failed > 0) statsParts.push(`${failed} failed`);
  const statsText = statsParts.join(" · ");

  const content = (
    <>
      <div className="session-todos-progress-wrap">
        <progress
          className="session-todos-progress"
          value={completed}
          max={total}
          aria-label={`${completed} of ${total} omnigent tasks completed`}
        />
        <div className="session-todos-segments" aria-hidden="true">
          {todos.map((todo, i) => (
            <span key={i} className={`session-todos-segment is-${todo.status}`} />
          ))}
        </div>
      </div>
      <ol className="session-todos-list">
        {todos.map((todo, i) => {
          const detail =
            todo.status === "in_progress" && todo.activeForm && todo.activeForm.trim() !== todo.content.trim()
              ? todo.activeForm.trim()
              : null;
          return (
            <li key={`${i}-${todo.content}`} className="session-todos-item" data-status={todo.status}>
              <TodoStatusIcon status={todo.status} index={i} />
              <div className="session-todos-item-text">
                <div className="session-todos-item-title">{todo.content}</div>
                {detail ? <div className="session-todos-item-detail">{detail}</div> : null}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );

  if (collapsible) {
    return (
      <details className="session-todos-details" open={defaultOpen || undefined}>
        <summary className="session-todos-summary">
          <span className="session-todos-summary-label">
            <ChecklistIcon />
            <span>Tasks {completed}/{total}</span>
          </span>
          {current ? (
            <span className="session-todos-summary-current" title={current.content}>
              {current.content}
            </span>
          ) : null}
          <progress
            className="session-todos-mini-progress"
            value={completed}
            max={total}
            aria-label={`${completed} of ${total} omnigent tasks completed`}
          />
        </summary>
        <div className="disclosure-body"><div className="session-todos-details-body">
          <div className="session-todos-head">
            <span className="session-todos-stats">{statsText}</span>
          </div>
          {content}
        </div></div>
      </details>
    );
  }

  return (
    <section className="session-todos-card" aria-label="Omnigent tasks">
      <div className="session-todos-head">
        <span className="session-todos-title">
          <ChecklistIcon />
          <span>Tasks</span>
        </span>
        <span className="session-todos-stats">{statsText}</span>
      </div>
      {content}
    </section>
  );
}
