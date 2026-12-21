import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { decodeRecipeLabel, encodeRecipeLabel, type AdminRecipe } from '@/lib/admin/recipe';
import {
  describeProposal,
  loadHistory,
  recordObserved,
  recordExecuted,
  recordDiscarded,
  historyStats,
  historyEntries,
} from '@/lib/proposalHistory';

// The store touches `window.localStorage`, absent under Node. Install a minimal in-memory shim
// so the persistence paths actually run (the module no-ops without `window`, which would make
// every store assertion vacuously pass).
class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}

beforeEach(() => {
  (globalThis as unknown as { window?: unknown }).window = { localStorage: new MemoryStorage() };
});
afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

const ACCT = '0xAbC123';

function proposal(over: Partial<Proposal> & { id: string }): Proposal {
  return {
    id: over.id,
    accountId: ACCT,
    nonce: over.nonce ?? 1,
    status: over.status ?? 'pending',
    txSummary: '',
    signatures: over.signatures ?? [],
    metadata: over.metadata ?? { proposalType: 'p2id', description: '', requiredSignatures: 2 },
    verification: { status: 'verified' },
  } as Proposal;
}

const customRecipe: AdminRecipe = {
  recipeVersion: 1, action: 'set_max_supply', senderAccountId: '0xabc', faucetId: '0xfff',
  feeFaucetId: '0xfee', networkId: 'testnet', actionArgs: { action: 'set_max_supply', maxSupply: '5000' },
  saltHex: '0x' + '1'.repeat(64), boundBlockNum: 42,
};
const customLabel = encodeRecipeLabel(customRecipe);

function customProposal(id: string, status: Proposal['status'] = 'pending'): Proposal {
  return proposal({
    id, status,
    metadata: { proposalType: 'custom', description: '', requiredSignatures: 2, rawProposalType: customLabel },
  });
}

describe('describeProposal', () => {
  it('labels each built-in proposal type', () => {
    expect(describeProposal(proposal({ id: 'a', metadata: { proposalType: 'p2id', description: '', recipientId: '', faucetId: '', amount: '0' } }))).toBe('Send transaction');
    expect(describeProposal(proposal({ id: 'b', metadata: { proposalType: 'consume_notes', description: '', noteIds: [] } }))).toBe('Receive transaction');
    expect(describeProposal(proposal({ id: 'c', metadata: { proposalType: 'add_signer', description: '', targetThreshold: 2, targetSignerCommitments: [] } }))).toBe('Add signer');
    expect(describeProposal(proposal({ id: 'd', metadata: { proposalType: 'change_threshold', description: '', targetThreshold: 2, targetSignerCommitments: [] } }))).toBe('Change threshold');
  });

  it('decodes a custom admin proposal into its real action', () => {
    expect(describeProposal(customProposal('e'), { labelVerified: true })).toBe('Set max supply');
    expect(describeProposal(customProposal('e'))).toBe('Admin proposal (not checked)');
  });

  it('falls back to a generic label for an undecodable custom proposal', () => {
    const p = proposal({ id: 'f', metadata: { proposalType: 'custom', description: '', rawProposalType: 'not_a_usdcx_label' } });
    expect(describeProposal(p, { labelVerified: true })).toBe('Admin action');
  });
});

