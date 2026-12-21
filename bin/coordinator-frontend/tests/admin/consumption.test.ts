import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { Note, NoteId } from '@miden-sdk/miden-sdk';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { initSync } from '@/lib/usdcxAdminWasm/usdcx_admin_notes';
import { __setInitializedForTests, buildAdminNoteBytes } from '@/lib/admin/noteBuilders';
import { canRetryExecution, consumptionFromNetworkStatus, deriveStateFromProposal, getNetworkNoteConsumption, markExecutedCustomProposals, noteRejection, resolveAdminNoteId } from '@/lib/admin/consumption';
import type { AdminRecipe } from '@/lib/admin/recipe';

// Wraps the real `buildAdminNoteBytes` in a `vi.fn` (delegating to the actual implementation, so
// every other test here still gets real, deserializable note bytes) purely so calls to it can be
// observed -- this is what makes "never calls the note builder when noteIdHex is present" (and
// its contrasting case below) a genuine assertion instead of an inference from the return value.
// `vi.mock` calls are hoisted above imports by vitest, so the `buildAdminNoteBytes` imported above
// is already this mocked version.
vi.mock('@/lib/admin/noteBuilders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin/noteBuilders')>();
  return { ...actual, buildAdminNoteBytes: vi.fn(actual.buildAdminNoteBytes) };
});

// Same dummy account ids as `tests/admin/noteBuilders.test.ts` (dumped from the Rust crate's own
// `testing` fixtures), so these are proven-valid inputs for `buildAdminNoteBytes`.
const FAUCET = '0x090909080909093109090909090909';
const SENDER = '0x010101000101011101010101010101';

beforeAll(() => {
  initSync({
    module: readFileSync(
      new URL('../../src/lib/usdcxAdminWasm/usdcx_admin_notes_bg.wasm', import.meta.url),
    ),
  });
  __setInitializedForTests();
});

beforeEach(() => {
  // Each test's assertions on `buildAdminNoteBytes` are about calls made within that test only.
  vi.mocked(buildAdminNoteBytes).mockClear();
});

function recipe(overrides: Partial<AdminRecipe> = {}): AdminRecipe {
  return {
    recipeVersion: 1,
    action: 'set_max_supply',
    senderAccountId: SENDER,
    faucetId: FAUCET,
    feeFaucetId: FAUCET,
    networkId: 'devnet',
    actionArgs: { action: 'set_max_supply', maxSupply: '1000000' },
    saltHex: '0x' + '3'.repeat(64),
    boundBlockNum: 1,
    ...overrides,
  };
}

/** Minimal `Proposal`-shaped fixture; only `status` and `signatures.length` matter here. */
function proposal(status: Proposal['status'], signatureCount: number, nonce = 0): Proposal {
  return {
    id: 'p1',
    accountId: '0xabc',
    nonce,
    status,
    txSummary: '',
    signatures: Array.from({ length: signatureCount }, (_, i) => ({
      signerId: `signer-${i}`,
      signature: {},
      timestamp: new Date().toISOString(),
    })),
    metadata: { proposalType: 'custom', description: '', rawProposalType: 'usdcx_v1_x' },
    verification: { status: 'unchecked' },
  } as unknown as Proposal;
}

