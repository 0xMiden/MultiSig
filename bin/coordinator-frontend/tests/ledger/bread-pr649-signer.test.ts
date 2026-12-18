import { beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AuthSecretKey } from '@miden-sdk/miden-sdk';
import { breadDedicatedRequests } from '../../src/lib/breadRequests';

/**
 * End to end against the unreleased MidenWalletSigner of OpenZeppelin/guardian#649.
 * Set GUARDIAN_PR649_PACKAGES to that checkout's `packages` directory after
 * building `@openzeppelin/guardian-client` and `@openzeppelin/miden-multisig-client`
 * there; skipped otherwise. The app's own dependency stays the released 0.21.0.
 */
const packages = process.env.GUARDIAN_PR649_PACKAGES;
const multisigDist = packages && join(packages, 'miden-multisig-client/dist/index.js');
const guardianDist = packages && join(packages, 'guardian-client/dist/index.js');
const available = Boolean(multisigDist && guardianDist && existsSync(multisigDist) && existsSync(guardianDist));

type Bytes = Uint8Array;
const fromHex = (hex: string): Bytes => Uint8Array.from(hex.replace(/^0x/, '').match(/../g)!.map((b) => parseInt(b, 16)));

// The #649 modules, loaded only when that checkout is given (their types are not the installed ones).
type Pr649 = {
  MidenWalletSigner: new (...args: unknown[]) => {
    signRequest(accountId: string, timestamp: number, payload: unknown): Promise<string>;
    signProposal(proposal: { commitment: string; txSummary: string; accountId: string }): Promise<string>;
    readonly publicKey: string;
  };
  EcdsaSigner: new (secretKey: unknown) => { commitment: string; publicKey: string };
  RequestAuthPayload: { fromRequest(request: unknown): unknown };
};

describe.skipIf(!available)('Bread requests through the MidenWalletSigner of guardian#649', () => {
  let pr649: Pr649;
  let commitment: string;
  let publicKey: string;
  const signature = new Uint8Array(65).fill(0x5a);

  beforeAll(async () => {
    pr649 = {
      ...(await import(/* @vite-ignore */ multisigDist!)),
      ...(await import(/* @vite-ignore */ guardianDist!)),
    } as Pr649;
    const key = new pr649.EcdsaSigner(AuthSecretKey.ecdsaWithRNG(undefined));
    commitment = key.commitment;
    publicKey = key.publicKey;
  });

  // Bread's injected provider: it signs whatever commitment the signer asked for and answers with bytes.
  function bread() {
    return {
      signBytes: vi.fn(async () => { throw new Error('signBytes must not be used'); }),
      requestGuardianAuth: vi.fn(async (request: { digest: string }) => ({
        signature, scheme: 'ecdsa', publicKey: fromHex(publicKey), signedCommitment: fromHex(request.digest),
      })),
      requestMultisigProposalApproval: vi.fn(async (request: { commitment: string }) => ({
        signature, scheme: 'ecdsa', publicKey: fromHex(publicKey), signedCommitment: fromHex(request.commitment),
      })),
    };
  }

  function signerOver(provider: ReturnType<typeof bread>) {
    return new pr649.MidenWalletSigner(
      { signBytes: provider.signBytes, ...breadDedicatedRequests(provider) },
      commitment,
      'ecdsa',
      undefined,
      undefined,
      { guardianEndpoint: 'https://guardian-testnet.openzeppelin.com' },
    );
  }

  it('signRequest goes through requestGuardianAuth and returns Bread signature as hex', async () => {
    const provider = bread();
    const signer = signerOver(provider);
    const accountId = '0x7cf0a4456218bfb111c55a10d5435a';
    const payload = pr649.RequestAuthPayload.fromRequest({ account_id: accountId });
    const result: string = await signer.signRequest(accountId, 1_700_000_000_000, payload);

    expect(result).toBe(`0x${'5a'.repeat(65)}`);
    expect(provider.signBytes).not.toHaveBeenCalled();
    const request = provider.requestGuardianAuth.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(request).toMatchObject({
      version: 1,
      kind: 'accountRequest',
      accountId,
      guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
      signerCommitment: commitment.toLowerCase(),
    });
    expect(request.requestPayload).toBeInstanceOf(Uint8Array);
    expect(request.digest).toMatch(/^0x[0-9a-f]{64}$/);
    // The key Bread returned was checked against the commitment and kept.
    expect(signer.publicKey.toLowerCase()).toBe(publicKey.toLowerCase());
  });

  it('signProposal goes through requestMultisigProposalApproval with the summary as given', async () => {
    const provider = bread();
    const signer = signerOver(provider);
    const proposal = { commitment: '0x' + 'cd'.repeat(32), txSummary: 'AAECAw==', accountId: '0x' + 'ef'.repeat(15) };
    const result: string = await signer.signProposal(proposal);

    expect(result).toBe(`0x${'5a'.repeat(65)}`);
    expect(provider.requestMultisigProposalApproval).toHaveBeenCalledWith({
      version: 1,
      txSummary: 'AAECAw==',
      commitment: proposal.commitment,
      multisigAccountId: proposal.accountId,
      guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
      signerCommitment: commitment.toLowerCase(),
    });
    expect(provider.signBytes).not.toHaveBeenCalled();
  });

  it('a Bread answer for another commitment is refused by the signer', async () => {
    const provider = bread();
    provider.requestMultisigProposalApproval.mockResolvedValueOnce({
      signature, scheme: 'ecdsa', publicKey: fromHex(publicKey), signedCommitment: new Uint8Array(32),
    });
    const signer = signerOver(provider);
    await expect(signer.signProposal({ commitment: '0x' + 'cd'.repeat(32), txSummary: 'AA==', accountId: '0x' + 'ef'.repeat(15) }))
      .rejects.toThrow('not the requested');
  });
});
