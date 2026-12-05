# LIVE release gates

LIVE opens only when ALL of the following hold, evaluated on every request (`src/live-trading/gates.ts`):

1. `LIVE_TRADING_ENABLED=true` (production also requires `SERVER_SECRET`);
2. a gates file (`LIVE_GATES_FILE`) with a valid detached **Ed25519 signature** (`LIVE_GATES_SIGNATURE_FILE`,
   default `<file>.sig`, base64) verified with `LIVE_GATES_PUBLIC_KEY` (base64 SPKI DER) — no key, no signature
   or a bad signature closes every gate. The optional `LIVE_GATES_SHA256` pin binds the file's exact bytes.
   In the signed file, `venueEnv` matches `LIVE_VENUE_ENV` and each of the six gates below has `status: "PASSED"`,
   non-empty `evidence`, `signedBy`, and valid UTC timestamps satisfying `signedAt ≤ now < expiresAt`;
3. the admin flag `live_trading` (staff, a session authenticated with a second factor, password re-check, audit entry);
4. per user: an active venue link, a session authenticated with TOTP or a passkey, and the compliance layer's gate allowing the action
   (KYC, age, sanctions screening, consents, jurisdiction allow-list `COMPLIANCE_ALLOWED_COUNTRIES`).

An absent file closes all six gates. An approval with a missing, invalid or expired `expiresAt` closes its gate.
Replace older signoffs without expiries with newly reviewed, signed approvals before relying on them.

**Kill switch.** Turning `live_trading` off closes placing and amending at once and stops the background
streams. Cancelling one's own orders that were placed earlier stays possible (it reduces risk): it needs a
valid session, ownership of the order and the order's link, and reaches the venue only while LIVE is on in
the environment and all six signoffs are valid and unexpired. To stop ALL venue traffic, set `LIVE_TRADING_ENABLED=false`.

Signing: `openssl genpkey -algorithm ed25519 -out gates.key`, `openssl pkey -in gates.key -pubout -outform DER | base64 -w0`
(→ `LIVE_GATES_PUBLIC_KEY`), `openssl pkeyutl -sign -inkey gates.key -rawin -in gates.json | base64 -w0 > gates.json.sig`.
The private key stays with the release owner, never on the server. **Today no gate is signed off; there is no gates file.**

File format:

```json
{ "version": 1, "sequence": 1, "venue": "bybit", "venueEnv": "testnet",
  "gates": { "technical": { "status": "PASSED", "evidence": ["link or document"], "signedBy": "Name, role", "signedAt": "2027-01-01T00:00:00Z", "expiresAt": "2027-07-01T00:00:00Z" }, "security": {…}, "financial": {…}, "integration": {…}, "legal": {…}, "operations": {…} } }
```

Issue a strictly higher positive integer `sequence` for every changed policy, including withdrawals of approval. The service records the latest authenticated sequence and content digest per venue environment in SQLite. An exact document may be read repeatedly. Older sequences and different documents with the same sequence are rejected. The database and signed policy must be recovered together. The independent mainnet floor applies even after a restore to an older database.

Mainnet also requires a detached signature over the same file at `<file>.approval.sig` using a different Ed25519 key. The approver's public key and externally maintained floor come from `LIVE_GATES_AUTHORITY_FILE` with the shape `{"publicKey":"<base64 SPKI DER>","minimumSequence":1}`. Mount that file read-only from deployment configuration maintained by the independent approver. Keep the two private keys under separate custody and outside the app and its backup. When approving a new policy or revoking a previous one, advance the floor together with releasing its two signatures. For a testnet deployment the same verification can be opted into with the authority file.

When LIVE is enabled in configuration, the background worker emits `live.release_gate_changed` in the security audit and structured logs on startup and whenever the gate result changes. Closed decisions also use the existing `INCIDENT_WEBHOOK_URL` notifier and its cooldown when configured. The event contains the venue environment and reason codes. Investigate the matching release decision or feature flag before attempting recovery.

Each criterion below must be checkable: a document, a test run, a signed agreement, a dashboard.

