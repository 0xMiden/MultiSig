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
      result.failed.push({ id, message: error instanceof Error ? error.message : String(error) });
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
