import { api } from '../api/runtime';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { Button, LoadingState } from '../components';
import { getMarketDataFreshness, subscribeMarketDataFreshness } from '../api/marketData';
import { useMarketData } from '../providers/MarketsProvider';
import { formatPercent, formatPrice, formatTime } from '../utils/format';
import { colors, radius, spacing, typography } from '../theme';
import { Card, ListRow, Pill, SectionLabel } from '../ui/kit';
import { readable, TERMINAL_WIDTH } from '../ui/layout';
import { IndependentSpotAccount } from './IndependentSpotAccount';
import { IndependentSpotMarket } from './IndependentSpotMarket';
import { getSpotAccess } from './spotAvailability';
import { exchangeStatusLabel, useExchangeAvailability } from './useExchangeAvailability';

type Icon = keyof typeof MaterialIcons.glyphMap;

export function TradingAvailability({ market, initialSymbol, onMarket, onDemo, onFuturesDemo, onOpenCoin }: {
  market: 'spot' | 'futures';
  initialSymbol?: string;
  onMarket: () => void;
  onDemo: () => void;
  onFuturesDemo?: () => void;
  onOpenCoin: (id: string) => void;
}) {
  const [accountVersion, setAccountVersion] = useState(0);
  const refreshAccount = useCallback(() => setAccountVersion(value => value + 1), []);
  const [selectedSymbol, setSelectedSymbol] = useState(initialSymbol);
  const spot = market === 'spot';
  const { status, retry } = useExchangeAvailability();
  const access = getSpotAccess(status.state === 'ready' ? status.availability.spot : null);
  return (
    <ScrollView contentContainerStyle={[styles.content, readable, spot && access !== 'closed' && styles.terminalWidth]}>
      <AvailabilityCard
        icon={spot ? 'candlestick-chart' : 'show-chart'}
        title={spot ? 'Спот VeltriX' : 'Фьючерсы VeltriX'}
        statusLabel={exchangeStatusLabel(status, market)}
        description={spot && access === 'maintenance'
          ? 'Новые тестовые заявки приостановлены. Вы можете посмотреть рынок, проверить баланс и отменить открытые заявки.'
          : spot
            ? 'Спотовые сделки и стакан собственного рынка VeltriX.'
            : 'Контракты и управление фьючерсными позициями VeltriX.'}
      />
      {status.state === 'unconfirmed' ? <StatusRetry onPress={retry} /> : null}
      {!spot && status.state === 'ready' && status.availability.futuresInstrumentsAvailable &&
        api.sandboxOrderEntryEnabled ? <FuturesRules /> : null}
      {spot && access !== 'closed' ? (
        <>
          <IndependentSpotMarket allowPlacement={access === 'trading'} selectedSymbol={selectedSymbol} onSelectMarket={setSelectedSymbol} onRefresh={retry} onCommitted={refreshAccount} onHistoryChanged={refreshAccount} />
          <IndependentSpotAccount refreshVersion={accountVersion} />
        </>
      ) : null}
      <View style={styles.actions}>
        <Button label="Обзор рынка" variant="secondary" onPress={onMarket} />
        {spot || onFuturesDemo === undefined
          ? <Button label="Открыть спот DEMO" onPress={onDemo} />
          : <Button label="Открыть фьючерсы DEMO" onPress={onFuturesDemo} />}
      </View>
      <ReferencePrices onOpenCoin={onOpenCoin} />
    </ScrollView>
  );
}

function FuturesRules() {
  const [attempt, setAttempt] = useState(0);
  const [rules, setRules] = useState<Awaited<ReturnType<typeof api.sandboxFuturesInstrument>> | 'error' | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setRules(null);
    void api.sandboxFuturesInstrument(controller.signal).then(
      result => { if (!controller.signal.aborted) setRules(result); },
      () => { if (!controller.signal.aborted) setRules('error'); },
    );
    return () => controller.abort();
  }, [attempt]);
  if (!rules) return <LoadingState message="Загружаем параметры контракта…" />;
  if (rules === 'error') return <Button label="Повторить загрузку параметров контракта" onPress={() => setAttempt(n => n + 1)} />;
  return (
    <Card style={styles.reference}>
      <SectionLabel>Тестовый контракт · только просмотр</SectionLabel>
      <Text style={[typography.title, styles.text]}>{rules.symbol}</Text>
      <ListRow title="Шаг цены" subtitle={rules.tickSize + ' USDT'} />
      <ListRow title="Размер лота" subtitle={rules.lotSize + ' ' + rules.symbol.slice(0, -9)} />
      <ListRow title="Диапазон цены" subtitle={rules.minPrice + ' – ' + rules.maxPrice + ' USDT'} />
      <ListRow title="Плечо" subtitle={rules.leverage + '×'} />
      <ListRow title="Комиссия" subtitle={rules.feePercent + '%'} />
    </Card>
  );
}

