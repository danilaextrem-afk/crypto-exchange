import { useEffect, useMemo, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import * as SecureStore from 'expo-secure-store';

import { ApiError, describeError } from '../api/client';
import { Landing } from '../web/Landing';
import { BrandMark } from '../ui/Brand';
import { backend, isWebsite, SERVER_ADDRESS_KEY, serverAddressProblem } from '../api/config';
import { Button } from '../components';
import { colors, elevation, radius, spacing, typography } from '../theme';
import { formatDecimal } from '../trading/format';
import { Banner, TextField } from '../ui/kit';
import { useAuth } from './AuthProvider';
import { readable, useLayout } from '../ui/layout';
import { api } from '../api/runtime';
import { currentPasskeyEnvironment, getPasskey, isBrowserPasskeyError, passkeyErrorMessage, passkeySupport } from '../security/passkeys';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Client-side check mirroring the server rules (the server checks again). */
export function passwordHint(password: string, email: string): string | null {
  if ([...password].length < 8) return 'Не короче 8 символов';
  if (!/\p{L}/u.test(password) || !/\p{N}/u.test(password)) return 'Нужны хотя бы одна буква и одна цифра';
  if (password.trim().toLowerCase() === email.trim().toLowerCase()) return 'Пароль не должен совпадать с почтой';
  return null;
}

/** The same mark as everywhere else (sidebar, landing, loading screen). */
function Wordmark() {
  return <BrandMark size={34} />;
}

/**
 * Server address typed in the app, so the same APK works with any VeltriX server (no rebuild).
 * Saved in secure storage and read at start-up, so it takes effect after the app is reopened.
 */
function ServerAddressForm({ onClose }: { onClose?: () => void }) {
  const [value, setValue] = useState(backend?.apiUrl ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const save = () => {
    const problem = serverAddressProblem(value, __DEV__);
    setError(problem);
    if (problem !== null) return;
    try {
      SecureStore.setItem(SERVER_ADDRESS_KEY, value.trim().replace(/\/+$/, ''));
      setSaved(true);
    } catch {
      setError('Не удалось сохранить адрес на устройстве');
    }
  };
  return (
    <View style={styles.server}>
      <TextField
        label="Адрес сервера VeltriX"
        value={value}
        onChangeText={(text) => {
          setValue(text);
          setSaved(false);
        }}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        placeholder="https://api.example.com"
        error={error}
        hint="Адрес выдаёт тот, кто запустил сервер VeltriX. Ключей и паролей здесь нет."
      />
      {saved ? <Banner tone="info" title="Адрес сохранён" message="Закройте приложение полностью и откройте снова — оно подключится к этому серверу." /> : null}
      <Button label="Сохранить адрес" variant="secondary" onPress={save} />
      {onClose !== undefined ? <Button label="Отмена" variant="secondary" onPress={onClose} /> : null}
    </View>
  );
}

/** First launch. */
export function WelcomeScreen({ onRegister, onLogin, notice }: { onRegister: () => void; onLogin: () => void; notice?: string | null }) {
  const { configured, config } = useAuth();
  const [editServer, setEditServer] = useState(false);
  const initial = config === null ? 'Виртуальные' : `${formatDecimal(config.demo.initialQuoteBalance, 2)} виртуальных ${config.quoteAsset}`;
  if (isWebsite && configured && config !== null) {
    return <Landing pairs={config.pairs} initialBalance={`${formatDecimal(config.demo.initialQuoteBalance, 2)} ${config.quoteAsset}`} onRegister={onRegister} onLogin={onLogin} notice={notice} />;
  }
  const points = [
    ['01', 'Живые котировки', 'Стакан Bybit и рынок CoinGecko через сервер VeltriX — с индикатором свежести.'],
    ['02', 'Демо-торговля', `${initial}, комиссии, частичное исполнение, история и P&L. Реальных денег нет.`],
    ['03', 'Оповещения и AI', 'Ценовые сигналы с сервера, центр уведомлений, ассистент и поддержка.'],
  ] as const;
  return (
    <ScrollView contentContainerStyle={styles.welcome}>
      <Wordmark />
      <Text style={[typography.hero, styles.title]}>
        Финансы{'\n'}будущего.{'\n'}
        <Text style={{ color: colors.textTertiary }}>Без риска.</Text>
      </Text>
      <View style={styles.points}>
        {points.map(([n, title, text]) => (
          <View key={n} style={styles.point}>
            <Text style={[typography.mono, { color: colors.accent }]}>{n}</Text>
            <View style={styles.flex}>
              <Text style={[typography.heading, styles.text]}>{title}</Text>
              <Text style={[typography.caption, styles.muted]}>{text}</Text>
            </View>
          </View>
        ))}
      </View>
      {notice ? <Banner tone="warning" title={notice} /> : null}
      {!configured ? <Banner tone="warning" title="Сервис временно недоступен" message="Не удалось настроить подключение к VeltriX. Обновите приложение или обратитесь в поддержку." /> : null}
      {__DEV__ && (!configured || editServer) ? <ServerAddressForm onClose={configured ? () => setEditServer(false) : undefined} /> : null}
      <View style={styles.actions}>
        <Button label="Создать аккаунт" onPress={onRegister} disabled={!configured} />
        <Button label="У меня есть аккаунт" variant="secondary" onPress={onLogin} disabled={!configured} />
      </View>
      {__DEV__ && configured && !editServer && !isWebsite ? (
        <Pressable accessibilityRole="button" onPress={() => setEditServer(true)} hitSlop={10} style={styles.serverLink}>
          <Text style={[typography.caption, styles.muted]}>Сервер: {backend?.apiUrl} · изменить</Text>
        </Pressable>
      ) : null}
      <Text style={[typography.caption, styles.legal]}>VeltriX — демонстрационная платформа. Это не инвестиционная рекомендация; сделки виртуальные.</Text>
    </ScrollView>
  );
}

function Form({ title, subtitle, children, onBack }: { title: string; subtitle: string; children: React.ReactNode; onBack: () => void }) {
  const { desktop } = useLayout();
  const form = (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel="Назад" onPress={onBack} hitSlop={10} style={styles.back}>
        <Text style={[typography.label, styles.muted]}>← Назад</Text>
      </Pressable>
      {desktop ? null : <Wordmark />}
      <Text accessibilityRole="header" style={[typography.display, styles.text, desktop ? styles.formTitleDesk : styles.formTitle]}>
        {title}
      </Text>
      <Text style={[typography.body, styles.muted, styles.formSubtitle]}>{subtitle}</Text>
      {children}
    </>
  );
  if (desktop) {
    // Computer: the brand side on the left (what you get, the honest frame), the form card on the right.
    return (
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.split} keyboardShouldPersistTaps="handled">
          <View style={styles.side}>
            <View pointerEvents="none" style={styles.sideGlow} />
            <Wordmark />
            <View style={styles.sideBody}>
              <Text style={[typography.micro, { color: colors.accent }]}>Криптобиржа · DEMO</Text>
              <Text style={styles.sideTitle}>
                Терминал профессионала.{'\n'}
                <Text style={{ color: colors.accent }}>Виртуальные деньги.</Text>
              </Text>
              {SIDE_POINTS.map((point) => (
                <View key={point} style={styles.sidePoint}>
                  <View style={styles.sideTick} />
                  <Text style={[typography.body, styles.muted, styles.flex]}>{point}</Text>
                </View>
              ))}
            </View>
            <Text style={[typography.caption, styles.legalLeft]}>VeltriX — демонстрационная платформа. Это не инвестиционная рекомендация; сделки виртуальные.</Text>
          </View>
          <View style={styles.formSide}>
            <View style={styles.formCard}>{form}</View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }
  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={[styles.form, readable]} keyboardShouldPersistTaps="handled">
        {form}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const SIDE_POINTS = [
  'Свечи, стакан, лента сделок и лимитные заявки на живых ценах Bybit',
  'AI Assistant объясняет рынок и ваш портфель, AI Support помогает с аккаунтом',
  'Один аккаунт на сайте и в Android-приложении',
  'Реальных денег, депозитов и выводов нет — только DEMO',
] as const;

export function LoginScreen({ onBack, onRegister }: { onBack: () => void; onRegister: () => void }) {
  const { signIn, completeMfa, signInWithPasskey, completeMfaWithPasskey } = useAuth();
  // Passkeys: only on the website, when the browser supports them and the server has them on.
  const passkeyEnv = useMemo(() => currentPasskeyEnvironment(Platform.OS), []);
  const [passkeys, setPasskeys] = useState(false);
  const [passkeyHint, setPasskeyHint] = useState(false);
  useEffect(() => {
    if (passkeySupport(passkeyEnv) !== 'supported') return;
    let alive = true;
    api.passkeysEnabled().then((on) => alive && setPasskeys(on), () => undefined);
    return () => {
      alive = false;
    };
  }, [passkeyEnv]);
  const passkeyError = (e: unknown) => (isBrowserPasskeyError(e) ? passkeyErrorMessage(e) : describeError(e));
  const submitPasskey = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInWithPasskey(await getPasskey(passkeyEnv, await api.passkeyLoginOptions()));
    } catch (e) {
      setError(passkeyError(e));
    } finally {
      setBusy(false);
    }
  };
  const submitMfaPasskey = async () => {
    if (challenge === null) return;
    setBusy(true);
    setError(null);
    try {
      await completeMfaWithPasskey(challenge, await getPasskey(passkeyEnv, await api.passkeyMfaOptions(challenge)));
    } catch (e) {
      if (e instanceof ApiError && e.details?.restart === true) setChallenge(null);
      setError(passkeyError(e));
    } finally {
      setBusy(false);
    }
  };
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  // Final release: after a correct password an account with two-factor sign-in asks for a code.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const emailError = touched && !EMAIL_RE.test(email.trim()) ? 'Введите адрес почты' : null;

  const submit = async () => {
    setTouched(true);
    if (!EMAIL_RE.test(email.trim()) || password === '') return;
    setBusy(true);
    setError(null);
    try {
      await signIn(email.trim(), password);
    } catch (e) {
      const next = e instanceof ApiError && e.code === 'MFA_REQUIRED' && typeof e.details?.challenge === 'string' ? e.details.challenge : null;
      if (next !== null) {
        setChallenge(next);
        setPasskeyHint(e instanceof ApiError && e.details?.passkey === true);
        setCode('');
      } else setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async () => {
    if (challenge === null || code.trim() === '') return;
    setBusy(true);
    setError(null);
    try {
      await completeMfa(challenge, code.trim());
    } catch (e) {
      if (e instanceof ApiError && e.details?.restart === true) setChallenge(null);
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (challenge !== null) {
    return (
      <Form title="Код входа" subtitle="Откройте приложение-аутентификатор и введите 6 цифр для VeltriX. Потеряли телефон — введите код восстановления." onBack={() => setChallenge(null)}>
        {error !== null ? <View style={styles.gap}><Banner tone="error" title={error} /></View> : null}
        <TextField label="Код из приложения" value={code} onChangeText={setCode} autoCapitalize="none" autoComplete="one-time-code" textContentType="oneTimeCode" keyboardType="number-pad" maxLength={16} hint="6 цифр или код восстановления вида abcd-efgh" onSubmitEditing={() => void submitCode()} />
        <Button label="Войти" onPress={() => void submitCode()} loading={busy} disabled={code.trim().length < 6} />
        {passkeys && passkeyHint ? <Button label="Подтвердить ключом доступа" variant="secondary" onPress={() => void submitMfaPasskey()} disabled={busy} /> : null}
      </Form>
    );
  }

  return (
    <Form title="Вход" subtitle="С возвращением. Демо-счёт и история ждут вас." onBack={onBack}>
      {error !== null ? <View style={styles.gap}><Banner tone="error" title={error} /></View> : null}
      <TextField label="Почта" value={email} onChangeText={setEmail} autoCapitalize="none" autoComplete="email" keyboardType="email-address" textContentType="emailAddress" error={emailError} />
      <TextField label="Пароль" value={password} onChangeText={setPassword} secure autoComplete="password" textContentType="password" error={touched && password === '' ? 'Введите пароль' : null} onSubmitEditing={() => void submit()} />
      <Button label="Войти" onPress={() => void submit()} loading={busy} />
      {passkeys ? <Button label="Войти с ключом доступа" variant="secondary" onPress={() => void submitPasskey()} disabled={busy} /> : null}
      <Pressable accessibilityRole="button" onPress={onRegister} style={styles.switch} hitSlop={8}>
        <Text style={[typography.caption, styles.muted]}>
          Нет аккаунта? <Text style={{ color: colors.accent }}>Создать</Text>
        </Text>
      </Pressable>
    </Form>
  );
}

export function RegisterScreen({ onBack, onLogin }: { onBack: () => void; onLogin: () => void }) {
  const { signUp, config } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [touched, setTouched] = useState(false);
  const emailError = touched && !EMAIL_RE.test(email.trim()) ? 'Введите корректный адрес почты' : error?.code === 'EMAIL_TAKEN' ? error.message : null;
  const hint = passwordHint(password, email);

  const submit = async () => {
    setTouched(true);
    if (!EMAIL_RE.test(email.trim()) || hint !== null) return;
    setBusy(true);
    setError(null);
    try {
      await signUp(email.trim(), password, name.trim() === '' ? undefined : name.trim());
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError('BAD_RESPONSE', describeError(e), 0));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Form title="Аккаунт" subtitle={config === null ? 'На демо-счёт сразу зачислятся виртуальные средства.' : `На демо-счёт сразу зачислятся ${formatDecimal(config.demo.initialQuoteBalance, 2)} виртуальных ${config.quoteAsset}.`} onBack={onBack}>
      {error !== null && error.code !== 'EMAIL_TAKEN' ? <View style={styles.gap}><Banner tone="error" title={describeError(error)} /></View> : null}
      <TextField label="Имя (необязательно)" value={name} onChangeText={setName} maxLength={40} autoComplete="name" />
      <TextField label="Почта" value={email} onChangeText={setEmail} autoCapitalize="none" autoComplete="email" keyboardType="email-address" textContentType="emailAddress" error={emailError} />
      <TextField label="Пароль" value={password} onChangeText={setPassword} secure autoComplete="new-password" textContentType="newPassword" error={touched ? hint : null} hint="8+ символов, буква и цифра. Храним только стойкий хэш." />
      <Button label="Создать аккаунт" onPress={() => void submit()} loading={busy} />
      <Pressable accessibilityRole="button" onPress={onLogin} style={styles.switch} hitSlop={8}>
        <Text style={[typography.caption, styles.muted]}>
          Уже есть аккаунт? <Text style={{ color: colors.accent }}>Войти</Text>
        </Text>
      </Pressable>
    </Form>
  );
}

const styles = StyleSheet.create({
  server: { gap: spacing.sm, marginTop: spacing.md },
  serverLink: { minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  flex: { flex: 1 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  welcome: { flexGrow: 1, padding: spacing.xl, paddingTop: spacing.xxl, gap: spacing.xl, justifyContent: 'space-between' },
  wordmark: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  mark: { width: 34, height: 34, borderRadius: radius.md, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  markText: { fontSize: 13, fontWeight: '900', color: colors.textOnAccent, letterSpacing: -0.5 },
  brand: { fontSize: 22, fontWeight: '800', color: colors.textPrimary, letterSpacing: -0.6 },
  title: { color: colors.textPrimary },
  points: { gap: spacing.lg, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.xl },
  point: { flexDirection: 'row', gap: spacing.lg },
  actions: { gap: spacing.sm },
  legal: { color: colors.textTertiary, textAlign: 'center' },
  form: { flexGrow: 1, padding: spacing.xl, paddingTop: spacing.lg },
  back: { alignSelf: 'flex-start', marginBottom: spacing.xl },
  formTitle: { marginTop: spacing.xxl },
  formSubtitle: { marginTop: spacing.sm, marginBottom: spacing.xl },
  gap: { marginBottom: spacing.lg },
  switch: { alignSelf: 'center', marginTop: spacing.xl, padding: spacing.sm },
  split: { flexGrow: 1, flexDirection: 'row', minHeight: '100%' },
  side: { flex: 1, padding: spacing.xxl, justifyContent: 'space-between', gap: spacing.xl, backgroundColor: colors.backgroundDeep, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.hairlineStrong, overflow: 'hidden' },
  sideGlow: { position: 'absolute', bottom: -200, left: -100, width: 520, height: 520, borderRadius: 520, backgroundColor: 'rgba(198, 255, 0, 0.04)', boxShadow: '0 0 200px 80px rgba(198, 255, 0, 0.07)' },
  sideBody: { gap: spacing.lg, maxWidth: 520 },
  sideTitle: { color: colors.textPrimary, fontSize: 44, lineHeight: 50, fontWeight: '800', letterSpacing: -1.4 },
  sidePoint: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md },
  sideTick: { width: 14, height: 2, marginTop: 11, borderRadius: 1, backgroundColor: colors.accent },
  legalLeft: { color: colors.textTertiary },
  formSide: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xxl },
  formCard: { width: '100%', maxWidth: 460, padding: spacing.xl, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surface, boxShadow: elevation.raised },
  formTitleDesk: { marginTop: spacing.md },
});
