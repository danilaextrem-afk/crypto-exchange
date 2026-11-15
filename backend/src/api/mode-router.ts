/**
 * The mode router: the ONE seam between the two trading modes.
 *
 *   SANDBOX (DEMO) — virtual funds, the in-house engine in src/demo-trading, routes /v1/demo/*.
 *   LIVE           — orders on the user's own venue account through the ExecutionVenue port
 *                    (src/live-trading), routes /v1/live/*, closed unless every release gate holds.
 *
 * No DEMO module imports src/live-trading and src/live-trading imports no DEMO module; only this file
 * imports src/live-trading (tests/live-guard.test.ts). The two modes share no tables, types or routes.
 */
import type { LiveConfig } from '../config/config.ts';
import { CLOSED_LIVE_CONFIG, LiveTradingModule } from '../live-trading/module.ts';
import type { LiveTradingDeps } from '../live-trading/module.ts';
import { liveRoutes } from '../live-trading/live-routes.ts';
import type { LiveRoute, LiveRouteDeps } from '../live-trading/live-routes.ts';

export type TradingMode = 'SANDBOX' | 'LIVE';
export const MODE_PREFIX: Readonly<Record<TradingMode, string>> = { SANDBOX: '/v1/demo', LIVE: '/v1/live' };

export type { LiveTradingModule, LiveTradingDeps, LiveRoute, LiveRouteDeps };

/** Builds the LIVE module. Without a `live` section in the configuration everything stays closed. */
export function createLiveMode(deps: Omit<LiveTradingDeps, 'config'> & { config: LiveConfig | undefined }): LiveTradingModule {
  return new LiveTradingModule({ ...deps, config: deps.config ?? CLOSED_LIVE_CONFIG });
}

export function liveModeRoutes<R>(deps: LiveRouteDeps<R>): Array<LiveRoute<R>> {
  return liveRoutes(deps);
}
