import React, { type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AccountStatusBanner from '../../src/app/dashboard/components/AccountStatusBanner';
import { guardianTargetLabel, runPostRegistrationRecovery, runRegistrationRetry } from '../../src/lib/registrationRetry';

const context = vi.hoisted(() => ({
  error: 'Account not found on Guardian',
  pendingCandidateWarning: null,
  accountFunding: { phase: 'idle' },
  multisig: {},
  detectedConfig: {},
  loadingAccount: false,
  registeringOnGuardian: false,
  syncingState: false,
  guardianRegistrationRequired: false,
  handleSync: vi.fn(),
  retryGuardianRegistration: vi.fn(),
  retryAccountFunding: vi.fn(),
  registerWithInvitationCode: vi.fn(),
}));

vi.mock('../../src/contexts/MultisigContext', () => ({ useMultisig: () => context }));

function elementsWith(node: ReactNode, prop: string): ReactElement<Record<string, unknown>>[] {
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  const own = prop in node.props ? [node] : [];
  return [...own, ...React.Children.toArray(node.props.children as ReactNode).flatMap((child) => elementsWith(child, prop))];
}

function buttons(node: ReactNode): ReactElement<{ children: string; disabled: boolean; onClick: () => void }>[] {
  if (!React.isValidElement<{ children?: ReactNode }>(node)) return [];
  if (node.type === 'button') return [node as ReturnType<typeof buttons>[number]];
  return React.Children.toArray(node.props.children).flatMap(buttons);
}

describe('Guardian registration recovery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    context.guardianRegistrationRequired = false;
    context.registeringOnGuardian = false;
    context.accountFunding = { phase: 'idle' };
    context.handleSync.mockResolvedValue(undefined);
    context.retryGuardianRegistration.mockResolvedValue(undefined);
  });

  it.each([false, true])('routes retry with registration required=%s', (required) => {
    context.guardianRegistrationRequired = required;
    const [button] = buttons(AccountStatusBanner());
    expect(button.props.children).toBe(required ? 'Retry Guardian registration' : 'Retry');
    button.props.onClick();
    expect(context.retryGuardianRegistration).toHaveBeenCalledTimes(required ? 1 : 0);
    expect(context.handleSync).toHaveBeenCalledTimes(required ? 0 : 1);
  });

  it('disables retry during a registration request', () => {
    context.guardianRegistrationRequired = true;
    context.registeringOnGuardian = true;
    const [button] = buttons(AccountStatusBanner());
    expect(button.props.disabled).toBe(true);
  });

  it.each(['registering', 'waiting-for-note'])('keeps Retry usable while the background %s phase runs', (phase) => {
    context.guardianRegistrationRequired = true;
    context.accountFunding = { phase };
    const retry = buttons(AccountStatusBanner()).find((b) => b.props.children === 'Retry Guardian registration');
    expect(retry?.props.disabled).toBe(false);
  });

  it('asks for the invitation code when this tab does not know it, instead of a Retry that cannot work', () => {
    context.error = null as never;
    context.accountFunding = { phase: 'error', message: 'not registered', needsInvitationCode: true } as never;
    const tree = AccountStatusBanner();
    expect(buttons(tree).map((b) => b.props.children)).not.toContain('Retry registration');
    expect(elementsWith(tree, 'onRegister').map((e) => e.props.onRegister)).toEqual([context.registerWithInvitationCode]);
    context.accountFunding = { phase: 'error', message: 'node down' } as never;
    expect(elementsWith(AccountStatusBanner(), 'onRegister')).toEqual([]);
    context.error = 'Account not found on Guardian';
  });

  it('handles a rejected retry instead of leaving an unhandled rejection', async () => {
    context.guardianRegistrationRequired = true;
    // A plain function: a vi.fn() spy observes its own promise, which would
    // hide exactly the unhandled rejection this test is about.
    let calls = 0;
    const original = context.retryGuardianRegistration;
    context.retryGuardianRegistration = (() => { calls += 1; return Promise.reject(new Error('Ledger request rejected')); }) as typeof original;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      buttons(AccountStatusBanner())[0].props.onClick();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(calls).toBe(1);
      expect(context.handleSync).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      context.retryGuardianRegistration = original;
    }
  });
});

describe('runRegistrationRetry', () => {
  const steps = () => ({
    register: vi.fn(async () => {}),
    sessionUnchanged: vi.fn(() => true),
    registerNoteTag: vi.fn(async () => {}),
    requestFunding: vi.fn(async () => {}),
    sync: vi.fn(async () => {}),
  });

  it('clears the requirement only after Guardian accepted the registration', async () => {
    const s = steps();
    expect(await runRegistrationRetry(s)).toEqual({ registered: true, error: null });
    expect(s.register).toHaveBeenCalledTimes(1);
    expect(s.registerNoteTag).toHaveBeenCalledTimes(1);
    expect(s.sync).toHaveBeenCalledTimes(1);
  });

  it('keeps the requirement, and skips everything after, when the signer rejects', async () => {
    const s = steps();
    const rejection = new Error('Ledger request rejected');
    s.register.mockRejectedValue(rejection);
    expect(await runRegistrationRetry(s)).toEqual({ registered: false, error: rejection });
    expect(s.registerNoteTag).not.toHaveBeenCalled();
    expect(s.sync).not.toHaveBeenCalled();
    // A second attempt runs the registration again.
    s.register.mockResolvedValue(undefined);
    expect((await runRegistrationRetry(s)).registered).toBe(true);
    expect(s.register).toHaveBeenCalledTimes(2);
  });

  it('keeps the requirement when the Ledger session changed during registration', async () => {
    const s = steps();
    s.sessionUnchanged.mockReturnValue(false);
    const result = await runRegistrationRetry(s);
    expect(result.registered).toBe(false);
    expect(String(result.error)).toMatch(/session changed/);
    expect(s.registerNoteTag).not.toHaveBeenCalled();
  });

  it('does not let a funding failure block the retry', async () => {
    const s = steps();
    s.requestFunding.mockRejectedValue(new Error('faucet down'));
    expect(await runRegistrationRetry(s)).toEqual({ registered: true, error: null });
    expect(s.sync).toHaveBeenCalledTimes(1);
  });

  it('reports a later failure without undoing the registration', async () => {
    const s = steps();
    const failure = new Error('sync failed');
    s.sync.mockRejectedValue(failure);
    expect(await runRegistrationRetry(s)).toEqual({ registered: true, error: failure });
  });
});

