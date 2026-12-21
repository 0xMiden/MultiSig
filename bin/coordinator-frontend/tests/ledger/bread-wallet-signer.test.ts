import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthSecretKey } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, RequestAuthPayload, type SessionGrantFields } from '@openzeppelin/guardian-client';
import { EcdsaSigner, MidenWalletSigner } from '@openzeppelin/miden-multisig-client';
import { breadDedicatedRequests, getSignerCapabilities, signerShowsSessionGrant } from '../../src/lib/breadRequests';
import { BREAD_CANNOT_SIGN, classifyWalletError } from '../../src/lib/errors';
import { createSigner } from '../../src/lib/multisigApi';

/**
 * Bread's dedicated requests through the installed `MidenWalletSigner`, built
 * the way the app builds it (`createSigner` over `breadDedicatedRequests`).
 * Bread is a stand-in that signs with a real ECDSA key and answers with byte
 * arrays, as its `window.midenWallet` does; no extension and no Guardian run.
 */
type Bytes = Uint8Array;
const fromHex = (hex: string): Bytes => Uint8Array.from(hex.replace(/^0x/, '').match(/../g)!.map((b) => parseInt(b, 16)));
const toHex = (bytes: Bytes): string => `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;

const ACCOUNT_ID = '0x7cf0a4456218bfb111c55a10d5435a';
const GUARDIAN = 'https://guardian-testnet.openzeppelin.com';

describe('Bread requests through the released MidenWalletSigner', () => {
  let key: EcdsaSigner;
  let otherKey: EcdsaSigner;

  beforeAll(() => {
    key = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG(undefined));
    otherKey = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG(undefined));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Bread's raw 65-byte r||s||v signature over a commitment, by `signedBy`. */
  async function rawSignature(commitment: string, signedBy: EcdsaSigner = key): Promise<Bytes> {
    return fromHex(await signedBy.signCommitment(commitment));
  }

  // Bread 1.19.6+: it signs the commitment it was asked for and answers with bytes.
  function bread() {
    return {
      signBytes: vi.fn(async (): Promise<Bytes> => { throw new Error('signBytes must not be used'); }),
      requestGuardianAuth: vi.fn(async (request: { digest: string }) => ({
        signature: await rawSignature(request.digest),
        scheme: 'ecdsa',
        publicKey: fromHex(key.publicKey),
        signedCommitment: fromHex(request.digest),
      })),
      requestMultisigProposalApproval: vi.fn(async (request: { commitment: string }) => ({
        signature: await rawSignature(request.commitment),
        scheme: 'ecdsa',
        publicKey: fromHex(key.publicKey),
        signedCommitment: fromHex(request.commitment),
      })),
    };
  }

  /** The signer as `MultisigContext` has `createSigner` build it for Bread. */
  function signerOver(
    provider: { signBytes: (data: Bytes, kind: 'word' | 'signingInputs') => Promise<Bytes> },
    options: { omitPublicKey?: boolean } = {},
  ) {
    const signer = createSigner(null, 'ecdsa', {
      walletSource: 'miden-wallet',
      midenWalletContext: {
        wallet: { signBytes: provider.signBytes, ...breadDedicatedRequests(provider) },
        commitment: key.commitment,
        scheme: 'ecdsa',
        publicKey: options.omitPublicKey ? undefined : key.publicKey,
      },
    });
    if (!(signer instanceof MidenWalletSigner)) throw new Error('createSigner did not build a MidenWalletSigner');
    return signer;
  }

  /** A Guardian client on `endpoint` whose HTTP requests go nowhere. */
  function guardianOn(endpoint: string, signer: MidenWalletSigner): GuardianHttpClient {
    const guardian = new GuardianHttpClient(endpoint);
    guardian.setSigner(signer);
    return guardian;
  }

  const lastAuthRequest = (provider: ReturnType<typeof bread>) =>
    provider.requestGuardianAuth.mock.calls.at(-1)![0] as unknown as Record<string, unknown>;

  it('a Guardian request is signed through requestGuardianAuth and returned as 65 bytes r||s||v', async () => {
    const provider = bread();
    const signer = signerOver(provider);
    const payload = RequestAuthPayload.fromRequest({ account_id: ACCOUNT_ID });
    const result = await signer.signRequest(ACCOUNT_ID, 1_700_000_000_000, payload, { guardianEndpoint: GUARDIAN });

    const request = lastAuthRequest(provider);
    expect(request).toMatchObject({
      version: 1,
      kind: 'accountRequest',
      accountId: ACCOUNT_ID,
      timestamp: 1_700_000_000_000,
      guardianEndpoint: GUARDIAN,
      signerCommitment: key.commitment.toLowerCase(),
    });
    expect(request.requestPayload).toEqual(payload.toBytes());
    expect(request.digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(result).toBe(toHex(await rawSignature(request.digest as string)));
    expect(fromHex(result)).toHaveLength(65);
    expect(provider.signBytes).not.toHaveBeenCalled();
  });

  it('each request names the Guardian of the client that asked, so one signer never names a Guardian it left', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    const provider = bread();
    const signer = signerOver(provider);

    await guardianOn('https://guardian-a.example', signer).getState(ACCOUNT_ID).catch(() => undefined);
    expect(lastAuthRequest(provider).guardianEndpoint).toBe('https://guardian-a.example');

    await guardianOn('https://guardian-b.example/v1/', signer).getState(ACCOUNT_ID).catch(() => undefined);
    expect(lastAuthRequest(provider).guardianEndpoint).toBe('https://guardian-b.example/v1');
    expect(provider.requestGuardianAuth).toHaveBeenCalledTimes(2);
  });

  it('a Guardian Bread would not show (http, not loopback) is left out, not replaced by another one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    const provider = bread();
    const signer = signerOver(provider);

    await guardianOn('http://guardian.internal:3000', signer).getState(ACCOUNT_ID).catch(() => undefined);
    expect(provider.requestGuardianAuth).toHaveBeenCalledTimes(1);
    expect(lastAuthRequest(provider)).not.toHaveProperty('guardianEndpoint');
  });

  it('a session grant goes through requestGuardianAuth, which is why the app does not ask a second time', async () => {
    const provider = bread();
    const signer = signerOver(provider);
    const grant: SessionGrantFields = {
      signerCommitment: key.commitment,
      sessionPublicKey: `0x02${'11'.repeat(32)}`,
      origin: 'https://multisig.example',
      issuedAt: 1_700_000_000,
      expiresAt: 1_700_003_600,
      guardianCommitment: `0x${'22'.repeat(32)}`,
      network: 'testnet',
    };
    const result = await signer.signSessionGrant(grant, { guardianEndpoint: GUARDIAN });

    expect(lastAuthRequest(provider)).toMatchObject({ version: 1, kind: 'sessionGrant', grant, guardianEndpoint: GUARDIAN });
    expect(fromHex(result)).toHaveLength(65);
    expect(signerShowsSessionGrant(signer)).toBe(true);
  });

  it('a proposal is approved through requestMultisigProposalApproval with its summary, never as a bare commitment', async () => {
    const provider = bread();
    const signer = signerOver(provider);
    const proposal = {
      commitment: `0x${'cd'.repeat(32)}`,
      txSummary: 'AAECAw==',
      accountId: ACCOUNT_ID,
      guardianEndpoint: GUARDIAN,
    };
    const result = await signer.signProposal!(proposal);

    expect(provider.requestMultisigProposalApproval).toHaveBeenCalledWith({
      version: 1,
      txSummary: 'AAECAw==',
      commitment: proposal.commitment,
      multisigAccountId: ACCOUNT_ID,
      guardianEndpoint: GUARDIAN,
      signerCommitment: key.commitment.toLowerCase(),
    });
    expect(result).toBe(toHex(await rawSignature(proposal.commitment)));
    expect(provider.signBytes).not.toHaveBeenCalled();
    await expect(signer.signCommitment(proposal.commitment)).rejects.toThrow('use signProposal');
  });

  it('a 64-byte ECDSA answer gets the recovery byte of the signer key', async () => {
    const provider = bread();
    const commitment = `0x${'cd'.repeat(32)}`;
    const full = await rawSignature(commitment);
    provider.requestMultisigProposalApproval.mockResolvedValueOnce({
      signature: full.slice(0, 64),
      scheme: 'ecdsa',
      publicKey: fromHex(key.publicKey),
      signedCommitment: fromHex(commitment),
    });
    const result = await signerOver(provider).signProposal!({ commitment, txSummary: 'AA==', accountId: ACCOUNT_ID });
    expect(result).toBe(toHex(full));
  });

  it('refuses an answer for another commitment, and one signed by another key', async () => {
    const provider = bread();
    const commitment = `0x${'cd'.repeat(32)}`;
    const proposal = { commitment, txSummary: 'AA==', accountId: ACCOUNT_ID };

    provider.requestMultisigProposalApproval.mockResolvedValueOnce({
      signature: await rawSignature(commitment),
      scheme: 'ecdsa',
      publicKey: fromHex(key.publicKey),
      signedCommitment: new Uint8Array(32),
    });
    await expect(signerOver(provider).signProposal!(proposal)).rejects.toThrow('not the requested');

    // The right commitment and the key Bread connected with are claimed, but another key signed.
    provider.requestMultisigProposalApproval.mockResolvedValueOnce({
      signature: await rawSignature(commitment, otherKey),
      scheme: 'ecdsa',
      publicKey: fromHex(key.publicKey),
      signedCommitment: fromHex(commitment),
    });
    await expect(signerOver(provider).signProposal!(proposal)).rejects.toThrow("another key than this signer's");

    provider.requestMultisigProposalApproval.mockResolvedValueOnce({
      signature: await rawSignature(commitment, otherKey),
      scheme: 'ecdsa',
      publicKey: fromHex(otherKey.publicKey),
      signedCommitment: fromHex(commitment),
    });
    await expect(signerOver(provider).signProposal!(proposal)).rejects.toThrow('another ECDSA key');
  });

  it('forwards Bread response publicKey when no explicit publicKey is supplied (64-byte signature without recovery byte)', async () => {
    const provider = bread();
    const signer = signerOver(provider, { omitPublicKey: true });
    provider.requestGuardianAuth.mockImplementationOnce(async (request: { digest: string }) => ({
      signature: (await rawSignature(request.digest)).slice(0, 64),
      scheme: 'ecdsa',
      publicKey: fromHex(key.publicKey),
      signedCommitment: fromHex(request.digest),
    }));
    const payload = RequestAuthPayload.fromRequest({ account_id: ACCOUNT_ID });
    const result = await signer.signRequest(ACCOUNT_ID, 1_700_000_000_000, payload, { guardianEndpoint: GUARDIAN });
    expect(fromHex(result)).toHaveLength(65);
    expect(signer.publicKey.toLowerCase()).toBe(key.publicKey.toLowerCase());
  });

  it('rejects a response publicKey that does not match the signer commitment when no explicit publicKey is supplied', async () => {
    const provider = bread();
    const signer = signerOver(provider, { omitPublicKey: true });
    provider.requestGuardianAuth.mockImplementationOnce(async (request: { digest: string }) => ({
      signature: (await rawSignature(request.digest, otherKey)).slice(0, 64),
      scheme: 'ecdsa',
      publicKey: fromHex(otherKey.publicKey),
      signedCommitment: fromHex(request.digest),
    }));
    const payload = RequestAuthPayload.fromRequest({ account_id: ACCOUNT_ID });
    await expect(signer.signRequest(ACCOUNT_ID, 1_700_000_000_000, payload, { guardianEndpoint: GUARDIAN }))
      .rejects.toThrow('does not match the signer commitment');
  });

  it('a Bread without the requests is asked for a raw word, and its refusal reads as "update Bread"', async () => {
    // What Bread 1.18.1 to 1.19.5 answers to signBytes(word) for a Guardian account.
    const refusal = Object.assign(
      new Error('This wallet signs only arbitrary signing inputs; it does not sign raw words for Guardian accounts.'),
      { code: 'INVALID_PARAMS' },
    );
    const older = { signBytes: vi.fn(async (): Promise<Bytes> => { throw refusal; }) };
    const signer = signerOver(older);

    expect(signer.signProposal).toBeUndefined();
    expect(signerShowsSessionGrant(signer)).toBe(false);
    expect(getSignerCapabilities(signer)).toEqual({ auth: false, proposal: false });
    const fullSigner = signerOver(bread());
    expect(getSignerCapabilities(fullSigner)).toEqual({ auth: true, proposal: true });
    const payload = RequestAuthPayload.fromRequest({ account_id: ACCOUNT_ID });
    const failure = await signer.signRequest(ACCOUNT_ID, 1_700_000_000_000, payload, { guardianEndpoint: GUARDIAN })
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBe(refusal);
    expect(older.signBytes).toHaveBeenCalledWith(expect.any(Uint8Array), 'word');
    expect(classifyWalletError(failure, { breadLacksDedicatedRequests: true })).toBe(BREAD_CANNOT_SIGN);
  });
});
