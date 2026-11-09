import { elevation } from '../../theme';
import { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { dashboardColors, dashboardRadius, dashboardSpacing } from '../theme';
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
}: CoinSectionProps) {
  return (
    <View style={styles.card}>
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
    backgroundColor: dashboardColors.surface,
    // Design system v2: light on graphite — a hairline on top and a soft shadow below.
    boxShadow: elevation.panel,
    borderColor: dashboardColors.border,
    borderWidth: 1,
    borderRadius: dashboardRadius.lg,
    paddingHorizontal: dashboardSpacing.lg,
    paddingTop: dashboardSpacing.lg,
    paddingBottom: dashboardSpacing.xs,
    flex: 1,
  },
  header: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  headerText: { flex: 1, marginRight: dashboardSpacing.md },
  title: { color: dashboardColors.textPrimary, fontSize: 17, fontWeight: '800' },
  subtitle: { color: dashboardColors.textSecondary, fontSize: 12, marginTop: 2 },
  action: { color: dashboardColors.accent, fontSize: 13, fontWeight: '700' },
  empty: { color: dashboardColors.textSecondary, fontSize: 14, paddingVertical: dashboardSpacing.lg },
});
