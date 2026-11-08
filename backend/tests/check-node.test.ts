import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkNodeVersion } from '../scripts/check-node.mjs';

describe('Node.js version guard', () => {
  it('accepts versions with unflagged node:sqlite and type stripping', () => {
    for (const v of ['v22.13.0', 'v22.16.0', 'v22.18.0', 'v22.23.4', 'v23.4.0', 'v24.1.0', 'v25.0.0']) assert.equal(checkNodeVersion(v), null, v);
  });
  it('rejects older versions with a clear message', () => {
    for (const v of ['v22.12.0', 'v22.9.0', 'v23.3.0', 'v20.18.0', 'v18.20.4']) assert.match(String(checkNodeVersion(v)), /too old/, v);
  });
  it('reports an unparsable version', () => {
    assert.match(String(checkNodeVersion('banana')), /Cannot parse/);
  });
});
