import type { SpotAccountingReport } from './spotAccountingEvidence.ts';

export type AccountingLoad = { kind: 'idle' | 'loading' | 'error' } |
  { kind: 'ready'; report: SpotAccountingReport };

/** Explicit, single-flight private read; stop discards even a transport that ignores cancellation. */
export function createSpotAccountingLoad(
  read: (signal: AbortSignal) => Promise<SpotAccountingReport>,
  publish: (state: AccountingLoad) => void,
) {
  let focused = false;
  let active: AbortController | null = null;
  return {
    start() { focused = true; },
    stop() {
      focused = false;
      active?.abort();
      active = null;
      publish({ kind: 'idle' });
    },
    async request() {
      if (!focused || active) return;
      const controller = new AbortController();
      active = controller;
      publish({ kind: 'loading' });
      try {
        const report = await read(controller.signal);
        if (active === controller && !controller.signal.aborted) publish({ kind: 'ready', report });
      } catch {
        if (active === controller && !controller.signal.aborted) publish({ kind: 'error' });
      } finally {
        if (active === controller) active = null;
      }
    },
  };
}
