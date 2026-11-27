/**
 * TEST-ONLY control channel of the local exchange imitation (used by the browser E2E to pause quotes or move the
 * imitated price). It can only be started from src/dev/run-fake.ts, refuses to start when NODE_ENV or APP_ENV is
 * "production", and listens on 127.0.0.1 only. It touches the imitation, never a real feed; the prices it feeds
 * exist only inside that imitation (the app marks them as simulated data). Guarded by tests/fake-control-guard.test.ts.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';

export interface FakeExchangeControl {
  pauseDeltas(): void;
  resumeDeltas(): void;
  movePrice(symbol: string, price: number): void;
}

export function isProductionEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return [env.NODE_ENV, env.APP_ENV, env.VELTRIX_ENV].some((v) => (v ?? '').trim().toLowerCase() === 'production');
}

/** Starts the channel, or returns null when FAKE_CONTROL_PORT is not set. Throws in a production configuration. */
export async function startFakeControl(env: Readonly<Record<string, string | undefined>>, exchange: FakeExchangeControl): Promise<Server | null> {
  const port = env.FAKE_CONTROL_PORT;
  if (port === undefined || port === '') return null;
  if (isProductionEnv(env)) throw new Error('FAKE_CONTROL_PORT is a test-only control channel and is refused in a production configuration');
  if (!/^\d{2,5}$/.test(port)) throw new Error('FAKE_CONTROL_PORT must be a port number');
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (req.method !== 'POST') throw new Error('POST only');
      if (url.pathname === '/pause') exchange.pauseDeltas();
      else if (url.pathname === '/resume') exchange.resumeDeltas();
      else if (url.pathname === '/move') {
        const price = Number(url.searchParams.get('price'));
        if (!Number.isFinite(price) || price <= 0) throw new Error('price');
        exchange.movePrice(url.searchParams.get('symbol') ?? '', price);
      } else throw new Error('unknown');
      res.writeHead(204).end();
    } catch (e) {
      res.writeHead(400).end(String(e instanceof Error ? e.message : e));
    }
  });
  await new Promise<void>((resolve) => server.listen(Number(port), '127.0.0.1', resolve));
  return server;
}
