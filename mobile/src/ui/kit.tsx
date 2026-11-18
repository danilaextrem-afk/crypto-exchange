import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { ReactNode, useEffect, useRef, useState } from 'react';
import { Animated, Pressable, StyleProp, StyleSheet, Switch, Text, TextInput, TextInputProps, View, ViewStyle } from 'react-native';

import { colors, numeric, radius, sizes, spacing, typography } from '../theme';
import { useLayout } from './layout';
import { useReduceMotion } from './motion';

/**
 * VeltriX UI kit — design system v3 «Lime Sheet» on every screen.
 * Deep black ground; the main thing of a screen sits on a soft-lime sheet with black type; lists and
 * forms sit on large rounded graphite panels; the chosen value of a switch is a lime capsule.
 * No glow, no glass. Labels are the uppercase voice; numbers are tabular.
 */

export function Card({ children, style, accent = false }: { children: ReactNode; style?: StyleProp<ViewStyle>; accent?: boolean }) {
  return <View style={[styles.card, accent && styles.cardAccent, style]}>{children}</View>;
}

/** Section caption with the lime tick: "▍ ПОЗИЦИИ". */
export function SectionLabel({ children, right }: { children: string; right?: ReactNode }) {
  return (
    <View style={styles.sectionRow}>
      <View style={styles.tick} />
      <Text style={[typography.label, styles.sectionText]}>{children}</Text>
      {right ? <View style={styles.sectionRight}>{right}</View> : null}
    </View>
  );
}

