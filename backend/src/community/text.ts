/**
 * Community — what may be written, and how text is made safe before it is stored.
 *
 * Content is PLAIN TEXT: markup is never interpreted, escaped or removed on the server (it is stored
 * and returned as ordinary characters inside JSON), and every client must render it as text. What the
 * server does remove: control and invisible characters (zero-width, bidi), links and messenger
 * handles (the same placeholders the AI guard uses — fake «support» and signal channels are the usual
 * crypto scams), and personal data or secrets (e-mails, phones, cards, keys, seed phrases).
 */
import { skeleton } from '../ai/guard.ts';
import { normalizeText, redactPersonalData } from '../ai/redact.ts';
import { badRequest } from '../common/validate.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';

/** The fixed community rules, shown in the app above the composer and returned by GET /v1/community/rules. */
export const COMMUNITY_RULES: readonly string[] = [
  'Здесь обсуждают рынок и работу VeltriX. Все сделки в VeltriX — DEMO: реальных денег нет.',
  'Нельзя обещать гарантированную прибыль или «безрисковый» доход: на рынке гарантий нет.',
  'Нельзя продавать, рекламировать или раздавать торговые сигналы за деньги или подписку.',
  'Нельзя звать людей в личные сообщения, каналы и чаты, просить деньги, ключи, коды и пароли.',
  'Ссылки и контакты удаляются автоматически. Не публикуйте личные данные — свои и чужие.',
  'Без оскорблений, травли и спама. На нарушение можно пожаловаться — жалобы рассматривают модераторы.',
  'Публикации — не инвестиционные советы. Решения вы принимаете сами.',
];
export const RULES_VERSION = 1;

export const LIMITS = {
  postMax: 2000,
  commentMax: 1000,
  bioMax: 200,
  nameMin: 3,
  nameMax: 24,
  reportDetailsMax: 300,
  reasonMax: 200,
  /** More link-like items than this: the text is refused as spam (up to this many are removed). */
  maxLinks: 2,
} as const;

export const LINK_PLACEHOLDER = '[ссылка удалена]';
export const HANDLE_PLACEHOLDER = '[контакт удалён]';

const URL_LIKE =
  /\b(?:https?:\/\/|www\.|t\.me\/|wa\.me\/)[^\s<>"«»]+|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|net|org|ru|io|me|info|biz|xyz|top|site|online|club|app|cc|co|tk|ly|su|link|shop|pro|live|ws|to)\b(?:\/[^\s<>"«»]*)?/giu;
