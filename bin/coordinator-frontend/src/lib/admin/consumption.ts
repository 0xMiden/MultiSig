import {
  Endpoint,
  Note,
  NoteId,
  RpcClient,
  type MidenClient,
  type NetworkNoteStatusInfo,
} from '@miden-sdk/miden-sdk';
import type { Proposal } from '@openzeppelin/miden-multisig-client';

import { MIDEN_RPC_URL } from '@/config/psm';
import { DEFAULT_RPC_TIMEOUT_MS, withTimeout } from '@/lib/withTimeout';
import { lookupLabelBinding } from './labelBinding';
import { buildAdminNoteBytes } from './noteBuilders';
import type { AdminRecipe } from './recipe';

/**
 * Lifecycle of an admin change, from proposal creation through the point the admin note it
 * carries has actually been consumed (nullified) at the faucet. `executed` only means the
 * multisig transaction landed on-chain -- it says nothing about the note. The frontend must
 * never report a change as `applied` on `executed` alone; that requires a real consumption
 * check (see `isNoteConsumed` / `useAdminNoteConsumption`).
 */
export type ConsumptionState =
  | 'created'
  | 'collecting'
  | 'threshold_reached'
  | 'outdated'
  | 'executed'
  | 'awaiting_consumption'
  | 'applied'
  | 'failed';

/**
 * Derives the proposal-lifecycle portion of a `ConsumptionState` from a multisig `Proposal`.
 * Pure: `status` is the primary signal (`finalized` => `executed`, `ready` => `threshold_reached`),
 * and for `pending` proposals the signature count distinguishes `created` (no signatures yet)
 * from `collecting` (at least one). `requiredSignatures`, when given, only refines the `pending`
 * case (a `pending` proposal whose signature count already meets it reports `threshold_reached`
 * rather than `collecting`) -- it never overrides `status` for `ready`/`finalized`.
 *
 * `accountNonce`, when known, marks a not-yet-executed proposal `outdated` once the account is at
 * or past the nonce the proposal is labelled with: Guardian 0.18.1 labels a proposal with the nonce
 * its transaction reaches, so another transaction took that slot and this one can never execute
 * (the same rule as the dashboard's `getProposalActionState`). Without it a stale proposal keeps
 * showing as ready, and executing it fails on the pinned account state.
 *
 * This never returns `applied` or `awaiting_consumption`: those require an actual note-consumption
 * check, which this function -- taking only the proposal -- has no way to perform. See
 * `useAdminNoteConsumption` for the state machine that adds them.
 */
export function deriveStateFromProposal(
  proposal: Proposal,
  requiredSignatures?: number,
  accountNonce: bigint | null = null,
): ConsumptionState {
  if (proposal.status === 'finalized') return 'executed';
  if (accountNonce !== null && BigInt(proposal.nonce) <= accountNonce) return 'outdated';
  if (proposal.status === 'ready') return 'threshold_reached';

  // proposal.status === 'pending'
  const signatureCount = proposal.signatures.length;
  if (requiredSignatures !== undefined && signatureCount >= requiredSignatures) {
    return 'threshold_reached';
  }
  return signatureCount > 0 ? 'collecting' : 'created';
}

/**
 * Resolves the id of the admin note a recipe's proposal will create (or created), WITHOUT ever
 * reading it off a transaction summary's output-note array. That array's ordering is not
 * meaningful -- `getOutputNotesFromTxSummary` (`src/lib/multisigApi.ts:141`) includes the kernel
 * fee note alongside the admin note, at no guaranteed index -- so picking `[0]` (or any fixed
 * index) risks reporting the fee note's id as the admin note's.
 *
 * The note id is always derived deterministically from the recipe itself by
 * rebuilding the note bytes a co-signer would see (`buildAdminNoteBytes`,
 * deterministic in the recipe's salt) and reading `Note.id()` off the result,
 * ignoring any `recipe.noteIdHex` so an untrusted label or stale cache entry
 * can never redirect consumption checks to a different note.
 *
 * Requires the admin WASM module to already be initialized (`initAdminWasm()` /
 * `__setInitializedForTests()`).
 */
