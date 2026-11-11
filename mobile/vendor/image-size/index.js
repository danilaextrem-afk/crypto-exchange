'use strict';
// VeltriX vendor copy: image-size 2.1.0 (MIT, see ./LICENSE) — fixes GHSA-5p2g-fcmc-qvqq and
// GHSA-w3rx-r6r6-pgpr (endless loops on crafted JXL/HEIF/ICNS files). Metro 0.83 (Expo SDK 54) calls
// image-size 1.x as `imageSize(pathOrBuffer)`; 2.x reads buffers only. This wrapper keeps the 1.x
// call shape: a path is read from disk, then the upstream 2.1.0 code measures it.
const fs = require('node:fs');
const upstream = require('./dist/cjs/index.js');

function imageSize(input) {
  const buffer = typeof input === 'string' ? fs.readFileSync(input) : input;
  return upstream.imageSize(buffer);
}

module.exports = imageSize;
module.exports.default = imageSize;
module.exports.imageSize = imageSize;
module.exports.types = upstream.types;
module.exports.disableTypes = upstream.disableTypes;
