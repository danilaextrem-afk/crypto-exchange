import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  FinancialEventChain,
  FinancialEventChainError,
  InMemoryChainStore,
  entryHash,
  genesisHash,
  replay,
  verifyChain,
  type ChainEntry,
  type CheckpointSigner,
  type JsonValue,
} from '../src/integrity/financial-event-chain.ts';

const CHAIN = 'sandbox-ledger-1';

// Ephemeral keys generated per test run: synthetic, never stored, never used for anything real.
function newSigner(): { signer: CheckpointSigner; publicKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    signer: { sign: (message) => sign(null, message, privateKey) },
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function setup(chainId = CHAIN) {
  const store = new InMemoryChainStore();
  let clock = 1_000;
  const chain = new FinancialEventChain({ chainId, store, now: () => clock });
  return { store, chain, tick: (ms = 1) => (clock += ms), setClock: (v: number) => (clock = v) };
}

function filled(n = 6) {
  const ctx = setup();
  for (let i = 1; i <= n; i++) {
    ctx.chain.append(`evt-${i}`, i % 2 === 0 ? 'ledger.debit' : 'ledger.credit', { account: `a${i % 3}`, amount: `${i}.50`, asset: 'USDT' });
    ctx.tick();
  }
  return ctx;
}

const copy = (store: InMemoryChainStore): ChainEntry[] => store.all().map((e) => ({ ...e }));
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof FinancialEventChainError ? e.code : `OTHER:${String(e)}`;
  }
  return undefined;
};
const reason = (r: ReturnType<typeof verifyChain>): string => (r.ok ? 'OK' : `${r.reason}@${r.seq}`);

describe('appending', () => {
  it('links every entry to the previous hash, starting at a genesis bound to the chain id', () => {
    const { store, chain } = filled(4);
    const entries = store.all();
    assert.equal(entries[0]?.prevHash, genesisHash(CHAIN));
    for (let i = 1; i < entries.length; i++) assert.equal(entries[i]?.prevHash, entries[i - 1]?.hash);
    assert.deepEqual(chain.head(), { seq: 4, hash: entries[3]?.hash });
    assert.notEqual(genesisHash('other'), genesisHash(CHAIN));
    assert.deepEqual(setup().chain.head(), { seq: 0, hash: genesisHash(CHAIN) });
  });

  it('hashes a canonical payload: key order does not matter, floats and undefined are refused', () => {
    const a = setup();
    const b = setup();
    a.chain.append('e', 'x.y', { a: 1, b: { c: '1', d: [1, 2] } });
    b.chain.append('e', 'x.y', { b: { d: [1, 2], c: '1' }, a: 1 });
    assert.equal(a.store.at(1)?.hash, b.store.at(1)?.hash);
    assert.equal(code(() => a.chain.append('f', 'x.y', { amount: 1.5 })), 'INVALID_EVENT');
    assert.equal(code(() => a.chain.append('f', 'x.y', { amount: Number.NaN })), 'INVALID_EVENT');
    assert.equal(code(() => a.chain.append('f', 'x.y', { v: undefined as unknown as JsonValue })), 'INVALID_EVENT');
    assert.equal(a.store.length(), 1);
  });

  it('refuses malformed events and writes nothing', () => {
    const { chain, store } = setup();
    assert.equal(code(() => chain.append('', 'x.y', {})), 'INVALID_EVENT');
    assert.equal(code(() => chain.append('e'.repeat(129), 'x.y', {})), 'INVALID_EVENT');
    assert.equal(code(() => chain.append('e', 'Bad Kind', {})), 'INVALID_EVENT');
    assert.equal(code(() => chain.append('e', '', {})), 'INVALID_EVENT');
    assert.equal(code(() => chain.append('e', 'x.y', { big: 'z'.repeat(20_000) })), 'INVALID_EVENT');
    let deep: JsonValue = 1;
    for (let i = 0; i < 12; i++) deep = [deep];
    assert.equal(code(() => chain.append('e', 'x.y', deep)), 'INVALID_EVENT');
    assert.equal(store.length(), 0);
    assert.equal(code(() => new FinancialEventChain({ chainId: '', store, now: () => 1 })), 'INVALID_EVENT');
  });

  it('is idempotent: the same event id and content is recorded once', () => {
    const { chain, store } = setup();
    const first = chain.append('dep-1', 'ledger.credit', { amount: '5', asset: 'USDT' });
    const again = chain.append('dep-1', 'ledger.credit', { asset: 'USDT', amount: '5' });
    assert.equal(first.duplicate, false);
    assert.equal(again.duplicate, true);
    assert.equal(again.entry.hash, first.entry.hash);
    assert.equal(store.length(), 1);
  });

  it('refuses a conflicting second version of the same event id', () => {
    const { chain, store } = setup();
    chain.append('dep-1', 'ledger.credit', { amount: '5' });
    assert.equal(code(() => chain.append('dep-1', 'ledger.credit', { amount: '6' })), 'EVENT_ID_CONFLICT');
    assert.equal(code(() => chain.append('dep-1', 'ledger.debit', { amount: '5' })), 'EVENT_ID_CONFLICT');
    assert.equal(store.length(), 1);
  });

  it('keeps idempotency across a restart (rebuilt from the store, not from memory)', () => {
    const { store } = filled(3);
    const restarted = new FinancialEventChain({ chainId: CHAIN, store, now: () => 9_999 });
    assert.equal(restarted.append('evt-2', 'ledger.debit', { account: 'a2', amount: '2.50', asset: 'USDT' }).duplicate, true);
    assert.equal(code(() => restarted.append('evt-2', 'ledger.debit', { amount: '999' })), 'EVENT_ID_CONFLICT');
    assert.equal(restarted.append('evt-4', 'ledger.credit', {}).entry.seq, 4);
    assert.equal(store.length(), 4);
  });

  it('refuses a clock that runs backwards', () => {
    const { chain, setClock, store } = setup();
    chain.append('e1', 'x.y', {});
    setClock(500);
    assert.equal(code(() => chain.append('e2', 'x.y', {})), 'CLOCK_REGRESSION');
    assert.equal(store.length(), 1);
  });

  it('refuses to continue on a store that already fails verification', () => {
    const { store } = filled(4);
    const broken = new InMemoryChainStore();
    for (const e of copy(store)) broken.append(e.seq === 2 ? { ...e, payload: '{"amount":"1000000"}' } : e);
    assert.equal(code(() => new FinancialEventChain({ chainId: CHAIN, store: broken, now: () => 1 })), 'STORE_INCONSISTENT');
  });
});

