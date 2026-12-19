export interface WalletConnectController {
  readonly connecting: boolean;
  readonly generation: number;
  start(
    connect: () => Promise<void>,
    opts?: {
      onError?: (err: unknown) => void;
      onStateChange?: (connecting: boolean) => void;
    },
  ): Promise<'done' | 'error' | 'cancelled'>;
  /** Cancels the active connect attempt once; returns false if none is active. */
  cancel(): boolean;
}

/**
 * Coordinates cancelable wallet connect attempts so a hung `adapter.connect()`
 * can be aborted cleanly and a late settlement cannot clear or toast for a newer attempt.
 */
export function createWalletConnectController(): WalletConnectController {
  let generation = 0;
  let active = false;
  let cancelResolve: (() => void) | null = null;
  let activeStateChange: ((connecting: boolean) => void) | undefined;

  return {
    get connecting() {
      return active;
    },
    get generation() {
      return generation;
    },
    async start(connect, opts) {
      const myGen = ++generation;
      active = true;
      activeStateChange = opts?.onStateChange;
      const cancelled = new Promise<'cancelled'>((resolve) => {
        cancelResolve = () => resolve('cancelled');
      });
      opts?.onStateChange?.(true);
      try {
        const outcome = await Promise.race([
          connect().then(
            () => 'done' as const,
            (err) => {
              if (generation !== myGen) return 'cancelled' as const;
              opts?.onError?.(err);
              return 'error' as const;
            },
          ),
          cancelled,
        ]);
        return outcome;
      } finally {
        if (generation === myGen) {
          cancelResolve = null;
          active = false;
          activeStateChange = undefined;
          opts?.onStateChange?.(false);
        }
      }
    },
    cancel() {
      if (!cancelResolve) return false;
      const resolve = cancelResolve;
      const onStateChange = activeStateChange;
      generation += 1;
      cancelResolve = null;
      active = false;
      activeStateChange = undefined;
      onStateChange?.(false);
      resolve();
      return true;
    },
  };
}
