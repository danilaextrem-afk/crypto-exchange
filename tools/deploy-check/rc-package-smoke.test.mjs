import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./rc-package-smoke.sh', import.meta.url));
const bundle = '/_expo/static/js/web/entry-test.js';
const capabilities = Object.fromEntries(['deposits', 'funding', 'futures', 'spot', 'transfers', 'withdrawals'].map(key => [key, { state: 'CLOSED' }]));

async function runSmoke(overrides = {}) {
  const responses = {
    '/health': [200, 'application/json', JSON.stringify({ ok: true, data: { status: 'ok' } })],
    '/v1/exchange/availability': [200, 'application/json', JSON.stringify({ ok: true, data: { capabilities } })],
    '/manifest.webmanifest': [200, 'application/manifest+json', '{"display":"standalone"}'],
    '/': [200, 'text/html', `<script src="${bundle}"></script>`],
    [bundle]: [200, 'text/javascript; charset=utf-8', 'console.log("fixture");'],
    '/v1/ops/metrics': [404, 'application/json', '{}'],
    ...overrides,
  };
  const server = createServer((req, res) => {
    const [status, type, body] = responses[req.url] ?? [404, 'text/plain', 'missing'];
    res.writeHead(status, { 'content-type': type }).end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('bash', [script, `http://127.0.0.1:${server.address().port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { output += data; });
      child.on('error', reject);
      child.on('close', status => resolve({ status, output }));
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}
const respond = caps => [200, 'application/json', JSON.stringify({ ok: true, data: { capabilities: caps } })];

test('accepts a complete local package with closed financial capabilities', async () => {
  const result = await runSmoke();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /RC package smoke passed/);
});

test('rejects an enabled or missing financial capability', async () => {
  const available = { ...capabilities, withdrawals: { state: 'AVAILABLE' } };
  const { deposits: _, ...missing } = capabilities;
  for (const caps of [available, missing]) {
    assert.notEqual((await runSmoke({ '/v1/exchange/availability': respond(caps) })).status, 0);
  }
});

test('rejects an HTML fallback in place of a JavaScript asset', async () => {
  assert.notEqual((await runSmoke({ [bundle]: [200, 'text/html', '<html>fallback</html>'] })).status, 0);
});

test('rejects an exposed operator endpoint', async () => {
  assert.notEqual((await runSmoke({ '/v1/ops/metrics': [200, 'text/plain', 'metrics'] })).status, 0);
});
