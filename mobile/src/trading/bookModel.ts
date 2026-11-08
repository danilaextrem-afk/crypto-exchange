/**
 * Cumulative depth of an order book side (no React Native: tested in Node). Both sides share one
 * scale, so a longer bar always means more volume, whichever side it is on.
 */
export function cumulativeShares(bids: readonly { size: string }[], asks: readonly { size: string }[]): { bids: number[]; asks: number[] } {
  const run = (levels: readonly { size: string }[]) => {
    let total = 0;
    return levels.map((l) => {
      const n = Number(l.size);
      total += Number.isFinite(n) && n > 0 ? n : 0;
      return total;
    });
  };
  const b = run(bids);
  const a = run(asks);
  const max = Math.max(b[b.length - 1] ?? 0, a[a.length - 1] ?? 0);
  const share = (v: number) => (max > 0 ? Math.min(1, v / max) : 0);
  return { bids: b.map(share), asks: a.map(share) };
}
