import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { api } from '../api/runtime';
import { useSettings } from '../auth/AuthProvider';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';

import { colors, numeric, radius, spacing, typography } from '../theme';
import { InkPill, LimeSheet, RoundAction, sheetInk } from '../ui/kit';
import { useLayout } from '../ui/layout';
import { formatDecimal, formatSigned, formatSignedPercent, signOf } from './format';
import { useRemote } from './hooks';

/**
 * Dashboard header — the lime sheet (design v3): the DEMO balance in big black figures, the result
 * as black pills, and the round shortcuts under it. One tap on the balance opens the portfolio.
 */
export function DemoSummaryCard({ onPress, actions }: { onPress: () => void; actions?: readonly { key: string; label: string; icon: keyof typeof MaterialIcons.glyphMap; onPress?: () => void }[] }) {
  const hidden = useSettings().hideBalances;
  // The website on a computer stays dark (v2) until a lime version is approved.
  const dark = useLayout().desktop;
  const k = sheetInk(dark);
  const portfolio = useRemote(() => api.portfolio(), []);
  const { reload } = portfolio;
  // Refresh when the user comes back to the dashboard (after a trade, say). The first focus is the
  // mount itself, which useRemote already loads.
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      void reload();
    }, [reload]),
  );
  const p = portfolio.data;
  const pnl = p?.totals.totalPnl ?? null;
  const up = signOf(pnl) >= 0;
  const positions = p?.positions.filter((x) => x.quantity !== '0').length ?? 0;
  return (
    <LimeSheet style={styles.sheet} dark={dark}>
      <Pressable accessibilityRole="button" accessibilityLabel="Открыть портфель" onPress={onPress} style={({ pressed }) => [styles.top, pressed && styles.pressed]}>
        <View style={styles.row}>
          <Text style={[typography.bodyStrong, { color: k.ink }]}>Демо-счёт{p !== null ? ` · ${p.quoteAsset}` : ''}</Text>
          <View style={[styles.demo, { borderColor: k.line }]}>
            <Text style={[typography.micro, { color: k.ink }]}>DEMO</Text>
          </View>
        </View>
        {p === null ? (
          <Text style={[typography.body, { color: k.muted }]}>{portfolio.error !== null ? 'Портфель не загрузился — нажмите, чтобы открыть' : 'Загружаем…'}</Text>
        ) : (
          <>
            <Text style={[styles.balance, numeric, { color: k.ink }]} numberOfLines={1} adjustsFontSizeToFit accessibilityLabel={hidden ? 'Сумма скрыта' : undefined}>
              {hidden ? '••••••' : p.totals.equity === null ? '—' : formatDecimal(p.totals.equity, 2, 2)}
            </Text>
            <View style={styles.pills}>
              {pnl === null ? (
                <InkPill dark={dark} label="Нет живой цены по позиции" />
              ) : (
                <>
                  <InkPill dark={dark} label={hidden ? 'PnL ••••' : `PnL ${formatSigned(pnl)}`} accessibilityLabel={`Результат ${formatSigned(pnl)} ${p.quoteAsset}`} />
                  <InkPill dark={dark} label={hidden ? '••••' : `${up ? '▲' : '▼'} ${formatSignedPercent(p.totals.totalPnlPercent)}`} />
                </>
              )}
              <Text style={[typography.caption, { color: k.muted }]}>позиций: {positions}</Text>
            </View>
          </>
        )}
      </Pressable>
      {actions !== undefined && actions.length > 0 ? (
        <View style={styles.actions}>
          {actions.map((a) => (
            <RoundAction key={a.key} icon={a.icon} label={a.label} onPress={a.onPress} />
          ))}
        </View>
      ) : null}
    </LimeSheet>
  );
}

const styles = StyleSheet.create({
  sheet: { marginBottom: spacing.lg },
  top: { gap: spacing.sm },
  pressed: { opacity: 0.8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  ink: { color: colors.onSheet },
  inkMuted: { color: colors.onSheetMuted },
  demo: { borderWidth: 1.5, borderColor: colors.onSheetLine, borderRadius: radius.pill, paddingHorizontal: spacing.sm, paddingVertical: 2 },
  balance: { color: colors.onSheet, fontSize: 44, lineHeight: 50, fontWeight: '700', letterSpacing: -1.5 },
  pills: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  actions: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.sm, marginTop: spacing.md },
});
