import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Database } from '../db/database.ts';

/**
 * Secret that keys the hashes of IP addresses and verification codes.
 *
 * Two places the key can live:
 *  - SERVER_SECRET (Phase 10, recommended): kept outside the database, in the service environment.
 *    A stolen copy of the database or of a backup then does NOT contain the key, so the IP hashes
 *    can not be brute-forced (the whole IPv4 space is only 2^32 candidates) and a 6-digit e-mail code
 *    can not be recomputed from its hash.
 *  - the `server_meta` table (the default, kept for installations that do not set SERVER_SECRET):
 *    created on first use. A copy of the database carries the key with it, so it protects against
 *    casual reading of the table, not against someone who holds the whole file.
 *
 * When SERVER_SECRET is set, a key left in the database by an earlier run is deleted: otherwise the
 * database would still hold the key to the older hashes (the audit trail keeps them 90 days).
 * Hashes made with the old key can no longer be matched afterwards: pending e-mail codes stop working
 * (the user asks for a new one) and old audit entries can not be correlated with new ones.
 */
export class ServerSecrets {
  private readonly key: Buffer;
  /** True when the key comes from SERVER_SECRET and is not stored in the database. */
  readonly external: boolean;

  constructor(db: Database, externalSecret?: string) {
    if (externalSecret !== undefined && externalSecret !== '') {
      this.key = createHash('sha256').update(`veltrix-server-secret-v1\u0000${externalSecret}`, 'utf8').digest();
      this.external = true;
      db.run("DELETE FROM server_meta WHERE key = 'hmac_key'");
      return;
    }
    this.external = false;
    const row = db.get<{ value: string }>("SELECT value FROM server_meta WHERE key = 'hmac_key'");
    if (row !== undefined) {
      this.key = Buffer.from(row.value, 'base64');
    } else {
      this.key = randomBytes(32);
      db.run("INSERT INTO server_meta (key, value) VALUES ('hmac_key', ?) ON CONFLICT(key) DO NOTHING", this.key.toString('base64'));
    }
  }

  /** Keyed hash, hex; `purpose` separates uses of the same key. */
  hash(purpose: string, value: string): string {
    return createHmac('sha256', this.key).update(`${purpose}\u0000${value}`, 'utf8').digest('hex');
  }

  ipHash(ip: string): string {
    return this.hash('ip', ip).slice(0, 32);
  }
}
