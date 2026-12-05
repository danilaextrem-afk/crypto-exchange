import { pathToFileURL } from 'node:url';
import { Decimal } from '../../backend/src/common/decimal.ts';
import { OutboundHttp } from '../../backend/src/common/outbound-http.ts';
import type { FetchLike } from '../../backend/src/common/outbound-http.ts';

const ORIGIN = 'https://mempool.space';
const API = '/testnet4/api';
const HASH = /^[0-9a-f]{64}$/;
const UNSIGNED = /^(?:0|[1-9][0-9]*)(?![\s\S])/;
const MAX_INDEX = 0xffffffff;
const MAX_SATOSHIS = 2_100_000_000_000_000;
const SATOSHIS_PER_BTC = Decimal.fromInt(100_000_000);

type JsonObject = Record<string, unknown>;

export type Testnet4Output = {
  network: 'bitcoin-testnet4';
  txId: string;
  outputIndex: number;
  amountSats: string;
  amountBtc: string;
} & (
  { confirmed: false; confirmations: 0; blockHeight: null; blockHash: null }
  | { confirmed: true; confirmations: number; blockHeight: number; blockHash: string }
);

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function boundedInteger(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function parseTransaction(text: string): JsonObject | null {
  try {
    const data: unknown = JSON.parse(text, (key: string, value: unknown, context?: { source: string }) => {
      // Check the original JSON token before JavaScript can round a fractional value to an integer.
      if ((key === 'value' || key === 'block_height') && typeof value === 'number' && !UNSIGNED.test(context?.source ?? '')) {
        throw new Error('Non-canonical Bitcoin integer');
      }
      return value;
    });
    return object(data);
  } catch {
    throw new Error('Invalid Bitcoin Testnet4 transaction response');
  }
}

/** Single-provider observation. Confirmed outputs also require the provider's active block hash at that height. */
export async function readBitcoinTestnet4Output(txId: string, outputIndex: number, fetchImpl?: FetchLike): Promise<Testnet4Output> {
  if (!HASH.test(txId) || txId.length !== 64 || !boundedInteger(outputIndex, MAX_INDEX)) {
    throw new RangeError('Expected a lowercase 64-digit transaction ID and an unsigned 32-bit output index');
  }
  const http = new OutboundHttp({
    rules: [{ origin: ORIGIN, methods: ['GET'], pathPrefixes: [API + '/tx/', API + '/block-height/', API + '/blocks/tip/height'] }],
    timeoutMs: 3000,
    maxBytes: 1024 * 1024,
    fetchImpl,
  });
  const get = async (path: string, maxBytes?: number) => {
    const response = await http.request('GET', ORIGIN + API + path, { maxBytes });
    if (response.status !== 200) throw new Error('Bitcoin Testnet4 provider returned HTTP ' + response.status);
    return response.text;
  };
  const transaction = parseTransaction(await get('/tx/' + txId));
  if (transaction?.txid !== txId || !Array.isArray(transaction.vout)) throw new Error('Mismatched Bitcoin Testnet4 transaction');
  const output = object(transaction.vout[outputIndex]);
  const value = output?.value;
  if (!boundedInteger(value, MAX_SATOSHIS)) throw new Error('Missing output or invalid satoshi amount');
  const status = object(transaction.status);
  const result = {
    network: 'bitcoin-testnet4' as const, txId, outputIndex,
    amountSats: String(value), amountBtc: Decimal.fromInt(value).div(SATOSHIS_PER_BTC, 8, 'floor').toString(),
  };
  if (status?.confirmed === false && status.block_height === undefined && status.block_hash === undefined) {
    return { ...result, confirmed: false, confirmations: 0, blockHeight: null, blockHash: null };
  }
  const blockHeight = status?.block_height;
  const blockHash = status?.block_hash;
  if (status?.confirmed !== true || !boundedInteger(blockHeight, MAX_INDEX) ||
      typeof blockHash !== 'string' || blockHash.length !== 64 || !HASH.test(blockHash)) {
    throw new Error('Invalid Bitcoin Testnet4 confirmation status');
  }
  const [tipText, blockText] = await Promise.all([
    get('/blocks/tip/height', 64),
    get('/block-height/' + blockHeight, 128),
  ]);
  const tip = tipText.trim();
  const tipHeight = Number(tip);
  if (!UNSIGNED.test(tip) || !boundedInteger(tipHeight, MAX_INDEX) || tipHeight < blockHeight || blockText.trim() !== blockHash) {
    throw new Error('Bitcoin Testnet4 confirmation evidence is inconsistent');
  }
  return { ...result, confirmed: true, confirmations: tipHeight - blockHeight + 1, blockHeight, blockHash };
}

// node --experimental-strip-types tools/funding-testnet/bitcoin-testnet4.mts <txid> <output-index>
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [txId, index, ...extra] = process.argv.slice(2);
  try {
    if (!txId || !index || !UNSIGNED.test(index) || extra.length > 0) throw new Error('Usage: bitcoin-testnet4.mts <txid> <output-index>');
    const result = await readBitcoinTestnet4Output(txId, Number(index));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : 'Bitcoin Testnet4 read failed') + '\n');
    process.exitCode = 1;
  }
}
