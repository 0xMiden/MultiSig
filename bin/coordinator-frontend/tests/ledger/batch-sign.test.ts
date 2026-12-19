import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { batchSignDisabled, signEach, withProposalSignLock } from '../../src/lib/batchSign';
import { createOperationLock } from '../../src/lib/proposalActions';

describe('signEach', () => {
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
    expect(ctx).toContain('const blockedByStart = clientParam === undefined && (creatingRef.current || loadingAccountRef.current);');
    expect(ctx).toMatch(/const staleConnect = \(\) =>\s*guardianConnectRun\.current !== connectRun\s*\|\| multisigRef\.current !== activeMs\s*\|\| \(clientParam === undefined && \(creatingRef\.current \|\| loadingAccountRef\.current\)\);/);
    expect(ctx).toContain('const lockId = clientParam === undefined ? "connect-guardian" : "connect-guardian-startup";');
    expect(ctx).toMatch(/if \(opLock\.current\.holder !== null && opLock\.current\.holder !== "connect-guardian-startup"\) \{[\s\S]{0,160}throw new UserFacingError\(msg\);\s*\}\s*const myStartRun = \+\+accountStartRun\.current;\s*const myCreateRun = \+\+createRun\.current;/);
    expect(ctx).toMatch(/if \(opLock\.current\.holder !== null && opLock\.current\.holder !== "connect-guardian-startup"\) \{[\s\S]{0,160}throw new UserFacingError\(msg\);\s*\}\s*const myStartRun = \+\+accountStartRun\.current;\s*const myLoadRun = \+\+loadRun\.current;/);
    expect(ctx).toMatch(/catch \(err\) \{\s*if \(staleConnect\(\)\) \{\s*restoreConnecting\(\);/);
    expect(createPage).toContain('(accountOperationBusy && clientStartup.phase !== "starting")');
    expect(loadPage).toContain('disabled={loadingAccount || (accountOperationBusy && clientStartup.phase !== "starting")}');
    expect(ctx).toMatch(/refreshAccount\(reloadedMs, undefined, \{ isCurrent: \(\) => multisigRef\.current === activeMs \}\);\s*if \(!refreshed \|\| staleConnect\(\)\) return[^;]*;\s*commitMultisig\(reloadedMs\);/);
    expect(ctx).toContain('withProposalSignLock(');
    // Both handleCreate and handleLoad check accountStartRun inside try/finally so creating/loading never leak true.
    expect(ctx).toMatch(/const myCreateRun = \+\+createRun\.current;\s*commitCreating\(true\);\s*try \{[\s\S]{0,400}if \(accountStartRun\.current !== myStartRun\) return false;/);
    expect(ctx).toMatch(/finally \{\s*if \(createRun\.current === myCreateRun\) commitCreating\(false\);\s*\}/);
    expect(ctx).toMatch(/const myLoadRun = \+\+loadRun\.current;\s*commitLoadingAccount\(true\);\s*try \{[\s\S]{0,400}if \(accountStartRun\.current !== myStartRun\) return false;/);
    expect(ctx).toMatch(/finally \{\s*if \(loadRun\.current === myLoadRun\) commitLoadingAccount\(false\);\s*\}/);
    expect(ctx).toMatch(/if \(staleConnect\(\)\) return \{ ok: false, error: "Account changed while connecting to Guardian\." \};\s*await activeMs\.preservePreSwitchProposalNotes\(\);/);
    expect(ctx).toMatch(/if \(staleConnect\(\)\) return \{ ok: false, error: "Account changed while connecting to Guardian\." \};\s*return fail\(`Failed to register account on new Guardian:/);
    expect(ctx).toMatch(/if \(staleConnect\(\)\) return \{ ok: false, error: "Account changed while connecting to Guardian\." \};\s*return fail\(`Failed to load account from Guardian:/);
    expect(ctx).toContain('restoreConnecting();');
    expect(ctx).toContain('if (multisigRef.current !== ms) throw new UserFacingError("Account changed while signing; proposal was not signed.");');
    expect(ctx).toMatch(/await retryIfSessionDied\(\(\) => ms\.syncState\(\)\);\s*if \(multisigRef\.current !== ms\) return;/);
    expect(ctx).toMatch(/if \(accountOperationBusy \|\| creatingRef\.current \|\| loadingAccountRef\.current \|\| opLock\.current\.holder !== null\)/);
    expect(createPage).toContain('const created = await handleCreate(');
    expect(createPage).toContain('if (!created) return;');
    expect(loadPage).toContain('const loaded = await handleLoad(');
    expect(loadPage).toContain('if (!loaded) return;');

    // autoLoad must skip and latch on any loaded account or active operation, return before latching when switching walletSource, re-check in timeout, and clearTimeout on cleanup.
    const autoLoadEffect = ctx.match(/const autoLoadAttemptedRef = useRef\(false\);\s*useEffect\(\(\) => \{[\s\S]*?\}, \[[\s\S]*?\]\);/)?.[0] ?? '';
    expect(autoLoadEffect).toMatch(/if \(!savedId\) return;[\s\S]{0,220}if \(\s*multisigRef\.current !== null\s*\|\|\s*creatingRef\.current\s*\|\|\s*loadingAccountRef\.current\s*\|\|\s*opLock\.current\.holder !== null\s*\)\s*\{\s*autoLoadAttemptedRef\.current = true;\s*return;\s*\}\s*const savedSource/);
    expect(autoLoadEffect).toMatch(/if \(savedSource === "miden-wallet" && !midenWalletSession\.connected\) return;\s*if \(savedSource && savedSource !== walletSource\) \{\s*setWalletSource\(savedSource\);\s*return;\s*\}/);
    expect(autoLoadEffect).toMatch(/const timer = setTimeout\(\(\) => \{\s*if \([\s\S]*?autoLoadAttemptedRef\.current[\s\S]*?multisigRef\.current !== null[\s\S]*?creatingRef\.current[\s\S]*?loadingAccountRef\.current[\s\S]*?opLock\.current\.holder !== null[\s\S]*?\)\s*\{\s*autoLoadAttemptedRef\.current = true;\s*return;\s*\}\s*autoLoadAttemptedRef\.current = true;\s*handleLoad\(savedId, savedScheme \?\? "falcon"\)\.catch\(/);
    expect(autoLoadEffect).toContain('return () => clearTimeout(timer);');

    // connectToGuardian must set connectingGuardian inside accountOperationBusy while holding opLock.
    expect(ctx).toContain('const [connectingGuardian, setConnectingGuardian] = useState(false);');
    expect(ctx).toMatch(/const accountOperationBusy = [\s\S]{0,300}\|\| connectingGuardian/);
    expect(ctx).toMatch(/if \(blockedByStart \|\| !opLock\.current\.tryAcquire\(lockId\)\) \{[\s\S]{0,160}\}\s*setConnectingGuardian\(true\);/);
    expect(ctx).toMatch(/finally \{\s*opLock\.current\.release\(lockId\);\s*setConnectingGuardian\(false\);\s*\}/);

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
    expect(startupNotice).toMatch(/<button[^>]*disabled=\{accountOperationBusy\}[^>]*onClick=\{\(\) => void retryClientStartup\(\)\}/);

    // LedgerPanel must disable switching controls on busy (keeping cancel enabled), and Ledger auto-switch must be edge-triggered.
    const providers = readFileSync(new URL('../../src/components/Providers.tsx', import.meta.url), 'utf8');
    const ledgerPanel = readFileSync(new URL('../../src/components/LedgerPanel.tsx', import.meta.url), 'utf8');
    expect(providers).toContain('<LedgerPanel ledger={ledger} busy={accountOperationBusy} />');
    expect(ledgerPanel).toContain('disabled={!ledger.ready || ledger.busy || busy}');
    expect(ledgerPanel.match(/disabled=\{ledger\.busy \|\| busy\}/g)?.length).toBe(3);
    expect(ledgerPanel).toMatch(/onClick=\{ledger\.cancel\}/);
    expect(ledgerPanel).not.toMatch(/disabled=[^>]*onClick=\{ledger\.cancel\}/);
    expect(ctx).toMatch(/const previousLedgerSigner = useRef\(ledger\.signer\);\s*useEffect\(\(\) => \{\s*const previous = previousLedgerSigner\.current;\s*previousLedgerSigner\.current = ledger\.signer;\s*if \(ledger\.signer && ledger\.signer !== previous\) setWalletSource\("ledger"\);\s*\}, \[ledger\.signer, setWalletSource\]\);/);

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

describe('ApproveModal close effect', () => {
  it('resets batchSigning to false when open becomes false so reopening never wedges the modal', () => {
    const source = readFileSync(
      new URL('../../src/app/dashboard/home/components/ApproveModal.tsx', import.meta.url),
      'utf8',
    );
    const closeEffect = source.match(/useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!open\)[\s\S]*?\},\s*\[open\]\);/);
    expect(closeEffect?.[0]).toMatch(/batchRunRef\.current\s*\+=\s*1;/);
    expect(closeEffect?.[0]).toMatch(/setBatchSigning\(false\);/);
    expect(source).toMatch(/if\s*\(!shouldContinue\(\)\)\s*\{\s*if\s*\(mountedRef\.current\s*&&\s*batchRunRef\.current\s*===\s*run\)\s*setBatchSigning\(false\);\s*return;/);
  });
});
