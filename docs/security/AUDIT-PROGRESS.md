# Independent security audit — progress log

Branch `security/independent-audit`, based on `integration/veltrix-2.0-rc2` @ `cc6f1a6`. Synthetic funds only; nothing was sent to a real venue. No guarantee of security is given.

## Baseline (re-run, not trusted)
Backend 1140/1140 + app logic 311/311 = **1451** (matches the stated RC2 baseline). Backend `tsc`: 0 errors.
After this audit's changes: backend 1145/1145, app 311/311, `tsc` 0 errors. CI could not be used (see blockers).

## Findings
| ID | Severity | CVSS 3.1 | Component | Status |
|---|---|---|---|---|
| SA-01 | Medium | 5.3 `AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L` | `websocket/ws-connection.ts` | **Fixed** |
| SA-02 | Low | 3.1 | `exchange/` spot: no cap on open orders per account | Open (documented) |
| SA-03 | Low | 3.7 | CI: third-party actions pinned by tag, signing key on disk during build | Open |
| SA-04 | Info | – | Custody and withdrawals | Not implemented (blocker for real funds) |
| SA-07 | Low | 3.4 | `live-trading/gates.ts` signed gates file | Open (documented) |
| SA-06 | Low–Medium | 4.9 `AV:N/AC:L/PR:H/UI:N/S:U/C:N/I:H/A:N` | `ops/remote-backup.ts` snapshot rollback | **Fixed** (legacy window remains) |
| SA-05 | Hypothesis, not a defect | – | Admin gate vs. sessions made before 2FA | Already mitigated; now pinned by a test |

**SA-01 — unbounded write buffer on PING flood (CWE-400).** The slow-consumer limit (`maxBufferedBytes`) was checked only in `send()`. A client that sent PING frames (125-byte payloads) and never read the PONGs made the server buffer every echo: 10.16 MB held by one connection against a 64 KB limit in the reproduction. Fix: the same check now runs before each PONG (`dropIfSlow`). Regression test `backend/tests/ws-ping-flood.test.ts` fails on the old code (10 160 000 bytes buffered) and passes now. Related earlier fix on this branch lineage: fragment-count cap (`ws-fragment-flood.test.ts`).

**SA-02.** `SpotSettlement.place` accepts any number of resting orders per account (the DEMO engine caps at 50). Each placement may load the whole book (`matchingOrders` → `openOrders`), so one account can slow matching down. Limited to the sandbox: `createApp` refuses the spot sandbox unless the host is `127.0.0.1`, data mode is `simulated`, `NODE_ENV` is not production and LIVE is off. Not fixed here to avoid colliding with the `dev1/dot-backend/mixed-book-*` and `matching-depth` branches, which work on the same code. Suggested fix: reject a GTC order that would rest when the account already has N open orders.

**SA-03.** (Pinned since: all nine actions in 11 workflows now reference a full commit SHA with the tag in a comment; SHAs were read from the action repositories with `git ls-remote`. NOT exercised by CI, which cannot run until billing is fixed: if a run fails to resolve an action, compare with the SHA list in the diff.) Original finding: actions use mutable tags (`softprops/action-gh-release@v2`, `reactivecircus/android-emulator-runner@v2`, `gradle/actions/setup-gradle@v4`). The release keystore is written to disk before `npm`/Gradle build steps run. Suggested: pin by commit SHA; sign in a separate job that downloads the unsigned artifact.

**SA-04 (custody).** There are no withdrawal routes: `/v1/exchange/availability` reports funding, deposits, withdrawals and transfers as closed. `funding/processing.ts` holds pure state machines only (hold → broadcast → settle, unknown outcome stays held, one-time approval bound to wallet/operation/address/amount/expiry). Missing for any real-money use: key custody (HSM/MPC/multisig), hot/cold split, independent second approval, per-asset velocity limits across all admins, an emergency freeze that an admin cannot lift alone. Today a compromised server or one admin cannot move real funds only because no such path exists.

**SA-07 — signed gates: no expiry required, no version counter, key lives next to the server (CWE-613, CWE-345).** Reviewed `readReleaseGates`: Ed25519 over the exact file bytes, `venueEnv` binding, optional SHA-256 pin, every malformed entry closes the gate (the newest change, fail-closed). Gaps: (a) `expiresAt` is optional, so a sign-off such as `legal` or `security` never lapses unless the signer remembers to set it; (b) `version` is a schema number, not a monotonic counter, so an attacker with write access to the file system can put back an OLDER, validly signed file in which a gate that was later revoked is still PASSED; (c) the verification key is read from `LIVE_GATES_PUBLIC_KEY` in the same environment as the server, so whoever controls that environment can replace both key and file and open the gates themselves. Impact today: none (LIVE has never been enabled, no keys). Before any real use: make `expiresAt` mandatory for every gate, add a monotonic `sequence` the server persists and refuses to go back on, pin the public key outside the server's reach (build-time constant or a separate approver service), and require an independent second approver. (c) is why SA-04 stands: one compromised server can still authorise LIVE by itself.

