/**
 * Static guard for src/custody/: this library only DECIDES and VERIFIES. It must not be able to reach a network,
 * serve a route, spawn a process, read key material from the environment, or be pulled into the DEMO/LIVE packages
 * by accident. The existing no-real-trading guards allow `custody/` to name withdrawals only because of this file.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
const strip = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const rel = (path: string): string => path.slice(SRC.length).replace(/\\/g, '/');
const custody = walk(join(SRC, 'custody')).map((path) => ({ path: rel(path), code: strip(readFileSync(path, 'utf8')) }));
const everything = walk(SRC).map((path) => ({ path: rel(path), code: strip(readFileSync(path, 'utf8')) }));

test('the custody library exists and is scanned', () => {
  assert.ok(custody.length >= 4, `found ${custody.length} files`);
});

test('no network, process or environment access inside src/custody', () => {
  const forbidden: Array<[RegExp, string]> = [
    [/from\s+['"]node:(?:http|https|http2|net|tls|dgram|dns|cluster|worker_threads|vm|inspector|repl)['"]/, 'network or code-loading module'],
    [/\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b/, 'network call'],
    [/\bprocess\.env\b|\bloadEnvFile\b/, 'environment access (keys must never be configured through the environment)'],
    [/\beval\s*\(|new\s+Function\s*\(/, 'dynamic code'],
    [/\bMath\.random\s*\(/, 'non-cryptographic randomness'],
    [/\bpattern\s*:\s*\/\^/, 'HTTP route pattern'],
    [/\bprivateKey\b.*\b(?:writeFile|appendFile|console\.|logger)/, 'private key written or logged'],
  ];
  for (const file of custody) {
    if (file.path === 'custody/signer-process.ts') continue; // the signer's own isolated process entry point is guarded by its own test
    for (const [pattern, what] of forbidden) assert.ok(!pattern.test(file.code), `${file.path}: ${what}`);
  }
});

test('custody never imports trading, DEMO, LIVE or HTTP layers; only funding sandbox modules and the app wiring may import custody', () => {
  for (const file of custody) {
    assert.ok(!/from\s+['"]\.\.\/(?:live-trading|demo-trading|api|futures|ai|community|websocket)\//.test(file.code), `${file.path} imports an application layer`);
    assert.ok(!/from\s+['"]\.\.\/exchange\/(?!spot-ledger\.ts)/.test(file.code), `${file.path} imports trading-core internals`);
  }
  const importers = everything.filter((f) => !f.path.startsWith('custody/') && /from\s+['"](?:\.\.?\/)+custody\//.test(f.code)).map((f) => f.path).sort();
  const allowed = ['funding/sandbox-spot-withdrawal-dispatch.ts', 'funding/sandbox-spot-withdrawals.ts'];
  for (const path of importers) assert.ok(allowed.includes(path), `${path} imports src/custody; extend this list only after review`);
});

test('no key material is committed under src/custody or its tests', () => {
  const files = [...walk(join(SRC, 'custody')), ...walk(fileURLToPath(new URL('./', import.meta.url)))];
  for (const path of files) {
    const text = readFileSync(path, 'utf8');
    assert.ok(!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text), `${path} contains a PEM private key`);
    assert.ok(!/\b(?:xprv|[5KL][1-9A-HJ-NP-Za-km-z]{50,51})[1-9A-HJ-NP-Za-km-z]{20,}\b/.test(text), `${path} looks like it holds a wallet secret`);
  }
});
