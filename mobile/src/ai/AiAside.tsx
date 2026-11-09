import type { ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { useAuth } from '../auth/AuthProvider';
import { Button } from '../components';
import { colors, elevation, numeric, radius, spacing, typography } from '../theme';
import { formatDecimal } from '../trading/format';
import { feedLabel, useLiveQuote } from '../trading/hooks';
import { LiveDot, Panel } from '../ui/kit';
import { ConversationList } from './ConversationsSheet';
import type { Chat } from './useChat';

/** Desktop column next to an AI chat: the dialogs, and whatever context the product works with. */
export function AiAside({ chat, children }: { chat: Chat; children?: ReactNode }) {
  return (
    <ScrollView style={styles.aside} contentContainerStyle={styles.asideContent}>
      <Panel title="История диалогов" right={<Text style={[typography.micro, styles.muted]}>{chat.conversations.length}</Text>}>
        <Button label="Новый диалог" variant="secondary" compact onPress={chat.startNew} />
        {chat.notice !== null ? <Text style={[typography.caption, styles.notice]}>{chat.notice}</Text> : null}
        <ConversationList chat={chat} scroll={false} />
      </Panel>
      {children}
    </ScrollView>
  );
}

function QuoteLine({ symbol, label }: { symbol: string; label: string }) {
  const state = useLiveQuote(symbol);
  const feed = feedLabel(state);
  const q = state.quote;
  return (
    <View style={styles.quote} accessible accessibilityLabel={`${label}: покупка ${q?.ask ?? 'нет'}, продажа ${q?.bid ?? 'нет'}`}>
      <LiveDot state={feed.dot} />
      <Text style={[typography.bodyStrong, styles.text, styles.flex]}>{label}</Text>
      <View style={styles.quoteNums}>
        <Text style={[typography.caption, numeric, styles.text]}>{q === null ? '—' : formatDecimal(q.ask, 2, 2)}</Text>
        <Text style={[typography.caption, numeric, styles.muted]}>{q === null ? '—' : formatDecimal(q.bid, 2, 2)}</Text>
      </View>
    </View>
  );
}

/**
 * What AI Assistant sees about the market: the same live VeltriX quotes the server attaches to each
 * question (the model gets these numbers, never invented ones).
 */
export function MarketContextPanel() {
  const { config } = useAuth();
  return (
    <Panel title="Контекст рынка для ассистента">
      <View style={styles.quoteHead}>
        <Text style={[typography.micro, styles.muted, styles.flex]}>Пара</Text>
        <Text style={[typography.micro, styles.muted]}>Покупка / продажа</Text>
      </View>
      {(config?.pairs ?? []).map((p) => (
        <QuoteLine key={p.symbol} symbol={p.symbol} label={`${p.baseAsset}/${p.quoteAsset}`} />
      ))}
      <Text style={[typography.caption, styles.muted, styles.note]}>
        К каждому вопросу сервер прикладывает эти котировки VeltriX, статистику 24 ч и цифры вашего демо-счёта. Почту и имя ассистент не видит.
      </Text>
    </Panel>
  );
}

/** The glowing mark of an AI product at the top of an empty chat. */
export function AiOrb({ tone = 'accent' }: { tone?: 'accent' | 'mint' }) {
  const color = tone === 'accent' ? colors.accent : colors.positive;
  return (
    <View style={styles.orbWrap} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <View style={[styles.orbOuter, { borderColor: tone === 'accent' ? 'rgba(198, 255, 0, 0.35)' : 'rgba(59, 224, 161, 0.35)', boxShadow: `0 0 40px -6px ${tone === 'accent' ? 'rgba(198, 255, 0, 0.55)' : 'rgba(59, 224, 161, 0.55)'}` }]}>
        <View style={[styles.orbInner, { backgroundColor: color, boxShadow: elevation.glow }]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  aside: { width: 320, flexGrow: 0 },
  asideContent: { gap: spacing.md, paddingBottom: spacing.lg },
  flex: { flex: 1 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textTertiary },
  notice: { color: colors.warning, marginTop: spacing.sm },
  quoteHead: { flexDirection: 'row', marginBottom: spacing.xs },
  quote: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.hairline },
  quoteNums: { alignItems: 'flex-end' },
  note: { marginTop: spacing.sm },
  orbWrap: { alignItems: 'flex-start', marginBottom: spacing.sm },
  orbOuter: { width: 56, height: 56, borderRadius: radius.pill, borderWidth: 2, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.backgroundDeep },
  orbInner: { width: 18, height: 18, borderRadius: radius.pill },
});
