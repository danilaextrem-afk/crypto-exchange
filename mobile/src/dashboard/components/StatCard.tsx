import { elevation } from '../../theme';
import { StyleSheet, Text, View } from 'react-native';

import { dashboardColors, dashboardRadius, dashboardSpacing } from '../theme';
import { ChangePill } from './ChangePill';

interface StatCardProps {
  label: string;
  value: string;
  /** Необязательное изменение за 24 часа (показывается плашкой). */
  changePercent?: number | null;
  hint?: string;
  width?: number;
}

export function StatCard({ label, value, changePercent, hint, width }: StatCardProps) {
  return (
    <View style={[styles.card, width === undefined ? styles.flex : { width }]}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.value} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      {changePercent !== undefined ? (
        <View style={styles.footer}>
          <ChangePill percent={changePercent} />
          <Text style={styles.hint}> за 24 ч</Text>
        </View>
      ) : hint !== undefined ? (
        <Text style={styles.hint}>{hint}</Text>
      ) : null}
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
    padding: dashboardSpacing.lg,
    minHeight: 104,
    justifyContent: 'space-between',
  },
  flex: { flex: 1 },
  label: { color: dashboardColors.textSecondary, fontSize: 12, fontWeight: '600', letterSpacing: 0.4 },
  value: { color: dashboardColors.textPrimary, fontSize: 22, fontWeight: '800', marginVertical: dashboardSpacing.xs },
  footer: { flexDirection: 'row', alignItems: 'center' },
  hint: { color: dashboardColors.textSecondary, fontSize: 12 },
});
