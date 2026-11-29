# LIVE — production activation blockers

Everything listed here is **missing today**. Nothing in this repository states or implies that a real
venue connection, a licence or a partner approval exists.

## Accesses that do not exist
- No authenticated mainnet or Testnet request has been verified. A credential-free Testnet connectivity check was attempted.
- No Bybit API Broker program membership, no broker ID.
- No Bybit Broker OAuth application (`client_id` / `client_secret`); OAuth answers `LIVE_NOT_AVAILABLE`.
- No fixed production egress IPs published for users to bind their keys to.

## Approvals and licences that do not exist
- No licence, registration or legal opinion for transmitting orders on behalf of users in any jurisdiction.
- No written confirmation from Bybit that the model (user-supplied keys and/or OAuth through VeltriX) is permitted.
- No sign-off of any of the six release gates; no gates file exists.

## Integrations still missing
- The compliance layer (`src/compliance`) has no identity, sanctions-screening or GeoIP provider integrated; its gate denies every live action, and `COMPLIANCE_LIVE_ENABLED=true` is refused in production.
- No transaction-monitoring provider (`MONITORING_NOT_CONFIGURED` for trading actions).
- The mobile app has no LIVE screens (out of scope of this work).

## Audits and tests still missing
- Independent security review and penetration test of the LIVE code and routes.
- Authenticated testnet smoke (`npm run smoke:live-testnet`) — **NOT RUN**. The public endpoint check returned `UNAVAILABLE_REGION` from the development runner on 2026-11-28. Run the checks from an authorized host that Bybit accepts, using Testnet-only credentials scoped to that host’s fixed egress IP.
- Load test of LIVE reconciliation and stream processing on the SQLite write path (the DEMO full reconciliation was measured to block writers ~4.4 s at 515 000 ledger rows; the LIVE incremental reconciliation is unmeasured at volume).
- Verification of the parts of the Bybit docs that could not be read here (spot instruments-info fields, spot order rate limits, meaning of `ips` for unbound keys) — see BYBIT-INTEGRATION-REPORT.md §3.

## Known design limits to resolve before production
- Single process, SQLite: one node only; no hot standby for the order state machine.
- Account deletion refuses accounts with nonterminal VeltriX LIVE orders. Terminal LIVE order/execution records are retained (no FK). The retention schedule still requires the Legal gate.
- When the gates are closed, background recovery does not run: orders left `UNKNOWN` stay so until LIVE is reopened (by design: nothing is sent while closed).
- Rate-limit buckets are per process memory.
