import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotLedger, SpotInsufficientFunds } from '../src/exchange/spot-ledger.ts';
import { sandboxTransfer, transferPayload } from '../src/exchange/spot-transfer.ts';

test('offline transfer binds two keys and both wallets, rolls back and survives restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-transfer-'));
  const path = join(dir, 'test.db');
  let db = openDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = generateKeyPairSync('ed25519'), reviewer = generateKeyPairSync('ed25519');
  const recipient = generateKeyPairSync('ed25519');
  const keys = new Map([['a', owner.publicKey], ['b', recipient.publicKey]]);
  let now = 100, open = true;
  const policy = { walletKey: (id: string) => keys.get(id), reviewerKey: reviewer.publicKey,
    now: () => now, halt: () => ({ isOpen: () => open }) };
  const intent = { id: '001', sender: 'a', recipient: 'b', asset: 'USDT', amount: '0.01', issuedAt: 100, expiresAt: 150 };
  const signatures = (request = intent) => {
    const bytes = Buffer.from(transferPayload(request));
    const signature = (key: typeof owner) => sign(null, bytes, key.privateKey).toString('hex');
    return [signature(owner), signature(reviewer)] as const;
  };
  const [a, b] = signatures();
  const send = () => sandboxTransfer(db, policy, intent, a, b);
  assert.throws(() => sandboxTransfer(db, policy, { ...intent, amount: '1' }, a, b), /signature/);
  assert.throws(() => sandboxTransfer(db, { ...policy, reviewerKey: owner.publicKey }, intent, a, a), /Independent/);
  assert.throws(() => sandboxTransfer(db, { ...policy, halt: () => null }, intent, a, b), /halted/);
  assert.throws(send, SpotInsufficientFunds);
  assert.equal(db.get('SELECT * FROM exchange_spot_transfers'), undefined);
  const ledger = new SpotLedger(db);
  ledger.issueSandbox('seed', 'a', 'USDT', '1');
  assert.throws(() => ledger.postBatch('sandbox-transfer:001', [{ asset: 'USDT', amount: '1',
    from: { accountId: 'a', bucket: 'AVAILABLE' }, to: { accountId: 'b', bucket: 'AVAILABLE' } }]), /approval/);
  now = 150;
  assert.throws(send, /window/);
  now = 101;
  const receipt = send();
  assert.throws(() => db.run('DELETE FROM exchange_spot_transfers'), /Immutable/);
  db.close();
  db = openDatabase(path);
  now = 999;
  open = false;
  assert.deepEqual(send(), receipt);
  const changed = { ...intent, amount: '1' };
  assert.throws(() => sandboxTransfer(db, policy, changed, ...signatures(changed)), /conflict/);
  const restored = new SpotLedger(db);
  assert.equal(restored.balance({ accountId: 'a', bucket: 'AVAILABLE' }, 'USDT'), '0.99');
  assert.equal(restored.balance({ accountId: 'b', bucket: 'AVAILABLE' }, 'USDT'), '0.01');
  assert.deepEqual(restored.reconcile(), []);
});
