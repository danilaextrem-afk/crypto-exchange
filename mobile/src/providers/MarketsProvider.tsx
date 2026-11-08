import { createContext, ReactNode, useContext } from 'react';

import { useMarkets, UseMarketsResult } from '../hooks/useMarkets';

const MarketsContext = createContext<UseMarketsResult | null>(null);

/** Один запрос данных на всё приложение: оборачивает навигацию, а экраны читают общий результат. */
export function MarketsProvider({ children }: { children: ReactNode }) {
  const value = useMarkets();
  return <MarketsContext.Provider value={value}>{children}</MarketsContext.Provider>;
}

export function useMarketData(): UseMarketsResult {
  const value = useContext(MarketsContext);
  if (value === null) {
    throw new Error('useMarketData нужно вызывать внутри <MarketsProvider>.');
  }
  return value;
}
