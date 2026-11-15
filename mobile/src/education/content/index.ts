import { COURSES } from './courses';
import { FAQ, FAQ_GROUPS } from './faq';
import { CRYPTO_LESSONS } from './lessonsCrypto';
import { ORDERS_LESSONS } from './lessonsOrders';
import { PLATFORM_LESSONS } from './lessonsPlatform';
import { RISKS_LESSONS } from './lessonsRisks';
import type { Course, CourseId, Lesson } from '../types';

export const LESSONS: readonly Lesson[] = [...CRYPTO_LESSONS, ...ORDERS_LESSONS, ...PLATFORM_LESSONS, ...RISKS_LESSONS];

export { COURSES, FAQ, FAQ_GROUPS };

export function lessonsOf(courseId: CourseId): Lesson[] {
  return LESSONS.filter((l) => l.courseId === courseId);
}
export function getLesson(id: string): Lesson | undefined {
  return LESSONS.find((l) => l.id === id);
}
export function getCourse(id: string): Course | undefined {
  return COURSES.find((c) => c.id === id);
}
