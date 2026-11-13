import { useCallback, useEffect, useState } from 'react';
import { Linking, Platform, Pressable, Share, StyleSheet, Text, View } from 'react-native';

import type { DeviceSessionView, MfaSetupView, MfaStatusView } from '../api/contracts';
import { describeError } from '../api/client';
import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { Button } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Banner, Card, SectionLabel, TextField } from '../ui/kit';
import { deviceName, sessionWhen } from './securityModel';
import { PasskeysCard } from './PasskeysCard';

/**
 * Final release — «Безопасность»: two-factor sign-in with an authenticator app, and the devices
 * signed in to the account (any of them can be signed out from here).
 */
function MfaCard() {
  const [status, setStatus] = useState<MfaStatusView | null>(null);
  const [setup, setSetup] = useState<MfaSetupView | null>(null);
  const [codes, setCodes] = useState<readonly string[] | null>(null);
  const [mode, setMode] = useState<'idle' | 'start' | 'disable'>('idle');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.mfaStatus().then(setStatus, (e: unknown) => setError(describeError(e)));
  }, []);
  useEffect(load, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setMode('idle');
    setPassword('');
    setCode('');
    setSetup(null);
  };

  if (status === null) return <Card><Text style={[typography.caption, styles.muted]}>{error ?? 'Проверяем…'}</Text></Card>;

  return (
    <Card style={styles.card}>
      <View style={styles.head}>
        <View style={styles.flex}>
          <Text style={[typography.bodyStrong, styles.text]}>Двухфакторный вход</Text>
          <Text style={[typography.caption, styles.muted]}>
            {status.enabled ? `Включён. Кодов восстановления осталось: ${status.recoveryCodesLeft}.` : 'Кроме пароля при входе нужен код из приложения-аутентификатора (Google Authenticator, Aegis, 1Password).'}
          </Text>
        </View>
        <View style={[styles.badge, { backgroundColor: status.enabled ? 'rgba(0, 214, 143, 0.14)' : colors.surfaceHigh }]}>
          <Text style={[typography.micro, { color: status.enabled ? colors.positive : colors.textSecondary }]}>{status.enabled ? 'ВКЛ' : 'ВЫКЛ'}</Text>
        </View>
      </View>
      {error !== null ? <Banner tone="error" title={error} /> : null}

      {codes !== null ? (
        <View style={styles.gap}>
          <Banner tone="warning" title="Сохраните коды восстановления" message="Они показываются один раз. Каждый код открывает вход один раз, если телефона с приложением нет под рукой." />
          <View style={styles.codes} accessible accessibilityLabel={`Коды восстановления: ${codes.join(', ')}`}>
            {codes.map((c) => (
              <Text key={c} selectable style={[typography.bodyStrong, numeric, styles.code]}>
                {c}
              </Text>
            ))}
          </View>
          <Button label="Поделиться кодами" variant="secondary" onPress={() => void Share.share({ message: `Коды восстановления VeltriX (каждый — один раз):\n${codes.join('\n')}` })} />
          <Button label="Я сохранил коды" onPress={() => setCodes(null)} />
        </View>
      ) : !status.enabled && mode === 'idle' ? (
        <Button label="Подключить" onPress={() => setMode('start')} />
      ) : !status.enabled && setup === null ? (
        <View style={styles.gap}>
          <TextField label="Пароль от аккаунта" value={password} onChangeText={setPassword} secure autoComplete="password" />
          <View style={styles.row}>
            <View style={styles.flex}><Button label="Отмена" variant="secondary" onPress={reset} /></View>
            <View style={styles.flex}><Button label="Дальше" loading={busy} disabled={password === ''} onPress={() => void run(async () => setSetup(await api.mfaSetup(password)))} /></View>
          </View>
        </View>
      ) : !status.enabled && setup !== null ? (
        <View style={styles.gap}>
          <Text style={[typography.caption, styles.text]}>1. Добавьте VeltriX в приложение-аутентификатор: кнопкой ниже или вручную, ключом:</Text>
          <Text selectable style={[typography.bodyStrong, numeric, styles.secret]} accessibilityLabel={`Ключ: ${setup.secret.split('').join(' ')}`}>
            {setup.secret.replace(/(.{4})/g, '$1 ').trim()}
          </Text>
          {Platform.OS !== 'web' ? (
            <Button label="Открыть приложение-аутентификатор" variant="secondary" onPress={() => void Linking.openURL(setup.otpauthUri).catch(() => setError('Приложение-аутентификатор не найдено. Введите ключ вручную.'))} />
          ) : null}
          <Text style={[typography.caption, styles.text]}>2. Введите 6 цифр, которые оно показывает:</Text>
          <TextField label="Код" value={code} onChangeText={setCode} keyboardType="number-pad" maxLength={6} autoComplete="one-time-code" textContentType="oneTimeCode" />
          <View style={styles.row}>
            <View style={styles.flex}><Button label="Отмена" variant="secondary" onPress={reset} /></View>
            <View style={styles.flex}>
              <Button
                label="Включить"
                loading={busy}
                disabled={!/^\d{6}$/.test(code)}
                onPress={() =>
                  void run(async () => {
                    const enabled = await api.mfaEnable(code);
                    setCodes(enabled.recoveryCodes);
                    reset();
                    load();
                  })
                }
              />
            </View>
          </View>
        </View>
      ) : status.enabled && mode === 'disable' ? (
        <View style={styles.gap}>
          <TextField label="Пароль от аккаунта" value={password} onChangeText={setPassword} secure autoComplete="password" />
          <TextField label="Код из приложения или код восстановления" value={code} onChangeText={setCode} autoCapitalize="none" maxLength={16} autoComplete="one-time-code" textContentType="oneTimeCode" />
          <View style={styles.row}>
            <View style={styles.flex}><Button label="Отмена" variant="secondary" onPress={reset} /></View>
            <View style={styles.flex}>
              <Button label="Выключить" variant="danger" loading={busy} disabled={password === '' || code.trim().length < 6} onPress={() => void run(async () => {
                setStatus(await api.mfaDisable(password, code.trim()));
                reset();
              })} />
            </View>
          </View>
        </View>
      ) : status.enabled ? (
        <Button label="Выключить двухфакторный вход" variant="secondary" onPress={() => setMode('disable')} />
      ) : null}
    </Card>
  );
}

