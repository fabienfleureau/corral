import type { Question } from './question-reply.ts';

export interface GrillQuestion extends Question { recommendation: string }

// Match numbered ❓ questions across common agent formats:
// `❓ **Q1** - ...`, `❓ **Q1:** ...`, `❓ Q1 — ...`, `❓ **1. ...**`, `❓ **5/5. ...**`, `### ❓ Q1: ...`.
const HEADER = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]+|[-*][ \t]+)?(?<open1>\*\*[ \t]*)?❓[ \t]*(?<open2>\*\*[ \t]*)?(?<id>Q\d+|\d+(?:[ \t]*\/[ \t]*\d+)?)(?:(?<close1>\*\*)[ \t]*[-–—:.)]|[ \t]*[-–—:.)](?<close2>\*\*)?)/gi;

// Agents write choices as (a), A., 1., their dash/bullet variants, and bolded labels like `- **A. ...**`.
const CHOICE = /^\s*(?:[-*]\s*)?(?:(?:\*\*\s*)?(?:\([a-z0-9]+\)|[a-z0-9]{1,2}[.)])(?:\s*\*\*)?|\*\*\s*[a-z]\s*\*\*\s*[-–—:])\s+\S/i;

// The label a choice line starts with, to tell lettered answers from a numbered list.
const CHOICE_LABEL = /^(?:[-*][ \t]+)?(?:\*\*[ \t]*)?(?:\(([a-z0-9]+)\)|([a-z0-9]{1,2})[.)])|^(?:[-*][ \t]+)?\*\*[ \t]*([a-z])[ \t]*\*\*/i;

function isLettered(line: string): boolean {
  const match = CHOICE_LABEL.exec(line.trimStart());
  const label = match?.[1] ?? match?.[2] ?? match?.[3] ?? '';
  return /^[a-z]/i.test(label);
}

interface ChoiceBlock { index: number; indent: number; lettered: boolean; lines: string[] }

/**
 * Split one question's body into its prose and its choices.
 *
 * Agents number the things a question is about ("The doc covers: 1. … 6. …")
 * right above lettered answers. Those numbers are context, not choices: when a
 * question offers lettered options, its numbered lines stay in the prompt. A
 * line indented under a choice belongs to that choice, not to the list.
 */
function splitChoices(question: string): { prompt: string; choices: string[] } {
  const promptLines: { index: number; text: string }[] = [];
  const blocks: ChoiceBlock[] = [];
  question.split('\n').forEach((line, index) => {
    const current = blocks[blocks.length - 1];
    if (!line.trim()) {
      promptLines.push({ index, text: line });
      return;
    }
    const indent = /^[ \t]*/.exec(line)![0].length;
    if (current && indent > current.indent) {
      current.lines.push(line);
      return;
    }
    if (CHOICE.test(line)) {
      blocks.push({ index, indent, lettered: isLettered(line), lines: [line] });
      return;
    }
    promptLines.push({ index, text: line });
  });

  const kept = blocks.some((block) => block.lettered) ? blocks.filter((block) => block.lettered) : blocks;
  for (const block of blocks) {
    if (kept.includes(block)) continue;
    block.lines.forEach((line, offset) => promptLines.push({ index: block.index + offset, text: line }));
  }
  const prompt = promptLines.sort((a, b) => a.index - b.index).map((line) => line.text).join('\n').trim();
  const choices = kept.map((block) =>
    block.lines.map((line) => stripBold(line.trim().replace(/^[-*]\s*/, ''))).join(' ').replace(/\s+/g, ' ').trim(),
  );
  return { prompt, choices };
}

function normalizeId(raw: string): string {
  const compact = raw.replace(/\s+/g, '');
  if (/^q\d+$/i.test(compact)) return compact.toUpperCase();
  return `Q${compact.split('/')[0]}`;
}

function restoreUnclosedBold(body: string): string {
  const nl = body.indexOf('\n');
  const first = nl === -1 ? body : body.slice(0, nl);
  const rest = nl === -1 ? '' : body.slice(nl);
  if (!first.includes('**')) return body;
  return `**${first.trimStart()}${rest}`;
}

function stripBold(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, '$1');
}

export function parseGrillRound(text: string): GrillQuestion[] {
  const matches = [...text.matchAll(HEADER)];
  const seen = new Map<string, number>();
  return matches.map((match, index) => {
    const groups = match.groups ?? {};
    const unclosedBold = Boolean(groups.open1 || groups.open2) && !groups.close1 && !groups.close2;
    let body = text.slice(match.index! + match[0].length, matches[index + 1]?.index ?? text.length).replace(/\n\s*---\s*$/, '').trim();
    if (unclosedBold) body = restoreUnclosedBold(body);
    const [question, ...rawRecommendation] = body.split(/➡️?/);
    const { prompt, choices } = splitChoices(question);
    const recommendation = stripBold(
      rawRecommendation
        .join('➡️')
        .trim()
        .replace(/^(?:\*\*\s*)?(?:recommendation|recommandation)\s*:?(?:\s*\*\*)?\s*:?\s*/i, ''),
    ).trim();
    const baseId = normalizeId(groups.id ?? String(index + 1));
    const count = (seen.get(baseId) ?? 0) + 1;
    seen.set(baseId, count);
    const id = count === 1 ? baseId : `${baseId}-${count}`;
    return { id, prompt, choices, multiple: /\b(?:one or more|multiple|select all|choose all|plusieurs choix)\b/i.test(prompt), recommendation };
  }).filter((q) => q.prompt);
}

export function grillPreamble(text: string): string {
  if (!text) return '';
  const match = HEADER.exec(text);
  HEADER.lastIndex = 0;
  if (!match || match.index === undefined) return text.trim();
  return text.slice(0, match.index).replace(/\n\s*---\s*$/, '').trim();
}

export function formatGrillAnswers(
  questions: GrillQuestion[],
  answers: Record<string, string | string[]>,
  extraNote?: string,
): string {
  const lines = questions
    .map((q) => `${q.id}: ${Array.isArray(answers[q.id]) ? (answers[q.id] as string[]).join('; ') : answers[q.id]}`)
    .join('\n');
  const note = extraNote?.trim();
  return note ? `${lines}\n\nAdditional note: ${note}` : lines;
}
