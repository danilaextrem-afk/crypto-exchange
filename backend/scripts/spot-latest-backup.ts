import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BACKUP_NAME, verifyBackup } from '../src/ops/backup.ts';

function latest(dir: string) {
  return readdirSync(dir).filter(name => BACKUP_NAME.test(name)).sort().at(-1);
}

function inspect(dir: string, maxAgeSeconds: number) {
  const name = latest(dir);
  if (!name) return { status: 'missing', name: null, verification: 'skipped' };
  const stamp = name.slice(8, 23);
  const iso = stamp.replace(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3T$4:$5:$6.000Z');
  const time = Date.parse(iso);
  const validTime = Number.isFinite(time) && new Date(time).toISOString() === iso;
  const ageSeconds = validTime ? Math.floor((Date.now() - time) / 1000) : null;
  const freshness = ageSeconds === null || ageSeconds < 0 ? 'invalid-clock' : ageSeconds > maxAgeSeconds ? 'stale' : 'fresh';
  const file = join(dir, name);
  const details = { name, ageSeconds, maxAgeSeconds, freshness };
  try {
    const before = lstatSync(file, { bigint: true });
    if (!before.isFile()) throw new Error('Expected a regular archive file');
    verifyBackup(file, { requireSpot: true });
    const after = lstatSync(file, { bigint: true });
    if (latest(dir) !== name || before.dev !== after.dev || before.ino !== after.ino ||
        before.ctimeNs !== after.ctimeNs || before.size !== after.size) throw new Error('Archive changed during verification');
    return { ...details, status: freshness === 'fresh' ? 'ok' : freshness, verification: 'passed' };
  } catch (error) {
    return { ...details, status: 'unverified', verification: 'failed', error: String(error) };
  }
}

const [dir, seconds, ...rest] = process.argv.slice(2);
if (!dir || !seconds || !/^\d+$/.test(seconds) || !Number.isSafeInteger(Number(seconds)) || rest.length) {
  console.log(JSON.stringify({ status: 'usage', usage: 'npm run backup:health -- <archive-directory> <max-age-seconds>' }));
  process.exitCode = 2;
} else {
  try {
    const report = inspect(dir, Number(seconds));
    console.log(JSON.stringify(report));
    process.exitCode = report.status === 'ok' ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({ status: 'unavailable', verification: 'skipped', error: String(error) }));
    process.exitCode = 1;
  }
}
