import type { IncomingMessage } from 'node:http';

/**
 * Client IP for rate limiting. X-Forwarded-For is trusted ONLY when `trustProxy` is true
 * (i.e. the service really sits behind your own reverse proxy); otherwise it is spoofable.
 */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const first = (Array.isArray(header) ? header[0] : header)?.split(',')[0]?.trim();
    if (first !== undefined && first.length > 0 && first.length <= 64 && /^[0-9a-fA-F:.]+$/.test(first)) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}
