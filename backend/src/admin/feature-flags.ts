/**
 * Final release — feature flags and maintenance mode, changed by an administrator at run time.
 * Stored in the database (they survive a restart); read through a small in-memory copy.
 *
 *   maintenance   — new DEMO orders, account resets and registrations are refused with 503; reading,
 *                   cancelling orders and signing in keep working (nobody is locked out of their data).
 *   registration  — new accounts can be created.
 *   community     — the community section (posts, comments, reports); off = its API answers 403 FEATURE_DISABLED.
 *   futures       — the futures simulator (DEMO, virtual funds): off = every /v1/futures request answers 403 FEATURE_DISABLED.
 *   ai            — the AI chats answer (the provider settings stay as they are).
 */
import type { Clock } from '../common/clock.ts';
import type { Database } from '../db/database.ts';

export const FLAGS = ['maintenance', 'registration', 'community', 'futures', 'ai'] as const;
export type FlagKey = (typeof FLAGS)[number];

export const FLAG_DEFAULTS: Record<FlagKey, boolean> = { maintenance: false, registration: true, community: true, futures: true, ai: true };

export const FLAG_LABEL: Record<FlagKey, string> = {
  maintenance: 'Режим обслуживания: новые заявки, сброс счёта и регистрация закрыты',
  registration: 'Регистрация новых аккаунтов',
  community: 'Сообщество: публикации, комментарии, жалобы и модерация',
  futures: 'Симулятор фьючерсов (виртуальные средства): выключен — API отвечает 403, раздел скрыт в приложении',
  ai: 'Ответы AI Assistant и AI Support',
};

export interface FlagView {
  readonly key: FlagKey;
  readonly enabled: boolean;
  readonly label: string;
  readonly updatedAt: number | null;
  readonly updatedBy: string | null;
}

export class FeatureFlags {
  private readonly db: Database;
  private readonly clock: Clock;
  private cache: Map<FlagKey, boolean> | null = null;

  constructor(options: { db: Database; clock: Clock }) {
    this.db = options.db;
    this.clock = options.clock;
  }

  isOn(key: FlagKey): boolean {
    if (this.cache === null) {
      this.cache = new Map(this.db.all<{ key: string; enabled: number }>('SELECT key, enabled FROM feature_flags').filter((r) => (FLAGS as readonly string[]).includes(r.key)).map((r) => [r.key as FlagKey, r.enabled === 1]));
    }
    return this.cache.get(key) ?? FLAG_DEFAULTS[key];
  }

  list(): FlagView[] {
    const rows = new Map(this.db.all<{ key: string; enabled: number; updated_at: number; updated_by: string | null }>('SELECT key, enabled, updated_at, updated_by FROM feature_flags').map((r) => [r.key, r]));
    return FLAGS.map((key) => {
      const row = rows.get(key);
      return { key, enabled: row === undefined ? FLAG_DEFAULTS[key] : row.enabled === 1, label: FLAG_LABEL[key], updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null };
    });
  }

  set(key: FlagKey, enabled: boolean, by: string): void {
    this.db.run('INSERT INTO feature_flags (key, enabled, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by', key, enabled ? 1 : 0, this.clock.now(), by);
    this.cache = null;
  }
}
