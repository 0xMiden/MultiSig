import { describe, expect, it, vi } from 'vitest';
import {
  beginHistoryLoad,
  deriveHistoryState,
  failHistoryLoad,
  patchHistoryRaw,
  rawStateForAccount,
  rejectedBindingIds,
  runHistoryScan,
  type RawOnChainHistoryState,
} from '@/hooks/useOnChainHistory';
import type { OnChainTx } from '@/lib/history/decode';

const txA: OnChainTx = {
  accountIdHex: '0xaaa',
  txIdHex: '0xtx1',
  blockNum: 100,
  initialStateHex: '0x1',
  finalStateHex: '0x2',
  inputNotes: [],
  outputNotes: [{ noteIdHex: '0xnote1', senderHex: '0xaaa', tag: 7, attachmentSchemes: [0], committed: true, isPublic: true }],
};

describe('useOnChainHistory split state helpers', () => {
  it('resets txs and enrichment maps when switching accounts and keeps them only on same-account reload/error', () => {
    const readyA: RawOnChainHistoryState = {
      status: 'ready',
      accountId: '0xaaa',
      txs: [txA],
      timestamps: { 100: 1234 },
      kinds: { '0xnote1': 'Pause' },
      consumptions: { '0xnote1': { state: 'applied' } },
      chainTip: 110,
      fetchedAt: 999,
    };

    const reloadA = beginHistoryLoad(readyA, '0xaaa');
    expect(reloadA.accountId).toBe('0xaaa');
    expect(reloadA.txs).toEqual([txA]);
    expect(reloadA.timestamps).toEqual({ 100: 1234 });

    const reloadACaseVariant = beginHistoryLoad(readyA, 'AAA');
    expect(reloadACaseVariant.txs).toEqual([txA]);
    expect(failHistoryLoad(readyA, '0XAAA', 'err').status).toBe('error');
    expect(patchHistoryRaw(readyA, 'AAA', { timestamps: { 101: 42 } })).toMatchObject({ timestamps: { 100: 1234, 101: 42 } });

    const switchB = beginHistoryLoad(readyA, '0xbbb');
    expect(switchB.accountId).toBe('0xbbb');
    expect(switchB.txs).toEqual([]);
    expect(switchB.timestamps).toEqual({});
    expect(switchB.kinds).toEqual({});
    expect(switchB.consumptions).toEqual({});

    // A stale error or patch for 0xaaa must not overwrite 0xbbb.
    expect(failHistoryLoad(switchB, '0xaaa', 'boom')).toBe(switchB);
    expect(patchHistoryRaw(switchB, '0xaaa', { timestamps: { 100: 5 } })).toBe(switchB);
  });

  it('recomputes derived role/proposals without losing enrichment or fetchedAt', () => {
    const readyA: RawOnChainHistoryState = {
      status: 'ready',
      accountId: '0xaaa',
      txs: [txA],
      timestamps: { 100: 1234 },
      kinds: { '0xnote1': 'Pause' },
      consumptions: { '0xnote1': { state: 'applied' } },
      chainTip: 110,
      fetchedAt: 999,
    };
    const derived = deriveHistoryState(readyA, {
      tags: { faucetTag: 7, bridgeTag: null, feeFaucetTag: null },
      known: new Map([['0xnote1', { proposalId: 'p1', description: 'Pause', status: 'pending' }]]),
      entries: [{ id: 'p1', description: 'Pause (verified)' }],
      accountNonce: 5n,
    });
    expect(derived.status).toBe('ready');
    if (derived.status !== 'ready') return;
    expect(derived.fetchedAt).toBe(999);
    expect(derived.txs[0].timestamp).toBe(1234);
    expect(derived.txs[0].notes[0]).toMatchObject({ role: 'admin', kind: 'Pause', consumption: { state: 'applied' } });
    expect(derived.txs[0].proposals[0]).toMatchObject({ proposalId: 'p1', description: 'Pause (verified)' });
  });

  it('does not start getPage if stale() becomes true while initWasm awaits', async () => {
    let finishWasm!: () => void;
    let isStale = false;
    const getPage = vi.fn(async () => ({ chainTip: 1, records: [], complete: true, scannedToBlock: 1 }));
    const run = runHistoryScan(
      () => new Promise<void>((res) => { finishWasm = res; }),
      () => isStale,
      getPage,
    );
    isStale = true;
    finishWasm();
    await expect(run).resolves.toBeNull();
    expect(getPage).not.toHaveBeenCalled();
  });

  it('rawStateForAccount hides another account for even one frame during a switch', () => {
    const readyA: RawOnChainHistoryState = {
      status: 'ready',
      accountId: '0xAaA',
      txs: [txA],
      timestamps: {},
      kinds: {},
      consumptions: {},
      chainTip: 110,
      fetchedAt: 999,
    };
    expect(rawStateForAccount(readyA, 'aaa')).toBe(readyA);
    expect(rawStateForAccount(readyA, '0xbbb')).toEqual({ status: 'idle', accountId: null });
    expect(rawStateForAccount(readyA, null)).toEqual({ status: 'idle', accountId: null });
  });

  it('rejectedBindingIds normalizes ids and retains mismatch/unreadable even with duplicate verified keys', () => {
    const key = rejectedBindingIds({
      ' 0xBbB ': { status: 'mismatch' },
      bbb: { status: 'verified' },
      '0xAAA': { status: 'unreadable' },
      ccc: { status: 'verified' },
      ddd: { status: 'checking' },
      eee: { status: 'unverifiable' },
    });
    expect(key).toBe('aaa,bbb');
    expect(rejectedBindingIds(undefined)).toBe('');
  });
});
