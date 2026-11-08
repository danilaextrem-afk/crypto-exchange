import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { ApiError, describeError } from '../api/client';
import type { EmailVerificationView } from '../api/contracts';
import { api } from '../api/runtime';
import { Button } from '../components';
import { colors, spacing, typography } from '../theme';
import { Banner, Card, TextField } from '../ui/kit';
import { useAuth } from './AuthProvider';

/** Seconds left until `at`, refreshed every second while above zero. */
function useCountdown(at: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at <= now) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [at, now]);
  return Math.max(0, Math.ceil((at - now) / 1_000));
}

/**
 * Confirms the e-mail address with the 6-digit code from the letter. Shown where AI needs it
 * (Assistant, Support) and in the profile. Everything else in the app works without it.
 */
export function EmailVerificationCard({ onVerified, compact = false }: { onVerified?: () => void; compact?: boolean }) {
  const { state, verifyEmail } = useAuth();
  const [code, setCode] = useState('');
  const [status, setStatus] = useState<EmailVerificationView | null>(null);
  const [busy, setBusy] = useState<'verify' | 'resend' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const wait = useCountdown(status?.resendAvailableAt ?? 0);
  const email = state.status === 'signedIn' ? state.user.email : '';

  useEffect(() => {
    let alive = true;
    api
      .emailStatus()
      .then((next) => {
        if (alive) setStatus(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const digits = code.replace(/\D/g, '');

  const submit = async () => {
    setBusy('verify');
    setError(null);
    setNotice(null);
    try {
      await verifyEmail(digits);
      onVerified?.();
    } catch (e) {
      setError(describeError(e));
      if (e instanceof ApiError && e.code === 'VERIFICATION_CODE_EXPIRED') setCode('');
    } finally {
      setBusy(null);
    }
  };

  const resend = async () => {
    setBusy('resend');
    setError(null);
    setNotice(null);
    try {
      const next = await api.resendEmailCode();
      setStatus(next);
      setCode('');
      setNotice(next.delivered ? `Новый код отправлен на ${email}.` : 'Письмо отправить не удалось. Попробуйте ещё раз через минуту.');
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card accent style={styles.card}>
      <Text accessibilityRole="header" style={[typography.heading, styles.text]}>
        Подтвердите почту
      </Text>
      <Text style={[typography.body, styles.secondary]}>
        {compact
          ? `Код из 6 цифр отправлен на ${email}.`
          : `AI Assistant и AI Support доступны после подтверждения почты. Мы отправили код из 6 цифр на ${email}. Рынок, демо-торговля и справка работают и без этого.`}
      </Text>
      {status !== null && !status.delivered ? <Banner tone="warning" title="Письмо не отправлено" message="Нажмите «Отправить код ещё раз»." /> : null}
      <TextField
        label="Код из письма"
        value={code}
        onChangeText={(text) => setCode(text.replace(/[^\d ]/g, '').slice(0, 7))}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete="one-time-code"
        maxLength={7}
        placeholder="000000"
        error={error}
        returnKeyType="done"
        onSubmitEditing={() => {
          if (digits.length === 6) void submit();
        }}
      />
      {notice !== null ? <Text style={[typography.caption, styles.secondary]}>{notice}</Text> : null}
      <View style={styles.actions}>
        <Button label="Подтвердить" onPress={() => void submit()} disabled={digits.length !== 6} loading={busy === 'verify'} />
        <Button
          label={wait > 0 ? `Отправить ещё раз через ${wait} с` : 'Отправить код ещё раз'}
          variant="ghost"
          onPress={() => void resend()}
          disabled={wait > 0 || busy !== null}
          loading={busy === 'resend'}
        />
      </View>
      <Text style={[typography.caption, styles.secondary]}>Нет письма? Проверьте папку «Спам». Сотрудники VeltriX никогда не спрашивают этот код.</Text>
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.md },
  text: { color: colors.textPrimary },
  secondary: { color: colors.textSecondary },
  actions: { gap: spacing.sm },
});
