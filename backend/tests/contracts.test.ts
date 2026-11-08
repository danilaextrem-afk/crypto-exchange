import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const source = readFileSync(new URL('../src/contracts/api-types.ts', import.meta.url), 'utf8');

describe('API contracts shared with the mobile app', () => {
  it('mobile-types/veltrix-api.ts is an exact copy of src/contracts/api-types.ts', () => {
    assert.equal(readFileSync(new URL('../mobile-types/veltrix-api.ts', import.meta.url), 'utf8'), source);
  });

  const inApp = new URL('../../mobile/src/api/contracts.ts', import.meta.url);
  it('mobile/src/api/contracts.ts is an exact copy too', { skip: existsSync(inApp) ? false : 'mobile folder not present' }, () => {
    assert.equal(readFileSync(inApp, 'utf8'), source, 'run: cp backend/src/contracts/api-types.ts mobile/src/api/contracts.ts');
  });

  it('contains types only (safe to copy into React Native)', () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /^\s*(import|export\s+(const|function|class|let|var|default|enum))\b/m);
  });
});
