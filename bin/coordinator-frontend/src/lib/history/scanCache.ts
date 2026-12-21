/**
 * One scan per key at a time, shared by everyone who asks for that key. A caller asking for the
 * key in flight joins it; one asking for a key already answered gets that answer. Asking for
 * another key aborts the scan in flight (its answer is no longer wanted) and starts the new one;
 * `cancel` aborts it without starting anything. A failed scan is not kept.
 */
export interface KeyedScan<T> {
  get(key: string, start: (signal: AbortSignal) => Promise<T>): Promise<T>;
  cancel(): void;
}

export function createKeyedScan<T>(): KeyedScan<T> {
  let current: { key: string; promise: Promise<T>; controller: AbortController } | null = null;
  return {
    get(key, start) {
      if (current?.key === key) return current.promise;
      current?.controller.abort();
      const controller = new AbortController();
      const promise = start(controller.signal);
      const entry = { key, promise, controller };
      current = entry;
      promise.catch(() => {
        if (current === entry) current = null;
      });
      return promise;
    },
    cancel() {
      current?.controller.abort();
      current = null;
    },
  };
}
