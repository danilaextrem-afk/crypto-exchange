import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { DEFAULT_FROM, DEFAULT_TO } from '../constants/currencies';
import { fetchRate, invertRate, toConverterError } from '../services/converterService';
import { ConverterError } from '../types/converter';
import type { ConversionRate, Currency } from '../types/converter';
import { parseAmountInput, validateAmountInput } from '../utils/amountInput';
import type { AmountInputError } from '../utils/amountInput';
import { currencyKey } from '../utils/currency';
import type { Decimal } from '../utils/decimal';
import { mul } from '../utils/decimal';

export interface UseConverterOptions {
  initialFrom?: Currency;
  initialTo?: Currency;
  /** Начальная сумма (по умолчанию "1"). */
  initialAmount?: string;
  /**
   * Статус сети от хост-приложения (например, из @react-native-community/netinfo).
   * false → запросы не отправляются, показывается состояние «нет интернета».
   * undefined → модуль сам определяет проблемы сети по ошибкам запросов.
   */
  isConnected?: boolean;
  /** Период автообновления курса, мс. 0 — выключить. По умолчанию 60 000. */
  autoRefreshMs?: number;
  /** Через сколько мс после получения курс считается устаревшим и результат скрывается. */
  staleAfterMs?: number;
}

export interface UseConverterResult {
  from: Currency;
  to: Currency;
  amountText: string;
  amountInputError: AmountInputError | null;
  /** Разобранная сумма; null — поле пустое. */
  amount: Decimal | null;
  setAmountText: (text: string) => void;
  setFrom: (currency: Currency) => void;
  setTo: (currency: Currency) => void;
  swap: () => void;
  /** Принудительно перезапросить курс. */
  refresh: () => void;
  /** Свежий курс для текущей пары или null (не загружен / устарел / ошибка). */
  rate: ConversionRate | null;
  /** Курс есть, но старше staleAfterMs. Результат при этом не показывается. */
  isStale: boolean;
  /** Идёт запрос. */
  isLoading: boolean;
  /** Результат = сумма × свежий курс. null, если нет суммы или свежего курса. */
  result: Decimal | null;
  error: ConverterError | null;
}

const DEFAULT_AUTO_REFRESH_MS = 60_000;
const DEFAULT_STALE_AFTER_MS = 180_000;
const NOW_TICK_MS = 15_000;

export function useConverter(options: UseConverterOptions = {}): UseConverterResult {
  const {
    initialFrom = DEFAULT_FROM,
    initialTo = DEFAULT_TO,
    initialAmount = '1',
    isConnected,
    autoRefreshMs = DEFAULT_AUTO_REFRESH_MS,
    staleAfterMs = DEFAULT_STALE_AFTER_MS,
  } = options;

  const [from, setFromState] = useState<Currency>(initialFrom);
  const [to, setToState] = useState<Currency>(initialTo);
  const [{ text: amountText, error: amountInputError }, setAmountInput] = useState(() => {
    const { text, error } = validateAmountInput(initialAmount);
    return { text: text ?? '', error };
  });
  const [loadedRate, setLoadedRate] = useState<ConversionRate | null>(null);
  const [error, setError] = useState<ConverterError | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const fromKey = currencyKey(from);
  const toKey = currencyKey(to);

  const pairRef = useRef({ from, to });
  pairRef.current = { from, to };
  const requestIdRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async (force: boolean) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const requestId = ++requestIdRef.current;
    const { from: source, to: target } = pairRef.current;

    setIsLoading(true);
    try {
      const next = await fetchRate(source, target, { signal: controller.signal, force });
      if (requestId !== requestIdRef.current) return;
      setLoadedRate(next);
      setError(null);
      setNow(Date.now());
    } catch (e) {
      if (requestId !== requestIdRef.current) return;
      const converterError = toConverterError(e);
      if (converterError.kind === 'aborted') return;
      setError(converterError);
    } finally {
      if (requestId === requestIdRef.current) setIsLoading(false);
    }
  }, []);

  // Загрузка при смене пары или статуса сети.
  useEffect(() => {
    if (isConnected === false) {
      controllerRef.current?.abort();
      requestIdRef.current += 1;
      setIsLoading(false);
      setError(new ConverterError('offline', 'Offline (reported by host app)'));
      return;
    }
    setError(null);
    void load(false);
  }, [fromKey, toKey, isConnected, load]);

  // Автообновление, пока приложение на экране и активно.
  useEffect(() => {
    if (isConnected === false) return undefined;
    const timer =
      autoRefreshMs > 0
        ? setInterval(() => {
            if (AppState.currentState === 'active') void load(false);
          }, autoRefreshMs)
        : null;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        setNow(Date.now());
        void load(false);
      }
    });
    return () => {
      if (timer !== null) clearInterval(timer);
      subscription.remove();
    };
  }, [autoRefreshMs, isConnected, load]);

  // Тикер для определения «курс устарел».
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  // Отмена запросов при размонтировании.
  useEffect(
    () => () => {
      controllerRef.current?.abort();
      requestIdRef.current += 1;
    },
    [],
  );

  // Курс, относящийся именно к текущей паре (после swap — мгновенно инвертированный).
  const pairRate = useMemo<ConversionRate | null>(() => {
    if (!loadedRate) return null;
    if (loadedRate.fromKey === fromKey && loadedRate.toKey === toKey) return loadedRate;
    if (loadedRate.fromKey === toKey && loadedRate.toKey === fromKey) return invertRate(loadedRate);
    return null;
  }, [loadedRate, fromKey, toKey]);

  const isStale = pairRate !== null && pairRate.route !== 'same' && now - pairRate.fetchedAt > staleAfterMs;
  const rate = pairRate !== null && !isStale ? pairRate : null;

  const amount = useMemo(() => parseAmountInput(amountText), [amountText]);
  const result = useMemo(() => (amount !== null && rate !== null ? mul(amount, rate.rate) : null), [amount, rate]);

  const setAmountText = useCallback((text: string) => {
    const next = validateAmountInput(text);
    setAmountInput((previous) => ({ text: next.text ?? previous.text, error: next.error }));
  }, []);

  const swap = useCallback(() => {
    const { from: source, to: target } = pairRef.current;
    setFromState(target);
    setToState(source);
  }, []);

  const setFrom = useCallback(
    (currency: Currency) => {
      if (currencyKey(currency) === toKey) {
        swap();
      } else {
        setFromState(currency);
      }
    },
    [toKey, swap],
  );

  const setTo = useCallback(
    (currency: Currency) => {
      if (currencyKey(currency) === fromKey) {
        swap();
      } else {
        setToState(currency);
      }
    },
    [fromKey, swap],
  );

  const refresh = useCallback(() => {
    setError(null);
    void load(true);
  }, [load]);

  return {
    from,
    to,
    amountText,
    amountInputError,
    amount,
    setAmountText,
    setFrom,
    setTo,
    swap,
    refresh,
    rate,
    isStale,
    isLoading,
    result,
    error,
  };
}
