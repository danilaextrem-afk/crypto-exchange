/** Public own-exchange discovery. Never consults DEMO balances or external quotes. */
export const EXCHANGE_CAPABILITIES = ['spot', 'futures', 'funding', 'deposits', 'withdrawals', 'transfers'] as const;
export type ExchangeCapability = (typeof EXCHANGE_CAPABILITIES)[number];
export interface ExchangeAvailabilityV1 {
  readonly version: 1;
  readonly capabilities: Readonly<Record<ExchangeCapability, { readonly state: 'CLOSED'; readonly reason: 'NOT_ACTIVATED' }>>;
}
export interface OwnMarketV1 {
  readonly symbol: string;
  readonly base: string;
  readonly quote: string;
  readonly tickSize: string;
  readonly qtyStep: string;
  readonly minQty: string;
  readonly minNotional: string;
  readonly state: 'AVAILABLE';
}
export interface OwnMarketsV1 {
  readonly version: 1;
  readonly markets: readonly OwnMarketV1[];
}
export interface OwnBookV1 {
  readonly version: 1;
  readonly symbol: string;
  readonly sequence: string;
  readonly bids: readonly { readonly price: string; readonly quantity: string }[];
  readonly asks: readonly { readonly price: string; readonly quantity: string }[];
  readonly serverTime: number;
}
export function exchangeAvailability(): ExchangeAvailabilityV1 {
  const closed = () => ({ state: 'CLOSED', reason: 'NOT_ACTIVATED' } as const);
  return { version: 1, capabilities: {
    spot: closed(), futures: closed(), funding: closed(), deposits: closed(),
    withdrawals: closed(), transfers: closed(),
  } };
}
export function ownMarkets(): OwnMarketsV1 {
  // No approved instruments or committed settlement engine yet.
  return { version: 1, markets: [] };
}
