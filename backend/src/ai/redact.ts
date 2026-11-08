import { BIP39_ENGLISH } from './bip39-english.ts';

/**
 * Removes personal and secret data from text before it is stored or sent to an AI provider (and
 * from the provider's answer). Conservative by design: it is better to hide a harmless number than
 * to leak a card number. The placeholders are visible to the user, so it is clear what was hidden.
 *
 * Detection runs on normalised text (normalizeText): full-width digits and «＠» become ASCII,
 * invisible characters (soft hyphen, zero-width, bidi, tag characters, grapheme joiners — Unicode's
 * format and default-ignorable characters) are dropped and every
 * kind of space (NBSP, narrow NBSP — the usual Russian number grouping) becomes a plain space.
 */
export function normalizeText(text: string): string {
  return text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/\p{Zs}/gu, ' ');
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Twelve or more BIP-39 words in a row (numbering such as «1.» or «2)» and commas allowed between them). */
function hideSeedPhrases(text: string): string {
  const words = [...text.matchAll(/[A-Za-z]+/g)];
  const spans: Array<[number, number]> = [];
  let start = 0;
  const flush = (end: number) => {
    if (end - start >= 12) {
      const first = words[start];
      const last = words[end - 1];
      if (first?.index !== undefined && last?.index !== undefined) spans.push([first.index, last.index + last[0].length]);
    }
  };
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const previous = words[i - 1];
    const isWord = word !== undefined && BIP39_ENGLISH.has(word[0].toLowerCase());
    const joined =
      previous !== undefined && previous.index !== undefined && word?.index !== undefined && /^[\s,.;:()\d-]*$/.test(text.slice(previous.index + previous[0].length, word.index));
    if (!isWord || !joined || !BIP39_ENGLISH.has(previous?.[0].toLowerCase() ?? '')) {
      flush(i);
      start = isWord ? i : i + 1;
    }
  }
  flush(words.length);
  let result = text;
  for (const [from, to] of spans.reverse()) result = `${result.slice(0, from)}[сид-фраза скрыта]${result.slice(to)}`;
  return result;
}

const BASE58 = '[1-9A-HJ-NP-Za-km-z]';

const RULES: ReadonlyArray<[RegExp, string | ((match: string, ...groups: string[]) => string)]> = [
  [/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '[секрет]'],
  // Wallet keys: extended private keys (xprv/yprv/zprv/tprv) and WIF private keys.
  [new RegExp(`\\b[xyzt]prv${BASE58}{100,112}\\b`, 'g'), '[приватный ключ скрыт]'],
  [new RegExp(`\\b[5KLc]${BASE58}{50,51}\\b`, 'g'), '[приватный ключ скрыт]'],
  // Tokens and keys before numbers, so their digits are not mistaken for phone numbers.
  [/\b(?:vxs_|sk-|sk_live_|sk_test_|ghp_|xox[abpr]-|AKIA)[A-Za-z0-9_-]{8,}\b/g, '[секрет]'],
  [/\b(?:0x)?[a-fA-F0-9]{64}\b/g, '[секрет]'],
  // «API key: …», «secret = …», «ключ …», «токен …» followed by a long value (exchange keys are 16+ characters).
  [
    /(\b(?:api[\s_-]?(?:key|secret)|secret(?:[\s_-]?key)?|access[\s_-]?key|private[\s_-]?key|token)\b|(?:ключ\S*|секрет\S*|токен\S*))(\s*[:=—-]?\s*["'«]?)([A-Za-z0-9_+/=-]{16,})/giu,
    (_match, label: string, gap: string) => `${label}${gap}[секрет]`,
  ],
  // Long random-looking tokens (letters and digits mixed) with no label at all.
  [/\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{32,}\b/g, '[секрет]'],
  [/[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63})*\.\p{L}{2,24}/gu, '[почта]'],
  [/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,3})?\b/g, '[счёт]'],
  [
    /\b(?:\d[ .-]?){12,18}\d\b/g,
    (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 13 && digits.length <= 19 && luhnValid(digits) ? '[карта]' : match;
    },
  ],
  [
    /(?<![\w.])\+?\d[\d ().-]{8,}\d(?![\w.])/g,
    (match) => {
      if (match.replace(/\D/g, '').length < 10) return match;
      // «2 040 000 000 000» or «1.000.000.000» is an amount grouped by thousands, not a phone number.
      if (/^\d{1,3}(?:([ .])\d{3})(?:\1\d{3})+$/.test(match)) return match;
      // One decimal point is an amount («9398.7942949»); phone numbers written with dots use several.
      if ((match.match(/\./g) ?? []).length === 1) return match;
      return '[телефон]';
    },
  ],
];

export function redactPersonalData(text: string): { text: string; redacted: boolean } {
  const normalized = normalizeText(text);
  let result = hideSeedPhrases(normalized);
  for (const [pattern, replacement] of RULES) {
    result = typeof replacement === 'string' ? result.replace(pattern, replacement) : result.replace(pattern, replacement as (substring: string, ...args: string[]) => string);
  }
  return { text: result, redacted: result !== normalized };
}
