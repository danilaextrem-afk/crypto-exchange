# Passkeys (WebAuthn)

Passkeys are an extra way to sign in to VeltriX. They work only on the **website**. The TOTP code and the recovery codes work exactly as before.

## What a passkey can do

| Use | Route | Rules |
|---|---|---|
| Sign in without a password | `POST /v1/auth/passkey/options` → `POST /v1/auth/passkey` | Any discoverable passkey for this site. **User verification (UV) is always required.** The per-address auth rate limit, the e-mail-wide sign-in lockout and account suspension apply. You get the sign-in notice and an `auth.login` audit entry. |
| Second step instead of the TOTP code | `POST /v1/auth/passkey/mfa/options` `{challenge}` → `POST /v1/auth/passkey/mfa` | After `MFA_REQUIRED`. When the account has a usable passkey, `details.passkey: true` is included. Only that account's credentials are accepted. The step uses the same `vxm_` challenge, its 5-attempt limit, the per-account MFA lockout and the `auth.mfa_failed` / `auth.mfa_locked` audit events as the code. |
| Manage passkeys | `GET /v1/me/passkeys`, `POST /v1/me/passkeys/options` `{password}`, `POST /v1/me/passkeys`, `PATCH /v1/me/passkeys/{id}` `{name}`, `DELETE /v1/me/passkeys/{id}` `{password}` | Adding and deleting a passkey require a password re-check (the same `confirmPassword` path, with the same lockout, as turning 2FA on or off). Renaming does not. Another account's id returns 404. At most 10 passkeys per account. Adding, removing and a counter regression each write an audit entry and send a security notice. |
| Feature switch | `GET /v1/auth/passkey` | `{enabled}`. The sign-in screen uses it to decide whether to show the passkey button. |

A passkey does **not** turn two-factor sign-in on. Password sign-in for an account without TOTP stays one-factor. This avoids lockouts, because only TOTP issues recovery codes.

**Staff:** the admin gate (`AdminService.require`) checks the role, permission, TOTP enrollment and the second factor recorded for the current session. Sign in with TOTP or a passkey to use staff routes. Recovery-code sessions retain access to regular account routes. Changing the TOTP configuration requires staff to authenticate again.

Removing a credential or blocking it after counter regression clears the account's existing passkey session proofs in the same transaction. The current session can continue ordinary use. Staff actions require fresh authentication with an eligible factor.

## What the server verifies

The code is in `backend/src/security/webauthn/` and uses only `node:crypto`.

- **clientDataJSON:** `type` (`webauthn.create` / `webauthn.get`), `challenge` (exact match), and `origin`, which must exactly match an entry in `PASSKEY_ORIGINS`. Cross-origin use is refused (`crossOrigin: true` or a `topOrigin` that differs from `origin`), and so is `tokenBinding.status = present`.
- **authenticatorData:** the SHA-256 of `PASSKEY_RP_ID`, and UP (always). UV is checked when `PASSKEY_USER_VERIFICATION=required` (the default) and always for passwordless sign-in. BS without BE is refused. Every byte must be accounted for: no trailing data, and AT is not allowed in an assertion.
- **Registration:** the attested credential id must equal the id the browser reports. The COSE key must be ES256 (P-256, with the point checked to be on the curve) or RS256 (2048–4096-bit modulus). It is stored as SPKI DER. Credential ids are unique across all accounts.
- **Assertion:** the signature over `authenticatorData ‖ SHA-256(clientDataJSON)` is checked with the stored key. If a `userHandle` is sent, it must equal the account's random handle. The handle is 32 random bytes, never the e-mail or the account id.
- **signCount:** if the stored or the received counter is non-zero and the received one is not greater than the stored one, the credential is marked blocked. This writes `auth.passkey_counter_regression`, sends a notice and refuses the sign-in. A blocked credential is never accepted again, so the user deletes it and adds it again. Both counters being 0 is normal: synced passkeys do not keep a counter.
- **Challenges:** 32 random bytes, valid for 3 minutes. Only a keyed hash is stored. Each challenge is bound to its ceremony (`register` / `login` / `mfa`). A `register` challenge is also bound to the account and the session that passed the password re-check. An `mfa` challenge is also bound to the account and the `vxm_` sign-in challenge. A challenge is deleted on its first use, even if the check then fails. Unauthenticated sign-in challenges are capped at 10,000 rows.
- **CBOR:** a strict decoder covering integers up to 2^53−1, byte and text strings, arrays, maps and false/true/null. It refuses tags, floats, indefinite lengths, duplicate keys, invalid UTF-8, nesting deeper than 8, more than 64 items per container, inputs over 16 KiB and trailing bytes. Lengths are checked before anything is allocated.

## What it does NOT verify

- **Attestation statements.** The server asks for `attestation: "none"`. For format `none`, it checks that the statement is empty. For any other format (`packed`, `tpm`, `android-key`, `apple`, …), it accepts the credential but **ignores the statement**: it does not check certificates, metadata (FIDO MDS) or the AAGUID. The server makes no claim about which authenticator model created a credential.
- **Canonical CBOR encoding** (shortest form). Browsers re-encode attestation objects. The signed bytes are verified as received and never re-encoded.
- **Extensions** (credProps, largeBlob, PRF, …). They are parsed so the byte count is correct, then ignored.
- **Algorithms other than ES256 and RS256.** EdDSA, ES384 and PS256 are refused.

## Native apps

Android and iOS need a native credential-manager module, such as Android Credential Manager or iOS `ASAuthorizationPlatformPublicKeyCredentialProvider`. The project does not include one, and no dependency was added. The apps show **«Passkeys доступны в веб-версии»** in «Безопасность» and keep using the TOTP code.

## Settings

All settings are in `backend/.env.example`.

| Setting | Default | Notes |
|---|---|---|
| `PASSKEYS` | on outside production; in production, on only if `PASSKEY_ORIGINS` is set | `PASSKEYS=on` in production without origins is a configuration error, and the server does not start. |
| `PASSKEY_RP_ID` | `localhost` (not production) | Each origin's host must equal it or be a subdomain of it. |
| `PASSKEY_ORIGINS` | `http://localhost:8081,8080,19006` (not production) | Exact origins. Must be https, except `http://localhost` outside production. |
| `PASSKEY_RP_NAME` | `VeltriX` | |
| `PASSKEY_USER_VERIFICATION` | `required` | `preferred` relaxes UV for adding a passkey and for the second step only. |

## Tests and limits

- `backend/tests/passkeys.test.ts` runs a software authenticator (`backend/tests/webauthn-authenticator.ts`) with real P-256 and RSA keys against the real server, with no network. It covers:
  - happy paths and the website cookie
  - wrong origin, wrong RP ID and cross-origin use
  - wrong, expired, reused and mis-bound challenges
  - tampered signature and tampered authenticatorData
  - missing UP or UV
  - signCount regression
  - another account's credential, for the second step and for rename/delete (IDOR)
  - duplicate credential ids
  - malformed, oversized and deeply nested CBOR
  - password re-check, audit entries and notices
  - the MFA lockout and the auth rate limit
  - the off switch and the configuration errors
- `mobile/src/security/__tests__/passkeys.test.ts` covers the browser bridge (base64url, option conversion, feature detection and error texts) with a fake `navigator.credentials`.
- **No ceremony has been run in a real browser.** The client code is checked by type checks and by unit tests with a fake `navigator.credentials`. Run it once in Chrome and Safari before relying on it.
- The passkey routes are defined in `backend/src/api/passkey-routes.ts` and are documented here and in `backend/docs/API.md`; its consistency test reads routes from both `http-api.ts` and `passkey-routes.ts`.