describe('verification detects tampering', () => {
  it('accepts an untouched chain, including an empty one', () => {
    const { store, chain } = filled(7);
    const result = verifyChain(CHAIN, store.all());
    assert.deepEqual(result, { ok: true, length: 7, head: chain.head().hash });
    assert.deepEqual(verifyChain(CHAIN, []), { ok: true, length: 0, head: genesisHash(CHAIN) });
  });

  it('detects a changed payload, kind, time, event id or hash', () => {
    const { store } = filled(5);
    for (const patch of [{ payload: '{"amount":"0.01"}' }, { kind: 'ledger.other' }, { at: 1_001 }, { eventId: 'evt-x' }, { hash: 'a'.repeat(64) }] as Array<Partial<ChainEntry>>) {
      const entries = copy(store);
      entries[2] = { ...(entries[2] as ChainEntry), ...patch };
      assert.equal(reason(verifyChain(CHAIN, entries)).split('@')[1], '3', JSON.stringify(patch));
      assert.notEqual(reason(verifyChain(CHAIN, entries)), 'OK');
    }
  });

  it('detects a removed, inserted, duplicated or reordered entry', () => {
    const { store } = filled(6);
    const removed = copy(store);
    removed.splice(2, 1);
    assert.equal(reason(verifyChain(CHAIN, removed)), 'BAD_SEQUENCE@3');
    const inserted = copy(store);
    inserted.splice(2, 0, { ...(inserted[1] as ChainEntry) });
    assert.notEqual(reason(verifyChain(CHAIN, inserted)), 'OK');
    const reordered = copy(store);
    [reordered[1], reordered[2]] = [reordered[2] as ChainEntry, reordered[1] as ChainEntry];
    assert.notEqual(reason(verifyChain(CHAIN, reordered)), 'OK');
    const doubled = [...copy(store), { ...(copy(store)[5] as ChainEntry) }];
    assert.notEqual(reason(verifyChain(CHAIN, doubled)), 'OK');
  });

  it('detects entries moved to a different chain id', () => {
    const { store } = filled(3);
    assert.equal(reason(verifyChain('another-chain', store.all())), 'BAD_PREV_HASH@1');
  });

  it('detects malformed records without throwing', () => {
    const { store } = filled(3);
    for (const bad of [null, {}, { ...(store.at(2) as ChainEntry), hash: 'short' }, { ...(store.at(2) as ChainEntry), at: 1.5 }]) {
      const entries: unknown[] = copy(store);
      entries[1] = bad;
      assert.equal(reason(verifyChain(CHAIN, entries as ChainEntry[])), 'MALFORMED@2');
    }
  });

  it('rejects a correctly hashed invalid payload and applies no events during replay', () => {
    const { store } = filled(2);
    const entries = copy(store);
    for (const payload of ['{', '{"amount":1.5}', '{"z":1,"a":2}']) {
      const unsigned = { ...entries[1]!, payload };
      entries[1] = { ...unsigned, hash: entryHash(CHAIN, unsigned) };
      assert.equal(reason(verifyChain(CHAIN, entries)), 'MALFORMED@2');
      let applied = 0;
      assert.equal(code(() => replay(CHAIN, entries, null, () => { applied += 1; return null; })), 'STORE_INCONSISTENT');
      assert.equal(applied, 0);
    }
  });

  it('detects a duplicate event id even when every hash is recomputed correctly', () => {
    // An attacker with write access appends a second credit under an id that was already used, and
    // computes valid hashes, so only the event-id rule can expose it.
    const { store } = filled(2);
    const entries = copy(store);
    const last = entries[1] as ChainEntry;
    const unsigned = { seq: 3, prevHash: last.hash, at: last.at, eventId: (entries[0] as ChainEntry).eventId, kind: 'ledger.credit', payload: '{"amount":"5"}' };
    entries.push({ ...unsigned, hash: entryHash(CHAIN, unsigned) });
    assert.equal(reason(verifyChain(CHAIN, entries)), 'DUPLICATE_EVENT_ID@3');
  });

  it('detects a time regression even when every hash is recomputed correctly', () => {
    const { store } = filled(2);
    const entries = copy(store);
    const last = entries[1] as ChainEntry;
    const unsigned = { seq: 3, prevHash: last.hash, at: last.at - 1, eventId: 'evt-late', kind: 'ledger.credit', payload: '{}' };
    entries.push({ ...unsigned, hash: entryHash(CHAIN, unsigned) });
    assert.equal(reason(verifyChain(CHAIN, entries)), 'TIME_REGRESSION@3');
  });
});

