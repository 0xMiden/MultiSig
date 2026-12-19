import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { encodeRecipeLabel, type AdminRecipe } from '@/lib/admin/recipe';
import { shownDescription } from '@/lib/admin/labelBinding';
import { acceptExecutedMatches, adminRowAction, executedMatchesToRecord, markExecutedCustomProposals, observedProposalsFor } from '@/lib/admin/consumption';
import { describeProposal } from '@/lib/proposalHistory';
import { buildActivity } from '@/lib/history/summary';
import { claimNoteIds, feeFaucetForTags } from '@/lib/history/annotate';
import { openProposals } from '@/lib/proposalActions';

const recipe: AdminRecipe = {
  recipeVersion: 1, action: 'pause', senderAccountId: '0xms', faucetId: '0xfff', feeFaucetId: '0xfee',
  networkId: 'testnet', actionArgs: { action: 'pause' }, saltHex: '0x' + '1'.repeat(64), boundBlockNum: 1,
};
const custom = (id: string, over: object = {}) =>
  ({ id, nonce: 6, status: 'pending', signatures: [], metadata: { proposalType: 'custom', rawProposalType: encodeRecipeLabel(recipe), requiredSignatures: 1 }, ...over }) as unknown as Proposal;

describe('a custom proposal\'s title outside the checked lists', () => {
  it('is generic until its description was checked against its transaction', () => {
    expect(describeProposal(custom('0xa'))).toBe('Admin proposal (not checked)');
    expect(describeProposal(custom('0xa'), { labelVerified: true })).toBe('Pause USDCx');
  });

  it('is generic in the activity lists unless the label was verified', () => {
    const activity = buildActivity({ txs: [], proposals: [custom('0xa'), custom('0xb')], dismissed: new Set(), entries: [], verified: new Set([' 0XB ']) });
    expect(activity.proposals.map((p) => p.title)).toEqual(['Admin proposal (not checked)', 'Pause USDCx']);
  });
});

describe('shownDescription when the check could not run', () => {
  it('shows no proposer-written fields, only that the check did not run', () => {
    expect(shownDescription({ status: 'unverifiable', message: 'x' }, true)).toEqual({ show: false, tone: 'warn', note: 'x Signing checks again.' });
  });
});

describe('acceptExecutedMatches (a note seen on chain marks a proposal executed only if it can no longer run)', () => {
  const match = (proposalId: string) => ({ proposalId, description: 'd', status: 'pending' as const, noteIdHex: '0xn', txIdHex: '0xt', blockNum: 1 });

  it('accepts a match whose proposal is no longer listed or whose nonce slot is taken', () => {
    expect(acceptExecutedMatches([match('0xgone'), match('0xa')], [custom('0xa', { nonce: 5 })], 5n).map((m) => m.proposalId)).toEqual(['0xgone', '0xa']);
  });

  it('refuses a match for a proposal that is still live: a copied label must not finalize it', () => {
    expect(acceptExecutedMatches([match('0xa')], [custom('0xa', { nonce: 6 })], 5n)).toEqual([]);
  });

  it('accepts nothing for a listed proposal while the account nonce is unknown', () => {
    expect(acceptExecutedMatches([match('0xa')], [custom('0xa', { nonce: 1 })], null)).toEqual([]);
  });

  // While an account loads, Guardian's proposals are not in yet: an unlisted proposal is then
  // unlisted only because nothing was fetched, and a copied label would mark it executed.
  it('accepts nothing at all while the account nonce is unknown, listed or not', () => {
    expect(acceptExecutedMatches([match('0xgone')], [], null)).toEqual([]);
  });

  it('rejects an unlisted match with future nonce, mismatched/unreadable label, or block before boundBlockNum', () => {
    const future = { ...match('0xgone'), nonce: 6 };
    expect(acceptExecutedMatches([future], [], 5n)).toEqual([]);
    const ok = { ...match('0xgone'), nonce: 5, boundBlockNum: 10, blockNum: 10 };
    expect(acceptExecutedMatches([ok], [], 5n).map((m) => m.proposalId)).toEqual(['0xgone']);
    expect(acceptExecutedMatches([{ ...ok, blockNum: 9 }], [], 5n)).toEqual([]);
    expect(acceptExecutedMatches([{ ...ok, blockNum: undefined }], [], 5n)).toEqual([]);
    expect(acceptExecutedMatches([ok], [], 5n, { 'xgone': { status: 'mismatch' } })).toEqual(acceptExecutedMatches([ok], [], 5n));
    expect(acceptExecutedMatches([ok], [], 5n, { '0XGONE': { status: 'mismatch' } })).toEqual([]);
    expect(acceptExecutedMatches([ok], [], 5n, { 'gone': { status: 'unreadable' } })).toEqual([]);
    expect(acceptExecutedMatches([ok], [], 5n, { '0xgone': { status: 'mismatch' } })).toEqual([]);
    expect(acceptExecutedMatches([ok], [], 5n, { '0xgone': { status: 'unreadable' } })).toEqual([]);
  });
});

