# Offline Spot reconciliation report

From `backend`, point the command at a **standalone synthetic SQLite copy** in a private temporary directory. Use the existing SQLite online-backup producer on a synthetic fixture to prepare the copy in DELETE journal mode; do not use a raw copy of a running WAL database, point this command at a running database, or supply production data.

```sh
node --experimental-strip-types scripts/spot-reconcile-report.ts --offline-copy /tmp/veltrix-offline-check/example.sqlite
```

The operator must explicitly supply the absolute path. Physical reads are read-only and immutable; the command rejects symlinks, hard links, files outside the system temp directory, WAL-format files and sidecars. Keep the copy unchanged while checking it. The CLI has no fallback to `DATABASE_PATH`, no network or data repair, and does not migrate the copy.

One JSON record is printed. Exit **0** means the checked invariants held, **1** means at least one reported invariant failed, and **2** means the copy was refused or unreadable. There are aggregate row counts and invariant counts only, with no identities, paths, balances, payloads, or raw SQLite diagnostics. A pending command count by itself does not indicate corruption. The check covers SQLite integrity and foreign keys, sandbox journal/projections, reserves, fees, outbox sequence continuity and its association with processed commands and recorded trades. It cannot certify that a backup is current, that all historical data were captured, or that non-Spot accounting, real custody or production restores are safe.
