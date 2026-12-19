'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Endpoint, Note, NoteId, RpcClient } from '@miden-sdk/miden-sdk';
import { MIDEN_RPC_URL } from '@/config/psm';
import { getAdminConfig } from '@/config/adminConfig';
import { account_target_tag, admin_note_kinds, note_id_from_header } from '@/lib/usdcxAdminWasm/usdcx_admin_notes';
import { buildAdminNoteBytes, initAdminWasm } from '@/lib/admin/noteBuilders';
import { decodeRecipeLabel } from '@/lib/admin/recipe';
import type { LabelBindingState } from '@/lib/admin/labelBinding';
import { getNetworkNoteConsumption, type NetworkNoteConsumption } from '@/lib/admin/consumption';
import type { ProposalHistoryEntry } from '@/lib/proposalHistory';
import { decodeTransactionRecord, type OnChainNote, type OnChainTx } from '@/lib/history/decode';
import {
  classifyNote,
  matchProposals,
  matchesStillPending,
  noteContract,
  sortNewestFirst,
  type KnownProposalIndex,
  type NoteContract,
  type NoteRole,
  type ProposalMatch,
  type TargetTags,
  claimNoteIds,
  feeFaucetForTags,
  withLiveDescriptions,
} from '@/lib/history/annotate';
import { fetchAccountTransactions, type AccountTransactionsPage } from '@/lib/history/nodeRpc';
import { createKeyedScan } from '@/lib/history/scanCache';
import { DEFAULT_RPC_TIMEOUT_MS, withTimeout } from '@/lib/withTimeout';

export async function fetchBlockTimestamp(
  client: Pick<RpcClient, 'getBlockHeaderByNumber'>,
  blockNum: number,
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): Promise<number> {
  const header = await withTimeout(
    client.getBlockHeaderByNumber(blockNum, false),
    timeoutMs,
    `getBlockHeaderByNumber timed out after ${timeoutMs}ms`,
    (late) => {
      late?.free();
    },
  );
  try {
    return header.timestamp();
  } finally {
    header.free();
  }
}

export async function fetchNoteKind(
  client: Pick<RpcClient, 'getNotesById'>,
  noteId: NoteId,
  kinds: ReadonlyMap<string, string>,
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): Promise<string | undefined> {
  const freeAll = (entries: ReadonlyArray<{ free(): void }>) => {
    for (const entry of entries) {
      try {
        entry.free();
      } catch {
        // Continue freeing remaining handles even if one WASM free throws.
      }
    }
  };
  const fetched = await withTimeout(
    client.getNotesById([noteId]),
    timeoutMs,
    `getNotesById timed out after ${timeoutMs}ms`,
    freeAll,
  );
  try {
    const full = fetched[0]?.asInputNote()?.note();
    return full ? kinds.get(full.script().root().toHex().toLowerCase()) : undefined;
  } finally {
    freeAll(fetched);
  }
}

export interface HistoryNote extends OnChainNote {
  role: NoteRole;
  /** The administered contract the note is addressed to, if any. */
  contract: NoteContract | null;
  /** The admin action named by the note's script root, for committed public admin notes. */
  kind?: string;
  /** The faucet's (ntx-builder's) verdict on an admin note, when the node has one. */
  consumption?: NetworkNoteConsumption;
}

export interface HistoryTx extends OnChainTx {
  /** Unix seconds of the block, once its header has been fetched. */
  timestamp?: number;
  notes: HistoryNote[];
  /** Locally-known proposals this transaction executed (matched by admin note id). */
  proposals: ProposalMatch[];
}

export type OnChainHistoryState =
  | { status: 'idle' }
  | { status: 'loading'; txs: HistoryTx[] }
  | {
      status: 'ready';
      txs: HistoryTx[];
      chainTip: number;
      fetchedAt: number;
      /**
       * Set when the node scan stopped before the chain tip: `txs` holds the account's
       * transactions up to this block only, and newer ones are missing.
       */
      incompleteAfterBlock?: number;
    }
  | { status: 'error'; message: string; txs: HistoryTx[] };

export interface OnChainHistory {
  state: OnChainHistoryState;
  /** Local proposals still recorded `pending` whose admin note is on chain -- see `matchesStillPending`. */
  executedOnChain: ProposalMatch[];
  refresh: () => void;
}

