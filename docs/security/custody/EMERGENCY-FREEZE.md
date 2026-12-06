# Emergency freeze (`backend/src/custody/emergency-freeze.ts`)

Synthetic funds only. No real network, no real keys. This is a control, not a guarantee: it needs the independent audit listed in `docs/security/CUSTODY-ARCHITECTURE.md` before any real use.

## Rule: freezing is easy, unfreezing is hard
| Action | Who | Needs |
|---|---|---|
| Freeze (all, one asset, one network, one wallet) | any authenticated quorum member or an automated monitor | nothing else, effective at once |
| Lift a freeze | a quorum | at least `threshold` distinct members, at least `minRoles` distinct roles, each with an Ed25519 signature over the exact request, after `minFreezeMs`, before the request expires |
| Change the quorum | the current quorum | the same signed approvals over the old and new quorum digests |

One administrator holds one key. Even full control of the server process gives no second key. The server stores public keys only; the operators sign on their own devices (`requestRelease` returns the exact message to sign).

## How the state is kept
There is no flag to flip. State is derived by replaying an append-only, hash-chained event log (`custody_freeze_events`, in a custody schema that is separate from `db/migrations.ts`) and re-verifying every signature during replay:
- a forged release (no approvals, approvals from the wrong key, approvals for another freeze or request, approvals from a removed member, release before cooling-off, release after expiry) is recorded in `state().ignored` and the freeze stays;
- a broken chain (edited row, reorder, gap in the middle, wrong first row, time going backwards) blocks everything, including unrelated assets;
- a custody system whose quorum was never initialized blocks everything (`requireInitialized`, default on);
- a scoped freeze whose caller gave no value for the scoped field (for example a wallet freeze and no wallet id) blocks.
The service only appends events the replay accepts; `ignored` entries therefore only appear when someone wrote into the database directly. A security monitor should alert on any `ignored` entry (see the monitoring branch).

## Quorum rules enforced when it is created or rotated
At least 3 members, `threshold >= 2`, `minRoles >= 2`, `minRoles <= threshold`, at least `minRoles` roles present, unique ids, and unique public keys (the same key under two names would let one person count twice). Rotation invalidates every pending release request.

## What is wired
- `SandboxSpotWithdrawals.admit` refuses new reserves while `WITHDRAWAL` is blocked for the asset/wallet.
- `SandboxSpotWithdrawalDispatch.send` does not sign or send while `SIGNING` is blocked, and does NOT consume the send right, so the same process continues after a quorum release. Settling an already-sent withdrawal from evidence is not gated (it only records what happened).
- Both take an optional `OperationGate`; if it throws, the operation is blocked.
- `CREDIT` and `INTERNAL_TRANSFER` exist as operation kinds for the deposit and wallet-transfer paths added by the other custody branches.

## Residual risks (stated, not hidden)
1. Deleting the newest rows, or restoring an older copy of the whole file, can not be seen from inside the log. The state anchor (`claude/custody-state-anchor`) binds the head hash and a monotonic counter to independent witnesses.
2. Event times come from the service clock; the log only enforces that they never go backwards. A host with a skewed or attacker-controlled clock can shorten cooling-off and lengthen validity within one request lifetime.
3. A compromised member can freeze (denial of service). That is intended; the response is a quorum rotation.
4. Two members whose keys are held by the same person defeat the quorum. Key ceremony and device separation are procedural controls.
5. Replay of 'which operator is who' relies on the key registry created at initialization; initialization itself must happen in a witnessed ceremony.

Tests: `backend/tests/custody/emergency-freeze.test.ts` (15, mutation-checked against seven removed protections), `freeze-withdrawals.test.ts` (3, against the real dispatch lab), `custody-guards.test.ts` (static guard for the library).
