import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ApiError, describeError } from '../api/client';
import type { FuturesLimits, FuturesPosition, FuturesPreview, FuturesSide, TradingPairView } from '../api/contracts';
import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { Button, DemoBadge, EmptyState, ErrorState, LoadingState } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { formatDateTime, formatDecimal, formatSigned, formatUsdt, signOf } from '../trading/format';
import { useRemote } from '../trading/hooks';
import { Banner, Card, Chip, KeyValue, Pill, SectionLabel, Segmented, Tabs, TextField } from '../ui/kit';
import { readable, useLayout } from '../ui/layout';
import { CLOSE_PERCENTS, CLOSE_REASON_LABEL, LEVERAGE_PRESETS, RISK_LABEL, RISK_NOTE, SIDE_LABEL, STATUS_LABEL, closeSummary, futuresEnabled, levelEstimate, mergePage, newRequestId, openFormIssue, parseLeverage, protectionIssue, quantityForPercent, riskBarPercent, sanitizeAmount } from './futuresModel';

/**
 * Симулятор фьючерсов (DEMO). Только виртуальные средства демо-счёта: маржа берётся из свободного
 * баланса и возвращается на него. Все расчёты (маржа, комиссия, цена ликвидации, PnL) делает сервер
 * по живой котировке VeltriX; экран только показывает строки и отправляет запросы.
 */
type View_ = 'open' | 'positions' | 'history';

const tone = (value: string | null) => (signOf(value) > 0 ? colors.positive : signOf(value) < 0 ? colors.negative : colors.textPrimary);
const riskColor = (risk: FuturesPosition['risk']) => (risk === 'HIGH' ? colors.negative : risk === 'MEDIUM' ? colors.warning : colors.positive);
const baseOf = (symbol: string) => symbol.replace(/USDT$/, '');

function Balance({ available }: { available: string | null }) {
  return (
    <View style={styles.rowBetween} accessible accessibilityLabel={`Свободные виртуальные средства: ${available ?? 'нет данных'} USDT`}>
      <DemoBadge label="ДЕМО — виртуальные средства" />
      <Text style={[typography.caption, styles.muted]}>Свободно: {available === null ? '—' : formatUsdt(available)}</Text>
    </View>
  );
}

