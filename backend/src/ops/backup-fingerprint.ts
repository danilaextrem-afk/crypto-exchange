import { createHash } from 'node:crypto';
import { readSync } from 'node:fs';

/** Compute the digest of a freshly opened, read-only snapshot descriptor using bounded memory. */
export function sha256Snapshot(fd: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let read: number;
  while ((read = readSync(fd, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, read));
  return hash.digest('hex');
}
