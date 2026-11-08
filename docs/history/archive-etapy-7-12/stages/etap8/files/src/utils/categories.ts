import type { CoinCategory } from '../types/market';

/** Категория так, как она показана в приложении. */
export interface CategoryDefinition {
  readonly key: string;
  /** Подпись на экране. */
  readonly label: string;
  /**
   * Идентификаторы-кандидаты. Это только ключи для поиска в официальном списке CoinGecko:
   * категория попадает в приложение, только если такой идентификатор есть в живом ответе /coins/categories/list.
   */
  readonly candidateIds: readonly string[];
  /** Запасной поиск по точному официальному названию (без учёта регистра), если кандидатов в списке нет. */
  readonly officialNames: readonly string[];
}

/** Категории, которые нужны приложению (кроме «Все монеты», она не требует категории). */
export const CATEGORY_DEFINITIONS: readonly CategoryDefinition[] = [
  { key: 'layer-1', label: 'Layer 1', candidateIds: ['layer-1'], officialNames: ['Layer 1 (L1)'] },
  { key: 'layer-2', label: 'Layer 2', candidateIds: ['layer-2'], officialNames: ['Layer 2 (L2)'] },
  {
    key: 'defi',
    label: 'DeFi',
    candidateIds: ['decentralized-finance-defi'],
    officialNames: ['Decentralized Finance (DeFi)'],
  },
  { key: 'meme', label: 'Мемкоины', candidateIds: ['meme-token'], officialNames: ['Meme'] },
  {
    key: 'ai',
    label: 'AI',
    candidateIds: ['artificial-intelligence'],
    officialNames: ['Artificial Intelligence (AI)'],
  },
  { key: 'gaming', label: 'Gaming', candidateIds: ['gaming'], officialNames: ['Gaming (GameFi)', 'Gaming'] },
  { key: 'stablecoins', label: 'Stablecoins', candidateIds: ['stablecoins'], officialNames: ['Stablecoins'] },
];

export interface ResolvedCategory {
  readonly key: string;
  readonly label: string;
  /** Идентификатор, взятый из живого списка CoinGecko. Его передаём в параметр category. */
  readonly categoryId: string;
  readonly officialName: string;
}

export interface ResolvedCategories {
  readonly available: readonly ResolvedCategory[];
  /** Категории, которых нет в списке CoinGecko. В приложении не показываются, результатов для них нет. */
  readonly missing: readonly { readonly key: string; readonly label: string }[];
}

/** Сопоставляет нужные приложению категории с официальным списком. Идентификатор всегда берётся из списка. */
export function resolveCategories(
  live: readonly CoinCategory[],
  definitions: readonly CategoryDefinition[] = CATEGORY_DEFINITIONS,
): ResolvedCategories {
  const byId = new Map(live.map((category) => [category.id, category] as const));
  const byName = new Map(live.map((category) => [category.name.trim().toLowerCase(), category] as const));

  const available: ResolvedCategory[] = [];
  const missing: { key: string; label: string }[] = [];

  for (const definition of definitions) {
    let found: CoinCategory | undefined;
    for (const candidate of definition.candidateIds) {
      found = byId.get(candidate);
      if (found !== undefined) break;
    }
    if (found === undefined) {
      for (const name of definition.officialNames) {
        found = byName.get(name.toLowerCase());
        if (found !== undefined) break;
      }
    }
    if (found === undefined) {
      missing.push({ key: definition.key, label: definition.label });
    } else {
      available.push({
        key: definition.key,
        label: definition.label,
        categoryId: found.id,
        officialName: found.name,
      });
    }
  }
  return { available, missing };
}
