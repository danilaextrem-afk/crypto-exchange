/**
 * Guards of the compliance layer: test providers stay out of production code, the DB holds no personal
 * data beyond the allowed fields (schema test), nothing helps a user appear elsewhere, the defaults are
 * restrictive, the public interface is the documented one.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import * as publicApi from '../src/compliance/index.ts';
import { ConfigError } from '../src/common/errors.ts';
import { silentLogger } from '../src/common/logger.ts';
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { addUser, ALLOWED, deliver, liveConfig, makeWorld, readyUser } from './compliance-support.ts';
import { InMemoryTestKycProvider } from './compliance-test-providers.ts';
import { TEST_ENV } from './e2e-support.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}
const sources = files(SRC).map((path) => ({ path: path.slice(SRC.length).replace(/\\/g, '/'), text: readFileSync(path, 'utf8') }));
const complianceSources = sources.filter((s) => s.path.startsWith('compliance/'));

describe('Test providers are test-only', () => {
  it('no file under src/ imports from tests/ or names a test provider', () => {
    const offenders = sources.filter((s) => /from '(\.\.?\/)+tests\//.test(s.text) || /compliance-test-providers|compliance-support|InMemoryTest(Kyc|Screening|GeoIp)Provider/.test(s.text)).map((s) => s.path);
    assert.deepEqual(offenders, []);
  });

  it('the public surface exports the Null providers only, no in-memory ones', () => {
    const names = Object.keys(publicApi);
    assert.ok(names.includes('NullKycProvider') && names.includes('NullScreeningProvider') && names.includes('NullGeoIpProvider'));
    assert.deepEqual(names.filter((n) => /InMemory|Fake|Mock|Stub|Test/i.test(n)), []);
    for (const provider of Object.values(publicApi.defaultProviders())) assert.equal(provider.kind, 'none');
  });

  it('production wiring refuses a provider of kind "test"', () => {
    const config = { ...loadConfig({ ...TEST_ENV, BYBIT_WS_URL: 'ws://127.0.0.1:1' }), nodeEnv: 'production' as const };
    assert.throws(() => createApp(config, { logger: silentLogger, complianceProviders: { kyc: new InMemoryTestKycProvider() } }), /test compliance provider/);
  });

  it('the app build config keeps live compliance off in production and refuses to switch it on', () => {
    assert.throws(() => loadConfig({ ...TEST_ENV, NODE_ENV: 'production', COMPLIANCE_LIVE_ENABLED: 'true' }), (e: unknown) => e instanceof ConfigError && /COMPLIANCE_LIVE_ENABLED/.test(e.message));
  });
});

describe('Defaults are restrictive and settings are validated', () => {
  it('with no settings: live off, nobody allowed, no limits, no providers, empty webhook secret', () => {
    const c = loadConfig({ ...TEST_ENV }).compliance;
    assert.ok(c !== undefined);
    assert.equal(c.liveEnabled, false);
    assert.deepEqual(c.allowedCountries, []);
    assert.deepEqual(c.deniedCountries, []);
    assert.equal(c.kycWebhookSecret, '');
    assert.equal(c.monitor.maxOrderNotional.toString(), '0');
    assert.equal(c.monitor.maxDailyNotional.toString(), '0');
    assert.equal(c.monitor.maxOrdersPerHour, 0);
    assert.deepEqual([c.kycProvider, c.screeningProvider, c.geoIpProvider], ['none', 'none', 'none']);
    assert.ok(c.screeningMaxAgeMs >= c.screeningIntervalMs);
  });

  it('rejects bad country codes, a short webhook secret, an unknown provider and inconsistent screening times', () => {
    const bad = (env: Record<string, string>, pattern: RegExp) => assert.throws(() => loadConfig({ ...TEST_ENV, ...env }), (e: unknown) => e instanceof ConfigError && pattern.test(e.message));
    bad({ COMPLIANCE_ALLOWED_COUNTRIES: 'AA,USA' }, /COMPLIANCE_ALLOWED_COUNTRIES/);
    bad({ COMPLIANCE_DENIED_COUNTRIES: '12' }, /COMPLIANCE_DENIED_COUNTRIES/);
    bad({ COMPLIANCE_KYC_WEBHOOK_SECRET: 'short' }, /COMPLIANCE_KYC_WEBHOOK_SECRET/);
    bad({ COMPLIANCE_KYC_PROVIDER: 'some-vendor' }, /COMPLIANCE_KYC_PROVIDER/);
    bad({ COMPLIANCE_SCREENING_INTERVAL_HOURS: '48', COMPLIANCE_SCREENING_MAX_AGE_HOURS: '24' }, /COMPLIANCE_SCREENING_MAX_AGE_HOURS/);
    const ok = loadConfig({ ...TEST_ENV, COMPLIANCE_ALLOWED_COUNTRIES: 'aa, bb', COMPLIANCE_DENIED_COUNTRIES: 'bb' }).compliance;
    assert.deepEqual(ok?.allowedCountries, ['AA', 'BB']);
    assert.deepEqual(ok?.deniedCountries, ['BB']);
  });

  it('retention periods are placeholders that the documentation and the example file say legal must set', () => {
    const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
    assert.match(example, /ЗАПОЛНИТЕЛ/);
    for (const key of ['KYC', 'AML', 'CONSENT', 'MONITORING']) assert.match(example, new RegExp(`^COMPLIANCE_RETENTION_${key}_DAYS=`, 'm'));
    assert.match(readFileSync(new URL('../src/compliance/config.ts', import.meta.url), 'utf8'), /PLACEHOLDERS/);
  });
});

describe('The documented public interface', () => {
  it('exports the gate, the actions and the helpers live trading needs', () => {
    assert.deepEqual([...publicApi.COMPLIANCE_ACTIONS], ['live.link_account', 'live.trade_spot', 'live.trade_derivatives']);
    for (const name of ['DenyAllGate', 'toPublicReasons', 'createCompliance', 'DenyAllMonitor', 'DENY_REASONS', 'defaultComplianceConfig'] as const) assert.ok(name in publicApi, name);
    const gate = new publicApi.DenyAllGate();
    assert.equal(gate.evaluate.length <= 3, true);
    const index = readFileSync(new URL('../src/compliance/index.ts', import.meta.url), 'utf8');
    assert.match(index.slice(0, index.indexOf('export ')), /evaluate\(userId: string, action: ComplianceAction, context\?: \{ ip\?: string \| null \}\): GateDecision/);
    assert.match(index.slice(0, index.indexOf('export ')), /no licence, provider contract or regulator approval/i);
  });

  it('the compliance module does not depend on the live-trading module', () => {
    assert.deepEqual(complianceSources.filter((s) => /live-trading/.test(s.text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''))).map((s) => s.path), []);
  });

  it('every compliance source file avoids the words the "no real trading" guard forbids', () => {
    assert.deepEqual(complianceSources.filter((s) => /withdraw|transfer\s*\(|wallet-balance|\bfetch\s*\(/i.test(s.text)).map((s) => s.path), []);
  });
});

describe('Nothing helps a user appear to be elsewhere', () => {
  it('the country comes from the KYC result only: no header, body field or user setting is read', () => {
    for (const s of complianceSources) {
      assert.ok(!/x-forwarded-for|x-real-ip|cf-connecting-ip|x-country|accept-language|timezone|geo[_-]?override|spoof|vpn|proxy/i.test(s.text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), `${s.path} reads or handles a client-controlled location hint`);
    }
    const routes = complianceSources.find((s) => s.path === 'compliance/compliance-routes.ts')?.text ?? '';
    assert.ok(!/reader\.(optional)?\w*\(\s*'(country|age|birth\w*|residence|location)'/i.test(routes));
    const gate = complianceSources.find((s) => s.path === 'compliance/standard-gate.ts')?.text ?? '';
    assert.ok(!/user_settings|display_name|settings/.test(gate), 'the gate never reads user-editable settings');
  });

  it('the GeoIP port can only refuse: an allow-listed IP country grants nothing and an unreadable address is not a refusal', () => {
    const port = complianceSources.find((s) => s.path === 'compliance/providers.ts')?.text ?? '';
    assert.match(port, /ONLY an additional deny signal/);
    const gate = complianceSources.find((s) => s.path === 'compliance/standard-gate.ts')?.text ?? '';
    assert.equal((gate.match(/allowedCountries/g) ?? []).length, 1, 'the allow-list is consulted once: for the KYC country');
  });
});

describe('Schema: no personal data beyond the allowed fields', () => {
  /** The complete list of columns the compliance tables may have. Adding a column means reviewing this list. */
  const ALLOWED_COLUMNS: Record<string, string[]> = {
    compliance_kyc: ['user_id', 'provider', 'provider_ref', 'status', 'requested_level', 'level', 'country', 'age_verified', 'reason_codes', 'started_at', 'decided_at', 'expires_at', 'last_event_at', 'updated_at'],
    compliance_screening: ['user_id', 'status', 'screened_at', 'provider', 'reference', 'lists_version', 'reason_codes', 'kyc_provider_ref'],
    compliance_cases: ['seq', 'id', 'user_id', 'kind', 'status', 'reason_codes', 'opened_at', 'opened_by', 'decided_at', 'decided_by', 'decision_reason_code'],
    compliance_decisions: ['seq', 'user_id', 'at', 'kind', 'outcome', 'actor', 'reason_codes', 'ref'],
    compliance_consents: ['user_id', 'doc_key', 'version', 'accepted_at', 'ip_hash'],
    compliance_webhook_events: ['provider', 'event_id', 'received_at'],
    compliance_monitor_events: ['seq', 'user_id', 'at', 'action', 'notional'],
    compliance_profiles: ['user_id', 'restricted_at', 'restricted_reason', 'erasure_requested_at', 'created_at'],
  };
  const FORBIDDEN_NAME = /name|birth|dob|age$|document|passport|licen[cs]e|id_number|national|ssn|tax|address|street|city|zip|postal|phone|email|mail|selfie|photo|image|face|biometric|ip$|ip_address|note|comment|free|text|message/i;

  it('the migration creates exactly these compliance tables and columns', () => {
    const db = openDatabase(':memory:');
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'compliance\\_%' ESCAPE '\\' ORDER BY name").map((t) => t.name);
    assert.deepEqual(tables, Object.keys(ALLOWED_COLUMNS).sort());
    for (const table of tables) {
      const columns = db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).map((c) => c.name);
      assert.deepEqual([...columns].sort(), [...(ALLOWED_COLUMNS[table] ?? [])].sort(), table);
      const bad = columns.filter((c) => FORBIDDEN_NAME.test(c) && !['age_verified', 'doc_key', 'ip_hash'].includes(c));
      assert.deepEqual(bad, [], `${table} has a column that looks personal`);
    }
    const versions = db.all<{ version: number }>('SELECT version FROM schema_migrations WHERE version = 27');
    assert.equal(versions.length, 1, 'migration number 27');
  });

  it('compliance tables carry no foreign key to users: the records outlive the account for their retention period', () => {
    const db = openDatabase(':memory:');
    for (const table of Object.keys(ALLOWED_COLUMNS)) assert.equal(db.all(`SELECT * FROM pragma_foreign_key_list('${table}')`).length, 0, table);
  });

  it('hostile provider payloads leave no document data, names, birth dates or free text in any compliance table or the audit trail', async () => {
    const w = makeWorld(liveConfig());
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', '203.0.113.200');
    const secret = ['Jane Q. Public', '1985-04-12', 'P1234567', '12 Example Street', 'jane@example.org', '+1 555 0100'];
    const { payload } = await deliver(w, userId, {
      status: 'APPROVED',
      level: 'L1',
      country: ALLOWED,
      ageVerified: true,
      reasonCodes: ['DOCUMENT_OK', ...secret],
      // fields a provider might send that the port must never carry
      ...({ name: secret[0], dateOfBirth: secret[1], documentNumber: secret[2], address: secret[3], email: secret[4], phone: secret[5], documentImage: 'data:image/png;base64,AAAA' } as object),
    });
    assert.ok(JSON.stringify(payload).includes('Jane'), 'the payload really carried the data');
    w.c.consents.accept(userId, [{ key: 'terms', version: 'draft-1' }], '203.0.113.200');
    const dump = [
      ...Object.keys(ALLOWED_COLUMNS).flatMap((t) => w.db.all(`SELECT * FROM ${t}`)),
      ...w.audit.recent({ limit: 1000 }),
    ];
    const text = JSON.stringify(dump);
    for (const value of [...secret, 'data:image', '203.0.113.200', 'DocumentNumber']) assert.ok(!text.includes(value), `found ${value}`);
    assert.ok(text.includes('DOCUMENT_OK'), 'a clean reason code is kept');
  });

  it('a ready user\'s rows hold only statuses, levels, codes, timestamps, a country code and hashes', async () => {
    const w = makeWorld(liveConfig());
    const userId = await readyUser(w);
    const row = w.db.get<Record<string, unknown>>('SELECT * FROM compliance_kyc WHERE user_id = ?', userId);
    assert.deepEqual(Object.fromEntries(Object.entries(row ?? {}).filter(([k]) => ['status', 'level', 'country', 'age_verified'].includes(k))), { status: 'APPROVED', level: 'L1', country: ALLOWED, age_verified: 1 });
    for (const [key, value] of Object.entries(row ?? {})) assert.ok(typeof value === 'number' || value === null || /^[A-Za-z0-9_.:\[\]",-]*$/.test(String(value)), `${key} is plain`);
  });
});
