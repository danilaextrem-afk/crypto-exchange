import { LESSONS, lessonsOf } from '../content';
import { EMPTY_PROGRESS, courseProgress, isPassed, progressReducer } from '../progress';
import { EDUCATION_STORAGE_KEY, clearProgress, loadProgress, parseProgress, saveProgress } from '../storage';
import AsyncStorage from '@react-native-async-storage/async-storage';

function sub(actual: unknown, expected: Record<string, unknown>): void {
  for (const k of Object.keys(expected)) expect((actual as Record<string, unknown>)[k]).toEqual(expected[k]);
}

describe('progress reducer', () => {
  it('marks lessons read idempotently', () => {
    const a = progressReducer(EMPTY_PROGRESS, { type: 'markRead', lessonId: 'x' });
    expect(a.read.x).toBe(true);
    expect(progressReducer(a, { type: 'markRead', lessonId: 'x' })).toBe(a);
    expect(EMPTY_PROGRESS.read).toEqual({});
  });
  it('passes a quiz at two thirds and keeps the best attempt', () => {
    expect(isPassed(2, 2)).toBe(true);
    expect(isPassed(1, 2)).toBe(false);
    expect(isPassed(2, 3)).toBe(true);
    expect(isPassed(1, 3)).toBe(false);
    let s = progressReducer(EMPTY_PROGRESS, { type: 'quizResult', lessonId: 'l', correct: 1, total: 2 });
    expect(s.quiz.l!.passed).toBe(false);
    s = progressReducer(s, { type: 'quizResult', lessonId: 'l', correct: 2, total: 2 });
    expect(s.quiz.l!.passed).toBe(true);
    const worse = progressReducer(s, { type: 'quizResult', lessonId: 'l', correct: 0, total: 2 });
    expect(worse).toBe(s);
  });
  it('clamps nonsense results', () => {
    const s = progressReducer(EMPTY_PROGRESS, { type: 'quizResult', lessonId: 'l', correct: 9, total: 2 });
    expect(s.quiz.l).toEqual({ correct: 2, total: 2, passed: true });
  });
  it('resets and loads', () => {
    const s = progressReducer(EMPTY_PROGRESS, { type: 'markRead', lessonId: 'x' });
    expect(progressReducer(s, { type: 'reset' })).toEqual(EMPTY_PROGRESS);
    expect(progressReducer(EMPTY_PROGRESS, { type: 'load', state: s })).toBe(s);
  });
  it('computes course progress: half reading, half quizzes', () => {
    const lessons = lessonsOf('orders');
    expect(courseProgress(EMPTY_PROGRESS, lessons).percent).toBe(0);
    let s = EMPTY_PROGRESS;
    for (const l of lessons) {
      s = progressReducer(s, { type: 'markRead', lessonId: l.id });
    }
    const half = courseProgress(s, lessons);
    sub(half, { total: lessons.length, read: lessons.length, passed: 0, percent: 50 });
    for (const l of lessons) s = progressReducer(s, { type: 'quizResult', lessonId: l.id, correct: l.quiz.length, total: l.quiz.length });
    expect(courseProgress(s, lessons).percent).toBe(100);
    expect(courseProgress(s, lessonsOf('crypto')).percent).toBe(0);
    sub(courseProgress(s, []), { total: 0, percent: 0 });
    expect(LESSONS.length > 0).toBe(true);
  });
});

describe('progress storage', () => {
  it('round-trips and starts empty', async () => {
    await clearProgress();
    expect(await loadProgress()).toEqual(EMPTY_PROGRESS);
    const s = progressReducer(EMPTY_PROGRESS, { type: 'markRead', lessonId: 'a' });
    await saveProgress(s);
    expect(await loadProgress()).toEqual(s);
  });
  it('drops bad entries and backs up corrupt data', () => {
    expect(parseProgress('{"version":1,"read":{"a":true,"b":1},"quiz":{"a":{"correct":1,"total":2,"passed":false},"z":5}}')).toEqual({ version: 1, read: { a: true }, quiz: { a: { correct: 1, total: 2, passed: false } } });
    expect(parseProgress('nope')).toBeNull();
    expect(parseProgress('{"version":2,"read":{},"quiz":{}}')).toBeNull();
  });
  it('keeps a corrupt value under a backup key', async () => {
    await AsyncStorage.setItem(EDUCATION_STORAGE_KEY, '{broken');
    expect(await loadProgress()).toEqual(EMPTY_PROGRESS);
    expect(await AsyncStorage.getItem(`${EDUCATION_STORAGE_KEY}.corrupt`)).toBe('{broken');
  });
});
