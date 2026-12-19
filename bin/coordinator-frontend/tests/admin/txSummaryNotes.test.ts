import { describe, expect, it, vi } from 'vitest';
import { extractProposalOutputNoteIds } from '@/lib/admin/txSummaryNotes';

describe('extractProposalOutputNoteIds', () => {
  it('returns undefined for empty txSummary (legacy/unpopulated entries)', () => {
    expect(extractProposalOutputNoteIds({ id: '0xabc', txSummary: '' })).toBeUndefined();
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
});
