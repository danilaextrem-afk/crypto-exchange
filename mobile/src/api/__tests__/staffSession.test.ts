import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApiError, createMemoryTokenStore, describeError, isStaffReauthenticationRequired, VeltrixApi } from '../client';

test('a staff assurance refusal explains how to sign in again and keeps the regular session', async () => {
  const tokens = createMemoryTokenStore('signed-in-session');
  let sessionExpired = false;
  const api = new VeltrixApi({
    baseUrl: 'https://veltrix.example',
    tokens,
    onSessionExpired: () => { sessionExpired = true; },
    fetchImpl: async (input, init) => {
      assert.equal(String(input), 'https://veltrix.example/v1/admin/me');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer signed-in-session');
      return Response.json({
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Staff assurance required',
          details: { reason: 'STRONG_AUTH_REQUIRED' },
        },
      }, { status: 403 });
    },
  });

  await assert.rejects(api.adminMe(), (error: unknown) => {
    assert.equal(isStaffReauthenticationRequired(error), true);
    assert.match(describeError(error), /Войдите снова с кодом из приложения-аутентификатора/);
    assert.match(describeError(error), /В веб-версии можно использовать ключ доступа/);
    return true;
  });
  assert.equal(await tokens.load(), 'signed-in-session');
  assert.equal(sessionExpired, false);
});

test('missing enrollment and ordinary permission denials keep their own messages', () => {
  const missingSetup = new ApiError('MFA_SETUP_REQUIRED', 'Setup required', 403);
  const missingPermission = new ApiError('FORBIDDEN', 'Недостаточно прав', 403, { permission: 'users.read' });
  assert.equal(isStaffReauthenticationRequired(missingSetup), false);
  assert.match(describeError(missingSetup), /включите двухфакторный вход/);
  assert.equal(isStaffReauthenticationRequired(missingPermission), false);
  assert.equal(describeError(missingPermission), 'Недостаточно прав');
});
