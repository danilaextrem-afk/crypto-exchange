// Публичный API модуля «Конвертер» (этап 10 VeltriX).

export { ConverterScreen } from './ConverterScreen';
export type { ConverterScreenProps } from './ConverterScreen';

export { useConverter } from './hooks/useConverter';
export type { UseConverterOptions, UseConverterResult } from './hooks/useConverter';

export { configureConverterApi, getConverterApiConfig } from './services/converterService';
export type { ConverterApiConfig } from './services/converterService';

export { DARK_THEME, LIGHT_THEME } from './theme/converterTheme';
export type { ConverterTheme } from './theme/converterTheme';

export { BTC, DEFAULT_FROM, DEFAULT_TO, DOGE, ETH, EUR, FIAT_CURRENCIES, GBP, SOL, USD, XRP, BNB } from './constants/currencies';

export type {
  ConversionRate,
  ConverterErrorKind,
  CryptoCurrency,
  Currency,
  FiatCode,
  FiatCurrency,
} from './types/converter';
export { ConverterError } from './types/converter';
