import { describe, expect, it } from 'vitest';
import { getProposalActionState, proposalsToVerify } from '../../src/lib/proposalActions';

const SIGNER = `0x${'1'.repeat(64)}`;
const config = { threshold: 2, signerCommitments: [SIGNER], procedureThresholds: [] } as never;
const proposal = (nonce: number) => ({
  id: '0xp',
  nonce,
  status: 'pending',
  signatures: [],
  metadata: { proposalType: 'p2id', requiredSignatures: 2 },
  verification: { status: 'verified' },
}) as never;

describe('outdated proposals (Guardian 0.18.1 labels each with the account nonce it reaches)', () => {
  it('asks for signatures while the proposal is built on the current state', () => {
    expect(getProposalActionState(proposal(6), config, SIGNER, 0, 5n).action).toBe('sign');
  });

  it('offers to create it again once another transaction took its slot, instead of collecting signatures', () => {
    for (const accountNonce of [6n, 7n]) {
      const state = getProposalActionState(proposal(6), config, SIGNER, 0, accountNonce);
      expect(state).toMatchObject({ action: 'recreate', actionLabel: 'Create again', statusLabel: 'Outdated: another transaction was executed first' });
    }
  });

  it('never marks a proposal while the account nonce is unknown, nor an older timestamp-labelled one', () => {
    expect(getProposalActionState(proposal(6), config, SIGNER, 0, null).action).toBe('sign');
    expect(getProposalActionState(proposal(1_760_000_000_000), config, SIGNER, 0, 9n).action).toBe('sign');
  });
});

describe('a proposal this client has just created (multisig client 0.21 leaves it unchecked until a sync)', () => {
  const unchecked = { ...(proposal(6) as object), verification: { status: 'unchecked' } } as never;

  it('offers to verify it instead of a dead "Checking…" button', () => {
    expect(getProposalActionState(unchecked, config, SIGNER, 0, 5n)).toMatchObject({
      action: 'retry', actionLabel: 'Verify', statusLabel: 'Not verified yet', disabled: false,
    });
  });

  it('is picked up for one automatic verification, like a retryable failure', () => {
    const failedRetryable = { ...(proposal(6) as object), id: '0xr', verification: { status: 'failed', retryable: true, message: 'x' } } as never;
    const failedForGood = { ...(proposal(6) as object), id: '0xf', verification: { status: 'failed', retryable: false, message: 'x' } } as never;
    const finalized = { ...(proposal(6) as object), id: '0xd', status: 'finalized', verification: { status: 'unchecked' } } as never;
    const all = [unchecked, failedRetryable, failedForGood, proposal(6), finalized];
    expect(proposalsToVerify(all, new Set()).map((p) => p.id)).toEqual(['0xp', '0xr']);
    expect(proposalsToVerify(all, new Set(['0xp'])).map((p) => p.id)).toEqual(['0xr']);
  });
});