function ReferencePrices({ onOpenCoin }: { onOpenCoin: (id: string) => void }) {
  const market = useMarketData();
  const freshness = useSyncExternalStore(subscribeMarketDataFreshness, getMarketDataFreshness);
  const cached = freshness.stale || market.error !== null;
  const timestamp = freshness.stale
    ? freshness.dataTime === null ? null : new Date(freshness.dataTime)
    : market.updatedAt;
  const quotes = market.coins.slice(0, 4);
  return (
    <Card style={styles.reference}>
      <SectionLabel>Справочные цены</SectionLabel>
      <Text style={[typography.caption, styles.muted]}>
        CoinGecko · USD{cached && quotes.length > 0 ? ' · сохранённые данные' : ''}
        {timestamp !== null && quotes.length > 0 ? ` · ${formatTime(timestamp)}` : ''}
      </Text>
      {market.status === 'loading' ? <LoadingState message="Загружаем обзор рынка…" /> : null}
      {market.status === 'error' ? (
        <Button label="Обновить справочные цены" variant="secondary" onPress={market.reload} />
      ) : null}
      {market.status === 'ready' && quotes.length === 0 ? (
        <Text style={[typography.body, styles.muted]}>Котировок пока нет.</Text>
      ) : null}
      {quotes.map((coin) => (
        <ListRow key={coin.id} title={coin.name} subtitle={coin.symbol} onPress={() => onOpenCoin(coin.id)} right={
          <View style={styles.quote}>
            <Text style={[typography.bodyStrong, styles.text]}>{formatPrice(coin.priceUsd)}</Text>
            <Text style={[typography.caption, styles.muted]}>{formatPercent(coin.change24hPercent)} · 24 ч</Text>
          </View>
        } />
      ))}
    </Card>
  );
}

const ASSET_CAPABILITIES = [
  { key: 'funding', title: 'Основной счёт', icon: 'account-balance-wallet' },
  { key: 'spot', title: 'Спотовый счёт', icon: 'candlestick-chart' },
  { key: 'futures', title: 'Фьючерсный счёт', icon: 'show-chart' },
  { key: 'deposits', title: 'Пополнения', icon: 'south-west' },
  { key: 'withdrawals', title: 'Выводы', icon: 'north-east' },
  { key: 'transfers', title: 'Внутренние переводы', icon: 'swap-horiz' },
] as const;

export function WalletAvailability({ onDemo, onSandboxSpot }: { onDemo: () => void; onSandboxSpot: () => void }) {
  const { status, retry } = useExchangeAvailability();
  const sandboxSpotAvailable = status.state === 'ready' && getSpotAccess(status.availability.spot) !== 'closed';
  return (
    <ScrollView contentContainerStyle={[styles.content, readable]}>
      <AvailabilityCard icon="account-balance-wallet" title="Активы VeltriX" description="Счета и операции с активами." />
      <Card>
        {ASSET_CAPABILITIES.map(({ key, title, icon }) => (
          <ListRow key={key} icon={icon} title={title} subtitle={exchangeStatusLabel(status, key)} />
        ))}
      </Card>
      {status.state === 'unconfirmed' ? <StatusRetry onPress={retry} /> : null}
      {sandboxSpotAvailable ? <Button label="Открыть тестовый спотовый счёт" onPress={onSandboxSpot} /> : null}
      <Button label="Открыть демо-портфель" variant="secondary" onPress={onDemo} />
    </ScrollView>
  );
}

export function OwnMarketOverview({ onSelect }: { onSelect: (market: 'spot' | 'futures') => void }) {
  const { status, retry } = useExchangeAvailability();
  return (
    <ScrollView testID="own-markets" contentContainerStyle={[styles.content, readable]}>
      <SectionLabel>Собственные рынки VeltriX</SectionLabel>
      <Card>
        <ListRow icon="candlestick-chart" title="Спот" subtitle={exchangeStatusLabel(status, 'spot')} onPress={() => onSelect('spot')} />
        <ListRow icon="show-chart" title="Фьючерсы" subtitle={exchangeStatusLabel(status, 'futures')} onPress={() => onSelect('futures')} />
        <ListRow icon="percent" title="Маржа" subtitle="Недоступно" />
        <ListRow icon="timeline" title="Опционы" subtitle="Недоступно" />
      </Card>
      {status.state === 'unconfirmed' ? <StatusRetry onPress={retry} /> : null}
    </ScrollView>
  );
}

function StatusRetry({ onPress }: { onPress: () => void }) {
  return <Button label="Повторить проверку статуса" variant="secondary" onPress={onPress} />;
}

function AvailabilityCard({ icon, title, description, statusLabel }: { icon: Icon; title: string; description: string; statusLabel?: string }) {
  return (
    <Card style={styles.card}>
      <View style={styles.top}>
        <View style={styles.icon}><MaterialIcons name={icon} size={25} color={colors.accent} /></View>
        {statusLabel ? <View accessibilityLiveRegion="polite"><Pill label={statusLabel} tone="warning" /></View> : null}
      </View>
      <Text accessibilityRole="header" style={[typography.title, styles.text]}>{title}</Text>
      <Text style={[typography.body, styles.muted]}>{description}</Text>
    </Card>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxl, gap: spacing.md },
  terminalWidth: { maxWidth: TERMINAL_WIDTH },
  actions: { gap: spacing.sm },
  card: { gap: spacing.md, padding: spacing.xl },
  top: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm },
  icon: { padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.accentSoft },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  reference: { gap: spacing.sm },
  quote: { alignItems: 'flex-end', flexShrink: 1 },
});
