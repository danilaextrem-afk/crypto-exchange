# Release candidate package verification

The independent backend workflow runs on pull requests targeting `integration/veltrix-2.0-rc*` as well as pushes. Its package check builds the Docker image and starts an isolated container on loopback with `LIVE_TRADING_ENABLED=false`, a random temporary server secret and a disposable volume. The container and volume are removed after the check. It does not deploy or publish a release.

The Docker web build copies `mobile/vendor/` before `npm ci`, because the lockfile links two local packages. This preserves the vendored dependency fixes during a clean install.

To check a locally running disposable candidate, use (from the repository root):

```sh
bash tools/deploy-check/rc-package-smoke.sh http://127.0.0.1:8080
node --test tools/deploy-check/rc-package-smoke.test.mjs
```

The smoke gate requires a healthy API, all six named independent exchange capabilities closed, a standalone web manifest, a real JavaScript asset and unavailable unauthenticated operator metrics. Its fixtures also confirm that incorrect availability, HTML masquerading as JavaScript or exposed metrics fail the gate. It is deliberately not a check of live market-data connectivity, real-money readiness, custody, regulatory approval or Android signing. Those require separate evidence.

A local Expo export and the compiled production-mode backend can exercise the same smoke gate when Docker is unavailable. That is useful evidence but does not replace a green container CI run. Record the exact tested commit and distinguish local results from GitHub Actions results.
