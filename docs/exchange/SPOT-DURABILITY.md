# Independent spot: durability and intake boundaries

Sandbox only. File-backed SQLite now uses WAL and synchronous=FULL on each connection. This improves the durability of acknowledged transactions against power loss on storage honoring fsync; it does not replace persistent storage, backups, restore drills or independent operational validation. Prior NORMAL-mode commits are not retroactively made durable. Throughput must be remeasured; earlier benchmark results are not valid for this policy.

Queue intake rejects malformed runtime envelopes before inserting any row or consuming an idempotency key. Account and key are bounded strings (1–128 characters, no control characters or surrounding whitespace); system accounts cannot submit commands. Market syntax is uppercase ASCII alphanumeric, 2–24 characters. Price and quantity are strings of at most 48 characters, matching the Decimal input limit. Cancellation IDs must be strings of at most 19 characters. Business validation and permission checks still belong to the authenticated intake and settlement worker; syntactically valid but unlisted markets must be refused by the future intake service. No public write routes or LIVE activation are introduced.

Regression tests check actual connection pragmas, reopen/idempotency and malformed envelopes leaving no queued commands. These tests are not physical power-loss testing.