describe('deriveStateFromProposal', () => {
  it('pending with 0 signatures -> created', () => {
    expect(deriveStateFromProposal(proposal('pending', 0))).toBe('created');
  });

  it('pending with >=1 signature -> collecting', () => {
    expect(deriveStateFromProposal(proposal('pending', 1))).toBe('collecting');
    expect(deriveStateFromProposal(proposal('pending', 2))).toBe('collecting');
  });

  it('ready -> threshold_reached', () => {
    expect(deriveStateFromProposal(proposal('ready', 2))).toBe('threshold_reached');
  });

  it('finalized -> executed', () => {
    expect(deriveStateFromProposal(proposal('finalized', 2))).toBe('executed');
  });

  it('requiredSignatures refines a pending proposal that already met it to threshold_reached', () => {
    expect(deriveStateFromProposal(proposal('pending', 2), 2)).toBe('threshold_reached');
    // Below threshold stays collecting.
    expect(deriveStateFromProposal(proposal('pending', 1), 2)).toBe('collecting');
  });

  it('a pending or ready proposal whose nonce slot the account has passed is outdated', () => {
    // Guardian 0.18.1 labels a proposal with the nonce its transaction reaches; once the account is
    // at or past it, another transaction took that slot and the proposal can never execute.
    expect(deriveStateFromProposal(proposal('ready', 2, 7), undefined, 7n)).toBe('outdated');
    expect(deriveStateFromProposal(proposal('pending', 1, 7), undefined, 9n)).toBe('outdated');
  });

  it('a proposal labelled past the account nonce keeps its lifecycle state', () => {
    expect(deriveStateFromProposal(proposal('ready', 2, 8), undefined, 7n)).toBe('threshold_reached');
    expect(deriveStateFromProposal(proposal('pending', 0, 8), undefined, 7n)).toBe('created');
  });

  it('an executed proposal is never outdated, and an unknown account nonce changes nothing', () => {
    expect(deriveStateFromProposal(proposal('finalized', 2, 7), undefined, 7n)).toBe('executed');
    expect(deriveStateFromProposal(proposal('ready', 2, 7), undefined, null)).toBe('threshold_reached');
  });

  it('never returns applied or awaiting_consumption from the proposal alone', () => {
    for (const status of ['pending', 'ready', 'finalized'] as const) {
      const state = deriveStateFromProposal(proposal(status, 3));
      expect(state).not.toBe('applied');
      expect(state).not.toBe('awaiting_consumption');
    }
  });
});

describe('resolveAdminNoteId', () => {
  it('ignores recipe.noteIdHex and derives the real note id from the recipe', () => {
    const r = recipe({ noteIdHex: '0xdeadbeef' });
    const expected = Note.deserialize(buildAdminNoteBytes(r)).id().toString();
    expect(resolveAdminNoteId(r)).toBe(expected);
    expect(resolveAdminNoteId(r)).not.toBe('0xdeadbeef');
  });

  it('rebuilds the note id from the recipe when noteIdHex is absent', () => {
    const r = recipe();
    const expected = Note.deserialize(buildAdminNoteBytes(r)).id().toString();
    expect(resolveAdminNoteId(r)).toBe(expected);
  });

  it('rebuild is deterministic: same recipe -> same id every time', () => {
    const r = recipe();
    expect(resolveAdminNoteId(r)).toBe(resolveAdminNoteId(r));
  });

  it('never picks a fee-note-polluted output-note array by index, regardless of ordering', () => {
    // Simulates `getOutputNotesFromTxSummary`'s output: the kernel fee note at index 0, the real
    // admin note elsewhere. `resolveAdminNoteId` must never consult such an array -- it must
    // derive the id purely from the recipe -- so the id it returns must match the admin note's
    // real id regardless of where that note sits in (or whether it even appears in) the array.
    const r = recipe();
    const adminNote = Note.deserialize(buildAdminNoteBytes(r));
    const adminNoteId = adminNote.id().toString();

    const feeNote = { id: () => ({ toString: () => '0xFEEFEEFEE' }) };
    const outputNotesFeeFirst = [feeNote, adminNote];
    const outputNotesFeeLast = [adminNote, feeNote];

    // A naive (buggy) implementation reading `outputNotes[0].id().toString()` would return the
    // fee note's id in the "fee first" ordering. The real implementation never looks at either
    // array at all.
    expect(outputNotesFeeFirst[0].id().toString()).toBe('0xFEEFEEFEE');
    expect(outputNotesFeeLast[0].id().toString()).toBe(adminNoteId);

    expect(resolveAdminNoteId(r)).toBe(adminNoteId);
    expect(resolveAdminNoteId(r)).not.toBe('0xFEEFEEFEE');
  });

  it('still calls the note builder when noteIdHex is already present', () => {
    const r = recipe({ noteIdHex: '0xdeadbeef' });
    const id = resolveAdminNoteId(r);
    expect(buildAdminNoteBytes).toHaveBeenCalledTimes(1);
    expect(buildAdminNoteBytes).toHaveBeenCalledWith(r);
    expect(id).toBe(Note.deserialize(vi.mocked(buildAdminNoteBytes).mock.results[0].value).id().toString());
  });

  it('calls the note builder when noteIdHex is absent (contrasting case)', () => {
    const r = recipe();
    const id = resolveAdminNoteId(r);
    expect(buildAdminNoteBytes).toHaveBeenCalledTimes(1);
    expect(buildAdminNoteBytes).toHaveBeenCalledWith(r);
    // And the id it returns is in fact derived from that call's result.
    expect(id).toBe(Note.deserialize(vi.mocked(buildAdminNoteBytes).mock.results[0].value).id().toString());
  });
});

