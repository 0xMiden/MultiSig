import type { ProposalHistoryEntry } from '@/lib/proposalHistory';
import type { OnChainNote, OnChainTx } from './decode';

/**
 * Pure annotation of decoded on-chain transactions: what each output note is for, and which
 * locally-known proposals a transaction executed. No WASM, no network -- see `useOnChainHistory`
 * for where the inputs come from.
 */

/** What an output note of a multisig transaction is, judged by its target tag and attachments. */
export type NoteRole =
  /** An admin note addressed to the administered contract (USDCx faucet or AggLayer bridge). */
  | 'admin'
  /** The fee-sponsorship note bound (by attachment) to an admin note, also addressed to the faucet. */
  | 'fee_sponsorship'
  /** A note addressed to the chain's fee faucet. */
  | 'fee_payment'
  | 'other';

export interface TargetTags {
  /** `NoteTag::with_account_target(contract)` as u32, or null when that contract is not configured. */
  faucetTag: number | null;
  bridgeTag: number | null;
  feeFaucetTag: number | null;
}

export function classifyNote(note: OnChainNote, tags: TargetTags): NoteRole {
  const isContract =
    (tags.faucetTag !== null && note.tag === tags.faucetTag) ||
    (tags.bridgeTag !== null && note.tag === tags.bridgeTag);
  if (isContract) {
    return note.attachmentSchemes.some((s) => s !== 0) ? 'fee_sponsorship' : 'admin';
  }
  if (tags.feeFaucetTag !== null && note.tag === tags.feeFaucetTag) return 'fee_payment';
  return 'other';
}

/** Which administered contract a note is addressed to, by its target tag; null for neither. */
export type NoteContract = 'usdcx' | 'agglayer';

export function noteContract(note: OnChainNote, tags: TargetTags): NoteContract | null {
  if (tags.faucetTag !== null && note.tag === tags.faucetTag) return 'usdcx';
  if (tags.bridgeTag !== null && note.tag === tags.bridgeTag) return 'agglayer';
  return null;
}

export const NOTE_ROLE_LABEL: Record<NoteRole, string> = {
  admin: 'Admin note to the USDCx faucet',
  fee_sponsorship: 'Fee sponsorship for the admin note',
  fee_payment: 'Fee payment',
  other: 'Note',
};

/** `NOTE_ROLE_LABEL`, naming the AggLayer bridge for an admin note addressed to it. */
export function noteRoleLabel(role: NoteRole, contract: NoteContract | null): string {
  if (role === 'admin' && contract === 'agglayer') return 'Admin note to the AggLayer bridge';
  return NOTE_ROLE_LABEL[role];
}

/** A locally-known proposal, keyed by the id of the admin note it creates. */
export interface KnownProposal {
  proposalId: string;
  description: string;
  status: 'pending' | 'executed' | 'discarded';
  nonce?: number;
  boundBlockNum?: number;
  txOutputNoteIds?: readonly string[];
}

export type KnownProposalIndex = ReadonlyMap<string, KnownProposal>;

export interface ProposalMatch extends KnownProposal {
  noteIdHex: string;
  txIdHex: string;
  blockNum: number;
  txNoteIds?: readonly string[];
}

/**
 * Finds, for every transaction, the locally-known proposals it executed: a proposal matches a
 * transaction when the admin note the proposal builds is among the transaction's output notes
 * and agrees with any recorded nonce, anchor block, and committed `txSummary` output notes.
 * Works for erased notes too, since output notes are identified by id regardless of proof.
 */
const normHex = (value: string) => value.trim().replace(/^0x/i, '').toLowerCase();

export function matchProposals(
  txs: readonly OnChainTx[],
  known: KnownProposalIndex,
  opts: { accountNonce?: bigint | null } = {},
): Map<string, ProposalMatch[]> {
  const out = new Map<string, ProposalMatch[]>();
  const accountNonce = opts.accountNonce ?? null;
  const knownByNorm = new Map<string, KnownProposal>();
  for (const [key, value] of known) knownByNorm.set(normHex(key), value);
  for (const tx of txs) {
    const txNoteIds = new Set(tx.outputNotes.map((n) => normHex(n.noteIdHex)));
    for (const note of tx.outputNotes) {
      const noteId = normHex(note.noteIdHex);
      const k = knownByNorm.get(noteId);
      if (!k) continue;
      if (k.boundBlockNum !== undefined && k.boundBlockNum > 0 && tx.blockNum < k.boundBlockNum) continue;
      if (k.txOutputNoteIds !== undefined) {
        // `.some(...)` rejects empty lists (`[]`) too, so corrupt/mismatched txSummaries never match vacuously.
        if (
          !k.txOutputNoteIds.some((id) => normHex(id) === noteId)
          || !k.txOutputNoteIds.every((id) => txNoteIds.has(normHex(id)))
        ) {
          continue;
        }
      }
      if (accountNonce !== null && k.nonce !== undefined && BigInt(k.nonce) > accountNonce) continue;
      const list = out.get(tx.txIdHex) ?? [];
      list.push({ ...k, noteIdHex: note.noteIdHex, txIdHex: tx.txIdHex, blockNum: tx.blockNum, txNoteIds: [...txNoteIds] });
      out.set(tx.txIdHex, list);
    }
  }
  return out;
}

/**
 * The proposals recorded locally as still `pending` whose admin note is already on chain in one
 * of the account's transactions -- i.e. executed from another browser, or executed here but never
 * marked (a custom proposal is never reported finalized by Guardian). The caller records these as
 * executed with the transaction that carried them.
 */