## Technical
- [ ] `cd backend && npm run verify` green on the release commit (CI link).
- [ ] Run the public connectivity check with `BYBIT_TESTNET_SMOKE=yes npm run smoke:live-testnet -- --public-only`. It reads BTCUSDT spot instrument rules without a key or an order; it does not satisfy the authenticated checks below.
- [ ] Run `npm run smoke:live-testnet` from `backend/` with `BYBIT_TESTNET_SMOKE=yes`, `LIVE_SMOKE_API_KEY` and `LIVE_SMOKE_API_SECRET` set in the runner's environment. This checks private REST reads and WebSocket authentication and subscription.
- [ ] Repeat with `npm run smoke:live-testnet -- --place` and a trade-only, IP-bound **testnet** key. Set `LIVE_SMOKE_PRICE` and `LIVE_SMOKE_QTY` for a small BTCUSDT PostOnly buy on testnet. Confirm that the order opened and was cancelled with zero fills. If unresolved, use the printed order link to check and cancel it on testnet before trying again.
- [ ] Contract tests re-checked against the then-current Bybit docs (spot instruments-info fields, spot rate limits — UNVERIFIED today).
- [ ] Load test: LIVE reconciliation and stream processing at the target number of linked accounts, with the SQLite write-path latency measured (target p99 write wait < 100 ms during reconciliation) — or the move to a server database (docs/final/DATABASE.md) done first.
- [ ] Clock: NTP on the host, alert when `|clockOffsetMs| > 1000`.

## Security
- [ ] Independent review of `src/live-trading` (signing, secret handling, gates, IDOR) with findings closed.
- [ ] `SERVER_SECRET` stored in a secrets manager; rotation procedure for sealed venue credentials written and rehearsed.
- [ ] Penetration test of `/v1/live/*` and `/v1/admin/live/*`.
- [ ] Egress: the production host's fixed IPs documented (users bind keys to them); no other egress to Bybit.
- [ ] Log review: no key, secret or signature in a week of production logs at `debug`.

## Financial
- [ ] Risk limits (`LIVE_MAX_*`, `LIVE_ALLOWED_SYMBOLS`) approved in writing by the person accountable for risk.
- [ ] Reconciliation procedure: who reviews `GET /v1/admin/live/reconciliation`, how often, SLA for each issue kind.
- [ ] Reconciliation measured not to block writers (see Technical) — the DEMO full reconciliation blocks writers ~4.4 s at 515 000 ledger rows (docs/final/DATABASE.md); LIVE's incremental design is not yet measured at volume.
- [ ] Fee reporting checked against venue statements on testnet.
- [ ] Confirmation that VeltriX holds no client funds (no custody) in the business model and the terms.

## Integration
- [ ] Written Bybit approval (API Broker program and/or Broker OAuth) for the intended model; broker ID issued.
- [ ] Bybit confirms the broker-ID form for V5 (header vs parameter — the two official sources differ).
- [ ] Bybit test orders per product verified by Bybit's broker team (as their FAQ requires).
- [ ] If OAuth is used: Bybit confirms the permissions, IP binding, lifetime and revocation of the key it issues.

## Legal
- [ ] Legal opinion on the activity (order transmission / broker / investment-service rules) per target jurisdiction; licence or registration obtained where required.
- [ ] Bybit's terms permit the model and the target jurisdictions (no service where Bybit itself refuses, and no circumvention).
- [ ] User terms, risk disclosure and consents published; consents wired into the compliance layer.
- [ ] Retention period for `live_orders`, `live_order_events`, `live_executions` decided (these rows are kept after account deletion today).

## Operations
- [ ] Runbook: kill switch (flag `live_trading` off → background stops, routes 403), venue outage, region 403, rate-limit storms, UNKNOWN orders, stuck reconciliation issues.
- [ ] On-call and incident contacts; alerts on venue errors, stream untrusted > 5 min, open reconciliation issues.
- [ ] Backup/restore rehearsed with `live_*` tables and sealed credentials (restore requires the same `SERVER_SECRET`).
- [ ] Reconciliation scheduled off peak / incremental pass measured (see Financial).
