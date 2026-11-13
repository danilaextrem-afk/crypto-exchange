import { COURSES, LESSONS, lessonsOf } from '../content';
import { SCENARIOS } from '../scenarios';
import { normalize } from '../search';

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const BANNED: RegExp[] = [
  /гарантир\w*\s+(доход|прибыл)/i,
  /гарантированн\w*\s+(доход|прибыл)/i,
  /без\s+риск/i,
  /(легк|быстр)\w*\s+(деньги|заработок)/i,
  /пассивн\w*\s+доход/i,
  /100\s*%\s*прибыл/i,
  /заработа(ете|ешь|ть)/i,
  /удво(им|ите)/i,
  /обещаем/i,
  /верный\s+(способ|прогноз)/i,
];

describe('education content integrity', () => {
  it('has 4 courses and 25–32 lessons', () => {
    expect(COURSES.length).toBe(4);
    expect(LESSONS.length >= 25).toBe(true);
    expect(LESSONS.length <= 32).toBe(true);
  });

  it('has unique lesson, question and course ids', () => {
    const ids = LESSONS.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    const qs = LESSONS.flatMap((l) => l.quiz.map((x) => x.id));
    expect(new Set(qs).size).toBe(qs.length);
    expect(new Set(COURSES.map((c) => c.id)).size).toBe(COURSES.length);
  });

  it('assigns every lesson to an existing course and every course has lessons and a risk reminder', () => {
    const courseIds = new Set(COURSES.map((c) => c.id));
    for (const l of LESSONS) expect(courseIds.has(l.courseId)).toBe(true);
    for (const c of COURSES) {
      expect(lessonsOf(c.id).length >= 4).toBe(true);
      expect(c.riskReminder.length > 40).toBe(true);
      expect(c.riskReminder.startsWith('Напоминание о рисках')).toBe(true);
    }
  });

  it('has non-empty bodies of 120–250 words', () => {
    for (const l of LESSONS) {
      expect(l.title.trim() === '').toBe(false);
      expect(l.summary.trim() === '').toBe(false);
      expect(l.body.length > 0).toBe(true);
      for (const p of l.body) expect(p.trim() === '').toBe(false);
      const n = words(l.body.join(' '));
      if (n < 120 || n > 250) throw new Error(`${l.id}: ${n} words`);
    }
  });

  it('has 2–3 quiz questions per lesson, each with exactly one correct answer and an explanation', () => {
    for (const l of LESSONS) {
      expect(l.quiz.length >= 2).toBe(true);
      expect(l.quiz.length <= 3).toBe(true);
      for (const x of l.quiz) {
        expect(x.options.length >= 2).toBe(true);
        expect(x.options.filter((o) => o.correct).length).toBe(1);
        expect(new Set(x.options.map((o) => o.text)).size).toBe(x.options.length);
        expect(x.text.trim() === '').toBe(false);
        expect(x.explanation.trim() === '').toBe(false);
      }
    }
  });

  it('contains no phrases that promise income or give trading calls', () => {
    const all = [...LESSONS.flatMap((l) => [l.title, l.summary, ...l.body, ...l.quiz.flatMap((x) => [x.text, x.explanation, ...x.options.map((o) => o.text)])]), ...COURSES.map((c) => c.riskReminder)];
    for (const text of all) for (const re of BANNED) if (re.test(text)) throw new Error(`banned phrase ${re} in: ${text.slice(0, 80)}`);
  });

  it('mentions DEMO in every lesson that is flagged as trading related', () => {
    for (const l of LESSONS.filter((x) => x.demo === true)) expect(/DEMO|демо/i.test(l.body.join(' '))).toBe(true);
  });

  it('references only existing scenarios', () => {
    const ids = new Set(SCENARIOS.map((s) => s.id));
    for (const l of LESSONS) if (l.scenarioId !== undefined) expect(ids.has(l.scenarioId)).toBe(true);
  });

  it('covers every supported order type and status', () => {
    const text = LESSONS.map((l) => l.title + ' ' + l.body.join(' ')).join(' ');
    for (const k of ['MARKET', 'LIMIT', 'STOP_MARKET', 'STOP_LIMIT', 'TAKE_PROFIT', 'OCO', 'NEW', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED']) expect(text.includes(k)).toBe(true);
  });

  it('normalize folds case and ё', () => {
    expect(normalize('  Ёлка, ЁЖ! ')).toBe('елка еж');
  });
});
