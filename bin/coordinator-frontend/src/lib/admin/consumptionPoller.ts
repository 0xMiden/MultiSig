import type { ConsumptionState, NetworkNoteConsumption } from './consumption';

/**
 * An admin change's lifecycle state plus, when the node has one, the ntx-builder's reason the note
 * has not applied (`detail`). `detail` is surfaced to the user: it is the faucet-side execution
 * error for a note that executed on the multisig but the faucet rejects when consuming it (e.g.
 * "new max supply is less than current token supply"), which would otherwise be invisible.
 */
export interface AdminNoteConsumption {
  state: ConsumptionState;
  detail?: string;
  /**
   * Why the note's status could not be checked (the node did not answer, its id could not be
   * worked out). Says nothing about the contract: the note is not known to have failed.
   */
  checkError?: string;
}

export interface ConsumptionPollOptions {
  /** The node's ntx-builder view of the note (`getNetworkNoteConsumption`). */
  networkStatus: () => Promise<NetworkNoteConsumption | 'not_found'>;
  /** The local fallback for a note the node has no record of (`isNoteConsumed`). */
  locallyConsumed: () => Promise<boolean>;
  /** Receives every state the poll establishes; never called after a terminal state or `cancel`. */
  onResult: (result: AdminNoteConsumption) => void;
  intervalMs: number;
  /**
   * Consecutive failed checks tolerated before the poll reports that it could not check
   * (`checkError`). It keeps polling after that, backing off up to 8 intervals between checks.
   */
  maxErrors: number;
  /**
   * Consecutive checks in which neither the node nor this client knows the note, after which the
   * poll stops without a result (the row keeps its last state). Unbounded when absent.
   */
  maxNotFound?: number;
}

/**
 * Polls whether an admin note has been consumed, until it has (`applied`), the node gives up on it
 * (`failed`), or the returned function is called. After `maxErrors` checks in a row fail it reports
 * `checkError` (the note's state is unknown, not failed) and keeps asking, less often.
 *
 * One check runs at a time: the next is scheduled `intervalMs` after the previous one has answered,
 * so a slow node cannot stack up checks, and a late answer cannot land on top of a newer one. Once
 * the poll has stopped -- terminal result or cancel -- it reports nothing more, including from a
 * check that was already in flight.
 *
 * The primary signal is the node's view; when it has no record of the note (`'not_found'`: not yet
 * ingested, or consumed and dropped) the local check catches the applied case, and otherwise the
 * poll keeps waiting without reporting. Any check that answers resets the failure count.
 */
/** The interval multiplier once `maxErrors` checks in a row failed: 2, 4, then 8 at most. */
function backoffFor(errors: number, maxErrors: number): number {
  return errors < maxErrors ? 1 : Math.min(2 ** (errors - maxErrors + 1), 8);
}

export function startConsumptionPoll(options: ConsumptionPollOptions): () => void {
  const { networkStatus, locallyConsumed, onResult, intervalMs, maxErrors, maxNotFound = Infinity } = options;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let consecutiveErrors = 0;
  let consecutiveNotFound = 0;
  let errorReported = false;
  const backoff = (errors: number) => backoffFor(errors, maxErrors);

  /** The result of one check, or null when it establishes nothing new. */
  const check = async (): Promise<AdminNoteConsumption | null> => {
    const net = await networkStatus();
    if (net !== 'not_found') return { state: net.state, detail: net.detail };
    return (await locallyConsumed()) ? { state: 'applied' } : null;
  };

  const finish = (result: AdminNoteConsumption) => {
    stopped = true;
    onResult(result);
  };

  const run = async () => {
    timer = undefined;
    try {
      const result = await check();
      if (stopped) return;
      consecutiveErrors = 0;
      if (result?.state === 'applied') return finish({ state: 'applied' });
      if (result?.state === 'failed') return finish(result);
      // A check that answers replaces an error reported earlier; one that establishes nothing
      // reports the plain waiting state once, so the error does not outlive the outage.
      const shown = result ?? (errorReported ? { state: 'awaiting_consumption' as const } : null);
      errorReported = false;
      if (shown) onResult(shown);
      if (result) {
        consecutiveNotFound = 0;
      } else if (++consecutiveNotFound >= maxNotFound) {
        // Neither the node nor this client knows the note: stop asking, claim nothing.
        stopped = true;
        return;
      }
    } catch (err) {
      if (stopped) return;
      consecutiveErrors += 1;
      if (consecutiveErrors >= maxErrors) {
        errorReported = true;
        onResult({ state: 'awaiting_consumption', checkError: err instanceof Error ? err.message : String(err) });
      }
    }
    // `onResult` may have cancelled the poll.
    if (!stopped) timer = setTimeout(run, intervalMs * backoff(consecutiveErrors));
  };

  void run();

  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
