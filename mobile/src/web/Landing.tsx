import { useSyncExternalStore } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { getMarketDataFreshness, subscribeMarketDataFreshness } from '../api/marketData';
import type { TradingPairView } from '../api/contracts';
import { useMarketData } from '../providers/MarketsProvider';
import { formatPercent, formatPrice, formatTime } from '../utils/format';
import { Button } from '../components/Button';
import { useAuth } from '../auth/AuthProvider';
import { colors, elevation, numeric, radius, spacing, typography } from '../theme';
import { formatDecimal } from '../trading/format';
import { BrandMark } from '../ui/Brand';
import { Banner, LiveDot } from '../ui/kit';
import { useLayout } from '../ui/layout';

/**
 * The website's front page for guests (Phase 6). It earns its place by showing the product itself:
 * live 24h statistics of the traded pairs (real exchange data, labelled with the source and time),
 * what you can do, and the honest frame — DEMO, no real money, no deposits or withdrawals.
 * One bold moment (the lime headline accent); everything else is quiet graphite.
 */
export function Landing({ pairs, initialBalance, onRegister, onLogin, notice }: { pairs: readonly TradingPairView[]; initialBalance: string; onRegister: () => void; onLogin: () => void; notice?: string | null }) {
  const { desktop, size } = useLayout();
  const { config } = useAuth();
  const wide = size !== 'phone';
  const facts = config === null ? [] : [
    { value: initialBalance, label: 'стартовый демо-баланс' },
    { value: String(config.pairs.length), label: 'торговые пары' },
    { value: `${formatDecimal(config.spread.askPercent, 4)}%`, label: 'спред VeltriX' },
    { value: `${formatDecimal(config.demo.feePercent, 4)}%`, label: 'комиссия демо-сделки' },
  ];
  return (
    <ScrollView contentContainerStyle={styles.page}>
      {/* Light falling on the hero: a soft lime glow behind the headline (no image, no motion). */}
      <View pointerEvents="none" style={[styles.glow, desktop && styles.glowWide]} />
      <View style={[styles.inner, wide && styles.innerWide]}>
        <View style={styles.nav}>
          <BrandMark size={34} />
          <View style={styles.navActions}>
            <Pressable accessibilityRole="button" onPress={onLogin} style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.navLink, (pressed || hovered) && styles.navLinkHover]}>
              <Text style={[typography.bodyStrong, styles.text]}>Войти</Text>
            </Pressable>
            {wide ? (
              <View style={styles.navCta}>
                <Button label="Открыть демо-счёт" onPress={onRegister} />
              </View>
            ) : null}
          </View>
        </View>

        <View style={[styles.hero, desktop && styles.heroWide]}>
          <View style={[styles.heroText, desktop && styles.heroTextWide]}>
            <Text style={[typography.mono, styles.kicker]}>КРИПТОБИРЖА · DEMO</Text>
            <Text accessibilityRole="header" style={[styles.headline, desktop && styles.headlineWide]}>
              Рынок и торговля.{'\n'}
              <Text style={styles.headlineAccent}>В VeltriX.</Text>
            </Text>
            <Text style={[typography.body, styles.lead]}>
              Изучайте рынок и практикуйтесь в терминале. На демо-счёте {initialBalance} виртуальных средств. Реальных денег, депозитов и выводов здесь нет.
            </Text>
            <View style={[styles.ctas, wide && styles.ctasWide]}>
              <View style={wide ? styles.ctaFixed : undefined}>
                <Button label="Открыть демо-счёт" onPress={onRegister} />
              </View>
              <View style={wide ? styles.ctaFixed : undefined}>
                <Button label="У меня есть аккаунт" variant="secondary" onPress={onLogin} />
              </View>
            </View>
            {notice ? <Banner tone="warning" title={notice} /> : null}
          </View>
          <View style={[styles.preview, desktop && styles.previewWide]}>
            <MarketBoard pairs={pairs} wide={desktop} />

          </View>
        </View>

        {facts.length > 0 ? (
          <View style={[styles.facts, wide && styles.factsWide]}>
            {facts.map((f) => (
              <View key={f.label} style={styles.fact}>
                <Text style={[typography.kpi, numeric, styles.text]}>{f.value}</Text>
                <Text style={[typography.caption, styles.muted]}>{f.label}</Text>
              </View>
            ))}
          </View>
        ) : null}

        <View style={[styles.features, wide && styles.featuresWide]}>
          {FEATURES.map((f) => (
            <View key={f.n} style={[styles.feature, wide && styles.featureWide]}>
              <Text style={[typography.mono, styles.featureNo]}>{f.n}</Text>
              <Text style={[typography.heading, styles.text]}>{f.title}</Text>
              <Text style={[typography.caption, styles.muted]}>{f.text}</Text>
            </View>
          ))}
        </View>

        <View style={[styles.duo, wide && styles.duoWide]}>
          {AI.map((a) => (
            <View key={a.title} style={[styles.aiCard, wide && styles.aiCardWide]}>
              <View style={[styles.aiDot, { backgroundColor: a.color, boxShadow: `0 0 18px ${a.glow}` }]} />
              <Text style={[typography.micro, { color: a.color }]}>{a.kicker}</Text>
              <Text style={[typography.title, styles.text]}>{a.title}</Text>
              <Text style={[typography.body, styles.mutedStrong]}>{a.text}</Text>
            </View>
          ))}
        </View>

        <View style={styles.footer}>
          <Text style={[typography.caption, styles.muted]}>
            Цены в обзоре рынка предоставляет CoinGecko. Реальные торговые и финансовые операции VeltriX пока недоступны.
          </Text>
          <Text style={[typography.caption, styles.muted]}>Сайт и приложение для Android работают с одним аккаунтом.</Text>
        </View>
      </View>
    </ScrollView>
  );
}