export type RawOnChainHistoryState =
  | { status: 'idle'; accountId: string | null }
  | {
      status: 'loading';
      accountId: string;
      txs: OnChainTx[];
      timestamps: Record<number, number>;
      kinds: Record<string, string>;
      consumptions: Record<string, NetworkNoteConsumption>;
    }
  | {
      status: 'ready';
      accountId: string;
      txs: OnChainTx[];
      timestamps: Record<number, number>;
      kinds: Record<string, string>;
      consumptions: Record<string, NetworkNoteConsumption>;
      chainTip: number;
      fetchedAt: number;
      incompleteAfterBlock?: number;
    }
  | {
      status: 'error';
      accountId: string;
      message: string;
      txs: OnChainTx[];
      timestamps: Record<number, number>;
      kinds: Record<string, string>;
      consumptions: Record<string, NetworkNoteConsumption>;
    };

const EMPTY_RAW_DATA = {
  txs: [] as OnChainTx[],
  timestamps: {} as Record<number, number>,
  kinds: {} as Record<string, string>,
  consumptions: {} as Record<string, NetworkNoteConsumption>,
};

const RAW_IDLE: RawOnChainHistoryState = { status: 'idle', accountId: null };
const IDLE: OnChainHistoryState = { status: 'idle' };

const sameHex = (a: string, b: string) => a.trim().replace(/^0x/i, '').toLowerCase() === b.trim().replace(/^0x/i, '').toLowerCase();

/** Starts a fetch for `accountId`, preserving cached rows only for the same account. */
export function beginHistoryLoad(prev: RawOnChainHistoryState, accountId: string): Extract<RawOnChainHistoryState, { status: 'loading' }> {
  if (prev.accountId === accountId && 'txs' in prev) {
    return {
      status: 'loading',
      accountId,
      txs: prev.txs,
      timestamps: prev.timestamps,
      kinds: prev.kinds,
      consumptions: prev.consumptions,
    };
  }
  return { status: 'loading', accountId, ...EMPTY_RAW_DATA };
}

/** Records a fetch error for `accountId`, ignoring stale completions after an account switch. */
export function failHistoryLoad(prev: RawOnChainHistoryState, accountId: string, message: string): RawOnChainHistoryState {
  if (prev.accountId !== accountId) return prev;
  const data = 'txs' in prev
    ? { txs: prev.txs, timestamps: prev.timestamps, kinds: prev.kinds, consumptions: prev.consumptions }
    : EMPTY_RAW_DATA;
  return { status: 'error', accountId, message, ...data };
}

/** Merges incremental enrichment maps for `accountId`, ignoring stale updates after an account switch. */
export function patchHistoryRaw(
  prev: RawOnChainHistoryState,
  accountId: string,
  patch: {
    timestamps?: Record<number, number>;
    kinds?: Record<string, string>;
    consumptions?: Record<string, NetworkNoteConsumption>;
  },
): RawOnChainHistoryState {
  if (prev.accountId !== accountId || !('txs' in prev)) return prev;
  return {
    ...prev,
    timestamps: patch.timestamps ? { ...prev.timestamps, ...patch.timestamps } : prev.timestamps,
    kinds: patch.kinds ? { ...prev.kinds, ...patch.kinds } : prev.kinds,
    consumptions: patch.consumptions ? { ...prev.consumptions, ...patch.consumptions } : prev.consumptions,
  };
}

/** Runs WASM initialization and only starts the node scan if the caller is still current afterwards. */
export async function runHistoryScan<T>(
  initWasm: () => Promise<void>,
  stale: () => boolean,
  getPage: () => Promise<T>,
): Promise<T | null> {
  await initWasm();
  if (stale()) return null;
  return getPage();
}

/** Projects raw fetched transactions + enrichment maps into annotated `OnChainHistoryState`. */
export function deriveHistoryState(
  raw: RawOnChainHistoryState,
  ctx: {
    tags: TargetTags | null;
    known: KnownProposalIndex;
    entries: readonly Pick<ProposalHistoryEntry, 'id' | 'description'>[];
    accountNonce: bigint | null;
  },
): OnChainHistoryState {
  if (raw.status === 'idle') return IDLE;
  const tags = ctx.tags ?? { faucetTag: null, bridgeTag: null, feeFaucetTag: null };
  const matches = matchProposals(raw.txs, ctx.known, { accountNonce: ctx.accountNonce });
  const annotated: HistoryTx[] = raw.txs.map((tx) => ({
    ...tx,
    ...(raw.timestamps[tx.blockNum] !== undefined ? { timestamp: raw.timestamps[tx.blockNum] } : {}),
    notes: tx.outputNotes.map((n) => ({
      ...n,
      role: classifyNote(n, tags),
      contract: noteContract(n, tags),
      ...(raw.kinds[n.noteIdHex] !== undefined ? { kind: raw.kinds[n.noteIdHex] } : {}),
      ...(raw.consumptions[n.noteIdHex] !== undefined ? { consumption: raw.consumptions[n.noteIdHex] } : {}),
    })),
    proposals: matches.get(tx.txIdHex) ?? [],
  }));
  const txs = [...withLiveDescriptions(annotated, ctx.entries)];
  if (raw.status === 'loading') return { status: 'loading', txs };
  if (raw.status === 'error') return { status: 'error', message: raw.message, txs };
  return {
    status: 'ready',
    txs,
    chainTip: raw.chainTip,
    fetchedAt: raw.fetchedAt,
    ...(raw.incompleteAfterBlock !== undefined ? { incompleteAfterBlock: raw.incompleteAfterBlock } : {}),
  };
}

