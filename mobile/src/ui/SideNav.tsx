import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius, spacing, typography } from '../theme';
import { BrandMark } from './Brand';

type IconName = keyof typeof MaterialIcons.glyphMap;

/** The subset of the tab bar props this sidebar needs (structural, no navigation types imported). */
export interface SideNavProps {
  readonly state: { index: number; routes: readonly { key: string; name: string }[] };
  readonly descriptors: Record<string, { options: { title?: string; tabBarBadge?: number | string } }>;
  readonly navigation: { navigate: (name: string) => void; emit: (event: { type: 'tabPress'; target: string; canPreventDefault: true }) => { defaultPrevented: boolean } };
}

const ICONS: Record<string, IconName> = { index: 'dashboard', markets: 'show-chart', trade: 'swap-vert', portfolio: 'pie-chart', profile: 'person-outline' };

/**
 * Desktop navigation (≥ 1024 pt): a sidebar instead of the bottom tabs — the platform convention for
 * wide screens (HIG: sidebars on iPad/Mac; the same idea on the web). Same destinations, same order,
 * same lime mark for the current section as the phone tab bar.
 */
export function SideNav({ state, descriptors, navigation }: SideNavProps) {
  return (
    <View style={styles.bar} accessibilityRole="tablist">
      <View style={styles.brand}>
        <BrandMark size={30} />
      </View>
      {state.routes.map((route, i) => {
        const focused = state.index === i;
        const options = descriptors[route.key]?.options ?? {};
        const badge = options.tabBarBadge;
        const onPress = () => {
          const event = navigation.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
          if (!focused && !event.defaultPrevented) navigation.navigate(route.name);
        };
        return (
          <Pressable
            key={route.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: focused }}
            accessibilityLabel={options.title ?? route.name}
            onPress={onPress}
            style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.item, focused && styles.itemActive, (pressed || hovered) && !focused && styles.itemHover]}
          >
            <MaterialIcons name={ICONS[route.name] ?? 'circle'} size={22} color={focused ? colors.accent : colors.textSecondary} />
            <Text style={[typography.bodyStrong, { color: focused ? colors.textPrimary : colors.textSecondary }]}>{options.title ?? route.name}</Text>
            {badge !== undefined ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{badge}</Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
      <View style={styles.flex} />
      <View style={styles.demo}>
        <Text style={[typography.caption, styles.demoTitle]}>DEMO</Text>
        <Text style={[typography.caption, styles.muted]}>Виртуальный баланс. Реальных денег, депозитов и выводов нет.</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { width: 232, paddingVertical: spacing.lg, paddingHorizontal: spacing.md, gap: spacing.xs, backgroundColor: colors.backgroundDeep, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.border },
  brand: { paddingHorizontal: spacing.sm, paddingBottom: spacing.lg },
  item: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 44, paddingHorizontal: spacing.md, borderRadius: radius.md },
  itemActive: { backgroundColor: colors.surfaceHigh, borderWidth: 1, borderColor: colors.borderStrong },
  itemHover: { backgroundColor: colors.surface },
  badge: { marginLeft: 'auto', minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  badgeText: { fontSize: 11, fontWeight: '800', color: colors.textOnAccent },
  flex: { flex: 1 },
  demo: { gap: 4, padding: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border },
  demoTitle: { color: colors.warning, fontWeight: '800', letterSpacing: 1 },
  muted: { color: colors.textTertiary },
});
