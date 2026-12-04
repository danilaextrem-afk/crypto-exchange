import type { IncomingMessage } from 'node:http';

const IP_TEXT = /^[0-9a-fA-F:.]+$/;

function plausible(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && value.length <= 64 && IP_TEXT.test(value);
}

/**
 * Client IP for rate limiting and lockouts. X-Forwarded-For is trusted ONLY when `trustProxy` is true
 * (i.e. the service really sits behind your own reverse proxy); otherwise it is spoofable.
 *
 * Every proxy APPENDS the address it saw to the header, so the entries on the left are whatever the
 * client chose to send and only the entries on the right come from infrastructure you control.
 *  - `hops` = 0 (legacy default): the leftmost entry is used. A client can put any address there, so
 *    one client can mint unlimited rate-limit buckets and escape per-address lockouts. Kept only so
 *    that existing deployments do not change behaviour silently; production should set `hops`.
 *  - `hops` = N >= 1 (Phase 10, TRUST_PROXY_HOPS): the entry N places from the right, i.e. the
 *    address the outermost trusted proxy saw as its client. Forged entries on the left are ignored.
 *    When the header has fewer than N entries the request did not come through the whole proxy chain,
 *    so the TCP peer address is used.
 */
export function clientIp(req: IncomingMessage, trustProxy: boolean, hops = 0): string {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header.join(',') : header;
    if (raw !== undefined) {
      const parts = raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
      const picked = hops > 0 ? parts[parts.length - hops] : parts[0];
      if (plausible(picked)) return picked;
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}
