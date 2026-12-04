import { APP_LOCK_GRACE_MS, shouldLockOnReturn, unlockMethodName } from '../appLockModel';

describe('app lock rules', () => {
  it('locks only when switched on and the app was away longer than the grace period', () => {
    const t = 1_800_000_000_000;
    expect(shouldLockOnReturn({ enabled: false, backgroundSince: t }, t + 10 * 60_000)).toBe(false);
    expect(shouldLockOnReturn({ enabled: true, backgroundSince: null }, t)).toBe(false);
    expect(shouldLockOnReturn({ enabled: true, backgroundSince: t }, t + APP_LOCK_GRACE_MS - 1)).toBe(false);
    expect(shouldLockOnReturn({ enabled: true, backgroundSince: t }, t + APP_LOCK_GRACE_MS)).toBe(true);
  });

  it('names the unlock method the phone has', () => {
    expect(unlockMethodName([1, 2])).toBe('Face ID или распознавание лица');
    expect(unlockMethodName([1])).toBe('отпечаток пальца');
    expect(unlockMethodName([3])).toBe('радужка глаза');
    expect(unlockMethodName([])).toBe('блокировка экрана телефона');
  });
});
