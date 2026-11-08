import { createHmac, randomBytes } from 'node:crypto';
import type { Database } from '../db/database.ts';

/**
 * Per-installation secret kept in the database (server_meta), created on first use. It keys the
 * hashes of IP addresses and verification codes, so a copied database alone does not reveal which
 * address registered an account, and short codes can not be checked offline without it.
 */
export class ServerSecrets {
  private readonly key: Buffer;

  constructor(db: Database) {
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
