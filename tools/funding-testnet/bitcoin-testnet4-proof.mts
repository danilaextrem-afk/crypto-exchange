import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { OutboundHttp, type FetchLike } from '../../backend/src/common/outbound-http.ts';
import { readBitcoinTestnet4Output } from './bitcoin-testnet4.mts';

const origin = 'https://mempool.space';
const api = '/testnet4/api';
const second = 'https://blockstream.info';
const genesis = '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043';
const maxSats = 2_100_000_000_000_000n;
const hash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
const double = (bytes: Buffer) => sha(sha(bytes));
const display = (bytes: Buffer) => Buffer.from(bytes).reverse().toString('hex');

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unverified Bitcoin Testnet4 evidence');
}

/** Bound memory and preserve integer amounts. The txid excludes SegWit marker, flags and witness. */
export function decodeOutputEvidence(hex: string, txId: string) {
  requireProof(typeof hex === 'string' && hex.length <= 1_048_576 && hex.length % 2 === 0 && /^[a-f0-9]+$/.test(hex));
  const bytes = Buffer.from(hex, 'hex');
  let offset = 0;
  function take(n: number) {
    requireProof(n >= 0 && n <= bytes.length - offset);
    offset += n;
    return bytes.subarray(offset - n, offset);
  }
  function size() {
    const prefix = take(1)[0]!;
    if (prefix < 253) return prefix;
    requireProof(prefix !== 255);
    const n = prefix === 253 ? take(2).readUInt16LE() : take(4).readUInt32LE();
    requireProof(n >= (prefix === 253 ? 253 : 65536) && n <= bytes.length);
    return n;
  }
  const version = take(4);
  const witness = bytes[offset] === 0;
  if (witness) requireProof(take(2).readUInt16LE() === 256);
  const start = offset;
  const count = size();
  requireProof(count > 0 && count <= 10000);
  const inputs = [];
  for (let i = 0; i < count; i++) {
    const parent = display(take(32));
    const index = take(4).readUInt32LE();
    take(size());
    take(4);
    inputs.push({ parent, index });
  }
  const outputCount = size();
  requireProof(outputCount > 0 && outputCount <= 10000);
  const outputs = [];
  let total = 0n;
  for (let i = 0; i < outputCount; i++) {
    const value = take(8).readBigUInt64LE();
    total += value;
    requireProof(total <= maxSats);
    outputs.push({ value, script: take(size()) });
  }
  const body = bytes.subarray(start, offset);
  if (witness) {
    let present = false;
    for (let i = 0; i < count; i++) {
      const items = size();
      if (items) present = true;
      for (let j = 0; j < items; j++) take(size());
    }
    requireProof(present);
  }
  const lock = take(4);
  const stripped = Buffer.concat([version, body, lock]);
  // Reject ambiguous 64-byte Merkle leaves.
  requireProof(offset === bytes.length && stripped.length !== 64 && display(double(stripped)) === txId);
  return { inputs, outputs, total };
}

function checkInclusion(txId: string, height: number, anchor: string, headerHex: string, proofText: string) {
  requireProof(/^[a-f0-9]{160}$/.test(headerHex));
  const header = Buffer.from(headerHex, 'hex');
  requireProof(display(double(header)) === anchor);
  const proof = JSON.parse(proofText, (key: string, value: unknown, context?: { source: string }) => {
    if (key === 'pos' || key === 'block_height') requireProof(/^(0|[1-9][0-9]*)$/.test(context?.source ?? ''));
    return value;
  });
  requireProof(proof?.block_height === height && Number.isSafeInteger(proof.pos) && proof.pos > 0 &&
    Array.isArray(proof.merkle) && proof.merkle.length <= 32);
  let position = proof.pos;
  let current = Buffer.from(txId, 'hex').reverse();
  for (const digest of proof.merkle) {
    requireProof(hash(digest));
    const sibling = Buffer.from(digest, 'hex').reverse();
    if (position % 2) requireProof(!current.equals(sibling));
    current = double(Buffer.concat(position % 2 ? [sibling, current] : [current, sibling]));
    position = Math.floor(position / 2);
  }
  requireProof(position === 0 && current.equals(header.subarray(36, 68)));
}