const FEATURES = [
  { n: '01', title: 'Терминал', text: 'Свечи от минуты до недели, объём, масштаб и история; стакан с накопленной глубиной и лента сделок.' },
  { n: '02', title: 'Лимитные заявки', text: 'Средства резервируются, заявка ждёт цену, видна линией на графике; частичное исполнение и отмена.' },
  { n: '03', title: 'Портфель', text: 'Стоимость, доли, прибыль и убыток, комиссии и история — из записей счёта, не из догадок.' },
  { n: '04', title: 'Сигналы', text: 'Избранное, оповещения о цене, конвертер и сравнение монет. Один аккаунт на сайте и в приложении.' },
] as const;

const AI = [
  { kicker: 'Интеллект рынка', title: 'AI Assistant', text: 'Объясняет график, стакан, спред и ваш демо-портфель по живым цифрам VeltriX. Не торгует за вас и не даёт инвестиционных советов.', color: colors.accent, glow: 'rgba(198, 255, 0, 0.6)' },
  { kicker: 'Помощь 24/7', title: 'AI Support', text: 'Вход, аккаунт, заявки и ошибки — по справке VeltriX, с историей диалогов. Сложный вопрос передаёт оператору обращением со статусом.', color: colors.positive, glow: 'rgba(59, 224, 161, 0.6)' },
] as const;