export function resolveAdminNoteId(recipe: AdminRecipe): string {
  const note = Note.deserialize(buildAdminNoteBytes(recipe));
  try {
    const noteId = note.id();
    try {
      return noteId.toString();
    } finally {
      try { noteId.free(); } catch { /* best-effort WASM cleanup */ }
    }
  } finally {
    try { note.free(); } catch { /* best-effort WASM cleanup */ }
  }
}

/**
 * Checks whether the admin note identified by `noteIdHex` has actually been consumed (nullified)
 * at the faucet, by querying the client's locally-tracked input notes. Returns `false` -- never
 * throws -- when the note is not yet known to this client (nothing has been returned for its id
 * yet): that is indistinguishable from "not consumed yet" from the caller's point of view, and a
 * not-yet-synced note is not a terminal error.
 */
export async function isNoteConsumed(client: MidenClient, noteIdHex: string): Promise<boolean> {
  const records = await client.notes.list({ ids: [noteIdHex] });
  return records.some((record) => record.isConsumed());
}

/** The node's ntx-builder view of an admin (network) note, mapped onto the lifecycle. */
export interface NetworkNoteConsumption {
  state: 'applied' | 'awaiting_consumption' | 'failed';
  /** The node's last execution error for this note, when it has one -- surfaced to the user. */
  detail?: string;
}

/** True for the node's "no ntx-builder record for this note" response, which is not an error. */
function isNoteNotFound(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not\s*found/i.test(msg);
}

/**
 * A read-only `RpcClient` pointed at the node, memoized for the page's lifetime.
 *
 * `getNetworkNoteStatus` lives on the WASM `RpcClient`, which the wrapped `MidenClient` does not
 * surface, so we talk to the node directly for it. One shared client (rather than one per poll, of
 * which there is one per executed proposal every few seconds) avoids opening a fresh connection on
 * every tick; it is never freed, which is fine for a long-lived page.
 */
let networkRpc: RpcClient | undefined;
function networkRpcClient(): RpcClient {
  if (!networkRpc) {
    networkRpc = new RpcClient(new Endpoint(MIDEN_RPC_URL));
  }
  return networkRpc;
}

/**
 * Queries the node's network-transaction-builder view of an admin note via `getNetworkNoteStatus`
 * and maps it onto a {@link NetworkNoteConsumption}. Unlike `isNoteConsumed` -- which only sees this
 * client's locally-tracked input notes and so can never explain WHY a note has not applied -- this
 * exposes the ntx-builder's own verdict and its `lastError` (e.g. "new max supply is less than
 * current token supply"), which is the whole point: an admin change that executed on the multisig
 * but is rejected by the faucet when the ntx-builder tries to consume its note otherwise fails
 * silently.
 *
 * Returns `'not_found'` when the node has no ntx-builder record for the note yet -- not yet ingested
 * (still propagating), or not a network note. That is neither an error nor terminal; the caller
 * keeps polling (and may fall back to a local `isNoteConsumed` check).
 *
 * Status mapping (`NetworkNoteStatusInfo.status`):
 * - `NullifierCommitted` -> `applied` (the faucet consumed the note and the consume committed).
 * - `Discarded` -> `failed` (the ntx-builder gave up; `detail` is its last error).
 * - `Pending` / `NullifierInflight` -> `awaiting_consumption`, with `detail` carrying `lastError`
 *   when the node has already attempted and failed at least once -- so a note that keeps failing a
 *   deterministic check (and may be retried indefinitely rather than ever reaching `Discarded`)
 *   still shows the user its reason instead of an endless silent "awaiting".
 */
export async function getNetworkNoteConsumption(
  noteIdHex: string,
  opts: {
    timeoutMs?: number;
    rpc?: Pick<RpcClient, 'getNetworkNoteStatus'>;
  } = {},
): Promise<NetworkNoteConsumption | 'not_found'> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const rpc = opts.rpc ?? networkRpcClient();
  let info: NetworkNoteStatusInfo;
  const noteId = NoteId.fromHex(noteIdHex);
  try {
    info = await withTimeout(
      rpc.getNetworkNoteStatus(noteId),
      timeoutMs,
      `getNetworkNoteStatus timed out after ${timeoutMs}ms`,
      (late) => late?.free(),
    );
  } catch (err) {
    if (isNoteNotFound(err)) return 'not_found';
    throw err;
  } finally {
    try { noteId.free(); } catch { /* best-effort WASM cleanup */ }
  }
  try {
    return consumptionFromNetworkStatus(info);
  } finally {
    try { info.free(); } catch { /* best-effort WASM cleanup */ }
  }
}

