import { TransactionSummary } from '@miden-sdk/miden-sdk';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { base64ToBytes } from '@/lib/base64';

const hex = (value: string) => value.trim().replace(/^0x/i, '').toLowerCase();

/**
 * Extracts the output note IDs committed to by a proposal's `txSummary`.
 *
 * Returns:
 * - `[]` when `txSummary` is empty, fails to deserialize, or its commitment does not
 *   equal `proposal.id` (failing closed so no live proposal can bypass output-note checks);
 * - lowercase note ID strings otherwise.
 */
export function extractProposalOutputNoteIds(
  proposal: Pick<Proposal, 'id' | 'txSummary'>,
  deserialize: (bytes: Uint8Array) => TransactionSummary = TransactionSummary.deserialize,
): string[] {
  if (!proposal.txSummary) return [];
  let summary: TransactionSummary | undefined;
  try {
    summary = deserialize(base64ToBytes(proposal.txSummary));
    const commitment = summary.toCommitment();
    try {
      if (hex(commitment.toHex()) !== hex(proposal.id)) return [];
    } finally {
      try { commitment.free(); } catch { /* best-effort WASM cleanup */ }
    }
    const outputNotes = summary.outputNotes();
    try {
      const notes = outputNotes.notes();
      const ids: string[] = [];
      let freedFrom = 0;
      try {
        for (let i = 0; i < notes.length; i += 1) {
          const note = notes[i];
          let noteId: ReturnType<typeof note.id> | undefined;
          try {
            noteId = note.id();
            ids.push(noteId.toString().toLowerCase());
          } finally {
            try { noteId?.free(); } catch { /* ignore detached/already-freed handle */ }
            freedFrom = i + 1;
            try { note.free(); } catch { /* ignore detached/already-freed handle */ }
          }
        }
      } finally {
        for (let i = freedFrom; i < notes.length; i += 1) {
          try { notes[i].free(); } catch { /* ignore detached/already-freed handle */ }
        }
      }
      return ids;
    } finally {
      try { outputNotes.free(); } catch { /* best-effort WASM cleanup */ }
    }
  } catch {
    return [];
  } finally {
    try { summary?.free(); } catch { /* best-effort WASM cleanup */ }
  }
}

/** True iff `proposal.txSummary` commits to `noteIdHex` (case- and `0x`-prefix-insensitive). */
export function proposalCommitsOutputNote(
  proposal: Pick<Proposal, 'id' | 'txSummary'>,
  noteIdHex: string,
  deserialize: (bytes: Uint8Array) => TransactionSummary = TransactionSummary.deserialize,
): boolean {
  const target = hex(noteIdHex);
  return extractProposalOutputNoteIds(proposal, deserialize).some((id) => hex(id) === target);
}
