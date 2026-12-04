import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ApiError, describeError } from '../api/client';
import type { FuturesLimits, FuturesPosition, FuturesPreview, FuturesSide, TradingPairView } from '../api/contracts';
import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { Button, DemoBadge, EmptyState, ErrorState, LoadingState } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { formatDateTime, formatDecimal, formatSigned, formatUsdt } from '../trading/format';
import { useRemote } from '../trading/hooks';
import { Banner, BlackSheet, Card, Chip, MetricPill, KeyValue, FeatureCard, Pill, SectionLabel, Segmented, Tabs, TextField } from '../ui/kit';
import { readable, useLayout } from '../ui/layout';
import { PositionSheet } from './PositionSheet';
import { type HistoryReason, type HistorySide, filterHistory, isMarketDataError, leverageMaxFor, liquidationDistancePercent, pricesStale, reasonOf, reconcilePositions, roePercent, shareOf, sumDecimal } from './futuresMath';
import { LEVERAGE_PRESETS, CLOSE_REASON_LABEL, RISK_NOTE, SIDE_LABEL, STATUS_LABEL, closeSummary, futuresEnabled, mergePage, newRequestId, openFormIssue, protectionIssue, sanitizeAmount } from './futuresModel';
import { LeverageControl, LevelField, PnlLine, PositionFacts, RiskGauge, SideSwitch, toneOf } from './futuresParts';

/**
 * Симулятор фьючерсов (DEMO). Только виртуальные средства демо-счёта: маржа берётся из свободного
 * баланса и возвращается на него. Все расчёты (маржа, комиссия, цена ликвидации, PnL) делает сервер
 * по живой котировке VeltriX; экран только показывает строки, считает подсказки (ROE, расстояние до ликвидации)
 * на точных десятичных и отправляет запросы.
 */
type View_ = 'open' | 'positions' | 'history';

const baseOf = (symbol: string) => symbol.replace(/USDT$/, '');
const POLL_MS = 3_000;

function Balance({ available }: { available: string | null }) {
  return (
    <View style={styles.sticky} testID="futures-demo-strip">
      <View style={styles.rowBetween} accessible accessibilityLabel={`Свободные виртуальные средства: ${available ?? 'нет данных'} USDT`}>
        <DemoBadge label="ДЕМО — виртуальные средства" />
        <Text style={[typography.caption, styles.muted]}>Свободно: {available === null ? '—' : formatUsdt(available)}</Text>
      </View>
    </View>
  );
}

