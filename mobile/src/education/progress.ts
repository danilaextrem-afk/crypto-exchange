import type { Lesson } from './types';

export interface QuizRecord {
  correct: number;
  total: number;
  passed: boolean;
}

export interface EducationProgress {
  version: 1;
  /** lessonId → true */
  read: Record<string, true>;
  /** lessonId → best result */
  quiz: Record<string, QuizRecord>;
}

export type ProgressAction =
  | { type: 'markRead'; lessonId: string }
  | { type: 'quizResult'; lessonId: string; correct: number; total: number }
  | { type: 'reset' }
  | { type: 'load'; state: EducationProgress };

export const EMPTY_PROGRESS: EducationProgress = { version: 1, read: {}, quiz: {} };

/** A quiz is passed with at least two thirds of the answers right (2 of 2, 2 of 3). */
export function isPassed(correct: number, total: number): boolean {
  return total > 0 && correct >= Math.ceil((total * 2) / 3);
}

export function progressReducer(state: EducationProgress, action: ProgressAction): EducationProgress {
  switch (action.type) {
    case 'markRead':
      return state.read[action.lessonId] ? state : { ...state, read: { ...state.read, [action.lessonId]: true } };
    case 'quizResult': {
      const total = Math.max(0, Math.floor(action.total));
      const correct = Math.min(total, Math.max(0, Math.floor(action.correct)));
      const prev = state.quiz[action.lessonId];
      // The best attempt is kept: a worse retry never takes a passed quiz away.
      if (prev !== undefined && prev.correct / Math.max(1, prev.total) >= correct / Math.max(1, total)) return state;
      const record: QuizRecord = { correct, total, passed: isPassed(correct, total) || prev?.passed === true };
      return { ...state, quiz: { ...state.quiz, [action.lessonId]: record } };
    }
    case 'reset':
      return EMPTY_PROGRESS;
    case 'load':
      return action.state;
  }
}

export interface CourseProgress {
  total: number;
  read: number;
  passed: number;
  /** 0..100: half for reading, half for quizzes. */
  percent: number;
}

export function courseProgress(state: EducationProgress, lessons: readonly Lesson[]): CourseProgress {
  const total = lessons.length;
  const read = lessons.filter((l) => state.read[l.id] === true).length;
  const passed = lessons.filter((l) => state.quiz[l.id]?.passed === true).length;
  const percent = total === 0 ? 0 : Math.round(((read + passed) / (2 * total)) * 100);
  return { total, read, passed, percent };
}