describe('signed checkpoints', () => {
  it('prove that the sealed history is still intact', () => {
    const { store, chain } = filled(5);
    const { signer, publicKeyPem } = newSigner();
    const cp = chain.checkpoint(signer);
    chain.append('later', 'ledger.credit', { amount: '1' });
    assert.equal(reason(verifyChain(CHAIN, store.all(), { checkpoints: [cp], publicKeyPem })), 'OK');
  });

  it('catch a truncated tail that plain verification accepts', () => {
    const { store, chain } = filled(6);
    const { signer, publicKeyPem } = newSigner();
    const cp = chain.checkpoint(signer);
    const truncated = copy(store).slice(0, 4);
    assert.equal(reason(verifyChain(CHAIN, truncated)), 'OK'); // documented limit without a checkpoint
    assert.equal(reason(verifyChain(CHAIN, truncated, { checkpoints: [cp], publicKeyPem })), 'TRUNCATED@6');
  });

  it('catch a rewritten and fully re-hashed history', () => {
    const { chain } = filled(5);
    const { signer, publicKeyPem } = newSigner();
    const cp = chain.checkpoint(signer);
    // The attacker rebuilds a self-consistent chain with one changed amount.
    const forgedStore = new InMemoryChainStore();
    const forged = new FinancialEventChain({ chainId: CHAIN, store: forgedStore, now: () => 1_000 });
    for (let i = 1; i <= 5; i++) forged.append(`evt-${i}`, i % 2 === 0 ? 'ledger.debit' : 'ledger.credit', { account: `a${i % 3}`, amount: i === 3 ? '0.01' : `${i}.50`, asset: 'USDT' });
    assert.equal(reason(verifyChain(CHAIN, forgedStore.all())), 'OK');
    assert.equal(reason(verifyChain(CHAIN, forgedStore.all(), { checkpoints: [cp], publicKeyPem })), 'CHECKPOINT_HEAD_MISMATCH@5');
  });

  it('reject a checkpoint signed by another key, an altered checkpoint, another chain, or a missing key', () => {
    const { store, chain } = filled(4);
    const { signer, publicKeyPem } = newSigner();
    const cp = chain.checkpoint(signer);
    const other = newSigner();
    assert.equal(reason(verifyChain(CHAIN, store.all(), { checkpoints: [cp], publicKeyPem: other.publicKeyPem })), 'BAD_CHECKPOINT_SIGNATURE@4');
    assert.equal(reason(verifyChain(CHAIN, store.all(), { checkpoints: [{ ...cp, seq: 3 }], publicKeyPem })), 'BAD_CHECKPOINT_SIGNATURE@3');
    assert.equal(reason(verifyChain(CHAIN, store.all(), { checkpoints: [{ ...cp, head: 'b'.repeat(64) }], publicKeyPem })), 'BAD_CHECKPOINT_SIGNATURE@4');
    assert.equal(reason(verifyChain(CHAIN, store.all(), { checkpoints: [{ ...cp, chainId: 'x' }], publicKeyPem })), 'CHECKPOINT_CHAIN_MISMATCH@4');
    assert.equal(reason(verifyChain(CHAIN, store.all(), { checkpoints: [cp] })), 'BAD_CHECKPOINT_SIGNATURE@0');
    assert.equal(reason(verifyChain(CHAIN, store.all(), { checkpoints: [cp], publicKeyPem: 'not a key' })), 'BAD_CHECKPOINT_SIGNATURE@0');
    assert.equal(reason(verifyChain(CHAIN, store.all(), { checkpoints: [{ ...cp, signature: 'zz' }], publicKeyPem })), 'BAD_CHECKPOINT_SIGNATURE@4');
  });

  it('seal an empty chain and support several checkpoints', () => {
    const ctx = setup();
    const { signer, publicKeyPem } = newSigner();
    const cp0 = ctx.chain.checkpoint(signer);
    assert.equal(cp0.seq, 0);
    ctx.chain.append('a', 'x.y', {});
    const cp1 = ctx.chain.checkpoint(signer);
    ctx.chain.append('b', 'x.y', {});
    assert.equal(reason(verifyChain(CHAIN, ctx.store.all(), { checkpoints: [cp0, cp1], publicKeyPem })), 'OK');
  });
});

