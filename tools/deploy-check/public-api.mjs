// Preflight for distributed mobile builds. Development and emulator builds use their own endpoints.
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const raw = process.env.EXPO_PUBLIC_VELTRIX_API_URL?.trim();
if (!raw || !/^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(raw)) {
  throw new Error('VELTRIX_API_URL must be a public HTTPS address.');
}
const address = new URL(raw);
const host = address.hostname.replace(/\.$/, '');
if (!host.includes('.') || isIP(host) || /(?:^|\.)(?:example\.(?:com|net|org)|invalid|localhost|local|test)$/.test(host)) {
  throw new Error('VELTRIX_API_URL must use a public DNS name.');
}
const base = raw.replace(/\/+$/, '');

async function read(path) {
  const response = await fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(45_000) });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  const envelope = await response.json();
  if (envelope?.ok !== true || !envelope.data) throw new Error(`${path}: invalid VeltriX response`);
  return envelope.data;
}

// A staging instance may need up to a minute to wake up.
for (let attempt = 1; ; attempt++) {
  try {
    const [health, config] = await Promise.all([read('/health'), read('/v1/config')]);
    if (health.status !== 'ok' || config.apiVersion !== 1 || !config.demo || !Array.isArray(config.pairs) || config.pairs.length === 0) {
      throw new Error('Incompatible VeltriX API.');
    }
    if (config.features?.registration !== true || config.features?.maintenance !== false) {
      throw new Error('Registration is unavailable in this deployment.');
    }
    console.log('Public VeltriX API is healthy, compatible and accepting registrations.');
    break;
  } catch (error) {
    if (attempt === 4) throw error;
    console.warn(error.message);
    await sleep(5_000);
  }
}
