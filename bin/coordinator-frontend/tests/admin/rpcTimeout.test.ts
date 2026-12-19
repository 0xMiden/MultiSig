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
    id: () => ({ toString: () => id, free: vi.fn() }),
    nullifier: () => ({ toHex: () => '0x' + 'b'.repeat(64), free: vi.fn() }),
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

  it('frees each entry and proof exactly once when checks.free() runs before a pre-timeout resolution', async () => {
    const notesDef = deferred<Array<{ inclusionProof: NoteInclusionProof | undefined; free: () => void }>>();
    const free = vi.fn();
    const entryFree = vi.fn();
    const proofFree = vi.fn();
    const extraEntryFree = vi.fn();
    const extraProofFree = vi.fn();
    const createClient = vi.fn(() => ({
      getNotesById: () => notesDef.promise,
      getNullifierCommitHeight: () => Promise.resolve(undefined),
      free,
    }));

    const checks = noteChainChecks('https://rpc.example', { timeoutMs: 500, createClient: createClient as never });
    const pending = checks.fetchProofById({} as NoteId);
    checks.free();
    expect(free).not.toHaveBeenCalled();

    notesDef.resolve([
      { inclusionProof: { free: proofFree } as unknown as NoteInclusionProof, free: entryFree },
      { inclusionProof: { free: extraProofFree } as unknown as NoteInclusionProof, free: extraEntryFree },
    ]);
    await expect(pending).resolves.toBeUndefined();
    expect(entryFree).toHaveBeenCalledTimes(1);
    expect(proofFree).toHaveBeenCalledTimes(1);
    expect(extraEntryFree).toHaveBeenCalledTimes(1);
    expect(extraProofFree).toHaveBeenCalledTimes(1);
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('frees late-resolved entries after timeout even while checks is still open, and releases client even if free throws', async () => {
    const notesDef = deferred<Array<{ inclusionProof: NoteInclusionProof | undefined; free: () => void }>>();
    const free = vi.fn();
    const proofFree = vi.fn(() => { throw new Error('proof free boom'); });
    const entryFree = vi.fn();
    const entry2ProofFree = vi.fn();
    const entry2Free = vi.fn();
    const createClient = vi.fn(() => ({
      getNotesById: () => notesDef.promise,
      getNullifierCommitHeight: () => Promise.resolve(undefined),
      free,
    }));

    const checks = noteChainChecks('https://rpc.example', { timeoutMs: 20, createClient: createClient as never });
    await expect(checks.fetchProofById({} as NoteId)).rejects.toThrow(/timed out/i);

    // Still open (free() has NOT been called yet).
    notesDef.resolve([
      { inclusionProof: { free: proofFree } as unknown as NoteInclusionProof, free: entryFree },
      { inclusionProof: { free: entry2ProofFree } as unknown as NoteInclusionProof, free: entry2Free },
    ]);
    await new Promise((r) => setTimeout(r, 10));
    expect(proofFree).toHaveBeenCalledTimes(1);
    expect(entryFree).toHaveBeenCalledTimes(1);
    expect(entry2ProofFree).toHaveBeenCalledTimes(1);
    expect(entry2Free).toHaveBeenCalledTimes(1);

    checks.free();
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('frees extra entries and proofs on normal noteChainChecks resolution while returning only the first proof', async () => {
    const proof0 = { free: vi.fn() } as unknown as NoteInclusionProof;
    const entry0Free = vi.fn();
    const proof1Free = vi.fn();
    const entry1Free = vi.fn();
    const free = vi.fn();
    const createClient = vi.fn(() => ({
      getNotesById: () => Promise.resolve([
        { inclusionProof: proof0, free: entry0Free },
        { inclusionProof: { free: proof1Free }, free: entry1Free },
      ]),
      getNullifierCommitHeight: () => Promise.resolve(undefined),
      free,
    }));
    const checks = noteChainChecks('https://rpc.example', { timeoutMs: 500, createClient: createClient as never });
    await expect(checks.fetchProofById({} as NoteId)).resolves.toBe(proof0);
    expect((proof0 as unknown as { free: ReturnType<typeof vi.fn> }).free).not.toHaveBeenCalled();
    expect(entry0Free).toHaveBeenCalledTimes(1);
    expect(proof1Free).toHaveBeenCalledTimes(1);
    expect(entry1Free).toHaveBeenCalledTimes(1);
    checks.free();
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('frees NoteId, NoteLocation, and nullifier handles in noteChainChecks on resolved and rejected paths', async () => {
    const locFrees: ReturnType<typeof vi.fn>[] = [];
    const proof = {
      location: () => {
        const lf = vi.fn();
        locFrees.push(lf);
        return { blockNum: () => 99, free: lf };
      },
      free: vi.fn(),
    } as unknown as NoteInclusionProof;
    let rejectNext = false;
    const createClient = vi.fn(() => ({
      getNotesById: () => rejectNext ? Promise.reject(new Error('rpc fail')) : Promise.resolve([{ inclusionProof: proof, free: vi.fn() }]),
      getNullifierCommitHeight: () => Promise.resolve(undefined),
      free: vi.fn(),
    }));
    const checks = noteChainChecks('https://rpc.example', { timeoutMs: 500, createClient: createClient as never });
    const idFrees: ReturnType<typeof vi.fn>[] = [];
    const nullFrees: ReturnType<typeof vi.fn>[] = [];
    const makeNote = (throwToString = false) => ({
      id: () => {
        const f = vi.fn();
        idFrees.push(f);
        return {
          toString: () => {
            if (throwToString) throw new Error('toString fail');
            return '0xnote1';
          },
          free: f,
        };
      },
      nullifier: () => {
        const f = vi.fn();
        nullFrees.push(f);
        return { toHex: () => '0x' + 'b'.repeat(64), free: f };
      },
    }) as unknown as Note;

    await expect(checks.committedAt(makeNote())).resolves.toBe(99);
    await expect(checks.fetchProof(makeNote())).resolves.toBe(proof);
    await expect(checks.fetchProof(makeNote())).resolves.toBe(proof);
    expect(idFrees).toHaveLength(3);
    expect(locFrees).toHaveLength(1);
    for (const f of locFrees) expect(f).toHaveBeenCalledTimes(1);

    rejectNext = true;
    await expect(checks.committedAt(makeNote())).rejects.toThrow('rpc fail');
    await expect(checks.fetchProof(makeNote())).rejects.toThrow('rpc fail');
    await expect(checks.fetchProof(makeNote(true))).rejects.toThrow('toString fail');
    await expect(checks.isConsumed(makeNote(), 1)).resolves.toBe(false);
    expect(idFrees).toHaveLength(6);
    expect(nullFrees).toHaveLength(1);
    expect(nullFrees[0]).toHaveBeenCalledTimes(1);
    for (const f of idFrees) expect(f).toHaveBeenCalledTimes(1);
    checks.free();
  });

  it('frees FetchedNote entries and intermediate handles in fetchNoteKind on normal return, error, and late timeout resolution', async () => {
    const f1 = vi.fn();
    const f2 = vi.fn();
    const inputNoteFree = vi.fn();
    const noteFree = vi.fn();
    const scriptFree = vi.fn();
    const rootFree = vi.fn();
    const kinds = new Map([['0xabc', 'mint']]);
    const okClient = {
      getNotesById: () => Promise.resolve([
        {
          asInputNote: () => ({
            note: () => ({
              script: () => ({
                root: () => ({ toHex: () => '0xabc', free: rootFree }),
                free: scriptFree,
              }),
              free: noteFree,
            }),
            free: inputNoteFree,
          }),
          free: f1,
        },
        { asInputNote: () => undefined, free: f2 },
      ]),
    };
    await expect(fetchNoteKind(okClient as never, {} as NoteId, kinds, 500)).resolves.toBe('mint');
    expect(f1).toHaveBeenCalledTimes(1);
    expect(f2).toHaveBeenCalledTimes(1);
    expect(inputNoteFree).toHaveBeenCalledTimes(1);
    expect(noteFree).toHaveBeenCalledTimes(1);
    expect(scriptFree).toHaveBeenCalledTimes(1);
    expect(rootFree).toHaveBeenCalledTimes(1);

    const innerInputFree = vi.fn();
    const innerNoteFree = vi.fn();
    const innerScriptFree = vi.fn();
    const innerRootFree = vi.fn();
    const innerErrFree = vi.fn();
    const innerErrClient = {
      getNotesById: () => Promise.resolve([
        {
          asInputNote: () => ({
            note: () => ({
              script: () => ({
                root: () => ({ toHex: () => { throw new Error('bad root'); }, free: innerRootFree }),
                free: innerScriptFree,
              }),
              free: innerNoteFree,
            }),
            free: innerInputFree,
          }),
          free: innerErrFree,
        },
      ]),
    };
    await expect(fetchNoteKind(innerErrClient as never, {} as NoteId, kinds, 500)).rejects.toThrow('bad root');
    expect(innerErrFree).toHaveBeenCalledTimes(1);
    expect(innerInputFree).toHaveBeenCalledTimes(1);
    expect(innerNoteFree).toHaveBeenCalledTimes(1);
    expect(innerScriptFree).toHaveBeenCalledTimes(1);
    expect(innerRootFree).toHaveBeenCalledTimes(1);

    const fErr = vi.fn();
    const errClient = {
      getNotesById: () => Promise.resolve([
        { asInputNote: () => { throw new Error('bad note'); }, free: fErr },
      ]),
    };
    await expect(fetchNoteKind(errClient as never, {} as NoteId, kinds, 500)).rejects.toThrow('bad note');
    expect(fErr).toHaveBeenCalledTimes(1);

    const lateDef = deferred<Array<{ asInputNote: () => undefined; free: () => void }>>();
    const fLate = vi.fn();
    await expect(fetchNoteKind({ getNotesById: () => lateDef.promise } as never, {} as NoteId, kinds, 20)).rejects.toThrow(/timed out/i);
    lateDef.resolve([{ asInputNote: () => undefined, free: fLate }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(fLate).toHaveBeenCalledTimes(1);
  });

  it('frees BlockHeader in fetchBlockTimestamp on normal return and late timeout resolution', async () => {
    const hFree = vi.fn();
    const okClient = { getBlockHeaderByNumber: () => Promise.resolve({ timestamp: () => 123, free: hFree }) };
    await expect(fetchBlockTimestamp(okClient as never, 10, 500)).resolves.toBe(123);
    expect(hFree).toHaveBeenCalledTimes(1);

    const lateDef = deferred<{ timestamp: () => number; free: () => void }>();
    const lateFree = vi.fn();
    await expect(fetchBlockTimestamp({ getBlockHeaderByNumber: () => lateDef.promise } as never, 10, 20)).rejects.toThrow(/timed out/i);
    lateDef.resolve({ timestamp: () => 456, free: lateFree });
    await new Promise((r) => setTimeout(r, 10));
    expect(lateFree).toHaveBeenCalledTimes(1);
  });

  it('catches errors thrown by late WASM cleanup in withTimeout and maybeFreeClient without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const lateDef = deferred<{ timestamp: () => number; free: () => void }>();
      const lateFree = vi.fn(() => { throw new Error('late header free boom'); });
      await expect(
        fetchBlockTimestamp({ getBlockHeaderByNumber: () => lateDef.promise } as never, 10, 20),
      ).rejects.toThrow(/timed out/i);
      lateDef.resolve({ timestamp: () => 456, free: lateFree });
      await new Promise((r) => setTimeout(r, 20));
      expect(lateFree).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);

      const free = vi.fn(() => { throw new Error('client free boom'); });
      const checks = noteChainChecks('https://rpc.example', {
        timeoutMs: 500,
        createClient: (() => ({
          getNotesById: () => Promise.resolve([]),
          getNullifierCommitHeight: () => Promise.resolve(undefined),
          free,
        })) as never,
      });
      await checks.fetchProofById({} as NoteId);
      expect(() => checks.free()).not.toThrow();
      expect(free).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('isolates throwing proof.free() in noteChainChecks.free() and committedAt(), clearing proofs and releasing the client', async () => {
    const proofAFree = vi.fn(() => { throw new Error('proof A boom'); });
    const proofBFree = vi.fn();
    const replacedProofFree = vi.fn(() => { throw new Error('replaced proof boom'); });
    const freedProofFree = vi.fn(() => { throw new Error('freed proof boom'); });
    const clientFree = vi.fn();
    let call = 0;
    const checks = noteChainChecks('https://rpc.example', {
      timeoutMs: 500,
      createClient: (() => ({
        getNotesById: () => {
          call += 1;
          const proof =
            call === 1
              ? { location: () => ({ blockNum: () => 1 }), free: proofAFree }
              : call === 2
                ? { location: () => ({ blockNum: () => 2 }), free: replacedProofFree }
                : { location: () => ({ blockNum: () => 3 }), free: proofBFree };
          return Promise.resolve([{ inclusionProof: proof, free: vi.fn() }]);
        },
        getNullifierCommitHeight: () => Promise.resolve(undefined),
        free: clientFree,
      })) as never,
    });

    await expect(checks.committedAt(fakeNote('0x' + '1'.repeat(64)))).resolves.toBe(1);
    await expect(checks.committedAt(fakeNote('0x' + '1'.repeat(64)))).resolves.toBe(2);
    expect(proofAFree).toHaveBeenCalledTimes(1);
    await expect(checks.committedAt(fakeNote('0x' + '2'.repeat(64)))).resolves.toBe(3);

    // Throwing cached proof.free() must not skip later proofs, proofs.clear(), or client.free().
    expect(() => checks.free()).not.toThrow();
    expect(replacedProofFree).toHaveBeenCalledTimes(1);
    expect(proofBFree).toHaveBeenCalledTimes(1);
    expect(clientFree).toHaveBeenCalledTimes(1);

    // Calling free() a second time must not re-invoke freed proofs (proves proofs.clear()).
    expect(() => checks.free()).not.toThrow();
    expect(replacedProofFree).toHaveBeenCalledTimes(1);
    expect(proofBFree).toHaveBeenCalledTimes(1);

    // committedAt() resuming after free() runs between fetchProofById resolving and committedAt
    // continuing survives a throwing proof.free() and returns undefined.
    const lateDef = deferred<Array<{ inclusionProof: NoteInclusionProof; free: () => void }>>();
    const checks2 = noteChainChecks('https://rpc.example', {
      timeoutMs: 500,
      createClient: (() => ({
        getNotesById: () => lateDef.promise,
        getNullifierCommitHeight: () => Promise.resolve(undefined),
        free: vi.fn(),
      })) as never,
    });
    const pending = checks2.committedAt(fakeNote('0x' + '3'.repeat(64)));
    lateDef.resolve([{ inclusionProof: { location: () => ({ blockNum: () => 9 }), free: freedProofFree } as unknown as NoteInclusionProof, free: vi.fn() }]);
    void Promise.resolve().then(() => checks2.free());
    await expect(pending).resolves.toBeUndefined();
    expect(freedProofFree).toHaveBeenCalledTimes(1);
  });

  it('catches errors thrown directly by onLateResolve without unhandledRejection and still runs deferred client.free()', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const notesDef = deferred<Array<{ inclusionProof: NoteInclusionProof; free: () => void }>>();
      const clientFree = vi.fn();
      const checks = noteChainChecks('https://rpc.example', {
        timeoutMs: 20,
        createClient: (() => ({
          getNotesById: () => notesDef.promise,
          getNullifierCommitHeight: () => Promise.resolve(undefined),
          free: clientFree,
        })) as never,
      });
      await expect(checks.fetchProofById({} as NoteId)).rejects.toThrow(/timed out/i);
      checks.free();
      expect(clientFree).not.toHaveBeenCalled();

      // Make freeEntries itself throw (not an inner entry.free) to exercise runTracked's outer catch.
      notesDef.resolve({
        forEach: () => { throw new Error('freeEntries boom'); },
      } as unknown as Array<{ inclusionProof: NoteInclusionProof; free: () => void }>);
      await new Promise((r) => setTimeout(r, 15));
      expect(unhandled).toEqual([]);
      expect(clientFree).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
