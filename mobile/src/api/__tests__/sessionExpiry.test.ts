import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApiError, createMemoryTokenStore, VeltrixApi, WEB_COOKIE_SESSION } from '../client';

const unauthorized = () => Response.json({
  ok: false,
  error: { code: 'UNAUTHORIZED', message: 'Expired' },
}, { status: 401 });

test('an earlier web session returning 401 does not end a later sign-in', async () => {
  let finishPreviousRequest!: (response: Response) => void;
  let previousRequestStarted!: () => void;
  const started = new Promise<void>((resolve) => { previousRequestStarted = resolve; });
  const previousResponse = new Promise<Response>((resolve) => { finishPreviousRequest = resolve; });
  const tokens = createMemoryTokenStore(WEB_COOKIE_SESSION);
  let expiryNotifications = 0;
  let meRequests = 0;
  const api = new VeltrixApi({
    baseUrl: 'https://veltrix.example',
    clientName: 'VeltriX web',
    tokens,
    onSessionExpired: () => { expiryNotifications += 1; },
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/auth/login') {
        return Response.json({ ok: true, data: { session: { token: WEB_COOKIE_SESSION } } });
      }
      assert.equal(path, '/v1/me');
      assert.equal(new Headers(init?.headers).get('authorization'), null);
      if (meRequests++ === 0) {
        previousRequestStarted();
        return previousResponse;
      }
      return unauthorized();
    },
  });

  const previous = api.me();
  await started;
  await api.login('second@example.test', 'test-session');
  finishPreviousRequest(unauthorized());
  await assert.rejects(previous, (error) => error instanceof ApiError && error.code === 'UNAUTHORIZED');
  assert.equal(await tokens.load(), WEB_COOKIE_SESSION);
  assert.equal(await api.hasSession(), true);
  assert.equal(expiryNotifications, 0);

  await assert.rejects(api.me(), (error) => error instanceof ApiError && error.code === 'UNAUTHORIZED');
  assert.equal(await tokens.load(), null);
  assert.equal(await api.hasSession(), false);
  assert.equal(expiryNotifications, 1);
});