/** Both pins must originate outside the queried provider. No credit or signing path. */
export async function proveTestnet4Output(txId: string, outputIndex: number, anchor: string,
  scriptSha256: string, fetchImpl?: FetchLike) {
  requireProof(hash(anchor) && hash(scriptSha256));
  const output = await readBitcoinTestnet4Output(txId, outputIndex, fetchImpl);
  requireProof(output.confirmed && output.blockHash === anchor);
  const http = new OutboundHttp({ rules: [{
    origin, methods: ['GET'], pathPrefixes: [api + '/tx/', api + '/block/', api + '/block-height/'],
  }, {
    origin: second, methods: ['GET'], pathPrefixes: [api + '/block-height/', api + '/blocks/tip/height'],
  }], timeoutMs: 6000, maxBytes: 1_048_576, fetchImpl });
  const read = async (path: string, maxBytes = 1_048_576, host = origin) => {
    const response = await http.request('GET', host + api + path, { maxBytes });
    requireProof(response.status === 200);
    return response.text.trim();
  };
  const [hex, header, proof] = await Promise.all([
    read('/tx/' + txId + '/hex'), read('/block/' + anchor + '/header', 200), read('/tx/' + txId + '/merkle-proof', 4096),
  ]);
  checkInclusion(txId, output.blockHeight, anchor, header, proof);
  const tx = decodeOutputEvidence(hex, txId);
  const selected = tx.outputs[outputIndex];
  requireProof(selected && selected.value > 0n && selected.value.toString() === output.amountSats &&
    selected.script.length > 0 && sha(selected.script).toString('hex') === scriptSha256);
  requireProof(tx.inputs.length <= 16);
  const parents = new Map<string, ReturnType<typeof decodeOutputEvidence>>();
  const spent = new Set<string>();
  let totalIn = 0n;
  for (const { parent, index } of tx.inputs) {
    const outpoint = parent + ':' + index;
    requireProof(parent !== '0'.repeat(64) && !spent.has(outpoint));
    spent.add(outpoint);
    let source = parents.get(parent);
    if (!source) {
      source = decodeOutputEvidence(await read('/tx/' + parent + '/hex'), parent);
      parents.set(parent, source);
    }
    const input = source.outputs[index];
    requireProof(input);
    totalIn += input.value;
    requireProof(totalIn <= maxSats);
  }
  requireProof(totalIn >= tx.total);
  const heightPath = '/block-height/' + output.blockHeight;
  const [firstGenesis, secondGenesis, firstBlock, secondBlock, tipText] = await Promise.all([
    read('/block-height/0', 128), read('/block-height/0', 128, second),
    read(heightPath, 128), read(heightPath, 128, second), read('/blocks/tip/height', 64, second),
  ]);
  const tip = Number(tipText);
  requireProof(firstGenesis === genesis && secondGenesis === genesis && firstBlock === anchor && secondBlock === anchor &&
    /^[1-9][0-9]{0,9}$/.test(tipText) && tip <= 0xffffffff && tip >= output.blockHeight);
  const confirmations = Math.min(output.confirmations, tip - output.blockHeight + 1);
  return { ...output, confirmations, scriptSha256, transactionFeeSats: (totalIn - tx.total).toString() };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [tx, index, block, script] = process.argv.slice(2);
    requireProof(process.argv.length === 6 && tx && index && /^(0|[1-9][0-9]*)$/.test(index) && block && script);
    console.log(JSON.stringify(await proveTestnet4Output(tx, Number(index), block, script)));
  } catch {
    console.error(JSON.stringify({ state: 'UNVERIFIED' }));
    process.exitCode = 1;
  }
}
