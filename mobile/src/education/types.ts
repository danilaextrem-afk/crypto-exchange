/** Education section: typed content (works offline, no server). */

export type CourseId = 'crypto' | 'orders' | 'platform' | 'risks';

export interface QuizOption {
  text: string;
  correct: boolean;
}

export interface QuizQuestion {
  id: string;
  text: string;
  /** Exactly one option has `correct: true`. */
  options: QuizOption[];
  explanation: string;
}

export interface Lesson {
  id: string;
  courseId: CourseId;
  title: string;
  /** One line under the title in lists. */
  summary: string;
  /** Extra words for search. */
  tags: string[];
  /** Paragraphs; 120–250 words in total. */
  body: string[];
  /** The lesson mentions trading: the screen shows the DEMO label. */
  demo?: boolean;
  /** Scenario that illustrates the lesson. */
  scenarioId?: string;
  quiz: QuizQuestion[];
}

export interface Course {
  id: CourseId;
  title: string;
  subtitle: string;
  icon: 'currency-bitcoin' | 'swap-vert' | 'dashboard' | 'warning-amber';
  /** Short risk reminder shown at the end of the course. */
  riskReminder: string;
}
