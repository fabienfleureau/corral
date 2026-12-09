// Shared inline numbered-card form for interview rounds and structured questions.

import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Markdown } from "./markdown";
import { Callout } from "./ui";

export interface CardQuestion {
  id: string;
  prompt: string;
  choices: string[];
  multiple: boolean;
  recommendation?: string;
}

const ACCEPT_RECOMMENDATION = "Yes — accept recommendation";
const YOU_DECIDE = "You decide";

export function QuestionCardsForm({
  questions,
  disabled,
  error = null,
  allowExtraNote = false,
  onSend,
}: {
  questions: CardQuestion[];
  disabled: boolean;
  error?: string | null;
  allowExtraNote?: boolean;
  onSend: (answers: Record<string, string | string[]>, extraNote?: string) => Promise<void>;
}) {
  const formId = useId();
  const [values, setValues] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [extraNoteOpen, setExtraNoteOpen] = useState(false);
  const [extraNote, setExtraNote] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const fieldsetRefs = useRef<Record<string, HTMLFieldSetElement | null>>({});
  const extraNoteRef = useRef<HTMLInputElement | null>(null);

  const answers: Record<string, string | string[]> = Object.fromEntries(
    questions.map((q) => {
      const selected = values[q.id] ?? [];
      const text = custom[q.id]?.trim();
      return [
        q.id,
        q.multiple
          ? [...selected, ...(text ? [text] : [])]
          : text || selected[0] || "",
      ];
    }),
  );

  const isAnswered = (id: string): boolean => {
    const answer = answers[id];
    return Array.isArray(answer) ? answer.length > 0 : Boolean(answer);
  };

  const answeredCount = questions.filter((q) => isAnswered(q.id)).length;
  const firstUnanswered = questions.find((q) => !isAnswered(q.id));

  const toggleChoice = (q: CardQuestion, choice: string) => {
    setValidationError(null);
    setValues((prev) => {
      const current = prev[q.id] ?? [];
      if (q.multiple) {
        // Quick delegation ("You decide") is mutually exclusive with specific options.
        const cleaned = current.filter((v) => v !== YOU_DECIDE);
        const next = cleaned.includes(choice)
          ? cleaned.filter((v) => v !== choice)
          : [...cleaned, choice];
        return { ...prev, [q.id]: next };
      }
      return { ...prev, [q.id]: [choice] };
    });
    if (!q.multiple) {
      setCustom((prev) => ({ ...prev, [q.id]: "" }));
    }
  };

  const setQuickAnswer = (q: CardQuestion, quickValue: string) => {
    setValidationError(null);
    setValues((prev) => ({ ...prev, [q.id]: [quickValue] }));
    setCustom((prev) => ({ ...prev, [q.id]: "" }));
  };

  const submitForm = () => {
    if (disabled) return;
    if (firstUnanswered) {
      setValidationError(
        `Please answer all questions (or click "${YOU_DECIDE}" on any you want to delegate).`,
      );
      const target = fieldsetRefs.current[firstUnanswered.id];
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "nearest" });
        target.focus();
      }
      return;
    }
    setValidationError(null);
    void onSend(answers, allowExtraNote ? extraNote : undefined);
  };

  const handleFormKeyDown = (ev: KeyboardEvent<HTMLFormElement>) => {
    if (ev.nativeEvent.isComposing) return;
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      submitForm();
      return;
    }
    const target = ev.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
    ) {
      // Allow digit keys when focused on radio/checkbox inside a choice card, but not in text inputs.
      const inputType = target.tagName === "INPUT" ? (target as HTMLInputElement).type : "";
      if (inputType !== "radio" && inputType !== "checkbox") return;
    }
    if (!ev.metaKey && !ev.ctrlKey && !ev.altKey && /^[1-9]$/.test(ev.key)) {
      const fieldset = target?.closest("fieldset[data-question-id]") as HTMLElement | null;
      const qId = fieldset?.dataset.questionId;
      const q = qId ? questions.find((entry) => entry.id === qId) : undefined;
      if (!q || disabled) return;
      const idx = Number(ev.key) - 1;
      if (idx >= 0 && idx < q.choices.length) {
        ev.preventDefault();
        toggleChoice(q, q.choices[idx]);
      }
    }
  };

  const scrollToQuestion = (id: string) => {
    const el = fieldsetRefs.current[id];
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      el.focus();
    }
  };

  const extraNoteId = `${formId}-extra-note`;

  return (
    <form
      className="q-form"
      aria-label="Questions"
      noValidate
      onSubmit={(ev) => {
        ev.preventDefault();
        submitForm();
      }}
      onKeyDown={handleFormKeyDown}
    >
      {questions.length > 1 ? (
        <div className="q-jump-bar" role="navigation" aria-label="Jump to question">
          {questions.map((q, idx) => {
            const done = isAnswered(q.id);
            return (
              <button
                key={q.id}
                type="button"
                className={`q-jump-pill${done ? " is-answered" : ""}`}
                aria-label={`Jump to ${q.id || `question ${idx + 1}`}${done ? ", answered" : ""}`}
                onClick={() => scrollToQuestion(q.id)}
              >
                <span>{q.id || `Q${idx + 1}`}</span>
                {done ? <span aria-hidden="true">✓</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="q-card-list">
        {questions.map((q, qIdx) => {
          const selectedValues = values[q.id] ?? [];
          const customId = `${formId}-${q.id}-custom`;
          const recAccepted = selectedValues.includes(ACCEPT_RECOMMENDATION);
          const delegated = selectedValues.includes(YOU_DECIDE);
          const done = isAnswered(q.id);

          return (
            <fieldset
              key={q.id}
              id={`${formId}-q-${q.id}`}
              ref={(el) => { fieldsetRefs.current[q.id] = el; }}
              tabIndex={-1}
              data-question-id={q.id}
              className={`q-card${done ? " is-answered" : ""}`}
              disabled={disabled}
            >
              <legend className="q-card-legend">
                <span className="q-card-head">
                  <span className="chip chip-static">{q.id || `Q${qIdx + 1}`}</span>
                  <span className="q-mode-hint">{q.multiple ? "Pick any" : "Pick one"}</span>
                  {done ? <span className="q-answered-tag">✓ Answered</span> : null}
                </span>
                <Markdown text={q.prompt} className="q-card-prompt" />
              </legend>

              {q.recommendation ? (
                <Callout tone="insight" className="q-recommendation">
                  <p>
                    <strong className="callout-title">Recommendation</strong>
                    {q.recommendation}
                  </p>
                </Callout>
              ) : null}

              {q.choices.length > 0 ? (
                <div className="choice-grid">
                  {q.choices.map((choice, cIdx) => {
                    const inputId = `${formId}-${q.id}-c-${cIdx}`;
                    const checked = selectedValues.includes(choice);
                    return (
                      <label
                        key={`${cIdx}-${choice}`}
                        htmlFor={inputId}
                        className={`choice-card${checked ? " is-selected" : ""}`}
                      >
                        <span className="choice-key" aria-hidden="true">{cIdx + 1}</span>
                        <input
                          id={inputId}
                          type={q.multiple ? "checkbox" : "radio"}
                          name={`${formId}-${q.id}`}
                          checked={checked}
                          onChange={() => toggleChoice(q, choice)}
                        />
                        <span className="choice-text">{choice}</span>
                      </label>
                    );
                  })}
                </div>
              ) : null}

              <div className="q-quick-actions">
                {q.recommendation ? (
                  <button
                    type="button"
                    className={`btn btn-sm${recAccepted ? " btn-selected" : ""}`}
                    aria-pressed={recAccepted}
                    onClick={() => setQuickAnswer(q, ACCEPT_RECOMMENDATION)}
                  >
                    Accept recommendation
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`btn btn-sm${delegated ? " btn-selected" : ""}`}
                  aria-pressed={delegated}
                  onClick={() => setQuickAnswer(q, YOU_DECIDE)}
                >
                  {YOU_DECIDE}
                </button>
              </div>

              <div className="q-custom-field">
                <label htmlFor={customId} className="q-custom-label">
                  {q.multiple ? "Additional answer" : "Custom answer"}
                </label>
                <input
                  id={customId}
                  type="text"
                  name={`${formId}-${q.id}-custom`}
                  value={custom[q.id] ?? ""}
                  placeholder="Write your own answer…"
                  onChange={(ev) => {
                    setValidationError(null);
                    setCustom((prev) => ({ ...prev, [q.id]: ev.target.value }));
                    if (!q.multiple) {
                      setValues((prev) => ({ ...prev, [q.id]: [] }));
                    }
                  }}
                />
              </div>
            </fieldset>
          );
        })}
      </div>

      {validationError ? (
        <div className="inline-error q-form-error" role="alert">
          {validationError}
        </div>
      ) : null}
      {error ? (
        <div className="inline-error q-form-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="question-sticky-bar">
        <span className="q-progress-text" role="status">
          {answeredCount} of {questions.length} answered
        </span>
        {allowExtraNote ? (
          extraNoteOpen ? (
            <div className="q-extra-note">
              <label htmlFor={extraNoteId} className="visually-hidden">
                Anything else for the agent
              </label>
              <input
                ref={extraNoteRef}
                id={extraNoteId}
                type="text"
                value={extraNote}
                placeholder="Anything else for the agent…"
                disabled={disabled}
                onChange={(ev) => setExtraNote(ev.target.value)}
              />
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={() => {
                setExtraNoteOpen(true);
                setTimeout(() => extraNoteRef.current?.focus(), 0);
              }}
            >
              Anything else for the agent?
            </button>
          )
        ) : null}
        <button className="btn btn-primary" type="submit" disabled={disabled}>
          Send answers & acknowledge
          <kbd className="kbd" aria-hidden="true">⌘↵</kbd>
        </button>
      </div>
    </form>
  );
}
