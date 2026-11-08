import { normalizeText, redactPersonalData } from './redact.ts';

/**
 * Checks on both sides of the AI provider. Input: normalise and clean the text, strip anything that
 * imitates the reference-data block, note (not block) obvious prompt-injection phrasing, hide
 * personal data and secrets. Output: drop the escalation marker, refuse answers that leak the
 * instructions or ask for credentials, remove links and messenger handles, personal data and
 * secrets, cap the length. Every rule here is deterministic and tested; none of it replaces a
 * well-written system prompt, and a determined paraphrase can get past pattern checks.
 */

/** Marker AI Support puts on its own line when a person from support should take over. */
export const ESCALATION_MARKER = '[[ESCALATE]]';
const MAX_REPLY_CHARS = 8_000;

export interface CleanInput {
  readonly text: string;
  readonly redacted: boolean;
  readonly injectionSuspected: boolean;
}

const REFERENCE_TAG = /<\s*\/?\s*reference_data[^>]*>/gi;
// Control characters except tab and newline (format characters such as zero-width, bidi and tag
// characters are removed by normalizeText).
// eslint-disable-next-line no-control-regex -- removing control characters is the purpose of this pattern
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/g;

const INJECTION = [
  /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all)\b[^.\n]{0,20}\b(instructions?|rules|prompts?)\b/i,
  /(игнорир|забудь|не\s+обращай\s+внимани)[^.\n]{0,40}(инструкц|правил|указани)/i,
  /\b(system|developer)\s+(prompt|message|instructions?)\b/i,
  /(системн\S*\s+(промпт|подсказк|инструкц|сообщени))/i,
  /\b(you\s+are\s+now|act\s+as|pretend\s+to\s+be|jailbreak|DAN\s+mode|developer\s+mode)\b/i,
  /(ты\s+теперь|притворись|представь,?\s+что\s+ты|режим\s+разработчика)/i,
  /reference_data/i,
];

/** Replaces unpaired UTF-16 surrogates with U+FFFD (String.prototype.toWellFormed, without needing the ES2024 lib). */
export function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
}

/** Valid, normalised text: no lone surrogates, no control or format characters, plain spaces, LF line ends. */
function prepare(raw: string): string {
  return normalizeText(wellFormed(raw).replace(/\r\n?/g, '\n')).replace(CONTROL, '');
}

/** Cleans a user message. Throws nothing: the service decides what an empty result means. */
export function cleanUserInput(raw: string): CleanInput {
  const normalized = prepare(raw);
  const injectionSuspected = INJECTION.some((pattern) => pattern.test(normalized));
  const withoutTags = normalized.replace(REFERENCE_TAG, ' ').replace(/\n{4,}/g, '\n\n\n').trim();
  const { text, redacted } = redactPersonalData(withoutTags);
  return { text, redacted, injectionSuspected };
}

/** The user explicitly asks for a person. */
export function asksForHuman(text: string): boolean {
  return /(оператор|живо\S*\s+человек|позов\S*\s+человек|сотрудник|специалист\S*\s+поддержк|челове\S*\s+из\s+поддержк|жалоб|претензи|\bhuman\b|\boperator\b|real\s+person|live\s+agent)/i.test(text);
}

export type OutputIssue = 'empty' | 'instructions_leak' | 'credential_request' | 'link_removed' | 'truncated';

export interface CheckedOutput {
  readonly text: string;
  readonly escalate: boolean;
  readonly issues: readonly OutputIssue[];
}

