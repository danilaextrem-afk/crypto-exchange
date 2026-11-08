// Resolution rules that mimic Metro for the mobile logic tests:
//  - native/Expo packages map to small stubs (see ./stubs and the stages' INTEGRATION.md);
//  - extensionless relative imports resolve to .ts / .tsx / index.ts, as Metro does.
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const STUBS = {
  'react-native': './stubs/react-native.mjs',
  'expo-notifications': './stubs/expo-notifications.mjs',
  '@react-native-async-storage/async-storage': './stubs/async-storage.mjs',
};

export async function resolve(specifier, context, nextResolve) {
  if (specifier in STUBS) return { url: new URL(STUBS[specifier], import.meta.url).href, shortCircuit: true };
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
    const base = fileURLToPath(new URL(specifier, context.parentURL));
    if (!existsSync(base) || !/\.[cm]?[jt]sx?$/.test(base)) {
      for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
        if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
  }
  return nextResolve(specifier, context);
}
