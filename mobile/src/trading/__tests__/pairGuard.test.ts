import { initialRemote, pickKeyed, remoteFor, remoteReducer, RequestGate, symbolMatches } from '../pairGuard';
import type { RemoteAction, RemoteState } from '../pairGuard';

type S = RemoteState<string, string>;
type A = RemoteAction<string, string>;
const run = (state: S, ...actions: A[]): S => actions.reduce((s, a) => remoteReducer(s, a), state);

describe('pair switch: keyed remote state', () => {
  it('a late response for the old pair is dropped', () => {
    const s = run(initialRemote('A'), { type: 'start', key: 'A', token: 1, initial: true }, { type: 'start', key: 'B', token: 2, initial: true }, { type: 'success', key: 'A', token: 1, data: 'A-data' });
    expect(remoteFor(s, 'B')).toEqual({ data: null, error: null, loading: true, refreshing: false });
    const ok = run(s, { type: 'success', key: 'B', token: 2, data: 'B-data' });
    expect(remoteFor(ok, 'B').data).toBe('B-data');
    expect(remoteFor(ok, 'B').loading).toBe(false);
  });
  it('old data is never readable under the new key, even before the new request starts', () => {
    const s = run(initialRemote('A'), { type: 'start', key: 'A', token: 1, initial: true }, { type: 'success', key: 'A', token: 1, data: 'A-data' });
    expect(remoteFor(s, 'A').data).toBe('A-data');
    expect(remoteFor(s, 'B')).toEqual({ data: null, error: null, loading: true, refreshing: false });
  });
  it('an error for the old pair does not surface on the new pair', () => {
    const s = run(initialRemote('A'), { type: 'start', key: 'A', token: 1, initial: true }, { type: 'start', key: 'B', token: 2, initial: true }, { type: 'failure', key: 'A', token: 1, error: 'A failed' });
    expect(remoteFor(s, 'B').error).toBe(null);
    expect(remoteFor(s, 'B').loading).toBe(true);
    // and an error that was already shown for A disappears on the switch
    const shown = run(initialRemote('A'), { type: 'start', key: 'A', token: 1, initial: true }, { type: 'failure', key: 'A', token: 1, error: 'A failed' }, { type: 'start', key: 'B', token: 2, initial: true });
    expect(remoteFor(shown, 'B').error).toBe(null);
  });
  it('rapid A -> B -> A: only the last request counts, state is consistent', () => {
    let s: S = initialRemote('A');
    s = run(s, { type: 'start', key: 'A', token: 1, initial: true }, { type: 'start', key: 'B', token: 2, initial: true }, { type: 'start', key: 'A', token: 3, initial: true });
    // responses arrive out of order
    s = run(s, { type: 'success', key: 'B', token: 2, data: 'B-data' }, { type: 'success', key: 'A', token: 1, data: 'A-old-request' });
    expect(remoteFor(s, 'A')).toEqual({ data: null, error: null, loading: true, refreshing: false });
    s = run(s, { type: 'success', key: 'A', token: 3, data: 'A-data' });
    expect(remoteFor(s, 'A').data).toBe('A-data');
    expect(remoteFor(s, 'B').data).toBe(null);
  });
  it('a refresh of the same key keeps the data; a failed refresh keeps it and reports the error', () => {
    let s = run(initialRemote('A'), { type: 'start', key: 'A', token: 1, initial: true }, { type: 'success', key: 'A', token: 1, data: 'one' }, { type: 'start', key: 'A', token: 2, initial: false });
    expect(remoteFor(s, 'A')).toEqual({ data: 'one', error: null, loading: false, refreshing: true });
    s = run(s, { type: 'failure', key: 'A', token: 2, error: 'net' });
    expect(remoteFor(s, 'A')).toEqual({ data: 'one', error: 'net', loading: false, refreshing: false });
    s = run(s, { type: 'start', key: 'A', token: 3, initial: false }, { type: 'success', key: 'A', token: 3, data: 'two' });
    expect(remoteFor(s, 'A')).toEqual({ data: 'two', error: null, loading: false, refreshing: false });
  });
  it('a refresh superseded by a newer one cannot overwrite it; setData only for the current key', () => {
    let s = run(initialRemote('A'), { type: 'start', key: 'A', token: 1, initial: true }, { type: 'start', key: 'A', token: 2, initial: false }, { type: 'success', key: 'A', token: 2, data: 'new' }, { type: 'success', key: 'A', token: 1, data: 'old' });
    expect(remoteFor(s, 'A').data).toBe('new');
    s = run(s, { type: 'set', key: 'B', data: 'x' });
    expect(remoteFor(s, 'A').data).toBe('new');
  });
});

describe('pair switch: request gate and live messages', () => {
  it('only the newest token is current; invalidate drops everything in flight', () => {
    const gate = new RequestGate();
    const a = gate.next();
    const b = gate.next();
    expect(gate.isCurrent(a)).toBe(false);
    expect(gate.isCurrent(b)).toBe(true);
    gate.invalidate();
    expect(gate.isCurrent(b)).toBe(false);
  });
  it('live messages: a quote or book of another symbol is rejected, a keyed value is only visible under its own key', () => {
    expect(symbolMatches({ symbol: 'BTCUSDT' }, 'BTCUSDT')).toBe(true);
    expect(symbolMatches({ symbol: 'BTCUSDT' }, 'ETHUSDT')).toBe(false);
    expect(symbolMatches(null, 'ETHUSDT')).toBe(true);
    expect(symbolMatches({ symbol: 'BTCUSDT' }, null)).toBe(false);
    const entry = { key: 'BTCUSDT', value: 'btc-quote' };
    expect(pickKeyed(entry, 'BTCUSDT', 'initial')).toBe('btc-quote');
    expect(pickKeyed(entry, 'ETHUSDT', 'initial')).toBe('initial');
    expect(pickKeyed(entry, null, 'initial')).toBe('initial');
  });
});
