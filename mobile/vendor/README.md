# vendor/

Security fixes for transitive dependencies of Expo SDK 54 that have no compatible patched release.
Each folder is the upstream fixed version, unchanged, with a thin wrapper that keeps the call shape
the old consumer expects. They are wired with `overrides` in `../package.json`.

| Package | Advisory | Consumer | Why vendored |
|---|---|---|---|
| decode-uri-component 0.5.1 | GHSA-qr28-fpjm-wq7f (high), GHSA-vcc3-ghjq-m6fr | query-string 7 ← expo-router 6 (in the app) | 0.5.x is ES-module only; query-string 7 uses `require()` |
| image-size 2.1.0 | GHSA-5p2g-fcmc-qvqq (high), GHSA-w3rx-r6r6-pgpr (high) | metro 0.83 (bundler, build time) | 2.x reads buffers only; Metro passes a file path |

Remove both when the project moves to an Expo SDK whose own dependencies are fixed
(`npm audit` without these overrides shows 0 high).