describe('the Guardian view the history is judged against belongs to the loaded account', () => {
  const match = (proposalId: string) => ({ proposalId, description: 'd', status: 'pending' as const, noteIdHex: '0xn', txIdHex: '0xt', blockNum: 1 });
  const view = (over: object = {}) => ({ loadedAccountId: '0xAcc', proposalsAccountId: '0xacc', proposals: [custom('0xa', { nonce: 5 })], accountNonce: 5n as bigint | null, ...over });

  it('records on-chain matches once the loaded account\'s proposals and nonce are in', () => {
    expect(executedMatchesToRecord([match('0xgone'), match('0xa')], view()).map((m) => m.proposalId)).toEqual(['0xgone', '0xa']);
  });
  it('records nothing while the proposals shown are another account\'s or not fetched yet', () => {
    expect(executedMatchesToRecord([match('0xgone')], view({ proposalsAccountId: '0xother' }))).toEqual([]);
    expect(executedMatchesToRecord([match('0xgone')], view({ proposalsAccountId: null, proposals: [] }))).toEqual([]);
  });
  it('records nothing while the account nonce is unknown', () => {
    expect(executedMatchesToRecord([match('0xgone')], view({ accountNonce: null }))).toEqual([]);
  });
  it('records nothing with no account loaded', () => {
    expect(executedMatchesToRecord([match('0xgone')], view({ loadedAccountId: null }))).toEqual([]);
  });

  it('observes only proposals fetched for the loaded account', () => {
    const proposals = [custom('0xa')];
    expect(observedProposalsFor('0xacc', '0xACC', proposals)).toBe(proposals);
    expect(observedProposalsFor('0xacc', '0xother', proposals)).toEqual([]);
    expect(observedProposalsFor('0xacc', null, proposals)).toEqual([]);
  });
});

describe('markExecutedCustomProposals with the account nonce', () => {
  it('does not finalize a recorded-executed proposal that is still live at a future nonce', () => {
    const live = custom('0xa', { status: 'ready', nonce: 9 });
    expect(markExecutedCustomProposals([live], [{ id: '0xa', status: 'executed' }], 5n)[0].status).toBe('ready');
    expect(markExecutedCustomProposals([live], [{ id: '0xa', status: 'executed' }], 9n)[0].status).toBe('finalized');
  });
});

describe('claimNoteIds (which proposal an on-chain admin note belongs to)', () => {
  const entry = (id: string, status: 'pending' | 'executed' | 'discarded') => ({ id, status, description: id });

  it('names each note by the one entry that builds it', () => {
    const index = claimNoteIds([[entry('0xa', 'executed'), '0xn1'], [entry('0xb', 'pending'), '0xn2']]);
    expect(index.get('0xn1')?.proposalId).toBe('0xa');
    expect(index.get('0xn2')?.proposalId).toBe('0xb');
  });

  it('keeps an executed entry\'s note when a pending entry builds the same note', () => {
    for (const order of [['0xold', '0xcopy'], ['0xcopy', '0xold']]) {
      const entries = order.map((id) => [entry(id, id === '0xold' ? 'executed' : 'pending'), '0xn'] as const);
      expect(claimNoteIds(entries).get('0xn')?.proposalId).toBe('0xold');
    }
  });

  it('names no proposal when two pending entries build the same note', () => {
    expect(claimNoteIds([[entry('0xa', 'pending'), '0xn'], [entry('0xb', 'pending'), '0xn']]).has('0xn')).toBe(false);
  });

  // The history is fed newest first, so copies usually come before the executed original.
  it('keeps an executed entry\'s note behind two newer pending copies', () => {
    const index = claimNoteIds([[entry('0xc1', 'pending'), '0xn'], [entry('0xc2', 'pending'), '0xn'], [entry('0xold', 'executed'), '0xn']]);
    expect(index.get('0xn')?.proposalId).toBe('0xold');
  });

  it('never lets a discarded entry take a note from an executed or a pending one', () => {
    for (const other of ['executed', 'pending'] as const) {
      const index = claimNoteIds([[entry('0xdisc', 'discarded'), '0xn'], [entry('0xold', other), '0xn']]);
      expect(index.get('0xn')?.proposalId, other).toBe('0xold');
    }
  });

  it('names no proposal for a note only a discarded entry builds', () => {
    expect(claimNoteIds([[entry('0xdisc', 'discarded'), '0xn']]).has('0xn')).toBe(false);
  });

  it('counts the same pending entry listed twice as one claim', () => {
    expect(claimNoteIds([[entry('0xa', 'pending'), '0xn'], [entry('0xa', 'pending'), '0xn']]).get('0xn')?.proposalId).toBe('0xa');
  });
});

