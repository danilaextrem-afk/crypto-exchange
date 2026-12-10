import Constants from 'expo-constants';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import { useFuturesEntry } from '../futures/useFuturesEntry';
import { useAuth } from '../auth/AuthProvider';
import { passwordHint } from '../auth/AuthScreens';
import { SecuritySection } from './SecuritySection';
import { createSettingsWriteGate } from './settingsWriteGate';
import { useAppLock } from '../security/AppLock';
import { EmailVerificationCard } from '../auth/EmailVerification';
import { Button, DemoBadge } from '../components';
import { useNotificationsBadge } from '../notifications/NotificationsProvider';
import { colors, radius, spacing, typography } from '../theme';
import { communityVisible } from '../community/communityModel';
import { formatDateTime } from '../trading/format';
import { Banner, Card, Divider, ListRow, SectionLabel, TextField, ToggleRow } from '../ui/kit';
import { readable } from '../ui/layout';
import { showAlert } from '../ui/dialog';

export interface ProfileNavigation {
  openSettings(): void;
  openNotifications(): void;
  openAssistant(): void;
  openSupport(): void;
  openHistory(): void;
  openAnalytics(): void;
  openJournal(): void;
  /** Futures simulator (DEMO); the entry is shown only while the server has the `futures` flag on. */
  openFutures?(): void;
  openAlerts(): void;
  /** Final release: only staff see this entry. */
  openAdmin?(): void;
  openEducation?(): void;
  /** Community section; the entry is hidden when the server has the feature switched off. */
  openCommunity?(): void;
}

/** Profile tab: who you are, where things are, and how to leave. */
export function ProfileScreen({ nav }: { nav: ProfileNavigation }) {
  const { state, config, reloadConfig, updateProfile, signOut, signOutEverywhere, deleteAccount } = useAuth();
  useFocusEffect(useCallback(() => {
    void reloadConfig();
  }, [reloadConfig]));
  const futuresEntry = useFuturesEntry();
  const { unreadCount } = useNotificationsBadge();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const actionPending = useRef(false);
  if (state.status !== 'signedIn') return null;
  const { user } = state;

  const run = async (key: string, action: () => Promise<void>) => {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(describeError(e));
    } finally {
      actionPending.current = false;
      setBusy(null);
    }
  };

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={[styles.content, readable]} keyboardShouldPersistTaps="handled">
        <Text accessibilityRole="header" style={[typography.title, styles.text]}>
          Профиль
        </Text>
        <Card style={styles.identity}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{(user.displayName[0] ?? '?').toUpperCase()}</Text>
          </View>
          <View style={styles.flex}>
            <Text style={[typography.heading, styles.text]} numberOfLines={1}>
              {user.displayName}
            </Text>
            <Text style={[typography.caption, styles.muted]} numberOfLines={1}>
              {user.email}
              {user.emailVerified ? ' · подтверждена' : ''}
            </Text>
            <Text style={[typography.caption, styles.faint]}>С нами с {formatDateTime(user.createdAt)}</Text>
          </View>
          <DemoBadge />
        </Card>
        {user.emailVerificationRequired ? (
          <View style={styles.gapTop}>
            <EmailVerificationCard compact />
          </View>
        ) : null}
        <SectionLabel>Разделы</SectionLabel>
        <Card style={styles.list}>
          <ListRow icon="notifications-none" title="Уведомления" subtitle={unreadCount > 0 ? `Непрочитанных: ${unreadCount}` : 'Сделки, оповещения, безопасность'} onPress={nav.openNotifications} />
          <Divider />
          <ListRow icon="receipt" title="История операций" subtitle="Заявки и движения средств" onPress={nav.openHistory} />
          <Divider />
          <ListRow icon="insights" title="Аналитика" subtitle="Результат, прибыльные сделки, комиссии, пары" onPress={nav.openAnalytics} />
          <Divider />
          <ListRow icon="edit-note" title="Журнал сделок" subtitle="Заметки, теги, причины, экспорт CSV" onPress={nav.openJournal} />
          <Divider />
          <ListRow icon="notifications-active" title="Ценовые оповещения" subtitle="Проверяются на сервере" onPress={nav.openAlerts} />
          <Divider />
          {config?.features.aiAssistant === true ? <ListRow icon="lightbulb-outline" title="AI Assistant" subtitle="Вопросы о рынке и портфеле" onPress={nav.openAssistant} /> : null}
          <Divider />
          <ListRow icon="headset-mic" title="Поддержка" subtitle={config?.features.aiSupport ? "Справка, AI Support и обращения" : "Справка и обращения"} onPress={nav.openSupport} />
          {nav.openEducation !== undefined ? (
            <>
              <Divider />
              <ListRow icon="school" title="Обучение" subtitle="Курсы, тесты, сценарии" onPress={nav.openEducation} />
            </>
          ) : null}
          {nav.openFutures !== undefined && futuresEntry ? (
            <>
              <Divider />
              <ListRow icon="swap-vert" title="Фьючерсы (демо)" subtitle="Симулятор на виртуальные средства" onPress={nav.openFutures} />
            </>
          ) : null}
          {nav.openCommunity !== undefined && communityVisible(config?.features) ? (
            <>
              <Divider />
              <ListRow icon="forum" title="Сообщество" subtitle="Обсуждения, правила, жалобы" onPress={nav.openCommunity} />
            </>
          ) : null}
          <Divider />
          <ListRow icon="tune" title="Настройки" subtitle="Приватность, уведомления, пароль" onPress={nav.openSettings} />
          {state.roles.length > 0 && nav.openAdmin !== undefined ? (
            <>
              <Divider />
              <ListRow icon="admin-panel-settings" title="Панель администратора" subtitle="Пользователи, обращения, флаги, журнал безопасности" onPress={nav.openAdmin} />
            </>
          ) : null}
        </Card>

        <SectionLabel>Аккаунт</SectionLabel>
        <Card style={styles.list}>
          {error !== null ? <Banner tone="error" title={error} /> : null}
          <ListRow
            icon="edit"
            title="Изменить имя"
            onPress={() => {
              setName(user.displayName);
              setEditing(true);
            }}
          />
          {editing ? (
            <View style={styles.inlineForm}>
              <TextField label="Имя" value={name} onChangeText={setName} maxLength={40} autoFocus />
              <View style={styles.row}>
                <Button label="Отмена" variant="ghost" compact disabled={busy !== null} onPress={() => setEditing(false)} style={styles.flex} />
                <Button
                  label="Сохранить"
                  compact
                  disabled={name.trim() === '' || busy !== null}
                  loading={busy === 'name'}
                  onPress={() => void run('name', async () => {
                    await updateProfile(name.trim());
                    setEditing(false);
                  })}
                  style={styles.flex}
                />
              </View>
            </View>
          ) : null}
          <Divider />
          <ListRow icon="exit-to-app" title="Выйти" onPress={() => void run('out', signOut)} right={busy === 'out' ? <Text style={styles.muted}>…</Text> : undefined} />
          <Divider />
          <ListRow
            icon="devices"
            title="Выйти на всех устройствах"
            subtitle="Завершит все сеансы, включая этот"
            onPress={() =>
              showAlert('Выйти на всех устройствах?', 'Все сеансы будут завершены. Войти можно будет снова с паролем.', [
                { text: 'Отмена', style: 'cancel' },
                { text: 'Выйти везде', style: 'destructive', onPress: () => void run('all', signOutEverywhere) },
              ])
            }
          />
          <Divider />
          <ListRow icon="delete-forever" title="Удалить аккаунт" subtitle="Безвозвратно, со всеми данными" danger onPress={() => setDeleting((v) => !v)} />
          {deleting ? (
            <View style={styles.danger}>
              <Text style={[typography.caption, styles.muted]}>
                Будут удалены аккаунт, демо-счёт, история, оповещения, уведомления, диалоги с AI и обращения. Отменить нельзя. Подтвердите паролем.
              </Text>
              <TextField label="Пароль" value={password} onChangeText={setPassword} secure autoComplete="password" />
              <Button label="Удалить навсегда" variant="danger" disabled={password === ''} loading={busy === 'delete'} onPress={() => void run('delete', () => deleteAccount(password))} />
            </View>
          ) : null}
        </Card>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

