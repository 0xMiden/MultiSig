/** Default upper bound for direct WASM `RpcClient` calls, which have no deadline of their own. */
export const DEFAULT_RPC_TIMEOUT_MS = 15_000;

/**
 * Rejects with `new Error(message)` if `promise` does not settle within `ms`.
 * Clears the timer as soon as `promise` settles so short-lived calls leave no dangling handles.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(message));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (timedOut) {
          try {
            onLateResolve?.(value);
          } catch {
            // Detached post-timeout cleanup must not surface an unhandled rejection.
          }
          return;
        }
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (!timedOut) reject(error);
      },
    );
  });
}
