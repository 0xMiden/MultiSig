import { describe, expect, it, vi } from 'vitest';
import { GuardianHttpError } from '@openzeppelin/guardian-client';
import { breadCannotSign } from '../../src/lib/errors';
import {
  breadDedicatedRequests,
  breadRequestProvider,
  breadRequestProviders,
  copySignerCapabilities,
  getSignerCapabilities,
  hasBreadRequest,
  rememberSignerCapabilities,
  signerShowsSessionGrant,
  rememberSignerShowsSessionGrant,
} from '../../src/lib/breadRequests';

const bytes = (...values: number[]) => Uint8Array.from(values);
const commitment = new Uint8Array(32).fill(0xab);
const ecdsaAnswer = () => ({
  signature: bytes(0x0a, 0xff, 0x00, 0x1b),
  scheme: 'ecdsa' as const,
  publicKey: bytes(0x02, 0xc0, 0xde),
  signedCommitment: commitment,
});
const authRequest = { version: 1, kind: 'lookup', keyCommitment: '0x01', timestampMs: 1, signerCommitment: '0x02', digest: '0x03' } as const;
const approvalRequest = { version: 1, txSummary: 'AAEC', commitment: '0x04', multisigAccountId: '0x05', signerCommitment: '0x02' } as const;

describe('Bread dedicated requests: feature detection', () => {
  it('offers nothing for a missing provider or one without the requests (an older Bread)', () => {
    expect(breadDedicatedRequests(undefined)).toEqual({});
    expect(breadDedicatedRequests(null)).toEqual({});
    expect(breadDedicatedRequests({ signBytes: vi.fn() })).toEqual({});
    expect(breadDedicatedRequests({ requestGuardianAuth: 'not a function' })).toEqual({});
  });

  it('detects each request on its own', () => {
    const onlyAuth = breadDedicatedRequests({ requestGuardianAuth: vi.fn() });
    expect(typeof onlyAuth.requestGuardianAuth).toBe('function');
    expect(onlyAuth.requestProposalApproval).toBeUndefined();
    const onlyApproval = breadDedicatedRequests({ requestMultisigProposalApproval: vi.fn() });
    expect(onlyApproval.requestGuardianAuth).toBeUndefined();
    expect(typeof onlyApproval.requestProposalApproval).toBe('function');
  });
});

