import * as LocalAuthentication from 'expo-local-authentication';
import * as SecureStore from 'expo-secure-store';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AppState, Platform, StyleSheet, Text, View } from 'react-native';

import { Button } from '../components';
import { colors, spacing, typography } from '../theme';
import { BrandMark } from '../ui/Brand';
import { APP_LOCK_KEY, shouldLockOnReturn, unlockMethodName } from './appLockModel';

/**
 * Final release — app lock. When it is on, the app opens covered and comes back covered after
 * 30 seconds in the background; the cover goes away only after the phone confirms its owner
 * (biometrics, or the phone's own screen lock as a fallback). The setting lives on the device
 * (SecureStore = Android Keystore / iOS Keychain), not on the server. Not offered on the website.
 */
interface AppLockValue {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly method: string;
  /** Switching on asks the owner first, so a lock that can not be opened is never set. */
  setEnabled(next: boolean): Promise<boolean>;
}

const Ctx = createContext<AppLockValue>({ available: false, enabled: false, method: '', setEnabled: async () => false });

export const useAppLock = () => useContext(Ctx);

async function confirmOwner(prompt: string): Promise<boolean> {
  const result = await LocalAuthentication.authenticateAsync({ promptMessage: prompt, cancelLabel: 'Отмена', disableDeviceFallback: false });
  return result.success;
}

export function AppLockProvider({ children }: { children: ReactNode }) {
  const native = Platform.OS !== 'web';
  const [available, setAvailable] = useState(false);
  const [enabled, setEnabledState] = useState(false);
  const [locked, setLocked] = useState(false);
  const [method, setMethod] = useState('');
  const [error, setError] = useState<string | null>(null);
  const backgroundSince = useRef<number | null>(null);

  useEffect(() => {
    if (!native) return;
    let alive = true;
    void (async () => {
      try {
        const [hardware, enrolled, types, stored] = await Promise.all([
          LocalAuthentication.hasHardwareAsync(),
          LocalAuthentication.isEnrolledAsync(),
          LocalAuthentication.supportedAuthenticationTypesAsync(),
          SecureStore.getItemAsync(APP_LOCK_KEY),
        ]);
        const level = await LocalAuthentication.getEnrolledLevelAsync();
        if (!alive) return;
        // Biometrics enrolled, or at least a screen lock (PIN, pattern, password) on the phone.
        const can = (hardware && enrolled) || level !== LocalAuthentication.SecurityLevel.NONE;
        setAvailable(can);
        setMethod(unlockMethodName(hardware && enrolled ? types : []));
        const on = stored === '1' && can;
        setEnabledState(on);
        setLocked(on);
      } catch {
        if (alive) setAvailable(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [native]);

  useEffect(() => {
    if (!native) return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') backgroundSince.current = Date.now();
      else if (state === 'active') {
        if (shouldLockOnReturn({ enabled, backgroundSince: backgroundSince.current }, Date.now())) setLocked(true);
        backgroundSince.current = null;
      }
    });
    return () => sub.remove();
  }, [native, enabled]);

  const unlock = useCallback(async () => {
    setError(null);
    try {
      if (await confirmOwner('Откройте VeltriX')) setLocked(false);
      else setError('Не подтверждено. Попробуйте ещё раз.');
    } catch {
      setError('Проверка недоступна. Попробуйте ещё раз.');
    }
  }, []);

  // Ask right away when the cover appears.
  useEffect(() => {
    if (locked) void unlock();
  }, [locked, unlock]);

  const value = useMemo<AppLockValue>(
    () => ({
      available,
      enabled,
      method,
      async setEnabled(next) {
        if (!available) return false;
        if (!(await confirmOwner(next ? 'Включить блокировку VeltriX' : 'Выключить блокировку VeltriX'))) return false;
        if (next) await SecureStore.setItemAsync(APP_LOCK_KEY, '1');
        else await SecureStore.deleteItemAsync(APP_LOCK_KEY);
        setEnabledState(next);
        return true;
      },
    }),
    [available, enabled, method],
  );

  return (
    <Ctx.Provider value={value}>
      {children}
      {locked ? (
        <View style={styles.cover} accessibilityViewIsModal>
          <BrandMark size={56} />
          <Text style={[typography.title, styles.text]}>VeltriX заблокирован</Text>
          <Text style={[typography.body, styles.muted]}>Подтвердите, что это вы: {method}.</Text>
          {error !== null ? <Text style={[typography.caption, { color: colors.negative }]} accessibilityRole="alert">{error}</Text> : null}
          <Button label="Разблокировать" onPress={() => void unlock()} />
        </View>
      ) : null}
    </Ctx.Provider>
  );
}

const styles = StyleSheet.create({
  cover: { ...StyleSheet.absoluteFillObject, zIndex: 1000, backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center', gap: spacing.lg, padding: spacing.xl },
  text: { color: colors.textPrimary, textAlign: 'center' },
  muted: { color: colors.textSecondary, textAlign: 'center' },
});
