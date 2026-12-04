import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';

/**
 * Serves the website (the Expo web build of the same app) from the API server itself, so the site,
 * the API and the market WebSocket share ONE origin: the session cookie never leaves it and no CORS
 * is needed. Only GET/HEAD; never anything outside the build folder; no dot files.
 */
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Content-Security-Policy of the site. Scripts only from the site itself; connections only to the
 * site (API and WebSocket on the same origin); images also from https (coin logos from CoinGecko).
 * 'unsafe-inline' for styles is required by react-native-web, which injects style rules at runtime.
 */
export const SITE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'content-security-policy': SITE_CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'cross-origin-opener-policy': 'same-origin',
};

export class StaticSite {
  private readonly root: string;
  /** Security headers of every answer; with `hstsMaxAgeSeconds > 0` also Strict-Transport-Security (Phase 10). */
  private readonly securityHeaders: Record<string, string>;

  constructor(root: string, hstsMaxAgeSeconds = 0) {
    this.root = resolve(root);
    this.securityHeaders = hstsMaxAgeSeconds > 0 ? { ...SECURITY_HEADERS, 'strict-transport-security': `max-age=${hstsMaxAgeSeconds}` } : { ...SECURITY_HEADERS };
  }

  /** Paths the site serves: everything except the API and the WebSocket. */
  handles(pathname: string): boolean {
    return !pathname.startsWith('/v1/') && pathname !== '/v1' && pathname !== '/ws' && pathname !== '/health';
  }

  async serve(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<number> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', ...this.securityHeaders }).end();
      return 405;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, this.securityHeaders).end();
      return 400;
    }
    const file = this.resolveFile(decoded);
    if (file === null) {
      // Dot files (.env, .git) and paths outside the build folder: a plain 404, never the app shell.
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...this.securityHeaders }).end('Not found');
      return 404;
    }
    let target = await this.existing(file);
    // Client-side routes (/trade, /coin/bitcoin …) have no file: the app shell answers them.
    // A missing file WITH an extension is a real 404 (a broken asset must not get HTML).
    if (target === null && extname(decoded) === '') target = await this.existing(join(this.root, 'index.html'));
    if (target === null) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...this.securityHeaders }).end('Not found');
      return 404;
    }
    const immutable = target.includes(`${sep}_expo${sep}static${sep}`) || target.includes(`${sep}assets${sep}`);
    const headers = {
      'content-type': TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
      // Hashed bundles never change; the HTML shell must always be revalidated to pick up a release.
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...this.securityHeaders,
    };
    const info = await stat(target);
    res.writeHead(200, { ...headers, 'content-length': String(info.size) });
    if (req.method === 'HEAD') {
      res.end();
      return 200;
    }
    await new Promise<void>((done) => {
      const stream = createReadStream(target);
      stream.on('error', () => {
        res.destroy();
        done();
      });
      stream.on('end', () => done());
      stream.pipe(res);
    });
    return 200;
  }

  /** Inside the build folder only; no dot files or dot folders (no .env, no .git). */
  private resolveFile(pathname: string): string | null {
    if (pathname.includes('\0')) return null;
    const clean = normalize(pathname).replace(/^([/\\])+/, '');
    if (clean.split(/[/\\]/).some((part) => part.startsWith('.'))) return null;
    const full = resolve(this.root, clean === '' ? 'index.html' : clean);
    if (full !== this.root && !full.startsWith(this.root + sep)) return null;
    return full;
  }

  private async existing(path: string): Promise<string | null> {
    try {
      const info = await stat(path);
      if (info.isFile()) return path;
      if (info.isDirectory()) return this.existing(join(path, 'index.html'));
      return null;
    } catch {
      return null;
    }
  }
}
