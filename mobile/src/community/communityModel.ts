import type { ReactionKind, ReactionSummary, ReportReason, ReportTarget } from './types';

/** Pure helpers of the community screens (no React, no network): tested in __tests__. */

export const REPORT_REASON_LABEL: Record<ReportReason, string> = {
  spam: 'Спам или реклама',
  profit_promises: 'Обещания гарантированной прибыли',
  signals_selling: 'Продажа торговых сигналов',
  solicitation: 'Зазывание в личные сообщения и каналы',
  abuse: 'Оскорбления или травля',
  other: 'Другое',
};
export const REPORT_REASONS = Object.keys(REPORT_REASON_LABEL) as ReportReason[];
export const TARGET_LABEL: Record<ReportTarget, string> = { post: 'Публикация', comment: 'Комментарий', profile: 'Профиль' };

/** The fixed reaction set (same as the server): no hype reactions. */
export const REACTION_META: ReadonlyArray<{ kind: ReactionKind; label: string; noun: string }> = [
  { kind: 'like', label: 'Нравится', noun: 'Нравится' },
  { kind: 'useful', label: 'Полезно', noun: 'Полезно' },
  { kind: 'question', label: 'Вопрос', noun: 'Вопрос' },
];

/** Optimistic change of a summary: setting the state the summary already has changes nothing (like the server). */
export function applyReaction(summary: ReactionSummary, kind: ReactionKind, active: boolean): ReactionSummary {
  const has = summary.mine.includes(kind);
  if (has === active) return summary;
  return {
    counts: { ...summary.counts, [kind]: Math.max(0, summary.counts[kind] + (active ? 1 : -1)) },
    mine: active ? REACTION_META.map((m) => m.kind).filter((k) => k === kind || summary.mine.includes(k)) : summary.mine.filter((k) => k !== kind),
  };
}

/** Screen-reader label: «Полезно, 3, выбрано». */
export function reactionA11y(label: string, count: number, selected: boolean): string {
  return `${label}, ${count}${selected ? ', выбрано' : ''}`;
}

export const MUTE_CHOICES: ReadonlyArray<{ hours: '1' | '6' | '24' | '72' | '168' | '720'; label: string }> = [
  { hours: '1', label: '1 час' },
  { hours: '6', label: '6 часов' },
  { hours: '24', label: '1 день' },
  { hours: '72', label: '3 дня' },
  { hours: '168', label: '7 дней' },
  { hours: '720', label: '30 дней' },
];

/** The composer's counter and gate: the server measures characters (code points), so does the app. */
export function textState(raw: string, max: number): { length: number; left: number; empty: boolean; tooLong: boolean; canSend: boolean } {
  const length = [...raw.replace(/[​-‏‪-‮⁠-⁩﻿]/g, '').trim()].length;
  return { length, left: max - length, empty: length === 0, tooLong: length > max, canSend: length > 0 && length <= max };
}

/** «только что», «5 мин назад», «3 ч назад», «вчера», then the date. */
export function timeAgo(at: number, now: number): string {
  const diff = Math.max(0, now - at);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} ч назад`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'вчера';
  if (days < 7) return `${days} дн. назад`;
  return new Date(at).toLocaleDateString('ru-RU');
}

/** How long a mute or a cooldown still lasts, in words. */
export function untilLabel(until: number, now: number): string {
  const min = Math.max(1, Math.ceil((until - now) / 60_000));
  if (min < 60) return `${min} мин`;
  const hours = Math.ceil(min / 60);
  if (hours < 48) return `${hours} ч`;
  return `${Math.ceil(hours / 24)} дн.`;
}

/** Adds a page to the list without repeating items the user already has (a new post can shift pages). */
export function mergePage<T extends { id: string }>(current: readonly T[], next: readonly T[]): T[] {
  const seen = new Set(current.map((i) => i.id));
  return [...current, ...next.filter((i) => !seen.has(i.id))];
}

/** Russian explanation for the reason codes the server sends in error details; null = use the server message. */
export function reasonMessage(reason: unknown, details: Record<string, unknown> | undefined, now: number): string | null {
  switch (reason) {
    case 'MUTED': {
      const until = Number(details?.mutedUntil);
      return Number.isFinite(until) ? `Публикации ограничены модератором ещё на ${untilLabel(until, now)}.` : 'Публикации ограничены модератором.';
    }
    case 'NEW_ACCOUNT': {
      const ms = Number(details?.retryAfterMs);
      return Number.isFinite(ms) ? `Новый аккаунт: публиковать можно через ${untilLabel(now + ms, now)}.` : 'Новый аккаунт: публиковать можно через несколько минут.';
    }
    case 'RATE_LIMITED':
      return 'Слишком часто. Подождите немного.';
    case 'DUPLICATE_CONTENT':
      return 'Такой текст вы уже публиковали.';
    case 'NAME_TAKEN':
      return 'Это имя уже занято.';
    case 'NAME_RESERVED':
      return 'Это имя зарезервировано за сотрудниками.';
    case 'ALREADY_REPORTED':
      return 'Вы уже жаловались на это.';
    case 'PROFILE_REQUIRED':
      return 'Сначала выберите имя в сообществе.';
    case 'TOO_MANY_LINKS':
      return 'Слишком много ссылок: ссылки не публикуются.';
    default:
      return typeof reason === 'string' && reason.startsWith('RULES_') ? 'Текст нарушает правила сообщества: без гарантий прибыли, сигналов за деньги и зазывания.' : null;
  }
}

/** Staff entry: roles come from /v1/me; the server still checks every moderation request. */
export function isModerator(roles: readonly string[]): boolean {
  return roles.includes('moderator') || roles.includes('admin');
}

/** The community entry is hidden when the server says the feature is off (undefined = old server: show). */
export function communityVisible(features: { community?: boolean } | undefined | null): boolean {
  return features?.community !== false;
}

/** Initial letter for the round avatar. */
export function initial(name: string): string {
  return ([...name.trim()][0] ?? '?').toUpperCase();
}
