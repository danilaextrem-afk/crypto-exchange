import { SAMPLE_BOOK, SCENARIOS, defaultValues, fmt, getScenario, stopScenarioPath } from '../scenarios';
import { applyTrade, cancelResting, limitLegFills, matchAgainstBook, newRestingOrder, simulateOco, simulateStop, stopTriggers } from '../sim';

function sub(actual: unknown, expected: Record<string, unknown>): void {
  for (const k of Object.keys(expected)) expect((actual as Record<string, unknown>)[k]).toEqual(expected[k]);
}

describe('LIMIT against a sample book', () => {
  it('fills fully at acceptable levels, best price first', () => {
    const r = matchAgainstBook(SAMPLE_BOOK, 'BUY', 0.8, 100.4);
    expect(r.fills).toEqual([{ price: 100.2, qty: 0.5 }, { price: 100.4, qty: 0.3 }]);
    expect(r.status).toBe('FILLED');
    expect(r.rests).toBe(false);
    expect(r.avgPrice).toBeCloseTo((100.2 * 0.5 + 100.4 * 0.3) / 0.8, 5);
  });
  it('fills partly and leaves the rest in the book', () => {
    const r = matchAgainstBook(SAMPLE_BOOK, 'BUY', 2, 100.4);
    expect(r.filledQty).toBe(1.3);
    expect(r.remainingQty).toBe(0.7);
    expect(r.status).toBe('PARTIALLY_FILLED');
    expect(r.rests).toBe(true);
  });
  it('waits as NEW when the price is not reached (BUY below ask, SELL above bid)', () => {
    sub(matchAgainstBook(SAMPLE_BOOK, 'BUY', 1, 99.5), { status: 'NEW', filledQty: 0, rests: true, avgPrice: null });
    sub(matchAgainstBook(SAMPLE_BOOK, 'SELL', 1, 101), { status: 'NEW', filledQty: 0 });
  });
  it('sells into bids not below the limit', () => {
    const r = matchAgainstBook(SAMPLE_BOOK, 'SELL', 1, 99.8);
    expect(r.fills).toEqual([{ price: 100, qty: 0.6 }, { price: 99.8, qty: 0.4 }]);
  });
});

describe('MARKET sweep', () => {
  it('never exceeds visible volume and cancels the rest', () => {
    const r = matchAgainstBook(SAMPLE_BOOK, 'BUY', 8, null);
    expect(r.filledQty).toBe(4.5);
    expect(r.remainingQty).toBe(3.5);
    expect(r.status).toBe('PARTIALLY_FILLED');
    expect(r.rests).toBe(false);
  });
  it('is rejected when the book is empty', () => {
    expect(matchAgainstBook({ asks: [], bids: [] }, 'BUY', 1, null).status).toBe('REJECTED');
  });
});

describe('stop triggers', () => {
  it('uses the right direction for each type', () => {
    expect(stopTriggers('STOP_MARKET', 'SELL', 98, 98)).toBe(true);
    expect(stopTriggers('STOP_MARKET', 'SELL', 98, 99)).toBe(false);
    expect(stopTriggers('STOP_MARKET', 'BUY', 102, 102.5)).toBe(true);
    expect(stopTriggers('STOP_LIMIT', 'SELL', 98, 97)).toBe(true);
    expect(stopTriggers('TAKE_PROFIT', 'SELL', 102, 101)).toBe(false);
    expect(stopTriggers('TAKE_PROFIT', 'SELL', 102, 102.1)).toBe(true);
    expect(stopTriggers('TAKE_PROFIT', 'BUY', 98, 97.9)).toBe(true);
  });
  it('stays triggered after the first hit', () => {
    const run = simulateStop('STOP_MARKET', 'SELL', 98, [100, 99, 97.5, 99.5]);
    expect(run.triggerIndex).toBe(2);
    expect(run.ticks.map((t) => t.triggered)).toEqual([false, false, true, true]);
  });
  it('never triggers if the path stays away', () => {
    expect(simulateStop('STOP_MARKET', 'SELL', 98, [100, 99, 100]).triggerIndex).toBeNull();
  });
});