let rpc: RpcClient | undefined;
function rpcClient(): RpcClient {
  if (!rpc) rpc = new RpcClient(new Endpoint(MIDEN_RPC_URL));
  return rpc;
}

function targetTags(clientFeeFaucetId: string | null): TargetTags {
  const cfg = getAdminConfig();
  const feeFaucetId = feeFaucetForTags(clientFeeFaucetId, cfg.feeFaucetId);
  const tag = (id: string): number | null => {
    try {
      return id ? account_target_tag(id) : null;
    } catch {
      return null;
    }
  };
  return { faucetTag: tag(cfg.faucetId), bridgeTag: tag(cfg.bridgeId), feeFaucetTag: tag(feeFaucetId) };
}

/** Script root hex -> admin action label, from the vendored crate. */
function noteKindsByRoot(): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of admin_note_kinds()) {
    const sep = entry.indexOf('|');
    if (sep > 0) map.set(entry.slice(sep + 1).toLowerCase(), entry.slice(0, sep));
  }
  return map;
}

/**
 * Indexes the locally-known custom proposals by the id of the admin note each one builds. The
 * recipe label (`usdcx_v1_…` / `agg_v1_…`) carries everything needed to rebuild the note, so this needs no
 * per-browser recipe store and names notes created from any browser.
 */
export function indexKnownProposals(
  entries: readonly ProposalHistoryEntry[],
  opts: {
    accountIdHex?: string | null;
    labelBindings?: Readonly<Record<string, Pick<LabelBindingState, 'status'>>>;
  } = {},
): KnownProposalIndex {
  const pairs: Array<readonly [ProposalHistoryEntry, string]> = [];
  for (const e of entries) {
    if (e.proposalType !== 'custom' || !e.rawProposalType) continue;
    const bindingStatus = opts.labelBindings?.[e.id]?.status;
    if (bindingStatus === 'mismatch' || bindingStatus === 'unreadable') continue;
    const recipe = decodeRecipeLabel(e.rawProposalType);
    if (!recipe) continue;
    if (opts.accountIdHex && !sameHex(recipe.senderAccountId, opts.accountIdHex)) continue;
    try {
      const noteIdHex = Note.deserialize(buildAdminNoteBytes(recipe)).id().toString().toLowerCase();
      if (e.txOutputNoteIds !== undefined && !e.txOutputNoteIds.some((id) => id.toLowerCase() === noteIdHex)) {
        continue;
      }
      pairs.push([e, noteIdHex]);
    } catch {
      // A label this build cannot rebuild (older recipe version) simply stays unmatched.
    }
  }
  // A label can be copied onto another proposal: claimNoteIds keeps an executed proposal's note
  // and names no proposal for a note two pending ones build.
  return claimNoteIds(pairs);
}

/**
 * The account's on-chain transaction history, straight from the node: every transaction the
 * account executed (block, id, state commitments, notes consumed and created), with each output
 * note identified by id, classified (admin note / fee sponsorship / fee payment), named by its
 * script root where the node still holds it, given the faucet's consumption verdict, and tied
 * back to the locally-known proposal that created it.
 *
 * Also yields `executedOnChain`: local proposals still recorded `pending` whose admin note is in
 * one of these transactions, so the caller can mark them executed -- the on-chain record is the
 * one source that does not depend on which browser pressed Execute.
 */