function OpenForm({ limits, pairs, available, onOpened }: { limits: FuturesLimits; pairs: readonly TradingPairView[]; available: string | null; onOpened: (message: string) => void }) {
  const [symbol, setSymbol] = useState(pairs[0]?.symbol ?? '');
  const [side, setSide] = useState<FuturesSide>('LONG');
  const [leverageText, setLeverageText] = useState('5');
  const [margin, setMargin] = useState('');
  const [stopLoss, setStopLoss] = useState('');
  const [takeProfit, setTakeProfit] = useState('');
  const [preview, setPreview] = useState<FuturesPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  const leverage = parseLeverage(leverageText, limits.maxLeverage);
  const issue = openFormIssue({ margin, leverage, available, maxLeverage: limits.maxLeverage });
  // Local sanity check (the entry price stands in for the close price, which the preview does not carry) against the last preview (entry side price and liquidation price); the server decides.
  const levelIssue = protectionIssue({ side, stopLoss, takeProfit, mark: preview === null ? null : preview.entryPrice, liquidation: preview === null ? null : preview.liquidationPrice });
  const ready = symbol !== '' && leverage !== null && margin !== '' && issue === null && levelIssue === null;

  // The preview is the server's own calculation of the same request (debounced).
  useEffect(() => {
    key.current = null; // the parameters changed: a new action gets a new request key
    if (!ready || leverage === null) {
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
            setPreviewError(describeError(e));
          }
        });
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ready, symbol, side, leverage, margin, stopLoss, takeProfit]);

  const submit = async () => {
    if (!ready || leverage === null || busy) return;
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

  return (
    <Card style={styles.gap}>
      <SectionLabel>Новая позиция</SectionLabel>
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Пара">
        {pairs.map((p) => (
          <Chip key={p.symbol} label={`${p.baseAsset}/${p.quoteAsset}`} selected={p.symbol === symbol} onPress={() => setSymbol(p.symbol)} />
        ))}
      </View>
      <Segmented<FuturesSide> accessibilityLabel="Направление" value={side} onChange={setSide} options={[{ value: 'LONG', label: 'Лонг (рост)' }, { value: 'SHORT', label: 'Шорт (падение)' }]} />
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Плечо">
        {LEVERAGE_PRESETS.filter((l) => l <= limits.maxLeverage).map((l) => (
          <Chip key={l} label={`${l}x`} selected={leverage === l} onPress={() => setLeverageText(String(l))} accessibilityLabel={`Плечо ${l}x${leverage === l ? ', выбрано' : ''}`} />
        ))}
      </View>
      <TextField label={`Плечо (1–${limits.maxLeverage})`} value={leverageText} onChangeText={(t) => setLeverageText(t.replace(/[^\dxх×]/gi, '').slice(0, 3))} keyboardType="number-pad" maxLength={3} error={leverage === null ? `Целое число от 1 до ${limits.maxLeverage}` : null} />
      <TextField label={`Маржа, ${limits.quoteAsset}`} value={margin} onChangeText={(t) => setMargin(sanitizeAmount(t, 2))} keyboardType="decimal-pad" placeholder="Например, 100" error={issue !== null && issue.field !== 'leverage' ? issue.message : null} hint="Сумма из свободных виртуальных средств; размер позиции = маржа × плечо" />
      <View style={styles.row}>
        <View style={styles.half}>
          <TextField label="Стоп-лосс, цена" value={stopLoss} onChangeText={(t) => setStopLoss(sanitizeAmount(t, 8))} keyboardType="decimal-pad" placeholder="Необязательно" error={levelIssue?.field === 'stopLoss' ? levelIssue.message : null} />
        </View>
        <View style={styles.half}>
          <TextField label="Тейк-профит, цена" value={takeProfit} onChangeText={(t) => setTakeProfit(sanitizeAmount(t, 8))} keyboardType="decimal-pad" placeholder="Необязательно" error={levelIssue?.field === 'takeProfit' ? levelIssue.message : null} />
        </View>
      </View>
      <Text style={[typography.caption, styles.muted]}>Позиция закроется автоматически по цене закрытия, когда цена дойдёт до уровня. Стоп-лосс должен срабатывать раньше ликвидации.</Text>
      {preview !== null ? (
        <View style={styles.preview} accessibilityLiveRegion="polite">
          <KeyValue label="Цена входа" value={formatUsdt(preview.entryPrice)} />
          <KeyValue label="Размер" value={`${formatDecimal(preview.quantity, 8)} ${baseOf(preview.symbol)}`} />
          <KeyValue label="Объём позиции" value={formatUsdt(preview.notional)} />
          <KeyValue label="Маржа" value={formatUsdt(preview.initialMargin, 4)} />
          <KeyValue label="Комиссия открытия" value={formatUsdt(preview.fee, 4)} />
          <KeyValue label="Цена ликвидации" value={formatUsdt(preview.liquidationPrice)} tone="negative" />
          {preview.stopLossPnl !== null ? <KeyValue label="Результат на стоп-лоссе" value={`${formatSigned(preview.stopLossPnl, 4)} USDT`} tone={signOf(preview.stopLossPnl) < 0 ? 'negative' : 'default'} /> : null}
          {preview.takeProfitPnl !== null ? <KeyValue label="Результат на тейк-профите" value={`${formatSigned(preview.takeProfitPnl, 4)} USDT`} tone={signOf(preview.takeProfitPnl) > 0 ? 'positive' : 'default'} /> : null}
          <KeyValue label="Нужно свободных средств" value={formatUsdt(preview.required, 4)} tone={preview.enoughFunds ? 'default' : 'negative'} />
          {!preview.enoughFunds ? <Text style={[typography.caption, { color: colors.negative }]}>Недостаточно свободных виртуальных средств.</Text> : null}
        </View>
      ) : previewError !== null ? (
        <Banner tone="warning" title="Расчёт недоступен" message={previewError} />
      ) : (
        <Text style={[typography.caption, styles.muted]}>Укажите маржу — здесь появятся размер позиции, комиссия и цена ликвидации.</Text>
      )}
      {error !== null ? <Banner tone="error" title="Позиция не открыта" message={error} /> : null}
      <Button label={side === 'LONG' ? 'Открыть лонг (демо)' : 'Открыть шорт (демо)'} onPress={() => void submit()} loading={busy} disabled={!ready || (preview !== null && !preview.enoughFunds)} variant={side === 'LONG' ? 'primary' : 'danger'} />
      <Text style={[typography.caption, styles.muted]}>{RISK_NOTE}</Text>
    </Card>
  );
}

