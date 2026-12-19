import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { extractProposalOutputNoteIds, proposalCommitsOutputNote } from '@/lib/admin/txSummaryNotes';

describe('extractProposalOutputNoteIds', () => {
  it('returns [] for empty txSummary so live proposals without a summary fail closed', () => {
    expect(extractProposalOutputNoteIds({ id: '0xabc', txSummary: '' })).toEqual([]);
  });

  it('returns [] for corrupt base64/bytes so non-empty invalid summaries never match a claimed note', () => {
    expect(extractProposalOutputNoteIds({ id: '0xabc', txSummary: '!!!not-valid-base64!!!' })).toEqual([]);
  });

  it('returns [] on commitment mismatch and lowercase note IDs on match, freeing all WASM handles', () => {
    const noteIdFree = vi.fn();
    const noteFree = vi.fn();
    const outputNotesFree = vi.fn();
    const commitmentFree = vi.fn();
    const summaryFree = vi.fn();

    const makeSummary = (commitmentHex: string) => ({
      toCommitment: () => ({ toHex: () => commitmentHex, free: commitmentFree }),
      outputNotes: () => ({
        notes: () => [
          { id: () => ({ toString: () => '0xABCD', free: noteIdFree }), free: noteFree },
        ],
        free: outputNotesFree,
      }),
      free: summaryFree,
    });

    const mismatch = extractProposalOutputNoteIds(
      { id: '0x1111', txSummary: 'AAAA' },
      () => makeSummary('0x2222') as never,
    );
    expect(mismatch).toEqual([]);
    expect(commitmentFree).toHaveBeenCalledTimes(1);
    expect(summaryFree).toHaveBeenCalledTimes(1);

    const matched = extractProposalOutputNoteIds(
      { id: 'ABCD', txSummary: 'AAAA' },
      () => makeSummary('0xabcd') as never,
    );
    expect(matched).toEqual(['0xabcd']);
    expect(noteIdFree).toHaveBeenCalledTimes(1);
    expect(noteFree).toHaveBeenCalledTimes(1);
    expect(outputNotesFree).toHaveBeenCalledTimes(1);
    expect(summaryFree).toHaveBeenCalledTimes(2);
  });

  it('proposalCommitsOutputNote checks normalized membership and rejects empty or mismatched summaries', () => {
    const makeSummary = (commitmentHex: string, noteIds: string[]) => ({
      toCommitment: () => ({ toHex: () => commitmentHex, free: vi.fn() }),
      outputNotes: () => ({
        notes: () => noteIds.map((id) => ({ id: () => ({ toString: () => id, free: vi.fn() }), free: vi.fn() })),
        free: vi.fn(),
      }),
      free: vi.fn(),
    });
    expect(proposalCommitsOutputNote({ id: '0xabc', txSummary: '' }, '0x01')).toBe(false);
    expect(proposalCommitsOutputNote({ id: '0xabc', txSummary: 'AAAA' }, '0x02', () => makeSummary('0xabc', ['0x01']) as never)).toBe(false);
    expect(proposalCommitsOutputNote({ id: '0xabc', txSummary: 'AAAA' }, '01', () => makeSummary('0xabc', ['0x01']) as never)).toBe(true);
    expect(proposalCommitsOutputNote({ id: '0xabc', txSummary: 'AAAA' }, '0x01', () => makeSummary('0xdef', ['0x01']) as never)).toBe(false);
  });

  it('frees remaining WASM Note handles when note.id(), noteId.free(), or note.free() throws', () => {
    const makeNote = (opts: { id?: () => { toString: () => string; free: () => void }; free?: () => void }) => ({
      id: opts.id ?? (() => ({ toString: () => '0x01', free: vi.fn() })),
      free: opts.free ?? vi.fn(),
    });
    const run = (notes: ReturnType<typeof makeNote>[]) =>
      extractProposalOutputNoteIds(
        { id: '0xabc', txSummary: 'AAAA' },
        () => ({
          toCommitment: () => ({ toHex: () => '0xabc', free: vi.fn() }),
          outputNotes: () => ({ notes: () => notes, free: vi.fn() }),
          free: vi.fn(),
        }) as never,
      );

    const n0IdThrow = vi.fn();
    const n1IdThrow = vi.fn();
    expect(run([
      makeNote({ id: () => { throw new Error('id failed'); }, free: n0IdThrow }),
      makeNote({ free: n1IdThrow }),
    ])).toEqual([]);
    expect(n0IdThrow).toHaveBeenCalledTimes(1);
    expect(n1IdThrow).toHaveBeenCalledTimes(1);

    const n0IdFreeThrow = vi.fn();
    const n1IdFreeThrow = vi.fn();
    expect(run([
      makeNote({ id: () => ({ toString: () => '0xAA', free: () => { throw new Error('noteId free failed'); } }), free: n0IdFreeThrow }),
      makeNote({ id: () => ({ toString: () => '0xBB', free: vi.fn() }), free: n1IdFreeThrow }),
    ])).toEqual(['0xaa', '0xbb']);
    expect(n0IdFreeThrow).toHaveBeenCalledTimes(1);
    expect(n1IdFreeThrow).toHaveBeenCalledTimes(1);

    const n0FreeThrow = vi.fn(() => { throw new Error('note0 free failed'); });
    const n1AfterFreeThrow = vi.fn();
    expect(run([
      makeNote({ id: () => ({ toString: () => '0xCC', free: vi.fn() }), free: n0FreeThrow }),
      makeNote({ id: () => ({ toString: () => '0xDD', free: vi.fn() }), free: n1AfterFreeThrow }),
    ])).toEqual(['0xcc', '0xdd']);
    expect(n0FreeThrow).toHaveBeenCalledTimes(1);
    expect(n1AfterFreeThrow).toHaveBeenCalledTimes(1);

    const summaryFree = vi.fn(() => { throw new Error('summary free failed'); });
    const outputNotesFree = vi.fn(() => { throw new Error('outputNotes free failed'); });
    const commitmentFree = vi.fn(() => { throw new Error('commitment free failed'); });
    expect(extractProposalOutputNoteIds(
      { id: '0xabc', txSummary: 'AAAA' },
      () => ({
        toCommitment: () => ({ toHex: () => '0xabc', free: commitmentFree }),
        outputNotes: () => ({ notes: () => [makeNote({})], free: outputNotesFree }),
        free: summaryFree,
      }) as never,
    )).toEqual(['0x01']);
    expect(commitmentFree).toHaveBeenCalledTimes(1);
    expect(outputNotesFree).toHaveBeenCalledTimes(1);
    expect(summaryFree).toHaveBeenCalledTimes(1);
  });

  it('AdminProposalList and useAdminNoteConsumption gate polling on binding status and committed note id', () => {
    const rowSource = readFileSync(new URL('../../src/app/dashboard/admin/components/AdminProposalList.tsx', import.meta.url), 'utf8');
    const hookSource = readFileSync(new URL('../../src/hooks/useAdminNoteConsumption.ts', import.meta.url), 'utf8');
    expect(rowSource).toContain("const consumptionRecipe = binding?.status === 'mismatch' || binding?.status === 'unreadable' ? null : recipe;");
    expect(rowSource).toMatch(/useAdminNoteConsumption\(proposal,\s*consumptionRecipe,\s*binding\?\.status\)/);
    expect(hookSource).toMatch(/await initAdminWasm\(\);\s*if \(cancelled\) return;/);
    expect(hookSource).toMatch(/if \(!proposalCommitsOutputNote\(proposal, noteIdHex\)\) \{[\s\S]{0,200}return;\s*\}/);
    expect(hookSource).toContain("bindingStatus === 'mismatch' || bindingStatus === 'unreadable'");
    expect(hookSource).toContain('[baseState, recipe, midenClient, proposal.id, proposal.txSummary, bindingStatus]');
  });
});
