/**
 * All time and randomness goes through a Clock so that reconnects, heartbeats, staleness and rate
 * limits can be tested deterministically with ManualClock.
 */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  random(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  random: () => Math.random(),
};

interface ManualTimer {
  id: number;
  due: number;
  fn: () => void;
  interval: number | null;
}

/** Deterministic clock for tests: time only moves when advance() is called. */
export class ManualClock implements Clock {
  private current: number;
  private nextId = 1;
  private timers: ManualTimer[] = [];
  randomValue: number;

  constructor(start = 1_700_000_000_000, randomValue = 0.5) {
    this.current = start;
    this.randomValue = randomValue;
  }

  now(): number {
    return this.current;
  }

  random(): number {
    return this.randomValue;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const timer: ManualTimer = { id: this.nextId++, due: this.current + Math.max(0, ms), fn, interval: null };
    this.timers.push(timer);
    return timer.id;
  }

  setInterval(fn: () => void, ms: number): unknown {
    const every = Math.max(1, ms);
    const timer: ManualTimer = { id: this.nextId++, due: this.current + every, fn, interval: every };
    this.timers.push(timer);
    return timer.id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((t) => t.id !== handle);
  }

  clearInterval(handle: unknown): void {
    this.clearTimeout(handle);
  }

  pendingTimers(): number {
    return this.timers.length;
  }

  /** Moves time forward, running every timer that becomes due (in order). */
  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      let next: ManualTimer | undefined;
      for (const timer of this.timers) {
        if (timer.due <= target && (next === undefined || timer.due < next.due || (timer.due === next.due && timer.id < next.id))) {
          next = timer;
        }
      }
      if (next === undefined) break;
      this.current = next.due;
      const fired = next;
      if (fired.interval === null) {
        this.timers = this.timers.filter((t) => t.id !== fired.id);
      } else {
        fired.due += fired.interval;
      }
      fired.fn();
    }
    this.current = target;
  }
}