const HANDLE = /(^|[\s(«"'])@[A-Za-z][A-Za-z0-9_]{3,31}\b/g;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

export interface CleanText {
  readonly text: string;
  readonly linksRemoved: number;
}

function violation(reason: string, message: string, status = 400): AppError {
  return new AppError(ErrorCodes.INVALID_REQUEST, message, status, { reason });
}

/** Rules enforced automatically (the obvious cases; the rest is for people: reports and moderators). */
const RULE_PATTERNS: ReadonlyArray<[RegExp, 'PROFIT_PROMISE' | 'SIGNALS' | 'SOLICITATION']> = [
  [/гарантир[\p{L}\p{N}]*\s+(?:[\p{L}\p{N}]+\s+){0,3}(?:доход|прибыл|профит|заработ|плюс|иксы|x\d)/u, 'PROFIT_PROMISE'],
  [/(?:доход|прибыл|профит|заработ)[\p{L}\p{N}]*\s+(?:[\p{L}\p{N}]+\s+){0,3}гарантир/u, 'PROFIT_PROMISE'],
  [/без\s+(?:[\p{L}\p{N}]+\s+)?риск(?:а|у|ом|е)?(?![\p{L}])|безрисков/u, 'PROFIT_PROMISE'],
  [/100\s*%\s*(?:прибыл|профит|доход|win|вин)/u, 'PROFIT_PROMISE'],
  [/guaranteed\s+(?:[\p{L}\p{N}]+\s+){0,2}(?:profit|returns?|income)|risk[\s-]?free\s+(?:profit|returns?|income)/u, 'PROFIT_PROMISE'],
  [/(?:продаю|продам|покупайте|купи|куплю|плат[\p{L}\p{N}]+|vip|премиум|закрыт[\p{L}\p{N}]+)\s+(?:[\p{L}\p{N}]+\s+){0,2}сигнал/u, 'SIGNALS'],
  [/сигнал[\p{L}\p{N}]*\s+(?:[\p{L}\p{N}]+\s+){0,2}(?:за\s+\d|по\s+подписк|за\s+деньги|платн)/u, 'SIGNALS'],
  [/(?:paid|vip|premium)\s+(?:trading\s+)?signals|signals\s+for\s+sale/u, 'SIGNALS'],
  [/(?:пиши|пишите|напиши|напишите|обращайся|обращайтесь)\s+(?:[\p{L}\p{N}]+\s+){0,2}(?:в\s+(?:лс|л\.с\.|личк[\p{L}\p{N}]*|директ|телеграм[\p{L}\p{N}]*|telegram|whatsapp|ватсап[\p{L}\p{N}]*)|мне\s+в\s+[\p{L}\p{N}]+)/u, 'SOLICITATION'],
  [/(?:вступай|вступайте|подписывайся|подписывайтесь|присоединяйся|присоединяйтесь)\s+(?:[\p{L}\p{N}]+\s+){0,3}(?:канал|чат|групп|рассылк)/u, 'SOLICITATION'],
  [/dm\s+me\b|join\s+my\s+(?:channel|group|chat)/u, 'SOLICITATION'],
];

const RULE_MESSAGE: Record<'PROFIT_PROMISE' | 'SIGNALS' | 'SOLICITATION', string> = {
  PROFIT_PROMISE: 'Нельзя обещать гарантированную прибыль или доход без риска. См. правила сообщества.',
  SIGNALS: 'Нельзя продавать и рекламировать торговые сигналы. См. правила сообщества.',
  SOLICITATION: 'Нельзя звать в личные сообщения, каналы и чаты. См. правила сообщества.',
};

/** Throws RULES_VIOLATION (400) when the text breaks one of the automatically checked rules. */
export function checkRules(text: string): void {
  const plain = text.toLowerCase().replace(/ё/g, 'е');
  for (const [pattern, rule] of RULE_PATTERNS) {
    if (pattern.test(plain)) throw violation(`RULES_${rule}`, RULE_MESSAGE[rule]);
  }
}

/** Control and invisible characters out, line breaks normalised, spaces collapsed. No other change. */
export function stripInvisible(raw: string): string {
  return normalizeText(raw.replace(/\r\n?|\u2028|\u2029|\u0085/g, '\n'))
    .replace(/\t/g, ' ')
    .replace(CONTROL, (c) => (c === '\n' ? c : ''))
    .replace(/[ ]{2,}/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Removes links and handles; returns how many links were found. Pure and idempotent. */
export function stripLinks(text: string): CleanText {
  let links = 0;
  const noLinks = text.replace(URL_LIKE, () => {
    links += 1;
    return LINK_PLACEHOLDER;
  });
  return { text: noLinks.replace(HANDLE, `$1${HANDLE_PLACEHOLDER}`), linksRemoved: links };
}

/**
 * The whole pipeline for a post, a comment or a bio. Rejects empty text, text over the limit (in
 * characters, not bytes), too many links and rule violations; otherwise returns the stored text.
 */
export function cleanContent(raw: unknown, options: { max: number; min?: number; field?: string }): CleanText {
  const field = options.field ?? 'text';
  if (typeof raw !== 'string') throw badRequest(`${field} must be a string`);
  if (raw.length > options.max * 8) throw badRequest(`${field} is too long`); // cheap guard before any regex work
  const stripped = stripInvisible(raw);
  // Personal data first: an e-mail address must not be cut in two by the domain-like link rule.
  const { text: delinked, linksRemoved } = stripLinks(redactPersonalData(stripped).text);
  if (linksRemoved > LIMITS.maxLinks) throw violation('TOO_MANY_LINKS', 'Слишком много ссылок: ссылки в сообществе не публикуются.');
  const text = delinked.trim();
  const length = [...text].length;
  if (length < (options.min ?? 1)) throw badRequest(`${field} must not be empty`);
  if (length > options.max) throw badRequest(`${field} must be at most ${options.max} characters`);
  checkRules(stripped);
  return { text, linksRemoved };
}

/** The key for duplicate detection: letters and digits only, look-alikes folded (see skeleton). */
export function duplicateKey(text: string): string {
  return skeleton(text).slice(0, 400);
}

// ---------------------------------------------------------------- member names

const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u;
const RESERVED_NAMES = ['admin', 'administrator', 'moderator', 'veltrix', 'support', 'staff', 'админ', 'администратор', 'модератор', 'вельтрикс', 'поддержка', 'служба', 'команда'];
const RESERVED_KEYS = RESERVED_NAMES.map((n) => skeleton(n)).filter((k) => k !== '');

export interface CleanName {
  readonly displayName: string;
  /** Unique key: differently written look-alikes («Ivan», «Іvan», «ivan.») are the same name. */
  readonly key: string;
}

export function cleanDisplayName(raw: unknown): CleanName {
  if (typeof raw !== 'string') throw badRequest('displayName must be a string');
  const name = stripInvisible(raw).replace(/\s+/g, ' ');
  const length = [...name].length;
  if (length < LIMITS.nameMin || length > LIMITS.nameMax) throw badRequest(`displayName must be ${LIMITS.nameMin}-${LIMITS.nameMax} characters`);
  if (!NAME_PATTERN.test(name)) throw badRequest('Имя: буквы, цифры, пробел, точка, дефис и подчёркивание; начинается с буквы или цифры.');
  const key = skeleton(name);
  if (key.length < 2) throw badRequest('displayName is too short');
  if (stripLinks(name).linksRemoved > 0 || redactPersonalData(name).text !== name) throw badRequest('Имя не должно быть ссылкой, почтой или номером.');
  if (RESERVED_KEYS.some((r) => key.includes(r))) throw violation('NAME_RESERVED', 'Это имя зарезервировано: так называют себя сотрудники VeltriX.');
  return { displayName: name, key };
}
