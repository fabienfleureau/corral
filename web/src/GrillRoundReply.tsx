// Inline interview round: numbered question cards with quick actions and sticky progress bar.

import type { GrillQuestion } from "./grill-format";
import { QuestionCardsForm } from "./QuestionCardsForm";

export function GrillRoundReply({
  questions,
  disabled,
  error = null,
  onSend,
}: {
  questions: GrillQuestion[];
  disabled: boolean;
  error?: string | null;
  onSend: (answers: Record<string, string | string[]>, extraNote?: string) => Promise<void>;
}) {
  return (
    <QuestionCardsForm
      questions={questions}
      disabled={disabled}
      error={error}
      allowExtraNote
      onSend={onSend}
    />
  );
}
