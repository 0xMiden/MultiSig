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
    expect(innerCreateCatch).toContain('const olderBreadMsg = breadCannotSignMessage(guardianErr, lacksBreadAuth);');
    expect(innerCreateCatch).toMatch(/setError\(\s*olderBreadMsg\s*\?\?/);
    expect(innerCreateCatch).toContain('if (olderBreadMsg) return false;');

    const handleLoadBody = sliceBetween('console.error("Loading the account failed", err);', '} finally {');
    expect(handleLoadBody).toContain('const olderBreadMsg = err instanceof UserFacingError');
    expect(handleLoadBody).toContain('breadCannotSignMessage(err, breadLacksDedicatedRequests("auth"))');
    expect(handleLoadBody).toContain('setError(olderBreadMsg);');
    expect(handleLoadBody).toContain('throw olderBreadMsg && !(err instanceof UserFacingError) ? new UserFacingError(olderBreadMsg) : err;');

    expect(source).toContain('classifyError: (err) => breadCannotSignMessage(err, breadLacksAuthRef.current())');

    const retryBody = sliceBetween('const retryGuardianRegistration = useCallback(', 'const retryProposalVerification = useCallback(');
    expect(retryBody).toMatch(/setError\(\s*breadCannotSignMessage\(result\.error, breadLacksDedicatedRequests\("auth"\)\)\s*\?\?/);

    const connectBody = sliceBetween('const lacksBreadAuth = breadLacksDedicatedRequests("auth");', 'let refreshed:');
    expect(connectBody).toMatch(/const breadMsg = breadCannotSignMessage\(prepErr, lacksBreadAuth\);\s*if \(breadMsg\) return fail\(breadMsg\);/);
    expect(connectBody).toMatch(/const breadMsg = breadCannotSignMessage\(registerErr, lacksBreadAuth\);\s*if \(breadMsg\) return fail\(breadMsg\);/);
    expect(connectBody).toMatch(/const breadMsg = breadCannotSignMessage\(loadErr, lacksBreadAuth\);\s*if \(breadMsg\) return fail\(breadMsg\);/);
    expect(connectBody).toMatch(/const warning = breadCannotSignMessage\(postCommitErr, lacksBreadAuth\)\s*\?\?/);
    expect(connectBody).toMatch(/const warning = breadCannotSignMessage\(refreshErr, lacksBreadAuth\)\s*\?\?/);

    const connectPostLoad = sliceBetween('} catch (postLoadErr) {', 'const reloadedStale =');
    expect(connectPostLoad).toMatch(/const breadMsg = breadCannotSignMessage\(postLoadErr, lacksBreadAuth\);\s*if \(breadMsg\) return fail\(breadMsg\);/);

    const connectPostCommit2 = sliceBetween('toast.success("Account loaded from Guardian");', '} finally {');
    expect(connectPostCommit2).toMatch(/const warning = breadCannotSignMessage\(postCommitErr, lacksBreadAuth\)\s*\?\?/);

    const syncBody = sliceBetween('const syncAccount = useCallback(', 'const handleSync = useCallback(');
    expect(syncBody).toMatch(/setError\(\s*breadCannotSignMessage\(err, breadLacksDedicatedRequests\("auth"\)\)\s*\?\?/);

    const runCreateBody = sliceBetween('const runProposalCreation = useCallback(', 'const handleCreateAddSignerProposal = useCallback(');
    expect(runCreateBody).toContain('authPhase === "auth" || hasGuardianHttpError(err)');
    expect(runCreateBody).toContain('? lacksAuth');
    expect(runCreateBody).toContain(': lacksAuth || breadLacksDedicatedRequests("proposal")');
    expect(runCreateBody).toContain('pendingCandidate || err instanceof UserFacingError');
    expect(runCreateBody).toMatch(/olderBreadMsg \?\? describeExecutionError/);

    const signBody = sliceBetween('const handleSignProposal = useCallback(', 'const loadedAccountId =');
    expect(signBody).toContain('authPhase === "auth" || hasGuardianHttpError(err)');
    expect(signBody).toContain('? lacksAuth');
    expect(signBody).toContain(': lacksAuth || breadLacksDedicatedRequests("proposal")');

    const execBody = sliceBetween('const handleExecuteProposal = useCallback(', 'const unlockAccount = useCallback(');
    expect(execBody).toMatch(/breadCannotSignMessage\(e, breadLacksDedicatedRequests\("auth"\)\)\s*\?\? describeExecutionError/);

    const offlineBody = sliceBetween('const handleSignProposalOffline = useCallback(', 'const handleImportProposal = useCallback(');
    expect(offlineBody).toContain('classifyWalletError(e, { breadLacksDedicatedRequests: breadLacksDedicatedRequests("proposal") })');

    const checkNotesBody = sliceBetween('latestPrivateNotes: () =>', 'committedAt:');
    expect(checkNotesBody).toMatch(/const breadMsg = breadCannotSignMessage\(err, breadLacksAuthRef\.current\(\)\);\s*if \(breadMsg\) throw new UserFacingError\(breadMsg\);/);
    const checkNotesDeps = sliceBetween('const checkPrivateNotes = useCallback(', 'ensurePrivateNotesClearRef.current =');
    expect(checkNotesDeps).toContain('[deliverPendingNotes],');

    const releaseBody = sliceBetween('const releaseLock = useCallback(', 'const handleExecuteProposal = useCallback(');
    expect(releaseBody).toMatch(/setError\(\s*breadCannotSignMessage\(err, breadLacksDedicatedRequests\("auth"\)\)\s*\?\?/);

    const cancelBody = sliceBetween('const handleCancelProposal = useCallback(', 'const handleHideProposal = useCallback(');
    expect(cancelBody).toContain('classifyError: (err) => breadCannotSignMessage(err, lacksBreadAuth)');
    expect(cancelBody).toMatch(/toast\.error\(\s*breadCannotSignMessage\(err, breadLacksDedicatedRequests\("auth"\)\)\s*\?\?/);
  });
});
