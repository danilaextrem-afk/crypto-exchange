# SONNET → Fable 5.2 handoff

Branch `veltrix-final-release`, PR #12 (do **not** merge). Everything is DEMO / virtual funds; LIVE is off by default and was never contacted.

## 1. Exact HEAD
Code HEAD verified by this session: `487653185c8abff6f28a365181c2b49e525187d2` (`4876531`).
This document is added in the commit right after it (`git log -1 -- docs/final/SONNET-HANDOFF.md`); the document commit changes no code. Verify with `git rev-parse HEAD`.

## 2. Fixes / additions in this session (each with a test)
| Commit | What | Test |
|---|---|---|
| `1e84e79` fix(mobile) | On-device data (education, portfolio, price alerts, chart settings, AI chat) was shared between accounts on one phone. Now tied to an owner: wiped on a different account, kept on the same one, forgotten on account deletion. | `mobile/src/auth/__tests__/localData.test.ts` (5) |
| `5334a6c` | LIVE daily notional limits (per user / platform) pinned: refused before send, REJECTED releases budget, UNKNOWN keeps it, idempotent replay at limit, 5 parallel → exactly 2. No defect found, regression coverage only. | `backend/tests/live-daily-limits.test.ts` (5) |
| `7d08ea0`, `1159b71` | Futures lifecycle HTTP E2E: long/short profit, liquidation (loss = margin), SL on gap, TP on short, protection added later, reconciliation (ledger identity free_after = free_before − fees + realizedPnl). Mutation-checked, not vacuous. | `backend/tests/futures-lifecycle-e2e.test.ts` (7) |
| `180e210`, `4876531` | Web-preview E2E: two stale steps fixed (passkey button ambiguity, TOTP 30 s boundary flake); Futures, Community, Education routes registered; Futures step added; school/forum icons. | `tools/web-preview/e2e.mjs` |

Audited, no defect found: futures math/service, WebAuthn/passkeys, community, LIVE orders, Bybit V5 signing/transport/venue/private-stream (reconnect, heartbeat, auth refusal, malformed event → resync).
Not read line by line: `bybit/parse.ts` (decimal parsing; covered by existing parse tests only).

## 3. Tests actually run (local, at `4876531`)
- Backend `node:test`: **967/967** pass.
- Mobile unit tests: **277/277** pass.
- Backend `tsc --noEmit` (TS 6.0.3 from `/opt/npm-tools`): **0 errors**. Mobile-check tsconfig: **0 errors**. Full mobile typecheck: 4 errors, all environment-only (missing Expo native typings in this sandbox).
- Web preview build + Chromium E2E (Playwright, real mobile code against `dev:fake` backend): **34/34** at `4876531` (run earlier in the session; not repeated after the final gate because no code changed).
- Futures suites: 82/82.

## 4. What remains
- **CI has never been green on this branch**: GitHub Actions jobs do not start because of an account billing / spending-limit block ("recent account payments have failed"). Not a code problem. Owner must fix Settings → Billing; until then rely on local gates. Commits use `[skip ci]`.
- Android APK/AAB: not built (no Android SDK / emulator here). No real-device or emulator verification.
- Passkeys/WebAuthn: unit/HTTP-tested only; **not** verified in a real browser or on a device.
- Community and Education: backend tested; web-preview E2E has routes but no scripted steps.
- `veltrix-phase10-ci.yml` PR trigger targets base `veltrix`; PR #12 base not verified.
- No artifact links exist; none should be claimed.

## 4a. Later additions (after `62ca475`)
- `af462f2` fix(websocket): a message could be split into unlimited empty fragments (byte limit alone did not bound the list); now closed with 1008 after 64 fragments. Test: `backend/tests/ws-fragment-flood.test.ts`.
- `79f7f1d` randomised `Decimal` test against a BigInt reference (no defect found).
- Minor, not fixed: `mobile/src/api/marketStream.ts` watchdog detects a silent socket only through quotes; a screen subscribed to an order book alone would keep showing a stale book as live on a half-open connection. Trading uses quotes, so no money risk. Check whether the server pushes books periodically before adding a book timeout.
- Audited, no defect: HTTP body/timeouts, rate limiter, Community moderation and reports, mobile idempotency keys (futures).

## 5. Critical risks
1. No CI evidence at all → first CI run after billing fix may expose environment differences (Node version, Expo install).
2. LIVE layer is only tested against a local mock Bybit V5; real exchange behavior (rate limits, error codes, WS) is unverified. Must stay disabled in production.
3. Futures SL/TP rely on a 1 s background timer (`DEMO_LIMIT_CHECK_MS`); a stalled timer or stale price delays triggers. `/v1/futures/history` does not trigger checks.
4. Mobile typecheck is incomplete here (4 env errors) — confirm in a full Expo environment.
5. SQLite single-node persistence; off-site encrypted snapshots exist but restore was tested only locally.

## 6. Tasks for Fable 5.2 (in order)
1. Confirm billing fixed, then run the workflows once on this branch; fix only real failures.
2. Build Android APK/AAB in CI; install on an emulator, then a real device; keep login + TOTP as is.
3. Real-browser WebAuthn check (Chromium virtual authenticator) and, separately, a device check; record as such.
4. Add Community and Education steps to `tools/web-preview/e2e.mjs`.
5. Read `bybit/parse.ts` and add property-style tests for decimal edge cases (very small/large, exponent notation, empty strings).
6. Verify base branch of PR #12 vs the workflow trigger.
7. Re-run: backend tests, mobile tests, both tsc configs, web build + E2E; update `TEST-REPORT.md` and `FINAL-STATUS.md` with the new numbers.

## 7. External constraints
- GitHub Actions free minutes are exhausted: do not trigger workflows until billing is fixed; use `[skip ci]`.
- No paid services; no real money, orders or wallets; do not enable LIVE in production; keep all protective limits and gates.
- Do not merge PR #12; do not touch `freevpn` or change the default branch; no iOS/macOS workflows.
- Market-data providers' regional restrictions must not be bypassed.
- LIVE activation requires all six signed gates (technical, security, financial, integration, legal, operations; see `docs/live`) plus a legal/compliance review (KYC/AML, sanctions, licensing in the target jurisdictions) by the owner; engineering cannot substitute for it.
- Keep Premium Dark + Electric Lime design.