describe('recordObserved', () => {
  it('records newly-seen proposals as pending with their decoded description', () => {
    recordObserved(ACCT, [proposal({ id: 'p1', signatures: [{} as never] }), customProposal('p2')], 1000, new Set(['p2']));
    const map = loadHistory(ACCT);
    expect(map.p1.status).toBe('pending');
    expect(map.p1.description).toBe('Send transaction');
    expect(map.p1.signatureCount).toBe(1);
    expect(map.p2.description).toBe('Set max supply');
    expect(map.p1.createdAt).toBe(1000);
  });

  it('refreshes signatureCount while pending but keeps the original createdAt', () => {
    recordObserved(ACCT, [proposal({ id: 'p1' })], 1000);
    recordObserved(ACCT, [proposal({ id: 'p1', signatures: [{} as never, {} as never] })], 2000);
    const e = loadHistory(ACCT).p1;
    expect(e.signatureCount).toBe(2);
    expect(e.createdAt).toBe(1000);
    expect(e.updatedAt).toBe(2000);
  });

  it('does not revert a recorded terminal status when the proposal is briefly re-observed', () => {
    recordObserved(ACCT, [proposal({ id: 'p1' })]);
    recordExecuted(ACCT, 'p1', '0xtx');
    // Guardian may still list it as pending for a moment after a local execute.
    recordObserved(ACCT, [proposal({ id: 'p1', status: 'pending' })]);
    expect(loadHistory(ACCT).p1.status).toBe('executed');
    expect(loadHistory(ACCT).p1.txId).toBe('0xtx');
  });

  it('promotes a finalized proposal to executed on observation', () => {
    recordObserved(ACCT, [proposal({ id: 'p1', status: 'finalized' })]);
    expect(loadHistory(ACCT).p1.status).toBe('executed');
  });
});

describe('recordExecuted / recordDiscarded', () => {
  it('marks executed and discarded, and ignores unknown ids', () => {
    recordObserved(ACCT, [proposal({ id: 'p1' }), proposal({ id: 'p2' })]);
    recordExecuted(ACCT, 'p1');
    recordDiscarded(ACCT, 'p2');
    const map = loadHistory(ACCT);
    expect(map.p1.status).toBe('executed');
    expect(map.p2.status).toBe('discarded');
    // Patching an id that was never observed does not create a phantom entry.
    recordExecuted(ACCT, 'never-seen');
    expect(loadHistory(ACCT)['never-seen']).toBeUndefined();
  });
});

describe('historyStats', () => {
  it('counts totals and computes an executed/total success rate', () => {
    recordObserved(ACCT, [proposal({ id: 'a' }), proposal({ id: 'b' }), proposal({ id: 'c' }), proposal({ id: 'd' })]);
    recordExecuted(ACCT, 'a');
    recordExecuted(ACCT, 'b');
    recordExecuted(ACCT, 'c');
    recordDiscarded(ACCT, 'd');
    const stats = historyStats(loadHistory(ACCT));
    expect(stats).toEqual({ total: 4, executed: 3, pending: 0, discarded: 1, successRate: 75 });
  });

  it('is zeroed with no history', () => {
    expect(historyStats({})).toEqual({ total: 0, executed: 0, pending: 0, discarded: 0, successRate: 0 });
  });
});

describe('isolation + ordering', () => {
  it('keys history by account (case-insensitively) and returns entries newest-first', () => {
    recordObserved(ACCT, [proposal({ id: 'a' })], 1000);
    recordObserved(ACCT, [proposal({ id: 'b' })], 2000);
    recordObserved('0xother', [proposal({ id: 'z' })], 1500);
    // Same account, different case, is the same store.
    expect(Object.keys(loadHistory(ACCT.toLowerCase()))).toEqual(expect.arrayContaining(['a', 'b']));
    expect(loadHistory('0xother').a).toBeUndefined();
    const ordered = historyEntries(loadHistory(ACCT)).map((e) => e.id);
    expect(ordered).toEqual(['b', 'a']);
  });
});

describe('recordDiscarded on an executed proposal', () => {
  it('keeps the executed record: a discard cannot undo an execution', async () => {
    const { recordObserved, recordExecuted, recordDiscarded } = await import('@/lib/proposalHistory');
    const store = new Map<string, string>();
    (globalThis as unknown as { window: unknown }).window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } };
    const p = { id: '0xe', nonce: 1, status: 'ready', signatures: [], metadata: { proposalType: 'p2id' } } as never;
    recordObserved('0xacc', [p]);
    recordExecuted('0xacc', '0xe');
    expect(recordDiscarded('0xacc', '0xe')['0xe'].status).toBe('executed');
    delete (globalThis as unknown as { window?: unknown }).window;
  });
});

