import type { Proposal, ProposalType } from '@openzeppelin/miden-multisig-client';
import { decodeRecipeLabel } from '@/lib/admin/recipe';
import { normalizeProposalId } from '@/lib/admin/labelBinding';
import { describeAdminRecipe } from '@/lib/admin/describe';

/**
 * Durable, per-account proposal history.
 *
 * The console's live `proposals` list is Guardian's PENDING-ONLY view: Guardian
 * prunes a proposal the moment it is no longer pending, and custom (admin)
 * proposals never travel through Guardian's canonicalization at all (they
 * execute via a local submit). So the live list alone cannot answer "how many
 * proposals were there / how many executed / what was that one about" — once a
 * proposal executes it simply vanishes.
 *
 * This module keeps a small localStorage record, keyed by account, of every
 * proposal the client has observed, with its decoded human description and its
 * terminal status. It is the source of truth for the Transaction tab's counts
 * and recent-transaction rows. It is per-browser (like all of this app's
 * client state); a discard recorded here does not propagate to another signer's
 * browser — Guardian exposes no cross-signer delete/tombstone API.
 */

/** Terminal-or-pending lifecycle status tracked durably for a proposal. */
export type HistoryStatus = 'pending' | 'executed' | 'discarded';

export interface ProposalHistoryEntry {
  id: string;
  proposalType: ProposalType;
  /** The `usdcx_v1_…` label for custom proposals; used to re-decode the action. */
  rawProposalType?: string;
  /** Human-readable action, decoded once at record time (stable across prunes). */
  description: string;
  requiredSignatures: number;
  signatureCount: number;
  status: HistoryStatus;
  /** epoch ms when first observed by this browser. */
  createdAt: number;
  /** epoch ms of the last update. */
  updatedAt: number;
  /** Execution transaction id, when known. */
  txId?: string;
  /** Proposal nonce Slot, when observed live. */
  nonce?: number;
  /** Anchor block height decoded from a custom recipe label, when present. */
  boundBlockNum?: number;
  /** Output note IDs committed to by `txSummary` (`[]` if summary was invalid/mismatched). */
  txOutputNoteIds?: string[];
}

export interface HistoryStats {
  total: number;
  executed: number;
  pending: number;
  discarded: number;
  /** executed / total, as a whole-number percentage (0 when there are none). */
  successRate: number;
}

type HistoryMap = Record<string, ProposalHistoryEntry>;

const KEY_PREFIX = 'proposalHistory:';

function storageKey(accountId: string): string {
  return `${KEY_PREFIX}${accountId.toLowerCase()}`;
}

/** The title of a custom proposal whose label was not checked against its transaction. */
export const UNCHECKED_ADMIN_TITLE = 'Admin proposal (not checked)';

/**
 * A human-readable one-line description of any proposal: the built-in types map
 * to fixed labels, and a custom (admin) proposal is decoded from its recipe
 * label (`usdcx_v1_…`) into its real action (e.g. "Set max supply"). Pure and
 * SSR-safe. Never throws — an undecodable custom falls back to a generic label.
 */
/**
 * A short title for a proposal. A custom proposal's title comes from its label, which the proposer
 * writes: it is used only when `labelVerified` (the label was rebuilt into this proposal's
 * transaction, see `verifyAdminLabel`).
 */
export function describeProposal(proposal: Proposal, { labelVerified = false }: { labelVerified?: boolean } = {}): string {
  const md = proposal.metadata;
  switch (md.proposalType) {
    case 'p2id':
      return 'Send transaction';
    case 'consume_notes':
      return 'Receive transaction';
    case 'add_signer':
      return 'Add signer';
    case 'remove_signer':
      return 'Remove signer';
    case 'change_threshold':
      return 'Change threshold';
    case 'update_procedure_threshold':
      return 'Update procedure threshold';
    case 'switch_guardian':
      return 'Switch Guardian';
    case 'custom': {
      if (!labelVerified) return UNCHECKED_ADMIN_TITLE;
      const recipe = typeof md.rawProposalType === 'string' ? decodeRecipeLabel(md.rawProposalType) : null;
      if (!recipe) return 'Admin action';
      try {
        return describeAdminRecipe(recipe).title;
      } catch {
        return 'Admin action';
      }
    }
    default:
      return 'Unknown';
  }
}

