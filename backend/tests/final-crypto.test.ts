/**
 * Final release — sealed values (AES-256-GCM) accept only the full 16-byte authentication tag.
 * Found by the SAST pass (semgrep gcm-no-tag-length): before the fix a truncated tag was accepted
 * by Node, which makes a forgery far cheaper (a 1-byte tag is guessed in 256 tries).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { ServerSecrets } from '../src/security/server-secrets.ts';

describe('ServerSecrets seal/open', () => {
  const secrets = new ServerSecrets(openDatabase(':memory:'), 'test-only-secret');

  it('round-trips and binds the purpose', () => {
    const sealed = secrets.seal('totp', 'JBSWY3DPEHPK3PXP');
    assert.equal(secrets.open('totp', sealed), 'JBSWY3DPEHPK3PXP');
    assert.equal(secrets.open('other', sealed), null);
  });

  it('rejects a truncated or altered tag', () => {
    const sealed = secrets.seal('totp', 'JBSWY3DPEHPK3PXP');
    const [v, iv, body, tag] = sealed.split('.') as [string, string, string, string];
    const raw = Buffer.from(tag, 'base64url');
    for (const n of [1, 4, 8, 12, 15]) assert.equal(secrets.open('totp', [v, iv, body, raw.subarray(0, n).toString('base64url')].join('.')), null, `${n}-byte tag`);
    const flipped = Buffer.from(raw);
    flipped[0] = (flipped[0] as number) ^ 1;
    assert.equal(secrets.open('totp', [v, iv, body, flipped.toString('base64url')].join('.')), null);
  });
});