// Guardian never canonicalizes a custom proposal: after it executes, Guardian still lists it as
// `ready`, and the account nonce has moved past it. Without this browser's record of the
// execution it would read as "outdated", and nothing would watch its note at the faucet.
describe('markExecutedCustomProposals', () => {
  const custom = (id: string, status = 'ready') =>
    ({ id, nonce: 6, status, signatures: [], metadata: { proposalType: 'custom', rawProposalType: 'usdcx_v1_x' } }) as unknown as Proposal;
  const entry = (id: string, status: string) => ({ id, status }) as never;

  it('marks a custom proposal this account is recorded to have executed as finalized', () => {
    const [shown] = markExecutedCustomProposals([custom('0xa')], [entry('0xa', 'executed')], 9n);
    expect(shown.status).toBe('finalized');
    expect(deriveStateFromProposal(shown, undefined, 9n)).toBe('executed');
  });

  it('leaves it as Guardian lists it when no execution is recorded, or it was only discarded', () => {
    const list = [custom('0xa'), custom('0xb')];
    const shown = markExecutedCustomProposals(list, [entry('0xb', 'discarded'), entry('0xc', 'executed')]);
    expect(shown.map((p) => p.status)).toEqual(['ready', 'ready']);
    expect(deriveStateFromProposal(shown[0], undefined, 9n)).toBe('outdated');
  });

  it('never touches built-in proposals, which Guardian finalizes itself', () => {
    const p2id = { ...custom('0xa'), metadata: { proposalType: 'p2id' } } as unknown as Proposal;
    expect(markExecutedCustomProposals([p2id], [entry('0xa', 'executed')])[0]).toBe(p2id);
  });

  it('returns the same array when nothing changes, so lists do not re-render', () => {
    const list = [custom('0xa')];
    expect(markExecutedCustomProposals(list, [])).toBe(list);
  });

  it('compares ids whatever their hex spelling', () => {
    expect(markExecutedCustomProposals([custom('0xAB')], [entry('ab', 'executed')], 9n)[0].status).toBe('finalized');
    expect(markExecutedCustomProposals([custom(' 0xAB ')], [entry('ab', 'executed')], 9n)[0].status).toBe('finalized');
  });
});

describe('canRetryExecution', () => {
  it('offers Retry only for a fully signed proposal that has not executed', () => {
    expect(canRetryExecution('threshold_reached')).toBe(true);
  });
  it('never once the proposal executed: its note is then with the faucet, and executing again can only fail', () => {
    for (const state of ['executed', 'awaiting_consumption', 'applied', 'failed', 'outdated', 'collecting', 'created'] as const) {
      expect(canRetryExecution(state), state).toBe(false);
    }
  });
});

// The same admin notes go to the USDCx faucet and to the AggLayer bridge: the wording names the
// contract that actually rejected the note.
describe('how a rejected admin note is worded', () => {
  it('does not name a faucet in the node status mapping', () => {
    expect(consumptionFromNetworkStatus({ status: 'Discarded' })).toEqual({ state: 'failed', detail: undefined });
    expect(consumptionFromNetworkStatus({ status: 'Discarded', lastError: 'boom' })).toEqual({ state: 'failed', detail: 'boom' });
    expect(consumptionFromNetworkStatus({ status: 'NullifierCommitted' })).toEqual({ state: 'applied' });
    expect(consumptionFromNetworkStatus({ status: 'Pending', lastError: 'x' })).toEqual({ state: 'awaiting_consumption', detail: 'x' });
  });
  it('names the bridge for a bridge note and the faucet for a faucet note', () => {
    expect(noteRejection('AggLayer bridge', { state: 'failed', detail: 'boom' })).toEqual({ heading: 'AggLayer bridge rejected the note:', detail: 'boom' });
    expect(noteRejection('USDCx faucet', { state: 'awaiting_consumption', detail: 'x' })).toEqual({ heading: 'USDCx faucet rejected the note:', detail: 'x' });
  });
  it('says the contract discarded the note when the node gave no error', () => {
    expect(noteRejection('AggLayer bridge', { state: 'failed' })).toEqual({ heading: 'AggLayer bridge discarded this note.', detail: null });
  });
  // A check that could not run says nothing about the contract.
  it('says the status could not be checked when the check itself failed', () => {
    expect(noteRejection('AggLayer bridge', { state: 'awaiting_consumption', checkError: 'node down' }))
      .toEqual({ heading: "Could not check this note's status:", detail: 'node down' });
    expect(noteRejection('USDCx faucet', { state: 'executed', checkError: 'bad id' }))
      .toEqual({ heading: "Could not check this note's status:", detail: 'bad id' });
  });
  it('shows nothing for a note not rejected', () => {
    expect(noteRejection('USDCx faucet', { state: 'awaiting_consumption' })).toBeNull();
    expect(noteRejection('USDCx faucet', { state: 'applied' })).toBeNull();
  });
});

