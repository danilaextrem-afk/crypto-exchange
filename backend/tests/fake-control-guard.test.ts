import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isProductionEnv, startFakeControl } from '../src/dev/fake-control.ts';

const exchange = { pauseDeltas() {}, resumeDeltas() {}, movePrice() {} };

test('the fake-exchange control channel refuses to start in a production configuration', async () => {
  for (const env of [{ NODE_ENV: 'production' }, { APP_ENV: 'Production' }, { VELTRIX_ENV: 'production' }]) {
    assert.equal(isProductionEnv({ ...env, FAKE_CONTROL_PORT: '8095' }), true);
    await assert.rejects(startFakeControl({ ...env, FAKE_CONTROL_PORT: '8095' }, exchange), /production/);
  }
});

test('the control channel is off unless FAKE_CONTROL_PORT is set, and rejects a bad port', async () => {
  assert.equal(await startFakeControl({}, exchange), null);
  await assert.rejects(startFakeControl({ FAKE_CONTROL_PORT: 'abc' }, exchange), /port/);
});

test('production wiring cannot reach it: nothing outside src/dev imports src/dev, and the production entry never names it', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (path.endsWith(join('src', 'dev'))) continue;
        walk(path);
      } else if (name.endsWith('.ts') && /fake-control|dev\/run-fake|FAKE_CONTROL_PORT/.test(readFileSync(path, 'utf8'))) offenders.push(path);
    }
  };
  walk(join(import.meta.dirname, '..', 'src'));
  assert.deepEqual(offenders, []);
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.doesNotMatch(pkg.scripts.start ?? '', /dev\/|fake/);
});
