/** Focus-scoped private refresh: one request at a time, periodic fallback for other markets,
 * and coalesced early refresh when the public market reports a trade. No private data on WS. */
export function startSpotAccountRefresh(options: {
  refresh: (signal: AbortSignal) => Promise<void>;
  intervalMs?: number;
  minIntervalMs?: number;
  onError?: (error: unknown) => void;
}): { request(): void; stop(): void } {
  const interval = options.intervalMs ?? 5_000;
  const minimum = options.minIntervalMs ?? 1_000;
  let stopped = false;
  let running: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastStarted = Number.NEGATIVE_INFINITY;
  let pending = false;

  function schedule(delay: number) {
    if (stopped) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void run(); }, delay);
  }

  async function run() {
    if (stopped || running) return;
    pending = false;
    lastStarted = Date.now();
    const controller = new AbortController();
    running = controller;
    try { await options.refresh(controller.signal); }
    catch (error) { if (!controller.signal.aborted && !stopped) options.onError?.(error); }
    finally {
      running = null;
      if (!stopped) schedule(pending ? Math.max(0, minimum - (Date.now() - lastStarted)) : interval);
    }
  }
  void run();
  return {
    request() {
      if (stopped) return;
      pending = true;
      if (!running) schedule(Math.max(0, minimum - (Date.now() - lastStarted)));
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      running?.abort();
    },
  };
}
