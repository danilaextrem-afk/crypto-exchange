import type { QuizQuestion } from '../types';

/** Builds a question: `options` in display order, `correct` is the index of the single right answer. */
export function q(id: string, text: string, options: string[], correct: number, explanation: string): QuizQuestion {
  return { id, text, options: options.map((t, i) => ({ text: t, correct: i === correct })), explanation };
}
