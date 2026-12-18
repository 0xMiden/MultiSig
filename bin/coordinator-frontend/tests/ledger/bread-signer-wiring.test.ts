import { describe, expect, it, vi } from 'vitest';
import type { SignerInfo } from '../../src/types/psm';

// Records what createSigner hands MidenWalletSigner; the installed 0.21.0
// signer ignores the extra functions and the 6th argument, so the arguments
// themselves are what this app controls.
const constructed = vi.hoisted(() => [] as unknown[][]);
vi.mock('@openzeppelin/miden-multisig-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openzeppelin/miden-multisig-client')>();
  class RecordingMidenWalletSigner extends actual.MidenWalletSigner {
    constructor(...args: ConstructorParameters<typeof actual.MidenWalletSigner>) {
      super(...args);
      constructed.push(args);
    }
  }
  return { ...actual, MidenWalletSigner: RecordingMidenWalletSigner };
});

const { createSigner } = await import('../../src/lib/multisigApi');
const { signerShowsSessionGrant } = await import('../../src/lib/breadRequests');

const noLocalKeys = {} as SignerInfo;
const commitment = `0x${'11'.repeat(32)}`;
const signBytes = vi.fn(async () => new Uint8Array([1]));
const cosignature = { signature: '0x01', scheme: 'ecdsa' as const, signedCommitment: commitment };

describe('createSigner for Bread', () => {
  it('passes the dedicated requests in the wallet context and the Guardian endpoint as the 6th argument', () => {
    constructed.length = 0;
    const requestGuardianAuth = vi.fn(async () => cosignature);
    const requestProposalApproval = vi.fn(async () => cosignature);
    const signer = createSigner(noLocalKeys, 'ecdsa', {
      walletSource: 'miden-wallet',
      midenWalletContext: {
        wallet: { signBytes, requestGuardianAuth, requestProposalApproval },
        commitment,
        scheme: 'ecdsa',
        guardianEndpoint: 'https://guardian.example',
      },
    });
    expect(constructed).toHaveLength(1);
    const [wallet, passedCommitment, scheme, localAuthSigner, publicKey, options] = constructed[0];
    expect(wallet).toEqual({ signBytes, requestGuardianAuth, requestProposalApproval });
    expect([passedCommitment, scheme, localAuthSigner, publicKey]).toEqual([commitment, 'ecdsa', undefined, undefined]);
    expect(options).toEqual({ guardianEndpoint: 'https://guardian.example' });
    expect(signerShowsSessionGrant(signer)).toBe(true);
  });

  it('an older Bread keeps signBytes alone, and the app keeps confirming the session grant', () => {
    constructed.length = 0;
    const signer = createSigner(noLocalKeys, 'ecdsa', {
      walletSource: 'miden-wallet',
      midenWalletContext: { wallet: { signBytes }, commitment, scheme: 'ecdsa', guardianEndpoint: 'https://guardian.example' },
    });
    expect(constructed[0][0]).toEqual({ signBytes });
    expect(constructed[0][5]).toEqual({ guardianEndpoint: 'https://guardian.example' });
    expect(signerShowsSessionGrant(signer)).toBe(false);
  });
});
