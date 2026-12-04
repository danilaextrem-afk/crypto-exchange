import { colors, elevation, radius } from '../../theme';
import { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { dashboardColors, dashboardSpacing } from '../theme';
import type { DashboardCoin } from '../types';
import { CoinListRow } from './CoinListRow';

interface CoinSectionProps {
  title: string;
  subtitle?: string;
  coins: readonly DashboardCoin[];
  onOpenCoin?: (coinId: string) => void;
  /** Текст, если список пуст. Без него пустая секция не выводится. */
  emptyText?: string;
  actionLabel?: string;
  onAction?: () => void;
  footer?: ReactNode;
  /** Вместо списка (например, идёт загрузка). */
  placeholder?: ReactNode;
  /** Already on a black sheet: no own card, just the list. */
  flat?: boolean;
}

/** Карточка со списком монет: заголовок, строки, пустое состояние. */
export function CoinSection({
  title,
  subtitle,
  coins,
  onOpenCoin,
  emptyText,
  actionLabel,
  onAction,
  footer,
  placeholder,
  flat = false,
}: CoinSectionProps) {
  return (
    <View style={flat ? styles.flat : styles.card}>
      <View style={styles.header}>
        <View style={styles.headerText}>
          <Text style={styles.title}>{title}</Text>
          {subtitle !== undefined ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
        </View>
        {actionLabel !== undefined && onAction !== undefined ? (
          <Pressable accessibilityRole="button" onPress={onAction} hitSlop={8}>
            <Text style={styles.action}>{actionLabel}</Text>
          </Pressable>
        ) : null}
      </View>
      {placeholder !== undefined ? (
        placeholder
      ) : coins.length === 0 ? (
        <Text style={styles.empty}>{emptyText ?? 'Нет данных'}</Text>
      ) : (
        coins.map((coin, index) => (
          <CoinListRow key={coin.id} coin={coin} onPress={onOpenCoin} isLast={index === coins.length - 1} />
        ))
      )}
      {footer}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    // Design v3: lists sit on a black sheet with a big radius, under the lime header.
    backgroundColor: colors.blackSheet,
    boxShadow: elevation.panel,
    borderColor: colors.hairline,
    borderWidth: 1,
    borderRadius: radius.xxl,
    paddingHorizontal: dashboardSpacing.lg,
    paddingTop: dashboardSpacing.lg,
    paddingBottom: dashboardSpacing.xs,
    flex: 1,
  },
  flat: { paddingTop: dashboardSpacing.sm },
  header: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  headerText: { flex: 1, marginRight: dashboardSpacing.md },
  title: { color: dashboardColors.textPrimary, fontSize: 17, fontWeight: '800' },
  subtitle: { color: dashboardColors.textSecondary, fontSize: 12, marginTop: 2 },
  action: { color: dashboardColors.accent, fontSize: 13, fontWeight: '700' },
  empty: { color: dashboardColors.textSecondary, fontSize: 14, paddingVertical: dashboardSpacing.lg },
});
