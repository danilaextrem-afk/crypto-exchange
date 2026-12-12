import { readTransferManifest, type TransferManifest } from './spot-transfer-evidence.ts';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { verifyChain, type ChainEntry, type Checkpoint } from '../src/integrity/financial-event-chain.ts';
import { fingerprintSnapshot, sameSnapshot } from '../src/ops/backup-fingerprint.ts';
import {
  PairedRecoveryError, pairedManifestMessage, pairedManifestSha256, parseHaltCheckpoint, verifyPairedManifest,
  type PairedRecoveryManifest,
} from '../src/ops/paired-recovery-manifest.ts';
import { SCOPES } from '../src/safety/emergency-halt.ts';
import { readSandboxHaltSnapshot, SANDBOX_HALT_READ_SQL, SANDBOX_HALT_SCHEMA } from '../src/safety/sandbox-halt-store.ts';
import { inspectSpotOfflineRestore } from './spot-offline-restore-preflight.ts';
import { offlinePath } from './spot-reconcile-report.ts';

function inspectControlCopy(path: string, checkpoint: Checkpoint, publicKeyPem: string): void {
  const uri = pathToFileURL(path);
  uri.searchParams.set('mode', 'ro');
  uri.searchParams.set('immutable', '1');
  const db = new DatabaseSync(uri, { readOnly: true, allowExtension: false });
  const reference = new DatabaseSync(':memory:', { allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN');
    const integrity = db.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') throw new PairedRecoveryError('CONTROL_INTEGRITY_FAILED');

    reference.exec(SANDBOX_HALT_SCHEMA);
    const schema = (connection: DatabaseSync) => connection.prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name",
    ).all();
    if (JSON.stringify(schema(db)) !== JSON.stringify(schema(reference))) throw new PairedRecoveryError('CONTROL_SCHEMA_MISMATCH');

    const entries = db.prepare(SANDBOX_HALT_READ_SQL).all(null, null) as unknown as ChainEntry[];
    const verified = verifyChain(checkpoint.chainId, entries, { checkpoints: [checkpoint], publicKeyPem });
    const last = entries.at(-1);
    if (!verified.ok || !last || last.seq !== checkpoint.seq || last.hash !== checkpoint.head) {
      throw new PairedRecoveryError('CONTROL_CHECKPOINT_MISMATCH');
    }

    const snapshot = readSandboxHaltSnapshot(last);
    const quiescent = SCOPES.every(scope => snapshot.scopes?.[scope]?.halted === true && snapshot.scopes[scope].release === null);
    if (!quiescent) throw new PairedRecoveryError('CONTROL_NOT_QUIESCENT');
  } finally {
    reference.close();
    db.close();
  }
}

function inspectPair(tradingCopy: string, controlCopy: string, checkpoint: Checkpoint, publicKeyPem: string,
  expected?: PairedRecoveryManifest, transfers?: TransferManifest): PairedRecoveryManifest {
  const tradingArgs = ['--offline-copy', tradingCopy];
  const controlArgs = ['--offline-copy', controlCopy];
  const trading = offlinePath(tradingArgs);
  const control = offlinePath(controlArgs);
  if (trading === control) throw new PairedRecoveryError('ARCHIVES_MUST_BE_DISTINCT');
  const tradingBefore = statSync(trading, { bigint: true });
  const controlBefore = statSync(control, { bigint: true });
  const tradingSha256 = fingerprintSnapshot(trading, tradingBefore);
  const controlSha256 = fingerprintSnapshot(control, controlBefore);
  if (tradingSha256 === null || controlSha256 === null) throw new PairedRecoveryError('ARCHIVE_CHANGED');
  if (expected !== undefined && (tradingSha256 !== expected.tradingSha256 || controlSha256 !== expected.controlSha256)) {
    throw new PairedRecoveryError('ARCHIVE_DIGEST_MISMATCH');
  }

  inspectControlCopy(control, checkpoint, publicKeyPem);
  const accounting = inspectSpotOfflineRestore(tradingArgs, tradingSha256, transfers);
  if (accounting.decision !== 'GO') throw new PairedRecoveryError('TRADING_PREFLIGHT_FAILED');
  if (offlinePath(tradingArgs) !== trading || offlinePath(controlArgs) !== control ||
      !sameSnapshot(tradingBefore, statSync(trading, { bigint: true })) ||
      !sameSnapshot(controlBefore, statSync(control, { bigint: true }))) throw new PairedRecoveryError('ARCHIVE_CHANGED');

  return { version: 1, tradingSha256, controlSha256, haltCheckpoint: checkpoint };
}

function readSmallText(path: string): string {
  const fd = openSync(path, 'r');
  try {
    if (!fstatSync(fd).isFile()) throw new PairedRecoveryError('INVALID_ATTESTATION_FILE');
    const buffer = Buffer.alloc(16_385);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) return buffer.subarray(0, length).toString('utf8');
      length += read;
    }
    throw new PairedRecoveryError('INVALID_ATTESTATION_FILE');
  } finally { closeSync(fd); }
}

function main(args: string[]): void {
  const evidence = args.at(-4) === '--transfer-manifest' && args.at(-2) === '--manifest-sha256'
    ? args.splice(-4) : undefined;
  const [mode, trading, control, proof, key, pin] = args;
  if (!trading || !control || !proof || !key ||
      !((mode === 'prepare' && args.length === 5) || (mode === 'verify' && args.length === 6 && /^[0-9a-f]{64}$/.test(pin ?? '')))) {
    console.error('Usage: sandbox-paired-restore-preflight prepare TRADING_COPY CONTROL_COPY CHECKPOINT_JSON PUBLIC_KEY'
      + '\n       sandbox-paired-restore-preflight verify TRADING_COPY CONTROL_COPY SEALED_MANIFEST_JSON PUBLIC_KEY TRUSTED_MANIFEST_SHA256'
      + '\nOptional suffix for both modes: --transfer-manifest FILE --manifest-sha256 DIGEST');
    process.exitCode = 2;
    return;
  }
  try {
    const transfers = evidence ? readTransferManifest(evidence[1]!, evidence[3]!) : undefined;
    const proofJson: unknown = JSON.parse(readSmallText(proof));
    const publicKeyPem = readSmallText(key);
    if (mode === 'prepare') {
      const manifest = inspectPair(trading, control, parseHaltCheckpoint(proofJson), publicKeyPem, undefined, transfers);
      console.log(JSON.stringify({ manifest, manifestSha256: pairedManifestSha256(manifest),
        signingMessageBase64: pairedManifestMessage(manifest).toString('base64') }));
    } else {
      const expected = verifyPairedManifest(proofJson, publicKeyPem, pin!);
      inspectPair(trading, control, expected.haltCheckpoint, publicKeyPem, expected, transfers);
      console.log(JSON.stringify({ decision: 'GO', manifestSha256: pin, haltSequence: expected.haltCheckpoint.seq }));
    }
  } catch (error) {
    console.log(JSON.stringify({ decision: 'NO-GO', reason: error instanceof PairedRecoveryError ? error.code : 'UNREADABLE_RECOVERY_INPUT' }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main(process.argv.slice(2));