/** Stop loss / take profit of an open position: shown with the estimated result, editable, removable. Risk-reducing, so it works in «только закрытие» mode too. */
function Protection({ position, onChanged }: { position: FuturesPosition; onChanged: (message: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [stopLoss, setStopLoss] = useState(position.stopLoss ?? '');
  const [takeProfit, setTakeProfit] = useState(position.takeProfit ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<{ id: string; sl: string; tp: string } | null>(null);
  const issue = protectionIssue({ side: position.side, stopLoss, takeProfit, mark: position.markPrice, liquidation: position.liquidationPrice });
  const unchanged = stopLoss === (position.stopLoss ?? '') && takeProfit === (position.takeProfit ?? '');
  const save = async () => {
    if (busy || issue !== null || unchanged) return;
    setBusy(true);
    setError(null);
    if (key.current === null || key.current.sl !== stopLoss || key.current.tp !== takeProfit) key.current = { id: newRequestId('protect'), sl: stopLoss, tp: takeProfit };
    try {
      // Only what changed is sent: an empty field removes the level (null), an untouched one stays as it is.
      await api.futuresProtect(position.positionId, {
        clientRequestId: key.current.id,
        ...(stopLoss !== (position.stopLoss ?? '') ? { stopLoss: stopLoss === '' ? null : stopLoss } : {}),
        ...(takeProfit !== (position.takeProfit ?? '') ? { takeProfit: takeProfit === '' ? null : takeProfit } : {}),
      });
      key.current = null;
      setEditing(false);
      onChanged('Стоп-лосс и тейк-профит обновлены.');
    } catch (e) {
      if (!(e instanceof ApiError) || !e.isOffline) key.current = null;
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const slLine = levelEstimate('Результат на стоп-лоссе', position.stopLossPnl);
  const tpLine = levelEstimate('Результат на тейк-профите', position.takeProfitPnl);
  return (
    <View style={styles.preview}>
      <KeyValue label="Стоп-лосс" value={position.stopLoss === null ? 'не задан' : formatUsdt(position.stopLoss)} tone={position.stopLoss === null ? 'muted' : 'default'} />
      {slLine !== null ? <Text style={[typography.caption, { color: tone(position.stopLossPnl) }]}>{slLine}</Text> : null}
      <KeyValue label="Тейк-профит" value={position.takeProfit === null ? 'не задан' : formatUsdt(position.takeProfit)} tone={position.takeProfit === null ? 'muted' : 'default'} />
      {tpLine !== null ? <Text style={[typography.caption, { color: tone(position.takeProfitPnl) }]}>{tpLine}</Text> : null}
      {editing ? (
        <View style={styles.gap}>
          <TextField label="Стоп-лосс, цена" value={stopLoss} onChangeText={(t) => setStopLoss(sanitizeAmount(t, 8))} keyboardType="decimal-pad" placeholder="Пусто — снять" error={issue?.field === 'stopLoss' ? issue.message : null} />
          <TextField label="Тейк-профит, цена" value={takeProfit} onChangeText={(t) => setTakeProfit(sanitizeAmount(t, 8))} keyboardType="decimal-pad" placeholder="Пусто — снять" error={issue?.field === 'takeProfit' ? issue.message : null} />
          {error !== null ? <Banner tone="error" title="Уровни не сохранены" message={error} /> : null}
          <View style={styles.row}>
            <Button label="Сохранить" onPress={() => void save()} loading={busy} disabled={issue !== null || unchanged} />
            <Button label="Отмена" variant="secondary" onPress={() => { setEditing(false); setStopLoss(position.stopLoss ?? ''); setTakeProfit(position.takeProfit ?? ''); setError(null); }} />
          </View>
        </View>
      ) : (
        <Button label={position.stopLoss === null && position.takeProfit === null ? 'Задать стоп-лосс / тейк-профит' : 'Изменить стоп-лосс / тейк-профит'} variant="secondary" onPress={() => setEditing(true)} />
      )}
    </View>
  );
}

function PositionCard({ position, pair, onClosed, onChanged }: { position: FuturesPosition; pair: TradingPairView | undefined; onClosed: (message: string) => void; onChanged: (message: string) => void }) {
  const [percent, setPercent] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<{ id: string; percent: number } | null>(null);
  const base = baseOf(position.symbol);
  const quantity = pair === undefined ? null : quantityForPercent(position.quantity, percent, pair.quantityStep, pair.minQuantity);
  const partial = percent < 100 && quantity !== null;
  const ratio = position.marginRatioPercent;
  const close = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    if (key.current === null || key.current.percent !== percent) key.current = { id: newRequestId('close'), percent };
    try {
      const out = await api.futuresClose(position.positionId, { clientRequestId: key.current.id, ...(partial && quantity !== null ? { quantity } : {}) });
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
        {position.risk !== null ? <Text style={[typography.caption, { color: riskColor(position.risk) }]}>{RISK_LABEL[position.risk]}</Text> : null}
      </View>
      <View style={styles.rowBetween} accessible accessibilityLabel={`Нереализованный результат: ${position.unrealizedPnl ?? 'нет цены'} USDT`}>
        <Text style={[typography.caption, styles.muted]}>Результат сейчас</Text>
        <Text style={[typography.heading, numeric, { color: tone(position.unrealizedPnl) }]}>{position.unrealizedPnl === null ? 'нет цены' : `${formatSigned(position.unrealizedPnl, 4)} USDT`}</Text>
      </View>
      <View style={styles.bar} accessibilityRole="progressbar" accessibilityLabel="Близость к ликвидации" accessibilityValue={{ min: 0, max: 100, now: riskBarPercent(ratio) }}>
        <View style={[styles.barFill, { width: `${riskBarPercent(ratio)}%`, backgroundColor: riskColor(position.risk) }]} />
      </View>
      <Text style={[typography.caption, styles.muted]}>Индикатор риска: {ratio === null ? '— (нет живой цены)' : `${formatDecimal(ratio, 2)} % (100 % = ликвидация)`}</Text>
      <KeyValue label="Размер" value={`${formatDecimal(position.quantity, 8)} ${base}`} />
      <KeyValue label="Цена входа" value={formatUsdt(position.entryPrice)} />
      <KeyValue label="Текущая цена закрытия" value={position.markPrice === null ? '—' : formatUsdt(position.markPrice)} />
      <KeyValue label="Цена ликвидации" value={formatUsdt(position.liquidationPrice)} tone="negative" />
      <KeyValue label="Маржа" value={formatUsdt(position.margin, 4)} />
      <KeyValue label="Комиссии" value={formatUsdt(position.fees, 4)} />
      <Protection position={position} onChanged={onChanged} />
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Доля закрытия">
        {CLOSE_PERCENTS.map((p) => (
          <Chip key={p} label={`${p}%`} selected={percent === p} onPress={() => setPercent(p)} accessibilityLabel={`Закрыть ${p} процентов${percent === p ? ', выбрано' : ''}`} />
        ))}
      </View>
      {percent < 100 && quantity === null ? <Text style={[typography.caption, styles.muted]}>Такая доля слишком мала — будет закрыта вся позиция.</Text> : null}
      {error !== null ? <Banner tone="error" title="Не закрыто" message={error} /> : null}
      <Button label={partial ? `Закрыть ${percent}% (${formatDecimal(quantity, 8)} ${base})` : 'Закрыть позицию'} variant="secondary" onPress={() => void close()} loading={busy} />
    </Card>
  );
}

function HistoryCard({ position }: { position: FuturesPosition }) {
  const base = baseOf(position.symbol);
  return (
    <Card style={styles.gapSm}>
      <View style={styles.rowBetween}>
        <View style={styles.row}>
          <Pill label={SIDE_LABEL[position.side]} tone={position.side === 'LONG' ? 'positive' : 'negative'} />
          <Text style={[typography.bodyStrong, styles.text]}>{base}/USDT · {position.leverage}x</Text>
        </View>
        <Pill label={position.closeReason === 'STOP_LOSS' ? 'Стоп-лосс' : position.closeReason === 'TAKE_PROFIT' ? 'Тейк-профит' : STATUS_LABEL[position.status]} tone={position.status === 'LIQUIDATED' || position.closeReason === 'STOP_LOSS' ? 'negative' : position.closeReason === 'TAKE_PROFIT' ? 'positive' : 'neutral'} />
      </View>
      <View style={styles.rowBetween}>
        <Text style={[typography.caption, styles.muted]}>Реализованный результат</Text>
        <Text style={[typography.bodyStrong, numeric, { color: tone(position.realizedPnl) }]}>{formatSigned(position.realizedPnl, 4)} USDT</Text>
      </View>
      <Text style={[typography.caption, styles.muted]}>
        Вход {formatUsdt(position.entryPrice)} · выход {position.closePrice === null ? '—' : formatUsdt(position.closePrice)} · комиссии {formatUsdt(position.fees, 4)}
      </Text>
      <Text style={[typography.caption, styles.muted]}>
        {formatDateTime(position.openedAt)} → {formatDateTime(position.closedAt)}
        {position.closeReason === null ? '' : ` · ${CLOSE_REASON_LABEL[position.closeReason]}`}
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
}

function History() {
  const [items, setItems] = useState<FuturesPosition[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'more' | 'error'>('loading');
  const [error, setError] = useState<ApiError | null>(null);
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
  if (state === 'loading') return <LoadingState message="Загружаем историю…" />;
  if (state === 'error' && items.length === 0) return <ErrorState title={error?.isOffline ? 'Нет связи с сервером' : 'История недоступна'} message={error === null ? undefined : describeError(error)} onRetry={() => void load(null)} />;
  if (items.length === 0) return <EmptyState title="История пуста" message="Здесь появятся закрытые и ликвидированные демо-позиции." />;
  return (
    <View style={styles.gap}>
      {items.map((p) => (
        <HistoryCard key={p.positionId} position={p} />
      ))}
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
  const limits = useRemote(() => api.futuresLimits(), []);
  const positions = useRemote(() => api.futuresPositions(), []);
  const account = useRemote(() => api.account(), []);
  const pairs = config?.pairs ?? [];
  const available = useMemo(() => account.data?.balances.find((b) => b.asset === (config?.quoteAsset ?? 'USDT'))?.free ?? null, [account.data, config?.quoteAsset]);
  const showPositions = desktop || view === 'positions';
  const reloadPositions = positions.reload;

  // Live PnL and risk come from the server's own calculation: refresh while positions are on screen.
  useEffect(() => {
    if (!showPositions) return;
    const timer = setInterval(() => void reloadPositions(), 3_000);
    return () => clearInterval(timer);
  }, [showPositions, reloadPositions]);

  const refreshAll = useCallback(() => {
    void positions.reload();
    void account.reload();
    setHistoryKey((k) => k + 1);
  }, [positions, account]);

  if (limits.data === null && limits.loading) return <LoadingState message="Загружаем симулятор…" />;
  if (limits.data === null) {
    const offline = limits.error?.isOffline === true;
    return <ErrorState title={offline ? 'Нет связи с сервером' : 'Симулятор недоступен'} message={limits.error === null ? undefined : describeError(limits.error)} onRetry={() => void limits.reload()} />;
  }
  const lim = limits.data;
  const flagOn = futuresEnabled(config?.features);
  const list = positions.data ?? [];
  if (!flagOn && positions.data !== null && list.length === 0) return <EmptyState title="Раздел отключён" message="Симулятор фьючерсов сейчас выключен администратором." />;
  const offlineNow = positions.error?.isOffline === true;

  const closeOnly = !flagOn;
  const form = closeOnly ? (
    <Banner tone="warning" title="Только закрытие" message="Открытие новых позиций выключено администратором. Открытые позиции можно закрыть." />
  ) : (
    <OpenForm limits={lim} pairs={pairs} available={available} onOpened={(m) => { setNotice(m); refreshAll(); if (!desktop) setView('positions'); }} />
  );
  const open = (
    <View style={styles.gap}>
      {offlineNow ? <Banner tone="warning" title="Нет связи с сервером" message="Показаны последние полученные данные; цены и результат могут быть устаревшими." /> : null}
      {positions.data === null && positions.loading ? (
        <LoadingState message="Загружаем позиции…" />
      ) : positions.data === null ? (
        <ErrorState title="Позиции недоступны" message={positions.error === null ? undefined : describeError(positions.error)} onRetry={() => void positions.reload()} />
      ) : list.length === 0 ? (
        <EmptyState title="Открытых позиций нет" message="Откройте демо-позицию: маржа возьмётся из виртуальных средств и вернётся при закрытии." />
      ) : (
        list.map((p) => <PositionCard key={p.positionId} position={p} pair={pairs.find((x) => x.symbol === p.symbol)} onClosed={(m) => { setNotice(m); refreshAll(); }} onChanged={(m) => { setNotice(m); void positions.reload(); }} />)
      )}
    </View>
  );

  return (
    <ScrollView contentContainerStyle={[styles.content, readable, desktop && styles.contentWide]} keyboardShouldPersistTaps="handled">
      <Banner tone="demo" title="ДЕМО — виртуальные средства" message="Реальные деньги и реальные сделки не задействованы. Цены — из тех же котировок, что и в демо-терминале." />
      <Balance available={available} />
      {notice !== null ? <Banner tone="info" title={notice} /> : null}
      {desktop ? (
        <View style={styles.columns}>
          <View style={styles.colForm}>{form}</View>
          <View style={styles.colList}>
            <Tabs<'positions' | 'history'> accessibilityLabel="Позиции" value={view === 'history' ? 'history' : 'positions'} onChange={setView} options={[{ value: 'positions', label: 'Позиции', count: list.length }, { value: 'history', label: 'История' }]} />
            {view === 'history' ? <History key={historyKey} /> : open}
          </View>
        </View>
      ) : (
        <>
          <Tabs<View_> accessibilityLabel="Разделы симулятора" value={view} onChange={setView} options={[{ value: 'open', label: 'Открыть' }, { value: 'positions', label: 'Позиции', count: list.length }, { value: 'history', label: 'История' }]} />
          {view === 'open' ? form : view === 'positions' ? open : <History key={historyKey} />}
        </>
      )}
      <Text style={[typography.caption, styles.muted]}>
        Комиссия {formatDecimal(lim.feePercent, 4)} % от объёма при открытии и закрытии. Плечо 1–{lim.maxLeverage}x, изолированная маржа; ликвидация — при падении запаса до {formatDecimal(lim.maintenanceMarginPercent, 2)} % от объёма. Не более {lim.maxOpenPositions} открытых позиций.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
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
