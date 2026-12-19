import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll } from 'vitest';
import { initSync, note_id_from_header, account_target_tag } from '@/lib/usdcxAdminWasm/usdcx_admin_notes';
import { __setInitializedForTests } from '@/lib/admin/noteBuilders';
import {
  accountIdHexFromParts,
  accountIdPartsFromHex,
  decodeTransactionRecord,
  type WireTransactionRecord,
} from '@/lib/history/decode';
import {
  classifyNote,
  noteContract,
  noteRoleLabel,
  NOTE_ROLE_LABEL,
  historySyncKey,
  matchProposals,
  matchesStillPending,
  pendingProposalsExecutedOnChain,
  sortNewestFirst,
  type KnownProposal,
  type ProposalMatch,
} from '@/lib/history/annotate';
import type { ProposalHistoryEntry } from '@/lib/proposalHistory';
import { codec, parseGrpcWebFrames } from '@/lib/history/nodeRpc';
import { indexKnownProposals } from '@/hooks/useOnChainHistory';
import { encodeRecipeLabel, type AdminRecipe } from '@/lib/admin/recipe';
import { buildAdminNoteBytes } from '@/lib/admin/noteBuilders';
import { Note } from '@miden-sdk/miden-sdk';
import { miden } from '@/lib/history/proto/miden_node';

// A real `SyncTransactions` response for the testnet admin multisig, captured with the node's
// own encoding (protobufjs `toObject` with longs as strings), so the decoder is exercised on
// genuine wire data, including inclusion proofs for committed notes and an erased note per tx.
const MULTISIG = '0x93a6e276fa374b417db5b93f716e0d';
const FAUCET = '0x4cbdcaffe75f0a317482224dae6436';
const fixture = JSON.parse(readFileSync(new URL('../fixtures/syncTransactions.testnet.json', import.meta.url), 'utf8'));

let records: WireTransactionRecord[];

beforeAll(() => {
  initSync({
    module: readFileSync(new URL('../../src/lib/usdcxAdminWasm/usdcx_admin_notes_bg.wasm', import.meta.url)),
  });
  __setInitializedForTests();
  // Round-trip through the real encoder so the test sees exactly what the browser decodes.
  const Res = miden.node.v1.SyncTransactionsResponse;
  const decoded = codec.decodeSyncTransactionsResponse(Res.encode(Res.fromObject(fixture)).finish());
  records = decoded.transactions as WireTransactionRecord[];
});

describe('account id <-> wire parts', () => {
  it('round-trips the multisig id through prefix/suffix', () => {
    const parts = accountIdPartsFromHex(MULTISIG);
    expect(parts).toEqual({ prefix: '10639440170341321537', suffix: '9058349907662736640' });
    expect(accountIdHexFromParts(parts.prefix, parts.suffix)).toBe(MULTISIG);
  });

  it('rejects a malformed id', () => {
    expect(() => accountIdPartsFromHex('0x1234')).toThrow();
  });
});

