import { describe, expect, it } from 'vitest';
import { canExecute, createOperationLock, createSubmitGuard, getProposalActionState, liveProposals, singleSignerReceivePending, proposalButtonBusy, proposalsToVerify, waitUntilLockFree } from '../../src/lib/proposalActions';
import { shouldRunStartupGuardianConnect } from '../../src/lib/clientStartup';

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
  it('resolves waitUntilFree immediately when free and wakes all waiters only when the holder releases', async () => {
    const lock = createOperationLock();
    await expect(lock.waitUntilFree()).resolves.toBeUndefined();

    expect(lock.tryAcquire('connect-wallet')).toBe(true);
    let woken = 0;
    const w1 = lock.waitUntilFree().then(() => { woken += 1; });
    const w2 = lock.waitUntilFree().then(() => { woken += 1; });

    lock.release('wrong-holder');
    await Promise.resolve();
    expect(woken).toBe(0);

    lock.release('connect-wallet');
    await Promise.all([w1, w2]);
    expect(woken).toBe(2);

  });
  it('waitUntilLockFree handles sequential holders acquiring before resumption and supports cancellation', async () => {
    const base = createOperationLock();
    let waitCount = 0;
    const lock = {
      get holder() { return base.holder; },
      tryAcquire: (id: string) => base.tryAcquire(id),
      release: (id: string) => base.release(id),
      waitUntilFree: () => {
        waitCount += 1;
        return base.waitUntilFree();
      },
    };

    expect(lock.tryAcquire('connect-wallet')).toBe(true);
    let settled = false;
    // Register a preempting waiter first so holder-2 acquires synchronously before waitUntilLockFree resumes.
    const preempt = base.waitUntilFree().then(() => {
      expect(lock.tryAcquire('create')).toBe(true);
    });
    const waiting = waitUntilLockFree(lock).then((done) => {
      settled = true;
      return done;
    });

    lock.release('connect-wallet');
    await preempt;
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(waitCount).toBe(2);

    lock.release('create');
    await expect(waiting).resolves.toBe(true);

    // Cancellation stops waiting immediately after the active holder releases.
    expect(lock.tryAcquire('load')).toBe(true);
    let cancelled = false;
    const cancelledWait = waitUntilLockFree(lock, () => cancelled);
    cancelled = true;
    lock.release('load');
    await expect(cancelledWait).resolves.toBe(false);

    expect(shouldRunStartupGuardianConnect({ hasClientParts: false, hasActiveAccount: false })).toBe(true);
    expect(shouldRunStartupGuardianConnect({ hasClientParts: true, hasActiveAccount: false })).toBe(false);
    expect(shouldRunStartupGuardianConnect({ hasClientParts: false, hasActiveAccount: true })).toBe(false);
    expect(shouldRunStartupGuardianConnect({ hasClientParts: true, hasActiveAccount: true })).toBe(false);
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

describe('liveProposals (what background work and single-purpose checks consider)', () => {
  const p = (id: string, status: string, nonce: number, verification: { status: string; retryable?: boolean } = { status: 'verified' }) => ({ id, status, nonce, verification });
  const list = [
    p('open', 'pending', 6), p('ready', 'ready', 7), p('done', 'finalized', 4), p('gone', 'pending', 8),
    p('outdated', 'pending', 5), p('broken', 'ready', 9, { status: 'failed', retryable: false }),
    p('flaky', 'pending', 9, { status: 'failed', retryable: true }),
  ];
  it('keeps open proposals not discarded here, not outdated and not failed for good', () => {
    expect(liveProposals(list, new Set(['gone']), 5n).map((x) => x.id)).toEqual(['open', 'ready', 'flaky']);
  });
  it('keeps every open nonce while the account nonce is unknown', () => {
    expect(liveProposals(list, new Set(), null).map((x) => x.id)).toEqual(['open', 'ready', 'gone', 'outdated', 'flaky']);
  });
  it('gives the background verification retry only live proposals', () => {
    const failed = { status: 'failed', retryable: true };
    const all = [p('dismissed', 'pending', 9, failed), p('outdated', 'pending', 5, failed), p('live', 'pending', 9, failed)] as never[];
    expect(proposalsToVerify(liveProposals(all, new Set(['dismissed']), 5n), new Set()).map((x: { id: string }) => x.id)).toEqual(['live']);
  });
});

describe('singleSignerReceivePending (whether asking for single-signer receive again is held back)', () => {
  const ask = (id: string, nonce: number, status = 'pending') => ({
    id, status, nonce, verification: { status: 'verified' },
    metadata: { proposalType: 'update_procedure_threshold', targetProcedure: 'receive_asset', targetThreshold: 1 },
  });
  it('holds back while a live request exists', () => {
    expect(singleSignerReceivePending([ask('a', 6)], new Set(), 5n)).toBe(true);
  });
  it('does not hold back for a request that is outdated, discarded or finished', () => {
    expect(singleSignerReceivePending([ask('a', 5)], new Set(), 5n)).toBe(false);
    expect(singleSignerReceivePending([ask('a', 6)], new Set(['a']), 5n)).toBe(false);
    expect(singleSignerReceivePending([ask('a', 6, 'finalized')], new Set(), 5n)).toBe(false);
  });
  it('ignores other threshold proposals', () => {
    const other = { ...ask('a', 6), metadata: { proposalType: 'update_procedure_threshold', targetProcedure: 'receive_asset', targetThreshold: 2 } };
    expect(singleSignerReceivePending([other], new Set(), 5n)).toBe(false);
  });
});

describe('createSubmitGuard (same-tick double clicks before React disables the button)', () => {
  it('runs one async submission at a time and resets after resolve or reject', async () => {
    const guard = createSubmitGuard();
    let release!: () => void;
    let calls = 0;
    const first = guard.run(async () => {
      calls += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      return 'ok';
    });
    const second = guard.run(async () => {
      calls += 1;
      return 'dup';
    });

    expect(calls).toBe(1);
    expect(guard.active).toBe(true);
    expect(await second).toEqual({ ran: false });
    expect(guard.active).toBe(true);

    release();
    expect(await first).toEqual({ ran: true, value: 'ok' });
    expect(guard.active).toBe(false);

    await expect(guard.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(guard.active).toBe(false);
    expect(await guard.run(async () => 'retry')).toEqual({ ran: true, value: 'retry' });
  });
});
