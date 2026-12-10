import { createHash, createPublicKey, verify } from 'node:crypto';
import type { Checkpoint } from '../integrity/financial-event-chain.ts';

const DIGEST = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;

export interface PairedRecoveryManifest {
  readonly version: 1;
  readonly tradingSha256: string;
  readonly controlSha256: string;
  readonly haltCheckpoint: Checkpoint;
}

export class PairedRecoveryError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

export function parseHaltCheckpoint(input: unknown): Checkpoint {
  if (!isRecord(input)) throw new PairedRecoveryError('INVALID_HALT_CHECKPOINT');
  const { chainId, seq, head, signature } = input;
  if (typeof chainId !== 'string' || chainId.length < 1 || chainId.length > 128 ||
      typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 ||
      typeof head !== 'string' || !DIGEST.test(head) ||
      typeof signature !== 'string' || !SIGNATURE.test(signature)) throw new PairedRecoveryError('INVALID_HALT_CHECKPOINT');
  return { chainId, seq, head, signature };
}

function parseManifest(input: unknown): PairedRecoveryManifest {
  if (!isRecord(input)) throw new PairedRecoveryError('INVALID_MANIFEST');
  const { version, tradingSha256, controlSha256, haltCheckpoint } = input;
  if (version !== 1 || typeof tradingSha256 !== 'string' || !DIGEST.test(tradingSha256) ||
      typeof controlSha256 !== 'string' || !DIGEST.test(controlSha256) || tradingSha256 === controlSha256) {
    throw new PairedRecoveryError('INVALID_MANIFEST');
  }
  return { version, tradingSha256, controlSha256, haltCheckpoint: parseHaltCheckpoint(haltCheckpoint) };
}

/** The external Ed25519 signer signs these bytes; the verifier hashes the same bytes for the independent pin. */
export function pairedManifestMessage(manifest: PairedRecoveryManifest): Buffer {
  const { version, tradingSha256, controlSha256, haltCheckpoint: { chainId, seq, head, signature } } = parseManifest(manifest);
  return Buffer.from(JSON.stringify(['veltrix/paired-sandbox-recovery', version, tradingSha256, controlSha256, chainId, seq, head, signature]), 'utf8');
}

export function pairedManifestSha256(manifest: PairedRecoveryManifest): string {
  return createHash('sha256').update(pairedManifestMessage(manifest)).digest('hex');
}

export function verifyPairedManifest(input: unknown, publicKeyPem: string, trustedSha256: string): PairedRecoveryManifest {
  if (!isRecord(input) || typeof input.signature !== 'string' || !SIGNATURE.test(input.signature)) {
    throw new PairedRecoveryError('INVALID_MANIFEST_SIGNATURE');
  }
  const manifest = parseManifest(input.manifest);
  if (pairedManifestSha256(manifest) !== trustedSha256) throw new PairedRecoveryError('MANIFEST_PIN_MISMATCH');
  let valid = false;
  try {
    const key = createPublicKey(publicKeyPem);
    valid = key.asymmetricKeyType === 'ed25519' &&
      verify(null, pairedManifestMessage(manifest), key, Buffer.from(input.signature, 'hex'));
  } catch {
    // Missing or malformed operator trust must fail closed.
  }
  if (!valid) throw new PairedRecoveryError('INVALID_MANIFEST_SIGNATURE');
  return manifest;
}
