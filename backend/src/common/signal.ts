/** Minimal typed event hub. A throwing listener never breaks the others. */
export class Signal<T> {
  private readonly listeners = new Set<(value: T) => void>();
  private readonly onError: ((error: unknown) => void) | undefined;

  constructor(onError?: (error: unknown) => void) {
    this.onError = onError;
  }

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(value: T): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(value);
      } catch (error) {
        this.onError?.(error);
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}
