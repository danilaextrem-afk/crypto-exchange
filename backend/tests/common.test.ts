import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { backoffDelay } from '../src/common/backoff.ts';
import { ManualClock } from '../src/common/clock.ts';
import { createLogger, redact } from '../src/common/logger.ts';
import { KeyedMutex } from '../src/common/mutex.ts';
import { RateLimiter } from '../src/common/rate-limiter.ts';
import { Signal } from '../src/common/signal.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('backoffDelay', () => {
  const cfg = { baseMs: 1000, maxMs: 30_000 } as const;
  it('grows exponentially and is capped', () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6, 50].map((a) => backoffDelay(a, { ...cfg, jitter: 'none' }, () => 0.5)),
      [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000],
    );
  });
  it('full jitter stays within [0, cap]', () => {
    assert.equal(backoffDelay(3, { ...cfg, jitter: 'full' }, () => 0), 0);
    assert.equal(backoffDelay(3, { ...cfg, jitter: 'full' }, () => 1), 8000);
  });
  it('equal jitter stays within [cap/2, cap]', () => {
    assert.equal(backoffDelay(3, { ...cfg, jitter: 'equal' }, () => 0), 4000);
    assert.equal(backoffDelay(3, { ...cfg, jitter: 'equal' }, () => 1), 8000);
    assert.equal(backoffDelay(3, { ...cfg, jitter: 'equal' }, () => 7), 8000, 'random values are clamped');
  });
});

describe('RateLimiter', () => {
  it('allows a burst, then refills over time', () => {
    const clock = new ManualClock();
    const limiter = new RateLimiter({ capacity: 3, refillPerSec: 1, maxKeys: 10, now: () => clock.now() });
    assert.deepEqual([1, 2, 3].map(() => limiter.take('ip').allowed), [true, true, true]);
    const denied = limiter.take('ip');
    assert.equal(denied.allowed, false);
    assert.equal(denied.retryAfterMs, 1000);
    clock.advance(1000);
    assert.equal(limiter.take('ip').allowed, true);
    assert.equal(limiter.take('other').allowed, true, 'keys are independent');
  });
  it('keeps memory bounded by evicting the least recently used key', () => {
    const clock = new ManualClock();
    const limiter = new RateLimiter({ capacity: 1, refillPerSec: 1, maxKeys: 2, now: () => clock.now() });
    limiter.take('a');
    limiter.take('b');
    limiter.take('c');
    assert.equal(limiter.trackedKeys, 2);
  });
});

describe('KeyedMutex', () => {
  it('serialises work for the same key even across awaits', async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const task = (name: string) =>
      mutex.run('k', async () => {
        log.push(`${name}:start`);
        await sleep(5);
        log.push(`${name}:end`);
      });
    await Promise.all([task('a'), task('b'), task('c')]);
    assert.deepEqual(log, ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
    assert.equal(mutex.activeKeys, 0, 'no leaked keys');
  });
  it('runs different keys in parallel', async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const task = (key: string) =>
      mutex.run(key, async () => {
        log.push(`${key}:start`);
        await sleep(5);
        log.push(`${key}:end`);
      });
    await Promise.all([task('x'), task('y')]);
    assert.deepEqual(log.slice(0, 2), ['x:start', 'y:start']);
  });
  it('releases the lock when the task throws', async () => {
    const mutex = new KeyedMutex();
    await assert.rejects(mutex.run('k', () => Promise.reject(new Error('boom'))));
    assert.equal(await mutex.run('k', () => 42), 42);
  });
});

describe('Logger', () => {
  it('redacts secrets at any depth', () => {
    const out = redact({ authorization: 'Bearer abc', nested: { apiKey: 'k', API_SHARED_SECRET: 's', ok: 1 }, list: [{ password: 'p' }] });
    assert.deepEqual(out, {
      authorization: '[REDACTED]',
      nested: { apiKey: '[REDACTED]', API_SHARED_SECRET: '[REDACTED]', ok: 1 },
      list: [{ password: '[REDACTED]' }],
    });
  });
  it('writes structured JSON lines and honours the level', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'info', sink: (l) => lines.push(l), now: () => 0 });
    logger.debug('hidden');
    logger.child({ component: 'x' }).warn('shown', { token: 't', n: 1 });
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]!), { time: '1970-01-01T00:00:00.000Z', level: 'warn', msg: 'shown', component: 'x', token: '[REDACTED]', n: 1 });
  });
  it('serialises errors without stack traces', () => {
    const out = redact({ error: new Error('bad') }) as { error: Record<string, unknown> };
    assert.deepEqual(out.error, { name: 'Error', message: 'bad' });
  });
});

describe('Signal', () => {
  it('keeps notifying other listeners when one throws', () => {
    const errors: unknown[] = [];
    const signal = new Signal<number>((e) => errors.push(e));
    const seen: number[] = [];
    signal.subscribe(() => {
      throw new Error('x');
    });
    const off = signal.subscribe((v) => seen.push(v));
    signal.emit(1);
    off();
    signal.emit(2);
    assert.deepEqual(seen, [1]);
    assert.equal(errors.length, 2);
  });
});
