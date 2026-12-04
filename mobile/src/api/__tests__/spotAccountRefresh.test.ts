import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startSpotAccountRefresh } from '../spotAccountRefresh';

async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await sleep(5); }
  assert.fail('Timed out waiting for refresh');
}

test('account refresh coalesces event bursts with one in-flight request and a periodic fallback', async () => {
  let calls = 0;
  let concurrent = 0;
  let maximum = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const refresh = startSpotAccountRefresh({ intervalMs: 70, minIntervalMs: 10,
    refresh: async () => {
      calls++; concurrent++; maximum = Math.max(concurrent, maximum);
      if (calls === 1) await pending;
      concurrent--;
    },
  });
  try {
    assert.equal(calls, 1);
    for (let i = 0; i < 50; i++) refresh.request();
    await sleep(20);
    assert.equal(calls, 1);
    release();
    await waitFor(() => calls === 2);
    assert.equal(maximum, 1);
    await waitFor(() => calls >= 3);
    assert.equal(maximum, 1);
  } finally { refresh.stop(); }
});

test('stop aborts an active private request and prevents late results from scheduling more work', async () => {
  let calls = 0;
  let signal!: AbortSignal;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const refresh = startSpotAccountRefresh({ intervalMs: 10, minIntervalMs: 5,
    refresh: async current => { calls++; signal = current; await pending; },
  });
  refresh.request();
  refresh.stop();
  assert.equal(signal.aborted, true);
  release();
  refresh.request();
  await sleep(40);
  assert.equal(calls, 1);
});

test('a failed refresh recovers automatically without overlapping requests', async () => {
  let calls = 0;
  const errors: unknown[] = [];
  const refresh = startSpotAccountRefresh({ intervalMs: 15, minIntervalMs: 5,
    refresh: async () => { if (++calls === 1) throw new Error('offline'); },
    onError: error => errors.push(error),
  });
  try {
    await waitFor(() => calls >= 2);
    assert.equal(errors.length, 1);
  } finally { refresh.stop(); }
});