/** Loads the full history map for an account. Returns `{}` on SSR or any failure. */
export function loadHistory(accountId: string | null | undefined): HistoryMap {
  if (!accountId || typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey(accountId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: HistoryMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const entry = { ...(v as Record<string, unknown>) };
      if (typeof entry.id !== 'string' || !entry.id) continue;
      if (typeof entry.rawProposalType !== 'string' || !entry.rawProposalType) {
        delete entry.rawProposalType;
        delete entry.boundBlockNum;
      } else if ('boundBlockNum' in entry && (!Number.isSafeInteger(entry.boundBlockNum) || (entry.boundBlockNum as number) < 0)) {
        delete entry.boundBlockNum;
      }
      if ('nonce' in entry && (!Number.isSafeInteger(entry.nonce) || (entry.nonce as number) < 0)) {
        delete entry.nonce;
      }
      if (
        'txOutputNoteIds' in entry
        && (!Array.isArray(entry.txOutputNoteIds) || !entry.txOutputNoteIds.every((id) => typeof id === 'string'))
      ) {
        delete entry.txOutputNoteIds;
      }
      out[k] = entry as unknown as ProposalHistoryEntry;
    }
    return out;
  } catch {
    return {};
  }
}

/** Persists a history map. No-op (never throws) when storage is unavailable. */
function saveHistory(accountId: string, map: HistoryMap): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey(accountId), JSON.stringify(map));
  } catch {
    // private mode / quota — history is in-memory for this session only.
  }
}

/**
 * Folds the current live proposal list into the stored history, returning the
 * updated map (and persisting it). Each observed proposal is upserted:
 * - a new id is recorded as `pending`;
 * - an existing entry keeps its terminal status (`executed`/`discarded`) — a
 *   live `pending` never overwrites a recorded terminal state, so an executed
 *   proposal that is briefly still listed does not revert — but its
 *   `signatureCount` is refreshed while it is still pending.
 *
 * Returns the merged map without mutating the input.
 */
const STATUS_RANK: Readonly<Record<HistoryStatus, number>> = {
  pending: 0,
  discarded: 1,
  executed: 2,
};

function findAndMergeMatching(
  map: HistoryMap,
  proposalId: string,
): { key: string; entry: ProposalHistoryEntry; duplicates: string[] } | undefined {
  const norm = normalizeProposalId(proposalId);
  const matches = Object.entries(map).filter(([k]) => normalizeProposalId(k) === norm);
  if (matches.length === 0) return undefined;
  matches.sort(([, a], [, b]) => STATUS_RANK[b.status] - STATUS_RANK[a.status]);
  const [key, primary] = matches[0];
  let merged: ProposalHistoryEntry = { ...primary };
  const duplicates: string[] = [];
  for (let i = 1; i < matches.length; i += 1) {
    const [dupKey, dup] = matches[i];
    duplicates.push(dupKey);
    const nonce = merged.nonce ?? dup.nonce;
    const txOutputNoteIds = merged.txOutputNoteIds ?? dup.txOutputNoteIds;
    const adoptDupLabel = merged.description === UNCHECKED_ADMIN_TITLE && dup.description !== UNCHECKED_ADMIN_TITLE;
    const { boundBlockNum: _oldMergedBound, rawProposalType: _oldMergedRaw, ...mergedBase } = merged;
    void _oldMergedBound;
    void _oldMergedRaw;
    let nextDescription = merged.description;
    let nextRawProposalType = merged.rawProposalType;
    let nextBoundBlockNum = merged.boundBlockNum;
    if (adoptDupLabel) {
      nextDescription = dup.description;
      nextRawProposalType = dup.rawProposalType;
      nextBoundBlockNum = dup.boundBlockNum;
    } else if (merged.description === UNCHECKED_ADMIN_TITLE && merged.rawProposalType === undefined && dup.rawProposalType !== undefined) {
      nextRawProposalType = dup.rawProposalType;
      nextBoundBlockNum = dup.boundBlockNum;
    }
    merged = {
      ...mergedBase,
      txId: merged.txId ?? dup.txId,
      description: nextDescription,
      signatureCount:
        merged.status === 'pending' ? Math.max(merged.signatureCount, dup.signatureCount) : merged.signatureCount,
      createdAt: Math.min(merged.createdAt, dup.createdAt),
      updatedAt: Math.max(merged.updatedAt, dup.updatedAt),
      ...(nextRawProposalType !== undefined ? { rawProposalType: nextRawProposalType } : {}),
      ...(nonce !== undefined ? { nonce } : {}),
      ...(nextBoundBlockNum !== undefined ? { boundBlockNum: nextBoundBlockNum } : {}),
      ...(txOutputNoteIds !== undefined ? { txOutputNoteIds } : {}),
    };
  }
  return { key, entry: merged, duplicates };
}

