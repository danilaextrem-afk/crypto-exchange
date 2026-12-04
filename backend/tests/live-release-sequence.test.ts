import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { acceptLiveReleaseSequence } from '../src/live-trading/release-sequence.ts';

test('policy sequence and content survive restart, scoped to the venue environment', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'veltrix-live-policy-'));
  const path = join(scratch, 'policy.sqlite');
  const first = 'a'.repeat(64);
  const second = 'b'.repeat(64);
  let db = openDatabase(path);
  try {
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 2, second), true);
    db.close();
    db = openDatabase(path);
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 1, first), false);
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 2, first), false);
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 2, second), true);
    assert.equal(acceptLiveReleaseSequence(db, 'mainnet', 1, first), true);
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 3, first), true);
  } finally {
    db.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