function SessionsCard() {
  const { signOut } = useAuth();
  const [sessions, setSessions] = useState<DeviceSessionView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => {
    api.sessions().then(setSessions, (e: unknown) => setError(describeError(e)));
  }, []);
  useEffect(load, [load]);

  const end = (s: DeviceSessionView) => {
    setBusy(s.id);
    setError(null);
    api
      .revokeSession(s.id)
      .then(async (r) => {
        if (r.current) await signOut();
        else load();
      })
      .catch((e: unknown) => setError(describeError(e)))
      .finally(() => setBusy(null));
  };

  return (
    <Card style={styles.card}>
      <Text style={[typography.caption, styles.muted]}>Где выполнен вход в аккаунт. Незнакомое устройство — завершите его сеанс и смените пароль.</Text>
      {error !== null ? <Banner tone="error" title={error} /> : null}
      {sessions === null ? (
        <Text style={[typography.caption, styles.muted]}>Загружаем…</Text>
      ) : (
        sessions.map((s) => (
          <View key={s.id} style={styles.session} accessible={false}>
            <View style={styles.flex}>
              <Text style={[typography.bodyStrong, styles.text]} numberOfLines={1}>
                {deviceName(s.client)}
                {s.current ? <Text style={{ color: colors.accent }}>{'  · это устройство'}</Text> : null}
              </Text>
              <Text style={[typography.caption, styles.muted]}>{sessionWhen(s, Date.now())}</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={s.current ? `Выйти на этом устройстве: ${deviceName(s.client)}` : `Завершить сеанс: ${deviceName(s.client)}`}
              disabled={busy !== null}
              onPress={() => end(s)}
              style={({ pressed }) => [styles.endButton, pressed && styles.pressed]}
            >
              <Text style={[typography.caption, { color: colors.negative }]}>{busy === s.id ? '…' : s.current ? 'Выйти' : 'Завершить'}</Text>
            </Pressable>
          </View>
        ))
      )}
    </Card>
  );
}

export function SecuritySection() {
  return (
    <>
      <SectionLabel>Безопасность входа</SectionLabel>
      <MfaCard />
      <PasskeysCard />
      <SectionLabel>Устройства и сеансы</SectionLabel>
      <SessionsCard />
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  card: { gap: spacing.md },
  gap: { gap: spacing.md },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md },
  badge: { borderRadius: radius.pill, paddingHorizontal: spacing.sm, paddingVertical: 4 },
  row: { flexDirection: 'row', gap: spacing.sm },
  codes: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  code: { color: colors.textPrimary, backgroundColor: colors.surfaceHigh, borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, minWidth: 120, textAlign: 'center' },
  secret: { color: colors.accent, letterSpacing: 1 },
  session: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 52, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.sm },
  endButton: { minHeight: 44, minWidth: 44, paddingHorizontal: spacing.md, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  pressed: { opacity: 0.6 },
});
