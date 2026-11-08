// ESLint check of the whole project, runnable offline:
//   ESLINT_PATH=/path/to/node_modules/eslint node tools/lint/run.mjs
// (or with eslint installed where Node can resolve it). Rules: every core rule ESLint marks as
// "recommended" (the @eslint/js recommended set). They run on the JavaScript that the project's own
// TypeScript (backend/node_modules/typescript) emits, comments kept, so the TS/TSX sources need no
// typescript-eslint. NOT covered here: typescript-eslint and eslint-plugin-react-hooks rules — for the
// app run `npx expo lint` in mobile/ (needs internet once to install eslint-config-expo).
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const ts = require(join(root, 'backend/node_modules/typescript'));
const eslintDir = process.env.ESLINT_PATH ?? dirname(require.resolve('eslint/package.json'));
const { ESLint } = await import(pathToFileURL(join(eslintDir, 'lib/api.js')).href);
const { builtinRules } = await import(pathToFileURL(join(eslintDir, 'lib/unsupported-api.js')).href);

const out = mkdtempSync(join(tmpdir(), 'veltrix-lint-'));
let files = 0;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (['node_modules', 'dist', 'screens'].includes(name)) continue;
    if (statSync(path).isDirectory()) {
      walk(path);
      continue;
    }
    const rel = relative(root, path);
    const target = join(out, rel).replace(/\.(tsx?|mjs)$/, '.js');
    if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) {
      const result = ts.transpileModule(readFileSync(path, 'utf8'), {
        fileName: path,
        compilerOptions: {
          target: ts.ScriptTarget.ES2023,
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
          // Backend: imports kept as written (verbatimModuleSyntax, like backend/tsconfig.json).
          // App and tools: imports used only as types are dropped, as Babel does in Expo; unused
          // imports there are reported by tsc (noUnusedLocals) in `npm run typecheck`.
          verbatimModuleSyntax: rel.startsWith('backend'),
          removeComments: false,
          rewriteRelativeImportExtensions: true,
          allowImportingTsExtensions: true,
        },
      });
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, result.outputText);
      files += 1;
    } else if (name.endsWith('.mjs')) {
      mkdirSync(dirname(target), { recursive: true });
      cpSync(path, target);
      files += 1;
    }
  }
}
for (const dir of ['backend/src', 'backend/tests', 'backend/scripts', 'mobile/src', 'mobile/app', 'tools']) walk(join(root, dir));

const recommended = Object.fromEntries([...builtinRules].filter(([, rule]) => rule.meta?.docs?.recommended === true).map(([name]) => [name, 'error']));
const shared = ['console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'structuredClone', 'URL', 'URLSearchParams', 'fetch', 'Headers', 'Request', 'Response', 'AbortController', 'AbortSignal', 'TextEncoder', 'TextDecoder', 'WebSocket', 'performance', 'crypto', 'FormData', 'Blob', 'atob', 'btoa', 'globalThis', 'process'];
const globals = (names) => Object.fromEntries(names.map((g) => [g, 'readonly']));
const browser = ['window', 'document', 'navigator', 'localStorage', 'getComputedStyle', 'ResizeObserver', 'HTMLElement', 'requestAnimationFrame', 'cancelAnimationFrame', 'alert'];
// Placeholder so `eslint-disable … react-hooks/…` comments resolve; the real plugin is not run here.
const reactHooks = { rules: { 'exhaustive-deps': { meta: { schema: false }, create: () => ({}) }, 'rules-of-hooks': { meta: { schema: false }, create: () => ({}) } } };
const tests = ['describe', 'it', 'test', 'expect', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'jest'];

const eslint = new ESLint({
  cwd: out,
  overrideConfigFile: true,
  overrideConfig: [
    { files: ['**/*.js'], languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals([...shared, 'Buffer', 'setImmediate', 'clearImmediate']) }, rules: recommended },
    { files: ['mobile/**/*.js'], plugins: { 'react-hooks': reactHooks }, linterOptions: { reportUnusedDisableDirectives: 'off' }, languageOptions: { globals: globals([...shared, '__DEV__', 'requestAnimationFrame', 'cancelAnimationFrame', 'navigator', 'alert']) } },
    { files: ['mobile/**/__tests__/**/*.js', 'tools/mobile-tests/shim-selfcheck.js'], languageOptions: { globals: globals([...shared, '__DEV__', ...tests]) } },
    { files: ['tools/web-preview/**/*.js'], plugins: { 'react-hooks': reactHooks }, languageOptions: { globals: globals([...shared, ...browser, 'Buffer']) } },
  ],
});
const results = await eslint.lintFiles(['**/*.js']);
const formatter = await eslint.loadFormatter('stylish');
const text = (await formatter.format(results)).replaceAll(`${out}/`, '');
const errors = results.reduce((n, r) => n + r.errorCount, 0);
const warnings = results.reduce((n, r) => n + r.warningCount, 0);
rmSync(out, { recursive: true, force: true });
if (text.trim() !== '') console.log(text);
console.log(`ESLint ${ESLint.version}: ${files} files, ${Object.keys(recommended).length} recommended core rules — ${errors} errors, ${warnings} warnings`);
process.exit(errors + warnings === 0 ? 0 : 1);
