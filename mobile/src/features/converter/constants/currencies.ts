import type { CryptoCurrency, Currency, FiatCode, FiatCurrency } from '../types/converter';

/** Обычные валюты, которые CoinGecko отдаёт как vs_currencies. */
export const FIAT_CODES: readonly FiatCode[] = ['USD', 'EUR', 'GBP'];

export const USD: FiatCurrency = {
  kind: 'fiat',
  code: 'USD',
  symbol: 'USD',
  name: 'Доллар США',
  sign: '$',
  aliases: ['us dollar', 'dollar', 'доллар'],
};

export const EUR: FiatCurrency = {
  kind: 'fiat',
  code: 'EUR',
  symbol: 'EUR',
  name: 'Евро',
  sign: '€',
  aliases: ['euro'],
};

export const GBP: FiatCurrency = {
  kind: 'fiat',
  code: 'GBP',
  symbol: 'GBP',
  name: 'Фунт стерлингов',
  sign: '£',
  aliases: ['british pound', 'pound sterling', 'pound', 'фунт'],
};

export const FIAT_CURRENCIES: readonly FiatCurrency[] = [USD, EUR, GBP];

function coin(id: string, symbol: string, name: string): CryptoCurrency {
  return { kind: 'crypto', id, symbol, name, image: null, marketCapRank: null };
}

/**
 * Резервный список популярных монет — ТОЛЬКО метаданные (CoinGecko ID, тикер, название).
 * Нужен, чтобы выбор валюты работал, пока не загружен полный список. Цен здесь нет:
 * все курсы всегда берутся из CoinGecko. Логотипы и ранги подтягиваются из API.
 */
export const BTC = coin('bitcoin', 'BTC', 'Bitcoin');
export const ETH = coin('ethereum', 'ETH', 'Ethereum');
export const SOL = coin('solana', 'SOL', 'Solana');
export const BNB = coin('binancecoin', 'BNB', 'BNB');
export const XRP = coin('ripple', 'XRP', 'XRP');
export const DOGE = coin('dogecoin', 'DOGE', 'Dogecoin');

export const POPULAR_COINS: readonly CryptoCurrency[] = [
  BTC,
  ETH,
  coin('tether', 'USDT', 'Tether'),
  BNB,
  SOL,
  XRP,
  coin('usd-coin', 'USDC', 'USDC'),
  DOGE,
  coin('cardano', 'ADA', 'Cardano'),
  coin('tron', 'TRX', 'TRON'),
  coin('the-open-network', 'TON', 'Toncoin'),
  coin('avalanche-2', 'AVAX', 'Avalanche'),
  coin('chainlink', 'LINK', 'Chainlink'),
  coin('polkadot', 'DOT', 'Polkadot'),
  coin('litecoin', 'LTC', 'Litecoin'),
  coin('shiba-inu', 'SHIB', 'Shiba Inu'),
  coin('bitcoin-cash', 'BCH', 'Bitcoin Cash'),
  coin('stellar', 'XLM', 'Stellar'),
  coin('monero', 'XMR', 'Monero'),
];

export const DEFAULT_FROM: Currency = BTC;
export const DEFAULT_TO: Currency = USD;

/** Монета-«мост» для кросс-курса между двумя обычными валютами (USD↔EUR и т. п.). */
export const BRIDGE_COIN_ID = 'bitcoin';
