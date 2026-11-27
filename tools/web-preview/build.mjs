// Builds tools/web-preview/dist/index.html: the app bundle + React, in one file.
//   node tools/web-preview/build.mjs [--api http://127.0.0.1:8080]
// Needs the esbuild binary (ESBUILD=/path/to/esbuild) and React 18/19 packages (REACT_DIR=dir with react, react-dom).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const api = process.argv.includes('--api') ? process.argv[process.argv.indexOf('--api') + 1] : 'http://127.0.0.1:8080';
// Where to find esbuild and React: environment variables, then packages installed next to this
// script (`npm install --no-save esbuild react@19.1.0 react-dom@19.1.0` in tools/web-preview), then
// the locations of the original development environment.
const local = join(here, 'node_modules');
const esbuild = process.env.ESBUILD ?? [join(local, '.bin/esbuild'), '/opt/npm-tools/node_modules/@esbuild/linux-x64/bin/esbuild'].find((p) => existsSync(p)) ?? 'esbuild';
const reactDir = process.env.REACT_DIR ?? [local, '/home/claude/.npm-global/lib/node_modules'].find((d) => existsSync(join(d, 'react/package.json'))) ?? local;
if (!existsSync(esbuild)) throw new Error(`esbuild not found at ${esbuild} (set ESBUILD)`);
const out = join(here, 'dist');
mkdirSync(out, { recursive: true });
const shim = (name) => join(here, 'shims', name);
const aliases = {
  react: shim('react.ts'),
  'react/jsx-runtime': shim('jsx-runtime.ts'),
  'react-native': shim('react-native.tsx'),
  'react-native-safe-area-context': shim('safe-area.tsx'),
  '@react-native-async-storage/async-storage': shim('async-storage.ts'),
  '@expo/vector-icons/MaterialIcons': shim('icons.tsx'),
  'expo-router': shim('expo-router.tsx'),
  'expo-status-bar': shim('expo-status-bar.tsx'),
  'expo-notifications': shim('expo-notifications.ts'),
  'expo-secure-store': shim('expo-secure-store.ts'),
  'expo-constants': shim('expo-constants.ts'),
  'expo-haptics': shim('expo-haptics.ts'),
  'expo-local-authentication': shim('expo-local-authentication.ts'),
};
execFileSync(esbuild, [
  join(here, 'main.tsx'), '--tsconfig-raw={}', '--bundle', '--format=iife', '--target=es2020', '--jsx=automatic', '--minify', '--loader:.png=dataurl', '--log-level=warning',
  ...Object.entries(aliases).map(([k, v]) => `--alias:${k}=${v}`),
  `--define:process.env.EXPO_PUBLIC_VELTRIX_API_URL=${JSON.stringify(api)}`, '--define:process.env.NODE_ENV="production"', '--define:process.env.EXPO_PUBLIC_PREVIEW_AS_APP="1"',
  `--outfile=${join(out, 'bundle.js')}`,
], { stdio: 'inherit' });
execFileSync(esbuild, [join(here, 'prelude.ts'), '--bundle', '--format=iife', '--minify', '--loader:.png=dataurl', '--log-level=warning', '--define:process.env.NODE_ENV="production"', `--outfile=${join(out, 'prelude.js')}`], { stdio: 'inherit', env: { ...process.env, NODE_PATH: reactDir } });
const page = readFileSync(join(here, 'page.html'), 'utf8');
const bundle = readFileSync(join(out, 'bundle.js'), 'utf8').replaceAll('</script', '<\\/script');
const prelude = readFileSync(join(out, 'prelude.js'), 'utf8');
// Replacer functions, not strings: in a replacement string `$$`, `$&`… are patterns, and the bundle
// is full of them (`$${amount}`), which silently dropped every dollar sign from the preview.
writeFileSync(join(out, 'index.html'), `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VeltriX</title></head><body>${page.replace('<!--REACT-->', () => `<script>${prelude}</script>`).replace('<!--BUNDLE-->', () => bundle)}</body></html>`);
console.log(`built ${join(out, 'index.html')} (${Math.round(bundle.length / 1024)} KB app) for API ${api}`);
