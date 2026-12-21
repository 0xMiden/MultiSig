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
    const codeOnly = context.replace(/\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/guardian/i);
  });

  it('routes Bread registration, session, load, proposal, and offline signing failures through breadCannotSignMessage', () => {
    const sliceBetween = (from: string, to: string) => {
      const s = source.indexOf(from);
      expect(s, `missing marker: ${from}`).toBeGreaterThan(-1);
      const e = source.indexOf(to, s);
      expect(e, `missing end marker: ${to}`).toBeGreaterThan(s);
      return source.slice(s, e);
    };

    const innerCreateCatch = sliceBetween('} catch (guardianErr) {', '} finally {');
    expect(innerCreateCatch).toContain('breadCannotSignMessage(guardianErr, lacksBreadAuth)');
    expect(innerCreateCatch).toContain('if (olderBreadMsg) return false;');

    const handleLoadBody = sliceBetween('console.error("Loading the account failed", err);', '} finally {');
    expect(handleLoadBody).toContain('breadCannotSignMessage(err, breadLacksDedicatedRequests("auth"))');
    expect(handleLoadBody).toContain('throw olderBreadMsg ? new UserFacingError(olderBreadMsg) : err;');

    expect(source).toContain('classifyError: (err) => breadCannotSignMessage(err, breadLacksAuthRef.current())');

    const retryBody = sliceBetween('const retryGuardianRegistration = useCallback(', 'const retryProposalVerification = useCallback(');
    expect(retryBody).toContain('breadCannotSignMessage(result.error, breadLacksDedicatedRequests("auth"))');

    const connectBody = sliceBetween('const lacksBreadAuth = breadLacksDedicatedRequests("auth");', 'let refreshed:');
    expect(connectBody).toContain('breadCannotSignMessage(prepErr, lacksBreadAuth)');
    expect(connectBody).toContain('breadCannotSignMessage(registerErr, lacksBreadAuth)');
    expect(connectBody).toContain('breadCannotSignMessage(loadErr, lacksBreadAuth)');
    expect(connectBody).toContain('breadCannotSignMessage(postCommitErr, lacksBreadAuth)');
    expect(connectBody).toContain('breadCannotSignMessage(refreshErr, lacksBreadAuth)');

    const connectPostLoad = sliceBetween('} catch (postLoadErr) {', 'const reloadedStale =');
    expect(connectPostLoad).toContain('breadCannotSignMessage(postLoadErr, lacksBreadAuth)');

    const connectPostCommit2 = sliceBetween('toast.success("Account loaded from Guardian");', '} finally {');
    expect(connectPostCommit2).toContain('breadCannotSignMessage(postCommitErr, lacksBreadAuth)');

    const syncBody = sliceBetween('const syncAccount = useCallback(', 'const handleSync = useCallback(');
    expect(syncBody).toContain('breadCannotSignMessage(err, breadLacksDedicatedRequests("auth"))');

    const runCreateBody = sliceBetween('const runProposalCreation = useCallback(', 'const handleCreateAddSignerProposal = useCallback(');
    expect(runCreateBody).toContain('breadCannotSignMessage(err, breadLacksDedicatedRequests("auth"))');
    expect(runCreateBody).toContain('!(err instanceof UserFacingError)');

    const signBody = sliceBetween('const handleSignProposal = useCallback(', 'const loadedAccountId =');
    expect(signBody).toContain('authPhase === "auth" || hasGuardianHttpError(err)');
    expect(signBody).toContain('? lacksAuth');
    expect(signBody).toContain(': lacksAuth || breadLacksDedicatedRequests("proposal")');

    const execBody = sliceBetween('const handleExecuteProposal = useCallback(', 'const unlockAccount = useCallback(');
    expect(execBody).toContain('breadCannotSignMessage(e, breadLacksDedicatedRequests("auth"))');

    const offlineBody = sliceBetween('const handleSignProposalOffline = useCallback(', 'const handleImportProposal = useCallback(');
    expect(offlineBody).toContain('classifyWalletError(e, { breadLacksDedicatedRequests: breadLacksDedicatedRequests("proposal") })');

    const checkNotesBody = sliceBetween('latestPrivateNotes: () =>', 'committedAt:');
    expect(checkNotesBody).toContain('breadCannotSignMessage(err, breadLacksAuthRef.current())');
    const checkNotesDeps = sliceBetween('const checkPrivateNotes = useCallback(', 'ensurePrivateNotesClearRef.current =');
    expect(checkNotesDeps).toContain('[deliverPendingNotes],');

    const releaseBody = sliceBetween('const releaseLock = useCallback(', 'const handleExecuteProposal = useCallback(');
    expect(releaseBody).toContain('breadCannotSignMessage(err, breadLacksDedicatedRequests("auth"))');

    const cancelBody = sliceBetween('const handleCancelProposal = useCallback(', 'const handleHideProposal = useCallback(');
    expect(cancelBody).toContain('breadCannotSignMessage(err, lacksBreadAuth)');
    expect(cancelBody).toContain('breadCannotSignMessage(err, breadLacksDedicatedRequests("auth"))');
  });
});
