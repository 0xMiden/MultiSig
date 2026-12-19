import { describe, expect, it, vi } from 'vitest';
import type { Note, NoteId, NoteInclusionProof } from '@miden-sdk/miden-sdk';
import { fetchBlockTimestamp, fetchNoteKind } from '@/hooks/useOnChainHistory';
import { noteChainChecks } from '@/lib/multisigApi';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeNote(id = '0x' + 'a'.repeat(64)): Note {
  return {
    id: () => ({ toString: () => id }),
    nullifier: () => ({ toHex: () => '0x' + 'b'.repeat(64) }),
  } as unknown as Note;
}

describe('direct RpcClient timeouts', () => {
  it('bounds getBlockHeaderByNumber in fetchBlockTimestamp', async () => {
    const client = { getBlockHeaderByNumber: () => new Promise<never>(() => {}) };
    await expect(
      Promise.race([
        fetchBlockTimestamp(client, 10, 20),
        new Promise((_, reject) => setTimeout(() => reject(new Error('test guard: call hung')), 200)),
      ]),
    ).rejects.toThrow(/timed out/i);
  });

  it('bounds getNotesById in fetchNoteKind', async () => {
    const client = { getNotesById: () => new Promise<never>(() => {}) };
    const kinds = new Map<string, string>();
    await expect(
      Promise.race([
        fetchNoteKind(client, {} as NoteId, kinds, 20),
        new Promise((_, reject) => setTimeout(() => reject(new Error('test guard: call hung')), 200)),
      ]),
    ).rejects.toThrow(/timed out/i);
  });

  it('bounds noteChainChecks calls, defers client.free until late settlement, frees late proof, and rejects post-free calls', async () => {
    const notesDef = deferred<Array<{ inclusionProof: NoteInclusionProof | undefined; free: () => void }>>();
    const nullDef = deferred<number | undefined>();
    const free = vi.fn();
    const entryFree = vi.fn();
    const proofFree = vi.fn();
    const createClient = vi.fn(() => ({
      getNotesById: () => notesDef.promise,
      getNullifierCommitHeight: () => nullDef.promise,
      free,
    }));

    const checks = noteChainChecks('https://rpc.example', { timeoutMs: 20, createClient: createClient as never });

    await expect(checks.committedAt(fakeNote())).rejects.toThrow(/timed out/i);
    await expect(checks.isConsumed(fakeNote(), 1)).rejects.toThrow(/timed out/i);

    checks.free();
    expect(free).not.toHaveBeenCalled();

    // Post-free calls reject immediately without constructing a new client.
    await expect(checks.fetchProof(fakeNote())).rejects.toThrow(/freed|closed/i);
    await expect(checks.fetchProofById({} as NoteId)).rejects.toThrow(/freed|closed/i);
    await expect(checks.isConsumed(fakeNote(), 1)).rejects.toThrow(/freed|closed/i);
    expect(createClient).toHaveBeenCalledTimes(1);

    // Late resolution frees proof & entry; late rejection is swallowed cleanly and triggers deferred client.free().
    const fakeProof = { location: () => ({ blockNum: () => 5 }), free: proofFree } as unknown as NoteInclusionProof;
    notesDef.resolve([{ inclusionProof: fakeProof, free: entryFree }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(free).not.toHaveBeenCalled();
    expect(entryFree).toHaveBeenCalledTimes(1);
    expect(proofFree).toHaveBeenCalledTimes(1);

    nullDef.reject(new Error('late failure'));
    await new Promise((r) => setTimeout(r, 10));
    expect(free).toHaveBeenCalledTimes(1);
  });
});
