import type { Coin } from '../types/market';

export type FavoriteCoinsStatus = 'loading' | 'empty' | 'ready' | 'error';

/** Идентификаторы избранных монет, которых нет среди уже известных. Их запрашивают отдельно, одним запросом. */
export function findMissingIds(favoriteIds: readonly string[], known: ReadonlyMap<string, Coin>): string[] {
  return favoriteIds.filter((id) => !known.has(id));
}

/**
 * Избранные монеты в порядке добавления. Сначала берутся данные из общего списка рынка,
 * для остальных — из дозагруженных. Монеты, данных по которым нет нигде, пропускаются.
 */
export function pickFavoriteCoins(
  favoriteIds: readonly string[],
  marketById: ReadonlyMap<string, Coin>,
  extraById: ReadonlyMap<string, Coin>,
): Coin[] {
  const result: Coin[] = [];
  for (const id of favoriteIds) {
    const coin = marketById.get(id) ?? extraById.get(id);
    if (coin !== undefined) result.push(coin);
  }
  return result;
}

export interface FavoritesStatusInput {
  /** Прочитан ли сохранённый список с устройства. */
  readonly isLoaded: boolean;
  readonly favoriteCount: number;
  /** Состояние общего списка рынка. */
  readonly marketStatus: 'loading' | 'ready' | 'error';
  /** Сколько избранных монет удалось показать. */
  readonly shownCount: number;
  /** Идёт ли дозагрузка недостающих монет. */
  readonly extraLoading: boolean;
  /** Не удалась ли дозагрузка недостающих монет. */
  readonly extraFailed: boolean;
}

export function deriveFavoritesStatus(input: FavoritesStatusInput): FavoriteCoinsStatus {
  if (!input.isLoaded) return 'loading';
  if (input.favoriteCount === 0) return 'empty';
  if (input.marketStatus === 'loading') return 'loading';
  if (input.marketStatus === 'error') return 'error';
  if (input.shownCount === 0 && input.extraLoading) return 'loading';
  if (input.shownCount === 0 && input.extraFailed) return 'error';
  return 'ready';
}
