import { createSettingsWriteGate } from '../settingsWriteGate';

describe('settings writes', () => {
  it('rejects a second tap before the first optimistic write settles', () => {
    const gate = createSettingsWriteGate();
    const releaseFirst = gate.acquire();
    expect(typeof releaseFirst).toBe('function');
    expect(gate.acquire()).toBe(null);
    releaseFirst?.();
    const releaseRetry = gate.acquire();
    expect(typeof releaseRetry).toBe('function');
    releaseRetry?.();
  });

  it('does not let a stale cleanup unlock a newer write', () => {
    const gate = createSettingsWriteGate();
    const releaseFirst = gate.acquire();
    releaseFirst?.();
    const releaseSecond = gate.acquire();
    releaseFirst?.();
    expect(gate.acquire()).toBe(null);
    releaseSecond?.();
    expect(typeof gate.acquire()).toBe('function');
  });
});
