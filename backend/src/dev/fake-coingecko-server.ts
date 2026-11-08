import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Local imitation of the CoinGecko API v3 endpoints the app uses. FOR DEVELOPMENT AND TESTS ONLY.
 *
 * Same paths and field names as CoinGecko, so the real gateway and the app's real parsers run
 * unchanged. Every number is SYNTHETIC and STATIC: prices do not move (they match the local Bybit
 * imitation: BTC 60000, ETH 3000, SOL 150), and chart shapes are fixed per coin. A backend wired to
 * this server reports MARKET_DATA_MODE=simulated and the app shows a "simulated data" banner.
 */
interface CoinDef {
  id: string;
  symbol: string;
  name: string;
  price: number;
  supply: number;
  categories: string[];
  color: string;
}

const L1 = 'layer-1';
const L2 = 'layer-2';
const DEFI = 'decentralized-finance-defi';
const MEME = 'meme-token';
const AI = 'artificial-intelligence';
const GAME = 'gaming';
const STABLE = 'stablecoins';

const COINS: CoinDef[] = [
  { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', price: 60000, supply: 19.7e6, categories: [L1], color: '#F7931A' },
  { id: 'ethereum', symbol: 'eth', name: 'Ethereum', price: 3000, supply: 120e6, categories: [L1], color: '#627EEA' },
  { id: 'tether', symbol: 'usdt', name: 'Tether', price: 1, supply: 110e9, categories: [STABLE], color: '#26A17B' },
  { id: 'binancecoin', symbol: 'bnb', name: 'BNB', price: 560, supply: 150e6, categories: [L1], color: '#F3BA2F' },
  { id: 'solana', symbol: 'sol', name: 'Solana', price: 150, supply: 460e6, categories: [L1], color: '#9945FF' },
  { id: 'usd-coin', symbol: 'usdc', name: 'USDC', price: 1, supply: 33e9, categories: [STABLE], color: '#2775CA' },
  { id: 'ripple', symbol: 'xrp', name: 'XRP', price: 0.55, supply: 55e9, categories: [L1], color: '#23292F' },
  { id: 'dogecoin', symbol: 'doge', name: 'Dogecoin', price: 0.12, supply: 145e9, categories: [MEME], color: '#C2A633' },
  { id: 'the-open-network', symbol: 'ton', name: 'Toncoin', price: 5.5, supply: 2.5e9, categories: [L1], color: '#0098EA' },
  { id: 'cardano', symbol: 'ada', name: 'Cardano', price: 0.42, supply: 35e9, categories: [L1], color: '#0033AD' },
  { id: 'tron', symbol: 'trx', name: 'TRON', price: 0.13, supply: 87e9, categories: [L1], color: '#EB0029' },
  { id: 'avalanche-2', symbol: 'avax', name: 'Avalanche', price: 28, supply: 390e6, categories: [L1], color: '#E84142' },
  { id: 'shiba-inu', symbol: 'shib', name: 'Shiba Inu', price: 0.000018, supply: 589e12, categories: [MEME], color: '#E0601F' },
  { id: 'chainlink', symbol: 'link', name: 'Chainlink', price: 13, supply: 600e6, categories: [DEFI], color: '#2A5ADA' },
  { id: 'polkadot', symbol: 'dot', name: 'Polkadot', price: 6.2, supply: 1.4e9, categories: [L1], color: '#E6007A' },
  { id: 'bitcoin-cash', symbol: 'bch', name: 'Bitcoin Cash', price: 380, supply: 19.7e6, categories: [L1], color: '#8DC351' },
  { id: 'near', symbol: 'near', name: 'NEAR Protocol', price: 5.1, supply: 1.1e9, categories: [L1, AI], color: '#00C08B' },
  { id: 'litecoin', symbol: 'ltc', name: 'Litecoin', price: 72, supply: 75e6, categories: [L1], color: '#345D9D' },
  { id: 'uniswap', symbol: 'uni', name: 'Uniswap', price: 7.5, supply: 600e6, categories: [DEFI], color: '#FF007A' },
  { id: 'dai', symbol: 'dai', name: 'Dai', price: 1, supply: 5.3e9, categories: [STABLE, DEFI], color: '#F5AC37' },
  { id: 'stellar', symbol: 'xlm', name: 'Stellar', price: 0.1, supply: 29e9, categories: [L1], color: '#7D00FF' },
  { id: 'monero', symbol: 'xmr', name: 'Monero', price: 160, supply: 18e6, categories: [L1], color: '#FF6600' },
  { id: 'pepe', symbol: 'pepe', name: 'Pepe', price: 0.0000095, supply: 420e12, categories: [MEME], color: '#3D9A3D' },
  { id: 'internet-computer', symbol: 'icp', name: 'Internet Computer', price: 9, supply: 470e6, categories: [L1, AI], color: '#29ABE2' },
  { id: 'render-token', symbol: 'render', name: 'Render', price: 7, supply: 390e6, categories: [AI], color: '#CF1011' },
  { id: 'fetch-ai', symbol: 'fet', name: 'Artificial Superintelligence Alliance', price: 1.4, supply: 2.5e9, categories: [AI], color: '#1F2847' },
  { id: 'arbitrum', symbol: 'arb', name: 'Arbitrum', price: 0.75, supply: 3.2e9, categories: [L2], color: '#28A0F0' },
  { id: 'optimism', symbol: 'op', name: 'Optimism', price: 1.7, supply: 1.2e9, categories: [L2], color: '#FF0420' },
  { id: 'matic-network', symbol: 'pol', name: 'POL (ex-MATIC)', price: 0.5, supply: 9.5e9, categories: [L2], color: '#8247E5' },
  { id: 'mantle', symbol: 'mnt', name: 'Mantle', price: 0.8, supply: 3.3e9, categories: [L2], color: '#1E1E1E' },
  { id: 'immutable-x', symbol: 'imx', name: 'Immutable', price: 1.5, supply: 1.6e9, categories: [L2, GAME], color: '#17B5CB' },
  { id: 'aave', symbol: 'aave', name: 'Aave', price: 95, supply: 15e6, categories: [DEFI], color: '#B6509E' },
  { id: 'maker', symbol: 'mkr', name: 'Maker', price: 2300, supply: 0.9e6, categories: [DEFI], color: '#1AAB9B' },
  { id: 'lido-dao', symbol: 'ldo', name: 'Lido DAO', price: 1.8, supply: 900e6, categories: [DEFI], color: '#00A3FF' },
  { id: 'the-sandbox', symbol: 'sand', name: 'The Sandbox', price: 0.35, supply: 2.3e9, categories: [GAME], color: '#00ADEF' },
  { id: 'axie-infinity', symbol: 'axs', name: 'Axie Infinity', price: 6, supply: 150e6, categories: [GAME], color: '#0055D5' },
  { id: 'gala', symbol: 'gala', name: 'GALA', price: 0.025, supply: 37e9, categories: [GAME], color: '#2B2B2B' },
  { id: 'dogwifcoin', symbol: 'wif', name: 'dogwifhat', price: 2.1, supply: 1e9, categories: [MEME], color: '#C69B6D' },
  { id: 'bonk', symbol: 'bonk', name: 'Bonk', price: 0.00002, supply: 69e12, categories: [MEME], color: '#F8A519' },
  { id: 'ethena-usde', symbol: 'usde', name: 'Ethena USDe', price: 1, supply: 3e9, categories: [STABLE], color: '#111111' },
];

const CATEGORIES = [
  { category_id: L1, name: 'Layer 1 (L1)' },
  { category_id: L2, name: 'Layer 2 (L2)' },
  { category_id: DEFI, name: 'Decentralized Finance (DeFi)' },
  { category_id: MEME, name: 'Meme' },
  { category_id: AI, name: 'Artificial Intelligence (AI)' },
  { category_id: GAME, name: 'Gaming (GameFi)' },
  { category_id: STABLE, name: 'Stablecoins' },
  { category_id: 'smart-contract-platform', name: 'Smart Contract Platform' },
];

const FIAT: Record<string, number> = { usd: 1, eur: 0.92, gbp: 0.79 };

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Seeded generator: the same coin always gets the same synthetic shape (nothing random at runtime). */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(r: () => number): number {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

interface Coin {
  readonly def: CoinDef;
  readonly stable: boolean;
  readonly change24: number;
  readonly change7: number;
  readonly volumeShare: number;
}

const COINS_LIVE: readonly Coin[] = COINS.map((def) => {
  const r = seeded(hash(def.id));
  const stable = def.categories.includes(STABLE);
  return {
    def,
    stable,
    change24: stable ? (r() - 0.5) * 0.1 : (r() - 0.45) * 16,
    change7: stable ? (r() - 0.5) * 0.2 : (r() - 0.45) * 34,
    volumeShare: 0.02 + r() * 0.1,
  };
});

function logo(def: CoinDef): string {
  const label = def.symbol.toUpperCase().slice(0, 4);
  const size = label.length > 3 ? 9 : 11;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="${def.color}"/><text x="20" y="24.5" font-family="Arial,sans-serif" font-size="${size}" font-weight="700" fill="#fff" text-anchor="middle">${label}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const ranked = (): Coin[] => [...COINS_LIVE].sort((a, b) => b.def.price * b.def.supply - a.def.price * a.def.supply);

/** A path that ends at the (static) current price and starts where the period change says it should. */
function series(c: Coin, days: number, points: number, now: number): Array<[number, number]> {
  const end = c.def.price;
  const change = days <= 1 ? c.change24 : days <= 7 ? c.change7 : (seeded(hash(`${c.def.id}:${days}`))() - 0.45) * (c.stable ? 0.4 : 60);
  const start = end / (1 + change / 100);
  const r = seeded(hash(`${c.def.id}:${days}:shape`));
  const walk: number[] = [0];
  for (let i = 1; i <= points; i++) walk.push((walk[i - 1] ?? 0) + gauss(r));
  const last = walk[points] ?? 0;
  const vol = c.stable ? 0.0004 : 0.006 * Math.sqrt(days);
  const out: Array<[number, number]> = [];
  const span = days * 86_400_000;
  for (let i = 0; i <= points; i++) {
    const t = i / points;
    const base = Math.log(start) + (Math.log(end) - Math.log(start)) * t;
    const bridge = (((walk[i] ?? 0) - last * t) * vol) / Math.sqrt(points / 24);
    out.push([Math.round(now - span + span * t), Math.exp(base + bridge)]);
  }
  return out;
}

function marketRow(c: Coin, rank: number, fiat: number, sparkline: boolean, now: number) {
  const price = c.def.price * fiat;
  const swing = Math.abs(c.change24) / 100;
  const cap = price * c.def.supply;
  return {
    id: c.def.id,
    symbol: c.def.symbol,
    name: c.def.name,
    image: logo(c.def),
    current_price: price,
    market_cap: cap,
    market_cap_rank: rank,
    fully_diluted_valuation: cap,
    total_volume: cap * c.volumeShare,
    high_24h: price * (1 + (c.stable ? 0.0008 : swing * 0.4 + 0.004)),
    low_24h: price * (1 - (c.stable ? 0.0008 : swing * 0.6 + 0.004)),
    price_change_24h: price - price / (1 + c.change24 / 100),
    price_change_percentage_24h: c.change24,
    price_change_percentage_24h_in_currency: c.change24,
    price_change_percentage_7d_in_currency: c.change7,
    market_cap_change_percentage_24h: c.change24,
    circulating_supply: c.def.supply,
    total_supply: c.def.supply,
    last_updated: new Date(now).toISOString(),
    ...(sparkline ? { sparkline_in_7d: { price: series(c, 7, 168, now).map(([, p]) => p * fiat) } } : {}),
  };
}

export type FakeCoinGeckoMode = 'ok' | 'offline' | 'rate_limit';

export function fakeCoinGeckoResponse(path: string, q: URLSearchParams, now: number): { status: number; body: unknown } {
  const fiat = FIAT[(q.get('vs_currency') ?? 'usd').toLowerCase()] ?? 1;
  if (path === '/coins/markets') {
    let rows = ranked().map((c, i) => ({ c, rank: i + 1 }));
    const ids = q.get('ids');
    if (ids) {
      const wanted = new Set(ids.split(',').map((s) => s.trim()));
      rows = rows.filter((r) => wanted.has(r.c.def.id));
    }
    const category = q.get('category');
    if (category) rows = rows.filter((r) => r.c.def.categories.includes(category));
    if (q.get('order') === 'volume_desc') rows.sort((a, b) => b.c.def.price * b.c.def.supply * b.c.volumeShare - a.c.def.price * a.c.def.supply * a.c.volumeShare);
    const perPage = Math.min(Number(q.get('per_page') ?? 100) || 100, 250);
    const page = Math.max(Number(q.get('page') ?? 1) || 1, 1);
    const sparkline = q.get('sparkline') === 'true';
    return { status: 200, body: rows.slice((page - 1) * perPage, page * perPage).map((r) => marketRow(r.c, r.rank, fiat, sparkline, now)) };
  }
  const chart = /^\/coins\/([^/]+)\/market_chart$/.exec(path);
  if (chart) {
    const coin = COINS_LIVE.find((c) => c.def.id === decodeURIComponent(chart[1] ?? ''));
    if (!coin) return { status: 404, body: { error: 'coin not found' } };
    const days = q.get('days') === 'max' ? 2000 : Number(q.get('days') ?? 1) || 1;
    const points = days <= 1 ? 288 : days <= 90 ? Math.min(days * 24, 720) : Math.min(days, 2000);
    const prices = series(coin, days, points, now).map(([t, p]) => [t, p * fiat] as [number, number]);
    return {
      status: 200,
      body: { prices, market_caps: prices.map(([t, p]) => [t, p * coin.def.supply]), total_volumes: prices.map(([t, p]) => [t, p * coin.def.supply * coin.volumeShare]) },
    };
  }
  if (path === '/coins/categories/list') return { status: 200, body: CATEGORIES };
  if (path === '/simple/price') {
    const ids = (q.get('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const vs = (q.get('vs_currencies') ?? 'usd').split(',').map((s) => s.trim().toLowerCase());
    const out: Record<string, Record<string, number>> = {};
    for (const id of ids) {
      const coin = COINS_LIVE.find((c) => c.def.id === id);
      if (!coin) continue;
      const entry: Record<string, number> = {};
      for (const v of vs) {
        const rate = FIAT[v];
        if (rate === undefined) continue;
        entry[v] = coin.def.price * rate;
        if (q.get('include_24hr_change') === 'true') entry[`${v}_24h_change`] = coin.change24;
      }
      if (q.get('include_last_updated_at') === 'true') entry.last_updated_at = Math.floor(now / 1000);
      out[id] = entry;
    }
    return { status: 200, body: out };
  }
  if (path === '/search') {
    const query = (q.get('query') ?? '').trim().toLowerCase();
    const order = ranked();
    const coins =
      query === ''
        ? []
        : order
            .filter((c) => c.def.id.includes(query) || c.def.name.toLowerCase().includes(query) || c.def.symbol.includes(query))
            .map((c) => ({ id: c.def.id, name: c.def.name, api_symbol: c.def.id, symbol: c.def.symbol.toUpperCase(), market_cap_rank: order.indexOf(c) + 1, thumb: logo(c.def), large: logo(c.def) }));
    return { status: 200, body: { coins, exchanges: [], icos: [], categories: [], nfts: [] } };
  }
  if (path === '/global') {
    const total = COINS_LIVE.reduce((s, c) => s + c.def.price * c.def.supply, 0);
    const volume = COINS_LIVE.reduce((s, c) => s + c.def.price * c.def.supply * c.volumeShare, 0);
    const btc = COINS_LIVE.find((c) => c.def.id === 'bitcoin');
    const eth = COINS_LIVE.find((c) => c.def.id === 'ethereum');
    const weighted = COINS_LIVE.reduce((s, c) => s + c.change24 * c.def.price * c.def.supply, 0) / total;
    return {
      status: 200,
      body: {
        data: {
          active_cryptocurrencies: COINS_LIVE.length,
          markets: 12,
          total_market_cap: { usd: total, eur: total * 0.92, gbp: total * 0.79 },
          total_volume: { usd: volume, eur: volume * 0.92, gbp: volume * 0.79 },
          market_cap_percentage: { btc: btc ? ((btc.def.price * btc.def.supply) / total) * 100 : 0, eth: eth ? ((eth.def.price * eth.def.supply) / total) * 100 : 0 },
          market_cap_change_percentage_24h_usd: weighted,
          updated_at: Math.floor(now / 1000),
        },
      },
    };
  }
  return { status: 404, body: { error: `Unknown endpoint ${path}` } };
}

/** HTTP server answering like https://api.coingecko.com/api/v3/... */
export class FakeCoinGeckoServer {
  mode: FakeCoinGeckoMode = 'ok';
  requests = 0;
  private server: Server | null = null;

  async start(port = 0, host = '127.0.0.1'): Promise<string> {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      this.requests += 1;
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (this.mode === 'offline') {
        req.socket.destroy();
        return;
      }
      const result =
        this.mode === 'rate_limit'
          ? { status: 429, body: { status: { error_code: 429, error_message: "You've exceeded the Rate Limit." } } }
          : url.pathname.startsWith('/api/v3/')
            ? fakeCoinGeckoResponse(url.pathname.slice('/api/v3'.length), url.searchParams, Date.now())
            : { status: 404, body: { error: 'not found' } };
      const text = JSON.stringify(result.body);
      res.writeHead(result.status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
      res.end(text);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, host, resolve));
    return `http://${host}:${(server.address() as AddressInfo).port}/api/v3`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}
