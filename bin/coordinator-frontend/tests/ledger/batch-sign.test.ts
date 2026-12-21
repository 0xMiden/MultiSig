import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { batchSignDisabled, selectSignableIds, signEach, withProposalSignLock } from '../../src/lib/batchSign';
import { createOperationLock } from '../../src/lib/proposalActions';

function findJsxOpeningTag(source: string, needle: string): string {
  const matchIdx = source.indexOf(needle);
  expect(matchIdx).toBeGreaterThanOrEqual(0);
  const start = source.lastIndexOf('<button', matchIdx);
  expect(start).toBeGreaterThanOrEqual(0);
  let i = start;
  let braceDepth = 0;
  let quote: '"' | "'" | null = null;
  while (i < source.length) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth -= 1;
    } else if (ch === '>' && braceDepth === 0) {
      return source.slice(start, i + 1);
    }
    i += 1;
  }
  throw new Error(`Unterminated JSX tag containing ${needle}`);
}

function hasDisabledJsxProp(openingTag: string): boolean {
  // Strip quoted strings and brace expressions so className="disabled:opacity-50" does not match.
  let out = '';
  let i = 0;
  let braceDepth = 0;
  let quote: '"' | "'" | null = null;
  while (i < openingTag.length) {
    const ch = openingTag[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
    } else if (braceDepth > 0) {
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth -= 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      braceDepth = 1;
    } else {
      out += ch;
    }
    i += 1;
  }
  return /(?:^|\s)disabled(?:\s*=|\s|\/?>)/.test(out);
}

describe('signEach', () => {
  it('reads cross-realm rejection objects via errorTextOrFallback instead of [object Object]', async () => {
    const result = await signEach(['a', 'b', 'c', 'd', 'e', 'f'], async (id) => {
      if (id === 'a') throw { message: 'User rejected the request', code: 'USER_REJECTED' };
      if (id === 'b') throw {};
      if (id === 'c') throw '';
      if (id === 'd') throw '   ';
      if (id === 'e') throw null;
      throw undefined;
    });
    expect(result.failed).toEqual([
      { id: 'a', message: 'User rejected the request (USER_REJECTED)' },
      { id: 'b', message: 'Unknown error' },
      { id: 'c', message: 'Unknown error' },
      { id: 'd', message: 'Unknown error' },
      { id: 'e', message: 'Unknown error' },
      { id: 'f', message: 'Unknown error' },
    ]);
  });

  it('keeps each failure and its reason when later items succeed', async () => {
    const result = await signEach(['a', 'b', 'c'], async (id) => {
      if (id === 'a') throw new Error('Ledger rejected');
      if (id === 'b') throw 'Guardian unavailable';
    });
    expect(result.signed).toEqual(['c']);
    expect(result.failed).toEqual([
      { id: 'a', message: 'Ledger rejected' },
      { id: 'b', message: 'Guardian unavailable' },
    ]);
  });

  it('signs in order, one at a time', async () => {
    const order: string[] = [];
    await signEach(['x', 'y'], async (id) => { order.push(`start ${id}`); await Promise.resolve(); order.push(`end ${id}`); });
    expect(order).toEqual(['start x', 'end x', 'start y', 'end y']);
  });

  it('stops before signing subsequent items when shouldContinue returns false', async () => {
    const seen: string[] = [];
    let keepGoing = true;
    const result = await signEach(
      ['a', 'b', 'c'],
      async (id) => {
        seen.push(id);
        if (id === 'a') keepGoing = false;
      },
      { shouldContinue: () => keepGoing },
    );
    expect(seen).toEqual(['a']);
    expect(result).toEqual({ signed: ['a'], failed: [] });
  });

  it('runs sequential signing through withProposalSignLock and records mid-flight account changes as failures', async () => {
    const lock = createOperationLock();
    let current = true;
    const ok = await signEach(['a', 'b'], (id) =>
      withProposalSignLock(
        lock,
        `sign:${id}`,
        {
          isBlocked: () => false,
          isCurrent: () => current,
          busyError: () => new Error('busy'),
          changedError: () => new Error('Account changed while signing'),
        },
        async () => {
          await Promise.resolve();
        },
      ),
    );
    expect(ok).toEqual({ signed: ['a', 'b'], failed: [] });
    expect(lock.holder).toBeNull();

    // Blocked or already-held lock rejects and never steals the holder.
    expect(lock.tryAcquire('sync')).toBe(true);
    await expect(
      withProposalSignLock(
        lock,
        'sign:c',
        {
          isBlocked: () => false,
          isCurrent: () => true,
          busyError: () => new Error('busy'),
          changedError: () => new Error('changed'),
        },
        async () => 'nope',
      ),
    ).rejects.toThrow('busy');
    expect(lock.holder).toBe('sync');
    lock.release('sync');

    // Account cleared/changed before the guarded sign runs fails instead of reporting signed.
    current = false;
    const switched = await signEach(['a'], (id) =>
      withProposalSignLock(
        lock,
        `sign:${id}`,
        {
          isBlocked: () => false,
          isCurrent: () => current,
          busyError: () => new Error('busy'),
          changedError: () => new Error('Account changed while signing'),
        },
        async () => 'should-not-run',
      ),
    );
    expect(switched).toEqual({ signed: [], failed: [{ id: 'a', message: 'Account changed while signing' }] });
    expect(lock.holder).toBeNull();
  });
});

