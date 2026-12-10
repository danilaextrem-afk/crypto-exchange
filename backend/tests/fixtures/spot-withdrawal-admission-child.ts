import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Decimal } from '../../src/common/decimal.ts';
import { Database } from '../../src/db/database.ts';
import { SandboxChain } from '../../src/funding/sandbox-chain.ts';
import { SandboxSpotWithdrawals } from '../../src/funding/sandbox-spot-withdrawals.ts';

const [directory = '', role, intentJson, wallet, rulesJson] = process.argv.slice(2);
assert.ok(directory && (role === 'holder' || role === 'contender') && intentJson && wallet && rulesJson);
const intent = JSON.parse(intentJson) as Parameters<SandboxSpotWithdrawals['admit']>[1];
const rules = JSON.parse(rulesJson) as Record<keyof Parameters<SandboxSpotWithdrawals['admit']>[2], string>;
const db = new Database(join(directory, 'spot.sqlite'));
const service = new SandboxSpotWithdrawals(db, new SandboxChain(), () => 1);
const admit = () => service.admit(wallet, intent, {
  minAmount: Decimal.parse(rules.minAmount), maxAmount: Decimal.parse(rules.maxAmount),
  dailyLimit: Decimal.parse(rules.dailyLimit), globalDailyLimit: Decimal.parse(rules.globalDailyLimit), fee: Decimal.parse(rules.fee),
});

const barrier = new Int32Array(new SharedArrayBuffer(4));
function waitFor(marker: string): void {
  const deadline = Date.now() + 8_000;
  while (!existsSync(join(directory, marker))) {
    assert.ok(Date.now() < deadline, 'missing barrier ' + marker);
    Atomics.wait(barrier, 0, 0, 5);
  }
}

try {
  let result;
  if (role === 'holder') {
    waitFor('contender-opened');
    // Keep the hold uncommitted until the other process proves SQLite refused its write.
    result = db.transaction(() => {
      const held = admit();
      assert.equal(held?.status, 'HELD');
      writeFileSync(join(directory, 'holder-uncommitted'), '');
      waitFor('contender-blocked');
      return held;
    });
  } else {
    writeFileSync(join(directory, 'contender-opened'), '');
    waitFor('holder-uncommitted');
    db.exec('PRAGMA busy_timeout = 0');
    assert.throws(admit, { errcode: 5 });
    writeFileSync(join(directory, 'contender-blocked'), '');
    db.exec('PRAGMA busy_timeout = 5000');
    result = admit();
  }
  process.stdout.write(JSON.stringify(result) + '\n');
} finally {
  db.close();
}
