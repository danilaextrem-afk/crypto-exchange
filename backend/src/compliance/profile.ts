import type { ComplianceDeps } from './shared.ts';
import { recordDecision } from './shared.ts';

export interface ProfileRecord {
  readonly userId: string;
  readonly restrictedAt: number | null;
  readonly restrictedReason: string | null;
  readonly erasureRequestedAt: number | null;
}

/** Per-user compliance flags: a restriction set by a confirmed case, and the erasure request marker. */
export class ProfileStore {
  private readonly deps: ComplianceDeps;

  constructor(deps: ComplianceDeps) {
    this.deps = deps;
  }

  get(userId: string): ProfileRecord | null {
    const row = this.deps.db.get<{ user_id: string; restricted_at: number | null; restricted_reason: string | null; erasure_requested_at: number | null }>('SELECT * FROM compliance_profiles WHERE user_id = ?', userId);
    return row === undefined ? null : { userId: row.user_id, restrictedAt: row.restricted_at, restrictedReason: row.restricted_reason, erasureRequestedAt: row.erasure_requested_at };
  }

  isRestricted(userId: string): boolean {
    return this.get(userId)?.restrictedAt != null;
  }

  private ensure(userId: string): void {
    this.deps.db.run('INSERT OR IGNORE INTO compliance_profiles (user_id, created_at) VALUES (?, ?)', userId, this.deps.clock.now());
  }

  restrict(userId: string, reasonCode: string, actor: string): void {
    this.ensure(userId);
    this.deps.db.run('UPDATE compliance_profiles SET restricted_at = ?, restricted_reason = ? WHERE user_id = ?', this.deps.clock.now(), reasonCode, userId);
    recordDecision(this.deps, { userId, kind: 'RESTRICTION', outcome: 'RESTRICTED', actor, reasonCodes: [reasonCode] });
  }

  lift(userId: string, reasonCode: string, actor: string): void {
    this.ensure(userId);
    this.deps.db.run('UPDATE compliance_profiles SET restricted_at = NULL, restricted_reason = NULL WHERE user_id = ?', userId);
    recordDecision(this.deps, { userId, kind: 'RESTRICTION', outcome: 'LIFTED', actor, reasonCodes: [reasonCode] });
  }

  markErasureRequested(userId: string): void {
    this.ensure(userId);
    this.deps.db.run('UPDATE compliance_profiles SET erasure_requested_at = COALESCE(erasure_requested_at, ?) WHERE user_id = ?', this.deps.clock.now(), userId);
  }
}
