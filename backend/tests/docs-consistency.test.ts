/**
 * The API documentation must describe exactly what the code implements: no missing and no invented
 * HTTP routes, the same WebSocket message types as the TypeScript contracts, every error code, and
 * the numbers the help center promises. The project documents may only name commands, settings and
 * files that exist.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { HELP_ARTICLES } from '../src/ai/help-center.ts';
import { REARM_MARGIN } from '../src/alerts/alerts-service.ts';
import { DEFAULT_SETTINGS } from '../src/accounts/accounts-service.ts';

const doc = readFileSync(new URL('../docs/API.md', import.meta.url), 'utf8');
// Routes live in http-api.ts and in the route modules it mounts (passkeys, LIVE trading via the mode router).
const httpSource = ['../src/api/http-api.ts', '../src/api/passkey-routes.ts', '../src/live-trading/live-routes.ts'].map((file) => readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n');
const contracts = readFileSync(new URL('../src/contracts/api-types.ts', import.meta.url), 'utf8');

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

describe('docs/API.md matches the code', () => {
  it('documents every HTTP route the server implements, and no others', () => {
    const implemented = [...httpSource.matchAll(/method: '(GET|POST|PATCH|DELETE)',\s*pattern: \/\^(.+?)\$\//g)].map(
      (m) => `${m[1]} ${(m[2] ?? '').replace(/\\\//g, '/').replace('([^/]+)', '{id}').replace('([a-z0-9/_-]{1,200})', '{path}')}`,
    );
    const headings = doc.split('\n').filter((line) => line.startsWith('### '));
    const documented = headings.flatMap((line) => [...line.matchAll(/`(GET|POST|PATCH|DELETE) (\/[^\s`?]*)/g)].map((m) => `${m[1]} ${m[2]}`));
    // Community routes are registered with route('GET', '/path', …) and moderate(…) (prefix /moderation) in community-routes.ts.
    const communitySource = readFileSync(new URL('../src/community/community-routes.ts', import.meta.url), 'utf8');
    const community = [...communitySource.matchAll(/\b(route|moderate)\('(GET|POST|PATCH|DELETE)', ([`'])(.+?)\3/g)].map(
      (m) => `${m[2]} /v1/community${m[1] === 'moderate' ? '/moderation' : ''}${(m[4] ?? '').replace('${ID}', '{id}')}`,
    );
    assert.ok(community.length >= 23, `parsed ${community.length} community routes`);
    assert.ok(implemented.length >= 40, `parsed ${implemented.length} routes from the code`);
    assert.deepEqual(sorted(documented.filter((d) => !d.includes('/v1/compliance') && !d.includes('/v1/admin/compliance'))), sorted([...implemented, ...community].filter((d) => !d.includes('/v1/compliance') && !d.includes('/v1/admin/compliance'))));
  });

  it('marks exactly the routes that need a session', () => {
    const routes = [...httpSource.matchAll(/method: '(GET|POST|PATCH|DELETE)',\s*pattern: \/\^(.+?)\$\/,\s*auth: (true|false)/g)].map((m) => ({
      route: `${m[1]} ${(m[2] ?? '').replace(/\\\//g, '/').replace('([^/]+)', '{id}').replace('([a-z0-9/_-]{1,200})', '{path}')}`,
      auth: m[3] === 'true',
    }));
    for (const { route, auth } of routes) {
      const heading = doc.split('\n').find((line) => line.startsWith('### ') && line.includes(`\`${route}\``)) ?? '';
      assert.equal(heading.includes('🔒'), auth, `${route} ${auth ? 'needs' : 'must not have'} the 🔒 mark`);
    }
  });

  it('documents every WebSocket server message type from the contracts, and no others', () => {
    const union = /export type WsServerMessage =([\s\S]*?);\n/.exec(contracts)?.[1] ?? '';
    const typed = [...union.matchAll(/type: '(\w+)'/g)].map((m) => m[1] ?? '');
    const section = doc.slice(doc.indexOf('**Сервер → клиент**'), doc.indexOf('Правила:'));
    const lines = section.split('\n');
    const body = lines.slice(lines.findIndex((l) => l.startsWith('|---')) + 1).filter((l) => l.startsWith('| `'));
    const documented = body.flatMap((l) => [...(l.split('|')[1] ?? '').matchAll(/`(\w+)`/g)].map((m) => m[1] ?? ''));
    assert.ok(typed.length >= 9);
    assert.deepEqual(sorted(documented), sorted(typed));
  });

  it('documents every error code the API can return', () => {
    const codes = [...(/export type ApiErrorCode =([\s\S]*?);/.exec(contracts)?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map((m) => m[1] ?? '');
    const missing = codes.filter((code) => !doc.includes(`\`${code}\``));
    assert.deepEqual(missing, []);
  });

  it('documents every user setting', () => {
    for (const name of Object.keys(DEFAULT_SETTINGS)) assert.ok(doc.includes(`\`${name}\``), name);
  });
});

describe('Help center articles match the code', () => {
  const text = (id: string) => HELP_ARTICLES.find((a) => a.id === id)?.body ?? '';
  it('the alert re-arm margin quoted to users is the one the server applies', () => {
    assert.equal(REARM_MARGIN.toString(), '0.005');
    assert.match(text('price-alerts'), /0,5%/);
  });
  it('every article has a unique id and some tags', () => {
    assert.equal(new Set(HELP_ARTICLES.map((a) => a.id)).size, HELP_ARTICLES.length);
    assert.ok(HELP_ARTICLES.every((a) => a.tags.length > 0 && a.body.length > 80));
  });
});

/** Project documents (README, docs/…): skipped when the backend is used without the rest of the project. */
const ROOT = new URL('../../', import.meta.url);
const PROJECT_DOCS = [
  'README.md',
  'docs/STATUS-1.0.md',
  'docs/FEATURES.md',
  'docs/ARCHITECTURE.md',
  'docs/LIMITATIONS.md',
  'docs/TEST-RESULTS.md',
  'docs/DEPLOYMENT.md',
  'docs/PLAN-1.0.md',
  'docs/integration/AI-CONTRACT.md',
  'backend/README.md',
  'backend/docs/API.md',
  'mobile/README.md',
  'tools/web-preview/README.md',
];
const projectPresent = existsSync(new URL('README.md', ROOT)) && existsSync(new URL('mobile/package.json', ROOT));

