/**
 * Address of the VeltriX backend, set in mobile/.env:
 *   EXPO_PUBLIC_VELTRIX_API_URL=https://api.example.com
 * Not a secret: EXPO_PUBLIC_ variables are compiled into the app, so no keys may go here. Every
 * secret (CoinGecko key, AI key, support webhook) lives on the server.
 * No React Native imports: tested in Node.
 */
export interface BackendConfig {
  /** HTTP API base, no trailing "/". */
  readonly apiUrl: string;
  /** WebSocket API (http -> ws, https -> wss) + /ws. */
  readonly wsUrl: string;
  /** CoinGecko gateway: every market-data client of the app goes through it. */
  readonly marketDataUrl: string;
}

/** null = not set or invalid. */
export function parseBackendUrl(raw: string | undefined | null): BackendConfig | null {
  const value = raw?.trim().replace(/\/+$/, '');
  if (value === undefined || value === '') return null;
  if (!/^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)*$/.test(value)) return null;
  return { apiUrl: value, wsUrl: `${value.replace(/^http/, 'ws')}/ws`, marketDataUrl: `${value}/v1/cg` };
}

/**
 * The website is served by the VeltriX server itself, so in a browser the API lives on the page's
 * own origin (same origin = the session cookie stays first-party, no CORS).
 */
function pageOrigin(): string | null {
  const location = (globalThis as { location?: { origin?: unknown; protocol?: unknown } }).location;
  if (location === undefined || typeof location.origin !== 'string') return null;
  return location.protocol === 'https:' || location.protocol === 'http:' ? location.origin : null;
}

/** True in a browser (the website), false in the Android/iOS app, in Node tests and in the phone-app preview harness. */
export const isWebsite = typeof (globalThis as { document?: unknown }).document !== 'undefined' && process.env.EXPO_PUBLIC_PREVIEW_AS_APP !== '1';

export const backend = parseBackendUrl(isWebsite ? pageOrigin() : process.env.EXPO_PUBLIC_VELTRIX_API_URL);

/** Market data base URL for the CoinGecko-shaped clients (stages 4-12). */
export const MARKET_DATA_BASE_URL = backend?.marketDataUrl ?? 'http://veltrix-backend-not-configured.invalid/v1/cg';
