import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import {
  PROOF_LIMITATIONS,
  ProofOfReservesError,
  assessReserves,
  buildLiabilityTree,
  fromAtomic,
  sameSnapshot,
  toAtomic,
  verifyInclusion,
  type InclusionProof,
  type LiabilityEntry,
  type PublishedRoot,
  type TreeContext,
} from '../src/reserves/proof-of-reserves.ts';

const CTX: TreeContext = { asset: 'USDT', decimals: 6, checkpoint: 'cp-2026-12-05T00:00Z' };
const d = (s: string): Decimal => Decimal.parse(s);

/** Deterministic nonces so that tests are reproducible. */
const nonceFor = (id: string): Uint8Array => createHash('sha256').update(`test-nonce/${id}`).digest();

function entries(n: number): LiabilityEntry[] {
  return Array.from({ length: n }, (_, i) => ({ accountId: `acct-${i}`, balance: d(`${i * 7 + 1}.${String(i).padStart(2, '0')}`) }));
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof ProofOfReservesError && e.code === code, code);
}

describe('amount conversion', () => {
  it('is exact and refuses anything finer than the asset precision', () => {
    assert.equal(toAtomic(d('1.5'), 6), 1_500_000n);
    assert.equal(toAtomic(d('0.000001'), 6), 1n);
    expectCode(() => toAtomic(d('0.0000001'), 6), 'NOT_REPRESENTABLE');
    expectCode(() => toAtomic(d('-1'), 6), 'NEGATIVE_BALANCE');
    expectCode(() => toAtomic(d('9'.repeat(40)), 6), 'SUM_OVERFLOW');
  });

  it('round-trips through atomic units', () => {
    for (const s of ['0', '1', '0.000001', '123456.789', '10']) {
      assert.equal(fromAtomic(toAtomic(d(s), 6), 6).toString(), d(s).toString());
    }
    assert.equal(fromAtomic(5n, 0).toString(), '5');
  });
});

describe('liability tree', () => {
  it('publishes the exact total and leaf count and no account identifiers', () => {
    const list = entries(5);
    const tree = buildLiabilityTree(CTX, list, { nonceFor });
    const total = list.reduce((acc, e) => acc.add(e.balance), Decimal.ZERO);
    assert.equal(tree.root.totalLiabilities, total.toString());
    assert.equal(tree.root.leafCount, 5);
    assert.match(tree.root.rootHash, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(tree.root), /acct-/);
  });

  it('is deterministic for fixed nonces and independent of input order', () => {
    const list = entries(9);
    const a = buildLiabilityTree(CTX, list, { nonceFor });
    const b = buildLiabilityTree(CTX, [...list].reverse(), { nonceFor });
    assert.deepEqual(a.root, b.root);
  });

  it('uses fresh random nonces by default, so two snapshots of the same data differ', () => {
    const list = entries(3);
    assert.notEqual(buildLiabilityTree(CTX, list).root.rootHash, buildLiabilityTree(CTX, list).root.rootHash);
  });

  it('handles an empty book with a zero total', () => {
    const tree = buildLiabilityTree(CTX, []);
    assert.equal(tree.root.totalLiabilities, '0');
    assert.equal(tree.root.leafCount, 0);
    assert.equal(tree.proofFor('anyone'), undefined);
  });

  it('refuses invalid snapshots instead of returning a partial tree', () => {
    expectCode(() => buildLiabilityTree(CTX, [{ accountId: 'a', balance: d('1') }, { accountId: 'a', balance: d('2') }]), 'DUPLICATE_ACCOUNT');
    expectCode(() => buildLiabilityTree(CTX, [{ accountId: 'a', balance: d('-1') }]), 'NEGATIVE_BALANCE');
    expectCode(() => buildLiabilityTree(CTX, [{ accountId: 'a', balance: d('0.0000001') }]), 'NOT_REPRESENTABLE');
    expectCode(() => buildLiabilityTree(CTX, [{ accountId: '', balance: d('1') }]), 'INVALID_INPUT');
    expectCode(() => buildLiabilityTree(CTX, [{ accountId: 'a', balance: d('1') }], { nonceFor: () => new Uint8Array(8) }), 'WEAK_NONCE');
    expectCode(() => buildLiabilityTree({ ...CTX, asset: '' }, []), 'INVALID_INPUT');
    expectCode(() => buildLiabilityTree({ ...CTX, decimals: -1 }, []), 'INVALID_INPUT');
    // Each balance fits below 2^120 atomic units (about 1.33e36), their sum does not.
    const huge = d('700000000000000000000000000000');
    expectCode(
      () => buildLiabilityTree({ ...CTX, decimals: 6 }, [{ accountId: 'a', balance: huge }, { accountId: 'b', balance: huge }]),
      'SUM_OVERFLOW',
    );
  });
});

