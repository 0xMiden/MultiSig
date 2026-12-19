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