describe('recordObserved and unchecked custom labels', () => {
  it('records a custom proposal under a generic title until its label is verified, then under its action', async () => {
    const { recordObserved: observe } = await import('@/lib/proposalHistory');
    const store = new Map<string, string>();
    (globalThis as unknown as { window: unknown }).window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } };
    expect(observe('0xacc2', [customProposal('c1')], 1)['c1'].description).toBe('Admin proposal (not checked)');
    expect(observe('0xacc2', [customProposal('c1')], 2, new Set(['c1']))['c1'].description).toBe('Set max supply');
    // A verified title is not replaced by the generic one on a later observation without the set.
    expect(observe('0xacc2', [customProposal('c1')], 3)['c1'].description).toBe('Set max supply');
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('records nonce, boundBlockNum, and txOutputNoteIds with ?? backfill without overwriting existing [] or 0', () => {
    const p1 = { ...customProposal('p-meta'), nonce: 7 };
    const extractor = (p: Proposal) => (p.id === 'p-meta' ? ['0xnote1'] : p.id === 'p-empty' ? [] : undefined);
    const map1 = recordObserved(ACCT, [p1, { ...customProposal('p-empty'), nonce: 0 }], 1000, new Set(), extractor);
    expect(map1['p-meta'].nonce).toBe(7);
    expect(map1['p-meta'].boundBlockNum).toBe(42);
    expect(map1['p-meta'].txOutputNoteIds).toEqual(['0xnote1']);
    expect(map1['p-empty'].nonce).toBe(0);
    expect(map1['p-empty'].txOutputNoteIds).toEqual([]);

    // Later observation must not overwrite existing [] or 0 or a differing boundBlockNum.
    const differentBoundRecipe: AdminRecipe = { ...customRecipe, boundBlockNum: 99 };
    const map2 = recordObserved(
      ACCT,
      [
        {
          ...customProposal('p-meta'),
          nonce: 99,
          metadata: { proposalType: 'custom', rawProposalType: encodeRecipeLabel(differentBoundRecipe), requiredSignatures: 2 },
        } as unknown as Proposal,
        { ...customProposal('p-empty'), nonce: 5 },
      ],
      2000,
      new Set(),
      () => ['0xother'],
    );
    expect(map2['p-meta'].nonce).toBe(7);
    expect(map2['p-meta'].boundBlockNum).toBe(42);
    expect(map2['p-meta'].txOutputNoteIds).toEqual(['0xnote1']);
    expect(map2['p-empty'].nonce).toBe(0);
    expect(map2['p-empty'].txOutputNoteIds).toEqual([]);

    // Unverified boundBlockNum (999999) is replaced together with description & rawProposalType when verified (42);
    // a later unverified mutated label never overwrites verified description, rawProposalType, or boundBlockNum.
    const badRecipe: AdminRecipe = { ...customRecipe, boundBlockNum: 999999 };
    const goodRecipe: AdminRecipe = { ...customRecipe, boundBlockNum: 42 };
    const badLabel = encodeRecipeLabel(badRecipe);
    const goodLabel = encodeRecipeLabel(goodRecipe);
    recordObserved(ACCT, [{ ...customProposal('p-bind'), metadata: { proposalType: 'custom', rawProposalType: badLabel, requiredSignatures: 2 } } as unknown as Proposal], 3000, new Set());
    const afterVerified = recordObserved(ACCT, [{ ...customProposal('p-bind'), metadata: { proposalType: 'custom', rawProposalType: goodLabel, requiredSignatures: 2 } } as unknown as Proposal], 4000, new Set(['p-bind']));
    expect(afterVerified['p-bind'].boundBlockNum).toBe(42);
    expect(afterVerified['p-bind'].rawProposalType).toBe(goodLabel);
    const afterUnverified = recordObserved(ACCT, [{ ...customProposal('p-bind'), metadata: { proposalType: 'custom', rawProposalType: badLabel, requiredSignatures: 2 } } as unknown as Proposal], 5000, new Set());
    expect(afterUnverified['p-bind'].boundBlockNum).toBe(42);
    expect(afterUnverified['p-bind'].rawProposalType).toBe(goodLabel);

    // Duplicate-entry merge keeps (description, rawProposalType, boundBlockNum) from the same verified label.
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        '0xAB': {
          id: '0xAB',
          proposalType: 'custom',
          rawProposalType: badLabel,
          boundBlockNum: 999999,
          description: 'Admin proposal (not checked)',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'executed',
          createdAt: 1,
          updatedAt: 2,
        },
        ab: {
          id: 'ab',
          proposalType: 'custom',
          rawProposalType: goodLabel,
          boundBlockNum: 42,
          description: 'Pause USDCx',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'pending',
          createdAt: 1,
          updatedAt: 3,
        },
      }),
    );
    const merged = recordObserved(ACCT, [{ ...customProposal('0xab'), metadata: { proposalType: 'custom', rawProposalType: badLabel, requiredSignatures: 2 } } as unknown as Proposal], 6000, new Set());
    expect(merged['0xAB'].description).toBe('Pause USDCx');
    expect(merged['0xAB'].rawProposalType).toBe(goodLabel);
    expect(merged['0xAB'].boundBlockNum).toBe(42);

    // Clearing stale unverified boundBlockNum when adopted verified dup omits boundBlockNum.
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        '0xCD': {
          id: '0xCD',
          proposalType: 'custom',
          rawProposalType: badLabel,
          boundBlockNum: 999999,
          description: 'Admin proposal (not checked)',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'executed',
          createdAt: 1,
          updatedAt: 2,
        },
        cd: {
          id: 'cd',
          proposalType: 'custom',
          rawProposalType: goodLabel,
          description: 'Pause USDCx',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'pending',
          createdAt: 1,
          updatedAt: 3,
        },
      }),
    );
    const clearedDup = recordObserved(ACCT, [{ ...customProposal('0xcd'), metadata: { proposalType: 'custom', rawProposalType: badLabel, requiredSignatures: 2 } } as unknown as Proposal], 7000, new Set());
    expect(clearedDup['0xCD'].description).toBe('Pause USDCx');
    expect(clearedDup['0xCD'].rawProposalType).toBe(goodLabel);
    expect(clearedDup['0xCD'].boundBlockNum).toBeUndefined();

    // Verified entry with omitted rawProposalType ignores unverified badLabel/boundBlockNum and clears stale boundBlockNum when verified with undefined rawProposalType.
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        'p-undef': {
          id: 'p-undef',
          proposalType: 'custom',
          description: 'Pause USDCx',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'pending',
          createdAt: 1,
          updatedAt: 2,
        },
      }),
    );
    const ignoredUnverified = recordObserved(ACCT, [{ ...customProposal('p-undef'), metadata: { proposalType: 'custom', rawProposalType: badLabel, requiredSignatures: 2 } } as unknown as Proposal], 8000, new Set());
    expect(ignoredUnverified['p-undef'].rawProposalType).toBeUndefined();
    expect(ignoredUnverified['p-undef'].boundBlockNum).toBeUndefined();
    // recordObserved transitioning unverified -> labelVerified=true with undefined rawProposalType clears boundBlockNum & rawProposalType.
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        'p-clear': {
          id: 'p-clear',
          proposalType: 'custom',
          rawProposalType: badLabel,
          boundBlockNum: 999999,
          description: 'Admin proposal (not checked)',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'pending',
          createdAt: 1,
          updatedAt: 2,
        },
      }),
    );
    const clearedVerified = recordObserved(ACCT, [{ ...customProposal('p-clear'), metadata: { proposalType: 'custom', rawProposalType: undefined, requiredSignatures: 2 } } as unknown as Proposal], 9000, new Set(['p-clear']));
    expect(clearedVerified['p-clear'].rawProposalType).toBeUndefined();
    expect(clearedVerified['p-clear'].boundBlockNum).toBeUndefined();
    // Non-custom transition clears custom rawProposalType/boundBlockNum and updates proposalType.
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        'p-noncustom': {
          id: 'p-noncustom',
          proposalType: 'custom',
          rawProposalType: badLabel,
          boundBlockNum: 999999,
          description: 'Admin proposal (not checked)',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'pending',
          createdAt: 1,
          updatedAt: 2,
        },
      }),
    );
    const nonCustom = recordObserved(ACCT, [proposal({ id: 'p-noncustom' })], 10000, new Set());
    expect(nonCustom['p-noncustom'].proposalType).toBe('p2id');
    expect(nonCustom['p-noncustom'].rawProposalType).toBeUndefined();
    expect(nonCustom['p-noncustom'].boundBlockNum).toBeUndefined();

    // Non-string rawProposalType values (truthy and falsy) return null from decodeRecipeLabel,
    // are dropped on loadHistory and recordObserved, and never block backfilling a valid string label.
    expect(decodeRecipeLabel(123 as unknown as string)).toBeNull();
    expect(decodeRecipeLabel({} as unknown as string)).toBeNull();
    const malformedIncoming = recordObserved(
      ACCT,
      [
        { ...customProposal('p-num'), metadata: { proposalType: 'custom', rawProposalType: 123 as unknown as string, requiredSignatures: 2 } } as unknown as Proposal,
        { ...customProposal('p-false'), metadata: { proposalType: 'custom', rawProposalType: false as unknown as string, requiredSignatures: 2 } } as unknown as Proposal,
      ],
      11000,
      new Set(),
    );
    expect(malformedIncoming['p-num'].rawProposalType).toBeUndefined();
    expect(malformedIncoming['p-num'].boundBlockNum).toBeUndefined();
    expect(malformedIncoming['p-false'].rawProposalType).toBeUndefined();
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        'p-stored': {
          id: 'p-stored',
          proposalType: 'custom',
          rawProposalType: 0,
          description: 'Admin proposal (not checked)',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'pending',
          createdAt: 1,
          updatedAt: 2,
        },
      }),
    );
    expect(loadHistory(ACCT)['p-stored'].rawProposalType).toBeUndefined();
    const backfilledNonString = recordObserved(
      ACCT,
      [{ ...customProposal('p-stored'), metadata: { proposalType: 'custom', rawProposalType: goodLabel, requiredSignatures: 2 } } as unknown as Proposal],
      12000,
      new Set(),
    );
    expect(backfilledNonString['p-stored'].rawProposalType).toBe(goodLabel);
    expect(backfilledNonString['p-stored'].boundBlockNum).toBe(42);

    // Legacy entry with nonce, boundBlockNum, and txOutputNoteIds omitted (undefined) backfills via ??.
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        'p-legacy': {
          id: 'p-legacy',
          proposalType: 'custom',
          description: 'Admin proposal (not checked)',
          requiredSignatures: 2,
          signatureCount: 0,
          status: 'pending',
          createdAt: 500,
          updatedAt: 500,
        },
      }),
    );
    const backfilled = recordObserved(
      ACCT,
      [{ ...customProposal('p-legacy'), nonce: 11 }],
      3000,
      new Set(),
      () => ['0xbackfill'],
    );
    expect(backfilled['p-legacy'].nonce).toBe(11);
    expect(backfilled['p-legacy'].boundBlockNum).toBe(42);
    expect(backfilled['p-legacy'].txOutputNoteIds).toEqual(['0xbackfill']);
  });

  it('matches variant spellings (case, whitespace, 0x) and collapses duplicate keys without losing executed finality', () => {
    const first = recordObserved(ACCT, [proposal({ id: '0xAbCd' })], 1000);
    expect(first['0xAbCd'].status).toBe('pending');
    const updated = recordObserved(ACCT, [proposal({ id: ' abcd ', signatures: [{} as never] })], 2000);
    expect(Object.keys(updated)).toEqual(['0xAbCd']);
    expect(updated['0xAbCd'].signatureCount).toBe(1);

    const exec = recordExecuted(ACCT, ' ABCD ', '0xtx1', 3000);
    expect(Object.keys(exec)).toEqual(['0xAbCd']);
    expect(exec['0xAbCd'].status).toBe('executed');
    expect(exec['0xAbCd'].txId).toBe('0xtx1');

    // Calling recordExecuted again without txId must preserve the persisted txId.
    const execAgain = recordExecuted(ACCT, 'abcd', undefined, 3500);
    expect(execAgain['0xAbCd'].txId).toBe('0xtx1');
    expect(loadHistory(ACCT)['0xAbCd'].txId).toBe('0xtx1');

    // Discarding under another spelling must keep the executed record intact.
    const afterDiscard = recordDiscarded(ACCT, 'abcd', 4000);
    expect(afterDiscard['0xAbCd'].status).toBe('executed');

    // Pre-existing duplicate keys collapse preferring executed > discarded > pending and preserving metadata.
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        dead: {
          id: 'dead',
          proposalType: 'custom',
          description: 'Admin proposal (not checked)',
          requiredSignatures: 2,
          signatureCount: 1,
          status: 'pending',
          nonce: 5,
          boundBlockNum: 42,
          txOutputNoteIds: ['0xnote'],
          createdAt: 100,
          updatedAt: 100,
        },
        '0xDEAD': {
          id: '0xDEAD',
          proposalType: 'custom',
          description: 'Set max supply',
          requiredSignatures: 2,
          signatureCount: 2,
          status: 'executed',
          txId: '0xfinal',
          createdAt: 200,
          updatedAt: 300,
        },
      }),
    );
    const collapsed = recordDiscarded(ACCT, ' dead ', 5000);
    expect(Object.keys(collapsed)).toEqual(['0xDEAD']);
    expect(collapsed['0xDEAD']).toMatchObject({
      status: 'executed',
      txId: '0xfinal',
      description: 'Set max supply',
      nonce: 5,
      txOutputNoteIds: ['0xnote'],
      createdAt: 100,
    });
    expect(collapsed['0xDEAD'].boundBlockNum).toBeUndefined();
    const persisted = loadHistory(ACCT);
    expect(Object.keys(persisted)).toEqual(['0xDEAD']);
    expect(persisted['0xDEAD']).toMatchObject({
      status: 'executed',
      txId: '0xfinal',
      description: 'Set max supply',
      nonce: 5,
      txOutputNoteIds: ['0xnote'],
      createdAt: 100,
    });
    expect(persisted['0xDEAD'].boundBlockNum).toBeUndefined();
  });

  it('drops orphaned boundBlockNum when rawProposalType is missing/empty and malformed boundBlockNum in loadHistory', () => {
    const goodLabel = encodeRecipeLabel({ ...customRecipe, boundBlockNum: 42 });
    const base = {
      proposalType: 'custom',
      description: 'Pause',
      requiredSignatures: 2,
      signatureCount: 1,
      status: 'pending',
      createdAt: 1,
      updatedAt: 2,
    };
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        missingRaw: { ...base, id: 'missingRaw', boundBlockNum: 42 },
        emptyRaw: { ...base, id: 'emptyRaw', rawProposalType: '', boundBlockNum: 42 },
        nonStringRaw: { ...base, id: 'nonStringRaw', rawProposalType: 123, boundBlockNum: 42 },
        stringBound: { ...base, id: 'stringBound', rawProposalType: goodLabel, boundBlockNum: '42' },
        negBound: { ...base, id: 'negBound', rawProposalType: goodLabel, boundBlockNum: -1 },
        valid: { ...base, id: 'valid', rawProposalType: goodLabel, boundBlockNum: 42 },
      }),
    );
    const loaded = loadHistory(ACCT);
    expect(loaded.missingRaw.boundBlockNum).toBeUndefined();
    expect(loaded.emptyRaw.boundBlockNum).toBeUndefined();
    expect(loaded.emptyRaw.rawProposalType).toBeUndefined();
    expect(loaded.nonStringRaw.boundBlockNum).toBeUndefined();
    expect(loaded.nonStringRaw.rawProposalType).toBeUndefined();
    expect(loaded.stringBound.boundBlockNum).toBeUndefined();
    expect(loaded.negBound.boundBlockNum).toBeUndefined();
    expect(loaded.valid.boundBlockNum).toBe(42);

    const ls = (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage;
    ls.setItem(`proposalHistory:${ACCT.toLowerCase()}`, JSON.stringify([{ ...base, id: 'arr' }]));
    expect(loadHistory(ACCT)).toEqual({});

    ls.setItem(
      `proposalHistory:${ACCT.toLowerCase()}`,
      JSON.stringify({
        arrEntry: ['bad'],
        missingId: { ...base },
        emptyId: { ...base, id: '' },
        badNonceNull: { ...base, id: 'badNonceNull', nonce: null },
        badNonceStr: { ...base, id: 'badNonceStr', nonce: '3' },
        badNonceNeg: { ...base, id: 'badNonceNeg', nonce: -1 },
        badNonceFloat: { ...base, id: 'badNonceFloat', nonce: 1.5 },
        badNotesObj: { ...base, id: 'badNotesObj', txOutputNoteIds: { a: 1 } },
        badNotesElem: { ...base, id: 'badNotesElem', txOutputNoteIds: ['0xok', 42] },
        emptyNotes: { ...base, id: 'emptyNotes', nonce: 0, txOutputNoteIds: [] },
        validNotes: { ...base, id: 'validNotes', nonce: 7, txOutputNoteIds: ['0xnote'] },
      }),
    );
    const sanitized = loadHistory(ACCT);
    expect(Object.keys(sanitized).sort()).toEqual([
      'badNonceFloat', 'badNonceNeg', 'badNonceNull', 'badNonceStr', 'badNotesElem', 'badNotesObj', 'emptyNotes', 'validNotes',
    ]);
    expect(sanitized.badNonceNull.nonce).toBeUndefined();
    expect(sanitized.badNonceStr.nonce).toBeUndefined();
    expect(sanitized.badNonceNeg.nonce).toBeUndefined();
    expect(sanitized.badNonceFloat.nonce).toBeUndefined();
    expect(sanitized.badNotesObj.txOutputNoteIds).toBeUndefined();
    expect(sanitized.badNotesElem.txOutputNoteIds).toBeUndefined();
    expect(sanitized.emptyNotes.nonce).toBe(0);
    expect(sanitized.emptyNotes.txOutputNoteIds).toEqual([]);
    expect(sanitized.validNotes.nonce).toBe(7);
    expect(sanitized.validNotes.txOutputNoteIds).toEqual(['0xnote']);
  });

  it('preserves terminal entry metadata in recordObserved while still backfilling nonce and txOutputNoteIds', () => {
    const origLabel = encodeRecipeLabel({ ...customRecipe, boundBlockNum: 10 });
    const newLabel = encodeRecipeLabel({ ...customRecipe, boundBlockNum: 99 });
    for (const status of ['executed', 'discarded'] as const) {
      (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window.localStorage.setItem(
        `proposalHistory:${ACCT.toLowerCase()}`,
        JSON.stringify({
          term: {
            id: 'term',
            proposalType: 'custom',
            rawProposalType: origLabel,
            boundBlockNum: 10,
            description: 'Original Pause',
            requiredSignatures: 2,
            signatureCount: 2,
            status,
            createdAt: 1,
            updatedAt: 2,
          },
        }),
      );
      const afterNonCustom = recordObserved(
        ACCT,
        [{ ...proposal({ id: 'term', metadata: { proposalType: 'p2id', requiredSignatures: 3 } as unknown as Proposal['metadata'] }), nonce: 7 } as unknown as Proposal],
        5000,
        new Set(),
        () => ['0xnote-backfill'],
      );
      expect(afterNonCustom.term).toMatchObject({
        proposalType: 'custom',
        rawProposalType: origLabel,
        boundBlockNum: 10,
        description: 'Original Pause',
        requiredSignatures: 2,
        signatureCount: 2,
        status,
        nonce: 7,
        txOutputNoteIds: ['0xnote-backfill'],
      });
      const afterVerified = recordObserved(
        ACCT,
        [{ ...customProposal('term'), metadata: { proposalType: 'custom', rawProposalType: newLabel, requiredSignatures: 4 } } as unknown as Proposal],
        6000,
        new Set(['term']),
      );
      expect(afterVerified.term).toMatchObject({
        proposalType: 'custom',
        rawProposalType: origLabel,
        boundBlockNum: 10,
        description: 'Original Pause',
        requiredSignatures: 2,
        status,
      });
    }
  });
});