describe('inclusion proofs', () => {
  for (const n of [1, 2, 3, 4, 5, 7, 8, 9, 33, 100]) {
    it(`every account verifies in a tree of ${n}`, () => {
      const list = entries(n);
      const tree = buildLiabilityTree(CTX, list, { nonceFor });
      for (const e of list) {
        const proof = tree.proofFor(e.accountId);
        assert.ok(proof, e.accountId);
        assert.deepEqual(verifyInclusion(tree.root, e.accountId, e.balance, proof), { ok: true }, `${e.accountId} of ${n}`);
      }
    });
  }

  const list = entries(11);
  const tree = buildLiabilityTree(CTX, list, { nonceFor });
  const victim = list[4] as LiabilityEntry;
  const proof = tree.proofFor(victim.accountId) as InclusionProof;
  const failure = (root: PublishedRoot, id: string, balance: Decimal, p: InclusionProof): string => {
    const result = verifyInclusion(root, id, balance, p);
    return result.ok ? 'OK' : result.reason;
  };

  it('rejects a smaller balance (the operator cannot under-count a customer who checks)', () => {
    assert.equal(failure(tree.root, victim.accountId, victim.balance.sub(d('0.000001')), proof), 'ROOT_MISMATCH');
  });

  it('rejects another account id, a wrong nonce, and an absent account', () => {
    assert.equal(failure(tree.root, 'acct-0', victim.balance, proof), 'ROOT_MISMATCH');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, { ...proof, nonce: 'ab'.repeat(32) }), 'ROOT_MISMATCH');
    assert.equal(tree.proofFor('not-a-customer'), undefined);
  });

  it('rejects a tampered sibling hash, sum or side', () => {
    const steps = proof.path.map((s) => ({ ...s }));
    const tamper = (i: number, patch: Partial<(typeof steps)[number]>): InclusionProof => ({
      ...proof,
      path: steps.map((s, j) => (j === i ? { ...s, ...patch } : s)),
    });
    assert.equal(failure(tree.root, victim.accountId, victim.balance, tamper(0, { hash: 'f'.repeat(64) })), 'ROOT_MISMATCH');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, tamper(1, { sum: String(BigInt((steps[1] as { sum: string }).sum) + 1n) })), 'ROOT_MISMATCH');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, tamper(0, { side: (steps[0] as { side: string }).side === 'L' ? 'R' : 'L' })), 'ROOT_MISMATCH');
  });

  it('rejects negative and oversized sibling sums (the classic cancel-out attack)', () => {
    const forged = (sum: string): InclusionProof => ({ ...proof, path: proof.path.map((s, i) => (i === 0 ? { ...s, sum } : s)) });
    assert.equal(failure(tree.root, victim.accountId, victim.balance, forged('-5')), 'MALFORMED');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, forged(String(1n << 121n))), 'INVALID_SUM');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, forged('1e3')), 'MALFORMED');
  });

  it('rejects truncated and extended paths', () => {
    assert.equal(failure(tree.root, victim.accountId, victim.balance, { ...proof, path: proof.path.slice(1) }), 'WRONG_PATH_LENGTH');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, { ...proof, path: [...proof.path, proof.path[0] as never] }), 'WRONG_PATH_LENGTH');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, { ...proof, path: [] }), 'WRONG_PATH_LENGTH');
  });

  it('rejects malformed proofs and roots instead of throwing', () => {
    assert.equal(failure(tree.root, victim.accountId, victim.balance, { nonce: 'zz', path: proof.path }), 'MALFORMED');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, { nonce: 'ab', path: proof.path }), 'MALFORMED'); // < 16 bytes
    assert.equal(failure(tree.root, '', victim.balance, proof), 'MALFORMED');
    assert.equal(failure(tree.root, victim.accountId, victim.balance, { ...proof, path: proof.path.map((s) => ({ ...s, hash: 'xyz' })) }), 'MALFORMED');
    assert.equal(failure({ ...tree.root, leafCount: 0 }, victim.accountId, victim.balance, proof), 'MALFORMED');
    assert.equal(failure({ ...tree.root, rootHash: 'nope' }, victim.accountId, victim.balance, proof), 'MALFORMED');
    assert.equal(failure(tree.root, victim.accountId, d('0.0000001'), proof), 'MALFORMED'); // finer than the asset allows
    assert.equal(failure(tree.root, victim.accountId, d('-1'), proof), 'MALFORMED');
  });

  it('rejects an altered published root (total, count, checkpoint, asset, hash) via its digest', () => {
    const altered: PublishedRoot[] = [
      { ...tree.root, totalLiabilities: '1' },
      { ...tree.root, leafCount: tree.root.leafCount + 1 },
      { ...tree.root, checkpoint: 'cp-other' },
      { ...tree.root, asset: 'USDC' },
      { ...tree.root, rootHash: '0'.repeat(64) },
    ];
    for (const root of altered) assert.notEqual(failure(root, victim.accountId, victim.balance, proof), 'OK');
    assert.equal(failure({ ...tree.root, totalLiabilities: '1' }, victim.accountId, victim.balance, proof), 'DIGEST_MISMATCH');
  });

  it('cannot be replayed against another asset or another checkpoint', () => {
    const otherAsset = buildLiabilityTree({ ...CTX, asset: 'USDC' }, list, { nonceFor });
    const otherCheckpoint = buildLiabilityTree({ ...CTX, checkpoint: 'cp-next' }, list, { nonceFor });
    assert.equal(failure(otherAsset.root, victim.accountId, victim.balance, proof), 'ROOT_MISMATCH');
    assert.equal(failure(otherCheckpoint.root, victim.accountId, victim.balance, proof), 'ROOT_MISMATCH');
    assert.notEqual(otherAsset.root.rootHash, tree.root.rootHash);
    assert.notEqual(otherCheckpoint.root.rootHash, tree.root.rootHash);
  });

  it('does not let an inner node pass for a leaf (domain separation)', () => {
    // Treat the sibling of the first step as if it were a customer leaf with its own sum: the
    // attacker has no nonce that makes `leaf(id, sum)` equal that inner hash.
    const first = proof.path[0] as { hash: string; sum: string };
    const shortened: InclusionProof = { nonce: proof.nonce, path: proof.path.slice(1) };
    const result = verifyInclusion(tree.root, victim.accountId, fromAtomic(BigInt(first.sum), 6), shortened);
    assert.equal(result.ok, false);
  });

  it('a proof leaks no other account identifier', () => {
    assert.doesNotMatch(JSON.stringify(proof), /acct-/);
  });

  it('a single-account tree verifies with an empty path and rejects any extra step', () => {
    const one = buildLiabilityTree(CTX, [{ accountId: 'solo', balance: d('3') }], { nonceFor });
    const p = one.proofFor('solo') as InclusionProof;
    assert.equal(p.path.length, 0);
    assert.deepEqual(verifyInclusion(one.root, 'solo', d('3'), p), { ok: true });
    assert.equal(failure(one.root, 'solo', d('3'), { ...p, path: [{ hash: '0'.repeat(64), sum: '0', side: 'R' }] }), 'WRONG_PATH_LENGTH');
  });
});