function OpenForm({ limits, pairs, available, onOpened }: { limits: FuturesLimits; pairs: readonly TradingPairView[]; available: string | null; onOpened: (message: string) => void }) {
  const [symbol, setSymbol] = useState(pairs[0]?.symbol ?? '');
  const [side, setSide] = useState<FuturesSide>('LONG');
  const [wanted, setWanted] = useState(5);
  const [margin, setMargin] = useState('');
  const [stopLoss, setStopLoss] = useState('');
  const [takeProfit, setTakeProfit] = useState('');
  const [preview, setPreview] = useState<FuturesPreview | null>(null);
  const [previewError, setPreviewError] = useState<{ message: string; stale: boolean; offline: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  const pair = pairs.find((p) => p.symbol === symbol);
  const maxLeverage = leverageMaxFor(limits, symbol);
  const leverage = Math.max(limits.minLeverage, Math.min(wanted, maxLeverage));
  const issue = openFormIssue({ margin, leverage, available, maxLeverage });
  // Local sanity check (the entry price stands in for the close price, which the preview does not carry) against the last preview (entry side price and liquidation price); the server decides.
  const levelIssue = protectionIssue({ side, stopLoss, takeProfit, mark: preview === null ? null : preview.entryPrice, liquidation: preview === null ? null : preview.liquidationPrice });
  const ready = symbol !== '' && margin !== '' && issue === null && levelIssue === null;
  const stale = previewError?.stale === true;

  // The preview is the server's own calculation of the same request (debounced).
  useEffect(() => {
    key.current = null; // the parameters changed: a new action gets a new request key
    if (!ready) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      api
        .futuresPreview({ symbol, side, leverage, margin, ...(stopLoss !== '' ? { stopLoss } : {}), ...(takeProfit !== '' ? { takeProfit } : {}) })
        .then((p) => {
          if (live) {
            setPreview(p);
            setPreviewError(null);
          }
        })
        .catch((e: unknown) => {
          if (live) {
            setPreview(null);
            setPreviewError({ message: describeError(e), stale: isMarketDataError(e), offline: e instanceof ApiError && e.isOffline });
          }
        });
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ready, symbol, side, leverage, margin, stopLoss, takeProfit]);

  const submit = async () => {
    if (!ready || busy || stale) return;
    setBusy(true);
    setError(null);
    key.current ??= newRequestId('open');
    try {
      const out = await api.futuresOpen({ clientRequestId: key.current, symbol, side, leverage, margin, ...(stopLoss !== '' ? { stopLoss } : {}), ...(takeProfit !== '' ? { takeProfit } : {}) });
      key.current = null;
      setMargin('');
      setStopLoss('');
      setTakeProfit('');
      setPreview(null);
      onOpened(`${SIDE_LABEL[out.position.side]} ${out.position.symbol} открыт: ${out.position.leverage}x, маржа ${formatUsdt(out.position.margin, 4)}.`);
    } catch (e) {
      // A lost connection keeps the key: pressing again repeats the SAME request and can not open twice.
      if (!(e instanceof ApiError) || !e.isOffline) key.current = null;
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = ready && !stale && !busy && !(preview !== null && !preview.enoughFunds);
  const distance = preview === null ? null : liquidationDistancePercent(side, preview.entryPrice, preview.liquidationPrice);
  const levelCommon = { side, entry: preview?.entryPrice ?? null, quantity: preview?.quantity ?? null, leverage, tick: pair?.tickSize ?? null } as const;
  return (
    <BlackSheet style={styles.gap}>
      <SectionLabel>Новая позиция</SectionLabel>
      <Segmented options={pairs.map((p) => ({ value: p.symbol, label: `${p.baseAsset}/${p.quoteAsset}` }))} value={symbol} onChange={setSymbol} accessibilityLabel="Пара" />
      <SideSwitch value={side} onChange={setSide} />
      <LeverageControl value={leverage} min={limits.minLeverage} max={maxLeverage} presets={LEVERAGE_PRESETS.filter((l) => l <= maxLeverage)} onChange={setWanted} />
      <TextField label={`Маржа, ${limits.quoteAsset}`} value={margin} onChangeText={(t) => setMargin(sanitizeAmount(t, 2))} keyboardType="decimal-pad" placeholder="Например, 100" error={issue !== null && issue.field !== 'leverage' ? issue.message : null} hint="Сумма из свободных виртуальных средств (изолированная маржа); размер позиции = маржа × плечо" />
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Доля свободных средств">
        {[10, 25, 50].map((pct) => {
          const value = shareOf(available, pct);
          return value === null || value === '0' ? null : <Chip key={pct} label={`${pct}%`} selected={margin === value} onPress={() => setMargin(value)} accessibilityLabel={`Маржа ${pct} процентов свободных средств`} />;
        })}
      </View>
      <LevelField kind="stopLoss" price={stopLoss} onPrice={setStopLoss} error={levelIssue?.field === 'stopLoss' ? levelIssue.message : null} {...levelCommon} />
      <LevelField kind="takeProfit" price={takeProfit} onPrice={setTakeProfit} error={levelIssue?.field === 'takeProfit' ? levelIssue.message : null} {...levelCommon} />
      <Text style={[typography.caption, styles.muted]}>Позиция закроется автоматически по цене закрытия, когда цена дойдёт до уровня. Стоп-лосс должен срабатывать раньше ликвидации.</Text>
      {preview !== null ? (
        <View style={styles.preview} accessibilityLiveRegion="polite" testID="futures-preview">
          <KeyValue label="Цена входа" value={formatUsdt(preview.entryPrice)} />
          <KeyValue label="Размер" value={`${formatDecimal(preview.quantity, 8)} ${baseOf(preview.symbol)}`} />
          <KeyValue label="Объём позиции" value={formatUsdt(preview.notional)} />
          <KeyValue label="Маржа" value={formatUsdt(preview.initialMargin, 4)} />
          <KeyValue label="Комиссия открытия" value={formatUsdt(preview.fee, 4)} />
          <KeyValue label="Цена ликвидации" value={`${formatUsdt(preview.liquidationPrice)}${distance === null ? '' : ` (${formatDecimal(distance, 2)} % от входа)`}`} tone="negative" />
          {preview.stopLossPnl !== null ? <KeyValue label="Результат на стоп-лоссе" value={`${formatSigned(preview.stopLossPnl, 4)} USDT`} tone={preview.stopLossPnl.startsWith('-') ? 'negative' : 'default'} /> : null}
          {preview.takeProfitPnl !== null ? <KeyValue label="Результат на тейк-профите" value={`${formatSigned(preview.takeProfitPnl, 4)} USDT`} tone={preview.takeProfitPnl.startsWith('-') ? 'default' : 'positive'} /> : null}
          <KeyValue label="Нужно свободных средств" value={formatUsdt(preview.required, 4)} tone={preview.enoughFunds ? 'default' : 'negative'} />
          {!preview.enoughFunds ? <Text style={[typography.caption, { color: colors.negative }]}>Недостаточно свободных виртуальных средств.</Text> : null}
        </View>
      ) : previewError !== null ? (
        stale ? (
          <Banner tone="warning" title="Нет свежей цены — открытие приостановлено" message="Котировка устарела или недоступна, поэтому позицию открыть нельзя. Расчёт появится, когда цена обновится." />
        ) : (
          <Banner tone="warning" title={previewError.offline ? 'Нет связи с сервером' : 'Расчёт недоступен'} message={previewError.message} />
        )
      ) : (
        <Text style={[typography.caption, styles.muted]}>Укажите маржу — здесь появятся размер позиции, комиссия и цена ликвидации.</Text>
      )}
      {error !== null ? <Banner tone="error" title="Позиция не открыта" message={error} /> : null}
      <Pressable
        testID="futures-open-submit"
        accessibilityRole="button"
        accessibilityLabel={side === 'LONG' ? 'Открыть лонг (демо)' : 'Открыть шорт (демо)'}
        accessibilityState={{ disabled: !canSubmit, busy }}
        disabled={!canSubmit}
        onPress={() => void submit()}
        style={({ pressed }) => [styles.openBtn, side === 'LONG' ? styles.openLong : styles.openShort, pressed && styles.pressed, !canSubmit && styles.dimmed]}
      >
        <Text style={[typography.bodyStrong, { color: side === 'LONG' ? colors.sheet : colors.negative }]}>{busy ? '…' : side === 'LONG' ? 'Открыть лонг (демо)' : 'Открыть шорт (демо)'}</Text>
      </Pressable>
      <Text style={[typography.caption, styles.muted]}>{RISK_NOTE}</Text>
    </BlackSheet>
  );
}

/** One open position. Memoised: a poll that changed nothing about THIS position does not touch it. */
const PositionCard = memo(function PositionCard({ position, onOpen, onClosed }: { position: FuturesPosition; onOpen: (id: string) => void; onClosed: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  const base = baseOf(position.symbol);
  const distance = liquidationDistancePercent(position.side, position.markPrice, position.liquidationPrice);
  const roe = roePercent(position.unrealizedPnl, position.margin);
  const close = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    key.current ??= newRequestId('close');
    try {
      const out = await api.futuresClose(position.positionId, { clientRequestId: key.current });
      key.current = null;
      onClosed(closeSummary(out, base));
    } catch (e) {
      if (!(e instanceof ApiError) || !e.isOffline) key.current = null;
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card style={styles.gap}>
      <View style={styles.rowBetween}>
        <View style={styles.row}>
          <Pill label={SIDE_LABEL[position.side]} tone={position.side === 'LONG' ? 'positive' : 'negative'} />
          <Text style={[typography.bodyStrong, styles.text]}>{base}/USDT · {position.leverage}x</Text>
        </View>
        <Text style={[typography.caption, styles.muted]}>Маржа {formatUsdt(position.margin, 2)}</Text>
      </View>
      <PnlLine pnl={position.unrealizedPnl} roe={roe} />
      <RiskGauge ratio={position.marginRatioPercent} side={position.side} distance={distance} />
      <PositionFacts position={position} base={base} distance={distance} />
      {position.stopLoss !== null || position.takeProfit !== null ? (
        <Text style={[typography.caption, styles.muted]}>
          {position.stopLoss !== null ? `Стоп-лосс ${formatUsdt(position.stopLoss)}` : ''}
          {position.stopLoss !== null && position.takeProfit !== null ? ' · ' : ''}
          {position.takeProfit !== null ? `Тейк-профит ${formatUsdt(position.takeProfit)}` : ''}
        </Text>
      ) : null}
      {error !== null ? <Banner tone="error" title="Не закрыто" message={error} /> : null}
      <View style={styles.row}>
        <View style={styles.flex}>
          <Button testID={`futures-details-${position.positionId}`} label="Детали, уровни, частичное закрытие" onPress={() => onOpen(position.positionId)} variant="secondary" accessibilityLabel={`Детали позиции ${base}`} />
        </View>
      </View>
      <Button testID={`futures-close-${position.positionId}`} label="Закрыть позицию" variant="secondary" onPress={() => void close()} loading={busy} />
    </Card>
  );
});

/** Lime hero: the combined result of the open positions (only with live prices for all of them), margin held. */
const PositionsHero = memo(function PositionsHero({ list }: { list: readonly FuturesPosition[] }) {
  const live = list.every((p) => p.unrealizedPnl !== null);
  const pnl = live ? sumDecimal(list.map((p) => p.unrealizedPnl ?? '0')) : null;
  const margin = sumDecimal(list.map((p) => p.margin));
  const roe = pnl === null ? null : roePercent(pnl, margin);
  return (
    <FeatureCard>
      <Text style={[typography.bodyStrong, styles.ink]}>Результат по открытым позициям · USDT</Text>
      <Text testID="futures-hero-pnl" style={[styles.hero, numeric]} numberOfLines={1} adjustsFontSizeToFit>{pnl === null ? '—' : formatSigned(pnl, 2)}</Text>
      <View style={styles.row}>
        {roe !== null ? <MetricPill label={`ROE ${formatSigned(roe, 2)} %`} /> : <MetricPill label="Нет живой цены" />}
        <MetricPill label={`Позиций: ${list.length}`} />
        <MetricPill label={`В марже ${formatUsdt(margin, 2)}`} />
      </View>
    </FeatureCard>
  );
});

/** Own polling and own state: the live numbers refresh here and the rest of the screen is not re-rendered. */
function PositionsView({ pairs, refreshKey, onClosed, onCount }: { pairs: readonly TradingPairView[]; refreshKey: number; onClosed: (message: string) => void; onCount: (count: number) => void }) {
  const [list, setList] = useState<FuturesPosition[] | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [lastOk, setLastOk] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const next = await api.futuresPositions();
      setList((prev) => {
        const merged = reconcilePositions(prev, next);
        return prev !== null && merged.length === prev.length && merged.every((x, i) => x === prev[i]) ? prev : merged;
      });
      setError((e) => (e === null ? e : null));
      setLastOk(Date.now());
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError('BAD_RESPONSE', describeError(e), 0));
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load, refreshKey]);
  const count = list?.length ?? null;
  useEffect(() => {
    if (count !== null) onCount(count);
  }, [count, onCount]);
  const open = useCallback((id: string) => setSelected(id), []);
  const closed = useCallback((message: string) => {
    setSelected(null);
    onClosed(message);
    void load();
  }, [onClosed, load]);
  const changed = useCallback((message: string) => {
    setNotice(message);
    void load();
  }, [load]);
  const chosen = list?.find((p) => p.positionId === selected) ?? null;
  if (list === null) {
    return error === null ? <LoadingState message="Загружаем позиции…" /> : <ErrorState title="Позиции недоступны" message={describeError(error)} onRetry={() => void load()} />;
  }
  return (
    <View style={styles.gap}>
      {error !== null ? (
        <Banner tone="warning" title={error.isOffline ? 'Нет связи с сервером' : 'Данные не обновляются'} message={`Показаны последние полученные данные${lastOk === null ? '' : ` (от ${formatDateTime(lastOk)})`}; цены и результат могут быть устаревшими.`} />
      ) : null}
      {error === null && pricesStale(list) ? <Banner tone="warning" title="Нет свежей цены" message="Результат и риск не обновляются, пока котировка недоступна. Открытие новых позиций приостановлено; закрыть позицию можно, когда цена вернётся." /> : null}
      {notice !== null ? <Banner tone="info" title={notice} /> : null}
      {list.length > 0 ? <PositionsHero list={list} /> : null}
      {list.length === 0 ? (
        <EmptyState title="Открытых позиций нет" message="Откройте демо-позицию: маржа возьмётся из виртуальных средств и вернётся при закрытии." />
      ) : (
        list.map((p) => <PositionCard key={p.positionId} position={p} onOpen={open} onClosed={closed} />)
      )}
      {chosen !== null ? <PositionSheet position={chosen} pair={pairs.find((x) => x.symbol === chosen.symbol)} onDismiss={() => setSelected(null)} onClosed={closed} onChanged={changed} /> : null}
    </View>
  );
}

const REASON_FILTERS: readonly { value: HistoryReason; label: string }[] = [
  { value: 'ALL', label: 'Все' },
  { value: 'USER', label: 'Закрыта' },
  { value: 'LIQUIDATION', label: 'Ликвидация' },
  { value: 'STOP_LOSS', label: 'Стоп-лосс' },
  { value: 'TAKE_PROFIT', label: 'Тейк-профит' },
];
const SIDE_FILTERS: readonly { value: HistorySide; label: string }[] = [
  { value: 'ALL', label: 'Лонг и шорт' },
  { value: 'LONG', label: 'Только лонг' },
  { value: 'SHORT', label: 'Только шорт' },
];

const HistoryCard = memo(function HistoryCard({ position }: { position: FuturesPosition }) {
  const base = baseOf(position.symbol);
  const reason = reasonOf(position);
  const roe = roePercent(position.realizedPnl, position.initialMargin);
  return (
    <Card style={styles.gapSm}>
      <View style={styles.rowBetween}>
        <View style={styles.row}>
          <Pill label={SIDE_LABEL[position.side]} tone={position.side === 'LONG' ? 'positive' : 'negative'} />
          <Text style={[typography.bodyStrong, styles.text]}>{base}/USDT · {position.leverage}x</Text>
        </View>
        <Pill label={reason === 'STOP_LOSS' ? 'Стоп-лосс' : reason === 'TAKE_PROFIT' ? 'Тейк-профит' : STATUS_LABEL[position.status]} tone={position.status === 'LIQUIDATED' || reason === 'STOP_LOSS' ? 'negative' : reason === 'TAKE_PROFIT' ? 'positive' : 'neutral'} />
      </View>
      <View style={styles.rowBetween}>
        <Text style={[typography.caption, styles.muted]}>Реализованный результат</Text>
        <View style={styles.pnlRight}>
          <Text style={[typography.bodyStrong, numeric, { color: toneOf(position.realizedPnl) }]}>{formatSigned(position.realizedPnl, 4)} USDT</Text>
          {roe !== null ? <Text style={[typography.caption, numeric, { color: toneOf(roe) }]}>ROE {formatSigned(roe, 2)} %</Text> : null}
        </View>
      </View>
      <Text style={[typography.caption, styles.muted]}>
        Вход {formatUsdt(position.entryPrice)} · выход {position.closePrice === null ? '—' : formatUsdt(position.closePrice)} · комиссии {formatUsdt(position.fees, 4)}
      </Text>
      <Text style={[typography.caption, styles.muted]}>
        {formatDateTime(position.openedAt)} → {formatDateTime(position.closedAt)} · {CLOSE_REASON_LABEL[reason]}
      </Text>
      {position.stopLoss !== null || position.takeProfit !== null ? (
        <Text style={[typography.caption, styles.muted]}>
          {position.stopLoss !== null ? `Стоп-лосс ${formatUsdt(position.stopLoss)}` : ''}
          {position.stopLoss !== null && position.takeProfit !== null ? ' · ' : ''}
          {position.takeProfit !== null ? `Тейк-профит ${formatUsdt(position.takeProfit)}` : ''}
        </Text>
      ) : null}
    </Card>
  );
});

function History() {
  const [items, setItems] = useState<FuturesPosition[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'more' | 'error'>('loading');
  const [error, setError] = useState<ApiError | null>(null);
  const [reason, setReason] = useState<HistoryReason>('ALL');
  const [side, setSide] = useState<HistorySide>('ALL');
  const load = useCallback(async (before: string | null) => {
    setState(before === null ? 'loading' : 'more');
    try {
      const page = await api.futuresHistory({ limit: 20, cursor: before });
      setItems((current) => (before === null ? page.items : mergePage(current, page.items)));
      setCursor(page.nextCursor);
      setError(null);
      setState('ready');
    } catch (e) {
      setError(e instanceof ApiError ? e : null);
      setState('error');
    }
  }, []);
  useEffect(() => {
    void load(null);
  }, [load]);
  const shown = useMemo(() => filterHistory(items, { reason, side }), [items, reason, side]);
  const total = useMemo(() => sumDecimal(shown.map((p) => p.realizedPnl)), [shown]);
  if (state === 'loading') return <LoadingState message="Загружаем историю…" />;
  if (state === 'error' && items.length === 0) return <ErrorState title={error?.isOffline ? 'Нет связи с сервером' : 'История недоступна'} message={error === null ? undefined : describeError(error)} onRetry={() => void load(null)} />;
  if (items.length === 0) return <EmptyState title="История пуста" message="Здесь появятся закрытые и ликвидированные демо-позиции." />;
  return (
    <View style={styles.gap}>
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Причина закрытия">
        {REASON_FILTERS.map((f) => (
          <Chip key={f.value} label={f.label} selected={reason === f.value} onPress={() => setReason(f.value)} accessibilityLabel={`Фильтр: ${f.label}${reason === f.value ? ', выбрано' : ''}`} />
        ))}
      </View>
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Направление в истории">
        {SIDE_FILTERS.map((f) => (
          <Chip key={f.value} label={f.label} selected={side === f.value} onPress={() => setSide(f.value)} accessibilityLabel={`Фильтр направления: ${f.label}${side === f.value ? ', выбрано' : ''}`} />
        ))}
      </View>
      {shown.length === 0 ? (
        <EmptyState title="Ничего не найдено" message="Под выбранные фильтры позиций нет среди загруженных." />
      ) : (
        <>
          <Text testID="futures-history-total" style={[typography.caption, styles.muted]}>Показано {shown.length} · итог по списку: {formatSigned(total, 4)} USDT (демо)</Text>
          {shown.map((p) => (
            <HistoryCard key={p.positionId} position={p} />
          ))}
        </>
      )}
      {state === 'error' ? <Banner tone="error" title="Не удалось загрузить ещё" message={describeError(error)} /> : null}
      {cursor !== null ? <Button label="Показать ещё" variant="secondary" onPress={() => void load(cursor)} loading={state === 'more'} /> : null}
    </View>
  );
}

export function FuturesScreen() {
  const { config } = useAuth();
  const { desktop } = useLayout();
  const [view, setView] = useState<View_>('open');
  const [notice, setNotice] = useState<string | null>(null);
  const [historyKey, setHistoryKey] = useState(0);
  const [refreshKey, setRefreshKey] = useState(0);
  const [liveCount, setLiveCount] = useState<number | null>(null);
  const limits = useRemote(() => api.futuresLimits(), []);
  const positions = useRemote(() => api.futuresPositions(), []);
  const account = useRemote(() => api.account(), []);
  const pairs = useMemo(() => config?.pairs ?? [], [config?.pairs]);
  const available = useMemo(() => account.data?.balances.find((b) => b.asset === (config?.quoteAsset ?? 'USDT'))?.free ?? null, [account.data, config?.quoteAsset]);
  const reloadAccount = account.reload;

  const onClosed = useCallback((message: string) => {
    setNotice(message);
    void reloadAccount();
    setRefreshKey((k) => k + 1);
    setHistoryKey((k) => k + 1);
  }, [reloadAccount]);
  const onCount = useCallback((n: number) => setLiveCount(n), []);

  if (limits.data === null && limits.loading) return <LoadingState message="Загружаем симулятор…" rows={4} />;
  if (limits.data === null) {
    const offline = limits.error?.isOffline === true;
    return <ErrorState title={offline ? 'Нет связи с сервером' : 'Симулятор недоступен'} message={limits.error === null ? undefined : describeError(limits.error)} onRetry={() => void limits.reload()} />;
  }
  const lim = limits.data;
  const flagOn = futuresEnabled(config?.features);
  const count = liveCount ?? positions.data?.length ?? null;
  if (!flagOn && count === 0) return <EmptyState title="Раздел отключён" message="Симулятор фьючерсов сейчас выключен администратором." />;

  const closeOnly = !flagOn;
  const form = closeOnly ? (
    <Banner tone="warning" title="Только закрытие" message="Открытие новых позиций выключено администратором. Открытые позиции можно закрыть." />
  ) : (
    <OpenForm limits={lim} pairs={pairs} available={available} onOpened={(m) => { setNotice(m); setRefreshKey((k) => k + 1); void reloadAccount(); void positions.reload(); setHistoryKey((k) => k + 1); if (!desktop) setView('positions'); }} />
  );
  const open = <PositionsView pairs={pairs} refreshKey={refreshKey} onClosed={onClosed} onCount={onCount} />;

  return (
    <View style={styles.flex}>
      <Balance available={available} />
      <ScrollView contentContainerStyle={[styles.content, readable, desktop && styles.contentWide]} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
        {notice !== null ? <Banner tone="info" title={notice} /> : null}
        {desktop ? (
          <View style={styles.columns}>
            <View style={styles.colForm}>{form}</View>
            <View style={styles.colList}>
              <Tabs<'positions' | 'history'> accessibilityLabel="Позиции" value={view === 'history' ? 'history' : 'positions'} onChange={setView} options={[{ value: 'positions', label: 'Позиции', count: count ?? 0 }, { value: 'history', label: 'История' }]} />
              {view === 'history' ? <History key={historyKey} /> : open}
            </View>
          </View>
        ) : (
          <>
            <Segmented<View_> accessibilityLabel="Разделы симулятора" value={view} onChange={setView} options={[{ value: 'open', label: 'Открыть' }, { value: 'positions', label: count === null || count === 0 ? 'Позиции' : `Позиции · ${count}` }, { value: 'history', label: 'История' }]} />
            {view === 'open' ? form : view === 'positions' ? open : <History key={historyKey} />}
          </>
        )}
        <Text style={[typography.caption, styles.muted]}>
          Комиссия {formatDecimal(lim.feePercent, 4)} % от объёма при открытии и закрытии. Плечо 1–{lim.maxLeverage}x (для отдельных пар ниже), изолированная маржа; ликвидация — при падении запаса до {formatDecimal(lim.maintenanceMarginPercent, 2)} % от объёма. Не более {lim.maxOpenPositions} открытых позиций.
        </Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  sticky: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface },
  pnlRight: { alignItems: 'flex-end' },
  ink: { color: colors.textPrimary },
  hero: { color: colors.textPrimary, fontSize: 46, lineHeight: 52, fontWeight: '700', letterSpacing: -1.6 },
  openBtn: { minHeight: 52, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceElevated, borderWidth: 1 },
  openLong: { borderColor: 'rgba(210, 245, 160, 0.45)' },
  openShort: { borderColor: 'rgba(255, 95, 87, 0.45)' },
  pressed: { transform: [{ scale: 0.97 }] },
  dimmed: { opacity: 0.4 },
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl, gap: spacing.md },
  contentWide: { maxWidth: 1200 },
  columns: { flexDirection: 'row', gap: spacing.lg, alignItems: 'flex-start' },
  colForm: { flex: 5, minWidth: 0 },
  colList: { flex: 7, minWidth: 0, gap: spacing.md },
  gap: { gap: spacing.md },
  half: { flex: 1, minWidth: 140 },
  gapSm: { gap: spacing.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, flexWrap: 'wrap' },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  preview: { gap: spacing.xs, backgroundColor: colors.surfaceSunken, borderRadius: radius.md, padding: spacing.md },
  bar: { height: 6, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh, overflow: 'hidden' },
  barFill: { height: 6, borderRadius: radius.pill },
});