describe('Bread dedicated requests: calls and answers', () => {
  it('requestGuardianAuth calls the provider method with the request as given, on the provider', async () => {
    const provider = {
      requestGuardianAuth: vi.fn(async function (this: unknown) {
        expect(this).toBe(provider);
        return ecdsaAnswer();
      }),
    };
    await breadDedicatedRequests(provider).requestGuardianAuth!(authRequest);
    expect(provider.requestGuardianAuth).toHaveBeenCalledWith(authRequest);
  });

  it('requestProposalApproval maps to the provider method requestMultisigProposalApproval', async () => {
    const provider = {
      requestProposalApproval: vi.fn(),
      requestMultisigProposalApproval: vi.fn(async function (this: unknown) {
        expect(this).toBe(provider);
        return ecdsaAnswer();
      }),
    };
    await breadDedicatedRequests(provider).requestProposalApproval!(approvalRequest);
    expect(provider.requestMultisigProposalApproval).toHaveBeenCalledWith(approvalRequest);
    expect(provider.requestProposalApproval).not.toHaveBeenCalled();
  });

  it('turns the byte fields into 0x + lowercase hex and passes the scheme through', async () => {
    const answer = await breadDedicatedRequests({ requestGuardianAuth: async () => ecdsaAnswer() }).requestGuardianAuth!(authRequest);
    expect(answer).toEqual({
      signature: '0x0aff001b',
      scheme: 'ecdsa',
      publicKey: '0x02c0de',
      signedCommitment: `0x${'ab'.repeat(32)}`,
    });
  });

  it('leaves publicKey out when the wallet gives none (Falcon)', async () => {
    const answer = await breadDedicatedRequests({
      requestMultisigProposalApproval: async () => ({ signature: bytes(1, 2), scheme: 'falcon', signedCommitment: commitment }),
    }).requestProposalApproval!(approvalRequest);
    expect(answer).toEqual({ signature: '0x0102', scheme: 'falcon', signedCommitment: `0x${'ab'.repeat(32)}` });
    expect('publicKey' in answer).toBe(false);
  });

  it('passes the wallet error through unchanged', async () => {
    const refusal = Object.assign(new Error('User rejected'), { code: 'USER_REJECTED' });
    const requests = breadDedicatedRequests({
      requestGuardianAuth: async () => { throw refusal; },
      requestMultisigProposalApproval: async () => { throw refusal; },
    });
    await expect(requests.requestGuardianAuth!(authRequest)).rejects.toBe(refusal);
    await expect(requests.requestProposalApproval!(approvalRequest)).rejects.toBe(refusal);
  });

  it('converts synchronous provider throws into rejected promises', async () => {
    const boom = new Error('sync boom');
    const requests = breadDedicatedRequests({
      requestGuardianAuth: () => { throw boom; },
    });
    await expect(requests.requestGuardianAuth!(authRequest)).rejects.toBe(boom);
  });

  it('marks INVALID_PARAMS and 401 errors from dedicated requests so breadCannotSign ignores them', async () => {
    const authInvalid = Object.assign(new Error('Invalid params'), { code: 'INVALID_PARAMS' });
    const approvalInvalid = Object.assign(new Error('Invalid params'), { name: 'INVALID_PARAMS' });
    const syncInvalid = Object.assign(new Error('Invalid params'), { code: 'INVALID_PARAMS' });
    const approval401 = new GuardianHttpError(401, 'Unauthorized', '{"code":"authentication_failed","message":"bad sig","meta":{"retryable":false}}');
    const requests = breadDedicatedRequests({
      requestGuardianAuth: async () => { throw authInvalid; },
      requestMultisigProposalApproval: async () => { throw approvalInvalid; },
    });
    const syncRequests = breadDedicatedRequests({
      requestGuardianAuth: () => { throw syncInvalid; },
      requestMultisigProposalApproval: () => { throw approval401; },
    });

    await expect(requests.requestGuardianAuth!(authRequest)).rejects.toBe(authInvalid);
    await expect(requests.requestProposalApproval!(approvalRequest)).rejects.toBe(approvalInvalid);
    await expect(syncRequests.requestGuardianAuth!(authRequest)).rejects.toBe(syncInvalid);
    await expect(syncRequests.requestProposalApproval!(approvalRequest)).rejects.toBe(approval401);

    expect(breadCannotSign(authInvalid, true)).toBe(false);
    expect(breadCannotSign(approvalInvalid, true)).toBe(false);
    expect(breadCannotSign(syncInvalid, true)).toBe(false);
    expect(breadCannotSign(approval401, true)).toBe(false);
  });

  it('resolves each method independently across fallback providers', async () => {
    const adapter = {
      requestGuardianAuth: vi.fn(async function (this: unknown) {
        expect(this).toBe(adapter);
        return ecdsaAnswer();
      }),
    };
    const injected = {
      requestMultisigProposalApproval: vi.fn(async function (this: unknown) {
        expect(this).toBe(injected);
        return ecdsaAnswer();
      }),
    };
    const requests = breadDedicatedRequests(adapter, injected);
    await requests.requestGuardianAuth!(authRequest);
    await requests.requestProposalApproval!(approvalRequest);
    expect(adapter.requestGuardianAuth).toHaveBeenCalledTimes(1);
    expect(injected.requestMultisigProposalApproval).toHaveBeenCalledTimes(1);
  });

  it('refuses an answer that is not the expected bytes', async () => {
    const answerWith = (answer: unknown) =>
      breadDedicatedRequests({ requestGuardianAuth: async () => answer }).requestGuardianAuth!(authRequest);
    await expect(answerWith(undefined)).rejects.toThrow('Bread');
    await expect(answerWith({ ...ecdsaAnswer(), signature: '0x0a' })).rejects.toThrow('signature');
    await expect(answerWith({ ...ecdsaAnswer(), signedCommitment: [1, 2] })).rejects.toThrow('signedCommitment');
    await expect(answerWith({ ...ecdsaAnswer(), publicKey: 'nope' })).rejects.toThrow('publicKey');
    await expect(answerWith({ ...ecdsaAnswer(), scheme: 'rsa' })).rejects.toThrow('scheme');
  });
});

