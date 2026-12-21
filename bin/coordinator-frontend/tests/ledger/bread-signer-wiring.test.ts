import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { SignerInfo } from '../../src/types/psm';

// Records what createSigner hands MidenWalletSigner: the wallet context is
// where the released signer finds Bread's dedicated requests.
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
  it('passes the dedicated requests in the wallet context and gives the signer no Guardian of its own', () => {
    constructed.length = 0;
    const requestGuardianAuth = vi.fn(async () => cosignature);
    const requestProposalApproval = vi.fn(async () => cosignature);
    const signer = createSigner(noLocalKeys, 'ecdsa', {
      walletSource: 'miden-wallet',
      midenWalletContext: {
        wallet: { signBytes, requestGuardianAuth, requestProposalApproval },
        commitment,
        scheme: 'ecdsa',
      },
    });
    expect(constructed).toHaveLength(1);
    const [wallet, passedCommitment, scheme, localAuthSigner, publicKey, options] = constructed[0];
    expect(wallet).toEqual({ signBytes, requestGuardianAuth, requestProposalApproval });
    expect([passedCommitment, scheme, localAuthSigner, publicKey]).toEqual([commitment, 'ecdsa', undefined, undefined]);
    // No `guardianEndpoint` option: it would be named in place of a Guardian
    // Bread is not shown, and could be one the app has since left.
    expect(options).toBeUndefined();
    expect(signerShowsSessionGrant(signer)).toBe(true);
  });

  it('an older Bread keeps signBytes alone, and the app keeps confirming the session grant', () => {
    constructed.length = 0;
    const signer = createSigner(noLocalKeys, 'ecdsa', {
      walletSource: 'miden-wallet',
      midenWalletContext: { wallet: { signBytes }, commitment, scheme: 'ecdsa' },
    });
    expect(constructed[0][0]).toEqual({ signBytes });
    expect(constructed[0][5]).toBeUndefined();
    expect(signerShowsSessionGrant(signer)).toBe(false);
  });
});

describe('MultisigContext wiring for Bread', () => {
  const source = readFileSync(new URL('../../src/contexts/MultisigContext.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('walletSource: "miden-wallet",');
  const end = start === -1 ? -1 : source.indexOf('return undefined;', start);
  const context = start >= 0 && end > start ? source.slice(start, end) : '';

  it('hands the signer signBytes and the requests this Bread offers', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(context).toContain('wallet: { signBytes, ...breadDedicatedRequests(...breadRequestProviders(midenWalletAdapter)) },');
  });

  it('does not hand the signer the Guardian URL of the moment it was built', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(context).not.toMatch(/guardianEndpoint/);
  });

  it('routes Bread registration, session, load, proposal, and offline signing failures through breadCannotSign', () => {
    const innerCreateCatch = source.slice(
      source.indexOf('} catch (guardianErr) {'),
      source.indexOf('} finally {', source.indexOf('} catch (guardianErr) {')),
    );
    expect(innerCreateCatch).toContain('breadCannotSign(guardianErr');
    expect(innerCreateCatch).toContain('return false;');
    expect(source).toContain('classifyError: (err) => (breadCannotSign(err, breadLacksAuthRef.current()) ? BREAD_CANNOT_SIGN : null)');
    expect(source).toContain('breadCannotSign(result.error, breadLacksDedicatedRequests("auth"))');
    expect(source).toContain('breadCannotSign(registerErr, lacksBreadAuth)');
    expect(source).toContain('breadCannotSign(e, breadLacksDedicatedRequests("auth"))');
    expect(source).toContain('classifyWalletError(e, { breadLacksDedicatedRequests: breadLacksDedicatedRequests("proposal") })');
    expect(source).toContain('breadLacksDedicatedRequests("proposal")');
  });
});