/**
 * The status mapping of {@link getNetworkNoteConsumption}. A discarded note without an error has no
 * `detail`: the note may be the faucet's or the bridge's, and {@link noteRejection} names it.
 */
export function consumptionFromNetworkStatus(
  info: { status: string; lastError?: string | null },
): NetworkNoteConsumption {
  const detail = info.lastError ?? undefined;
  switch (info.status) {
    case 'NullifierCommitted':
      return { state: 'applied' };
    case 'Discarded':
      return { state: 'failed', detail };
    default:
      // 'Pending' | 'NullifierInflight' (and any future pending-like status).
      return { state: 'awaiting_consumption', detail };
  }
}

/**
 * The line a row shows for an admin note: the contract's (`contractNoun`: the faucet or the bridge)
 * error while it is retried or once discarded, that it was discarded without one, or that its
 * status could not be checked at all. `null` when there is nothing to say.
 */
export function noteRejection(
  contractNoun: string,
  result: { state: string; detail?: string; checkError?: string },
): { heading: string; detail: string | null } | null {
  if (result.checkError) return { heading: "Could not check this note's status:", detail: result.checkError };
  if (result.detail) return { heading: `${contractNoun} rejected the note:`, detail: result.detail };
  // Only a node Discarded status yields `failed`: the check failing is reported as `checkError`.
  if (result.state === 'failed') return { heading: `${contractNoun} discarded this note.`, detail: null };
  return null;
}

const sameId = (a: string, b: string) => a.trim().replace(/^0x/i, '').toLowerCase() === b.trim().replace(/^0x/i, '').toLowerCase();

/**
 * Guardian never canonicalizes a custom proposal: after it executes, Guardian still lists it as
 * `ready` while the account nonce has moved past it. This marks the custom proposals this browser
 * recorded as executed (its own executions, and ones it saw on chain) as `finalized`, so they read
 * as executed everywhere instead of "outdated": their note is then watched at the faucet, and they
 * stop counting as pending. Returns `proposals` itself when nothing changes.
 */
export function markExecutedCustomProposals<P extends Pick<Proposal, 'id' | 'status' | 'metadata'> & { nonce?: number }>(
  proposals: readonly P[],
  history: ReadonlyArray<{ id: string; status: string }>,
  accountNonce: bigint | null = null,
): readonly P[] {
  const executed = history.filter((entry) => entry.status === 'executed');
  if (executed.length === 0) return proposals;
  let changed = false;
  const shown = proposals.map((proposal) => {
    if (proposal.metadata.proposalType !== 'custom' || proposal.status === 'finalized') return proposal;
    if (!executed.some((entry) => sameId(entry.id, proposal.id))) return proposal;
    // A proposal still live at a future nonce has not executed, whatever was recorded.
    if (proposal.nonce !== undefined && (accountNonce === null || BigInt(proposal.nonce) > accountNonce)) return proposal;
    changed = true;
    return { ...proposal, status: 'finalized' as const };
  });
  return changed ? shown : proposals;
}

/**
 * Whether "Retry" (execute again) is offered. Only for a fully signed proposal that has not
 * executed: once it executed, its note is with the faucet, and executing the proposal again can
 * only fail, whatever became of the note.
 */
export function canRetryExecution(state: ConsumptionState): boolean {
  return state === 'threshold_reached';
}

/**
 * The on-chain matches that may mark a proposal executed. A note seen on chain is matched to a
 * proposal through its label, which a proposer can copy from an executed proposal: a proposal that
 * Guardian still lists at a nonce the account has not reached can still run, so it is not marked.
 * With the account nonce unknown, nothing is: the proposals are then not known to be loaded either,
 * and a proposal missing from an empty list is not one Guardian dropped.
 */
