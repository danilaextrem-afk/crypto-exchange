/**
 * Passkeys (WebAuthn) — HTTP routes. Kept in their own module and appended to the route table of
 * http-api.ts. Documented in docs/security/PASSKEYS.md.
 *
 *   GET    /v1/auth/passkey                    is the feature on (for the sign-in screen)
 *   POST   /v1/auth/passkey/options            options for a sign-in without a password
 *   POST   /v1/auth/passkey                    sign-in without a password (user verification required)
 *   POST   /v1/auth/passkey/mfa/options        {challenge}: options for the second step after MFA_REQUIRED
 *   POST   /v1/auth/passkey/mfa                {challenge, …assertion}: the second step with a passkey
 *   GET    /v1/me/passkeys                  🔒 the account's passkeys
 *   POST   /v1/me/passkeys/options          🔒 {password}: creation options (fresh password re-check)
 *   POST   /v1/me/passkeys                  🔒 {…attestation, name?, transports?}: add
 *   PATCH  /v1/me/passkeys/{id}             🔒 {name}: rename
 *   DELETE /v1/me/passkeys/{id}             🔒 {password}: delete (fresh password re-check)
 *
 * Every sign-in route and every re-check goes through the per-address auth rate limit.
 */
import type { IncomingMessage } from 'node:http';
import type { AccountsService, AuthContext } from '../accounts/accounts-service.ts';
import type { BodyReader } from '../common/validate.ts';
import type { AuthResult } from '../contracts/api-types.ts';
import type { PasskeyService } from '../security/webauthn/passkey-service.ts';
import type { AssertionInput } from '../security/webauthn/webauthn.ts';

interface PasskeyCtx {
  readonly req: IncomingMessage;
  readonly ip: string;
  readonly params: readonly string[];
  readonly auth: AuthContext;
  body(): Promise<BodyReader>;
}

export interface PasskeyRoute<R> {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly pattern: RegExp;
  readonly auth: boolean;
  readonly handler: (ctx: PasskeyCtx) => Promise<R> | R;
}

export interface PasskeyRouteDeps<R> {
  readonly accounts: AccountsService;
  readonly passkeys: PasskeyService;
  ok(data: unknown, status?: number): R;
  sessionResult(req: IncomingMessage, result: AuthResult, status?: number): R;
  throttleAuth(ip: string): void;
  client(req: IncomingMessage): string;
  notFound(): Error;
}

const B64U = (max: number) => ({ max, pattern: /^[A-Za-z0-9_-]+$/, hint: 'binary WebAuthn fields must be base64url' });
const PASSWORD_FIELD = { min: 1, max: 128, trim: false } as const;
const MFA_CHALLENGE = { max: 80, pattern: /^vxm_[A-Za-z0-9_-]{20,60}$/, hint: 'challenge from the MFA_REQUIRED answer' };
const PASSKEY_ID = /^pk_[0-9a-f-]{36}$/;

function assertion(reader: BodyReader): AssertionInput {
  const id = reader.string('id', B64U(1_400));
  const clientDataJSON = reader.string('clientDataJSON', B64U(5_500));
  const authenticatorData = reader.string('authenticatorData', B64U(2_800));
  const signature = reader.string('signature', B64U(1_400));
  const userHandle = reader.optionalString('userHandle', B64U(100));
  return { id, clientDataJSON, authenticatorData, signature, userHandle };
}

export function passkeyRoutes<R>(deps: PasskeyRouteDeps<R>): Array<PasskeyRoute<R>> {
  const { accounts, passkeys, ok, sessionResult, throttleAuth, client } = deps;
  const idParam = (params: readonly string[]): string => {
    const id = params[0] ?? '';
    if (!PASSKEY_ID.test(id)) throw deps.notFound();
    return id;
  };
  return [
    { method: 'GET', pattern: /^\/v1\/auth\/passkey$/, auth: false, handler: () => ok({ enabled: passkeys.enabled }) },
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/passkey\/options$/,
      auth: false,
      handler: ({ ip }) => {
        throttleAuth(ip);
        return ok(passkeys.loginOptions());
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/passkey$/,
      auth: false,
      handler: async ({ req, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const input = assertion(reader);
        reader.finish();
        const { userId } = passkeys.verifyLogin(input, ip);
        return sessionResult(req, accounts.signInWithPasskey(userId, client(req), ip));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/passkey\/mfa\/options$/,
      auth: false,
      handler: async ({ ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const challenge = reader.string('challenge', MFA_CHALLENGE);
        reader.finish();
        const pending = accounts.mfaService?.pending(challenge) ?? null;
        if (pending === null) throw deps.notFound();
        return ok(passkeys.mfaOptions(pending.userId, challenge));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/passkey\/mfa$/,
      auth: false,
      handler: async ({ req, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const challenge = reader.string('challenge', MFA_CHALLENGE);
        const input = assertion(reader);
        reader.finish();
        return sessionResult(req, accounts.completeMfaWithPasskey(challenge, ip, (userId) => passkeys.verifyMfa(userId, challenge, input, ip)));
      },
    },
    { method: 'GET', pattern: /^\/v1\/me\/passkeys$/, auth: true, handler: ({ auth }) => ok({ enabled: passkeys.enabled, passkeys: passkeys.list(auth.userId) }) },
    {
      method: 'POST',
      pattern: /^\/v1\/me\/passkeys\/options$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        if (!passkeys.enabled) throw deps.notFound();
        const { email } = await accounts.confirmPassword(auth.userId, password, ip);
        const user = accounts.getUser(auth.userId);
        return ok(passkeys.registrationOptions(auth.userId, auth.sessionId, { email, displayName: user.displayName }));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/me\/passkeys$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const id = reader.string('id', B64U(1_400));
        const clientDataJSON = reader.string('clientDataJSON', B64U(5_500));
        const attestationObject = reader.string('attestationObject', B64U(12_000));
        const transports = reader.optionalStringArray('transports', { max: 16, maxItems: 8, pattern: /^[a-z-]{1,16}$/ });
        const name = reader.optionalString('name', { max: 40 });
        reader.finish();
        return ok({ passkey: passkeys.register(auth.userId, auth.sessionId, { id, clientDataJSON, attestationObject, ...(transports !== undefined ? { transports } : {}), ...(name !== undefined ? { name } : {}) }, ip) }, 201);
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/me\/passkeys\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const id = idParam(params);
        const reader = await body();
        const name = reader.string('name', { max: 40 });
        reader.finish();
        return ok({ passkey: passkeys.rename(auth.userId, id, name, ip) });
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/me\/passkeys\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const id = idParam(params);
        throttleAuth(ip);
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        await accounts.confirmPassword(auth.userId, password, ip);
        passkeys.remove(auth.userId, id, ip);
        // Same as after a password change: other devices sign in again.
        accounts.revokeOtherSessions(auth, ip);
        return ok({ passkeys: passkeys.list(auth.userId) });
      },
    },
  ];
}
