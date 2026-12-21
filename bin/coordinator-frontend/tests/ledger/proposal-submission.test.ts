import { describe, expect, it, vi } from 'vitest';
import { GuardianHttpError } from '@openzeppelin/guardian-client';
import { getSignerCapabilities, rememberSignerCapabilities } from '../../src/lib/breadRequests';
import { isTransientGuardianError, retryProposalSubmission } from '../../src/lib/proposalSubmission';

const guardianError = (status: number, code: string, retryable = false) =>
  new GuardianHttpError(status, 'Error', JSON.stringify({ code, message: code, meta: { retryable } }));
const noSleep = async () => {};

/**
 * A stand-in for the SDK: every builder signs the proposal, if it signs on
 * create, and then makes the one `this.guardian.pushDeltaProposal(...)` call.
 * `signer` stands for that proposal signature only, not for the request
 * authentication the Guardian client does inside each push. `push` is the
 * Guardian client's own method, kept to count what reached Guardian.
 */
function sdkLike(respond: (...args: unknown[]) => Promise<unknown>) {
  const push = vi.fn(respond);
  const multisig = {
    guardian: { pushDeltaProposal: push as (...args: unknown[]) => Promise<unknown> },
    signer: vi.fn(),
    async createP2idProposal() {
      this.signer();
      return this.guardian.pushDeltaProposal({
        accountId: '0x1',
        nonce: 2,
        deltaPayload: { txSummary: 'c3VtbWFyeQ==' },
      });
    },
  };
  return { multisig, push };
}

describe('isTransientGuardianError', () => {
  it('treats server, rate-limit, retryable and network failures as transient', () => {
    expect(isTransientGuardianError(guardianError(503, 'storage_error'))).toBe(true);
    expect(isTransientGuardianError(guardianError(429, 'rate_limit_exceeded'))).toBe(true);
    expect(isTransientGuardianError(guardianError(400, 'network_error', true))).toBe(true);
    expect(isTransientGuardianError(new TypeError('Failed to fetch'))).toBe(true);
  });

  it('never retries client errors', () => {
    expect(isTransientGuardianError(guardianError(409, 'pending_proposals_limit'))).toBe(false);
    expect(isTransientGuardianError(guardianError(409, 'conflict_pending_delta'))).toBe(false);
    expect(isTransientGuardianError(guardianError(401, 'authentication_failed'))).toBe(false);
    expect(isTransientGuardianError(new Error('boom'))).toBe(false);
  });
});