describe('runPostRegistrationRecovery and guardianTargetLabel', () => {
  const recoverySteps = () => ({
    wasRegistrationRequired: true,
    hasAccountId: true,
    isCurrent: vi.fn(() => true),
    readNonce: vi.fn(async (): Promise<bigint | null> => 0n),
    requestFunding: vi.fn(() => {}),
    syncChain: vi.fn(async () => {}),
    fetchPrivateNotes: vi.fn(async () => {}),
  });

  it('distinguishes same-Guardian recovery from switching to a new Guardian', () => {
    expect(guardianTargetLabel(true)).toBe('Guardian');
    expect(guardianTargetLabel(false)).toBe('new Guardian');
  });

  it('requests funding non-blockingly for nonce 0 or missing local state, then syncs and fetches private notes', async () => {
    for (const nonce of [0n, null] as const) {
      const s = recoverySteps();
      s.readNonce.mockResolvedValue(nonce);
      await runPostRegistrationRecovery(s);
      expect(s.readNonce).toHaveBeenCalledTimes(1);
      expect(s.requestFunding).toHaveBeenCalledTimes(1);
      expect(s.syncChain).toHaveBeenCalledTimes(1);
      expect(s.fetchPrivateNotes).toHaveBeenCalledTimes(1);
    }
  });

  it('skips everything when registration was not required', async () => {
    const s = recoverySteps();
    s.wasRegistrationRequired = false;
    await runPostRegistrationRecovery(s);
    expect(s.readNonce).not.toHaveBeenCalled();
    expect(s.requestFunding).not.toHaveBeenCalled();
    expect(s.syncChain).not.toHaveBeenCalled();
    expect(s.fetchPrivateNotes).not.toHaveBeenCalled();
  });

  it('skips funding when nonce > 0n or accountId is missing, while still syncing and fetching private notes', async () => {
    const funded = recoverySteps();
    funded.readNonce.mockResolvedValue(2n);
    await runPostRegistrationRecovery(funded);
    expect(funded.requestFunding).not.toHaveBeenCalled();
    expect(funded.syncChain).toHaveBeenCalledTimes(1);
    expect(funded.fetchPrivateNotes).toHaveBeenCalledTimes(1);

    const noId = recoverySteps();
    noId.hasAccountId = false;
    await runPostRegistrationRecovery(noId);
    expect(noId.readNonce).not.toHaveBeenCalled();
    expect(noId.requestFunding).not.toHaveBeenCalled();
    expect(noId.syncChain).toHaveBeenCalledTimes(1);
    expect(noId.fetchPrivateNotes).toHaveBeenCalledTimes(1);
  });

  it('skips funding without rejecting and still syncs/fetches private notes when readNonce or syncChain throws', async () => {
    const s = recoverySteps();
    s.readNonce.mockRejectedValue(new Error('store read failed'));
    s.syncChain.mockRejectedValue(new Error('node busy'));
    await expect(runPostRegistrationRecovery(s)).resolves.toBeUndefined();
    expect(s.requestFunding).not.toHaveBeenCalled();
    expect(s.syncChain).toHaveBeenCalledTimes(1);
    expect(s.fetchPrivateNotes).toHaveBeenCalledTimes(1);
  });

  it('stops when the account or signer stops being current between steps', async () => {
    const s = recoverySteps();
    s.isCurrent.mockReturnValueOnce(false);
    await runPostRegistrationRecovery(s);
    expect(s.requestFunding).not.toHaveBeenCalled();
    expect(s.syncChain).not.toHaveBeenCalled();
    expect(s.fetchPrivateNotes).not.toHaveBeenCalled();

    const s2 = recoverySteps();
    s2.isCurrent.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await runPostRegistrationRecovery(s2);
    expect(s2.requestFunding).toHaveBeenCalledTimes(1);
    expect(s2.syncChain).not.toHaveBeenCalled();
    expect(s2.fetchPrivateNotes).not.toHaveBeenCalled();

    const s3 = recoverySteps();
    s3.isCurrent.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(false);
    await runPostRegistrationRecovery(s3);
    expect(s3.requestFunding).toHaveBeenCalledTimes(1);
    expect(s3.syncChain).toHaveBeenCalledTimes(1);
    expect(s3.fetchPrivateNotes).not.toHaveBeenCalled();
  });
});