type SettingsGroup = 'privacy' | 'notifications';
type SettingsFeedback = { group: SettingsGroup; state: 'saving' } |
  { group: SettingsGroup; state: 'error'; message: string };

function SettingsStatus({ feedback, group }: { feedback: SettingsFeedback | null; group: SettingsGroup }) {
  if (feedback?.group !== group) return null;
  if (feedback.state === 'error') {
    return <View style={styles.gapTop}><Banner tone="error" title="Настройка не сохранена" message={feedback.message} /></View>;
  }
  return <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.muted, styles.gapTop]}>
    Сохраняем настройку…
  </Text>;
}

/** Settings: every switch changes real behaviour (see backend docs/API.md). */
export function SettingsScreen({ onOpenAbout }: { onOpenAbout?: () => void } = {}) {
  const { state, updateSettings, changePassword, config } = useAuth();
  const appLock = useAppLock();
  const [settingsFeedback, setSettingsFeedback] = useState<SettingsFeedback | null>(null);
  const [settingsGate] = useState(createSettingsWriteGate);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [touched, setTouched] = useState(false);
  if (state.status !== 'signedIn') return null;
  const { settings, user } = state;
  const settingsSaving = settingsFeedback?.state === 'saving';
  const toggle = (group: SettingsGroup, key: keyof typeof settings) => (value: boolean) => {
    // All PATCH calls return a full settings snapshot. Reject a second tap synchronously,
    // before native/web have had time to paint the disabled state.
    const release = settingsGate.acquire();
    if (release === null) return;
    setSettingsFeedback({ group, state: 'saving' });
    void (async () => {
      try {
        await updateSettings({ [key]: value });
        setSettingsFeedback(null);
      } catch (e) {
        setSettingsFeedback({ group, state: 'error', message: describeError(e) });
      } finally {
        release();
      }
    })();
  };
  const hint = passwordHint(next, user.email);

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={[styles.content, readable]} keyboardShouldPersistTaps="handled">
        {error !== null ? <Banner tone="error" title="Настройка не сохранена" message={error} /> : null}
        <SectionLabel>Приватность и торговля</SectionLabel>
        <Card style={styles.list}>
          <ToggleRow title="Скрывать суммы" subtitle="Балансы и P&L заменяются точками" value={settings.hideBalances} disabled={settingsSaving} onChange={toggle('privacy', 'hideBalances')} />
          <Divider />
          <ToggleRow title="Подтверждать заявки" subtitle="Спрашивать перед отправкой демо-заявки" value={settings.confirmOrders} disabled={settingsSaving} onChange={toggle('privacy', 'confirmOrders')} />
        </Card>
        <SettingsStatus feedback={settingsFeedback} group="privacy" />
        {appLock.available ? (
          <>
            <SectionLabel>Блокировка приложения</SectionLabel>
            <Card style={styles.list}>
              <ToggleRow
                title="Открывать только мне"
                subtitle={`При запуске и после 30 секунд в фоне: ${appLock.method}`}
                value={appLock.enabled}
                onChange={(next) => {
                  setError(null);
                  appLock.setEnabled(next).catch((e: unknown) => setError(describeError(e)));
                }}
              />
            </Card>
          </>
        ) : null}
        <SectionLabel>Уведомления</SectionLabel>
        <Card style={styles.list}>
          <ToggleRow title="Об исполнении заявок" subtitle="Сервер добавит уведомление о каждой сделке" value={settings.notifyOrderFills} disabled={settingsSaving} onChange={toggle('notifications', 'notifyOrderFills')} />
          <Divider />
          <ToggleRow title="О резких движениях рынка" subtitle="Пара VeltriX за час сдвинулась на 3 % и больше или необычно сильно; не чаще раза в 2 часа" value={settings.notifyMarketMoves} disabled={settingsSaving} onChange={toggle('notifications', 'notifyMarketMoves')} />
          <Divider />
          <ToggleRow title="Системные уведомления" subtitle="Показывать новые уведомления на телефоне, пока приложение открыто" value={settings.deviceNotifications} disabled={settingsSaving} onChange={toggle('notifications', 'deviceNotifications')} />
        </Card>

        <SettingsStatus feedback={settingsFeedback} group="notifications" />

        <SectionLabel>Смена пароля</SectionLabel>
        <Card>
          {done ? <View style={styles.gapBottom}><Banner tone="info" title="Пароль изменён" message="Сеансы на других устройствах завершены." /></View> : null}
          <TextField label="Текущий пароль" value={current} onChangeText={setCurrent} secure autoComplete="password" />
          <TextField label="Новый пароль" value={next} onChangeText={setNext} secure autoComplete="new-password" error={touched ? hint : null} hint="8+ символов, буква и цифра" />
          <Button
            label="Сменить пароль"
            variant="secondary"
            loading={busy}
            disabled={current === '' || next === ''}
            onPress={() => {
              setTouched(true);
              if (hint !== null) return;
              setBusy(true);
              setError(null);
              setDone(false);
              changePassword(current, next)
                .then(() => {
                  setDone(true);
                  setCurrent('');
                  setNext('');
                  setTouched(false);
                })
                .catch((e: unknown) => setError(describeError(e)))
                .finally(() => setBusy(false));
            }}
          />
        </Card>

        <SecuritySection />

        <SectionLabel>О приложении</SectionLabel>
        <Card style={styles.list}>
          {onOpenAbout !== undefined ? (
            <>
              <ListRow icon="info-outline" title="О платформе" subtitle="Как устроены цены, DEMO, AI и защита данных" onPress={onOpenAbout} />
              <Divider />
            </>
          ) : null}
          <ListRow title="Версия" right={<Text style={styles.muted}>{Constants.expoConfig?.version ?? '1.0.0'}</Text>} />
          <Divider />
          <ListRow title="Рыночные данные" right={<Text style={{ color: config?.dataMode === 'simulated' ? colors.warning : colors.accent }}>{config === null ? '—' : config.dataMode === 'simulated' ? 'Симуляция' : 'CoinGecko · обзор / Bybit · DEMO'}</Text>} />
        </Card>
        <Text style={[typography.caption, styles.faint]}>Все сделки в VeltriX — DEMO, с виртуальными средствами. Реальные ордера и вывод средств не поддерживаются.</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  faint: { color: colors.textTertiary, marginTop: spacing.lg },
  identity: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, marginTop: spacing.lg, backgroundColor: colors.surfaceSunken },
  avatar: { width: 52, height: 52, borderRadius: radius.pill, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontSize: 22, fontWeight: '900', color: colors.textOnAccent },
  list: { paddingVertical: spacing.xs },
  inlineForm: { gap: spacing.md, paddingHorizontal: spacing.md, paddingBottom: spacing.md },
  row: { flexDirection: 'row', gap: spacing.sm },
  gapTop: { marginTop: spacing.md },
  gapBottom: { marginBottom: spacing.md },
  danger: { gap: spacing.md, paddingVertical: spacing.md },
});
