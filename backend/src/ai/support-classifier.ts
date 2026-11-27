import type { TicketCategory } from '../contracts/api-types.ts';

/**
 * Category of a support request, decided on the server by keywords (deterministic, no AI call, no
 * cost): the ticket form starts with it, AI Support shows it, and a ticket created without a
 * category gets it. The user can always choose another one.
 *
 * Order matters: a crash while trading is a bug; «не могу войти» is the account even if it mentions
 * the app. Ties go to the first category in this list.
 */
const RULES: readonly { category: Exclude<TicketCategory, 'other'>; words: RegExp }[] = [
  { category: 'bug', words: /ошибк|сбой|вылет|завис|не (откр|загруж|работа|грузит|отвеча)|пуст(ой|ая) экран|бел(ый|ая) экран|crash|bug|error|freez|не реагир|глюк|нет связи|не удалось/i },
  { category: 'account', words: /войти|вход|логин|парол|регистрац|аккаунт|почт|e-?mail|код подтвержд|сесси|выйти|выход|удал(ить|ение) аккаунт|сменить имя|профил|заблокир|login|password|sign ?(in|up)|account/i },
  { category: 'trading', words: /заявк|ордер|сделк|купить|продать|покупк|продаж|лимит|исполн|отклон|комисси|резерв|баланс|демо-?сч|портфел|позици|p&l|pnl|order|trade|fee|balance|portfolio/i },
  { category: 'market_data', words: /цен[аы]|котировк|график|свеч|стакан|спред|bybit|coingecko|курс|данные рынка|устарел|live|price|chart|candle|quote|order ?book/i },
];

export interface Classification {
  readonly category: TicketCategory;
  /** Scores per category (number of matching rules), for tests and the operator's eyes. */
  readonly matched: readonly TicketCategory[];
}

export function classifySupportText(text: string): Classification {
  const matched = RULES.filter((r) => r.words.test(text)).map((r) => r.category);
  return { category: matched[0] ?? 'other', matched };
}

export const CATEGORY_LABEL: Record<TicketCategory, string> = {
  account: 'Аккаунт и вход',
  trading: 'Демо-торговля и счёт',
  market_data: 'Рыночные данные',
  bug: 'Ошибка приложения',
  other: 'Другое',
};