export function acceptExecutedMatches<
  M extends { proposalId: string; noteIdHex?: string; txNoteIds?: readonly string[]; nonce?: number; boundBlockNum?: number; blockNum?: number },
  P extends { id: string; nonce: number } = { id: string; nonce: number },
>(
  matches: readonly M[],
  live: readonly P[],
  accountNonce: bigint | null,
  labelBindings?: Readonly<Record<string, { status: string }>>,
  extractTxOutputNoteIds?: (proposal: P) => string[] | undefined,
): M[] {
  if (accountNonce === null) return [];
  return matches.filter((m) => {
    const labelStatus = lookupLabelBinding(labelBindings, m.proposalId)?.status;
    if (labelStatus === 'mismatch' || labelStatus === 'unreadable') return false;
    if (m.boundBlockNum !== undefined && m.boundBlockNum > 0 && (m.blockNum === undefined || m.blockNum < m.boundBlockNum)) {
      return false;
    }
    const listed = live.find((p) => sameId(p.id, m.proposalId));
    // Fail closed for a live proposal when match note metadata is missing, its committed summary
    // cannot be read, or any committed output note is missing from the matched transaction.
    if (listed && extractTxOutputNoteIds) {
      if (m.noteIdHex === undefined || m.txNoteIds === undefined) return false;
      const committed = extractTxOutputNoteIds(listed);
      if (
        committed === undefined
        || !committed.some((id) => sameId(id, m.noteIdHex!))
        || !committed.every((id) => m.txNoteIds!.some((t) => sameId(t, id)))
      ) {
        return false;
      }
    }
    const proposalNonce = listed?.nonce ?? m.nonce;
    return proposalNonce !== undefined ? BigInt(proposalNonce) <= accountNonce : true;
  });
}

/** The Guardian view of the loaded account: which account `proposals` were fetched for, and its nonce. */
export interface LoadedAccountView<P> {
  loadedAccountId: string | null;
  /** The account the current `proposals` were fetched for; null before the first fetch. */
  proposalsAccountId: string | null;
  proposals: readonly P[];
  accountNonce: bigint | null;
  labelBindings?: Readonly<Record<string, { status: string }>>;
}

/**
 * The on-chain matches to record executed for the loaded account. None until Guardian's proposals
 * and the nonce are in for that account: while it loads, the list is empty or another account's,
 * and every match would look like a proposal Guardian no longer lists.
 */
export function executedMatchesToRecord<
  M extends { proposalId: string; noteIdHex?: string; txNoteIds?: readonly string[]; nonce?: number; boundBlockNum?: number; blockNum?: number },
  P extends { id: string; nonce: number },
>(
  matches: readonly M[],
  view: LoadedAccountView<P>,
  extractTxOutputNoteIds?: (proposal: P) => string[] | undefined,
): M[] {
  const { loadedAccountId, proposalsAccountId, proposals, accountNonce, labelBindings } = view;
  if (!loadedAccountId || !proposalsAccountId || !sameId(loadedAccountId, proposalsAccountId)) return [];
  return acceptExecutedMatches(matches, proposals, accountNonce, labelBindings, extractTxOutputNoteIds);
}

/**
 * The proposals to fold into the loaded account's history: none while those shown were fetched
 * for another account (or not fetched yet), so one account's proposals never enter another's history.
 */
export function observedProposalsFor<P>(
  loadedAccountId: string | null,
  proposalsAccountId: string | null,
  proposals: readonly P[],
): readonly P[] {
  if (!loadedAccountId || !proposalsAccountId || !sameId(loadedAccountId, proposalsAccountId)) return [];
  return proposals;
}

/**
 * What an admin proposal row offers besides Retry. Before execution, Discard (which asks Guardian to
 * release the account). Once executed, only Hide: there is nothing to release, and the record must
 * stay executed. Nothing once applied.
 */
export function adminRowAction(state: ConsumptionState): 'discard' | 'hide' | 'none' {
  if (state === 'applied') return 'none';
  if (state === 'executed' || state === 'awaiting_consumption' || state === 'failed') return 'hide';
  return 'discard';
}
