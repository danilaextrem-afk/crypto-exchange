// Read-only evidence. No account lookup, transaction signing, broadcasting or ledger access.
import { read, rpc } from './testnet-observer.mjs';

const endpoint = 'https://ethereum-sepolia-rpc.publicnode.com';
const explorer = 'https://eth-sepolia.blockscout.com/api/v2';
// https://developers.circle.com/stablecoins/usdc-contract-addresses
const usdc = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const hash = v => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v);

function requireEvidence(ok) {
  if (!ok) throw new Error('Unverified Sepolia evidence');
}

function quantity(text) {
  requireEvidence(typeof text === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(text));
  return BigInt(text);
}

function address(topic) {
  requireEvidence(hash(topic) && topic.startsWith('0x' + '0'.repeat(24)));
  return '0x' + topic.slice(-40);
}

// Limit both remote work and memory per observation. Never follow a server URL.
async function explorerLogs(tx, height, receipt) {
  const base = explorer + '/transactions/' + tx + '/logs';
  const items = [];
  let url = base;
  for (let page = 0; page < 20; page++) {
    const { items: batch, next_page_params: cursor } = await read(url);
    requireEvidence(Array.isArray(batch) && batch.length > 0 && batch.length <= 50 &&
      items.length + batch.length <= receipt.logs.length);
    for (const item of batch) {
      const expected = receipt.logs[items.length];
      requireEvidence(Number.isSafeInteger(item.index) && item.index >= 0 &&
        (!items.length || item.index === items.at(-1).index + 1) &&
        BigInt(item.index) === quantity(expected.logIndex) && expected.transactionHash === tx &&
        expected.blockHash === receipt.blockHash && expected.blockNumber === receipt.blockNumber &&
        expected.removed === false && item.transaction_hash === tx &&
        item.block_hash === receipt.blockHash && item.block_number === Number(height));
      items.push(item);
    }
    if (cursor === null) {
      requireEvidence(items.length === receipt.logs.length);
      return items;
    }
    requireEvidence(items.length < receipt.logs.length && cursor && cursor.index === items.at(-1).index &&
      cursor.block_number === Number(height) && Object.keys(cursor).sort().join() === 'block_number,index');
    url = base + '?' + new URLSearchParams({ index: String(cursor.index), block_number: String(cursor.block_number) });
  }
  throw new Error('Unverified Sepolia evidence');
}

export async function observeUsdc(tx, ordinal, previousBlockHash) {
  requireEvidence(hash(tx) && Number.isSafeInteger(ordinal) && ordinal >= 0 &&
    (previousBlockHash === undefined || hash(previousBlockHash)));
  requireEvidence(await rpc(endpoint, 'eth_chainId') === '0xaa36a7');
  const receipt = await rpc(endpoint, 'eth_getTransactionReceipt', [tx]);
  requireEvidence(receipt.transactionHash === tx && receipt.status === '0x1' && hash(receipt.blockHash) &&
    Array.isArray(receipt.logs) && receipt.logs.length <= 1000 && ordinal < receipt.logs.length);
  const height = quantity(receipt.blockNumber);
  const log = receipt.logs[ordinal];
  requireEvidence(log.address === usdc && log.transactionHash === tx && log.blockHash === receipt.blockHash &&
    log.blockNumber === receipt.blockNumber && log.removed === false && Array.isArray(log.topics) &&
    log.topics.length === 3 && log.topics[0] === transfer && hash(log.data) && BigInt(log.data) > 0n);
  const sender = address(log.topics[1]);
  const recipient = address(log.topics[2]);
  requireEvidence(BigInt(recipient) > 0n && sender !== recipient);
  const index = quantity(log.logIndex);
  const fee = quantity(receipt.gasUsed) * quantity(receipt.effectiveGasPrice);
  requireEvidence(fee > 0n && height > 0n);
  const [block, latest, finalized, summary, logs] = await Promise.all([
    rpc(endpoint, 'eth_getBlockByNumber', [receipt.blockNumber, false]),
    rpc(endpoint, 'eth_blockNumber'),
    rpc(endpoint, 'eth_getBlockByNumber', ['finalized', false]),
    read(explorer + '/transactions/' + tx),
    explorerLogs(tx, height, receipt),
  ]);
  const tip = quantity(latest);
  const finalHeight = quantity(finalized.number);
  requireEvidence(block.number === receipt.blockNumber && block.hash === receipt.blockHash &&
    Array.isArray(block.transactions) && block.transactions[Number(quantity(receipt.transactionIndex))] === tx &&
    hash(finalized.hash) && (finalHeight !== height || finalized.hash === block.hash) && tip >= height && tip >= finalHeight);
  requireEvidence(summary.hash === tx && summary.status === 'ok' && summary.block_number === Number(height) &&
    summary.fee?.type === 'actual' && summary.fee.value === fee.toString());
  const other = logs[ordinal];
  requireEvidence(other.index === Number(index) && other.address.hash.toLowerCase() === usdc &&
    other.data === log.data && Array.isArray(other.topics) && other.topics.length === 4 &&
    other.topics[3] === null && log.topics.every((topic, i) => other.topics[i] === topic));
  // A block-global log index can change when a transaction is re-included.
  const eventId = 'sepolia:USDC:' + tx + ':' + ordinal;
  const changed = previousBlockHash !== undefined && previousBlockHash !== block.hash;
  return { eventId, state: changed ? 'BLOCK_CHANGED' : finalHeight >= height ? 'FINALIZED' : 'PENDING',
    blockHash: block.hash, height: height.toString(), confirmations: (tip - height + 1n).toString(),
    sender, recipient, amountMicros: BigInt(log.data).toString(), transactionFeeWei: fee.toString() };
}

if (import.meta.main) {
  try {
    const [tx, position, previous] = process.argv.slice(2);
    requireEvidence(process.argv.length <= 5 && /^(0|[1-9][0-9]*)$/.test(position));
    const result = await observeUsdc(tx, Number(position), previous);
    console.log(JSON.stringify(result));
    if (result.state !== 'FINALIZED') process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ state: 'UNVERIFIED' }));
    process.exitCode = 2;
  }
}