export function recordObserved(
  accountId: string | null | undefined,
  proposals: readonly Proposal[],
  now: number = Date.now(),
  /** Ids of custom proposals whose label was verified; the others are recorded under a generic title. */
  verified: ReadonlySet<string> = new Set(),
  /** Optional WASM-side extractor for committed output note IDs (keeps this module WASM-free). */
  extractTxOutputNoteIds?: (proposal: Proposal) => string[] | undefined,
): HistoryMap {
  if (!accountId) return {};
  const map: HistoryMap = { ...loadHistory(accountId) };
  const verifiedNorm = new Set([...verified].map(normalizeProposalId));
  for (const p of proposals) {
    const matched = findAndMergeMatching(map, p.id);
    if (matched) {
      for (const dupKey of matched.duplicates) delete map[dupKey];
    }
    const existing = matched?.entry;
    const targetKey = matched?.key ?? p.id;
    const labelVerified = verifiedNorm.has(normalizeProposalId(p.id));
    const description = describeProposal(p, { labelVerified });
    const signatureCount = p.signatures?.length ?? 0;
    const requiredSignatures = p.metadata.requiredSignatures ?? existing?.requiredSignatures ?? 0;
    const rawProposalType = p.metadata.proposalType === 'custom' && typeof p.metadata.rawProposalType === 'string'
      ? p.metadata.rawProposalType
      : undefined;
    const nonce = typeof p.nonce === 'number' ? p.nonce : undefined;
    const boundBlockNum = rawProposalType ? decodeRecipeLabel(rawProposalType)?.boundBlockNum : undefined;
    if (!existing) {
      const txOutputNoteIds = extractTxOutputNoteIds?.(p);
      map[targetKey] = {
        id: p.id,
        proposalType: p.metadata.proposalType,
        rawProposalType,
        description,
        requiredSignatures,
        signatureCount,
        status: p.status === 'finalized' ? 'executed' : 'pending',
        createdAt: now,
        updatedAt: now,
        ...(nonce !== undefined ? { nonce } : {}),
        ...(boundBlockNum !== undefined ? { boundBlockNum } : {}),
        ...(txOutputNoteIds !== undefined ? { txOutputNoteIds } : {}),
      };
      continue;
    }
    const nextNonce = existing.nonce ?? nonce;
    const nextTxOutputNoteIds = existing.txOutputNoteIds ?? extractTxOutputNoteIds?.(p);
    // Keep a recorded terminal entry immutable; only backfill missing nonce/output-note ids.
    if (existing.status !== 'pending') {
      map[targetKey] = {
        ...existing,
        updatedAt: now,
        ...(nextNonce !== undefined ? { nonce: nextNonce } : {}),
        ...(nextTxOutputNoteIds !== undefined ? { txOutputNoteIds: nextTxOutputNoteIds } : {}),
      };
      continue;
    }
    const { boundBlockNum: _oldExistingBound, rawProposalType: _oldExistingRaw, ...existingBase } = existing;
    void _oldExistingBound;
    void _oldExistingRaw;
    const isCustom = p.metadata.proposalType === 'custom';
    let nextDescription = existing.description;
    let nextRawProposalType = existing.rawProposalType;
    let nextBoundBlockNum = existing.boundBlockNum;
    if (!isCustom) {
      nextDescription = description;
      nextRawProposalType = undefined;
      nextBoundBlockNum = undefined;
    } else if (labelVerified) {
      nextDescription = description;
      nextRawProposalType = rawProposalType;
      nextBoundBlockNum = boundBlockNum;
    } else if (existing.description === UNCHECKED_ADMIN_TITLE && existing.rawProposalType === undefined && rawProposalType !== undefined) {
      nextRawProposalType = rawProposalType;
      nextBoundBlockNum = boundBlockNum;
    }
    const nextStatus: HistoryStatus = p.status === 'finalized' ? 'executed' : existing.status;
    map[targetKey] = {
      ...existingBase,
      proposalType: p.metadata.proposalType,
      // Keep label-derived (description, rawProposalType, boundBlockNum) as one atomic triple.
      description: nextDescription,
      requiredSignatures,
      signatureCount,
      status: nextStatus,
      updatedAt: now,
      ...(nextRawProposalType !== undefined ? { rawProposalType: nextRawProposalType } : {}),
      ...(nextNonce !== undefined ? { nonce: nextNonce } : {}),
      ...(nextBoundBlockNum !== undefined ? { boundBlockNum: nextBoundBlockNum } : {}),
      ...(nextTxOutputNoteIds !== undefined ? { txOutputNoteIds: nextTxOutputNoteIds } : {}),
    };
  }
  saveHistory(accountId, map);
  return map;
}

