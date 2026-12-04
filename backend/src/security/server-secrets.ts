import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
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

  /**
   * Final release: reversible encryption for the few secrets the server must read back (the TOTP
   * seed). AES-256-GCM, a key derived per purpose, a random 96-bit nonce; the purpose is bound as
   * associated data. With SERVER_SECRET set, a stolen database or backup does not reveal the seeds.
   */
  seal(purpose: string, plaintext: string): string {
    const key = createHmac('sha256', this.key).update(`seal\u0000${purpose}`, 'utf8').digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(purpose, 'utf8'));
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return `v1.${iv.toString('base64url')}.${body.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}`;
  }

  /** The plaintext, or null when the value was not sealed with this key and purpose (or was altered). */
  open(purpose: string, sealed: string): string | null {
    const parts = sealed.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') return null;
    try {
      const key = createHmac('sha256', this.key).update(`seal\u0000${purpose}`, 'utf8').digest();
      const tag = Buffer.from(parts[3] as string, 'base64url');
      // A shortened tag would be easier to forge: only the full 16 bytes are accepted.
      if (tag.length !== 16) return null;
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1] as string, 'base64url'), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(purpose, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(parts[2] as string, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}
