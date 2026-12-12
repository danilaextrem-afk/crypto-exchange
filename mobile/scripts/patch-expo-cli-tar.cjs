const { createRequire } = require('node:module');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const fromExpo = createRequire(require.resolve('expo/package.json'));
const cliManifestPath = fromExpo.resolve('@expo/cli/package.json');
const cli = JSON.parse(readFileSync(cliManifestPath, 'utf8'));
const sourcePath = join(cliManifestPath, '..', 'build', 'src', 'utils', 'npm.js');

// Expo SDK 54 passes a tar 7 Writable to pipeline. Tar 8 consumes an AsyncIterable.
const original = `    await pipeline(stream, transformStream, (0, _tar().extract)({
        cwd,
        filter,
        onentry: (0, _createFileTransform.createEntryResolver)(name),
        strip: strip ?? 1
    }, fileList));`;
const updated = `    await pipeline(stream, transformStream, async (input) => {
        await (0, _tar().extract)({
            input,
            cwd,
            filter,
            onEntry: (0, _createFileTransform.createEntryResolver)(name),
            strip: strip ?? 1
        }, fileList);
    });`;

if (cli.version !== '54.0.28') {
  throw new Error(`Review and remove the Expo tar adapter before upgrading @expo/cli (${cli.version}).`);
}
const source = readFileSync(sourcePath, 'utf8');
if (!source.includes(updated)) {
  if (source.split(original).length !== 2) {
    throw new Error('Expo CLI archive extraction changed. Review the tar adapter.');
  }
  writeFileSync(sourcePath, source.replace(original, updated));
}
