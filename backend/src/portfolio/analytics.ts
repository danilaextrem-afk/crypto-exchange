import { Decimal } from '../common/decimal.ts';
import type { DemoPortfolio, PortfolioAllocation, PortfolioAnalytics, PortfolioConcentration } from '../contracts/api-types.ts';

const HUNDRED = Decimal.fromInt(100);

/**
 * Concentration levels from the Herfindahl–Hirschman index of the invested part (0–10 000), with
 * the thresholds used in competition analysis: below 1500 — low, 1500–2500 — moderate, above —
 * high. A single position is 10 000 (everything in one asset).
 */
export function concentrationLevel(hhi: number | null, positions: number): PortfolioConcentration {
  if (positions === 0 || hhi === null) return positions === 0 ? 'none' : 'unknown';
  if (hhi > 2500) return 'high';
  if (hhi >= 1500) return 'moderate';
  return 'low';
}

/**
 * Analytics of the DEMO account, computed from the same snapshot as the portfolio (same prices,
 * same moment). Shares are of the account value (cash included). When a position has no live price
 * its value is unknown, so shares and risk figures are null — never estimated.
 */
export function portfolioAnalytics(portfolio: Omit<DemoPortfolio, 'analytics'>, coinIdOf: (asset: string) => string | null): PortfolioAnalytics {
  const open = portfolio.positions.filter((p) => p.quantity !== '0');
  const cash = Decimal.parse(portfolio.cash);
  const equity = portfolio.totals.equity === null ? null : Decimal.parse(portfolio.totals.equity);
  const shareOf = (value: Decimal | null): string | null => (value === null || equity === null || !equity.isPositive() ? null : value.mul(HUNDRED).div(equity, 2, 'half-up').toString());

  const allocation: PortfolioAllocation[] = open.map((p) => {
    const value = p.marketValue === null ? null : Decimal.parse(p.marketValue);
    return { kind: 'asset', asset: p.asset, coinId: coinIdOf(p.asset), value: value?.toString() ?? null, sharePercent: shareOf(value) };
  });
  // Largest first; positions without a price at the end (their size is unknown).
  allocation.sort((a, b) => (a.value === null ? 1 : b.value === null ? -1 : Decimal.parse(b.value).cmp(Decimal.parse(a.value))));
  allocation.push({ kind: 'cash', asset: portfolio.quoteAsset, coinId: null, value: cash.toString(), sharePercent: shareOf(cash) });

  const complete = portfolio.pricesComplete;
  const invested = portfolio.totals.positionsValue === null ? null : Decimal.parse(portfolio.totals.positionsValue);
  let hhi: number | null = null;
  if (complete && invested !== null && invested.isPositive()) {
    let sum = Decimal.ZERO;
    for (const p of open) {
      const weight = Decimal.parse(p.marketValue ?? '0').mul(HUNDRED).div(invested, 6, 'half-up');
      sum = sum.add(weight.mul(weight));
    }
    hhi = Math.round(Number(sum.toString()));
  } else if (complete && open.length === 0) {
    hhi = null;
  }
  const largest = allocation.find((a) => a.kind === 'asset' && a.value !== null) ?? null;
  const costBasis = Decimal.parse(portfolio.totals.costBasis);
  const unrealized = portfolio.totals.unrealizedPnl === null ? null : Decimal.parse(portfolio.totals.unrealizedPnl);

  return {
    complete,
    positions: open.length,
    investedPercent: shareOf(invested),
    cashPercent: shareOf(cash),
    largest: complete && largest !== null ? { asset: largest.asset, sharePercent: largest.sharePercent } : null,
    concentrationIndex: hhi,
    concentration: complete ? concentrationLevel(hhi, open.length) : open.length === 0 ? 'none' : 'unknown',
    unrealizedPnlPercent: unrealized === null || !costBasis.isPositive() || open.length === 0 ? null : unrealized.mul(HUNDRED).div(costBasis, 2, 'half-up').toString(),
    allocation,
  };
}