describe('getNetworkNoteConsumption timeout', () => {
  it('rejects with a timeout error that does not match /not found/i when getNetworkNoteStatus hangs', async () => {
    const hangingRpc = { getNetworkNoteStatus: () => new Promise<never>(() => {}) };
    const noteIdHex = '0x' + '1'.repeat(64);
    await expect(
      Promise.race([
        getNetworkNoteConsumption(noteIdHex, { timeoutMs: 20, rpc: hangingRpc }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('test guard: call hung')), 200)),
      ]),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return /timed out/i.test(msg) && !/not\s*found/i.test(msg);
    });
  });

  it('frees noteId on normal/not_found/error, frees info on normal return, and frees late info on post-timeout resolve', async () => {
    const noteIdFree = vi.fn();
    const fromHexSpy = vi.spyOn(NoteId, 'fromHex').mockImplementation(() => ({ free: noteIdFree } as unknown as NoteId));
    try {
      const infoFree = vi.fn();
      const ok = await getNetworkNoteConsumption('0x' + '1'.repeat(64), {
        timeoutMs: 100,
        rpc: { getNetworkNoteStatus: () => Promise.resolve({ status: 'NullifierCommitted', free: infoFree } as never) },
      });
      expect(ok).toEqual({ state: 'applied' });
      expect(infoFree).toHaveBeenCalledTimes(1);
      expect(noteIdFree).toHaveBeenCalledTimes(1);

      const nf = await getNetworkNoteConsumption('0x' + '1'.repeat(64), {
        timeoutMs: 100,
        rpc: { getNetworkNoteStatus: () => Promise.reject(new Error('not found')) },
      });
      expect(nf).toBe('not_found');
      expect(noteIdFree).toHaveBeenCalledTimes(2);

      await expect(getNetworkNoteConsumption('0x' + '1'.repeat(64), {
        timeoutMs: 100,
        rpc: { getNetworkNoteStatus: () => Promise.reject(new Error('boom')) },
      })).rejects.toThrow('boom');
      expect(noteIdFree).toHaveBeenCalledTimes(3);

      let resolveLate!: (v: unknown) => void;
      const lateFree = vi.fn();
      await expect(getNetworkNoteConsumption('0x' + '1'.repeat(64), {
        timeoutMs: 20,
        rpc: { getNetworkNoteStatus: () => new Promise((res) => { resolveLate = res; }) as never },
      })).rejects.toThrow(/timed out/i);
      expect(noteIdFree).toHaveBeenCalledTimes(4);
      resolveLate({ status: 'Pending', free: lateFree });
      await new Promise((r) => setTimeout(r, 10));
      expect(lateFree).toHaveBeenCalledTimes(1);

      // Throwing .free() in finally must not mask 'not_found', RPC errors, or resolved status.
      fromHexSpy.mockImplementation(() => ({ free: () => { throw new Error('noteId free boom'); } } as unknown as NoteId));
      await expect(getNetworkNoteConsumption('0x' + '1'.repeat(64), {
        timeoutMs: 100,
        rpc: { getNetworkNoteStatus: () => Promise.reject(new Error('not found')) },
      })).resolves.toBe('not_found');
      await expect(getNetworkNoteConsumption('0x' + '1'.repeat(64), {
        timeoutMs: 100,
        rpc: { getNetworkNoteStatus: () => Promise.reject(new Error('rpc boom')) },
      })).rejects.toThrow('rpc boom');
      await expect(getNetworkNoteConsumption('0x' + '1'.repeat(64), {
        timeoutMs: 100,
        rpc: { getNetworkNoteStatus: () => Promise.resolve({ status: 'NullifierCommitted', free: () => { throw new Error('info free boom'); } } as never) },
      })).resolves.toEqual({ state: 'applied' });
    } finally {
      fromHexSpy.mockRestore();
    }
  });
});
