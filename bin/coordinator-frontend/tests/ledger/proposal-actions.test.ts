import { describe, expect, it } from 'vitest';
import { canExecute, createOperationLock, getProposalActionState, proposalButtonBusy, proposalsToVerify } from '../../src/lib/proposalActions';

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

describe('a proposal this client has just created (multisig client 0.21 leaves it unchecked: it built it, and verifies it before signing or executing)', () => {
  const unchecked = (status: string, signatures: unknown[] = []) =>
    ({ ...(proposal(6) as object), status, signatures, verification: { status: 'unchecked' } }) as never;

  it('can be signed straight away, with no verification step in between', () => {
    expect(getProposalActionState(unchecked('pending'), config, SIGNER, 0, 5n)).toMatchObject({ action: 'sign', disabled: false });
  });

  it('can be executed straight away once it has its signatures', () => {
    expect(getProposalActionState(unchecked('ready', [{ signerId: SIGNER }, { signerId: '0x2' }]), config, SIGNER, 0, 5n))
      .toMatchObject({ action: 'execute', actionLabel: 'Execute', disabled: false });
  });

  it('is still refused once verification has failed', () => {
    const failed = { ...(proposal(6) as object), status: 'ready', verification: { status: 'failed', retryable: false, message: 'x' } } as never;
    expect(getProposalActionState(failed, config, SIGNER, 0, 5n).action).toBe('recreate');
    expect(canExecute(failed)).toBe(false);
    expect(canExecute(unchecked('ready'))).toBe(true);
    expect(canExecute(unchecked('pending'))).toBe(false);
  });

  it('is not synced just to verify it: only a retryable failure is retried automatically', () => {
    const failedRetryable = { ...(proposal(6) as object), id: '0xr', verification: { status: 'failed', retryable: true, message: 'x' } } as never;
    const failedForGood = { ...(proposal(6) as object), id: '0xf', verification: { status: 'failed', retryable: false, message: 'x' } } as never;
    const all = [unchecked('pending'), failedRetryable, failedForGood, proposal(6)];
    expect(proposalsToVerify(all, new Set()).map((p) => p.id)).toEqual(['0xr']);
    expect(proposalsToVerify(all, new Set(['0xr']))).toEqual([]);
  });
});

describe('signing is one operation at a time (Ledger, WASM and Guardian calls must not overlap)', () => {
  it('refuses a second sign while one runs, on the same or another proposal', () => {
    const lock = createOperationLock();
    expect(lock.tryAcquire('0xa')).toBe(true);
    expect(lock.tryAcquire('0xb')).toBe(false);
    expect(lock.tryAcquire('0xa')).toBe(false);
    expect(lock.holder).toBe('0xa');
  });
  it('is released only by the operation that holds it', () => {
    const lock = createOperationLock();
    lock.tryAcquire('0xa');
    lock.release('0xb');
    expect(lock.holder).toBe('0xa');
    lock.release('0xa');
    expect(lock.holder).toBeNull();
    expect(lock.tryAcquire('0xb')).toBe(true);
  });

  const idle = { signingProposal: null, executingProposal: null, releasingCandidate: false, accountOperationBusy: false, retrySyncing: false };
  it('disables every proposal\'s button while any proposal signs, labelling only the one signing', () => {
    const ops = { ...idle, signingProposal: '0xa', accountOperationBusy: true };
    expect(proposalButtonBusy('0xa', ops)).toEqual({ signing: true, executing: false, busy: true });
    expect(proposalButtonBusy('0xb', ops)).toEqual({ signing: false, executing: false, busy: true });
  });
  it('disables every button during any other account operation', () => {
    expect(proposalButtonBusy('0xb', { ...idle, accountOperationBusy: true }).busy).toBe(true);
    expect(proposalButtonBusy('0xb', { ...idle, executingProposal: '0xa' }).busy).toBe(true);
  });
  it('leaves buttons enabled when nothing runs', () => {
    expect(proposalButtonBusy('0xa', idle)).toEqual({ signing: false, executing: false, busy: false });
    expect(proposalButtonBusy('0xa', { ...idle, retrySyncing: true }).busy).toBe(true);
  });
});
