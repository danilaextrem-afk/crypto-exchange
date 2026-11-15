import type { FaqEntry, FaqGroup, Lesson } from './types';

/** Lower case, ё → е, punctuation → spaces. */
export function normalize(text: string): string {
  return text.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}_]+/gu, ' ').trim();
}

/**
 * Searches lessons: every query word must occur (as a word start) in the title, tags, summary or body.
 * Title hits weigh most, then tags, summary, body. An empty query returns nothing.
 */
export function searchLessons(query: string, lessons: readonly Lesson[]): Lesson[] {
  const words = normalize(query).split(' ').filter((w) => w.length > 0);
  if (words.length === 0) return [];
  const scored: { lesson: Lesson; score: number; order: number }[] = [];
  lessons.forEach((lesson, order) => {
    const title = ` ${normalize(lesson.title)}`;
    const tags = ` ${normalize(lesson.tags.join(' '))}`;
    const summary = ` ${normalize(lesson.summary)}`;
    const body = ` ${normalize(lesson.body.join(' '))}`;
    let score = 0;
    for (const w of words) {
      const needle = ` ${w}`;
      const s = (title.includes(needle) ? 8 : 0) + (tags.includes(needle) ? 4 : 0) + (summary.includes(needle) ? 2 : 0) + (body.includes(needle) ? 1 : 0);
      if (s === 0) return;
      score += s;
    }
    scored.push({ lesson, score, order });
  });
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).map((x) => x.lesson);
}

/**
 * Searches FAQ entries: every query word must occur (as a word start) in the question, group title or answer.
 * Question hits weigh most. An empty query returns nothing.
 */
export function searchFaq(query: string, faq: readonly FaqEntry[], groups: readonly FaqGroup[]): FaqEntry[] {
  const words = normalize(query).split(' ').filter((w) => w.length > 0);
  if (words.length === 0) return [];
  const scored: { entry: FaqEntry; score: number; order: number }[] = [];
  faq.forEach((entry, order) => {
    const question = ` ${normalize(entry.question)}`;
    const group = ` ${normalize(groups.find((g) => g.id === entry.group)?.title ?? '')}`;
    const answer = ` ${normalize(entry.answer)}`;
    let score = 0;
    for (const w of words) {
      const needle = ` ${w}`;
      const s = (question.includes(needle) ? 8 : 0) + (group.includes(needle) ? 3 : 0) + (answer.includes(needle) ? 1 : 0);
      if (s === 0) return;
      score += s;
    }
    scored.push({ entry, score, order });
  });
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).map((x) => x.entry);
}