describe('recovery without double posting', () => {
  interface Balances { [account: string]: bigint }
  const apply = (s: Balances, e: ChainEntry, p: JsonValue): Balances => {
    const { account, amount } = p as { account: string; amount: string };
    const units = BigInt(amount);
    return { ...s, [account]: (s[account] ?? 0n) + (e.kind === 'ledger.credit' ? units : -units) };
  };

  it('replays a verified chain to the same balances, and a re-delivered event changes nothing', () => {
    const { chain, store } = setup();
    chain.append('dep-1', 'ledger.credit', { account: 'a', amount: '100' });
    chain.append('wd-1', 'ledger.debit', { account: 'a', amount: '30' });
    // Recovery re-delivers events it is not sure were processed.
    assert.equal(chain.append('dep-1', 'ledger.credit', { account: 'a', amount: '100' }).duplicate, true);
    assert.equal(chain.append('wd-1', 'ledger.debit', { account: 'a', amount: '30' }).duplicate, true);
    const state = replay<Balances>(CHAIN, store.all(), {}, apply);
    assert.deepEqual(state, { a: 70n });
    // A restart reaches the same state.
    const restarted = new FinancialEventChain({ chainId: CHAIN, store, now: () => 9 });
    restarted.append('dep-1', 'ledger.credit', { account: 'a', amount: '100' });
    assert.deepEqual(replay<Balances>(CHAIN, store.all(), {}, apply), { a: 70n });
  });

  it('refuses to replay tampered history', () => {
    const { chain, store } = setup();
    chain.append('dep-1', 'ledger.credit', { account: 'a', amount: '100' });
    chain.append('dep-2', 'ledger.credit', { account: 'a', amount: '1' });
    const entries = copy(store);
    entries[0] = { ...(entries[0] as ChainEntry), payload: '{"account":"a","amount":"1000000"}' };
    assert.equal(code(() => replay<Balances>(CHAIN, entries, {}, apply)), 'STORE_INCONSISTENT');
  });

  it('refuses to replay a truncated history when a checkpoint is supplied', () => {
    const { chain, store } = setup();
    chain.append('dep-1', 'ledger.credit', { account: 'a', amount: '100' });
    chain.append('wd-1', 'ledger.debit', { account: 'a', amount: '100' });
    const { signer, publicKeyPem } = newSigner();
    const cp = chain.checkpoint(signer);
    // Cutting the debit would give the account its money back.
    assert.equal(code(() => replay<Balances>(CHAIN, copy(store).slice(0, 1), {}, apply, { checkpoints: [cp], publicKeyPem })), 'STORE_INCONSISTENT');
  });
});
