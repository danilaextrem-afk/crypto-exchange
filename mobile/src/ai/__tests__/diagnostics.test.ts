import { ApiError } from '../../api/client';
import type { AiStatus } from '../../api/contracts';
import { aiCheck, marketCheck, serverCheck, ticketsCheck } from '../diagnostics';

const ai: AiStatus = {
  assistant: { available: true, reason: null },
  support: { available: true, reason: null, helpCenter: true },
  provider: 'openai_compatible',
  model: 'openai/gpt-oss-120b',
  degraded: false,
  quotaExhausted: false,
  limits: { maxInputChars: 2000, dailyRequests: 50, dailyTokens: 100000, usedRequests: 3, usedTokens: 900, requestsPerMinute: 6 },
};

describe('AI Support diagnostics', () => {
  it('server: signed in / offline / session ended — each with its article', () => {
    expect(serverCheck({ ok: true, value: {} }).tone).toBe('ok');
    const off = serverCheck({ ok: false, error: new ApiError('NETWORK', 'x', 0) });
    expect([off.tone, off.articleId]).toEqual(['error', 'connection-problems']);
    const out = serverCheck({ ok: false, error: new ApiError('UNAUTHORIZED', 'x', 401) });
    expect([out.tone, out.articleId]).toEqual(['error', 'login-problems']);
  });

  it('market: all live / some / none', () => {
    expect(marketCheck({ ok: true, value: { total: 2, live: 2 } }).tone).toBe('ok');
    expect(marketCheck({ ok: true, value: { total: 2, live: 1 } }).tone).toBe('warn');
    expect(marketCheck({ ok: true, value: { total: 2, live: 0 } }).tone).toBe('error');
  });

  it('AI: works / not connected / e-mail / own limit / model down or free quota gone — never «ok» when it is not', () => {
    expect(aiCheck({ ok: true, value: ai }).tone).toBe('ok');
    expect(aiCheck({ ok: true, value: { ...ai, provider: null } }).text).toContain('не подключён');
    expect(aiCheck({ ok: true, value: { ...ai, assistant: { available: false, reason: 'EMAIL_NOT_VERIFIED' } } }).text).toContain('Подтвердите почту');
    expect(aiCheck({ ok: true, value: { ...ai, limits: { ...ai.limits, usedRequests: 50 } } }).text).toContain('лимит');
    const down = aiCheck({ ok: true, value: { ...ai, degraded: true } });
    expect(down.tone).toBe('warn');
    expect(down.text).toContain('не отвечает');
    const quota = aiCheck({ ok: true, value: { ...ai, degraded: true, quotaExhausted: true } });
    expect([quota.tone, quota.text.includes('квота')]).toEqual(['warn', true]);
  });

  it('tickets: an operator-less server says the tickets wait, it does not pretend', () => {
    const base = { ticketsEnabled: true, email: null, aiAvailable: true, helpCenter: true as const };
    expect(ticketsCheck({ ok: true, value: { ...base, operatorConnected: true } }).tone).toBe('ok');
    const waiting = ticketsCheck({ ok: true, value: { ...base, operatorConnected: false } });
    expect(waiting.tone).toBe('warn');
    expect(waiting.text).toContain('ждать обработки');
  });
});
