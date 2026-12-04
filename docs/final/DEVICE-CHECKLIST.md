# Manual checks that need a real device or CI (not verifiable in the cloud sandbox)

Mark each line only after it was actually done; write who, when, device, build id. Emulator results are not real-device results.

## Prerequisites
- GitHub billing fixed (Settings → Billing); then run the Android build workflow once on `veltrix-final-release`.
- Backend reachable from the phone over HTTPS, in DEMO mode (`LIVE_TRADING_ENABLED` unset).
- For Passkeys: `PASSKEYS` on, `PASSKEY_RP_ID` = the backend domain, `PASSKEY_ORIGINS` listing the exact origins, Android digital asset links published for the app.

## Android (APK/AAB from CI)
- [ ] Install; first launch; register; sign in; sign out; sign in again.
- [ ] TOTP: enable in Settings, sign out, sign in with code; wrong code refused; recovery code works.
- [ ] Two accounts on one phone: data of account A (portfolio, alerts, education, AI chat) is not visible after signing in as B.
- [ ] Demo trade: market buy, limit order, cancel; balances and history match.
- [ ] Futures: open long/short, set SL/TP, partial close, liquidation case on a tight margin; ledger consistent.
- [ ] Community post/reaction/report; Education lesson + quiz progress survives restart.
- [ ] Offline / airplane mode: prices marked as saved copy; recovery after reconnect.
- [ ] Small (360x640) and large screens: no horizontal overflow; Premium Dark + Electric Lime intact.

## Passkeys (real browser and real device, separately)
- [ ] Register a passkey, sign in with it, remove it. Record browser/OS and authenticator.
- [ ] Sign-in with a passkey on an account with TOTP follows the intended policy.

## Bybit testnet (needs owner-provided testnet keys; never mainnet)
- [ ] Link keys, small testnet order, cancel, reconcile; forced disconnect resyncs; daily limits enforced.
- [ ] LIVE stays off in production until all six gates in `docs/live/RELEASE-GATES.md` are signed.