describe('decodeTransactionRecord on real testnet data', () => {
  it('decodes every record with the multisig as the account and a 32-byte tx id', () => {
    expect(records.length).toBe(10);
    for (const r of records) {
      const tx = decodeTransactionRecord(r, note_id_from_header);
      expect(tx.accountIdHex).toBe(MULTISIG);
      expect(tx.txIdHex).toMatch(/^0x[0-9a-f]{64}$/);
      expect(tx.blockNum).toBeGreaterThan(0);
    }
  });

  it('derives output note ids that match the node inclusion proofs, and flags the erased one', () => {
    const last = decodeTransactionRecord(records[records.length - 1], note_id_from_header);
    expect(last.blockNum).toBe(51088);
    const committed = last.outputNotes.filter((n) => n.committed).map((n) => n.noteIdHex);
    expect(committed.sort()).toEqual(
      ['0x2e98ec6cd6a1618520197cdebd953cfada10189eea5b908034963124f9de03b3', '0x91e09102d8666e07efc461b652b4b23ec4f0b49951ff9948c0273ee6bbd25c3a'].sort(),
    );
    const erased = last.outputNotes.filter((n) => !n.committed);
    expect(erased).toHaveLength(1);
    expect(erased[0].noteIdHex).toBe('0x35c2db77f9ea8f816704aa938e8f0c4c1f46df523765858334bdf84574461a56');
  });

  it('resolves consumed public input notes to their ids', () => {
    const first = decodeTransactionRecord(records[0], note_id_from_header);
    expect(first.inputNotes).toHaveLength(1);
    expect(first.inputNotes[0].noteIdHex).toMatch(/^0x[0-9a-f]{64}$/);
    expect(first.inputNotes[0].nullifierHex).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('classifyNote', () => {
  it('tells the admin note from its fee sponsorship by the faucet tag and attachments', () => {
    const tags = { faucetTag: account_target_tag(FAUCET), bridgeTag: null, feeFaucetTag: null };
    const last = decodeTransactionRecord(records[records.length - 1], note_id_from_header);
    const roles = last.outputNotes.map((n) => classifyNote(n, tags)).sort();
    expect(roles).toEqual(['admin', 'fee_sponsorship', 'other']);
    const admin = last.outputNotes.find((n) => classifyNote(n, tags) === 'admin')!;
    expect(admin.committed).toBe(true);
    expect(admin.attachmentSchemes.every((s) => s === 0)).toBe(true);
  });

  it('is "other" for everything when no faucet is configured', () => {
    const last = decodeTransactionRecord(records[records.length - 1], note_id_from_header);
    for (const n of last.outputNotes) expect(classifyNote(n, { faucetTag: null, bridgeTag: null, feeFaucetTag: null })).toBe('other');
  });
});

describe('classifyNote (bridge)', () => {
  it('classifies notes to the bridge as admin notes too', () => {
    const tags = { faucetTag: account_target_tag(FAUCET), bridgeTag: null, feeFaucetTag: null };
    const last = decodeTransactionRecord(records[records.length - 1], note_id_from_header);
    const admin = last.outputNotes.find((n) => classifyNote(n, tags) === 'admin')!;
    // Pretend the faucet were the bridge: the same tag under `bridgeTag` classifies identically.
    expect(classifyNote(admin, { faucetTag: null, bridgeTag: account_target_tag(FAUCET), feeFaucetTag: null })).toBe('admin');
    expect(classifyNote(admin, { faucetTag: null, bridgeTag: null, feeFaucetTag: null })).toBe('other');
  });

  it('labels the admin note with the contract it is addressed to', () => {
    const last = decodeTransactionRecord(records[records.length - 1], note_id_from_header);
    const tag = account_target_tag(FAUCET);
    const admin = last.outputNotes.find((n) => classifyNote(n, { faucetTag: tag, bridgeTag: null, feeFaucetTag: null }) === 'admin')!;
    const asFaucet = noteContract(admin, { faucetTag: tag, bridgeTag: null, feeFaucetTag: null });
    const asBridge = noteContract(admin, { faucetTag: null, bridgeTag: tag, feeFaucetTag: null });
    expect(asFaucet).toBe('usdcx');
    expect(asBridge).toBe('agglayer');
    expect(noteContract(admin, { faucetTag: null, bridgeTag: null, feeFaucetTag: null })).toBeNull();
    expect(noteRoleLabel('admin', asFaucet)).toBe('Admin note to the USDCx faucet');
    expect(noteRoleLabel('admin', asBridge)).toBe('Admin note to the AggLayer bridge');
    expect(NOTE_ROLE_LABEL.admin).toBe('Admin note to the USDCx faucet');
    expect(noteRoleLabel('fee_payment', null)).toBe('Fee payment');
  });
});

describe('matchProposals / pendingProposalsExecutedOnChain', () => {
  it('ties a transaction to the local proposal whose admin note it carries, including erased notes', () => {
    const txs = sortNewestFirst(records.map((r) => decodeTransactionRecord(r, note_id_from_header)));
    const admin = txs[0].outputNotes[0];
    const erased = txs[0].outputNotes.find((n) => !n.committed)!;
    const known = new Map<string, KnownProposal>([
      [admin.noteIdHex, { proposalId: 'p-set-attester', description: 'Set attester', status: 'pending' }],
      [erased.noteIdHex, { proposalId: 'p-erased', description: 'Erased', status: 'executed' }],
      ['0xnope', { proposalId: 'p-none', description: 'Never on chain', status: 'pending' }],
    ]);

    const matches = matchProposals(txs, known);
    expect(matches.get(txs[0].txIdHex)?.map((m) => m.proposalId).sort()).toEqual(['p-erased', 'p-set-attester']);

    const executed = pendingProposalsExecutedOnChain(txs, known);
    expect(executed.map((m) => m.proposalId)).toEqual(['p-set-attester']);
    expect(executed[0].txIdHex).toBe(txs[0].txIdHex);
    expect(executed[0].blockNum).toBe(51088);

    // Mixed-case / 0x-prefixed proposal IDs matching different notes deduplicate to one entry.
    const dupKnown = new Map([
      [txs[0].outputNotes[0].noteIdHex, { proposalId: '0xAb', description: 'a', status: 'pending' as const }],
      [txs[0].outputNotes[1]?.noteIdHex ?? txs[0].outputNotes[0].noteIdHex, { proposalId: 'ab', description: 'b', status: 'pending' as const }],
    ]);
    expect(pendingProposalsExecutedOnChain(txs, dupKnown)).toHaveLength(1);
  });

  it('sorts newest first', () => {
    const txs = sortNewestFirst(records.map((r) => decodeTransactionRecord(r, note_id_from_header)));
    for (let i = 1; i < txs.length; i++) expect(txs[i - 1].blockNum).toBeGreaterThanOrEqual(txs[i].blockNum);
  });

  it('rejects matches violating boundBlockNum, empty/missing txOutputNoteIds, or future nonce', () => {
    const txs = sortNewestFirst(records.map((r) => decodeTransactionRecord(r, note_id_from_header)));
    const tx = txs[0];
    const admin = tx.outputNotes[0];
    const base = { proposalId: 'p1', description: 'd', status: 'pending' as const };

    expect(matchProposals([tx], new Map([[admin.noteIdHex, { ...base, boundBlockNum: tx.blockNum + 1 }]])).size).toBe(0);
    expect(matchProposals([tx], new Map([[admin.noteIdHex, { ...base, txOutputNoteIds: [] }]])).size).toBe(0);
    expect(matchProposals([tx], new Map([[admin.noteIdHex, { ...base, txOutputNoteIds: [admin.noteIdHex, '0xmissing'] }]])).size).toBe(0);
    expect(matchProposals([tx], new Map([[admin.noteIdHex, { ...base, nonce: 10 }]]), { accountNonce: 9n }).size).toBe(0);
    expect(matchProposals([tx], new Map([[admin.noteIdHex, { ...base, nonce: 9, boundBlockNum: tx.blockNum, txOutputNoteIds: [admin.noteIdHex] }]]), { accountNonce: 9n }).get(tx.txIdHex)?.map((m) => m.proposalId)).toEqual(['p1']);
    // Non-empty list containing only a different note from the same tx must not match.
    const otherNote = tx.outputNotes.find((n) => n.noteIdHex !== admin.noteIdHex) ?? { noteIdHex: '0x' + 'f'.repeat(64) };
    expect(matchProposals([tx], new Map([[admin.noteIdHex, { ...base, txOutputNoteIds: [otherNote.noteIdHex] }]])).size).toBe(0);
    // Uppercase, unprefixed, and whitespace-padded txOutputNoteIds and known key still match.
    const unprefixedUpper = ` ${admin.noteIdHex.replace(/^0x/i, '').toUpperCase()} `;
    expect(matchProposals([tx], new Map([[admin.noteIdHex.toUpperCase(), { ...base, txOutputNoteIds: [admin.noteIdHex.toUpperCase()] }]])).get(tx.txIdHex)?.map((m) => m.proposalId)).toEqual(['p1']);
    expect(matchProposals([tx], new Map([[unprefixedUpper, { ...base, txOutputNoteIds: [unprefixedUpper] }]])).get(tx.txIdHex)?.map((m) => m.proposalId)).toEqual(['p1']);
  });
});

describe('indexKnownProposals copycat defenses', () => {
  const recipe: AdminRecipe = {
    recipeVersion: 1,
    action: 'pause',
    senderAccountId: '0x010101000101011101010101010101',
    faucetId: '0x090909080909093109090909090909',
    feeFaucetId: '0x010101000101011101010101010102',
    networkId: 'testnet',
    actionArgs: { action: 'pause' },
    saltHex: '0x' + '1'.repeat(64),
    boundBlockNum: 42,
  };
  const label = encodeRecipeLabel(recipe);
  const entry = (over: Partial<ProposalHistoryEntry> = {}): ProposalHistoryEntry => ({
    id: 'p-copycat',
    proposalType: 'custom',
    rawProposalType: label,
    description: 'Pause',
    requiredSignatures: 2,
    signatureCount: 1,
    status: 'pending',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });

  it('rejects copycat txOutputNoteIds, foreign senderAccountId, and mismatch/unreadable labelBindings', () => {
    const noteId = Note.deserialize(buildAdminNoteBytes(recipe)).id().toString().toLowerCase();
    // Legacy entries lacking txOutputNoteIds must fail closed so copied/forged labels cannot match unlisted notes.
    expect(indexKnownProposals([entry()]).size).toBe(0);
    expect(indexKnownProposals([entry({ txOutputNoteIds: ['0x' + '9'.repeat(64)] })]).size).toBe(0);
    expect(indexKnownProposals([entry({ txOutputNoteIds: [] })]).size).toBe(0);
    expect(indexKnownProposals([entry({ txOutputNoteIds: [noteId] })], { accountIdHex: '0x020202000202021102020202020202' }).size).toBe(0);
    expect(indexKnownProposals([entry({ txOutputNoteIds: [noteId] })], { labelBindings: { 'p-copycat': { status: 'mismatch' } } }).size).toBe(0);
    expect(indexKnownProposals([entry({ txOutputNoteIds: [noteId] })], { labelBindings: { 'p-copycat': { status: 'unreadable' } } }).size).toBe(0);
    // Normalized hex key lookup catches mismatched case / 0x prefix in labelBindings.
    expect(indexKnownProposals([entry({ id: '0xabc1', txOutputNoteIds: [noteId] })], { labelBindings: { 'ABC1': { status: 'mismatch' } } }).size).toBe(0);
    expect(indexKnownProposals([entry({ id: '0xabc1', txOutputNoteIds: [noteId] })], { labelBindings: { '0XABC1': { status: 'unreadable' } } }).size).toBe(0);

    const ok = indexKnownProposals(
      [entry({ nonce: 5, boundBlockNum: 42, txOutputNoteIds: [noteId] })],
      { accountIdHex: recipe.senderAccountId.toUpperCase().replace('0X', ''), labelBindings: { 'p-copycat': { status: 'verified' } } },
    );
    expect(ok.get(noteId)).toMatchObject({ proposalId: 'p-copycat', nonce: 5, boundBlockNum: 42, txOutputNoteIds: [noteId] });
  });
});

describe('history sync key and live proposal status', () => {
  const entry = (over: Partial<ProposalHistoryEntry>): ProposalHistoryEntry => ({
    id: 'p1',
    proposalType: 'custom',
    rawProposalType: 'usdcx_v1_abc',
    description: 'Pause',
    requiredSignatures: 2,
    signatureCount: 1,
    status: 'pending',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });
  const match = (proposalId: string, over: Partial<ProposalMatch> = {}): ProposalMatch => ({
    proposalId,
    description: 'd',
    status: 'pending',
    noteIdHex: `0xnote-${proposalId}`,
    txIdHex: `0xtx-${proposalId}`,
    blockNum: 7,
    ...over,
  });

  it('does not change when a proposal is marked executed, signed or re-described', () => {
    const before = historySyncKey([entry({}), entry({ id: 'p2', rawProposalType: 'agg_v1_x' })]);
    const after = historySyncKey([
      entry({ status: 'executed', txId: '0xtx', updatedAt: 99, signatureCount: 2 }),
      entry({ id: 'p2', rawProposalType: 'agg_v1_x', status: 'discarded', description: 'other' }),
    ]);
    expect(after).toBe(before);
  });

  it('changes when a proposal appears, disappears or carries a different recipe label', () => {
    const base = historySyncKey([entry({})]);
    expect(historySyncKey([entry({}), entry({ id: 'p2' })])).not.toBe(base);
    expect(historySyncKey([])).not.toBe(base);
    expect(historySyncKey([entry({ rawProposalType: 'usdcx_v1_other' })])).not.toBe(base);
  });

  it('reports only on-chain proposals the history still records as pending, each once (hex-normalized)', () => {
    const txs = [{ proposals: [match('0xAb'), match('p2')] }, { proposals: [match('ab', { txIdHex: '0xlater' }), match('p3')] }];
    const entries = [entry({ id: ' ab ' }), entry({ id: 'p2', status: 'executed' }), entry({ id: 'p3', status: 'discarded' })];
    expect(matchesStillPending(txs, entries).map((m) => [m.proposalId, m.txIdHex])).toEqual([['0xAb', '0xtx-0xAb']]);
  });

  it('stops reporting a proposal as soon as the history records it executed, without a refetch', () => {
    // The matches were captured when p1 was still pending (their own `status` says so); the live
    // history entry is what decides.
    const txs = [{ proposals: [match('p1', { status: 'pending' })] }];
    expect(matchesStillPending(txs, [entry({ id: 'p1', status: 'pending' })])).toHaveLength(1);
    expect(matchesStillPending(txs, [entry({ id: 'p1', status: 'executed' })])).toEqual([]);
    // A proposal this browser no longer has an entry for is not reported either.
    expect(matchesStillPending(txs, [])).toEqual([]);
  });
});

describe('parseGrpcWebFrames', () => {
  const frame = (flag: number, payload: Uint8Array) => {
    const f = new Uint8Array(5 + payload.length);
    f[0] = flag;
    new DataView(f.buffer).setUint32(1, payload.length);
    f.set(payload, 5);
    return f;
  };
  const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  };

  it('returns the message frames and accepts an OK trailer', () => {
    const body = concat(frame(0, new Uint8Array([1, 2, 3])), frame(0x80, new TextEncoder().encode('grpc-status: 0\r\n')));
    const msgs = parseGrpcWebFrames(body);
    expect(msgs).toHaveLength(1);
    expect(Array.from(msgs[0])).toEqual([1, 2, 3]);
  });

  it('rejects a body that ends after its message without a trailer: the node never said the call succeeded', () => {
    expect(() => parseGrpcWebFrames(frame(0, new Uint8Array([1, 2, 3])))).toThrow(/no grpc-status trailer/i);
    expect(() => parseGrpcWebFrames(new Uint8Array())).toThrow(/no grpc-status trailer/i);
  });

  it('rejects a trailer without a grpc-status', () => {
    const body = concat(frame(0, new Uint8Array([1])), frame(0x80, new TextEncoder().encode('grpc-message: hi\r\n')));
    expect(() => parseGrpcWebFrames(body)).toThrow(/no grpc-status trailer/i);
  });

  it('accepts a body without a trailer when the response headers carried grpc-status 0', () => {
    expect(parseGrpcWebFrames(frame(0, new Uint8Array([1, 2])), { headerStatusOk: true })).toHaveLength(1);
  });

  it('reports an error trailer whose message is not valid percent-encoding as sent', () => {
    const body = frame(0x80, new TextEncoder().encode('grpc-status: 3\r\ngrpc-message: bad %E0%A4%A\r\n'));
    expect(() => parseGrpcWebFrames(body)).toThrow('node returned grpc-status 3: bad %E0%A4%A');
  });

  it('rejects a body cut off inside a frame header', () => {
    const body = concat(frame(0, new Uint8Array([1, 2, 3])), new Uint8Array([0x80, 0, 0]));
    expect(() => parseGrpcWebFrames(body)).toThrow(/truncated/i);
  });

  it('rejects a body cut off inside a frame payload instead of returning the partial message', () => {
    const whole = frame(0, new Uint8Array([1, 2, 3, 4, 5, 6]));
    expect(() => parseGrpcWebFrames(whole.subarray(0, whole.length - 2))).toThrow(/truncated/i);
  });

  it('rejects a response whose error trailer was cut off, rather than reading it as success', () => {
    const trailer = frame(0x80, new TextEncoder().encode('grpc-status: 3\r\ngrpc-message: nope\r\n'));
    const body = concat(frame(0, new Uint8Array([1])), trailer.subarray(0, trailer.length - 4));
    expect(() => parseGrpcWebFrames(body)).toThrow(/truncated/i);
  });

  it('throws with the node message on a non-OK trailer', () => {
    const body = frame(0x80, new TextEncoder().encode('grpc-status: 3\r\ngrpc-message: block_to%20beyond%20tip\r\n'));
    expect(() => parseGrpcWebFrames(body)).toThrow(/grpc-status 3: block_to beyond tip/);
  });
});

describe('useOnChainHistory per-note NoteId parsing isolation', () => {
  it('keeps NoteId.fromHex inside the per-note try/catch, checks stale() before consumption RPC, and guards free() in finally', () => {
    const src = readFileSync(new URL('../../src/hooks/useOnChainHistory.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/let noteId: NoteId \| undefined;\s*try \{\s*noteId = NoteId\.fromHex\(note\.noteIdHex\);\s*kind = await fetchNoteKind\(client, noteId, kinds\);\s*\} catch \{[\s\S]{0,140}\} finally \{\s*try \{\s*noteId\?\.free\(\);\s*\} catch \{/);
    expect(src).toMatch(/noteId\?\.free\(\);[\s\S]{0,160}if \(stale\(\)\) return;\s*let consumption:/);
    expect(src).toMatch(/\} finally \{\s*try \{ header\.free\(\); \} catch \{/);
    expect(src).toMatch(/\} finally \{\s*try \{ noteId\.free\(\); \} catch \{/);
    expect(src).toMatch(/\} finally \{\s*try \{ note\.free\(\); \} catch \{/);
  });
});
