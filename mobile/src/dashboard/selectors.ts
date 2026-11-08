import type { DashboardCoin } from './types';

/** Первые n монет из списка, отсортированного по капитализации (порядок задаёт API). */
export function selectPopular(coins: readonly DashboardCoin[], count: number): DashboardCoin[] {
  return coins.slice(0, Math.max(0, count));
}

/** Лидеры роста: только монеты с известным положительным изменением. Если таких меньше count — вернётся меньше. */
export function selectGainers(coins: readonly DashboardCoin[], count: number): DashboardCoin[] {
  return coins
    .filter((coin) => typeof coin.change24hPercent === 'number' && coin.change24hPercent > 0)
    .sort((a, b) => (b.change24hPercent as number) - (a.change24hPercent as number))
    .slice(0, Math.max(0, count));
}

/** Лидеры падения: только монеты с известным отрицательным изменением. */
export function selectLosers(coins: readonly DashboardCoin[], count: number): DashboardCoin[] {
  return coins
    .filter((coin) => typeof coin.change24hPercent === 'number' && coin.change24hPercent < 0)
    .sort((a, b) => (a.change24hPercent as number) - (b.change24hPercent as number))
    .slice(0, Math.max(0, count));
}

/** Избранное в порядке favoriteIds; id, для которых нет данных, возвращаются отдельно. */
export function resolveFavorites(
  favoriteIds: readonly string[],
  known: ReadonlyMap<string, DashboardCoin>,
): { readonly coins: DashboardCoin[]; readonly missingIds: string[] } {
  const coins: DashboardCoin[] = [];
  const missingIds: string[] = [];
  const seen = new Set<string>();
  for (const id of favoriteIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const coin = known.get(id);
    if (coin === undefined) missingIds.push(id);
    else coins.push(coin);
  }
  return { coins, missingIds };
}