export function useOnChainHistory(
  accountIdHex: string | null,
  entries: readonly ProposalHistoryEntry[],
  /** The chain's fee faucet, from the client; the configured one is the fallback. */
  feeFaucetId: string | null = null,
  opts: {
    labelBindings?: Readonly<Record<string, LabelBindingState>>;
    accountNonce?: bigint | null;
  } = {},
): OnChainHistory {
  const [rawState, setRawState] = useState<RawOnChainHistoryState>(RAW_IDLE);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  const latest = useRef(0);
  const feeFaucetIdRef = useRef(feeFaucetId);
  feeFaucetIdRef.current = feeFaucetId;
  // The node's answer depends only on the account and the refresh tick.
  const scans = useRef(createKeyedScan<AccountTransactionsPage>());
  useEffect(() => {
    const own = scans.current;
    return () => own.cancel();
  }, []);

  useEffect(() => {
    if (!accountIdHex) {
      scans.current.cancel();
      setRawState(RAW_IDLE);
      return;
    }
    const run = ++latest.current;
    let left = false;
    const stale = () => left || run !== latest.current;
    const fetchKey = `${accountIdHex}|${tick}`;
    setRawState((prev) => beginHistoryLoad(prev, accountIdHex));

    (async () => {
      try {
        const page = await runHistoryScan(
          initAdminWasm,
          stale,
          () => scans.current.get(fetchKey, (signal) => fetchAccountTransactions(accountIdHex, 0, signal)),
        );
        if (!page || stale()) return;
        const { chainTip, records, complete, scannedToBlock } = page;
        const decoded = sortNewestFirst(records.map((r) => decodeTransactionRecord(r, note_id_from_header)));
        setRawState({
          status: 'ready',
          accountId: accountIdHex,
          txs: decoded,
          timestamps: {},
          kinds: {},
          consumptions: {},
          chainTip,
          fetchedAt: Date.now(),
          ...(complete ? {} : { incompleteAfterBlock: scannedToBlock }),
        });

        // Enrichment, best effort and incremental: block timestamps, admin-note kinds (script
        // roots of committed public notes) and the faucet's verdict on each admin note.
        const client = rpcClient();
        const kinds = noteKindsByRoot();
        const tags = targetTags(feeFaucetIdRef.current);

        for (const block of new Set(decoded.map((t) => t.blockNum))) {
          try {
            const timestamp = await fetchBlockTimestamp(client, block);
            if (stale()) return;
            setRawState((prev) => patchHistoryRaw(prev, accountIdHex, { timestamps: { [block]: timestamp } }));
          } catch {
            // No timestamp for this block; the block number still shows.
          }
          if (stale()) return;
        }

        for (const tx of decoded) {
          for (const note of tx.outputNotes) {
            const role = classifyNote(note, tags);
            if (role !== 'admin' && role !== 'other') continue;
            let kind: string | undefined;
            if (note.committed && note.isPublic) {
              const noteId = NoteId.fromHex(note.noteIdHex);
              try {
                kind = await fetchNoteKind(client, noteId, kinds);
              } catch {
                // The node no longer serves the note; the role label still applies.
              } finally {
                noteId.free();
              }
            }
            let consumption: NetworkNoteConsumption | undefined;
            if (role === 'admin' && note.committed) {
              try {
                const c = await getNetworkNoteConsumption(note.noteIdHex);
                if (c !== 'not_found') consumption = c;
              } catch {
                // Status unknown; shown as such.
              }
            }
            if (stale()) return;
            if (kind !== undefined || consumption !== undefined) {
              setRawState((prev) => patchHistoryRaw(prev, accountIdHex, {
                ...(kind !== undefined ? { kinds: { [note.noteIdHex]: kind } } : {}),
                ...(consumption !== undefined ? { consumptions: { [note.noteIdHex]: consumption } } : {}),
              }));
            }
          }
        }
      } catch (err) {
        if (stale()) return;
        const message = err instanceof Error ? err.message : String(err);
        setRawState((prev) => failHistoryLoad(prev, accountIdHex, message));
      }
    })();
    return () => {
      left = true;
    };
  }, [accountIdHex, tick]);

  const { labelBindings, accountNonce = null } = opts;
  // Annotation is pure and reactive: changing entries, feeFaucetId, labelBindings, or accountNonce
  // recomputes matches/roles without aborting or repeating any RPC scan.
  // Only build WASM-backed tags/known index once raw transactions exist (WASM initialized),
  // preserving role/contract/proposals across same-account loading/error refreshes.
  const state = useMemo<OnChainHistoryState>(() => {
    if (!('txs' in rawState) || rawState.txs.length === 0) {
      return deriveHistoryState(rawState, {
        tags: null,
        known: new Map(),
        entries,
        accountNonce,
      });
    }
    return deriveHistoryState(rawState, {
      tags: targetTags(feeFaucetId),
      known: indexKnownProposals(entries, { accountIdHex, labelBindings }),
      entries,
      accountNonce,
    });
  }, [rawState, accountIdHex, entries, feeFaucetId, labelBindings, accountNonce]);

  const executedOnChain = useMemo(
    () => ('txs' in state ? matchesStillPending(state.txs, entries) : []),
    [state, entries],
  );

  return { state, executedOnChain, refresh };
}
