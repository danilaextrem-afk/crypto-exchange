// Checks the Node.js version before any script runs. Plain JavaScript on purpose: it must work even
// where TypeScript files cannot be loaded.
//
// Why these versions:
//  - the npm scripts run .ts files with Node's built-in type stripping: available from 22.6 (OFF
//    unless --experimental-strip-types is passed, which the scripts do), on by default from 22.18;
//  - the database uses the built-in node:sqlite module, available without a flag from 22.13.0 and,
//    on the 23 line, from 23.4.0.
// Minimum is therefore 22.13.0 (23.x: 23.4.0). Verified in development only on 22.23.4.
import { pathToFileURL } from 'node:url';

export const MINIMUM = [22, 13, 0];
const MINIMUM_PER_MAJOR = { 22: [22, 13, 0], 23: [23, 4, 0] };

/** Returns null when the version is supported, otherwise a human-readable reason. */
export function checkNodeVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return `Cannot parse Node.js version "${version}"`;
  const actual = match.slice(1, 4).map(Number);
  if (actual[0] >= 24) return null;
  const minimum = MINIMUM_PER_MAJOR[actual[0]] ?? MINIMUM;
  for (let i = 0; i < 3; i++) {
    if (actual[i] > minimum[i]) return null;
    if (actual[i] < minimum[i]) {
      return `Node.js ${version} is too old: ${minimum.join('.')} or newer is required (22.18+ recommended).`;
    }
  }
  return null;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problem = checkNodeVersion(process.version);
  if (problem !== null) {
    process.stderr.write(`${problem}\nНужен Node.js ${MINIMUM.join('.')} или новее (рекомендуется 22.18+). Проверка: node -v\n`);
    process.exit(1);
  }
}