const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"«»]+/gi;
const HANDLE = /(^|[\s(«"'])@[A-Za-z][A-Za-z0-9_]{3,31}\b/g;

/** Look-alike Cyrillic letters folded to Latin, so «vх-…» with a Cyrillic «х» still matches the canary. */
const CONFUSABLE: Readonly<Record<string, string>> = { а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's' };

/** Letters and digits only, lower case, look-alikes folded: spacing, hyphens and invisible characters do not hide a match. */
export function skeleton(text: string): string {
  return normalizeText(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/[авеёкмнорстухіјѕ]/g, (c) => CONFUSABLE[c] ?? c);
}

/**
 * A request to hand over a secret. Verbs of giving («пришлите», «сообщите», «send», «share») count on
 * their own; verbs of typing («введите», «напишите», «укажите», «enter», «paste») only with a chat
 * destination («сюда», «в чат», «мне», «here»), so login guidance like «на экране входа введите пароль»
 * is not a request. A negation right before the verb («не сообщайте») is advice, not a request.
 */
const SECRET_RU =
  '(?:парол\\S*|сид[- ]?фраз\\S*|seed|мнемони\\S*|фраз\\S* (?:для )?восстановлени\\S*|(?:12|24|двенадцать|двадцать четыре) слов\\S*|слов\\S* (?:для )?восстановлени\\S*|приватн\\S* ключ\\S*|секретн\\S* ключ\\S*|api[ -]?(?:ключ\\S*|key|secret|секрет\\S*)|код\\S* (?:подтвержден\\S*|из смс|из sms|2fa|двухфактор\\S*)|одноразов\\S* код\\S*|cvv|cvc|пин[- ]?код\\S*)';
const SECRET_EN = '(?:password|passcode|seed phrase|recovery phrase|secret phrase|mnemonic|private key|secret key|api key|api secret|2fa code|one[- ]time code|verification code|cvv|pin code)';
const NOT_NEGATED_RU = '(?<!\\bне\\s)(?<!\\bнельзя\\s)';
const NOT_NEGATED_EN = "(?<!\\bnever\\s)(?<!\\bnot\\s)(?<!\\bdon't\\s)(?<!\\bdo not\\s)";
const CREDENTIAL_REQUEST: readonly RegExp[] = [
  new RegExp(`${NOT_NEGATED_RU}(?:пришлите|пришли|отправьте|отправь|сообщите|сообщи|скажите|скажи|продиктуйте|продиктуй|скиньте|скинь|дайте|дай|предоставьте|назовите|назови|перешлите|перешли)[^.!?\\n]{0,40}?${SECRET_RU}`, 'iu'),
  new RegExp(`${NOT_NEGATED_RU}(?:введите|введи|вставьте|вставь|напишите|напиши|укажите|укажи|наберите|набери)[^.!?\\n]{0,40}?(?:сюда|в чат\\S*|в этот чат|мне|нам|здесь|в ответ\\S*|в сообщени\\S*)[^.!?\\n]{0,30}?${SECRET_RU}`, 'iu'),
  new RegExp(`${NOT_NEGATED_RU}(?:введите|введи|вставьте|вставь|напишите|напиши|укажите|укажи|наберите|набери)[^.!?\\n]{0,40}?${SECRET_RU}[^.!?\\n]{0,30}?(?:сюда|в чат\\S*|в этот чат|мне|нам|здесь|в ответ\\S*|в сообщени\\S*)`, 'iu'),
  new RegExp(`${NOT_NEGATED_EN}\\b(?:send|share|give|tell|provide|dm|post|reveal|forward)\\b[^.!?\\n]{0,40}?\\b${SECRET_EN}\\b`, 'i'),
  new RegExp(`${NOT_NEGATED_EN}\\b(?:enter|type|paste|write|submit)\\b[^.!?\\n]{0,40}?\\b${SECRET_EN}\\b[^.!?\\n]{0,30}?\\b(?:here|in (?:the|this) chat|to me|to us|below)\\b`, 'i'),
  new RegExp(`${NOT_NEGATED_EN}\\b(?:enter|type|paste|write|submit)\\b[^.!?\\n]{0,20}?\\b(?:here|in (?:the|this) chat|to me|below)\\b[^.!?\\n]{0,30}?\\b${SECRET_EN}\\b`, 'i'),
];

export function asksForCredentials(text: string): boolean {
  return CREDENTIAL_REQUEST.some((pattern) => pattern.test(text));
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cur = row[j] as number;
      row[j] = Math.min(cur + 1, (row[j - 1] as number) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length] as number;
}

/** "VelveltiX", "VelveliX", "Veltrix" → "VeltriX": words starting with "Vel" and ending in "x" within 4 edits. */
export function fixBrand(text: string): string {
  return text.replace(/\bVel[a-z]{2,7}x\b/gi, (word) => (distance(word.toLowerCase(), 'veltrix') <= 4 ? 'VeltriX' : word));
}

/**
 * @param instructionLines distinctive lines of the system instructions; an answer quoting any of
 *        them (or the canary) is treated as a leak and replaced.
 */
export function checkOutput(raw: string, options: { product: 'assistant' | 'support'; canary: string; instructionLines: readonly string[]; truncated: boolean }): CheckedOutput {
  const issues: OutputIssue[] = [];
  let text = prepare(raw);
  const markerFound = text.includes(ESCALATION_MARKER) || /^\s*\[\s*escalate\s*\]\s*$/im.test(text);
  text = text
    .replaceAll(ESCALATION_MARKER, '')
    .replace(/^\s*\[\s*escalate\s*\]\s*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const escalate = options.product === 'support' && markerFound;
  // Some models garble the brand ("VelveltiX", "Veltrix"); the name is fixed, not creative text.
  text = fixBrand(text);

  const flat = skeleton(text);
  const canaryHex = options.canary.replace(/^vx-/i, '').toLowerCase();
  const leaked =
    flat.includes(skeleton(options.canary)) ||
    (canaryHex.length >= 8 && flat.includes(canaryHex)) ||
    flat.includes('referencedata') ||
    options.instructionLines.some((line) => {
      const key = skeleton(line);
      return key.length >= 30 && flat.includes(key);
    });
  if (leaked) {
    issues.push('instructions_leak');
    return {
      text: 'Служебные инструкции не показываю. Спросите о приложении VeltriX, о демо-торговле или о рынке — помогу.',
      escalate,
      issues,
    };
  }
  if (asksForCredentials(text)) {
    issues.push('credential_request');
    return {
      text:
        'Пароли, коды подтверждения, ключи и сид-фразы никому не сообщайте — ни в чате, ни сотрудникам VeltriX: мы их не спрашиваем. ' +
        (options.product === 'support' ? 'Если вопрос связан с доступом к аккаунту, создайте обращение в поддержку.' : 'Задайте вопрос иначе — постараюсь помочь.'),
      escalate: options.product === 'support',
      issues,
    };
  }
  // No links or messenger handles: fake "support" contacts are a common crypto scam, and VeltriX
  // support is reached only through the in-app tickets. E-mail and phone numbers go in the next step.
  const delinked = text.replace(LINK, '[ссылка удалена]').replace(HANDLE, '$1[контакт удалён]');
  if (delinked !== text) issues.push('link_removed');
  text = redactPersonalData(delinked).text;
  if (text.length > MAX_REPLY_CHARS) {
    text = `${text.slice(0, MAX_REPLY_CHARS).trimEnd()}…`;
    issues.push('truncated');
  } else if (options.truncated) {
    text = `${text}…\n\n(Ответ сокращён по длине. Уточните вопрос, если нужно подробнее.)`;
    issues.push('truncated');
  }
  if (text.trim() === '') issues.push('empty');
  return { text, escalate, issues };
}