function MarketBoard({ pairs, wide }: { pairs: readonly TradingPairView[]; wide: boolean }) {
  const market = useMarketData();
  const coins = new Map(market.coins.map((coin) => [coin.id, coin]));
  const quotes = pairs.slice(0, 5).map((pair) => pair.coinId === null ? undefined : coins.get(pair.coinId));
  const freshness = useSyncExternalStore(subscribeMarketDataFreshness, getMarketDataFreshness);
  const stale = freshness.stale || market.error !== null;
  const updatedAt = freshness.dataTime === null ? market.updatedAt : new Date(freshness.dataTime);
  return (
    <View style={[styles.board, wide && styles.boardWide]} accessibilityLabel="Обзор криптовалют за 24 часа">
      <View style={styles.boardHead}>
        <LiveDot state={market.updatedAt === null ? 'offline' : stale ? 'stale' : 'live'} />
        <Text style={[typography.label, styles.muted]}>РЫНОК · 24 Ч</Text>
      </View>
      {pairs.slice(0, 5).map((pair, index) => {
        const price = quotes[index]?.priceUsd ?? null;
        const change = quotes[index]?.change24hPercent ?? null;
        return (
          <View key={pair.symbol} style={styles.boardRow}>
            <Text style={[typography.bodyStrong, styles.text, styles.boardPair]}>{pair.baseAsset}</Text>
            <Text style={[typography.bodyStrong, numeric, styles.text, styles.boardPrice]}>{formatPrice(price)}</Text>
            <Text style={[typography.caption, numeric, styles.boardChange, { color: change === null ? colors.textTertiary : change >= 0 ? colors.positive : colors.negative }]}>
              {formatPercent(change)}
            </Text>
          </View>
        );
      })}
      <Text style={[typography.caption, styles.muted]}>
        {market.updatedAt === null
          ? market.status === 'loading' ? 'Загружаем рынок CoinGecko…' : 'Обзор CoinGecko временно недоступен'
          : `CoinGecko · ${stale ? 'сохранённые данные' : 'обновлено'} в ${formatTime(updatedAt ?? market.updatedAt)}`}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, backgroundColor: colors.background, overflow: 'hidden' },
  glow: { position: 'absolute', top: -160, left: -120, width: 420, height: 420, borderRadius: 420, backgroundColor: 'rgba(198, 255, 0, 0.05)', boxShadow: '0 0 180px 90px rgba(198, 255, 0, 0.08)' },
  glowWide: { top: -220, left: 80, width: 640, height: 520, borderRadius: 640 },
  preview: { gap: spacing.md },
  previewWide: { flex: 1, minWidth: 0 },
  facts: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md, paddingVertical: spacing.lg, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.hairlineStrong },
  factsWide: { justifyContent: 'space-between' },
  fact: { minWidth: 140, gap: 2 },
  duo: { gap: spacing.md },
  duoWide: { flexDirection: 'row' },
  aiCard: { gap: spacing.sm, padding: spacing.xl, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surface, boxShadow: elevation.panel },
  aiCardWide: { flex: 1 },
  aiDot: { width: 12, height: 12, borderRadius: 6, marginBottom: spacing.sm },
  mutedStrong: { color: colors.textSecondary },
  inner: { width: '100%', maxWidth: 1200, alignSelf: 'center', padding: spacing.lg, gap: spacing.xxl },
  innerWide: { paddingHorizontal: spacing.xxl },
  nav: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  navActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  navLink: { minHeight: 44, paddingHorizontal: spacing.md, justifyContent: 'center', borderRadius: radius.md },
  navLinkHover: { backgroundColor: colors.surface },
  navCta: { width: 240 },
  hero: { gap: spacing.xl },
  heroWide: { flexDirection: 'row', alignItems: 'center', gap: spacing.xxl, paddingVertical: spacing.xxl },
  heroText: { gap: spacing.lg },
  // flex only side by side: in a column it squeezes the block and the next one overlaps it.
  heroTextWide: { flex: 1.3 },
  kicker: { color: colors.textTertiary, letterSpacing: 2 },
  headline: { color: colors.textPrimary, fontSize: 40, lineHeight: 44, fontWeight: '800', letterSpacing: -1.2 },
  headlineWide: { fontSize: 64, lineHeight: 68, letterSpacing: -2 },
  headlineAccent: { color: colors.accent },
  lead: { color: colors.textSecondary, maxWidth: 560 },
  ctas: { gap: spacing.sm },
  ctasWide: { flexDirection: 'row', gap: spacing.md },
  ctaFixed: { width: 240 },
  boardWide: {},
  board: { gap: spacing.sm, padding: spacing.lg, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surface, boxShadow: elevation.panel },
  boardHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.xs },
  boardRow: { flexDirection: 'row', alignItems: 'center', minHeight: 40, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  boardPair: { flex: 1 },
  boardPrice: { flex: 1.2, textAlign: 'right' },
  boardChange: { width: 96, textAlign: 'right' },
  features: { gap: spacing.md },
  featuresWide: { flexDirection: 'row', flexWrap: 'wrap' },
  feature: { gap: spacing.sm, padding: spacing.lg, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surfaceSunken },
  featureWide: { flexBasis: 240, flexGrow: 1 },
  featureNo: { color: colors.accent },
  footer: { gap: spacing.xs, paddingTop: spacing.lg, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  text: { color: colors.textPrimary },
  muted: { color: colors.textTertiary },
});