describe('OCO', () => {
  it('limit leg wins on a rise and cancels the stop leg', () => {
    const r = simulateOco('SELL', 103, 97, [100, 102, 103.2, 96]);
    expect(r.winner).toBe('LIMIT');
    expect(r.winnerIndex).toBe(2);
    sub(r.ticks[3], { limit: 'FILLED', stop: 'CANCELLED' });
  });
  it('stop leg wins on a fall and cancels the limit leg', () => {
    const r = simulateOco('SELL', 103, 97, [100, 97, 104]);
    expect(r.winner).toBe('STOP');
    sub(r.ticks[2], { limit: 'CANCELLED', stop: 'TRIGGERED' });
  });
  it('both wait in a range', () => {
    const r = simulateOco('SELL', 103, 97, [100, 101, 99]);
    expect(r.winner).toBeNull();
    expect(r.ticks.every((t) => t.limit === 'NEW' && t.stop === 'NEW')).toBe(true);
  });
  it('never has both legs active after a winner', () => {
    for (const path of [[100, 104, 90], [100, 90, 104]]) {
      const r = simulateOco('SELL', 103, 97, path);
      for (const t of r.ticks.slice(r.winnerIndex ?? 0)) expect([t.limit, t.stop].filter((s) => s === 'CANCELLED').length).toBe(1);
    }
    expect(limitLegFills('BUY', 98, 97)).toBe(true);
  });
});

describe('partial fill and cancel', () => {
  it('moves NEW → PARTIALLY_FILLED → FILLED and never overfills', () => {
    let o = newRestingOrder(1);
    o = applyTrade(o, 0.3);
    expect(o).toEqual({ qty: 1, filledQty: 0.3, status: 'PARTIALLY_FILLED' });
    o = applyTrade(o, 0.25);
    o = applyTrade(o, 5);
    expect(o).toEqual({ qty: 1, filledQty: 1, status: 'FILLED' });
    expect(applyTrade(o, 1)).toBe(o);
  });
  it('cancel keeps the filled part and releases the rest', () => {
    const o = applyTrade(newRestingOrder(1), 0.55);
    const r = cancelResting(o);
    expect(r.order).toEqual({ qty: 1, filledQty: 0.55, status: 'CANCELLED' });
    expect(r.released).toBe(0.45);
    expect(cancelResting(r.order).released).toBe(0);
  });
});

describe('scenarios', () => {
  it('has at least 4, each with a unique id and steps for every parameter combination', () => {
    expect(SCENARIOS.length >= 4).toBe(true);
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(SCENARIOS.length);
    for (const s of SCENARIOS) {
      const combos = s.params.reduce<Record<string, string>[]>((acc, p) => acc.flatMap((a) => p.options.map((o) => ({ ...a, [p.key]: o.value }))), [{}]);
      for (const values of combos) {
        const steps = s.run(values);
        expect(steps.length >= 3).toBe(true);
        for (const st of steps) {
          expect(st.title.trim() === '').toBe(false);
          expect(st.text.trim() === '').toBe(false);
        }
        expect(steps[0]!.text).toContain('выдуман');
      }
      expect(getScenario(s.id)).toBe(s);
      expect(Object.keys(defaultValues(s)).length).toBe(s.params.length);
    }
  });
  it('the stop scenario always triggers (path crosses the level)', () => {
    for (const stop of [98, 102]) {
      const path = stopScenarioPath(stop);
      expect(simulateStop(stop < 100 ? 'STOP_MARKET' : 'TAKE_PROFIT', 'SELL', stop, path).triggerIndex === null).toBe(false);
    }
  });
  it('OCO scenario reports the cancelled sibling', () => {
    const s = getScenario('oco-pair')!;
    expect(s.run({ path: 'up' }).some((x) => x.text.includes('Стоп-нога отменена'))).toBe(true);
    expect(s.run({ path: 'down' }).some((x) => x.text.includes('Лимитная нога отменена'))).toBe(true);
  });
  it('partial scenario: cancel keeps the filled part', () => {
    const steps = getScenario('partial-fill')!.run({ action: 'cancel' });
    expect(steps[steps.length - 1]!.text).toContain('CANCELLED');
    expect(getScenario('partial-fill')!.run({ action: 'wait' }).some((x) => x.text.includes('исполнен целиком'))).toBe(true);
  });
  it('formats numbers with a decimal comma', () => {
    expect(fmt(1.5)).toBe('1,5');
    expect(fmt(2)).toBe('2');
    expect(fmt(0.45)).toBe('0,45');
  });
});
