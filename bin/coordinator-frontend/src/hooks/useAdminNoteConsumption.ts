'use client';

import { useEffect, useState } from 'react';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { useMultisig } from '@/contexts/MultisigContext';
import { initAdminWasm } from '@/lib/admin/noteBuilders';
import type { LabelBindingState } from '@/lib/admin/labelBinding';
import type { AdminRecipe } from '@/lib/admin/recipe';
import { proposalCommitsOutputNote } from '@/lib/admin/txSummaryNotes';
import {
  deriveStateFromProposal,
  getNetworkNoteConsumption,
  isNoteConsumed,
  resolveAdminNoteId,
} from '@/lib/admin/consumption';
import { startConsumptionPoll, type AdminNoteConsumption } from '@/lib/admin/consumptionPoller';

/** How often to re-check whether the admin note has been consumed, once the proposal executes. */
const POLL_INTERVAL_MS = 4_000;

/**
 * How many CONSECUTIVE poll failures the poller tolerates before it says the status could not be
 * checked (`checkError`; never `failed`, and it keeps polling). A single error is almost always a transient RPC/network blip (the node is momentarily
 * unreachable, a request times out, ...) and must not be mistaken for the note having failed to
 * consume -- the note may well be consumed moments later. Any successful call (whether or not it
 * reports the note consumed) resets this counter to 0, so only a run of failures with no successful
 * call in between reports it.
 */
export const MAX_CONSUMPTION_POLL_ERRORS = 5;

/**
 * How many checks in a row may find no record of the note (neither the node nor this client knows
 * it, as for an old proposal still listed) before polling stops: 75 checks, five minutes.
 */
const MAX_NOT_FOUND_CHECKS = 75;

export type { AdminNoteConsumption };

/**
 * Tracks the full lifecycle of an admin change: the proposal-level state
 * (`created`/`collecting`/`threshold_reached`/`outdated`/`executed`, from `deriveStateFromProposal`
 * against the account nonce the context tracks), and --
 * once the proposal is `executed` -- whether its admin note has actually been consumed (nullified)
 * at the faucet, AND if not, why.
 *
 * CRITICAL: this never reports `applied` on proposal finalization alone. Once `executed`, it reports
 * `awaiting_consumption` and polls the live `MidenClient` from `useMultisig()` until the note is
 * confirmed consumed, only then transitioning to `applied` -- `applied` is set from no other path.
 *
 * The primary signal is the node's ntx-builder view (`getNetworkNoteConsumption` ->
 * `getNetworkNoteStatus`), which also carries the faucet's execution error: a `Discarded` note
 * becomes `failed` with that error in `detail`, and a note the node keeps re-attempting and failing
 * stays `awaiting_consumption` but surfaces its `lastError` in `detail` (so a deterministic
 * rejection, which may be retried indefinitely rather than ever `Discarded`, still shows the user
 * its reason). When the node has no ntx-builder record yet (`'not_found'` -- not yet ingested, or
 * consumed-and-dropped) the poller falls back to the local `isNoteConsumed` check to catch the
 * applied case, and otherwise keeps awaiting. Transient polling errors are tolerated (see
 * `MAX_CONSUMPTION_POLL_ERRORS`): after that many consecutive failures the row says the status
 * could not be checked (`checkError`, never `failed`), and the poller keeps retrying less often. A
 * failure to even start polling (resolving the note id, or initializing the admin WASM module) is
 * reported the same way and not retried, since that one-time setup step fails the same way every time.
 *
 * `recipe` may be `null` (still loading, or no recipe recoverable) -- then the state never advances
 * past `executed`, since there is no note id to poll. Polling (`startConsumptionPoll`: one check at
 * a time, nothing reported once stopped) ends on unmount and once a terminal state
 * (`applied`/`failed`) is reached.
 */
export function useAdminNoteConsumption(
  proposal: Proposal,
  recipe: AdminRecipe | null,
  bindingStatus?: LabelBindingState['status'],
): AdminNoteConsumption {
  const { midenClient, accountNonce } = useMultisig();
  const baseState = deriveStateFromProposal(proposal, undefined, accountNonce);
  const [result, setResult] = useState<AdminNoteConsumption>({ state: baseState });

  useEffect(() => {
    if (baseState !== 'executed' || !recipe || !midenClient || bindingStatus === 'mismatch' || bindingStatus === 'unreadable') {
      setResult({ state: baseState });
      return;
    }

    let cancelled = false;
    let cancelPoll: (() => void) | undefined;

    setResult({ state: 'awaiting_consumption' });

    (async () => {
      let noteIdHex: string;
      try {
        await initAdminWasm();
        if (cancelled) return;
        noteIdHex = resolveAdminNoteId(recipe);
        if (!proposalCommitsOutputNote(proposal, noteIdHex)) {
          if (!cancelled) {
            setResult({ state: 'executed', checkError: 'The proposal summary does not commit to this admin note.' });
          }
          return;
        }
      } catch (err) {
        // The note's id could not be worked out: its state is unknown, not failed.
        if (!cancelled) setResult({ state: 'executed', checkError: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (cancelled) return;

      cancelPoll = startConsumptionPoll({
        networkStatus: () => getNetworkNoteConsumption(noteIdHex),
        locallyConsumed: () => isNoteConsumed(midenClient, noteIdHex),
        onResult: setResult,
        intervalMs: POLL_INTERVAL_MS,
        maxErrors: MAX_CONSUMPTION_POLL_ERRORS,
        maxNotFound: MAX_NOT_FOUND_CHECKS,
      });
    })();

    return () => {
      cancelled = true;
      cancelPoll?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseState, recipe, midenClient, proposal.id, proposal.txSummary, bindingStatus]);

  return result;
}
