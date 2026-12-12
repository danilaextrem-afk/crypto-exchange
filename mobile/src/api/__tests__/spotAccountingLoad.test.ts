import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSpotAccountingLoad } from '../spotAccountingLoad.ts';
import type { AccountingLoad } from '../spotAccountingLoad.ts';
import type { SpotAccountingReport } from '../spotAccountingEvidence.ts';

const unavailable: SpotAccountingReport = { kind: 'unavailable', reason: 'HISTORY_LIMIT' };
function fixture() {
  const states: AccountingLoad[] = [];
  const reads: { signal: AbortSignal; resolve: (value: SpotAccountingReport) => void; reject: (reason: Error) => void }[] = [];
  const loader = createSpotAccountingLoad(signal => new Promise((resolve, reject) => reads.push({ signal, resolve, reject })), state => states.push(state));
  return { loader, states, reads };
}
test('focus does not trigger a read; explicit requests are single-flight', async () => {
  const { loader, states, reads } = fixture();
  await loader.request();
  loader.start();
  assert.equal(reads.length, 0);
  const first = loader.request();
  await loader.request();
  assert.equal(reads.length, 1);
  assert.deepEqual(states, [{ kind: 'loading' }]);
  reads[0]!.resolve(unavailable);
  await first;
  assert.deepEqual(states.at(-1), { kind: 'ready', report: unavailable });
});
test('stop aborts and erases the previous result; refocus never auto-fetches', async () => {
  const { loader, states, reads } = fixture();
  loader.start();
  const first = loader.request();
  reads[0]!.resolve(unavailable);
  await first;
  loader.stop();
  assert.deepEqual(states.at(-1), { kind: 'idle' });
  loader.start();
  assert.equal(reads.length, 1);
});
test('late response cannot publish after stop or interfere with a new request', async () => {
  const { loader, states, reads } = fixture();
  loader.start();
  const old = loader.request();
  loader.stop();
  assert.equal(reads[0]!.signal.aborted, true);
  loader.start();
  const fresh = loader.request();
  reads[0]!.resolve(unavailable);
  await old;
  assert.deepEqual(states.at(-1), { kind: 'loading' });
  await loader.request();
  assert.equal(reads.length, 2);
  reads[1]!.resolve({ kind: 'unavailable', reason: 'HIDDEN_BALANCES' });
  await fresh;
  assert.deepEqual(states.at(-1), { kind: 'ready', report: { kind: 'unavailable', reason: 'HIDDEN_BALANCES' } });
});
test('failed refresh removes stale report and permits explicit retry', async () => {
  const { loader, states, reads } = fixture();
  loader.start();
  const first = loader.request();
  reads[0]!.resolve(unavailable);
  await first;
  const refresh = loader.request();
  assert.deepEqual(states.at(-1), { kind: 'loading' });
  reads[1]!.reject(Error('network'));
  await refresh;
  assert.deepEqual(states.at(-1), { kind: 'error' });
  const retry = loader.request();
  reads[2]!.resolve(unavailable);
  await retry;
  assert.deepEqual(states.at(-1), { kind: 'ready', report: unavailable });
});
test('late failure from a disposed account or pair cannot replace a new result', async () => {
  const old = fixture();
  old.loader.start();
  const oldRequest = old.loader.request();
  old.loader.stop();
  const next = fixture();
  next.loader.start();
  const nextRequest = next.loader.request();
  next.reads[0]!.resolve(unavailable);
  await nextRequest;
  old.reads[0]!.reject(Error('old failure'));
  await oldRequest;
  assert.deepEqual(old.states.at(-1), { kind: 'idle' });
  assert.deepEqual(next.states.at(-1), { kind: 'ready', report: unavailable });
});