/** Pulsing lime dot for live data; amber when stale, coral when offline. */
export function LiveDot({ state }: { state: 'live' | 'stale' | 'offline' }) {
  const pulse = useRef(new Animated.Value(1)).current;
  const reduceMotion = useReduceMotion();
  useEffect(() => {
    if (state !== 'live' || reduceMotion) {
      pulse.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.35, duration: 700, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 700, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, state, reduceMotion]);
  const color = state === 'live' ? colors.accent : state === 'stale' ? colors.warning : colors.negative;
  return <Animated.View style={[styles.dot, { backgroundColor: color, opacity: pulse }]} />;
}

/** Freshness indicator: dot + text ("LIVE", "Данные устарели", "Нет связи"). */
export function Freshness({ state, label }: { state: 'live' | 'stale' | 'offline'; label: string }) {
  return (
    <View style={styles.freshness} accessibilityLabel={label}>
      <LiveDot state={state} />
      <Text style={[typography.label, { color: state === 'live' ? colors.accent : state === 'stale' ? colors.warning : colors.negative }]}>{label}</Text>
    </View>
  );
}

/**
 * Big number with the fraction dimmed: "60 060" + ".51". `text` is already formatted
 * (e.g. "60 060.51"); the part after the decimal separator is dimmed.
 */
export function Amount({ text, suffix, size = 'display', tone = 'default', hidden = false }: { text: string; suffix?: string; size?: 'hero' | 'display' | 'title' | 'heading'; tone?: 'default' | 'positive' | 'negative'; hidden?: boolean }) {
  const variant = typography[size];
  const color = tone === 'positive' ? colors.positive : tone === 'negative' ? colors.negative : colors.textPrimary;
  if (hidden) {
    return <Text style={[variant, numeric, { color: colors.textTertiary }]} accessibilityLabel="Сумма скрыта">••••••</Text>;
  }
  const separator = Math.max(text.lastIndexOf('.'), text.lastIndexOf(','));
  const whole = separator === -1 ? text : text.slice(0, separator);
  const fraction = separator === -1 ? '' : text.slice(separator);
  return (
    <Text style={[variant, numeric, { color }]} numberOfLines={1} adjustsFontSizeToFit>
      {whole}
      {fraction !== '' ? <Text style={{ color: tone === 'default' ? colors.textTertiary : color, opacity: tone === 'default' ? 1 : 0.7 }}>{fraction}</Text> : null}
      {suffix ? <Text style={[typography.heading, { color: colors.textSecondary }]}>{` ${suffix}`}</Text> : null}
    </Text>
  );
}

export function Pill({ label, tone = 'neutral' }: { label: string; tone?: 'neutral' | 'positive' | 'negative' | 'warning' | 'accent' | 'info' }) {
  const map = {
    neutral: [colors.surfaceHigh, colors.textSecondary],
    positive: [colors.positiveMuted, colors.positive],
    negative: [colors.negativeMuted, colors.negative],
    warning: [colors.warningMuted, colors.warning],
    accent: [colors.accentMuted, colors.accent],
    info: [colors.infoMuted, colors.info],
  } as const;
  const [bg, fg] = map[tone];
  return (
    <View style={[styles.pill, { backgroundColor: bg }]}>
      <Text style={[typography.label, { color: fg }]}>{label}</Text>
    </View>
  );
}

export function Segmented<T extends string>({ options, value, onChange, accessibilityLabel }: { options: readonly { value: T; label: string }[]; value: T; onChange: (value: T) => void; accessibilityLabel?: string }) {
  // Phone (v3 «Lime Sheet»): the chosen value is a lime pill. Computer (v2): a raised graphite segment —
  // the website stays dark until the owner approves a lime proposal.
  const { desktop } = useLayout();
  return (
    <View style={[styles.segmented, desktop && styles.segmentedDesk]} accessibilityRole="tablist" accessibilityLabel={accessibilityLabel}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            aria-selected={active}
            onPress={() => onChange(option.value)}
            hitSlop={{ top: 2, bottom: 2 }}
            style={[styles.segment, active && (desktop ? styles.segmentActiveDesk : styles.segmentActive)]}
          >
            <Text style={[typography.caption, styles.segmentText, { color: active ? (desktop ? colors.textPrimary : colors.onSheet) : colors.textSecondary }]}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

interface FieldProps extends Omit<TextInputProps, 'style'> {
  label: string;
  error?: string | null;
  hint?: string;
  secure?: boolean;
}

export function TextField({ label, error, hint, secure = false, ...input }: FieldProps) {
  const [focused, setFocused] = useState(false);
  const [visible, setVisible] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={[typography.label, styles.fieldLabel]}>{label}</Text>
      <View style={[styles.inputWrap, focused && styles.inputFocused, error ? styles.inputError : null]}>
        <TextInput
          placeholderTextColor={colors.textTertiary}
          selectionColor={colors.sheet}
          {...input}
          secureTextEntry={secure && !visible}
          accessibilityLabel={label}
          onFocus={(event) => {
            setFocused(true);
            input.onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            input.onBlur?.(event);
          }}
          style={[typography.body, styles.input]}
        />
        {secure ? (
          <Pressable accessibilityRole="button" accessibilityLabel={visible ? 'Скрыть пароль' : 'Показать пароль'} onPress={() => setVisible((v) => !v)} hitSlop={10}>
            <MaterialIcons name={visible ? 'visibility-off' : 'visibility'} size={20} color={colors.textTertiary} />
          </Pressable>
        ) : null}
      </View>
      {error ? <Text style={[typography.caption, styles.fieldError]}>{error}</Text> : hint ? <Text style={[typography.caption, styles.fieldHint]}>{hint}</Text> : null}
    </View>
  );
}

export function ListRow({ icon, title, subtitle, right, onPress, danger = false }: { icon?: keyof typeof MaterialIcons.glyphMap; title: string; subtitle?: string; right?: ReactNode; onPress?: () => void; danger?: boolean }) {
  const content = (
    <>
      {icon ? (
        <View style={[styles.rowIcon, danger && { backgroundColor: colors.negativeMuted }]}>
          <MaterialIcons name={icon} size={18} color={danger ? colors.negative : colors.textPrimary} />
        </View>
      ) : null}
      <View style={styles.rowText}>
        <Text style={[typography.bodyStrong, { color: danger ? colors.negative : colors.textPrimary }]}>{title}</Text>
        {subtitle ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{subtitle}</Text> : null}
      </View>
      {right ?? (onPress ? <MaterialIcons name="chevron-right" size={20} color={colors.textTertiary} /> : null)}
    </>
  );
  if (onPress === undefined) return <View style={styles.row}>{content}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress} style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}>
      {content}
    </Pressable>
  );
}

export function ToggleRow({ title, subtitle, value, onChange, disabled = false }: { title: string; subtitle?: string; value: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <Text style={[typography.bodyStrong, { color: colors.textPrimary }]}>{title}</Text>
        {subtitle ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{subtitle}</Text> : null}
      </View>
      <Switch
        accessibilityLabel={title}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        trackColor={{ false: colors.surfaceHigh, true: colors.sheet }}
        thumbColor={value ? colors.onSheet : colors.textSecondary}
      />
    </View>
  );
}

