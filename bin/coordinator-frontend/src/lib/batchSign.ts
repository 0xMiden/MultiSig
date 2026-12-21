import { errorText } from './errors';

export interface BatchFailure {
  id: string;
  message: string;
}

export interface BatchResult {
  signed: string[];
  failed: BatchFailure[];
}

/**
 * Signs each proposal in turn and keeps every failure's own reason, so one
 * failure is neither hidden by a later success nor merged into a count.
 */
export async function signEach(
  ids: readonly string[],
  sign: (id: string) => Promise<unknown>,
  opts?: { shouldContinue?: () => boolean },
): Promise<BatchResult> {
  const result: BatchResult = { signed: [], failed: [] };
  for (const id of ids) {
    if (opts?.shouldContinue && !opts.shouldContinue()) break;
    try {
      await sign(id);
      result.signed.push(id);
    } catch (error) {
      result.failed.push({
        id,
        message: errorText(error) ?? (typeof error === 'string' || (error !== null && typeof error === 'object') ? 'Unknown error' : String(error)),
      });
    }
  }
  return result;
}

/**
 * Whether "Sign selected" is held back: while the batch runs, and while any other account
 * operation runs, during which every signature would refuse.
 */
export function batchSignDisabled(state: { batchSigning: boolean; accountOperationBusy: boolean }): boolean {
  return state.batchSigning || state.accountOperationBusy;
}

/** Keeps only currently signable proposal IDs in the active batch selection, preserving order. */
export function selectSignableIds(selectedIds: readonly string[], signableIds: readonly string[]): string[] {
  const allowed = new Set(signableIds);
  return selectedIds.filter((id) => allowed.has(id));
}

/**
 * Acquires the synchronous operation lock for one proposal sign, rejects if another operation
 * holds the lock or the loaded account changed before starting, and always releases the lock.
 */
export async function withProposalSignLock<T>(
  lock: { tryAcquire(id: string): boolean; release(id: string): void },
  lockId: string,
  opts: {
    isBlocked: () => boolean;
    isCurrent: () => boolean;
    busyError: () => Error;
    changedError: () => Error;
  },
  run: () => Promise<T>,
): Promise<T> {
  if (opts.isBlocked() || !lock.tryAcquire(lockId)) {
    throw opts.busyError();
  }
  try {
    if (!opts.isCurrent()) throw opts.changedError();
    return await run();
  } finally {
    lock.release(lockId);
  }
}