describe('feeFaucetForTags', () => {
  it('uses the chain\'s fee faucet from the client, the configured one only as a fallback', () => {
    expect(feeFaucetForTags('0xclient', '')).toBe('0xclient');
    expect(feeFaucetForTags(null, '0xconfig')).toBe('0xconfig');
    expect(feeFaucetForTags('0xclient', '0xconfig')).toBe('0xclient');
    expect(feeFaucetForTags(null, '')).toBe('');
  });
});

describe('adminRowAction (what a row offers besides Retry)', () => {
  it('offers Discard before execution, which asks Guardian to release the account', () => {
    for (const state of ['created', 'collecting', 'threshold_reached', 'outdated'] as const) expect(adminRowAction(state), state).toBe('discard');
  });
  it('offers only Hide once executed: nothing to release, and the record stays executed', () => {
    for (const state of ['executed', 'awaiting_consumption', 'failed'] as const) expect(adminRowAction(state), state).toBe('hide');
  });
  it('offers nothing once applied', () => {
    expect(adminRowAction('applied')).toBe('none');
  });
});

describe('openProposals (what lists and background work consider)', () => {
  it('leaves out finished proposals and the ones this browser discarded', () => {
    const list = [custom('0xa'), custom('0xb', { status: 'ready' }), custom('0xc', { status: 'finalized' }), custom('0xd')];
    expect(openProposals(list, new Set(['0xd'])).map((p) => p.id)).toEqual(['0xa', '0xb']);
  });
});

describe('executedMatchesToRecord live txSummary guard', () => {
  it('fails closed on missing noteIdHex/txNoteIds, empty/unreadable summary, or partial multi-note match, and accepts full match', () => {
    const live = [
      custom('0xcopied', { nonce: 6, txSummary: 'summary-other' }),
      custom('0xunreadable', { nonce: 6, txSummary: 'summary-bad' }),
      custom('0xempty', { nonce: 6, txSummary: 'summary-empty' }),
      custom('0xpartial', { nonce: 6, txSummary: 'summary-two' }),
      custom('0xreal', { nonce: 6, txSummary: 'summary-real' }),
    ];
    const matches = [
      { proposalId: '0xcopied', noteIdHex: '0xAbCd', txNoteIds: ['0xAbCd'], nonce: 6 },
      { proposalId: '0xunreadable', noteIdHex: '0xAbCd', txNoteIds: ['0xAbCd'], nonce: 6 },
      { proposalId: '0xempty', noteIdHex: '0xAbCd', txNoteIds: ['0xAbCd'], nonce: 6 },
      { proposalId: '0xpartial', noteIdHex: '0xAbCd', txNoteIds: ['0xAbCd'], nonce: 6 },
      { proposalId: '0xreal', txNoteIds: ['0xAbCd'], nonce: 6 },
      { proposalId: '0xreal', noteIdHex: '0xAbCd', nonce: 6 },
      { proposalId: '0xreal', noteIdHex: '0xAbCd', txNoteIds: [' 0xABCD ', '0x9999'], nonce: 6 },
    ];
    const extract = (p: Proposal) => {
      if (p.txSummary === 'summary-other') return ['0x9999'];
      if (p.txSummary === 'summary-bad') return undefined;
      if (p.txSummary === 'summary-empty') return [];
      if (p.txSummary === 'summary-two') return ['0xabcd', '0xdef0'];
      return [' 0xabcd '];
    };
    const recorded = executedMatchesToRecord(
      matches,
      { loadedAccountId: '0xms', proposalsAccountId: '0xms', proposals: live, accountNonce: 6n },
      extract,
    );
    expect(recorded).toEqual([{ proposalId: '0xreal', noteIdHex: '0xAbCd', txNoteIds: [' 0xABCD ', '0x9999'], nonce: 6 }]);
    const ctx = readFileSync(new URL('../../src/contexts/MultisigContext.tsx', import.meta.url), 'utf8');
    expect(ctx).toContain('executedMatchesToRecord(executedOnChain, view, extractProposalOutputNoteIds)');
  });
});
