import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { AdminMeView, AdminOverview, AdminTicketView, AdminUserView, FeatureFlagView, SecurityEventView, StaffRole } from '../api/contracts';
import { ApiError, describeError, isStaffReauthenticationRequired } from '../api/client';
import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { Button } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Banner, Card, Chip, Pill, SectionLabel, Tabs, TextField } from '../ui/kit';
import { readable } from '../ui/layout';
import { formatTime } from '../utils/format';
import { eventLabel, eventTone, PRIORITY_LABEL, PROGRESS_LABEL, ROLE_LABEL, TAB_LABEL, toggleRole, visibleTabs } from './adminModel';
import type { AdminTab } from './adminModel';

/**
 * Final release — the admin panel. What a staff member sees depends on their role; every action is
 * checked again on the server. Critical actions ask for the password in place.
 */
/** Loads once per `key` (a string of what the request depends on); `reload` asks again. */
function useLoad<T>(load: () => Promise<T>, key: string, loadOnMount = true) {
  const [data, setData] = useState<T | null>(null);
  const [failure, setFailure] = useState<{ cause: unknown } | null>(null);
  const latest = useRef(load);
  const request = useRef(0);
  latest.current = load;
  const reload = useCallback(() => {
    const id = ++request.current;
    setFailure(null);
    latest.current().then(
      (value) => { if (id === request.current) setData(value); },
      (cause: unknown) => { if (id === request.current) setFailure({ cause }); },
    );
  }, []);
  const cancel = useCallback(() => { request.current += 1; }, []);
  useEffect(() => {
    if (!loadOnMount) return;
    reload();
    return cancel;
  }, [cancel, reload, key, loadOnMount]);
  return { data, error: failure === null ? null : describeError(failure.cause), failure, reload, setData, cancel };
}

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: 'negative' | 'positive' }) {
  return (
    <View style={styles.stat} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text style={[typography.micro, styles.muted]}>{label}</Text>
      <Text style={[typography.heading, numeric, { color: tone === 'negative' ? colors.negative : tone === 'positive' ? colors.positive : colors.textPrimary }]}>{value}</Text>
    </View>
  );
}

function Overview() {
  const { data, error } = useLoad(() => api.adminOverview(), 'overview');
  if (data === null) return <Text style={[typography.caption, styles.muted]}>{error ?? 'Загружаем…'}</Text>;
  const o: AdminOverview = data;
  return (
    <View style={styles.gap}>
      <Card style={styles.stats}>
        <Stat label="Пользователи" value={o.users.total} />
        <Stat label="Новые за сутки" value={o.users.new24h} />
        <Stat label="С двухфакторным входом" value={o.users.withMfa} />
        <Stat label="Приостановлены" value={o.users.suspended} tone={o.users.suspended > 0 ? 'negative' : undefined} />
        <Stat label="Активные сеансы" value={o.sessions.active} />
        <Stat label="Открытые заявки" value={o.trading.openOrders} />
        <Stat label="Сделки за сутки" value={o.trading.trades24h} />
        <Stat label="Обращения открыты" value={o.tickets.open} />
        <Stat label="Срочные" value={o.tickets.urgent} tone={o.tickets.urgent > 0 ? 'negative' : undefined} />
        <Stat label="Неудачные входы, сутки" value={o.security.failedLogins24h} tone={o.security.failedLogins24h > 50 ? 'negative' : undefined} />
      </Card>
      <SectionLabel>Состояние системы</SectionLabel>
      <Card style={styles.gap}>
        {(o.markets ?? []).map((m) => (
          <View key={m.symbol} style={styles.line}>
            <Text style={[typography.body, styles.text, styles.flex]}>Рынок {m.symbol}</Text>
            <Pill label={m.status === 'live' ? 'Работает' : m.status} tone={m.status === 'live' ? 'positive' : 'warning'} />
          </View>
        ))}
        {(o.liquidity ?? []).map((l) => (
          <View key={`l-${l.symbol}`} style={styles.line}>
            <Text style={[typography.body, styles.text, styles.flex]}>Сверка цены {l.symbol} · бирж {l.sources}</Text>
            <Pill label={l.quality === 'ok' ? 'Сходится' : l.quality === 'deviation' ? 'Расхождение' : 'Не с чем сравнить'} tone={l.quality === 'ok' ? 'positive' : l.quality === 'deviation' ? 'negative' : 'neutral'} />
          </View>
        ))}
        <View style={styles.line}>
          <Text style={[typography.body, styles.text, styles.flex]}>Книги учёта</Text>
          <Pill label={o.books === null || o.books === undefined ? 'Ещё не сверялись' : o.books.ok ? 'Сходятся' : 'НЕ СХОДЯТСЯ'} tone={o.books?.ok === false ? 'negative' : o.books?.ok ? 'positive' : 'neutral'} />
        </View>
        <View style={styles.line}>
          <Text style={[typography.body, styles.text, styles.flex]}>AI Assistant / Support</Text>
          <Pill label={`${o.ai?.assistant ? 'вкл' : 'выкл'} / ${o.ai?.support ? 'вкл' : 'выкл'}`} tone={o.ai?.assistant ? 'positive' : 'neutral'} />
        </View>
      </Card>
    </View>
  );
}

