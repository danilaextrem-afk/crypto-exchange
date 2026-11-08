import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { calcHoldingMetrics, calcPortfolioSummary } from './calculations';
import { describePriceError, fetchPrices } from './priceService';
import { loadHoldings, saveHoldings } from './storage';
import type {
  HoldingInput,
  HoldingMetrics,
  HoldingUpdate,
  PortfolioHolding,
  PortfolioSummary,
  PriceMap,
  PriceStatus,
} from './types';

export interface UsePortfolioOptions {
  /** Код валюты CoinGecko (vs_currency). По умолчанию 'usd'. */
  vsCurrency?: string;
}

export interface UsePortfolioResult {
  vsCurrency: string;
  isLoaded: boolean;
  storageError: string | null;
  metrics: HoldingMetrics[];
  summary: PortfolioSummary;
  priceStatus: PriceStatus;
  priceError: string | null;
  lastUpdated: number | null;
  refreshPrices: () => Promise<void>;
  addHolding: (input: HoldingInput) => Promise<void>;
  updateHolding: (id: string, update: HoldingUpdate) => Promise<void>;
  removeHolding: (id: string) => Promise<void>;
}

function createId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function usePortfolio(options: UsePortfolioOptions = {}): UsePortfolioResult {
  const vsCurrency = (options.vsCurrency ?? 'usd').toLowerCase();

  const [holdings, setHoldings] = useState<PortfolioHolding[]>([]);
  const holdingsRef = useRef<PortfolioHolding[]>([]);
  const [isLoaded, setIsLoaded] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);

  const [priceState, setPriceState] = useState<{ currency: string; map: PriceMap }>({
    currency: vsCurrency,
    map: {},
  });
  const [priceStatus, setPriceStatus] = useState<PriceStatus>('idle');
  const [priceError, setPriceError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const requestIdRef = useRef(0);

  // Загрузка сохранённого портфеля. Запись в хранилище начинается только после загрузки.
  useEffect(() => {
    let cancelled = false;
    loadHoldings()
      .then((stored) => {
        if (cancelled) return;
        holdingsRef.current = stored;
        setHoldings(stored);
      })
      .catch(() => {
        if (!cancelled) setStorageError('Не удалось прочитать сохранённый портфель.');
      })
      .finally(() => {
        if (!cancelled) setIsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const commit = useCallback(async (next: PortfolioHolding[]) => {
    holdingsRef.current = next;
    setHoldings(next);
    try {
      await saveHoldings(next);
      setStorageError(null);
    } catch {
      setStorageError('Не удалось сохранить портфель на устройстве.');
    }
  }, []);

  const refreshPrices = useCallback(async () => {
    const ids = Array.from(new Set(holdingsRef.current.map((h) => h.coinId)));
    const requestId = ++requestIdRef.current;

    if (ids.length === 0) {
      setPriceState({ currency: vsCurrency, map: {} });
      setPriceStatus('idle');
      setPriceError(null);
      return;
    }

    setPriceStatus('loading');
    setPriceError(null);
    try {
      const map = await fetchPrices(ids, vsCurrency);
      if (requestId !== requestIdRef.current) return;
      setPriceState({ currency: vsCurrency, map });
      setLastUpdated(Date.now());
      setPriceStatus('success');
    } catch (e) {
      if (requestId !== requestIdRef.current) return;
      // Прежние цены остаются на экране, пока не получены новые.
      setPriceError(describePriceError(e));
      setPriceStatus('error');
    }
  }, [vsCurrency]);

  // Один пакетный запрос при загрузке и при изменении набора монет или валюты.
  const idsKey = useMemo(
    () => Array.from(new Set(holdings.map((h) => h.coinId))).sort().join(','),
    [holdings],
  );
  useEffect(() => {
    if (isLoaded) void refreshPrices();
  }, [isLoaded, idsKey, refreshPrices]);

  // Игнорировать ответы после размонтирования.
  useEffect(
    () => () => {
      requestIdRef.current += 1;
    },
    [],
  );

  const addHolding = useCallback(
    async (input: HoldingInput) => {
      if (holdingsRef.current.some((h) => h.coinId === input.coinId)) {
        throw new Error('Эта монета уже есть в портфеле. Отредактируйте существующую запись.');
      }
      const now = Date.now();
      await commit([...holdingsRef.current, { ...input, id: createId(), createdAt: now, updatedAt: now }]);
    },
    [commit],
  );

  const updateHolding = useCallback(
    async (id: string, update: HoldingUpdate) => {
      const now = Date.now();
      await commit(
        holdingsRef.current.map((h) => (h.id === id ? { ...h, ...update, updatedAt: now } : h)),
      );
    },
    [commit],
  );

  const removeHolding = useCallback(
    async (id: string) => {
      await commit(holdingsRef.current.filter((h) => h.id !== id));
    },
    [commit],
  );

  const prices: PriceMap = priceState.currency === vsCurrency ? priceState.map : {};
  const metrics = useMemo(
    () => holdings.map((h) => calcHoldingMetrics(h, prices[h.coinId])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [holdings, priceState, vsCurrency],
  );
  const summary = useMemo(() => calcPortfolioSummary(metrics), [metrics]);

  return {
    vsCurrency,
    isLoaded,
    storageError,
    metrics,
    summary,
    priceStatus,
    priceError,
    lastUpdated,
    refreshPrices,
    addHolding,
    updateHolding,
    removeHolding,
  };
}