**SA-06 — rollback of off-site snapshots (CWE-345).** Snapshots are AES-GCM authenticated, but "the newest" is chosen by FILE NAME and the name was not part of the authenticated data. Anyone who can write to the store (a leaked `REMOTE_BACKUP_TOKEN`) could re-upload an old valid snapshot under a newer name; after the next disk loss the server would restore stale state (spent balances back, bans undone). Reproduced: the forged name `…230000` was restored instead of the real newest `…110000`. Fix: new format `VXS2` binds the name into the GCM additional data; restore passes the name it found the file under. Legacy `VXS1` snapshots still open so that disaster recovery keeps working across the upgrade. Tests: `backend/tests/audit-snapshot-rollback.test.ts` (fails on the old code). **Residual:** until the old `VXS1` snapshots are rotated out (`REMOTE_BACKUP_KEEP`), a legacy snapshot can still be replayed under a newer name; afterwards the rollback is closed. Also not covered: deleting the newest snapshots (availability) and a store that serves a stale listing.

**SA-05 (checked and refuted).** `staff()` (admin gate) asks whether the ACCOUNT has 2FA, not whether the SESSION passed a second factor (LIVE does check the session). That would let a password-only session made before 2FA into the panel. It does not: `POST /v1/me/mfa/enable` and `/disable` call `revokeOtherSessions`, so such a session dies. Nothing tested this, so `backend/tests/audit-mfa-session.test.ts` now does; it fails if the revoke is removed. Residual: the one session that enabled 2FA stays password-flagged but has just proved the TOTP code. Hardening idea: make `staff()` use `sessionSecondFactor` like LIVE (needs test helper changes: many tests reuse the enabling session).

## Reviewed, no defect found
- Admin: all 13 `/v1/admin/*` routes call `staff()` with a permission; roles: support/moderator limited, `admin` full; role change needs `roles.manage` + password, audited, last admin cannot be removed, admins cannot be suspended or suspend themselves.
- Spot sandbox: `spot-ledger` (double entry, replay by reference, conflict detection), `spot-match` (price-time priority, FOK, POST_ONLY, self-trade), `spot-settlement` (reserve / price-improvement release / fees from the received asset, atomic with queue result and outbox), `spot-command-queue` (idempotency per account+key, one transaction per command), `spot-fees`, public history (no account or order ids leaked), ownership checks on orders, commands and executions (IDOR).
- Funding: `processing.ts`, `sandbox-spot-deposits.ts` (credited once after finality, reorg before finality never credited, after credit goes to REVIEW, idempotent issuance key). Note: a deposit marked DROPPED is terminal; a real chain that re-includes the transfer would need a manual path (liveness, sandbox only).
- Auth: opaque 256-bit session tokens stored as SHA-256, sliding expiry with a hard limit, revoke-others on password change, email code compared in constant time with an attempt counter (no await between read and write, so no race), equal-time path for unknown e-mail. No JWT and no password-recovery flow exist (accounts cannot be recovered by e-mail).
- API: body limit by header and by stream, JSON content-type, ops endpoints behind constant-time tokens (full / read-only), `/v1/ops/*` hidden (404) when no token is set, security headers, CSP `script-src 'self'`, HSTS, SQL built only from constants (no user input in identifiers), `Math.random` only for jitter and client request ids.
- Mobile: session token in SecureStore (web uses storage, mitigated by CSP), `allowBackup: false`, risky Android permissions blocked.
- Infra: Docker runs as `node`, no secrets baked in; compose has `read_only`, `cap_drop: ALL`; workflows have least-privilege `permissions`, no `pull_request_target`.

## Not tested / not reviewed (candidates for the next pass)
LIVE trading layer: orders, Bybit adapter and WebSocket re-read earlier (no defect); the only change since is a fail-closed hardening in `gates.ts`, reviewed, passkeys/WebAuthn against a real browser, admin role matrix route by route, KYC webhook, backup/restore scripts under `ops/`, `npm audit` and SAST (no network or tools in this environment), Android binary analysis (no SDK), dynamic fuzzing of the HTTP layer, community moderation changes since RC1.

## Launch blockers (real funds stay disabled)
1. No custody controls (SA-04). 2. No independent professional review. 3. CI has not run: GitHub billing block, so no CI evidence for this branch. 4. Android and Passkeys unverified on real devices. 5. LIVE never exercised against a real or test venue with keys.

## Next tasks
Backup/restore adversarial test (tampered archive); SA-02 cap once the mixed-book branches land; move release signing into a separate job; re-pin actions when bumping versions.