/** Marks a proposal `executed` (recording its tx id when known) and persists. */
export function recordExecuted(
  accountId: string | null | undefined,
  proposalId: string,
  txId?: string,
  now: number = Date.now(),
): HistoryMap {
  return patchEntry(
    accountId,
    proposalId,
    txId !== undefined ? { status: 'executed', txId } : { status: 'executed' },
    now,
  );
}

/** Marks a proposal `discarded` (locally cancelled / abandoned) and persists. */
export function recordDiscarded(
  accountId: string | null | undefined,
  proposalId: string,
  now: number = Date.now(),
): HistoryMap {
  return patchEntry(accountId, proposalId, { status: 'discarded' }, now);
}

function patchEntry(
  accountId: string | null | undefined,
  proposalId: string,
  patch: Partial<ProposalHistoryEntry>,
  now: number,
): HistoryMap {
  if (!accountId) return {};
  const map: HistoryMap = { ...loadHistory(accountId) };
  const matched = findAndMergeMatching(map, proposalId);
  if (!matched) return map;
  for (const dupKey of matched.duplicates) delete map[dupKey];
  const existing = matched.entry;
  // An execution is final: a later discard of the same proposal does not undo it.
  if (!(existing.status === 'executed' && patch.status === 'discarded')) {
    map[matched.key] = { ...existing, ...patch, updatedAt: now };
    saveHistory(accountId, map);
  } else if (matched.duplicates.length > 0) {
    map[matched.key] = existing;
    saveHistory(accountId, map);
  }
  return map;
}

/** Newest-first array view of a history map. */
export function historyEntries(map: HistoryMap): ProposalHistoryEntry[] {
  return Object.values(map).sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Totals for the Transaction-tab summary cards. `total` counts every recorded
 * proposal (executed, pending, and discarded); `pending` is those still
 * awaiting signatures/execution; `successRate` is executed/total. A discarded
 * (stuck, never-executed) proposal therefore counts against the rate, which is
 * the honest reading.
 */
export function historyStats(map: HistoryMap): HistoryStats {
  return statsFromEntries(Object.values(map));
}

/** Same totals as {@link historyStats}, computed from an entries array. */
export function statsFromEntries(entries: readonly ProposalHistoryEntry[]): HistoryStats {
  const total = entries.length;
  const executed = entries.filter((e) => e.status === 'executed').length;
  const pending = entries.filter((e) => e.status === 'pending').length;
  const discarded = entries.filter((e) => e.status === 'discarded').length;
  const successRate = total > 0 ? Math.round((executed / total) * 100) : 0;
  return { total, executed, pending, discarded, successRate };
}
