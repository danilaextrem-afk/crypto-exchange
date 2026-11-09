import { ApiError } from '../api/client';
import type { AiStatus, SupportStatus } from '../api/contracts';

/**
 * AI Support «Проверить приложение»: the common problems checked on the real server, each with what it
 * means and where the answer is. Pure mapping (tested); the screen only runs the calls.
 */
export type CheckTone = 'ok' | 'warn' | 'error';

export interface CheckResult {
  readonly id: 'server' | 'market' | 'ai' | 'tickets';
  readonly title: string;
  readonly tone: CheckTone;
  readonly text: string;
  /** Help-center article that explains this state. */
  readonly articleId?: string;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

export interface QuotesProbe {
  readonly total: number;
  readonly live: number;
}

const offline = (e: unknown) => e instanceof ApiError && e.isOffline;
const code = (e: unknown) => (e instanceof ApiError ? e.code : null);

export function serverCheck(me: Outcome<unknown>): CheckResult {
  if (me.ok) return { id: 'server', title: 'Сервер и вход', tone: 'ok', text: 'Сервер VeltriX отвечает, вход выполнен.' };
  if (offline(me.error)) return { id: 'server', title: 'Сервер и вход', tone: 'error', text: 'Нет связи с сервером VeltriX. Проверьте интернет или адрес сервера.', articleId: 'connection-problems' };
  if (code(me.error) === 'UNAUTHORIZED') return { id: 'server', title: 'Сервер и вход', tone: 'error', text: 'Сеанс завершён. Войдите снова.', articleId: 'login-problems' };
  return { id: 'server', title: 'Сервер и вход', tone: 'error', text: 'Сервер ответил ошибкой. Повторите проверку через минуту.', articleId: 'errors-explained' };
}

export function marketCheck(q: Outcome<QuotesProbe>): CheckResult {
  if (!q.ok) return { id: 'market', title: 'Рыночные данные', tone: 'error', text: offline(q.error) ? 'Нет связи с сервером — цены не обновляются.' : 'Цены сейчас не получены.', articleId: 'connection-problems' };
  const { total, live } = q.value;
  if (total > 0 && live === total) return { id: 'market', title: 'Рыночные данные', tone: 'ok', text: `Котировки идут: ${live} из ${total} пар.` };
  if (live > 0) return { id: 'market', title: 'Рыночные данные', tone: 'warn', text: `Котировки есть по ${live} из ${total} пар; по остальным торговля приостановлена.`, articleId: 'connection-problems' };
  return { id: 'market', title: 'Рыночные данные', tone: 'error', text: 'Поток котировок недоступен: заявки не принимаются, пока цены не вернутся.', articleId: 'connection-problems' };
}

export function aiCheck(s: Outcome<AiStatus>): CheckResult {
  if (!s.ok) return { id: 'ai', title: 'AI Assistant и AI Support', tone: 'error', text: 'Состояние AI не получено.', articleId: 'ai-limits' };
  const a = s.value;
  if (a.provider === null) return { id: 'ai', title: 'AI Assistant и AI Support', tone: 'warn', text: 'AI на сервере не подключён. Справка и обращения работают.', articleId: 'ai-limits' };
  if (a.assistant.reason === 'EMAIL_NOT_VERIFIED') return { id: 'ai', title: 'AI Assistant и AI Support', tone: 'warn', text: 'Подтвердите почту — после этого AI начнёт отвечать.', articleId: 'ai-limits' };
  if (a.limits.dailyRequests > 0 && a.limits.usedRequests >= a.limits.dailyRequests)
    return { id: 'ai', title: 'AI Assistant и AI Support', tone: 'warn', text: `Ваш дневной лимит вопросов исчерпан (${a.limits.usedRequests} из ${a.limits.dailyRequests}). Завтра лимит обновится.`, articleId: 'ai-limits' };
  if (a.quotaExhausted) return { id: 'ai', title: 'AI Assistant и AI Support', tone: 'warn', text: 'Бесплатная дневная квота модели AI исчерпана — до её обновления ответы приходят из справки. Платный провайдер не подключается.', articleId: 'ai-limits' };
  if (a.degraded) return { id: 'ai', title: 'AI Assistant и AI Support', tone: 'warn', text: 'Модель AI сейчас не отвечает — ответы приходят из справки. Повторите позже.', articleId: 'ai-limits' };
  return { id: 'ai', title: 'AI Assistant и AI Support', tone: 'ok', text: `AI работает. Сегодня задано ${a.limits.usedRequests} из ${a.limits.dailyRequests} вопросов.` };
}

export function ticketsCheck(s: Outcome<SupportStatus>): CheckResult {
  if (!s.ok) return { id: 'tickets', title: 'Обращения', tone: 'error', text: 'Состояние поддержки не получено.' };
  if (!s.value.ticketsEnabled) return { id: 'tickets', title: 'Обращения', tone: 'warn', text: 'Обращения на этом сервере выключены. Напишите на почту поддержки.' };
  return s.value.operatorConnected
    ? { id: 'tickets', title: 'Обращения', tone: 'ok', text: 'Обращения принимаются и сразу передаются сотруднику.' }
    : { id: 'tickets', title: 'Обращения', tone: 'warn', text: 'Обращения сохраняются, но сотрудник сейчас не подключён: они будут ждать обработки.' };
}
