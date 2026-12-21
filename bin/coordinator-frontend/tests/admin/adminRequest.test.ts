import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAdminProposalWith } from '@/lib/admin/adminRequest';
import { decodeRecipeLabel, loadRecipe, type AdminRecipe } from '@/lib/admin/recipe';

// `saveRecipe` writes to `window.localStorage` and silently does nothing when there is no
// `window` (as under Node). An in-memory stand-in is installed so the persistence this suite
// claims is actually exercised: without it "persists the recipe" would pass with nothing stored.
class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(k: string) { return this.items.has(k) ? this.items.get(k)! : null; }
  setItem(k: string, v: string) { this.items.set(k, String(v)); }
  removeItem(k: string) { this.items.delete(k); }
}

let storage: MemoryStorage;
beforeEach(() => {
  storage = new MemoryStorage();
  (globalThis as unknown as { window?: unknown }).window = { localStorage: storage };
});
afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

const recipe: AdminRecipe = {
  recipeVersion: 1,
  action: 'set_max_supply',
  senderAccountId: '0xabc',
  faucetId: '0xfff',
  feeFaucetId: '0xfee',
  networkId: 'devnet',
  actionArgs: { action: 'set_max_supply', maxSupply: '1000' },
  saltHex: '0x' + '1'.repeat(64),
  boundBlockNum: 42,
};

const FIXED_BYTES = new Uint8Array([1, 2, 3, 4]);

describe('createAdminProposalWith', () => {
  it('submits the serialized request under a usdcx_v1_ label and persists the recipe', async () => {
    const createCustomProposal = vi.fn().mockResolvedValue({ id: 'p1' });
    const ms = { createCustomProposal };
    const built = {
      request: { serialize: () => FIXED_BYTES },
      recipe,
    };

    const proposal = await createAdminProposalWith(ms, built, '0xnoteid');

    expect(createCustomProposal).toHaveBeenCalledTimes(1);
    const [bytes, label, opts] = createCustomProposal.mock.calls[0];
    expect(bytes).toBe(FIXED_BYTES);
    expect(typeof label).toBe('string');
    expect(label.startsWith('usdcx_v1_')).toBe(true);
    expect(opts).toEqual({});

    // The label never carries noteIdHex (it's derived, not part of the signed binding) — decoding
    // it reproduces exactly the recipe that was passed in, nothing more.
    expect(decodeRecipeLabel(label)).toEqual(recipe);

    expect(proposal).toEqual({ id: 'p1' });

    // Persisted for this browser under the id the Guardian gave the proposal, with the note id
    // (which the label leaves out) so the proposer can track the note without rebuilding it.
    expect(storage.items.size).toBe(1);
    expect(loadRecipe('p1')).toEqual({ ...recipe, noteIdHex: '0xnoteid' });
    expect(loadRecipe('p2')).toBeNull();
  });

  it('stores nothing when the proposal could not be created', async () => {
    const ms = { createCustomProposal: vi.fn().mockRejectedValue(new Error('guardian refused')) };
    const built = { request: { serialize: () => FIXED_BYTES }, recipe };

    await expect(createAdminProposalWith(ms, built, '0xnoteid')).rejects.toThrow('guardian refused');
    expect(storage.items.size).toBe(0);
  });

  it('still creates the proposal when the browser refuses storage', async () => {
    storage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    const ms = { createCustomProposal: vi.fn().mockResolvedValue({ id: 'p1' }) };
    const built = { request: { serialize: () => FIXED_BYTES }, recipe };

    await expect(createAdminProposalWith(ms, built, '0xnoteid')).resolves.toEqual({ id: 'p1' });
    expect(loadRecipe('p1')).toBeNull();
  });
});

describe('deriveAdminCommitment WASM handle cleanup', () => {
  async function loadWithSummary(executeForSummaryAtTip: () => Promise<unknown>) {
    vi.resetModules();
    vi.doMock('@miden-sdk/miden-sdk', () => ({
      AccountId: { fromHex: () => ({}) },
      AccountStorageRequirements: class {},
      ForeignAccount: { public: () => ({}) },
      ForeignAccountArray: class {},
      Note: { deserialize: () => ({}) },
      NoteArray: class {},
      Word: class {
        static fromHex(hex: string) { return { toHex: () => hex }; }
        constructor() {}
      },
    }));
    vi.doMock('@openzeppelin/miden-multisig-client', () => ({
      executeForSummaryAtTip,
      requestBoundBlockNum: () => 42,
      requestSaltHex: () => '0x' + '1'.repeat(64),
    }));
    vi.doMock('@/lib/admin/noteBuilders', () => ({
      initAdminWasm: async () => {},
      buildAdminNoteBytes: () => new Uint8Array([1]),
    }));
    return import('@/lib/admin/adminRequest');
  }

  afterEach(() => {
    vi.doUnmock('@miden-sdk/miden-sdk');
    vi.doUnmock('@openzeppelin/miden-multisig-client');
    vi.doUnmock('@/lib/admin/noteBuilders');
  });

  const fakeClient = {
    sync: async () => {},
    feeAwareTransactionRequestBuilder: async () => ({
      withForeignAccounts() { return this; },
      withOwnOutputNotes() { return this; },
      build() { return {}; },
    }),
  };

  it('frees summary and commitment on success, inner throws, and accepts plain mocks', async () => {
    const summaryFree = vi.fn();
    const commitmentFree = vi.fn();
    const okMod = await loadWithSummary(async () => ({
      toCommitment: () => ({ toHex: () => '0xcommit', free: commitmentFree }),
      free: summaryFree,
    }));
    await expect(okMod.deriveAdminCommitment(fakeClient as never, '0xabc', recipe)).resolves.toBe('0xcommit');
    expect(commitmentFree).toHaveBeenCalledTimes(1);
    expect(summaryFree).toHaveBeenCalledTimes(1);

    const sFree2 = vi.fn();
    const throwCommitMod = await loadWithSummary(async () => ({
      toCommitment: () => { throw new Error('commit failed'); },
      free: sFree2,
    }));
    await expect(throwCommitMod.deriveAdminCommitment(fakeClient as never, '0xabc', recipe)).rejects.toThrow('commit failed');
    expect(sFree2).toHaveBeenCalledTimes(1);

    const sFree3 = vi.fn();
    const cFree3 = vi.fn();
    const throwHexMod = await loadWithSummary(async () => ({
      toCommitment: () => ({ toHex: () => { throw new Error('hex failed'); }, free: cFree3 }),
      free: sFree3,
    }));
    await expect(throwHexMod.deriveAdminCommitment(fakeClient as never, '0xabc', recipe)).rejects.toThrow('hex failed');
    expect(cFree3).toHaveBeenCalledTimes(1);
    expect(sFree3).toHaveBeenCalledTimes(1);

    const plainMod = await loadWithSummary(async () => ({
      toCommitment: () => ({ toHex: () => '0xplain' }),
    }));
    await expect(plainMod.deriveAdminCommitment(fakeClient as never, '0xabc', recipe)).resolves.toBe('0xplain');
  });
});