describe('snapshot identity', () => {
  it('sameSnapshot compares the fingerprint, not only the claimed fields', () => {
    const a = buildLiabilityTree(CTX, entries(3), { nonceFor }).root;
    const b = buildLiabilityTree(CTX, entries(3), { nonceFor }).root;
    assert.equal(sameSnapshot(a, b), true);
    assert.equal(sameSnapshot(a, { ...b, digest: '0'.repeat(64) }), false);
    assert.equal(sameSnapshot(a, buildLiabilityTree(CTX, entries(4), { nonceFor }).root), false);
  });
});

describe('reserve assessment', () => {
  const tree = buildLiabilityTree(CTX, entries(6), { nonceFor });
  const liabilities = d(tree.root.totalLiabilities);
  const base = { asset: 'USDT', checkpoint: CTX.checkpoint, reserves: liabilities, ledgerLiability: liabilities };

  it('is SOLVENT at exactly 1:1 and when reserves exceed liabilities', () => {
    const exact = assessReserves(tree.root, base);
    assert.equal(exact.state, 'SOLVENT');
    if (exact.state === 'SOLVENT') assert.equal(exact.margin.toString(), '0');
    const surplus = assessReserves(tree.root, { ...base, reserves: liabilities.add(d('0.5')) });
    assert.equal(surplus.state, 'SOLVENT');
    if (surplus.state === 'SOLVENT') assert.equal(surplus.margin.toString(), '0.5');
  });

  it('is INSOLVENT by the exact shortfall, even one atomic unit', () => {
    const r = assessReserves(tree.root, { ...base, reserves: liabilities.sub(d('0.000001')) });
    assert.equal(r.state, 'INSOLVENT');
    if (r.state === 'INSOLVENT') assert.equal(r.margin.toString(), '-0.000001');
  });

  it('fails closed on every mismatch: never SOLVENT without matching asset, checkpoint and ledger', () => {
    const reason = (e: typeof base): string => {
      const r = assessReserves(tree.root, e);
      return r.state === 'UNVERIFIED' ? r.reason : r.state;
    };
    assert.equal(reason({ ...base, asset: 'USDC' }), 'ASSET_MISMATCH');
    assert.equal(reason({ ...base, checkpoint: 'cp-stale' }), 'CHECKPOINT_MISMATCH');
    assert.equal(reason({ ...base, reserves: d('-1') }), 'INVALID_AMOUNT');
    assert.equal(reason({ ...base, ledgerLiability: d('-1') }), 'INVALID_AMOUNT');
    // A tree that omits an account no longer matches the ledger, so a big reserve cannot hide it.
    assert.equal(reason({ ...base, reserves: liabilities.mul(d('1000')), ledgerLiability: liabilities.add(d('0.000001')) }), 'TREE_LEDGER_MISMATCH');
    assert.equal(reason({ ...base, ledgerLiability: liabilities.sub(d('0.000001')) }), 'TREE_LEDGER_MISMATCH');
  });

  it('refuses a root with a modified digest or malformed amount even when the ledger claim matches', () => {
    for (const root of [{ ...tree.root, digest: '0'.repeat(64) }, { ...tree.root, totalLiabilities: 'invalid' }]) {
      assert.deepEqual(assessReserves(root, base), { state: 'UNVERIFIED', reason: 'INVALID_ROOT', limitations: PROOF_LIMITATIONS });
    }
  });

  it('always carries the limitations, including on UNVERIFIED', () => {
    for (const e of [base, { ...base, asset: 'USDC' }, { ...base, reserves: Decimal.ZERO }]) {
      assert.deepEqual(assessReserves(tree.root, e).limitations, PROOF_LIMITATIONS);
    }
    assert.ok(PROOF_LIMITATIONS.length >= 5);
    assert.ok(Object.isFrozen(PROOF_LIMITATIONS));
    assert.ok(PROOF_LIMITATIONS.some((l) => /not prove that the wallets exist or are controlled/.test(l)));
  });
});
