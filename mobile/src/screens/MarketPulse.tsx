import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { MarketIntelligence, PairIntelligence } from '../api/contracts';
import { api } from '../api/runtime';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { formatAge } from '../trading/format';
import { useNow, useRemote } from '../trading/hooks';
import type { Coin } from '../types/market';
import { Card, Pill, SectionLabel } from '../ui/kit';
import { useLayout } from '../ui/layout';
import { formatCompactUsd, formatPercent, formatTime } from '../utils/format';
import { marketPulse } from '../utils/marketPulse';

/**
 * Phase 11: «Пульс рынка» — leaders of growth and fall, turnover and the strongest movers (CoinGecko,
 * the list already loaded), and the VeltriX pairs from the server: volatility, the last hour, where
 * the price is in the 24 h range, and unusual moves or volume. Every block says when its data is from.
 */
function CoinLine({ coin, onPress, metric }: { coin: Coin; onPress: (coin: Coin) => void; metric: 'change' | 'volume' }) {
  const change = coin.change24hPercent;
  const up = (change ?? 0) >= 0;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${coin.name}: ${metric === 'volume' ? `объём ${formatCompactUsd(coin.volume24hUsd)}` : `за 24 часа ${formatPercent(change)}`}, капитализация ${formatCompactUsd(coin.marketCapUsd)}`}
      onPress={() => onPress(coin)}
      style={({ pressed }) => [styles.line, pressed && styles.pressed]}
    >
      <Text style={[typography.bodyStrong, styles.text, styles.flex]} numberOfLines={1}>
        {coin.symbol}
      </Text>
      <Text style={[typography.caption, numeric, metric === 'volume' ? styles.muted : { color: up ? colors.positive : colors.negative }]}>
        {metric === 'volume' ? formatCompactUsd(coin.volume24hUsd) : `${up ? '▲' : '▼'} ${formatPercent(change, false)}`}
      </Text>
    </Pressable>
  );
}

function Column({ title, coins, onPress, metric = 'change' }: { title: string; coins: readonly Coin[]; onPress: (coin: Coin) => void; metric?: 'change' | 'volume' }) {
  return (
    <View style={styles.column}>
      <Text style={[typography.micro, styles.muted]}>{title}</Text>
      {coins.length === 0 ? <Text style={[typography.caption, styles.muted]}>нет</Text> : coins.map((c) => <CoinLine key={c.id} coin={c} onPress={onPress} metric={metric} />)}
    </View>
  );
}

function PairCard({ p, now, source }: { p: PairIntelligence; now: number; source: MarketIntelligence['source'] }) {
  const at = Math.max(p.tickerFetchedAt ?? 0, p.candlesFetchedAt ?? 0);
  const range = p.rangePosition24hPercent === null ? null : Math.min(100, Math.max(0, Number(p.rangePosition24hPercent)));
  const move = p.move1hPercent === null ? null : Number(p.move1hPercent);
  return (
    <Card style={styles.pair}>
      <View style={styles.row}>
        <Text style={[typography.bodyStrong, styles.text, styles.flex]}>{p.symbol.replace('USDT', '/USDT')}</Text>
        {p.stale ? <Pill label="Устарело" tone="warning" /> : null}
        <Text style={[typography.bodyStrong, numeric, { color: Number(p.changePercent24h ?? 0) >= 0 ? colors.positive : colors.negative }]}>{p.changePercent24h === null ? '—' : `${Number(p.changePercent24h) >= 0 ? '+' : ''}${p.changePercent24h}%`}</Text>
      </View>
      <View style={styles.metrics}>
        <Metric label="Волатильность, сутки" value={p.volatility24hPercent === null ? 'нет данных' : `${p.volatility24hPercent}%`} />
        <Metric label="За час" value={move === null ? 'нет данных' : `${move >= 0 ? '+' : ''}${p.move1hPercent}%`} tone={move === null ? undefined : move >= 0 ? 'up' : 'down'} />
        <Metric label="Объём часа к норме" value={p.volumeRatio === null ? 'нет данных' : `×${p.volumeRatio}`} />
      </View>
      {range !== null ? (
        <View accessible accessibilityLabel={`Цена в диапазоне за 24 часа: ${range} процентов от минимума к максимуму`}>
          <View style={styles.rangeTrack}>
            <View style={[styles.rangeDot, { left: `${range}%` }]} />
          </View>
          <View style={styles.row}>
            <Text style={[typography.micro, styles.muted, styles.flex]}>мин 24ч {p.low24h ?? '—'}</Text>
            <Text style={[typography.micro, styles.muted]}>макс {p.high24h ?? '—'}</Text>
          </View>
        </View>
      ) : null}
      {p.anomalies.map((a) => (
        <View key={a.kind} style={styles.anomaly} accessibilityRole="alert">
          <Text style={[typography.caption, styles.anomalyText]}>⚠︎ {a.text}</Text>
        </View>
      ))}
      <Text style={[typography.micro, styles.muted]}>{source === 'simulated' ? 'Тестовые данные' : 'Bybit, без спреда VeltriX'} · {at > 0 ? `обновлено ${formatAge(Math.max(0, now - at))} назад` : 'нет данных'}</Text>
    </Card>
  );
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: 'up' | 'down' }) {
  return (
    <View style={styles.metric}>
      <Text style={[typography.micro, styles.muted]}>{label}</Text>
      <Text style={[typography.bodyStrong, numeric, { color: tone === 'up' ? colors.positive : tone === 'down' ? colors.negative : colors.textPrimary }]}>{value}</Text>
    </View>
  );
}

/** Whether the pulse is open on this device ('1' / '0'); nothing stored → open on wide screens only. */
const PULSE_KEY = 'veltrix.markets.pulse.v1';

function PulseBody({ pulse, onCoinPress }: { pulse: ReturnType<typeof marketPulse>; onCoinPress: (coin: Coin) => void }) {
  const intel = useRemote(() => api.marketIntelligence(), []);
  const now = useNow();
  const data = intel.data;
  const { desktop } = useLayout();
  const reload = intel.reload;
  useEffect(() => {
    const timer = setInterval(() => void reload(), 60_000);
    return () => clearInterval(timer);
  }, [reload]);

  return (
    <>
      <Card style={[styles.columns, desktop && styles.columnsWide]}>
        <Column title="РАСТУТ · 24 Ч" coins={pulse.gainers} onPress={onCoinPress} />
        <Column title="ПАДАЮТ · 24 Ч" coins={pulse.losers} onPress={onCoinPress} />
        <Column title="ОБЪЁМ · 24 Ч" coins={pulse.volume} onPress={onCoinPress} metric="volume" />
        <Column title="СИЛЬНЕЕ ДВИЖУТСЯ" coins={pulse.movers} onPress={onCoinPress} />
      </Card>
      <Text style={[typography.caption, styles.muted]}>
        Сильные движения ранжируются по модулю изменения цены за 24 часа. Стейблкоины исключены из списков движения. Объём сравнивается в USD.
      </Text>
      <SectionLabel>Пары DEMO · аналитика</SectionLabel>
      {data === null ? (
        <Text style={[typography.caption, styles.muted]}>{intel.loading ? 'Считаем волатильность и аномалии…' : `Аналитика пар недоступна: ${intel.error?.message ?? 'ошибка'}`}</Text>
      ) : (
        <View style={[styles.pairs, desktop && styles.pairsWide]}>
          {data.pairs.map((p) => (
            <View key={p.symbol} style={desktop ? styles.pairCol : undefined}>
              <PairCard p={p} now={now} source={data.source} />
            </View>
          ))}
        </View>
      )}
      <Text style={[typography.micro, styles.muted]}>Наблюдения о прошлом: не прогноз и не совет.</Text>
    </>
  );
}

export function MarketPulse({ coins, updatedAt, onCoinPress }: { coins: readonly Coin[]; updatedAt: Date | null; onCoinPress: (coin: Coin) => void }) {
  const pulse = useMemo(() => marketPulse(coins), [coins]);
  const { desktop } = useLayout();
  // The coin list is what the screen is for, so on a phone the pulse is one line until it is opened
  // (the choice is remembered on the device); on a wide screen there is room for both.
  const [stored, setStored] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    void AsyncStorage.getItem(PULSE_KEY)
      .then((raw) => alive && raw !== null && setStored(raw === '1'))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const open = stored ?? desktop;
  const toggle = () => {
    setStored(!open);
    void AsyncStorage.setItem(PULSE_KEY, open ? '0' : '1').catch(() => undefined);
  };
  const up = pulse.gainers[0];
  const down = pulse.losers[0];
  const spoken = [up !== undefined ? `лидер роста ${up.symbol.toUpperCase()} ${formatPercent(up.change24hPercent)}` : null, down !== undefined ? `лидер падения ${down.symbol.toUpperCase()} ${formatPercent(down.change24hPercent)}` : null].filter((v) => v !== null).join(', ');

  return (
    <View style={styles.wrap}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Пульс рынка: ${open ? 'свернуть' : 'развернуть'}${spoken !== '' ? `. За 24 часа ${spoken}` : ''}`}
        onPress={toggle}
        style={({ pressed }) => [styles.head, pressed && styles.pressed]}
      >
        <View style={styles.flex}>
          <Text style={[typography.label, styles.muted]} numberOfLines={1}>{`Пульс рынка${updatedAt !== null ? ` · CoinGecko, ${formatTime(updatedAt)}` : ''}`}</Text>
          {!open ? (
            <View style={styles.headline}>
              {up !== undefined ? <Text style={[typography.caption, numeric, styles.fixed, { color: colors.positive }]} numberOfLines={1}>{`▲ ${up.symbol.toUpperCase()} ${formatPercent(up.change24hPercent, false)}`}</Text> : null}
              {down !== undefined ? <Text style={[typography.caption, numeric, styles.fixed, { color: colors.negative }]} numberOfLines={1}>{`▼ ${down.symbol.toUpperCase()} ${formatPercent(down.change24hPercent, false)}`}</Text> : null}
              <Text style={[typography.caption, styles.muted, styles.flex]} numberOfLines={1}>и пары VeltriX</Text>
            </View>
          ) : null}
        </View>
        <MaterialIcons name={open ? 'expand-less' : 'expand-more'} size={22} color={colors.textSecondary} />
      </Pressable>
      {open ? <PulseBody pulse={pulse} onCoinPress={onCoinPress} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.sm, paddingHorizontal: spacing.lg, marginBottom: spacing.sm },
  flex: { flex: 1, minWidth: 0 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  pressed: { opacity: 0.6 },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44 },
  fixed: { flexShrink: 0 },
  headline: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, marginTop: 2 },
  columns: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  columnsWide: { flexWrap: 'nowrap' },
  column: { flexBasis: '45%', flexGrow: 1, gap: 2 },
  line: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 32 },
  pairs: { gap: spacing.sm },
  pairsWide: { flexDirection: 'row', flexWrap: 'wrap' },
  pairCol: { flexBasis: 300, flexGrow: 1 },
  pair: { gap: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  metric: { gap: 2, minWidth: 90 },
  rangeTrack: { height: 6, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh, marginVertical: spacing.xs },
  rangeDot: { position: 'absolute', top: -3, width: 12, height: 12, marginLeft: -6, borderRadius: 6, backgroundColor: colors.accent },
  anomaly: { borderRadius: radius.md, backgroundColor: 'rgba(255, 184, 0, 0.10)', paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
  anomalyText: { color: colors.warning },
});
