/**
 * Final release — app lock with the phone's biometrics (fingerprint, face) or its screen lock.
 * Pure rules, tested; the component is AppLock.tsx.
 */

/** Stored on the device only (SecureStore): '1' — lock is on. */
export const APP_LOCK_KEY = 'veltrix.applock.v1';

/** A short trip out of the app (answering a message) does not ask again. */
export const APP_LOCK_GRACE_MS = 30_000;

export interface LockState {
  readonly enabled: boolean;
  /** When the app last went to the background, or null if it has not since unlock. */
  readonly backgroundSince: number | null;
}

/** Should the lock screen cover the app when it comes back to the foreground at `now`? */
export function shouldLockOnReturn(state: LockState, now: number): boolean {
  if (!state.enabled || state.backgroundSince === null) return false;
  return now - state.backgroundSince >= APP_LOCK_GRACE_MS;
}

/** Which way of unlocking the phone offers, in words for the switch's subtitle. */
export function unlockMethodName(types: readonly number[]): string {
  // expo-local-authentication AuthenticationType: 1 FINGERPRINT, 2 FACIAL_RECOGNITION, 3 IRIS
  if (types.includes(2)) return 'Face ID или распознавание лица';
  if (types.includes(1)) return 'отпечаток пальца';
  if (types.includes(3)) return 'радужка глаза';
  return 'блокировка экрана телефона';
}
