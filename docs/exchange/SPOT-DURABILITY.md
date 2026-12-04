# Independent spot: durability and intake boundaries

Sandbox only. File-backed SQLite now uses WAL and synchronous=FULL on each connection. This improves the durability of acknowledged transactions against power loss on storage honoring fsync; it does not replace persistent storage, backups, restore drills or independent operational validation. Prior NORMAL-mode commits are not retroactively made durable. Throughput must be remeasured; earlier benchmark results are not valid for this policy.

Queue intake rejects malformed runtime envelopes before inserting any row or consuming an idempotency key. Account and key are bounded strings (1–128 characters, no control characters or surrounding whitespace); system accounts cannot submit commands. Market syntax is uppercase ASCII alphanumeric, 2–24 characters. Price and quantity are strings of at most 48 characters, matching the Decimal input limit. Cancellation IDs must be strings of at most 19 characters. Business validation and permission checks still belong to the authenticated intake and settlement worker; syntactically valid but unlisted markets must be refused by the future intake service. No public write routes or LIVE activation are introduced.

Regression tests check actual connection pragmas, reopen/idempotency and malformed envelopes leaving no queued commands. These tests are not physical power-loss testing.

## Offline withdrawal destinations

A new sandbox reserve needs an exact operation approval, an active destination decision keyed by wallet, asset and address, and sufficient wallet and shared asset budgets for the UTC day. The admission service checks all three within the reservation transaction. The operator records destination decisions separately from operation approvals. Only the latest decision applies. `ALLOW` has an inclusive start and an exclusive expiry. A newer `DENY` blocks new reservations immediately and superseded decisions cannot be reinstated by replay. Existing holds remain readable for reconciliation.

Backup preflight checks the schema and immutability triggers of the destination history where present. Legacy archives can be restored with an empty destination policy. Keep new admissions closed until the operator synchronizes the decisions issued after the backup checkpoint. These controls are limited to the offline synthetic ledger.

An operation approval and its review carry two distinct operator IDs from the trusted offline process. Both must approve the exact immutable intent and be unexpired at the time of reservation. The ledger records the review separately. An explicit denial is final for that operation ID. Pending approvals created before the two-person policy require new operation IDs and current approvals; prior holds remain readable. The offline service does not authenticate operator identities. A future submission interface must derive them from independently authenticated operators and preserve the same review evidence.