describe('Project documents name only what exists', { skip: projectPresent ? false : 'project root not present' }, () => {
  const docs = PROJECT_DOCS.map((path) => ({ path, text: readFileSync(new URL(path, ROOT), 'utf8') }));
  const scripts = (path: string) => Object.keys((JSON.parse(readFileSync(new URL(path, ROOT), 'utf8')) as { scripts: Record<string, string> }).scripts);
  const envKeys = (path: string) => [...readFileSync(new URL(path, ROOT), 'utf8').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1] ?? '');

  it('every `npm run …` command exists in backend/ or mobile/ package.json', () => {
    const known = new Set([...scripts('backend/package.json'), ...scripts('mobile/package.json')]);
    const unknown = docs.flatMap((d) => [...d.text.matchAll(/npm run ([a-z][a-z0-9:-]*)/g)].map((m) => m[1] ?? '').filter((name) => !known.has(name)).map((name) => `${d.path}: npm run ${name}`));
    assert.deepEqual(unknown, []);
  });

  it('every UPPER_CASE name is a real setting, error code or API value', () => {
    const errors = readFileSync(new URL('../src/common/errors.ts', import.meta.url), 'utf8');
    const known = new Set([
      ...envKeys('backend/.env.example'),
      ...envKeys('mobile/.env.example'),
      ...[...errors.matchAll(/^\s+([A-Z][A-Z0-9_]+): '/gm)].map((m) => m[1] ?? ''),
      ...[...contracts.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1] ?? ''),
      // WebSocket protocol error codes, and provider failure kinds as the API reports them (upper case).
      ...[...readFileSync(new URL('../src/websocket/ws-api-server.ts', import.meta.url), 'utf8').matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1] ?? ''),
      ...[...(/export type AiErrorKind = ([^;]+);/.exec(readFileSync(new URL('../src/ai/provider.ts', import.meta.url), 'utf8'))?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => (m[1] ?? '').toUpperCase()),
      // LIVE gate reasons and the compliance layer's deny reasons, as the LIVE API reports them.
      ...['gates.ts', 'access.ts', 'types.ts', 'orders.ts'].flatMap((f) => [...readFileSync(new URL(`../src/live-trading/${f}`, import.meta.url), 'utf8').matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1] ?? '')),
      ...[...readFileSync(new URL('../src/compliance/gate.ts', import.meta.url), 'utf8').matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1] ?? ''),
      // Switches of the development tools (dev:fake, tools/web-preview, tools/lint) and Node's own code.
      'FAKE_AI', 'FAKE_AI_DELAY_MS', 'E2E_DEBUG', 'ESBUILD', 'REACT_DIR', 'ESLINT_PATH', 'ERR_HTTP_REQUEST_TIMEOUT', 'NODE_USE_ENV_PROXY',
    ]);
    const unknown = docs.flatMap((d) => [...d.text.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])\b/g)].map((m) => m[1] ?? '').filter((name) => !known.has(name)).map((name) => `${d.path}: ${name}`));
    assert.deepEqual(sorted(unknown), []);
  });

  it('every relative link points to an existing file', () => {
    const broken = docs.flatMap((d) =>
      [...d.text.matchAll(/\]\((?!https?:|mailto:|#)([^)#\s]+)(?:#[^)]*)?\)/g)]
        .map((m) => m[1] ?? '')
        .filter((target) => !existsSync(new URL(target, new URL(d.path, ROOT))))
        .map((target) => `${d.path} → ${target}`),
    );
    assert.deepEqual(broken, []);
  });
});