describe('Bread dedicated requests: which provider', () => {
  it('prefers the adapter when it exposes a request', () => {
    const adapter = { requestGuardianAuth: vi.fn() };
    const injected = { requestGuardianAuth: vi.fn() };
    expect(breadRequestProvider(adapter, { midenWallet: injected })).toBe(adapter);
  });

  it('falls back to the injected window.midenWallet', () => {
    const injected = { requestMultisigProposalApproval: vi.fn() };
    expect(breadRequestProvider({ signBytes: vi.fn() }, { midenWallet: injected })).toBe(injected);
    expect(breadRequestProvider(null, { midenWallet: injected })).toBe(injected);
  });

  it('gives nothing without a window (SSR) or without an injected wallet', () => {
    expect(breadRequestProvider({ signBytes: vi.fn() }, undefined)).toBeUndefined();
    expect(breadRequestProvider(null, {})).toBeUndefined();
    expect(breadRequestProvider(null, { midenWallet: null })).toBeUndefined();
  });

  it('falls back to window.miden when window.midenWallet is absent or lacks dedicated requests', () => {
    const injected = { requestGuardianAuth: vi.fn() };
    expect(breadRequestProvider({ signBytes: vi.fn() }, { miden: injected })).toBe(injected);
    expect(breadRequestProvider({ signBytes: vi.fn() }, { midenWallet: {}, miden: injected })).toBe(injected);
    expect(breadRequestProviders({ signBytes: vi.fn() }, { miden: injected })).toEqual([{ signBytes: expect.any(Function) }, injected]);
    expect(hasBreadRequest({ signBytes: vi.fn() }, 'requestGuardianAuth', { miden: injected })).toBe(true);
    expect(hasBreadRequest({ signBytes: vi.fn() }, 'requestMultisigProposalApproval', { miden: injected })).toBe(false);
  });

  it('checks proposal approval and guardian auth independently with hasBreadRequest', () => {
    const authOnly = { requestGuardianAuth: vi.fn() };
    expect(hasBreadRequest(authOnly, 'requestGuardianAuth', {})).toBe(true);
    expect(hasBreadRequest(authOnly, 'requestMultisigProposalApproval', {})).toBe(false);
    expect(hasBreadRequest(authOnly, 'requestMultisigProposalApproval', { midenWallet: { requestMultisigProposalApproval: vi.fn() } })).toBe(true);
  });

  it('reads globalThis.window by default', () => {
    const injected = { requestGuardianAuth: vi.fn() };
    vi.stubGlobal('window', { midenWallet: injected });
    try {
      expect(breadRequestProvider(null)).toBe(injected);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(breadRequestProvider(null)).toBeUndefined();
  });
});

describe('Bread dedicated requests: session grant shown by the wallet', () => {
  it('remembers only the signers marked as showing the grant themselves', () => {
    const marked = {};
    expect(signerShowsSessionGrant(marked)).toBe(false);
    rememberSignerShowsSessionGrant(marked);
    expect(signerShowsSessionGrant(marked)).toBe(true);
    expect(signerShowsSessionGrant({})).toBe(false);
  });

  it('snapshots dedicated request capabilities onto signers and multisig instances', () => {
    const signer = {};
    const ms = {};
    expect(getSignerCapabilities(signer)).toBeUndefined();
    rememberSignerCapabilities(signer, { auth: false, proposal: true });
    copySignerCapabilities(signer, ms);
    expect(getSignerCapabilities(signer)).toEqual({ auth: false, proposal: true });
    expect(getSignerCapabilities(ms)).toEqual({ auth: false, proposal: true });
    expect(getSignerCapabilities({})).toBeUndefined();
  });
});
