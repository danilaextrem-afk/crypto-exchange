import { CHART_SETTINGS_VERSION, DEFAULT_PARAMS, defaultSettings, editParam, parseSettings, serializeSettings } from '../chartSettings';

const v1 = {
  version: 1,
  interval: '15m',
  indicators: { ma7: false, ma25: true, ema20: true, bb: true, rsi: true, volume: false },
  params: { ma7: 9, ma25: 30, ema20: 21, rsiPeriod: 10, bbPeriod: 25, bbWidth: 2.5 },
  drawings: { BTCUSDT: [{ id: 'a', kind: 'level', p: 100, color: 'accent' }] },
};

describe('chart settings schema v2', () => {
  it('migrates v1: keeps every stored value, new indicators off with default periods, not flagged as recovered', () => {
    const { settings, recovered } = parseSettings(JSON.stringify(v1));
    expect(recovered).toBe(false);
    expect(settings.version).toBe(CHART_SETTINGS_VERSION);
    expect(settings.interval).toBe('15m');
    expect(settings.indicators).toEqual({ ...v1.indicators, macd: false, stoch: false, vwap: false });
    expect(settings.params).toEqual({ ...v1.params, macdFast: 12, macdSlow: 26, macdSignal: 9, stochK: 14, stochSmooth: 3, stochD: 3 });
    expect(settings.drawings.BTCUSDT?.length).toBe(1);
    // and it is written back as v2
    expect((JSON.parse(serializeSettings(settings)) as { version: number }).version).toBe(2);
  });
  it('round-trips v2', () => {
    const s = defaultSettings();
    s.indicators.macd = true;
    s.params.macdFast = 8;
    s.params.stochK = 21;
    const back = parseSettings(serializeSettings(s)).settings;
    expect(back.indicators.macd).toBe(true);
    expect(back.params.macdFast).toBe(8);
    expect(back.params.stochK).toBe(21);
  });
  it('bad fields fall back one by one; fast >= slow resets the pair; unknown future version and junk use defaults', () => {
    const { settings } = parseSettings(JSON.stringify({ version: 2, indicators: { macd: 'yes', vwap: true }, params: { macdFast: 30, macdSlow: 20, macdSignal: 1000, stochK: 2.5, stochSmooth: 5 } }));
    expect(settings.indicators.macd).toBe(false);
    expect(settings.indicators.vwap).toBe(true);
    expect([settings.params.macdFast, settings.params.macdSlow]).toEqual([12, 26]);
    expect(settings.params.macdSignal).toBe(DEFAULT_PARAMS.macdSignal);
    expect(settings.params.stochK).toBe(14);
    expect(settings.params.stochSmooth).toBe(5);
    expect(parseSettings(JSON.stringify({ version: 3 })).recovered).toBe(true);
    expect(parseSettings('{oops').settings).toEqual(defaultSettings());
    expect(parseSettings(null).recovered).toBe(false);
  });
});

describe('editParam range validation', () => {
  it('accepts values inside the range and returns new params without mutating', () => {
    const r = editParam(DEFAULT_PARAMS, 'macdSignal', '10');
    expect(r.ok && r.params.macdSignal).toBe(10);
    expect(DEFAULT_PARAMS.macdSignal).toBe(9);
    const w = editParam(DEFAULT_PARAMS, 'bbWidth', '2,5');
    expect(w.ok && w.params.bbWidth).toBe(2.5);
  });
  it('rejects empty, text, fractions for integers, out of range, and fast >= slow', () => {
    for (const [key, text] of [['rsiPeriod', ''], ['rsiPeriod', 'abc'], ['rsiPeriod', '1'], ['rsiPeriod', '101'], ['rsiPeriod', '14.5'], ['rsiPeriod', '-3'], ['bbWidth', '5'], ['stochSmooth', '0'], ['macdFast', '26'], ['macdSlow', '12']] as const) {
      expect(editParam(DEFAULT_PARAMS, key, text).ok).toBe(false);
    }
  });
});
