// Run explicitly with Node 24. No application imports, credentials, signing or broadcasts.
const bitcoin = 'https://mempool.space/testnet4/api';
const nile = 'https://nile.trongrid.io/wallet';
const solana = 'https://api.testnet.solana.com';

export async function read(url, body) {
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.timeout(12000),
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 2_000_000) throw new Error('Response too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString().trim();
  return url.startsWith(bitcoin) ? text : JSON.parse(text);
}

export async function rpc(url, method, params = []) {
  const answer = await read(url, { jsonrpc: '2.0', id: 1, method, params });
  if (answer.jsonrpc !== '2.0' || answer.id !== 1 || answer.error || answer.result == null) {
    throw new Error('Invalid RPC reply for ' + method);
  }
  return answer.result;
}

function identity(actual, expected) {
  if (actual !== expected) throw new Error('Unexpected network');
}

async function evm(host, chain) {
  const url = 'https://' + host + '-rpc.publicnode.com';
  identity(await rpc(url, 'eth_chainId'), chain);
  const height = await rpc(url, 'eth_blockNumber');
  if (typeof height !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(height)) throw new Error('Invalid height');
  return Number(BigInt(height));
}

export const probes = {
  async testnet4() {
    identity(await read(bitcoin + '/block-height/0'), '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043');
    const tip = await read(bitcoin + '/blocks/tip/height');
    if (!/^[1-9][0-9]*$/.test(tip)) throw new Error('Invalid height');
    return Number(tip);
  },
  sepolia: () => evm('ethereum-sepolia', '0xaa36a7'),
  bscTestnet: () => evm('bsc-testnet', '0x61'),
  async nile() {
    identity((await read(nile + '/getblockbynum?num=0')).blockID,
      '0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc');
    return (await read(nile + '/getnowblock')).block_header.raw_data.number;
  },
  async solanaTestnet() {
    identity(await rpc(solana, 'getGenesisHash'), '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY');
    return rpc(solana, 'getBlockHeight', [{ commitment: 'finalized' }]);
  },
};

export async function observe(network) {
  if (!Object.hasOwn(probes, network)) throw new Error('Unknown network');
  const height = await probes[network]();
  if (!Number.isSafeInteger(height) || height <= 0) throw new Error('Invalid height');
  return { network, height };
}

if (import.meta.main) {
  await Promise.all(Object.keys(probes).map(async network => {
    try { console.log(JSON.stringify(await observe(network))); }
    catch (error) {
      console.error(JSON.stringify({ network, error: error.message }));
      process.exitCode = 1;
    }
  }));
}
