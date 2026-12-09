// Inline structured question reply using numbered choice cards.

import type { Question } from "./question-reply";
import { QuestionCardsForm } from "./QuestionCardsForm";

export function QuestionReply({
  questions,
  disabled,
  error = null,
  onSend,
}: {
  questions: Question[];
  disabled: boolean;
  error?: string | null;
  onSend: (answers: Record<string, string | string[]>) => Promise<void>;
}) {
  return (
    <QuestionCardsForm
      questions={questions}
      disabled={disabled}
      error={error}
      onSend={(answers) => onSend(answers)}
    />
  );
}