describe('MultisigContext and login page session guards', () => {
  it('enforces opLock, refreshAccount-before-commit, boolean create/load, and post-await currency guards', () => {
    const ctx = readFileSync(new URL('../../src/contexts/MultisigContext.tsx', import.meta.url), 'utf8');
    const createPage = readFileSync(new URL('../../src/app/login/createNewAccount/page.tsx', import.meta.url), 'utf8');
    const loadPage = readFileSync(new URL('../../src/app/login/loadExistingAccount/page.tsx', import.meta.url), 'utf8');

    expect(ctx).not.toContain('const shouldLock = activeMs !== null;');
    expect(ctx).toContain('const isStartupConnect = clientParam !== undefined && activeMs === null;');
    expect(ctx).toContain('const lockId = isStartupConnect ? "connect-guardian-startup" : "connect-guardian";');
    expect(ctx).toContain('const blockedByStart = !isStartupConnect && (creatingRef.current || loadingAccountRef.current);');
    expect(ctx).toMatch(/const staleConnect = \(\) =>\s*guardianConnectRun\.current !== connectRun\s*\|\| multisigRef\.current !== activeMs\s*\|\| \(!isStartupConnect && \(creatingRef\.current \|\| loadingAccountRef\.current\)\);/);
    expect(ctx).toContain('setStartupGuardianConnecting(isStartupConnect);');
    expect(ctx).toContain('setStartupGuardianConnecting(false);');
    expect(ctx).toMatch(/startupGuardianConnecting:\s*boolean;/);
    expect(ctx).toMatch(/if \(creatingRef\.current \|\| loadingAccountRef\.current \|\| \(opLock\.current\.holder !== null && opLock\.current\.holder !== "connect-guardian-startup"\)\) \{[\s\S]{0,160}throw new UserFacingError\(msg\);\s*\}\s*const myStartRun = \+\+accountStartRun\.current;\s*const myCreateRun = \+\+createRun\.current;/);
    expect(ctx).toMatch(/if \(creatingRef\.current \|\| loadingAccountRef\.current \|\| \(opLock\.current\.holder !== null && opLock\.current\.holder !== "connect-guardian-startup"\)\) \{[\s\S]{0,160}throw new UserFacingError\(msg\);\s*\}\s*const myStartRun = \+\+accountStartRun\.current;\s*const myLoadRun = \+\+loadRun\.current;/);
    expect(ctx).toMatch(/if \(!opLock\.current\.tryAcquire\("create"\)\) throw new UserFacingError\("Another account operation is still running; try again once it finishes\."\);\s*lockAcquired = true;\s*const \{ multisigClient, guardianCommitment, midenClient \} = ready;\s*clearLoadedAccount\(\);/);
    expect(ctx).toMatch(/if \(!opLock\.current\.tryAcquire\("load"\)\) throw new UserFacingError\("Another account operation is still running; try again once it finishes\."\);\s*lockAcquired = true;\s*const \{ multisigClient, midenClient \} = ready;[\s\S]{0,160}clearLoadedAccount\(\);/);
    expect(ctx.match(/setMidenClient\(client\);/g)?.length).toBe(1);
    const disconnectFn = ctx.slice(ctx.indexOf('const handleDisconnect = useCallback('), ctx.indexOf('const connectMidenWallet = useCallback('));
    expect(disconnectFn).toMatch(/if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\)/);
    expect(disconnectFn).toContain('[walletSource, disconnectLedger, accountOperationBusy, clearLoadedAccount]');
    const signerChip = readFileSync(new URL('../../src/components/SignerChip.tsx', import.meta.url), 'utf8');
    expect(signerChip).toContain('<SignerAccounts signer={ledger.signer} guardianUrl={guardianUrl} busy={accountOperationBusy} copied={copied} onCopy={copy} />');
    expect(signerChip).toContain('<SessionStatus state={guardianSession} busy={accountOperationBusy} onStart={() => void startGuardianSession()} />');
    const startSessionTag = findJsxOpeningTag(signerChip, 'onClick={onStart}');
    expect(hasDisabledJsxProp(startSessionTag)).toBe(true);
    expect(startSessionTag).toContain('disabled={busy}');
    expect(findJsxOpeningTag(signerChip, 'onClick={() => void find()}')).toContain('disabled={state.status === "loading" || busy}');
    const signerFindStart = signerChip.indexOf('const find = async () => {');
    const signerFindFn = signerChip.slice(signerFindStart, signerChip.indexOf('return (', signerFindStart));
    expect(signerFindFn).toMatch(/runAccountAction\("lookup-signer-accounts",\s*async \(\) => \{\s*const gen = \+\+lookupGenRef\.current;/);
    expect(signerFindFn).toMatch(/if \(lookupGenRef\.current === gen\) setState\(\{ status: "ready", accounts \}\);/);
    expect(signerFindFn).toMatch(/if \(lookupGenRef\.current === gen\) setState\(\{ status: "error"/);
    expect(signerFindFn).not.toContain('setState({ status: "idle" })');
    expect(ctx).toContain('const [walletActionBusy, setWalletActionBusy] = useState(false);');
    expect(ctx).toMatch(/const accountOperationBusy = [\s\S]{0,360}\|\| walletActionBusy/);
    expect(ctx).toMatch(/runAccountAction:\s*<T>\(lockId: string, run: \(\) => Promise<T>, opts\?: \{ silent\?: boolean \}\) => Promise<\{ ok: true; value: T \} \| \{ ok: false \}>;/);
    const runAccountActionFn = ctx.slice(ctx.indexOf('const runAccountAction = useCallback('), ctx.indexOf('// A sync that fails on the nonce'));
    expect(runAccountActionFn).toContain('opts?: { silent?: boolean }');
    expect(runAccountActionFn).toMatch(/if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| !opLock\.current\.tryAcquire\(lockId\)\) \{\s*if \(!opts\?\.silent\) toast\.error\([\s\S]{0,160}\);\s*return \{ ok: false \};\s*\}/);
    expect(runAccountActionFn).toMatch(/setWalletActionBusy\(true\);\s*try \{\s*return \{ ok: true, value: await run\(\) \};\s*\} finally \{\s*opLock\.current\.release\(lockId\);\s*setWalletActionBusy\(false\);\s*\}/);
    expect(runAccountActionFn).toMatch(/\},\s*\[accountOperationBusy\]\);/);
    const startSessionFn = ctx.slice(ctx.indexOf('const startGuardianSession = useCallback('), ctx.indexOf('/** Logout:'));
    expect(startSessionFn).toMatch(/runAccountAction\("start-session", async \(\) => \{\s*const currentMs = multisigRef\.current;/);
    expect(startSessionFn).toContain('await openGuardianSession(guardian, walletSigner, guardianUrlRef.current);');
    const startSessionDeps = startSessionFn.match(/\},\s*\[([\s\S]*?)\]\);/)?.[1] ?? '';
    expect(startSessionDeps).toContain('runAccountAction');
    expect(startSessionDeps).not.toMatch(/\bmultisig\b|\bguardianUrl\b/);
    expect(ctx).toMatch(/const connectMidenWallet = useCallback\(async \(\) => \{\s*await startMidenWalletConnect\(\{ silent: false \}\);\s*\}, \[startMidenWalletConnect\]\);/);
    const disconnectWalletFn = ctx.slice(ctx.indexOf('const disconnectMidenWallet = useCallback('), ctx.indexOf('const openParaModal = useCallback('));
    expect(disconnectWalletFn).toMatch(/autoConnectAttempted\.current = true;\s*if \(opLock\.current\.holder === "connect-wallet"\) \{\s*if \(!walletConnectCtrl\.cancel\(\)\) return;\s*void disconnectMidenWalletRaw\(\)\.catch\([\s\S]{0,40}\);\s*setMidenWalletAdapter\(/);
    expect(disconnectWalletFn).toMatch(/runAccountAction\("disconnect-wallet", async \(\) => \{\s*try \{\s*await withTimeout\(disconnectMidenWalletRaw\(\), 2_000, "Bread disconnect timed out"\);\s*\} catch \(err\) \{\s*toast\.error\(classifyWalletError\(err\)\);\s*\} finally \{[\s\S]{0,220}setMidenWalletAdapter\(\s*new MidenWalletAdapter\(\{ appName: "Miden Multisig" \}\),\s*\);\s*\}\s*\}\);/);
    const startConnectFn = ctx.slice(ctx.indexOf('const startMidenWalletConnect = useCallback('), ctx.indexOf('const connectMidenWallet = useCallback('));
    expect(startConnectFn).toMatch(/runAccountAction\("connect-wallet", async \(\) => \{\s*autoConnectAttempted\.current = true;\s*const outcome = await walletConnectCtrl\.start\(connectMidenWalletRaw,/);
    // The silent connect is bounded, and a timed-out attempt's adapter is dropped like a cancelled one.
    expect(startConnectFn).toMatch(/timeoutMs: opts\.silent \? SILENT_WALLET_CONNECT_TIMEOUT_MS : undefined,/);
    expect(startConnectFn).toMatch(/if \(outcome === "timeout"\) \{[\s\S]{0,160}void disconnectMidenWalletRaw\(\)\.catch\([\s\S]{0,40}\);\s*setMidenWalletAdapter\(new MidenWalletAdapter\(/);
    expect(ctx).toMatch(/connectingMidenWallet:\s*boolean;/);
    expect(ctx.slice(ctx.indexOf('const value = useMemo('))).toMatch(/connectingMidenWallet,[\s\S]*\}\),\s*\[[\s\S]*connectingMidenWallet,/);
    const useMidenWalletSrc = readFileSync(new URL('../../src/hooks/useMidenWallet.ts', import.meta.url), 'utf8');
    expect(useMidenWalletSrc).toContain('const adapterGen = ++adapterGenRef.current;');
    for (const [start, end] of [
      ['const handleConnect = (address: string) => {', 'const handleDisconnect = () => {'],
      ['const handleDisconnect = () => {', 'const handleError = (err: unknown) => {'],
      ['const handleError = (err: unknown) => {', "adapter.on('connect', handleConnect);"],
    ] as const) {
      const handler = useMidenWalletSrc.slice(useMidenWalletSrc.indexOf(start), useMidenWalletSrc.indexOf(end));
      expect(handler).toContain('if (adapterGenRef.current !== adapterGen) return;');
    }
    expect(useMidenWalletSrc).toMatch(/if \(connectAttemptRef\.current === attempt && adapterGenRef\.current === adapterGen\) connectingRef\.current = false;/);
    expect(useMidenWalletSrc).toMatch(/const disconnect = useCallback\(async \(\) => \{\s*if \(!adapter\) return;\s*adapterGenRef\.current \+= 1;\s*connectAttemptRef\.current \+= 1;\s*connectingRef\.current = false;\s*setConnectError\(null\);\s*setSession\(\{[\s\S]{0,140}connected:\s*false[\s\S]{0,120}\}\);\s*await adapter\.disconnect\(\);/);
    const openParaModalFn = ctx.slice(ctx.indexOf('const openParaModal = useCallback('), ctx.indexOf('// What consumers see:'));
    expect(openParaModalFn).toMatch(/if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\) \{[\s\S]{0,160}return;\s*\}\s*setParaModalOpen\(true\);/);
    expect(openParaModalFn).toMatch(/\},\s*\[accountOperationBusy\]\);/);
    const autoConnectEffect = ctx.match(/const autoConnectAttempted = useRef\(false\);\s*useEffect\(\(\) => \{[\s\S]*?\}, \[[\s\S]*?\]\);/)?.[0] ?? '';
    expect(autoConnectEffect).toMatch(/clientStartup\.phase !== "ready"\s*\|\|\s*autoConnectAttempted\.current\s*\|\|\s*accountOperationBusy\s*\|\|\s*creatingRef\.current\s*\|\|\s*loadingAccountRef\.current\s*\|\|\s*opLock\.current\.holder !== null/);
    expect(autoConnectEffect).toMatch(/const savedSource = localStorage\.getItem\("currentWalletSource"\);\s*if \(savedSource !== "miden-wallet" \|\| midenWalletConnectedRef\.current\) \{\s*autoConnectAttempted\.current = true;\s*return;\s*\}/);
    expect(autoConnectEffect).toContain('void startMidenWalletConnect({ silent: true });');
    const autoConnectDeps = autoConnectEffect.match(/\},\s*\[([\s\S]*?)\]\);/)?.[1] ?? '';
    expect(autoConnectDeps).toContain('clientStartup.phase');
    expect(autoConnectDeps).toContain('accountOperationBusy');
    expect(autoConnectDeps).toContain('startMidenWalletConnect');
    const sendPrivateFn = ctx.slice(ctx.indexOf('const handleSendPrivateNote = useCallback('), ctx.indexOf('const resetPrivateSendProgress = useCallback('));
    expect(sendPrivateFn).toMatch(/if \(creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\)\s*throw new UserFacingError\(/);
    expect(sendPrivateFn.indexOf('opLock.current.holder !== null')).toBeLessThan(sendPrivateFn.indexOf('++privateSendRunRef.current'));
    expect(sendPrivateFn.indexOf('++privateSendRunRef.current')).toBeLessThan(sendPrivateFn.indexOf('setPrivateSendProgress('));
    expect(sendPrivateFn).toMatch(/if \(privateSendRunRef\.current === run\) \{\s*setPrivateSendProgress\(multisigRef\.current === startMs \? \(prev\) => \(\{ \.\.\.prev, step: "done" \}\) : IDLE_PRIVATE_SEND\);/);
    expect(sendPrivateFn).toMatch(/catch \(err\) \{\s*if \(privateSendRunRef\.current === run\) \{[\s\S]{0,160}setPrivateSendProgress\(multisigRef\.current === startMs \? \(prev\) => \(\{ \.\.\.prev, step: "error", error: message \}\) : IDLE_PRIVATE_SEND\);/);
    expect(ctx.match(/privateSendRunRef\.current \+= 1;\s*setPrivateSendProgress\(IDLE_PRIVATE_SEND\);/g)?.length).toBe(3);
    const directAdminFn = ctx.slice(ctx.indexOf('const handleDirectAdminAction = useCallback('), ctx.indexOf('// Creates the private send proposal only.'));
    expect(directAdminFn).toMatch(/const outcome = await runAccountAction\("direct-admin", async \(\) => \{[\s\S]*?\}, \{ silent: true \}\);/);
    expect(directAdminFn).toMatch(/if \(!outcome\.ok\) throw new UserFacingError\(/);
    expect(directAdminFn).toContain('return outcome.value;');
    expect(directAdminFn.match(/\},\s*\[([\s\S]*?)\],?\s*\);/)?.[1] ?? '').toContain('runAccountAction');
    const adminActionCard = readFileSync(new URL('../../src/app/dashboard/admin/components/AdminActionCard.tsx', import.meta.url), 'utf8');
    expect(adminActionCard).toContain('executionErrorMessage(');
    expect(adminActionCard).toMatch(/submitGuard\.run\(async \(\) => \{/);
    expect(adminActionCard).toMatch(/if \(run === continueRun\.current\) setCheckingGuardrails\(false\);/);
    const senderChangedEffect = adminActionCard.slice(
      adminActionCard.indexOf('if (!senderChanged || submitting) return;'),
      adminActionCard.indexOf('}, [senderChanged, submitting, step]);'),
    );
    expect(senderChangedEffect).toMatch(/if \(!senderChanged \|\| submitting\) return;[\s\S]*continueRun\.current \+= 1;\s*setCheckingGuardrails\(false\);/);
    const reviewStep = adminActionCard.slice(adminActionCard.indexOf("step === 'review'"));
    expect(findJsxOpeningTag(reviewStep, 'onClick={reset}')).toContain('disabled={submitting || accountOperationBusy}');
    expect(findJsxOpeningTag(adminActionCard, 'void handleContinue()')).toContain('disabled={checkingGuardrails || accountOperationBusy}');
    expect(findJsxOpeningTag(adminActionCard, 'void handleSubmit()')).toContain('disabled={submitting || accountOperationBusy}');
    const adminFundingCard = readFileSync(new URL('../../src/app/dashboard/admin/components/AdminFundingCard.tsx', import.meta.url), 'utf8');
    expect(adminFundingCard).toContain("executionErrorMessage(err, 'Could not create the threshold proposal')");
    expect(adminFundingCard).toMatch(/requestGuard\.run\(async \(\) => \{/);
    const receiveModal = readFileSync(new URL('../../src/app/dashboard/home/components/ReceiveModal.tsx', import.meta.url), 'utf8');
    expect(receiveModal).toContain("executionErrorMessage(error, 'Failed to create the receive proposal')");
    expect(receiveModal).toMatch(/claimGuard\.run\(async \(\) => \{/);
    expect(receiveModal).not.toContain('onClick={onClose}');
    expect(receiveModal.match(/onClick=\{handleClose\}/g)?.length).toBe(3);
    expect(receiveModal).not.toMatch(/selectedNoteIds\.(includes|length)\b/);
    expect(receiveModal).toMatch(/const claimedIds = effectiveSelectedIds;/);
    expect(receiveModal).toMatch(/mountedRef\.current\s*&& openRef\.current\s*&& claimRunRef\.current === run\s*&& accountIdRef\.current === startAccountId/);
    expect(receiveModal).toMatch(/if \(isCurrent\(\)\) \{\s*setSelectedNoteIds\(\[\]\);\s*onClose\(\);\s*\} else if \(mountedRef\.current && accountIdRef\.current === startAccountId\)/);
    expect(receiveModal).toMatch(/catch \(error\) \{\s*if \(isCurrent\(\)\) \{\s*toast\.error\(executionErrorMessage\(/);
    expect(receiveModal.match(/disabled=\{creatingProposal \|\| accountOperationBusy\}/g)?.length).toBe(2);
    const sendModal = readFileSync(new URL('../../src/app/dashboard/home/components/SendModal.tsx', import.meta.url), 'utf8');
    expect(sendModal).not.toContain('onClick={onClose}');
    expect(sendModal).toMatch(/submitGuard\.run\(async \(\) => \{\s*if \(success \|\| privateSendProgress\.step === "done"\) return;\s*setError\(null\);\s*if \(privateSendProgress\.step === "error"\) resetPrivateSendProgress\(\);/);
    expect(sendModal).toMatch(/closeAndReset = useCallback\(\(\) => \{\s*submitRunRef\.current \+= 1;\s*setSuccess\(false\);\s*setError\(null\);\s*resetPrivateSendProgress\(\);/);
    expect(sendModal).toMatch(/if \(open\) return;\s*submitRunRef\.current \+= 1;\s*setSuccess\(false\);\s*setError\(null\);\s*resetPrivateSendProgress\(\);/);
    expect(sendModal).toMatch(/submitRunRef\.current \+= 1;\s*setSuccess\(false\);\s*setError\(null\);\s*setFormData\(\{ recipientId: "", amount: "", faucetId: "" \}\);\s*setIsPrivate\(false\);\s*resetPrivateSendProgress\(\);\s*\}, \[accountId, resetPrivateSendProgress\]\);/);
    expect(sendModal).toMatch(/if \(!open \|\| \(!success && privateSendProgress\.step !== "done"\)\) return;\s*const timer = setTimeout\(\(\) => \{[\s\S]{0,120}closeAndResetRef\.current\(\);\s*\}, 1500\);\s*return \(\) => clearTimeout\(timer\);/);
    expect(sendModal).toMatch(/if \(openRef\.current && submitRunRef\.current === run && accountIdRef\.current === startAccountId\) \{\s*setSuccess\(true\);/);
    expect(sendModal).toMatch(/catch \(err\) \{\s*if \(openRef\.current && submitRunRef\.current === run && accountIdRef\.current === startAccountId\) \{\s*setError\(/);
    expect(sendModal).toMatch(/error \|\| \(isPrivate \? privateSendProgress\.error : null\)/);
    expect(sendModal).toMatch(/disabled=\{accountOperationBusy \|\| creatingProposal \|\| success \|\| privateSendProgress\.step === "done"/);
    expect(createPage).toMatch(/createGuard\.run\(async \(\) => \{/);
    expect(loadPage).toMatch(/loadGuard\.run\(async \(\) => \{/);
    const bannerSrc = readFileSync(new URL('../../src/app/dashboard/components/AccountStatusBanner.tsx', import.meta.url), 'utf8');
    expect(bannerSrc).toMatch(/registerGuard\.run\(async \(\) => \{/);
    expect(ctx).toMatch(/catch \(err\) \{\s*if \(staleConnect\(\)\) \{\s*restoreConnecting\(\);/);
    expect(createPage).toContain('isCreating ||');
    expect(createPage).toContain('creating ||');
    expect(createPage).toContain('loadingAccount ||');
    expect(createPage).toContain('(accountOperationBusy && !startupGuardianConnecting)');
    expect(loadPage).toContain('disabled={loadingAccount || creating || (accountOperationBusy && !startupGuardianConnecting)}');
    expect(ctx).toMatch(/const \[guardianUrl, setGuardianUrlState\] = useState\(GUARDIAN_ENDPOINT\);\s*const guardianUrlRef = useRef\(guardianUrl\);\s*guardianUrlRef\.current = guardianUrl;\s*const setGuardianUrl = useCallback\(\(url: string\) => \{\s*guardianUrlRef\.current = url;\s*setGuardianUrlState\(url\);\s*\}, \[\]\);/);
    expect(ctx).toContain('const previousGuardianUrl = guardianUrlRef.current;');
    expect(ctx).toContain('url === previousGuardianUrl,');
    expect(ctx).toContain('if (multisigClient && url !== previousGuardianUrl) {');
    expect(ctx).toContain('const connected = await connectToGuardianRef.current(guardianUrlRef.current, client);');
    expect(ctx).toMatch(/const commitGuardianClient = \(\) => \{\s*clientPartsRef\.current = mc && msClient && commitment/);
    expect(ctx).toMatch(/clientPartsRef\.current = null;\s*setGuardianStatus\("error"\);/);
    expect(ctx).toMatch(/if \(!\(await waitUntilLockFree\(opLock\.current, \(\) => startupRunRef\.current !== run\)\)\) return;\s*if \(shouldRunStartupGuardianConnect\(\{ hasClientParts: clientPartsRef\.current !== null, hasActiveAccount: multisigRef\.current !== null \}\)\) \{/);
    expect(ctx).toMatch(/if \(startupRunRef\.current === run\) \{\s*startingClientRef\.current = false;\s*setGeneratingSigner\(false\);\s*setStartupBuilding\(false\);\s*\}\s*\}\s*\}, \[\]\);/);
    expect(ctx).toMatch(/const handleCreate = useCallback\([\s\S]{0,600}!guardianUrlRef\.current\.trim\(\)/);
    expect(ctx).toMatch(/const handleLoad = useCallback\([\s\S]{0,400}!guardianUrlRef\.current\.trim\(\)/);
    expect(ctx).toContain('const noteIdHex = resolveAdminNoteId(built.recipe);');
    expect(ctx).not.toContain('Note.deserialize(buildAdminNoteBytes(built.recipe))');
    expect(ctx).toMatch(/const startClient = useCallback\(async \(\) => \{\s*if \(startingClientRef\.current\) return;\s*startingClientRef\.current = true;\s*const run = \+\+startupRunRef\.current;/);
    expect(ctx).toMatch(/finally \{\s*if \(startupRunRef\.current === run\) \{\s*startingClientRef\.current = false;\s*setGeneratingSigner\(false\);\s*setStartupBuilding\(false\);\s*\}\s*\}/);
    const schemeFn = ctx.slice(ctx.indexOf('const setLocalKeyScheme = useCallback('), ctx.indexOf('const activeCommitment = useMemo('));
    expect(schemeFn).toMatch(/if \(multisig \|\| multisigRef\.current\)/);
    expect(schemeFn).toMatch(/if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\)/);
    expect(schemeFn).toMatch(/\},\s*\[multisig,\s*accountOperationBusy\]\);/);
    const postLoadSliceStart = ctx.indexOf('refreshed = await refreshAccount(reloadedMs');
    const postLoadSlice = ctx.slice(postLoadSliceStart, ctx.indexOf('commitMultisig(reloadedMs);', postLoadSliceStart) + 'commitMultisig(reloadedMs);'.length);
    const plCatch = postLoadSlice.indexOf('} catch (postLoadErr) {');
    const plStale = postLoadSlice.indexOf('if (staleConnect()) return', plCatch);
    const plFail = postLoadSlice.indexOf('return fail(`Failed to load account from Guardian:', plStale);
    const plGuard = postLoadSlice.indexOf('if (staleConnect()) return', plFail);
    const plLedger = postLoadSlice.indexOf('if (ledgerChanged()) return', plGuard);
    const plNull = postLoadSlice.indexOf('if (!refreshed) return', plLedger);
    const plCommit = postLoadSlice.indexOf('commitGuardianClient();', plNull);
    const plCommitted = postLoadSlice.indexOf('committed = true;', plCommit);
    const plCommitMs = postLoadSlice.indexOf('commitMultisig(reloadedMs);', plCommitted);
    expect(plCatch).toBeGreaterThan(-1);
    expect(plStale).toBeGreaterThan(plCatch);
    expect(plFail).toBeGreaterThan(plStale);
    expect(plGuard).toBeGreaterThan(plFail);
    expect(plLedger).toBeGreaterThan(plGuard);
    expect(plNull).toBeGreaterThan(plLedger);
    expect(plCommit).toBeGreaterThan(plNull);
    expect(plCommitted).toBeGreaterThan(plCommit);
    expect(plCommitMs).toBeGreaterThan(plCommitted);
    expect(ctx).toContain('withProposalSignLock(');
    // Both handleCreate and handleLoad check accountStartRun inside try/finally so creating/loading never leak true.
    expect(ctx).toMatch(/const myCreateRun = \+\+createRun\.current;\s*let lockAcquired = false;\s*commitCreating\(true\);\s*try \{[\s\S]{0,400}if \(accountStartRun\.current !== myStartRun\) return false;/);
    expect(ctx).toMatch(/finally \{\s*if \(lockAcquired\) opLock\.current\.release\("create"\);\s*if \(createRun\.current === myCreateRun\) commitCreating\(false\);\s*\}/);
    expect(ctx).toMatch(/const myLoadRun = \+\+loadRun\.current;\s*let lockAcquired = false;\s*commitLoadingAccount\(true\);\s*try \{[\s\S]{0,400}if \(accountStartRun\.current !== myStartRun\) return false;/);
    expect(ctx).toMatch(/finally \{\s*if \(lockAcquired\) opLock\.current\.release\("load"\);\s*if \(loadRun\.current === myLoadRun\) commitLoadingAccount\(false\);\s*\}/);
    expect(ctx).toMatch(/if \(staleConnect\(\)\) return \{ ok: false, error: "Account changed while connecting to Guardian\." \};\s*if \(ledgerChanged\(\)\) return fail\("Ledger session changed; load the account again\."\);\s*await activeMs\.preservePreSwitchProposalNotes\(\);/);
    expect(ctx).toMatch(/if \(staleConnect\(\)\) return \{ ok: false, error: "Account changed while connecting to Guardian\." \};\s*const breadMsg = breadCannotSignMessage\(registerErr, activeMsLacksBreadAuth\);\s*if \(breadMsg\) return fail\(breadMsg\);\s*return fail\(`Failed to register account on \$\{guardianTargetLabel\(!switchingGuardian\)\}:/);
    const fundingRefDecl = ctx.indexOf('const requestAccountFundingRef = useRef<');
    const connectDecl = ctx.indexOf('const connectToGuardian = useCallback(');
    const fundingDecl = ctx.indexOf('const requestAccountFunding = useCallback(');
    const fundingRefAssign = ctx.indexOf('requestAccountFundingRef.current = requestAccountFunding;');
    expect(fundingRefDecl).toBeGreaterThan(-1);
    expect(fundingRefDecl).toBeLessThan(connectDecl);
    expect(fundingDecl).toBeGreaterThan(connectDecl);
    expect(fundingRefAssign).toBeGreaterThan(fundingDecl);
    const connectDeps = ctx.slice(connectDecl, ctx.indexOf('const connectToGuardianRef = useRef(connectToGuardian);'));
    expect(connectDeps).not.toMatch(/,\s*requestAccountFunding\b/);
    // C-3 & C-7 & C-10: write-side, wiring, and branch-level assertions for guardianSessionPhaseRef/guardianSessionRef, deferSession, and terminal session phase preservation.
    expect(ctx.match(/\bsetGuardianSession\(/g)?.length).toBe(1);
    const resumeEffect = ctx.slice(ctx.indexOf('const guardianSessionPhaseRef = useRef'), ctx.indexOf('const startGuardianSession = useCallback('));
    expect(resumeEffect).toContain('guardianSessionPhaseRef.current = next.phase;');
    expect(resumeEffect).toContain('guardianSessionRef.current = next;');
    expect(resumeEffect).toContain('onState: commitGuardianSession,');
    const startSessionBody = ctx.slice(ctx.indexOf('const startGuardianSession = useCallback('), ctx.indexOf('/** Logout:'));
    expect(startSessionBody).toContain('commitGuardianSession({ phase: "failed"');
    expect(resumeEffect).toMatch(/if \(connectingGuardian \|\| !multisig \|\| !walletSessionKey \|\| sessions\.walletKey !== walletSessionKey\) return;/);
    const endAllIdx = resumeEffect.indexOf('void sessions.endAll();');
    const phaseGuardIdx = resumeEffect.indexOf('if (guardianSessionPhaseRef.current === "failed" || guardianSessionPhaseRef.current === "unsupported" || guardianSessionPhaseRef.current === "ended") return;');
    expect(endAllIdx).toBeGreaterThan(-1);
    expect(phaseGuardIdx).toBeGreaterThan(endAllIdx);
    const resumeDeps = resumeEffect.match(/\},\s*\[([^\]]*connectingGuardian[^\]]*)\]\);/)?.[1] ?? '';
    expect(resumeDeps).toContain('connectingGuardian');
    expect(resumeDeps).not.toContain('guardianSession.phase');
    const guardianSessionSrc = readFileSync(new URL('../../src/lib/guardianSession.ts', import.meta.url), 'utf8');
    expect(guardianSessionSrc).toContain("export const GUARDIAN_NOT_COSIGNER_MESSAGE = 'Guardian does not list this wallet as a cosigner of any account yet.';");
    expect(ctx).toContain('const deferSession = switchingGuardian || wasRegistrationRequired;');
    expect(ctx).toMatch(/if \(!deferSession\) \{\s*await openGuardianSession\(msClient\.guardianClient, clientSigner, url\);\s*preLoadCosignerRejected =\s*guardianSessionRef\.current\.phase === "failed"\s*&& guardianSessionRef\.current\.message === GUARDIAN_NOT_COSIGNER_MESSAGE;/);
    const reloadCommitIdx = ctx.indexOf('commitMultisig(reloadedMs);');
    const reloadPostCommitCatchIdx = ctx.indexOf('} catch (postCommitErr) {', reloadCommitIdx);
    const reloadPostCommit = ctx.slice(reloadCommitIdx, reloadPostCommitCatchIdx);
    expect(reloadPostCommit.match(/if \(reloadedStale\(\)\) return \{ ok: true \};/g)?.length).toBe(5);
    expect(reloadPostCommit.match(/if \(ledgerChanged\(\)\) return warnLedgerChanged\(\);/g)?.length).toBe(5);
    const reloadPostCommitCatch = ctx.slice(reloadPostCommitCatchIdx, ctx.indexOf('} finally {', reloadPostCommitCatchIdx));
    expect(reloadPostCommitCatch).toContain('if (reloadedStale()) return { ok: true };');
    expect(reloadPostCommitCatch).toContain('if (ledgerChanged()) return warnLedgerChanged();');
    expect(reloadPostCommit.indexOf('if (deferSession || preLoadCosignerRejected)')).toBeGreaterThan(-1);
    expect(reloadPostCommit.indexOf('openGuardianSession(msClient.guardianClient, clientSigner, url)')).toBeGreaterThan(reloadPostCommit.indexOf('if (deferSession || preLoadCosignerRejected)'));
    expect(reloadPostCommit.indexOf('openGuardianSession(msClient.guardianClient, clientSigner, url)')).toBeLessThan(reloadPostCommit.indexOf('await watchAccountNotes(mc, reloadedMs.accountId);'));
    expect(reloadPostCommit.indexOf('setGuardianRegistrationRequired(false);')).toBeGreaterThan(-1);
    expect(reloadPostCommit.indexOf('setGuardianRegistrationRequired(false);')).toBeLessThan(reloadPostCommit.indexOf('openGuardianSession(msClient.guardianClient, clientSigner, url)'));
    // C-9: reload post-registration recovery refreshes consumableNotes inside the try guarded by catch (postCommitErr) when wasRegistrationRequired is true.
    const reloadRecoveryIdx = reloadPostCommit.indexOf('await runPostRegistrationRecovery({');
    const reloadNotesGuardIdx = reloadPostCommit.indexOf('if (wasRegistrationRequired) {', reloadRecoveryIdx);
    const reloadNotesIdx = reloadPostCommit.indexOf('const notes = await reloadedMs.getConsumableNotes();', reloadNotesGuardIdx);
    const reloadSetNotesIdx = reloadPostCommit.indexOf('setConsumableNotes(notes);', reloadNotesIdx);
    expect(reloadRecoveryIdx).toBeGreaterThan(-1);
    expect(reloadNotesGuardIdx).toBeGreaterThan(reloadRecoveryIdx);
    expect(reloadNotesIdx).toBeGreaterThan(reloadNotesGuardIdx);
    expect(reloadSetNotesIdx).toBeGreaterThan(reloadNotesIdx);
    expect(reloadPostCommit.slice(reloadNotesGuardIdx, reloadNotesIdx)).toMatch(/^if \(wasRegistrationRequired\) \{\s*$/);
    expect(reloadPostCommit.slice(reloadRecoveryIdx, reloadNotesGuardIdx)).toContain('isCurrent: () => !reloadedStale() && !ledgerChanged(),');
    expect(reloadPostCommit.slice(reloadRecoveryIdx, reloadNotesGuardIdx)).toContain('if (reloadedStale()) return { ok: true };');
    expect(reloadPostCommit.slice(reloadRecoveryIdx, reloadNotesGuardIdx)).toContain('if (ledgerChanged()) return warnLedgerChanged();');
    expect(reloadPostCommit.slice(reloadNotesIdx, reloadSetNotesIdx)).toContain('if (reloadedStale()) return { ok: true };');
    expect(reloadPostCommit.slice(reloadNotesIdx, reloadSetNotesIdx)).toContain('if (ledgerChanged()) return warnLedgerChanged();');
    const fallbackBlockStart = ctx.indexOf('if (isNotFound || isNonceTooLow) {');
    const fallbackRegIdx = ctx.indexOf('await activeMs.registerOnGuardian();', fallbackBlockStart);
    const fallbackB3End = ctx.indexOf('return warnLedgerChanged();', fallbackRegIdx);
    const fallbackRefreshIdx = ctx.indexOf('const refreshedAfterReg = await refreshAccount(activeMs', fallbackB3End);
    expect(fallbackBlockStart).toBeGreaterThan(-1);
    expect(fallbackRegIdx).toBeGreaterThan(fallbackBlockStart);
    expect(fallbackB3End).toBeGreaterThan(fallbackRegIdx);
    expect(fallbackRefreshIdx).toBeGreaterThan(fallbackB3End);
    const fallbackPostCommit = ctx.slice(fallbackB3End + 'return warnLedgerChanged();'.length, fallbackRefreshIdx);
    const fbCommitIdx = fallbackPostCommit.indexOf('commitGuardianClient();');
    const fbGenIdx = fallbackPostCommit.indexOf('labelCheckGen.current += 1;');
    const fbRegClearIdx = fallbackPostCommit.indexOf('setGuardianRegistrationRequired(false);');
    const fbSessionIdx = fallbackPostCommit.indexOf('openGuardianSession(msClient.guardianClient, clientSigner, url)');
    const fbWatchIdx = fallbackPostCommit.indexOf('await watchAccountNotes(mc, activeMs.accountId);');
    expect(fallbackPostCommit.indexOf('if (deferSession || (registeredOnNewGuardian && preLoadCosignerRejected))')).toBeGreaterThan(-1);
    expect(fbCommitIdx).toBeGreaterThan(-1);
    expect(fbGenIdx).toBeGreaterThan(fbCommitIdx);
    expect(fbRegClearIdx).toBeGreaterThan(fbGenIdx);
    expect(fbSessionIdx).toBeGreaterThan(fbRegClearIdx);
    expect(fbWatchIdx).toBeGreaterThan(fbSessionIdx);
    // C-4: isolate prepErr, loadErr (loadMultisigAccount only), postLoadErr, and both postCommitErr boundaries.
    const activeMsBlock = ctx.slice(ctx.indexOf('if (activeMs) {'), ctx.indexOf('} else {\n          commitGuardianClient();'));
    expect(activeMsBlock).toContain('} catch (prepErr) {');
    const loadTryBlock = activeMsBlock.slice(activeMsBlock.indexOf('let reloadedMs:'), activeMsBlock.indexOf('} catch (loadErr) {'));
    expect(loadTryBlock).toContain('loadMultisigAccount(');
    expect(loadTryBlock).not.toContain('createSigner(');
    expect(loadTryBlock).not.toContain('refreshAccount(');
    expect(activeMsBlock).toContain('} catch (postLoadErr) {');
    expect(activeMsBlock.match(/\} catch \(postCommitErr\) \{/g)?.length).toBe(2);
    // C-5: staleConnect/reloadedStale-first -> ledgerChanged -> fail, no split-brain, refreshAccount isCurrent, prunePreSwitchLabels.
    expect(activeMsBlock.match(/isCurrent: \(\) => !staleConnect\(\) && !ledgerChanged\(\)/g)?.length).toBe(3);
    expect(activeMsBlock).toContain('const prunePreSwitchLabels = () => {');
    expect(activeMsBlock).toMatch(/if \(ledgerChanged\(\)\) \{\s*commitGuardianClient\(\);\s*committed = true;\s*labelCheckGen\.current \+= 1;\s*setGuardianRegistrationRequired\(false\);\s*prunePreSwitchLabels\(\);\s*return warnLedgerChanged\(\);\s*\}/);
    // C-8: pre-commit staleConnect after registerOnGuardian returns { ok: false, ... }; post-commit ledgerChanged returns warnLedgerChanged().
    const regCatchEnd = activeMsBlock.indexOf('return fail(`Failed to register account on ${guardianTargetLabel(!switchingGuardian)}: ${formatError(registerErr)}`);');
    const preCommitAfterReg = activeMsBlock.slice(activeMsBlock.indexOf('}', regCatchEnd) + 1, activeMsBlock.indexOf('if (ledgerChanged()) {', regCatchEnd));
    expect(preCommitAfterReg).toContain('if (staleConnect()) return { ok: false,');
    expect(preCommitAfterReg).not.toContain('{ ok: true');
    const fallbackCommittedBlock = activeMsBlock.slice(activeMsBlock.indexOf('commitGuardianClient();'), activeMsBlock.indexOf('} else {', activeMsBlock.indexOf('commitGuardianClient();')));
    const reloadCommittedBlock = activeMsBlock.slice(activeMsBlock.indexOf('commitGuardianClient();', activeMsBlock.indexOf('let refreshed:')), activeMsBlock.indexOf('} finally {'));
    expect(fallbackCommittedBlock).not.toContain('return fail("Ledger session changed;');
    expect(fallbackCommittedBlock.match(/prunePreSwitchLabels\(\);/g)?.length).toBe(14);
    const fbPostCommitCatchStart = fallbackCommittedBlock.indexOf('} catch (postCommitErr) {');
    const fbRefreshCallStart = fallbackCommittedBlock.indexOf('const refreshedAfterReg = await refreshAccount(activeMs', fbPostCommitCatchStart);
    const fbNotRefreshedStart = fallbackCommittedBlock.indexOf('if (!refreshedAfterReg) {', fbRefreshCallStart);
    const fbKeptStart = fallbackCommittedBlock.indexOf('const kept = bindingsToKeepOnGuardianSwitch(', fbNotRefreshedStart);
    const fbRefreshCatchStart = fallbackCommittedBlock.indexOf('} catch (refreshErr) {', fbKeptStart);
    expect(fbPostCommitCatchStart).toBeGreaterThan(-1);
    expect(fbRefreshCallStart).toBeGreaterThan(fbPostCommitCatchStart);
    expect(fbNotRefreshedStart).toBeGreaterThan(fbRefreshCallStart);
    expect(fbKeptStart).toBeGreaterThan(fbNotRefreshedStart);
    expect(fbRefreshCatchStart).toBeGreaterThan(fbKeptStart);
    const fbPostCommitCatch = fallbackCommittedBlock.slice(fbPostCommitCatchStart, fbRefreshCallStart);
    const fbNotRefreshed = fallbackCommittedBlock.slice(fbNotRefreshedStart, fbKeptStart);
    const fbRefreshCatch = fallbackCommittedBlock.slice(fbRefreshCatchStart);
    expect(fbPostCommitCatch.indexOf('prunePreSwitchLabels();')).toBeGreaterThan(-1);
    expect(fbPostCommitCatch.indexOf('prunePreSwitchLabels();')).toBeLessThan(fbPostCommitCatch.indexOf('if (staleConnect())'));
    expect(fbPostCommitCatch.indexOf('prunePreSwitchLabels();')).toBeLessThan(fbPostCommitCatch.indexOf('if (ledgerChanged())'));
    expect(fbNotRefreshed).toContain('prunePreSwitchLabels();');
    expect(fbRefreshCatch.indexOf('prunePreSwitchLabels();')).toBeGreaterThan(-1);
    expect(fbRefreshCatch.indexOf('prunePreSwitchLabels();')).toBeLessThan(fbRefreshCatch.indexOf('if (staleConnect())'));
    expect(fbRefreshCatch.indexOf('prunePreSwitchLabels();')).toBeLessThan(fbRefreshCatch.indexOf('if (ledgerChanged())'));
    expect(fallbackCommittedBlock.match(/if \(staleConnect\(\)\) \{\s*prunePreSwitchLabels\(\);\s*return \{ ok: true \};\s*\}/g)?.length).toBe(5);
    expect(fallbackCommittedBlock.match(/if \(ledgerChanged\(\)\) \{\s*prunePreSwitchLabels\(\);\s*return warnLedgerChanged\(\);\s*\}/g)?.length).toBe(5);
    expect(reloadCommittedBlock).not.toContain('return fail("Ledger session changed;');
    expect(activeMsBlock).toContain('const warnLedgerChanged = (): GuardianConnectResult => {');
    expect(activeMsBlock).toContain('if (reloadedStale()) return { ok: true };');
    expect(ctx).toMatch(/if \(staleConnect\(\)\) return \{ ok: false, error: "Account changed while connecting to Guardian\." \};\s*const breadMsg = breadCannotSignMessage\(prepErr, clientSignerLacksBreadAuth\);\s*if \(breadMsg\) return fail\(breadMsg\);\s*return fail\(`Failed to load account from Guardian:/);
    expect(ctx).toMatch(/if \(staleConnect\(\)\) return \{ ok: false, error: "Account changed while connecting to Guardian\." \};\s*const breadMsg = breadCannotSignMessage\(loadErr, clientSignerLacksBreadAuth\);\s*if \(breadMsg\) return fail\(breadMsg\);\s*return fail\(`Failed to load account from Guardian:/);
    expect(ctx).toMatch(/if \(staleConnect\(\)\) return \{ ok: false, error: "Account changed while connecting to Guardian\." \};\s*const breadMsg = breadCannotSignMessage\(postLoadErr, clientSignerLacksBreadAuth\);\s*if \(breadMsg\) return fail\(breadMsg\);\s*return fail\(`Failed to load account from Guardian:/);
    expect(ctx).toContain('restoreConnecting();');
    expect(ctx).toContain('if (multisigRef.current !== ms) throw new UserFacingError("Account changed while signing; proposal was not signed.");');
    expect(ctx).toMatch(/await retryIfSessionDied\(\(\) => ms\.syncState\(\)\);\s*if \(multisigRef\.current !== ms\) return;/);
    const setWalletSourceFn = ctx.slice(ctx.indexOf('const setWalletSource = useCallback('), ctx.indexOf('const previousLedgerSigner = useRef('));
    expect(setWalletSourceFn).toMatch(/if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\)/);
    expect(createPage).toContain('const created = await handleCreate(');
    expect(createPage).toContain('if (!created) return;');
    expect(loadPage).toContain('const loaded = await handleLoad(');
    expect(loadPage).toContain('if (!loaded) return;');

    // autoLoad must skip and latch on any loaded account or active operation (except deferring without latching for connect-wallet / connect-guardian-startup), return before latching when switching walletSource, re-check in timeout, and clearTimeout on cleanup.
    const autoLoadEffect = ctx.match(/const autoLoadAttemptedRef = useRef\(false\);\s*useEffect\(\(\) => \{[\s\S]*?\}, \[[\s\S]*?\]\);/)?.[0] ?? '';
    expect(autoLoadEffect).toMatch(/if \(!savedId\) return;[\s\S]{0,220}if \(\s*multisigRef\.current !== null\s*\|\|\s*creatingRef\.current\s*\|\|\s*loadingAccountRef\.current\s*\|\|\s*opLock\.current\.holder !== null\s*\)\s*\{\s*const deferringForLock =[\s\S]{0,260}opLock\.current\.holder === "connect-wallet" \|\| opLock\.current\.holder === "connect-guardian-startup"[\s\S]{0,60}if \(!deferringForLock\) autoLoadAttemptedRef\.current = true;\s*return;\s*\}\s*const savedSource/);
    expect(autoLoadEffect).toMatch(/if \(savedSource === "miden-wallet" && !midenWalletSession\.connected\) return;\s*if \(savedSource && savedSource !== walletSource\) \{\s*setWalletSource\(savedSource\);\s*return;\s*\}/);
    expect(autoLoadEffect).toMatch(/const timer = setTimeout\(\(\) => \{\s*if \([\s\S]*?autoLoadAttemptedRef\.current[\s\S]*?multisigRef\.current !== null[\s\S]*?creatingRef\.current[\s\S]*?loadingAccountRef\.current[\s\S]*?opLock\.current\.holder !== null[\s\S]*?\)\s*\{\s*const deferringForLock =[\s\S]{0,260}opLock\.current\.holder === "connect-wallet" \|\| opLock\.current\.holder === "connect-guardian-startup"[\s\S]{0,60}if \(!deferringForLock\) autoLoadAttemptedRef\.current = true;\s*return;\s*\}\s*autoLoadAttemptedRef\.current = true;\s*handleLoad\(savedId, savedScheme \?\? "falcon"\)\.catch\(/);
    expect(autoLoadEffect).toContain('return () => clearTimeout(timer);');
    expect(autoLoadEffect.match(/\},\s*\[([\s\S]*?)\]\);/)?.[1] ?? '').toContain('accountOperationBusy');

    // connectToGuardian must set connectingGuardian inside accountOperationBusy while holding opLock.
    expect(ctx).toContain('const [connectingGuardian, setConnectingGuardian] = useState(false);');
    expect(ctx).toMatch(/const accountOperationBusy = [\s\S]{0,300}\|\| connectingGuardian/);
    expect(ctx).toMatch(/if \(blockedByStart \|\| !opLock\.current\.tryAcquire\(lockId\)\) \{[\s\S]{0,160}\}\s*setConnectingGuardian\(true\);/);
    expect(ctx).toMatch(/finally \{\s*opLock\.current\.release\(lockId\);\s*setConnectingGuardian\(false\);\s*setStartupGuardianConnecting\(false\);\s*\}/);

    // AccountStatusBanner must disable LedgerNotice during busy without turning "Load account" into "Loading…".
    const banner = readFileSync(new URL('../../src/app/dashboard/components/AccountStatusBanner.tsx', import.meta.url), 'utf8');
    expect(banner).toContain('<LedgerNotice ledger={ledger} accountLoaded={Boolean(multisig)} loading={loadingAccount} disabled={busy} onLoad={handleLoad} />');
    expect(banner).toContain('disabled={disabled || loading || ledger.busy}');

    // AppHeader Ledger Disconnect button must be disabled while accountOperationBusy is true.
    const header = readFileSync(new URL('../../src/components/AppHeader.tsx', import.meta.url), 'utf8');
    const taskbar = readFileSync(new URL('../../src/app/dashboard/components/Taskbar.tsx', import.meta.url), 'utf8');
    const startupNotice = readFileSync(new URL('../../src/components/ClientStartupNotice.tsx', import.meta.url), 'utf8');
    expect(header).toMatch(/<button[^>]*onClick=\{ledger\.disconnect\}[^>]*disabled=\{accountOperationBusy\}|<button[^>]*disabled=\{accountOperationBusy\}[^>]*onClick=\{ledger\.disconnect\}/);
    expect(header).toContain("setWalletSource('ledger'); setWalletPopoverOpen(false);");
    expect(header).toMatch(/walletSource !== 'ledger' && <button[\s\S]{0,220}disabled=\{accountOperationBusy\}[\s\S]{0,220}Use Ledger/);
    expect(taskbar).toMatch(/if \(ledger\.signer && walletSource !== 'ledger'\) setWalletSource\('ledger'\);\s*else ledger\.show\(\);/);
    expect(header).toMatch(/connectingMidenWallet \? \([\s\S]{0,260}void disconnectMidenWallet\(\)[\s\S]{0,220}CANCEL BREAD[\s\S]{0,80}\) : midenWalletSession\.connected \?/);
    expect(hasDisabledJsxProp(findJsxOpeningTag(header, 'CANCEL BREAD'))).toBe(false);
    expect(taskbar).toMatch(/connectingMidenWallet \? \([\s\S]{0,260}void disconnectMidenWallet\(\)[\s\S]{0,220}Cancel Bread/);
    expect(hasDisabledJsxProp(findJsxOpeningTag(taskbar, 'Cancel Bread'))).toBe(false);
    const securitySrc = readFileSync(new URL('../../src/app/dashboard/settings/components/Security.tsx', import.meta.url), 'utf8');
    expect(securitySrc).toMatch(/connectingMidenWallet \? \([\s\S]{0,260}void disconnectMidenWallet\(\)[\s\S]{0,220}CANCEL BREAD/);
    expect(hasDisabledJsxProp(findJsxOpeningTag(securitySrc, 'CANCEL BREAD'))).toBe(false);
    const headerXTag = findJsxOpeningTag(header.slice(header.indexOf('midenWalletSession.connected ? (')), 'void disconnectMidenWallet()');
    expect(hasDisabledJsxProp(headerXTag)).toBe(true);
    expect(headerXTag).toContain('accountOperationBusy');
    const securityDisconnectTag = findJsxOpeningTag(securitySrc.slice(securitySrc.indexOf('/* Disconnect Bread */')), 'void disconnectMidenWallet()');
    expect(hasDisabledJsxProp(securityDisconnectTag)).toBe(true);
    expect(securityDisconnectTag).toContain('accountOperationBusy');
    expect(hasDisabledJsxProp(findJsxOpeningTag(header, "setLocalKeyScheme('falcon')"))).toBe(true);
    expect(findJsxOpeningTag(header, "setLocalKeyScheme('falcon')")).toContain('accountOperationBusy');
    expect(hasDisabledJsxProp(findJsxOpeningTag(header, "setLocalKeyScheme('ecdsa')"))).toBe(true);
    expect(findJsxOpeningTag(header, "setLocalKeyScheme('ecdsa')")).toContain('accountOperationBusy');
    const retryTag = findJsxOpeningTag(startupNotice, 'retryClientStartup()');
    expect(hasDisabledJsxProp(retryTag)).toBe(true);
    expect(retryTag).toContain('accountOperationBusy');

    // LedgerPanel must disable switching controls on busy (keeping cancel enabled), and Ledger auto-switch must be edge-triggered.
    const providers = readFileSync(new URL('../../src/components/Providers.tsx', import.meta.url), 'utf8');
    const ledgerPanel = readFileSync(new URL('../../src/components/LedgerPanel.tsx', import.meta.url), 'utf8');
    expect(providers).toContain('<LedgerPanel ledger={ledger} busy={accountOperationBusy} />');
    expect(ledgerPanel).toContain('disabled={!ledger.ready || ledger.busy || busy}');
    expect(ledgerPanel.match(/disabled=\{ledger\.busy \|\| busy\}/g)?.length).toBe(3);
    expect(hasDisabledJsxProp('<button type="button" onClick={ledger.cancel} disabled={busy}>')).toBe(true);
    expect(hasDisabledJsxProp('<button type="button" onClick={() => ledger.cancel()} className="disabled:opacity-50">')).toBe(false);
    expect(hasDisabledJsxProp(findJsxOpeningTag(ledgerPanel, 'onClick={ledger.cancel}'))).toBe(false);
    expect(ctx).toMatch(/const previousLedgerSigner = useRef\(ledger\.signer\);\s*useEffect\(\(\) => \{\s*if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\) return;\s*const previous = previousLedgerSigner\.current;\s*previousLedgerSigner\.current = ledger\.signer;\s*if \(ledger\.signer && ledger\.signer !== previous\) setWalletSource\("ledger"\);\s*\}, \[ledger\.signer, accountOperationBusy, setWalletSource\]\);/);
    expect(ctx).toMatch(/const wasParaConnected = useRef\(false\);\s*useEffect\(\(\) => \{\s*if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\) return;\s*if \(!hasParaAccount\) \{\s*wasParaConnected\.current = false;\s*return;\s*\}\s*if \(paraSession\.connected && \(!wasParaConnected\.current \|\| paraModalOpen\)\) \{\s*setWalletSource\("para"\);\s*if \(paraModalOpen\) setParaModalOpen\(false\);\s*wasParaConnected\.current = true;\s*\}\s*\}, \[hasParaAccount, paraSession\.connected, paraModalOpen, accountOperationBusy, setWalletSource\]\);/);
    expect(ctx).toMatch(/const wasMidenConnected = useRef\(false\);\s*useEffect\(\(\) => \{\s*if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\) return;\s*if \(midenWalletSession\.connected && !wasMidenConnected\.current\) \{\s*setWalletSource\("miden-wallet"\);\s*\}\s*wasMidenConnected\.current = midenWalletSession\.connected;\s*\}, \[midenWalletSession\.connected, accountOperationBusy, setWalletSource\]\);/);

    // ApproveModal must derive active selection from signable proposals and drop signed IDs if closed mid-batch.
    const approveModal = readFileSync(new URL('../../src/app/dashboard/home/components/ApproveModal.tsx', import.meta.url), 'utf8');
    expect(approveModal).toContain('selectSignableIds(selectedIds, signableIds)');
    expect(approveModal).toContain('const current = selectSignableIds(prev, signableIds);');
    expect(approveModal).toMatch(/await signEach\(\s*effectiveSelectedIds,/);
    expect(approveModal).toMatch(/effectiveSelectedIds\.length === signableProposals\.length\s*\? \[\]\s*: signableIds/);
    expect(approveModal).not.toMatch(/selectedIds\.(includes|length)\b/);
    expect(approveModal).toMatch(/batchGuard\.run\(async \(\) => \{/);
    expect(approveModal).toMatch(/if \(!shouldContinue\(\)\) \{[\s\S]{0,200}const signedIds = new Set\(signed\);[\s\S]{0,160}setSelectedIds\(\(prev\) => prev\.filter\(\(id\) => !signedIds\.has\(id\)\)\);/);

    // AccountStatusBanner Check again and Retry delivery buttons must disable on busy.
    expect(banner.match(/disabled=\{busy\}[\s\S]{0,120}onClick=\{\(\) => void retryPrivateDeliveries\(\)\}/g)?.length).toBe(2);
  });
});

// Each signature refuses while any account operation runs (a Sync, for one): the batch button is
// held back then too, rather than failing every selected proposal.
describe('batchSignDisabled', () => {
  it('is disabled while the batch runs or any account operation runs', () => {
    expect(batchSignDisabled({ batchSigning: true, accountOperationBusy: false })).toBe(true);
    expect(batchSignDisabled({ batchSigning: false, accountOperationBusy: true })).toBe(true);
    expect(batchSignDisabled({ batchSigning: false, accountOperationBusy: false })).toBe(false);
  });
});

describe('selectSignableIds', () => {
  it('drops proposals that are no longer signable (e.g. signed before closing ApproveModal mid-batch)', () => {
    expect(selectSignableIds(['a', 'b'], ['b', 'c'])).toEqual(['b']);
    expect(selectSignableIds(['a', 'b'], [])).toEqual([]);
    expect(selectSignableIds(['b', 'a'], ['a', 'b'])).toEqual(['b', 'a']);
  });
});

describe('ApproveModal close effect', () => {
  it('resets batchSigning to false when open becomes false so reopening never wedges the modal', () => {
    const source = readFileSync(
      new URL('../../src/app/dashboard/home/components/ApproveModal.tsx', import.meta.url),
      'utf8',
    );
    const closeEffect = source.match(/useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!open\)[\s\S]*?\},\s*\[open\]\);/);
    expect(closeEffect?.[0]).toMatch(/batchRunRef\.current\s*\+=\s*1;/);
    expect(closeEffect?.[0]).toMatch(/setBatchSigning\(false\);/);
    expect(source).toMatch(/if\s*\(!shouldContinue\(\)\)\s*\{\s*if\s*\(mountedRef\.current\s*&&\s*accountIdRef\.current\s*===\s*startAccountId\s*&&\s*signed\.length\s*>\s*0\)\s*\{\s*const signedIds = new Set\(signed\);\s*setSelectedIds\(\(prev\) => prev\.filter\(\(id\) => !signedIds\.has\(id\)\)\);\s*\}\s*if\s*\(mountedRef\.current\s*&&\s*batchRunRef\.current\s*===\s*run\)\s*setBatchSigning\(false\);\s*return;/);
  });
});