export function Divider() {
  return <View style={styles.divider} />;
}

export function Banner({ tone, title, message, action }: { tone: 'info' | 'warning' | 'error' | 'demo'; title: string; message?: string; action?: { label: string; onPress: () => void } }) {
  const map = {
    info: [colors.infoMuted, colors.info, 'info-outline'],
    warning: [colors.warningMuted, colors.warning, 'schedule'],
    error: [colors.negativeMuted, colors.negative, 'error-outline'],
    demo: [colors.accentMuted, colors.accent, 'info-outline'],
  } as const;
  const [bg, fg, icon] = map[tone];
  return (
    <View style={[styles.banner, { backgroundColor: bg }]} accessibilityRole={tone === 'error' ? 'alert' : undefined}>
      <MaterialIcons name={icon} size={18} color={fg} />
      <View style={styles.rowText}>
        <Text style={[typography.bodyStrong, { color: fg }]}>{title}</Text>
        {message ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{message}</Text> : null}
      </View>
      {action ? (
        <Pressable accessibilityRole="button" accessibilityLabel={action.label} onPress={action.onPress} hitSlop={8}>
          <Text style={[typography.label, { color: fg }]}>{action.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function KeyValue({ label, value, tone = 'default' }: { label: string; value: string; tone?: 'default' | 'positive' | 'negative' | 'muted' }) {
  const color = tone === 'positive' ? colors.positive : tone === 'negative' ? colors.negative : tone === 'muted' ? colors.textSecondary : colors.textPrimary;
  return (
    <View style={styles.kv}>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{label}</Text>
      <Text style={[typography.bodyStrong, numeric, { color }]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

/** Round icon button. `lg` matches the height of a regular Button, to sit next to one in a row. */
export function IconButton({ icon, label, onPress, badge, size = 'md' }: { icon: keyof typeof MaterialIcons.glyphMap; label: string; onPress: () => void; badge?: number; size?: 'md' | 'lg' }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={6} style={({ pressed }) => [styles.iconButton, size === 'lg' && styles.iconButtonLarge, pressed && styles.rowPressed]}>
      <MaterialIcons name={icon} size={size === 'lg' ? 22 : 20} color={colors.textPrimary} />
      {badge !== undefined && badge > 0 ? (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{badge > 99 ? '99+' : String(badge)}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

/**
 * Terminal panel: dense card with a header (uppercase title, optional right side) and no outer
 * margin — the building block of the desktop terminal and the dashboard grid.
 */
export function Panel({ title, right, children, style, padded = true, glow = false, fill = false }: { title?: string; right?: ReactNode; children: ReactNode; style?: StyleProp<ViewStyle>; padded?: boolean; glow?: boolean; /** The body takes the remaining height (a chat inside a panel). */ fill?: boolean }) {
  return (
    <View style={[styles.panel, glow && styles.panelGlow, style]}>
      {title !== undefined || right !== undefined ? (
        <View style={[styles.panelHead, !padded && styles.panelHeadPadded]}>
          {title !== undefined ? <Text style={[typography.micro, styles.panelTitle]} accessibilityRole="header">{title}</Text> : null}
          {right !== undefined ? <View style={styles.sectionRight}>{right}</View> : null}
        </View>
      ) : null}
      <View style={[padded && styles.panelBody, fill && styles.panelFill]}>{children}</View>
    </View>
  );
}

/** Page title block of the desktop shell: eyebrow, title, one line of context, actions on the right. */
export function PageHeader({ eyebrow, title, subtitle, right }: { eyebrow?: string; title: string; subtitle?: string; right?: ReactNode }) {
  return (
    <View style={styles.pageHeader}>
      <View style={styles.rowText}>
        {eyebrow !== undefined ? <Text style={[typography.micro, styles.eyebrow]}>{eyebrow}</Text> : null}
        <Text accessibilityRole="header" style={[typography.title, { color: colors.textPrimary }]}>
          {title}
        </Text>
        {subtitle !== undefined ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{subtitle}</Text> : null}
      </View>
      {right !== undefined ? <View style={styles.pageHeaderRight}>{right}</View> : null}
    </View>
  );
}

/**
 * Underlined tabs (terminal sections: «Открытые заявки · История»). Lighter than Segmented:
 * for switching views inside one panel, not for choosing a value.
 */
export function Tabs<T extends string>({ options, value, onChange, accessibilityLabel }: { options: readonly { value: T; label: string; count?: number }[]; value: T; onChange: (value: T) => void; accessibilityLabel?: string }) {
  // Phone: the lime capsule of Segmented. Computer: the quiet underline of the terminal.
  const { desktop } = useLayout();
  return (
    <View style={desktop ? styles.tabs : styles.tabsCapsule} accessibilityRole="tablist" accessibilityLabel={accessibilityLabel}>
      {options.map((option) => {
        const active = option.value === value;
        const count = option.count !== undefined ? <Text style={{ color: desktop ? (active ? colors.accent : colors.textTertiary) : active ? colors.onSheetMuted : colors.textTertiary }}>{`  ${option.count}`}</Text> : null;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            aria-selected={active}
            onPress={() => onChange(option.value)}
            style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [desktop ? styles.tab : styles.tabCapsule, !desktop && active && styles.tabCapsuleActive, hovered && !active && styles.tabHover]}
          >
            <Text style={[typography.caption, styles.tabText, { color: active ? (desktop ? colors.textPrimary : colors.onSheet) : desktop ? colors.textTertiary : colors.textSecondary }]}>
              {option.label}
              {count}
            </Text>
            {desktop ? <View style={[styles.tabLine, active && styles.tabLineActive]} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

/** Small selectable chip (intervals, indicators, filters). Selected = lime outline + lime text. */
export function Chip({ label, selected = false, onPress, accessibilityLabel, dot }: { label: string; selected?: boolean; onPress: () => void; accessibilityLabel?: string; dot?: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={accessibilityLabel ?? label}
      onPress={onPress}
      hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.chip, selected && styles.chipSelected, (pressed || hovered) && !selected && styles.chipHover]}
    >
      {dot !== undefined ? <View style={[styles.chipDot, { backgroundColor: dot }]} /> : null}
      <Text style={[typography.caption, styles.chipText, { color: selected ? colors.onSheet : colors.textSecondary }]}>{label}</Text>
    </Pressable>
  );
}

/** A labelled figure for stat bars: «24ч макс · 61 260,00». */
export function Stat({ label, value, tone = 'default', align = 'left' }: { label: string; value: string; tone?: 'default' | 'positive' | 'negative' | 'muted' | 'accent'; align?: 'left' | 'right' }) {
  const color = tone === 'positive' ? colors.positive : tone === 'negative' ? colors.negative : tone === 'muted' ? colors.textSecondary : tone === 'accent' ? colors.accent : colors.textPrimary;
  return (
    <View style={[styles.stat, align === 'right' && styles.statRight]}>
      <Text style={[typography.micro, { color: colors.textTertiary }]} numberOfLines={1}>
        {label}
      </Text>
      <Text style={[typography.tableCell, numeric, { color, fontWeight: '600' }]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

/**
 * Lime sheet (design v3): the soft-lime plate with black type that carries the main number of a
 * screen — the balance, the price of the pair. Large radius, no border; one per screen.
 */
export function LimeSheet({ children, style, dark = false }: { children: ReactNode; style?: StyleProp<ViewStyle>; /** Computer (v2): the same block as a dark accent card. */ dark?: boolean }) {
  return <View style={[dark ? [styles.card, styles.cardAccent, styles.sheetDark] : styles.limeSheet, style]}>{children}</View>;
}

/** Text colours for content of a LimeSheet: black on lime (phone), light on graphite (computer). */
export function sheetInk(dark: boolean): { ink: string; muted: string; line: string } {
  return dark ? { ink: colors.textPrimary, muted: colors.textSecondary, line: colors.borderStrong } : { ink: colors.onSheet, muted: colors.onSheetMuted, line: colors.onSheetLine };
}

/** Black sheet under a lime one: lists and forms sit on pure black with a big top radius. */
export function BlackSheet({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.blackSheet, style]}>{children}</View>;
}

/** Black pill on a lime sheet: «PnL +901,50», «▲ 3,42%». */
export function InkPill({ label, accessibilityLabel, dark = false }: { label: string; accessibilityLabel?: string; dark?: boolean }) {
  return (
    <View style={[styles.inkPill, dark && styles.inkPillDark]} accessibilityLabel={accessibilityLabel}>
      <Text style={[typography.caption, numeric, styles.inkPillText, dark && styles.inkPillTextDark]}>{label}</Text>
    </View>
  );
}

/** Round outlined button on a lime sheet, with a caption under it. */
export function RoundAction({ icon, label, onPress }: { icon: keyof typeof MaterialIcons.glyphMap; label: string; onPress?: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={onPress === undefined} onPress={onPress} style={({ pressed }) => [styles.roundAction, pressed && styles.roundPressed]}>
      <View style={styles.roundCircle}>
        <MaterialIcons name={icon} size={22} color={colors.onSheet} />
      </View>
      <Text style={[typography.caption, styles.roundLabel]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

/** Graphite placeholder block with a subtle shimmer (a still block when the system asks to reduce motion). */
export function Skeleton({ width = '100%', height = 16, radius: r = radius.md, style }: { width?: number | `${number}%`; height?: number; radius?: number; style?: StyleProp<ViewStyle> }) {
  const pulse = useRef(new Animated.Value(0.55)).current;
  const reduceMotion = useReduceMotion();
  useEffect(() => {
    if (reduceMotion) {
      pulse.setValue(0.8);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 900, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.55, duration: 900, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, reduceMotion]);
  return <Animated.View accessibilityElementsHidden importantForAccessibility="no" style={[{ width, height, borderRadius: r, backgroundColor: colors.surfaceHigh, opacity: pulse }, style]} />;
}

/** Checkbox row: black tick on a lime box when checked, a graphite box when not. */
export function CheckRow({ label, subtitle, checked, onChange, disabled = false }: { label: string; subtitle?: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      aria-checked={checked}
      disabled={disabled}
      onPress={() => onChange(!checked)}
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed, disabled && { opacity: 0.5 }]}
    >
      <View style={[styles.checkBox, checked && styles.checkBoxOn]}>{checked ? <MaterialIcons name="check" size={18} color={colors.onSheet} /> : null}</View>
      <View style={styles.rowText}>
        <Text style={[typography.bodyStrong, { color: colors.textPrimary }]}>{label}</Text>
        {subtitle ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{subtitle}</Text> : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  checkBox: { width: 26, height: 26, borderRadius: 8, borderWidth: 1.5, borderColor: colors.borderStrong, backgroundColor: colors.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  checkBoxOn: { backgroundColor: colors.sheet, borderColor: colors.sheet },
  limeSheet: { backgroundColor: colors.sheet, borderRadius: radius.xxl, padding: spacing.xl, gap: spacing.sm },
  blackSheet: { backgroundColor: colors.blackSheet, borderRadius: radius.xxl, padding: spacing.lg, borderWidth: 1, borderColor: colors.hairline },
  inkPill: { alignSelf: 'flex-start', backgroundColor: colors.onSheet, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 5 },
  inkPillText: { color: colors.sheet, fontWeight: '700' },
  inkPillDark: { backgroundColor: colors.surfaceHigh },
  inkPillTextDark: { color: colors.textPrimary },
  sheetDark: { borderRadius: radius.xl, gap: spacing.sm },
  roundAction: { alignItems: 'center', gap: spacing.xs, flex: 1, minWidth: 0 },
  roundPressed: { transform: [{ scale: 0.95 }] },
  roundCircle: { width: 52, height: 52, borderRadius: 26, borderWidth: 1.5, borderColor: colors.onSheetLine, alignItems: 'center', justifyContent: 'center' },
  roundLabel: { color: colors.onSheet, fontWeight: '600', fontSize: 12, letterSpacing: -0.2 },
  card: { backgroundColor: colors.surface, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.hairline, padding: spacing.lg },
  cardAccent: { borderColor: colors.sheetBorder },
  panel: { backgroundColor: colors.surface, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.hairline, overflow: 'hidden' },
  panelGlow: { borderColor: colors.sheetBorder },
  panelHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, paddingHorizontal: spacing.lg, paddingTop: spacing.md },
  panelHeadPadded: {},
  panelTitle: { color: colors.textSecondary },
  panelBody: { padding: spacing.lg },
  panelFill: { flex: 1, minHeight: 0 },
  pageHeader: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.lg, flexWrap: 'wrap', marginBottom: spacing.lg },
  pageHeaderRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  eyebrow: { color: colors.textSecondary, marginBottom: 2 },
  tabs: { flexDirection: 'row', gap: spacing.lg, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.hairlineStrong },
  tabsCapsule: { flexDirection: 'row', gap: 2, backgroundColor: colors.blackSheet, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.hairlineStrong, padding: 4 },
  tabCapsule: { flex: 1, minHeight: 36, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.md },
  tabCapsuleActive: { backgroundColor: colors.sheet },
  tab: { paddingTop: spacing.sm, minHeight: 40, justifyContent: 'space-between' },
  tabHover: { opacity: 0.85 },
  tabText: { fontWeight: '700' },
  tabLine: { height: 2, marginTop: spacing.sm, borderRadius: 1, backgroundColor: 'transparent' },
  tabLineActive: { backgroundColor: colors.accent },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 32, paddingHorizontal: spacing.md, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surfaceElevated },
  chipSelected: { borderColor: colors.sheet, backgroundColor: colors.sheet },
  chipHover: { backgroundColor: colors.surfaceElevated },
  chipDot: { width: 8, height: 2, borderRadius: 1 },
  chipText: { fontWeight: '700' },
  stat: { gap: 3, minWidth: 0 },
  statRight: { alignItems: 'flex-end' },
  sectionRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.xl, marginBottom: spacing.md },
  tick: { width: 3, height: 12, borderRadius: 2, backgroundColor: colors.accent },
  sectionText: { color: colors.textSecondary },
  sectionRight: { marginLeft: 'auto' },
  dot: { width: 8, height: 8, borderRadius: 4 },
  freshness: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  pill: { alignSelf: 'flex-start', borderRadius: radius.pill, paddingHorizontal: spacing.sm, paddingVertical: 3 },
  segmented: { flexDirection: 'row', backgroundColor: colors.blackSheet, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.hairlineStrong, padding: 4 },
  segment: { flex: 1, minHeight: 40, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.sm },
  // Selection is a raised neutral segment, as in iOS: lime stays the colour of the main action.
  // v3: the chosen value is a soft lime pill with black type (owner's reference).
  segmentActive: { backgroundColor: colors.sheet },
  segmentedDesk: { backgroundColor: colors.surfaceSunken, padding: 3 },
  segmentActiveDesk: { backgroundColor: colors.surfaceHigh, borderWidth: 1, borderColor: colors.borderStrong, boxShadow: '0 1px 0 0 rgba(255, 255, 255, 0.06) inset, 0 4px 12px -4px rgba(0, 0, 0, 0.6)' },
  segmentText: { fontWeight: '700' },
  field: { marginBottom: spacing.lg },
  fieldLabel: { color: colors.textSecondary, marginBottom: spacing.sm },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: sizes.inputHeight,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderColor: 'transparent',
    backgroundColor: colors.surfaceHigh,
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  inputFocused: { borderColor: colors.sheet },
  inputError: { borderColor: colors.negative },
  input: { flex: 1, color: colors.textPrimary, paddingVertical: spacing.md },
  fieldError: { color: colors.negative, marginTop: spacing.xs },
  fieldHint: { color: colors.textTertiary, marginTop: spacing.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 56, paddingVertical: spacing.sm },
  rowPressed: { opacity: 0.7 },
  rowIcon: { width: 38, height: 38, borderRadius: 19, backgroundColor: colors.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  rowText: { flex: 1, gap: 2 },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.hairlineStrong, marginVertical: spacing.xs },
  banner: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, borderRadius: radius.lg, padding: spacing.md + 2 },
  kv: { flex: 1, gap: 2 },
  iconButton: { width: 44, height: 44, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surfaceElevated, alignItems: 'center', justifyContent: 'center' },
  iconButtonLarge: { width: sizes.buttonHeight, height: sizes.buttonHeight },
  badge: { position: 'absolute', top: -4, right: -4, minWidth: 20, height: 20, borderRadius: 10, backgroundColor: colors.sheet, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  badgeText: { fontSize: 11, fontWeight: '800', color: colors.onSheet },
});