describe('retryProposalSubmission', () => {
  it('re-submits the exact same proposal data after a transient failure', async () => {
    let n = 0;
    const { multisig, push } = sdkLike(async () => {
      n += 1;
      if (n < 3) throw n === 1 ? new TypeError('Failed to fetch') : guardianError(503, 'storage_error');
      return { id: '0xproposal' };
    });
    const onRetry = vi.fn();
    expect(retryProposalSubmission(multisig, { sleep: noSleep, onRetry })).toBe(true);
    await expect(multisig.createP2idProposal()).resolves.toEqual({ id: '0xproposal' });
    expect(push).toHaveBeenCalledTimes(3);
    const sent = push.mock.calls.map((args) => JSON.stringify(args));
    expect(sent.every((args) => args === sent[0])).toBe(true);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('does not sign the proposal again when it retries', async () => {
    let n = 0;
    const { multisig, push } = sdkLike(async () => {
      n += 1;
      if (n === 1) throw guardianError(503, 'storage_error');
      return { id: '0xproposal' };
    });
    retryProposalSubmission(multisig, { sleep: noSleep });
    await multisig.createP2idProposal();
    expect(multisig.signer).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(2);
  });

  it('does not retry client errors', async () => {
    const limit = guardianError(409, 'pending_proposals_limit');
    const { multisig, push } = sdkLike(async () => { throw limit; });
    retryProposalSubmission(multisig, { sleep: noSleep });
    await expect(multisig.createP2idProposal()).rejects.toBe(limit);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('gives up after the attempt limit with the last error', async () => {
    const down = guardianError(503, 'storage_error');
    const { multisig, push } = sdkLike(async () => { throw down; });
    retryProposalSubmission(multisig, { sleep: noSleep, attempts: 3 });
    await expect(multisig.createP2idProposal()).rejects.toBe(down);
    expect(push).toHaveBeenCalledTimes(3);
  });

  it('wraps a Guardian client shared by several multisigs once', async () => {
    const down = guardianError(503, 'storage_error');
    const { multisig, push } = sdkLike(async () => { throw down; });
    const sibling = { guardian: multisig.guardian };
    expect(retryProposalSubmission(multisig, { sleep: noSleep, attempts: 3 })).toBe(true);
    expect(retryProposalSubmission(sibling, { sleep: noSleep, attempts: 3 })).toBe(true);
    await expect(multisig.createP2idProposal()).rejects.toBe(down);
    expect(push).toHaveBeenCalledTimes(3);
  });

  it('copies signer capabilities onto the replacement Guardian client on setGuardianClient', () => {
    type Client = { pushDeltaProposal: (...args: unknown[]) => Promise<unknown> };
    const next: Client = { pushDeltaProposal: vi.fn(async () => ({ id: '0x2' })) };
    const multisig = {
      guardian: { pushDeltaProposal: vi.fn(async () => ({ id: '0x1' })) } as Client,
      setGuardianClient(client: Client) {
        this.guardian = client;
      },
    };
    rememberSignerCapabilities(multisig, { auth: false, proposal: true });
    expect(retryProposalSubmission(multisig, { sleep: noSleep })).toBe(true);
    multisig.setGuardianClient(next);
    expect(getSignerCapabilities(next)).toEqual({ auth: false, proposal: true });
  });

  it('keeps retrying after the multisig is pointed at another Guardian', async () => {
    const { multisig } = sdkLike(async () => ({ id: '0xold' }));
    const switching = Object.assign(multisig, {
      setGuardianClient(client: typeof multisig.guardian) { multisig.guardian = client; },
    });
    retryProposalSubmission(switching, { sleep: noSleep });
    let n = 0;
    const pushToNew = vi.fn(async () => {
      n += 1;
      if (n === 1) throw guardianError(503, 'storage_error');
      return { id: '0xnew' };
    });
    switching.setGuardianClient({ pushDeltaProposal: pushToNew });
    await expect(switching.createP2idProposal()).resolves.toEqual({ id: '0xnew' });
    expect(pushToNew).toHaveBeenCalledTimes(2);
  });

  it('does not retry against a Guardian the multisig left while the retry was waiting', async () => {
    const down = guardianError(503, 'storage_error');
    const { multisig, push } = sdkLike(async () => { throw down; });
    const switching = Object.assign(multisig, {
      setGuardianClient(client: typeof multisig.guardian) { multisig.guardian = client; },
    });
    const pushToNew = vi.fn(async () => ({ id: '0xnew' }));
    // The user switches Guardian during the first backoff.
    const sleep = vi.fn(async () => { switching.setGuardianClient({ pushDeltaProposal: pushToNew }); });
    const old = multisig.guardian;
    retryProposalSubmission(switching, { sleep });
    await expect(old.pushDeltaProposal({ accountId: '0x1' })).rejects.toBe(down);
    expect(push).toHaveBeenCalledTimes(1);
    expect(pushToNew).not.toHaveBeenCalled();
  });

  it('stops at once, without waiting or announcing a retry, when the multisig has already left that Guardian', async () => {
    const down = guardianError(503, 'storage_error');
    const { multisig, push } = sdkLike(async () => { throw down; });
    const switching = Object.assign(multisig, {
      setGuardianClient(client: typeof multisig.guardian) { multisig.guardian = client; },
    });
    const old = multisig.guardian;
    const sleep = vi.fn(async () => {});
    const onRetry = vi.fn();
    retryProposalSubmission(switching, { sleep, onRetry });
    switching.setGuardianClient({ pushDeltaProposal: vi.fn() });
    await expect(old.pushDeltaProposal({ accountId: '0x1' })).rejects.toBe(down);
    expect(push).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('holds no reference to the multisigs it was given, and retries again once a client is back in use', async () => {
    let n = 0;
    const { multisig, push } = sdkLike(async () => { n += 1; if (n <= 2) throw guardianError(503, 'storage_error'); return { id: '0xok' }; });
    const switching = Object.assign(multisig, {
      setGuardianClient(client: typeof multisig.guardian) { multisig.guardian = client; },
    });
    const first = multisig.guardian;
    retryProposalSubmission(switching, { sleep: noSleep });
    switching.setGuardianClient({ pushDeltaProposal: vi.fn() });
    await expect(first.pushDeltaProposal({})).rejects.toBeInstanceOf(GuardianHttpError);
    // The user switches back to the first Guardian.
    switching.setGuardianClient(first);
    await expect(first.pushDeltaProposal({})).resolves.toEqual({ id: '0xok' });
    expect(push).toHaveBeenCalledTimes(3);
  });

  it('leaves objects without a Guardian push untouched', () => {
    expect(retryProposalSubmission({})).toBe(false);
    expect(retryProposalSubmission({ guardian: {} })).toBe(false);
  });
});

describe('SDK drift guard', () => {
  it('every proposal builder still reaches Guardian through the one push in pushDraft', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(
      new URL('../../node_modules/@openzeppelin/miden-multisig-client/dist/multisig.js', import.meta.url),
      'utf8',
    );
    expect(source).toContain('async pushDraft(draft, creation)');
    expect(source.match(/this\.guardian\.pushDeltaProposal\(/g)?.length ?? 0).toBe(1);
    expect(source.match(/return this\.pushDraft\(/g)?.length ?? 0).toBeGreaterThanOrEqual(9);
  });
});
