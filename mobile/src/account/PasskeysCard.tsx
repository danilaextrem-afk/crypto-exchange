import { useCallback, useEffect, useMemo, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import type { PasskeyView } from '../api/passkeyTypes';
import { api } from '../api/runtime';
import { Button } from '../components';
import { createPasskey, currentPasskeyEnvironment, isBrowserPasskeyError, passkeyErrorMessage, PASSKEYS_WEB_ONLY, passkeySupport } from '../security/passkeys';
import { colors, radius, spacing, typography } from '../theme';
import { Banner, Card, TextField } from '../ui/kit';

const dateRu = (ms: number) => new Date(ms).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });

function explain(error: unknown): string {
  return isBrowserPasskeyError(error) ? passkeyErrorMessage(error) : describeError(error);
}

/**
 * «Ключи доступа» (passkeys) in «Безопасность»: add (password re-check, then the browser's dialog),
 * list, rename, delete (password). Website only: the apps say so and keep the code from the
 * authenticator app.
 */
export function PasskeysCard() {
  const env = useMemo(() => currentPasskeyEnvironment(Platform.OS), []);
  const support = passkeySupport(env);
  const [list, setList] = useState<readonly PasskeyView[] | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [mode, setMode] = useState<{ kind: 'idle' } | { kind: 'add' } | { kind: 'rename'; id: string } | { kind: 'delete'; id: string }>({ kind: 'idle' });
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (support !== 'supported') return;
    api.passkeys().then(
      (r) => {
        setEnabled(r.enabled);
        setList(r.passkeys);
      },
      (e: unknown) => setError(describeError(e)),
    );
  }, [support]);
  useEffect(load, [load]);

  const reset = () => {
    setMode({ kind: 'idle' });
    setPassword('');
    setName('');
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      reset();
      load();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  };

  if (support === 'native-app') {
    return (
      <Card style={styles.card}>
        <Text style={[typography.bodyStrong, styles.text]}>Ключи доступа</Text>
        <Text style={[typography.caption, styles.muted]}>{PASSKEYS_WEB_ONLY}. В приложении для второго шага входа используйте код из приложения-аутентификатора.</Text>
      </Card>
    );
  }
  if (support === 'unsupported-browser') {
    return (
      <Card style={styles.card}>
        <Text style={[typography.bodyStrong, styles.text]}>Ключи доступа</Text>
        <Text style={[typography.caption, styles.muted]}>Этот браузер не поддерживает ключи доступа (или сайт открыт не по https). Двухфакторный вход по коду работает.</Text>
      </Card>
    );
  }
  if (!enabled) {
    return (
      <Card style={styles.card}>
        <Text style={[typography.bodyStrong, styles.text]}>Ключи доступа</Text>
        <Text style={[typography.caption, styles.muted]}>На этом сервере ключи доступа выключены.</Text>
      </Card>
    );
  }

  return (
    <Card style={styles.card}>
      <View>
        <Text style={[typography.bodyStrong, styles.text]}>Ключи доступа</Text>
        <Text style={[typography.caption, styles.muted]}>Вход без пароля по отпечатку, лицу или PIN-коду устройства. Если двухфакторный вход включён, ключ можно использовать вместо кода.</Text>
      </View>
      {error !== null ? <Banner tone="error" title={error} /> : null}
      {list === null ? (
        <Text style={[typography.caption, styles.muted]}>Загружаем…</Text>
      ) : list.length === 0 ? (
        <Text style={[typography.caption, styles.muted]}>Ключей доступа пока нет.</Text>
      ) : (
        list.map((p) => (
          <View key={p.id} style={styles.item}>
            <View style={styles.row}>
              <View style={styles.flex}>
                <Text style={[typography.bodyStrong, styles.text]} numberOfLines={1}>{p.name}</Text>
                <Text style={[typography.caption, p.blocked ? { color: colors.negative } : styles.muted]}>
                  {p.blocked ? 'Заблокирован: возможно, ключ скопирован. Удалите его.' : `Добавлен ${dateRu(p.createdAt)}${p.lastUsedAt !== null ? ` · вход ${dateRu(p.lastUsedAt)}` : ''}`}
                </Text>
              </View>
            </View>
            {mode.kind === 'rename' && mode.id === p.id ? (
              <View style={styles.gap}>
                <TextField label="Новое название" value={name} onChangeText={setName} maxLength={40} />
                <View style={styles.row}>
                  <View style={styles.flex}><Button label="Отмена" variant="secondary" onPress={reset} /></View>
                  <View style={styles.flex}><Button label="Сохранить" loading={busy} disabled={name.trim() === ''} onPress={() => void run(async () => { await api.renamePasskey(p.id, name.trim()); })} /></View>
                </View>
              </View>
            ) : mode.kind === 'delete' && mode.id === p.id ? (
              <View style={styles.gap}>
                <TextField label="Пароль от аккаунта" value={password} onChangeText={setPassword} secure autoComplete="password" />
                <View style={styles.row}>
                  <View style={styles.flex}><Button label="Отмена" variant="secondary" onPress={reset} /></View>
                  <View style={styles.flex}><Button label="Удалить" variant="danger" loading={busy} disabled={password === ''} onPress={() => void run(async () => { await api.deletePasskey(p.id, password); })} /></View>
                </View>
              </View>
            ) : mode.kind === 'idle' ? (
              <View style={styles.row}>
                <View style={styles.flex}><Button label="Переименовать" variant="secondary" onPress={() => { setName(p.name); setMode({ kind: 'rename', id: p.id }); }} /></View>
                <View style={styles.flex}><Button label="Удалить" variant="secondary" onPress={() => setMode({ kind: 'delete', id: p.id })} /></View>
              </View>
            ) : null}
          </View>
        ))
      )}
      {mode.kind === 'add' ? (
        <View style={styles.gap}>
          <TextField label="Пароль от аккаунта" value={password} onChangeText={setPassword} secure autoComplete="password" />
          <TextField label="Название (необязательно)" value={name} onChangeText={setName} maxLength={40} />
          <View style={styles.row}>
            <View style={styles.flex}><Button label="Отмена" variant="secondary" onPress={reset} /></View>
            <View style={styles.flex}>
              <Button
                label="Создать ключ"
                loading={busy}
                disabled={password === ''}
                onPress={() =>
                  void run(async () => {
                    const options = await api.passkeyCreationOptions(password);
                    const registration = await createPasskey(env, options);
                    await api.addPasskey(registration, name.trim() || undefined);
                  })
                }
              />
            </View>
          </View>
        </View>
      ) : mode.kind === 'idle' ? (
        <Button label="Добавить ключ доступа" onPress={() => setMode({ kind: 'add' })} />
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  card: { gap: spacing.md },
  gap: { gap: spacing.md },
  row: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
  item: { gap: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.sm, borderRadius: radius.md },
});
