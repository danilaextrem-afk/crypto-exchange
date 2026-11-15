/**
 * Bybit V5 request signing (docs/live/BYBIT-INTEGRATION-REPORT.md §2.1, §2.5):
 *   REST GET : HMAC_SHA256(secret, timestamp + apiKey + recvWindow + queryString)  → lower-case hex
 *   REST POST: HMAC_SHA256(secret, timestamp + apiKey + recvWindow + jsonBodyString)
 *   WS auth  : HMAC_SHA256(secret, "GET/realtime" + expires)
 * The exact string that is signed is the exact string that is sent (query string / body built once).
 */
import { createHmac } from 'node:crypto';

export function signRest(apiSecret: string, timestamp: number, apiKey: string, recvWindow: number, payload: string): string {
  return createHmac('sha256', apiSecret).update(`${timestamp}${apiKey}${recvWindow}${payload}`, 'utf8').digest('hex');
}

export function signWsAuth(apiSecret: string, expires: number): string {
  return createHmac('sha256', apiSecret).update(`GET/realtime${expires}`, 'utf8').digest('hex');
}

/** Query string with keys in the given order; values URI-encoded. */
export function queryString(params: Readonly<Record<string, string | number | undefined>>): string {
  return Object.entries(params)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
}
