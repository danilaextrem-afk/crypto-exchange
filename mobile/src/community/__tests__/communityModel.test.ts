import { applyReaction, communityVisible, REACTION_META, reactionA11y, initial, isModerator, mergePage, reasonMessage, textState, timeAgo, untilLabel } from '../communityModel';

describe('community model', () => {
  it('counts characters like the server (invisible characters and spaces do not count)', () => {
    expect(textState('   ', 10).canSend).toBe(false);
    expect(textState('   ', 10).length).toBe(0);
    expect(textState('​​', 10).canSend).toBe(false);
    expect(textState('привет', 10).left).toBe(4);
    expect(textState('привет', 10).canSend).toBe(true);
    expect(textState('я'.repeat(11), 10).tooLong).toBe(true);
    expect(textState('я'.repeat(11), 10).canSend).toBe(false);
    expect(textState('😀😀', 2).canSend).toBe(true);
  });

  it('says how long ago in plain Russian', () => {
    const now = 1_800_000_000_000;
    expect(timeAgo(now - 5_000, now)).toBe('только что');
    expect(timeAgo(now - 5 * 60_000, now)).toBe('5 мин назад');
    expect(timeAgo(now - 3 * 3_600_000, now)).toBe('3 ч назад');
    expect(timeAgo(now - 30 * 3_600_000, now)).toBe('вчера');
    expect(timeAgo(now - 3 * 86_400_000, now)).toBe('3 дн. назад');
    expect(timeAgo(now + 5_000, now)).toBe('только что');
  });

  it('names the remaining mute time', () => {
    expect(untilLabel(1_000 + 30_000, 1_000)).toBe('1 мин');
    expect(untilLabel(1_000 + 90 * 60_000, 1_000)).toBe('2 ч');
    expect(untilLabel(1_000 + 72 * 3_600_000, 1_000)).toBe('3 дн.');
  });

  it('merges pages without repeating items', () => {
    const merged = mergePage([{ id: 'a' }, { id: 'b' }], [{ id: 'b' }, { id: 'c' }]);
    expect(merged.map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('turns server reason codes into Russian messages; unknown codes fall back to the server text', () => {
    expect(reasonMessage('MUTED', { mutedUntil: 10_000 + 2 * 3_600_000 }, 10_000)).toContain('2 ч');
    expect(reasonMessage('NEW_ACCOUNT', { retryAfterMs: 5 * 60_000 }, 0)).toContain('5 мин');
    expect(reasonMessage('RULES_SIGNALS', undefined, 0)).toContain('правила');
    expect(reasonMessage('DUPLICATE_CONTENT', undefined, 0)).toBe('Такой текст вы уже публиковали.');
    expect(reasonMessage('SOMETHING_NEW', undefined, 0)).toBeNull();
    expect(reasonMessage(undefined, undefined, 0)).toBeNull();
  });

  it('shows moderation to moderators and admins only; hides the entry when the flag is off', () => {
    expect(isModerator(['moderator'])).toBe(true);
    expect(isModerator(['admin'])).toBe(true);
    expect(isModerator(['support'])).toBe(false);
    expect(isModerator([])).toBe(false);
    expect(communityVisible({ community: false })).toBe(false);
    expect(communityVisible({ community: true })).toBe(true);
    expect(communityVisible({})).toBe(true);
    expect(communityVisible(null)).toBe(true);
  });

  it('avatar initial', () => {
    expect(initial('анна')).toBe('А');
    expect(initial('')).toBe('?');
  });

  it('reactions: a fixed Russian set, optimistic update is idempotent, never negative, keeps a stable order', () => {
    expect(REACTION_META.map((m) => m.kind)).toEqual(['like', 'useful', 'question']);
    expect(REACTION_META.map((m) => m.label)).toEqual(['Нравится', 'Полезно', 'Вопрос']);
    const empty = { counts: { like: 0, useful: 0, question: 0 }, mine: [] as Array<'like' | 'useful' | 'question'> };
    const on = applyReaction(empty, 'question', true);
    expect(on).toEqual({ counts: { like: 0, useful: 0, question: 1 }, mine: ['question'] });
    expect(applyReaction(on, 'question', true)).toBe(on);
    expect(applyReaction(on, 'like', true).mine).toEqual(['like', 'question']);
    expect(applyReaction(on, 'question', false)).toEqual(empty);
    expect(applyReaction(empty, 'like', false)).toBe(empty);
    expect(applyReaction({ counts: { like: 0, useful: 0, question: 0 }, mine: ['like'] }, 'like', false).counts.like).toBe(0);
    expect(empty.mine).toEqual([]);
  });

  it('reaction screen-reader label has name, count and state', () => {
    expect(reactionA11y('Полезно', 3, true)).toBe('Полезно, 3, выбрано');
    expect(reactionA11y('Вопрос', 0, false)).toBe('Вопрос, 0');
  });
});