export function pendingProposalsExecutedOnChain(
  txs: readonly OnChainTx[],
  known: KnownProposalIndex,
): ProposalMatch[] {
  const result: ProposalMatch[] = [];
  const seen = new Set<string>();
  for (const matches of matchProposals(txs, known).values()) {
    for (const m of matches) {
      const id = normHex(m.proposalId);
      if (m.status !== 'pending' || seen.has(id)) continue;
      seen.add(id);
      result.push(m);
    }
  }
  return result;
}

/**
 * What of the local proposal history decides which on-chain notes can be tied to a proposal: the
 * proposals and their recipe labels (a label rebuilds the admin note, hence its id). A proposal's
 * status, signatures and timestamps are left out on purpose -- marking a proposal executed because
 * the history found it on chain must not look like new input and fetch the history again.
 */
export function historySyncKey(entries: readonly Pick<ProposalHistoryEntry, 'id' | 'rawProposalType'>[]): string {
  return JSON.stringify(entries.map((e) => [e.id, e.rawProposalType ?? '']));
}

/**
 * Of the proposals already matched to on-chain transactions, those the local history still
 * records as `pending` -- judged by the history's current entries, not by the status the match
 * captured when the transactions were fetched. Each proposal once, with its first match.
 */
export function matchesStillPending(
  txs: readonly { proposals: readonly ProposalMatch[] }[],
  entries: readonly Pick<ProposalHistoryEntry, 'id' | 'status'>[],
): ProposalMatch[] {
  const pending = new Set(entries.filter((e) => e.status === 'pending').map((e) => normHex(e.id)));
  const result: ProposalMatch[] = [];
  for (const tx of txs) {
    for (const m of tx.proposals) {
      if (!pending.delete(normHex(m.proposalId))) continue;
      result.push(m);
    }
  }
  return result;
}

/**
 * `txs` with each matched proposal's description taken from the live history. The fetch captures
 * descriptions once, while a custom proposal's is the unchecked placeholder until its label check
 * finishes; the history then holds the checked one. Returns `txs` itself when nothing changes.
 */
export function withLiveDescriptions<T extends { proposals: readonly ProposalMatch[] }>(
  txs: readonly T[],
  entries: readonly Pick<ProposalHistoryEntry, 'id' | 'description'>[],
): readonly T[] {
  const live = new Map(entries.map((e) => [normHex(e.id), e.description]));
  let changed = false;
  const next = txs.map((tx) => {
    if (!tx.proposals.some((m) => live.has(normHex(m.proposalId)) && live.get(normHex(m.proposalId)) !== m.description)) return tx;
    changed = true;
    return { ...tx, proposals: tx.proposals.map((m) => ({ ...m, description: live.get(normHex(m.proposalId)) ?? m.description })) };
  });
  return changed ? next : txs;
}

/** Newest first, ties broken by the stable input order. */
export function sortNewestFirst<T extends { blockNum: number }>(txs: readonly T[]): T[] {
  return [...txs].sort((a, b) => b.blockNum - a.blockNum);
}

/**
 * The index of on-chain admin notes to the proposals that build them, from `(entry, noteId)` pairs.
 * Per note, regardless of input order: the first executed entry claims it (a copied label on a
 * pending proposal cannot take it); else the one pending entry that builds it; a note two pending
 * entries build is left unnamed rather than given to either. A discarded entry never claims a note.
 */
export function claimNoteIds(
  pairs: ReadonlyArray<readonly [
    {
      id: string;
      status: KnownProposal['status'];
      description: string;
      nonce?: number;
      boundBlockNum?: number;
      txOutputNoteIds?: readonly string[];
    },
    string,
  ]>,
): KnownProposalIndex {
  const executed = new Map<string, KnownProposal>();
  const pending = new Map<string, Map<string, KnownProposal>>();
  for (const [entry, rawNoteIdHex] of pairs) {
    const noteIdHex = `0x${normHex(rawNoteIdHex)}`;
    const entryKey = normHex(entry.id);
    const claim: KnownProposal = {
      proposalId: entry.id,
      description: entry.description,
      status: entry.status,
      ...(entry.nonce !== undefined ? { nonce: entry.nonce } : {}),
      ...(entry.boundBlockNum !== undefined ? { boundBlockNum: entry.boundBlockNum } : {}),
      ...(entry.txOutputNoteIds !== undefined ? { txOutputNoteIds: entry.txOutputNoteIds } : {}),
    };
    if (entry.status === 'executed') {
      if (!executed.has(noteIdHex)) executed.set(noteIdHex, claim);
    } else if (entry.status === 'pending') {
      const byId = pending.get(noteIdHex) ?? new Map<string, KnownProposal>();
      if (!byId.has(entryKey)) byId.set(entryKey, claim);
      pending.set(noteIdHex, byId);
    }
  }
  const index = new Map(executed);
  for (const [noteIdHex, byId] of pending) {
    if (index.has(noteIdHex) || byId.size !== 1) continue;
    index.set(noteIdHex, [...byId.values()][0]);
  }
  return index;
}

/** The fee faucet whose notes are classified as fee payments: the chain's, from the client, else the configured one. */
export function feeFaucetForTags(clientFeeFaucetId: string | null, configuredFeeFaucetId: string): string {
  return clientFeeFaucetId || configuredFeeFaucetId;
}
