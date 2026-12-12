import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, type BigIntStats } from 'node:fs';

export function sameSnapshot(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && before.nlink === after.nlink;
}

export function fingerprintSnapshot(path: string, before: BigIntStats): string | null {
  const fd = openSync(path, 'r');
  try {
    if (!sameSnapshot(before, fstatSync(fd, { bigint: true }))) return null;
    const digest = sha256Snapshot(fd);
    return sameSnapshot(before, fstatSync(fd, { bigint: true })) ? digest : null;
  } finally { closeSync(fd); }
}

/** Compute the digest of a freshly opened, read-only snapshot descriptor using bounded memory. */
export function sha256Snapshot(fd: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let read: number;
  while ((read = readSync(fd, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, read));
  return hash.digest('hex');
}
