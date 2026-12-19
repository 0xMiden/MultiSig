import { TransactionSummary } from '@miden-sdk/miden-sdk';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { base64ToBytes } from '@/lib/base64';

const hex = (value: string) => value.trim().replace(/^0x/i, '').toLowerCase();

/**
 * Extracts the output note IDs committed to by a proposal's `txSummary`.
 *
 * Returns:
 * - `undefined` when `txSummary` is empty (legacy entry or test fixture without a summary);
 * - `[]` when `txSummary` is non-empty but fails to deserialize or its commitment does not
 *   equal `proposal.id` (proving the summary cannot back any claimed admin note);
 * - lowercase note ID strings otherwise.
 */
export function extractProposalOutputNoteIds(
  proposal: Pick<Proposal, 'id' | 'txSummary'>,
  deserialize: (bytes: Uint8Array) => TransactionSummary = TransactionSummary.deserialize,
): string[] | undefined {
  if (!proposal.txSummary) return undefined;
  let summary: TransactionSummary | undefined;
  try {
    summary = deserialize(base64ToBytes(proposal.txSummary));
    const commitment = summary.toCommitment();
    try {
      if (hex(commitment.toHex()) !== hex(proposal.id)) return [];
    } finally {
      commitment.free();
    }
    const outputNotes = summary.outputNotes();
    try {
      const notes = outputNotes.notes();
      const ids: string[] = [];
      for (const note of notes) {
        const noteId = note.id();
        try {
          ids.push(noteId.toString().toLowerCase());
        } finally {
          noteId.free();
          note.free();
        }
      }
      return ids;
    } finally {
      outputNotes.free();
    }
  } catch {
    return [];
  } finally {
    summary?.free();
  }
}