function Confirm({ label, danger, onConfirm, needsReason = false }: { label: string; danger?: boolean; needsReason?: boolean; onConfirm: (password: string, reason: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return <Button label={label} variant={danger ? 'danger' : 'secondary'} onPress={() => setOpen(true)} />;
  return (
    <View style={styles.confirm}>
      {error !== null ? <Banner tone="error" title={error} /> : null}
      {needsReason ? <TextField label="Причина (видна в журнале)" value={reason} onChangeText={setReason} maxLength={200} /> : null}
      <TextField label="Ваш пароль — подтверждение действия" value={password} onChangeText={setPassword} secure autoComplete="password" />
      <View style={styles.row}>
        <View style={styles.flex}><Button label="Отмена" variant="secondary" onPress={() => setOpen(false)} /></View>
        <View style={styles.flex}>
          <Button
            label="Подтвердить"
            variant={danger ? 'danger' : 'primary'}
            loading={busy}
            disabled={password === '' || (needsReason && reason.trim() === '')}
            onPress={() => {
              setBusy(true);
              setError(null);
              onConfirm(password, reason.trim())
                .then(() => {
                  setOpen(false);
                  setPassword('');
                  setReason('');
                })
                .catch((e: unknown) => setError(describeError(e)))
                .finally(() => setBusy(false));
            }}
          />
        </View>
      </View>
    </View>
  );
}

function UserCard({ id, me, onChanged }: { id: string; me: AdminMeView; onChanged: () => void }) {
  const { data, error, setData } = useLoad(() => api.adminUser(id), id);
  const [roles, setRoles] = useState<StaffRole[] | null>(null);
  const can = (p: string) => (me.permissions as readonly string[]).includes(p);
  if (data === null) return <Text style={[typography.caption, styles.muted]}>{error ?? 'Загружаем…'}</Text>;
  const u: AdminUserView = data;
  const nextRoles = roles ?? [...u.roles];
  return (
    <Card style={styles.gap}>
      <Text style={[typography.bodyStrong, styles.text]}>{u.displayName || u.email}</Text>
      <Text style={[typography.caption, styles.muted]}>{u.email} · {u.id}</Text>
      <View style={styles.wrap}>
        {u.suspendedAt !== null ? <Pill label="Приостановлен" tone="negative" /> : <Pill label="Активен" tone="positive" />}
        <Pill label={u.mfaEnabled ? '2FA вкл' : '2FA выкл'} tone={u.mfaEnabled ? 'positive' : 'neutral'} />
        <Pill label={u.emailVerified ? 'Почта подтверждена' : 'Почта не подтверждена'} tone="neutral" />
        {u.roles.map((r) => <Pill key={r} label={ROLE_LABEL[r]} tone="accent" />)}
      </View>
      <Text style={[typography.caption, styles.muted]}>Сеансы: {u.sessions ?? 0} · открытые заявки: {u.openOrders ?? 0} · обращения: {u.tickets ?? 0}</Text>
      {can('roles.manage') ? (
        <View style={styles.gap}>
          <Text style={[typography.micro, styles.muted]}>РОЛИ</Text>
          <View style={styles.wrap}>
            {(['support', 'moderator', 'admin'] as const).map((r) => <Chip key={r} label={ROLE_LABEL[r]} selected={nextRoles.includes(r)} onPress={() => setRoles(toggleRole(nextRoles, r))} />)}
          </View>
          {roles !== null ? <Confirm label="Сохранить роли" onConfirm={async (pw) => {
            const saved = await api.adminSetRoles(u.id, nextRoles, pw);
            setData({ ...u, roles: saved });
            setRoles(null);
            onChanged();
          }} /> : null}
        </View>
      ) : null}
      {can('users.sessions') ? <Confirm label="Завершить все сеансы" onConfirm={async (pw) => {
        await api.adminEndSessions(u.id, pw);
        setData({ ...u, sessions: 0 });
      }} /> : null}
      {can('users.suspend') ? (
        u.suspendedAt === null ? (
          <Confirm label="Приостановить аккаунт" danger needsReason onConfirm={async (pw, reason) => {
            setData(await api.adminSuspend(u.id, pw, reason));
            onChanged();
          }} />
        ) : (
          <Confirm label="Восстановить доступ" onConfirm={async (pw) => {
            setData(await api.adminRestore(u.id, pw));
            onChanged();
          }} />
        )
      ) : null}
    </Card>
  );
}

function Users({ me }: { me: AdminMeView }) {
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const { data, error, reload } = useLoad(() => api.adminUsers(q), q);
  return (
    <View style={styles.gap}>
      <TextField label="Поиск: начало почты или id" value={q} onChangeText={setQ} autoCapitalize="none" />
      {error !== null ? <Banner tone="error" title={error} /> : null}
      {selected !== null ? <UserCard id={selected} me={me} onChanged={reload} /> : null}
      <Card>
        {(data ?? []).map((u) => (
          <Pressable key={u.id} accessibilityRole="button" accessibilityLabel={`Пользователь ${u.email}`} onPress={() => setSelected(u.id)} style={({ pressed }) => [styles.listRow, pressed && styles.pressed]}>
            <View style={styles.flex}>
              <Text style={[typography.body, styles.text]} numberOfLines={1}>{u.email}</Text>
              <Text style={[typography.caption, styles.muted]}>{new Date(u.createdAt).toLocaleDateString('ru-RU')}{u.roles.length > 0 ? ` · ${u.roles.map((r) => ROLE_LABEL[r]).join(', ')}` : ''}</Text>
            </View>
            {u.suspendedAt !== null ? <Pill label="Приостановлен" tone="negative" /> : null}
          </Pressable>
        ))}
        {data !== null && data.length === 0 ? <Text style={[typography.caption, styles.muted]}>Никого не нашли</Text> : null}
      </Card>
    </View>
  );
}

function Tickets({ me }: { me: AdminMeView }) {
  const [progress, setProgress] = useState<AdminTicketView['progress'] | null>('open');
  const { data, error, reload } = useLoad(() => api.adminTickets(progress), String(progress));
  const canUpdate = me.permissions.includes('tickets.update');
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const update = async (id: string, change: Parameters<typeof api.adminUpdateTicket>[1]) => {
    setActionError(null);
    setSending(true);
    try {
      await api.adminUpdateTicket(id, change);
      if (change.reply !== undefined) {
        setReply('');
        setReplyTo(null);
      }
      await reload();
    } catch {
      setActionError('Сохранить изменения не удалось. Обновите список и попробуйте снова.');
    } finally {
      setSending(false);
    }
  };
  return (
    <View style={styles.gap}>
      <View style={styles.wrap}>
        {([null, 'open', 'in_progress', 'resolved'] as const).map((p) => <Chip key={String(p)} label={p === null ? 'Все' : PROGRESS_LABEL[p]} selected={progress === p} onPress={() => setProgress(p)} />)}
      </View>
      {error !== null ? <Banner tone="error" title={error} /> : null}
      {actionError !== null ? <Banner tone="error" title={actionError} /> : null}
      {(data ?? []).map((t) => (
        <Card key={t.id} style={styles.gap}>
          <View style={styles.line}>
            <Text style={[typography.bodyStrong, styles.text, styles.flex]} numberOfLines={2}>{t.subject}</Text>
            <Pill label={PRIORITY_LABEL[t.priority]} tone={t.priority === 'urgent' ? 'negative' : t.priority === 'high' ? 'warning' : 'neutral'} />
          </View>
          <Text style={[typography.caption, styles.muted]}>{t.email} · {t.category} · {formatTime(new Date(t.createdAt))} · {PROGRESS_LABEL[t.progress]}</Text>
          <Text style={[typography.body, styles.text]} numberOfLines={6}>{t.message}</Text>
          {t.staffReply !== undefined ? <Text selectable style={[typography.body, styles.text]}>{t.staffReply}</Text> : null}
          {canUpdate && t.staffReply === undefined && replyTo === t.id ? (
            <View style={styles.gap}>
              <TextField label="Ответ пользователю" value={reply} onChangeText={setReply} maxLength={4000} multiline />
              <Button label="Отправить ответ" loading={sending} disabled={reply.trim() === ''} onPress={() => void update(t.id, { reply: reply.trim() })} />
            </View>
          ) : null}
          {canUpdate ? (
            <View style={styles.wrap}>
              {t.staffReply === undefined && replyTo !== t.id ? <Chip label="Ответить" onPress={() => { setReply(''); setReplyTo(t.id); }} /> : null}
              {t.progress !== 'in_progress' ? <Chip label="В работу" onPress={() => update(t.id, { progress: 'in_progress' })} /> : null}
              {t.progress !== 'resolved' ? <Chip label="Решено" onPress={() => update(t.id, { progress: 'resolved' })} /> : null}
              {t.priority !== 'urgent' ? <Chip label="Срочно" onPress={() => update(t.id, { priority: 'urgent' })} /> : null}
            </View>
          ) : null}
        </Card>
      ))}
      {data !== null && data.length === 0 ? <Text style={[typography.caption, styles.muted]}>Обращений нет</Text> : null}
    </View>
  );
}

function Flags({ me }: { me: AdminMeView }) {
  const { data, error, setData } = useLoad(() => api.adminFlags(), 'flags');
  const canManage = me.permissions.includes('flags.manage');
  return (
    <View style={styles.gap}>
      {error !== null ? <Banner tone="error" title={error} /> : null}
      {(data ?? []).map((f: FeatureFlagView) => (
        <Card key={f.key} style={styles.gap}>
          <View style={styles.line}>
            <Text style={[typography.body, styles.text, styles.flex]}>{f.label}</Text>
            <Pill label={f.enabled ? 'ВКЛ' : 'ВЫКЛ'} tone={f.key === 'maintenance' ? (f.enabled ? 'negative' : 'neutral') : f.enabled ? 'positive' : 'warning'} />
          </View>
          {f.updatedAt !== null ? <Text style={[typography.caption, styles.muted]}>Изменено {formatTime(new Date(f.updatedAt))}</Text> : null}
          {canManage ? <Confirm label={f.enabled ? 'Выключить' : 'Включить'} danger={f.key === 'maintenance' && !f.enabled} onConfirm={async (pw) => setData(await api.adminSetFlag(f.key, !f.enabled, pw))} /> : null}
        </Card>
      ))}
    </View>
  );
}

function Security() {
  const [filter, setFilter] = useState<string | null>(null);
  const { data, error } = useLoad(() => api.adminSecurityEvents(filter), String(filter));
  return (
    <View style={styles.gap}>
      <View style={styles.wrap}>
        {([null, 'auth.login_failed', 'admin.access_denied', 'admin.role_changed', 'accounting.mismatch'] as const).map((e) => <Chip key={String(e)} label={e === null ? 'Все' : eventLabel(e)} selected={filter === e} onPress={() => setFilter(e)} />)}
      </View>
      {error !== null ? <Banner tone="error" title={error} /> : null}
      <Card>
        {(data ?? []).map((e: SecurityEventView) => {
          const tone = eventTone(e.event);
          return (
            <View key={e.seq} style={styles.listRow}>
              <View style={[styles.dot, { backgroundColor: tone === 'negative' ? colors.negative : tone === 'warning' ? colors.warning : colors.textTertiary }]} />
              <View style={styles.flex}>
                <Text style={[typography.body, styles.text]}>{eventLabel(e.event)}</Text>
                <Text style={[typography.caption, styles.muted]} numberOfLines={2}>{formatTime(new Date(e.at))}{e.userId !== null ? ` · ${e.userId}` : ''}{Object.keys(e.details).length > 0 ? ` · ${JSON.stringify(e.details)}` : ''}</Text>
              </View>
            </View>
          );
        })}
      </Card>
    </View>
  );
}

export function AdminScreen() {
  const router = useRouter();
  const { signOut } = useAuth();
  const { data: me, error, failure, reload, setData, cancel } = useLoad(() => api.adminMe(), 'me', false);
  const [tab, setTab] = useState<AdminTab>('overview');
  const [signingOut, setSigningOut] = useState(false);

  useFocusEffect(useCallback(() => {
    setData(null);
    reload();
    return cancel;
  }, [cancel, reload, setData]));

  const reauthenticate = async () => {
    setSigningOut(true);
    try {
      await signOut();
    } finally {
      setSigningOut(false);
    }
  };

  if (me === null) {
    const cause = failure?.cause;
    return (
      <View style={[styles.content, readable]}>
        {error !== null ? <Banner tone="error" title="Панель недоступна" message={error} /> : <Text style={[typography.caption, styles.muted]}>Проверяем права…</Text>}
        {isStaffReauthenticationRequired(cause) ? (
          <Button label="Выйти и войти снова" loading={signingOut} onPress={() => void reauthenticate().catch(() => undefined)} />
        ) : null}
        {cause instanceof ApiError && cause.code === 'MFA_SETUP_REQUIRED' ? (
          <Button label="Открыть настройки" onPress={() => router.push('/settings')} />
        ) : null}
        {cause instanceof ApiError && (cause.isOffline || cause.status >= 500) ? (
          <Button label="Повторить проверку" variant="secondary" onPress={reload} />
        ) : null}
      </View>
    );
  }
  const tabs = visibleTabs(me.permissions);
  return (
    <ScrollView contentContainerStyle={[styles.content, readable]} keyboardShouldPersistTaps="handled">
      <Text style={[typography.caption, styles.muted]}>Роли: {me.roles.map((r) => ROLE_LABEL[r]).join(', ')}. Каждое действие проверяется сервером и записывается в журнал.</Text>
      <Tabs options={tabs.map((t) => ({ value: t, label: TAB_LABEL[t] }))} value={tabs.includes(tab) ? tab : (tabs[0] ?? 'overview')} onChange={setTab} accessibilityLabel="Разделы панели" />
      {tab === 'overview' ? <Overview /> : tab === 'users' ? <Users me={me} /> : tab === 'tickets' ? <Tickets me={me} /> : tab === 'flags' ? <Flags me={me} /> : <Security />}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl, gap: spacing.md },
  flex: { flex: 1, minWidth: 0 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  gap: { gap: spacing.sm },
  row: { flexDirection: 'row', gap: spacing.sm },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  line: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 36 },
  stats: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  stat: { flexBasis: '45%', flexGrow: 1, gap: 2 },
  confirm: { gap: spacing.sm, padding: spacing.sm, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 52, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border, paddingVertical: spacing.xs },
  dot: { width: 8, height: 8, borderRadius: 4 },
  pressed: { opacity: 0.6 },
});
