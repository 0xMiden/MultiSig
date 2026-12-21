import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { encodeRecipeLabel, type AdminRecipe } from '@/lib/admin/recipe';
import {
  bindingsToKeepAfterSync,
  bindingsToKeepOnGuardianSwitch,
  createSerialQueue,
  labelBindingDue,
  labelCheckScope,
  lookupLabelBinding,
  mergeLabelBinding,
  normalizeProposalId,
  resolveBackgroundLabelResult,
  shownDescription,
  verifiedProposalIds,
  verifyAdminLabel,
} from '@/lib/admin/labelBinding';

const ACCOUNT = '0x4bee5b4b817054c102ff75615ca1c3';
const ID = '0x' + 'ab'.repeat(32);
const recipe: AdminRecipe = {
  recipeVersion: 1, action: 'pause', senderAccountId: ACCOUNT, faucetId: '0xfff',
  feeFaucetId: '0xfee', networkId: 'testnet', actionArgs: { action: 'pause' },
  saltHex: '0x' + '1'.repeat(64), boundBlockNum: 42,
};
const proposalWith = (label: string | undefined, id = ID) =>
  ({ id, metadata: { proposalType: 'custom', rawProposalType: label } });

describe('verifyAdminLabel (the description a cosigner reads is written by the proposer)', () => {
  it('accepts a label that rebuilds exactly the transaction the proposal commits to', async () => {
    const derive = vi.fn(async () => ID.toUpperCase().replace('0X', '0x'));
    await expect(verifyAdminLabel(proposalWith(encodeRecipeLabel(recipe)), ACCOUNT, derive)).resolves.toEqual({ status: 'verified' });
    expect(derive).toHaveBeenCalledWith(recipe);
  });

  it('refuses a label that describes another transaction than the one to be signed', async () => {
    const lying = encodeRecipeLabel({ ...recipe, action: 'unpause', actionArgs: { action: 'unpause' } });
    const result = await verifyAdminLabel(proposalWith(lying), ACCOUNT, async () => '0x' + 'cd'.repeat(32));
    expect(result).toEqual({
      status: 'mismatch',
      message: 'This proposal\'s description does not match the transaction it would sign. Do not sign it.',
    });
  });

  it('refuses a label that names another account as the sender, without rebuilding anything', async () => {
    const derive = vi.fn();
    const other = encodeRecipeLabel({ ...recipe, senderAccountId: '0x000000000000000000000000000001' });
    await expect(verifyAdminLabel(proposalWith(other), ACCOUNT, derive)).resolves.toMatchObject({ status: 'mismatch' });
    expect(derive).not.toHaveBeenCalled();
  });

  it('refuses a custom proposal with no description this console can read', async () => {
    const derive = vi.fn();
    for (const label of [undefined, 'something_else', 'usdcx_v1_notbase32!!']) {
      await expect(verifyAdminLabel(proposalWith(label), ACCOUNT, derive)).resolves.toEqual({
        status: 'unreadable',
        message: 'This proposal carries no description this console can read, so there is nothing to check before signing it.',
      });
    }
    expect(derive).not.toHaveBeenCalled();
  });

  it('reports a check that could not run as such, never as a match', async () => {
    const result = await verifyAdminLabel(proposalWith(encodeRecipeLabel(recipe)), ACCOUNT, async () => { throw new Error('node unreachable'); });
    expect(result).toEqual({ status: 'unverifiable', message: 'The description could not be checked against the transaction: node unreachable' });
  });

  it('compares account ids and commitments whatever their hex spelling', async () => {
    const spelled = encodeRecipeLabel({ ...recipe, senderAccountId: ACCOUNT.toUpperCase().replace('0X', '0x') });
    await expect(verifyAdminLabel(proposalWith(spelled, ID.slice(2)), ACCOUNT, async () => ID)).resolves.toEqual({ status: 'verified' });
  });

  it('marks a label carrying noteIdHex unreadable without calling deriveCommitment', async () => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    const bytes = Buffer.from(JSON.stringify({ ...recipe, noteIdHex: '0xdeadbeef' }), 'utf-8');
    let bits = 0, value = 0, b32 = '';
    for (const byte of bytes) {
      value = (value << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        b32 += alphabet[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) b32 += alphabet[(value << (5 - bits)) & 31];
    const derive = vi.fn(async () => ID);
    await expect(verifyAdminLabel(proposalWith(`usdcx_v1_${b32}`), ACCOUNT, derive)).resolves.toMatchObject({ status: 'unreadable' });
    expect(derive).not.toHaveBeenCalled();
  });
});

describe('labelBindingDue (which proposals are checked in the background)', () => {
  const p = (over: object) => ({ id: ID, nonce: 6, status: 'pending', metadata: { proposalType: 'custom' }, ...over });
  it('checks an open custom proposal that is still current', () => {
    expect(labelBindingDue(p({}), 5n)).toBe(true);
    expect(labelBindingDue(p({ status: 'ready' }), null)).toBe(true);
  });
  it('skips built-in types, which the multisig client verifies itself', () => {
    expect(labelBindingDue(p({ metadata: { proposalType: 'p2id' } }), 5n)).toBe(false);
  });
  it('skips a finished proposal and one whose nonce slot is taken: neither can be rebuilt on the current state', () => {
    expect(labelBindingDue(p({ status: 'finalized' }), 5n)).toBe(false);
    expect(labelBindingDue(p({}), 6n)).toBe(false);
    expect(labelBindingDue(p({}), 7n)).toBe(false);
  });
});

describe('shownDescription (what the list shows for each outcome)', () => {
  it('shows the description only once it is verified', () => {
    expect(shownDescription({ status: 'verified' }, true)).toEqual({ show: true, tone: 'ok', note: null });
  });
  it('shows a warning instead of the description on a mismatch or an unreadable label', () => {
    expect(shownDescription({ status: 'mismatch', message: 'm' }, true)).toEqual({ show: false, tone: 'danger', note: 'm' });
    expect(shownDescription({ status: 'unreadable', message: 'u' }, true)).toEqual({ show: false, tone: 'danger', note: 'u' });
  });
  it('holds the description back while the check runs', () => {
    expect(shownDescription({ status: 'checking' }, true)).toEqual({ show: false, tone: 'muted', note: 'Checking this description against the transaction…' });
    expect(shownDescription(undefined, true)).toMatchObject({ show: false, tone: 'muted' });
  });
  it('holds the description back when the check could not run; signing checks again', () => {
    expect(shownDescription({ status: 'unverifiable', message: 'x' }, true)).toEqual({ show: false, tone: 'warn', note: 'x Signing checks again.' });
  });
  it('shows a proposal that is no longer current as history, marked as not checked', () => {
    expect(shownDescription(undefined, false)).toEqual({ show: true, tone: 'muted', note: 'As described by its proposer; no longer checked, since it cannot be signed.' });
  });
});

describe('a proposal that was checked and then executed', () => {
  it('keeps showing its description as checked, not as the proposer\'s word', () => {
    expect(shownDescription({ status: 'verified' }, false)).toEqual({ show: true, tone: 'ok', note: null });
  });
  it('still never shows a mismatched one', () => {
    expect(shownDescription({ status: 'mismatch', message: 'm' }, false)).toEqual({ show: false, tone: 'danger', note: 'm' });
  });
  it('still never shows one whose label proved unreadable', () => {
    expect(shownDescription({ status: 'unreadable', message: 'u' }, false)).toEqual({ show: false, tone: 'danger', note: 'u' });
  });
});

// Label results are kept per account, not per Multisig object: executing a proposal reloads the
// same account into a new object, and a description checked minutes earlier must stay checked.
describe('labelCheckScope (when label results are dropped)', () => {
  it('is the same for a reload of the same account', () => {
    expect(labelCheckScope('0xABC')).toBe(labelCheckScope('0xabc'));
    expect(labelCheckScope('abc')).toBe(labelCheckScope('0xabc'));
  });
  it('differs for another account and is null with none loaded', () => {
    expect(labelCheckScope('0xabc')).not.toBe(labelCheckScope('0xdef'));
    expect(labelCheckScope(null)).toBeNull();
    expect(labelCheckScope(undefined)).toBeNull();
  });
});

describe('bindingsToKeepAfterSync', () => {
  it('keeps verified, unreadable, and mismatch while dropping unverifiable/checking and any mutated rawProposalType', () => {
    const bindings = {
      v: { status: 'verified' as const },
      vMut: { status: 'verified' as const },
      u: { status: 'unreadable' as const, message: 'bad' },
      e: { status: 'unverifiable' as const, message: 'rpc down' },
      c: { status: 'checking' as const },
      mDue: { status: 'mismatch' as const, message: 'forged' },
      mOld: { status: 'mismatch' as const, message: 'forged-old' },
      mUndef: { status: 'mismatch' as const, message: 'was-undef' },
    };
    const checkedLabels = new Map<string, string | undefined>([
      ['vmut', 'lbl-old'],
      ['mundef', undefined],
    ]);
    const nextProposals = [
      { id: 'vMut', metadata: { proposalType: 'custom', rawProposalType: 'lbl-new' } },
      { id: 'mUndef', metadata: { proposalType: 'custom', rawProposalType: 'lbl-now-set' } },
    ];
    const kept = bindingsToKeepAfterSync(bindings, { checkedLabels, nextProposals });
    expect(Object.keys(kept).sort()).toEqual(['mdue', 'mold', 'u', 'v']);
    expect(kept.mdue).toEqual(bindings.mDue);
    expect(kept.mold).toEqual(bindings.mOld);
  });

  it('lookupLabelBinding, bindingsToKeepAfterSync, and verifiedProposalIds apply BINDING_PRECEDENCE regardless of key insertion order', () => {
    expect(normalizeProposalId(' 0XAbC ')).toBe('abc');
    const mixed = {
      '0xabc': { status: 'verified' as const },
      ' ABC ': { status: 'mismatch' as const, message: 'forged' },
    };
    const mixedReversed = {
      ' ABC ': { status: 'mismatch' as const, message: 'forged' },
      '0xabc': { status: 'verified' as const },
    };
    for (const candidate of [mixed, mixedReversed]) {
      expect(lookupLabelBinding(candidate, '0xabc')).toEqual({ status: 'mismatch', message: 'forged' });
      expect(bindingsToKeepAfterSync(candidate)).toEqual({
        abc: { status: 'mismatch', message: 'forged' },
      });
      expect([...verifiedProposalIds(candidate)]).toEqual([]);
    }
    expect(lookupLabelBinding({ ' 0xAbC ': { status: 'unreadable' as const, message: 'bad' } }, 'abc'))
      .toEqual({ status: 'unreadable', message: 'bad' });
    expect([...verifiedProposalIds({ ' 0xAbC ': { status: 'verified' as const }, '0xdef': { status: 'unreadable' as const, message: 'bad' }, DEF: { status: 'verified' as const } })])
      .toEqual(['abc']);
  });

  it('mergeLabelBinding protects newer/stricter verdicts in background and foreground modes', () => {
    const verified = { status: 'verified' as const };
    const checking = { status: 'checking' as const };
    const unverifiable = { status: 'unverifiable' as const, message: 'rpc down' };
    const unreadable = { status: 'unreadable' as const, message: 'bad label' };
    const mismatch = { status: 'mismatch' as const, message: 'forged' };

    expect(mergeLabelBinding(undefined, verified, 'background')).toEqual(verified);
    expect(mergeLabelBinding(checking, unverifiable, 'background')).toEqual(unverifiable);
    expect(mergeLabelBinding(verified, unverifiable, 'background')).toEqual(verified);
    expect(mergeLabelBinding(verified, checking, 'background')).toEqual(verified);
    expect(mergeLabelBinding(verified, mismatch, 'background')).toEqual(mismatch);
    expect(mergeLabelBinding(unreadable, unverifiable, 'background')).toEqual(unreadable);
    expect(mergeLabelBinding(unreadable, verified, 'background')).toEqual(unreadable);
    expect(mergeLabelBinding(unreadable, mismatch, 'background')).toEqual(mismatch);
    expect(mergeLabelBinding(mismatch, unreadable, 'background')).toEqual(mismatch);
    expect(mergeLabelBinding(unverifiable, verified, 'background')).toEqual(verified);

    expect(mergeLabelBinding(mismatch, unverifiable, 'foreground')).toEqual(mismatch);
    expect(mergeLabelBinding(unreadable, unverifiable, 'foreground')).toEqual(unreadable);
    expect(mergeLabelBinding(unverifiable, verified, 'foreground')).toEqual(verified);
    expect(mergeLabelBinding(checking, mismatch, 'foreground')).toEqual(mismatch);
  });

  it('ProposalDetails, useActivity, and MultisigContext enforce verifiedProposalIds, labelCheckGen, opLock, and mergeLabelBinding', () => {
    const details = readFileSync(new URL('../../src/components/ProposalDetails.tsx', import.meta.url), 'utf8');
    const activity = readFileSync(new URL('../../src/hooks/useActivity.ts', import.meta.url), 'utf8');
    const ctx = readFileSync(new URL('../../src/contexts/MultisigContext.tsx', import.meta.url), 'utf8');
    expect(details).toContain('lookupLabelBinding(labelBindings, proposal.id)');
    expect(activity).toContain('verifiedProposalIdsKey(labelBindings)');
    expect(ctx).toContain('verifiedProposalIdsKey(labelBindings)');
    expect(ctx).toContain('const checkedLabelsRef = useRef<Map<string, string | undefined>>(new Map());');
    expect(ctx).toMatch(/labelCheckGen\.current \+= 1;\s*const kept = bindingsToKeepAfterSync\(labelBindingsRef\.current, \{ nextProposals, checkedLabels: checkedLabelsRef\.current \}\);/);
    const assertFn = ctx.match(/const assertLabelVerified = useCallback\([\s\S]*?\[midenClient, updateLabelBindings\],\s*\);/)?.[0] ?? '';
    expect(assertFn).toMatch(/const startGen = labelCheckGen\.current;/);
    expect(assertFn).toMatch(/if \(startGen === labelCheckGen\.current && labelCheckScope\(multisigRef\.current\?\.accountId\) === startScope\)/);
    expect(assertFn).toContain('mergeLabelBinding(prev, binding, "foreground")');
    const bgEffect = ctx.match(/const labelCheckQueueRef = useRef[\s\S]*?\[multisig, midenClient, proposals, proposalsAccountId, dismissedProposalIds, accountNonce, accountOperationBusy, labelCheckDone, updateLabelBindings\]\);/)?.[0] ?? '';
    expect(bgEffect).toContain('|| opLock.current.holder !== null');
    expect(bgEffect).toMatch(/if \(action === "retry"\) \{\s*if \(labelBindingsRef\.current\[nextKey\]\?\.status !== "checking"\) return;/);
    expect(bgEffect).toContain('mergeLabelBinding(prev, binding, "background")');
    // Guardian switches clear label bindings immediately; sync/cancel/execute sync nonce and prune transient entries.
    expect(ctx).toMatch(/const pruneLabelBindings = useCallback\(\(nextProposals\?: ReadonlyArray<\{ id: string; metadata: \{ proposalType: string; rawProposalType\?: string \} \}>\) => \{\s*labelCheckGen\.current \+= 1;\s*const kept = bindingsToKeepAfterSync\(labelBindingsRef\.current, \{ nextProposals, checkedLabels: checkedLabelsRef\.current \}\);/);
    expect(ctx).toMatch(/const syncNonceAndLabelChecks = useCallback\(\(ms: Multisig, alwaysPrune = false\) => \{\s*if \(multisigRef\.current !== ms\) return;\s*const nextNonce = ms\.account\.nonce\(\)\.asInt\(\);\s*const changed = accountNonceRef\.current === null \|\| nextNonce !== accountNonceRef\.current;\s*if \(changed\) commitAccountNonce\(nextNonce\);\s*if \(changed \|\| alwaysPrune\) pruneLabelBindings\(ms\.listProposals\(\)\);\s*\}, \[commitAccountNonce, pruneLabelBindings\]\);/);
    const reloadAfterCommit = ctx.slice(ctx.indexOf('commitMultisig(reloadedMs);'), ctx.indexOf('} catch (postCommitErr) {', ctx.indexOf('commitMultisig(reloadedMs);')));
    const reloadTryIdx = reloadAfterCommit.indexOf('try {');
    const reloadGenIdx = reloadAfterCommit.indexOf('labelCheckGen.current += 1;');
    const reloadBindingsIdx = reloadAfterCommit.indexOf('const kept = bindingsToKeepOnGuardianSwitch(');
    expect(reloadTryIdx).toBeGreaterThan(-1);
    expect(reloadGenIdx).toBeGreaterThan(reloadTryIdx);
    expect(reloadBindingsIdx).toBeGreaterThan(reloadGenIdx);
    const fallbackBranch = ctx.slice(ctx.indexOf('if (isNotFound || isNonceTooLow) {'), ctx.indexOf('} else {', ctx.indexOf('if (isNotFound || isNonceTooLow) {')));
    const regClientIdx = fallbackBranch.indexOf('activeMs.setGuardianClient(msClient.guardianClient);');
    const regIdx = fallbackBranch.indexOf('await activeMs.registerOnGuardian();');
    const b3LedgerReturn = 'return warnLedgerChanged();';
    const b3Idx = fallbackBranch.indexOf(b3LedgerReturn, regIdx);
    expect(regClientIdx).toBeGreaterThan(-1);
    expect(regIdx).toBeGreaterThan(regClientIdx);
    expect(b3Idx).toBeGreaterThan(regIdx);
    const normalPath = fallbackBranch.slice(b3Idx + b3LedgerReturn.length);
    const commitIdx = normalPath.indexOf('commitGuardianClient();');
    const genIdx = normalPath.indexOf('labelCheckGen.current += 1;');
    const refreshIdx = normalPath.indexOf('const refreshedAfterReg = await refreshAccount(activeMs');
    const bindingsIdx = normalPath.indexOf('bindingsToKeepOnGuardianSwitch(');
    expect(commitIdx).toBeGreaterThan(-1);
    expect(genIdx).toBeGreaterThan(commitIdx);
    expect(refreshIdx).toBeGreaterThan(genIdx);
    expect(bindingsIdx).toBeGreaterThan(refreshIdx);
    expect(ctx).not.toContain('commitAccountNonce(ms.account.nonce().asInt());');
    expect(ctx).toMatch(/if \(multisigRef\.current !== ms\) throw new UserFacingError\("Account changed while creating proposal\."\);\s*syncNonceAndLabelChecks\(ms\);/);
    expect(ctx).toMatch(/if \(multisigRef\.current !== ms\) return;\s*syncNonceAndLabelChecks\(ms\);\s*setGuardianRegistrationRequired\(false\);/);
    expect(ctx).toMatch(/if \(refreshed && multisigRef\.current === ms\) \{\s*pruneLabelBindings\(refreshed\.proposals\);/);
    const runCreateFn = ctx.match(/const runProposalCreation = useCallback\([\s\S]*?\n  \);/)?.[0] ?? ctx.slice(ctx.indexOf('const runProposalCreation = useCallback('), ctx.indexOf('const handleCreateAddSignerProposal = useCallback('));
    const signFn = ctx.slice(ctx.indexOf('const handleSignProposal = useCallback('), ctx.indexOf('const loadedAccountId ='));
    const cancelFn = ctx.slice(ctx.indexOf('const handleCancelProposal = useCallback('), ctx.indexOf('const handleHideProposal =') !== -1 ? ctx.indexOf('const handleHideProposal =') : ctx.indexOf('const handleCancelProposal = useCallback(') + 3000);
    const releaseFn = ctx.slice(ctx.indexOf('const releaseLock = useCallback('), ctx.indexOf('const handleExecuteProposal = useCallback('));
    const execFn = ctx.slice(ctx.indexOf('const handleExecuteProposal = useCallback('), ctx.indexOf('const unlockAccount = useCallback('));
    const offlineFn = ctx.slice(ctx.indexOf('const handleSignProposalOffline = useCallback('), ctx.indexOf('const handleImportProposal = useCallback('));
    const importFn = ctx.slice(ctx.indexOf('const handleImportProposal = useCallback('), ctx.indexOf('const handleDisconnect = useCallback('));

    expect(runCreateFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: ms\.listProposals\(\) \}\);\s*pruneLabelBindings\(ms\.listProposals\(\)\);/);
    expect(runCreateFn).toContain('[midenClient, inspectAccountLock, syncNonceAndLabelChecks, pruneLabelBindings, breadLacksDedicatedRequests]');
    expect(signFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: synced \}\);\s*pruneLabelBindings\(synced\);/);
    expect(signFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: ms\.listProposals\(\) \}\);\s*pruneLabelBindings\(ms\.listProposals\(\)\);/);
    expect(cancelFn).toMatch(/if \(decision\.kind === "executed"\) \{\s*pruneLabelBindings\(ms\.listProposals\(\)\);/);
    expect(cancelFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: synced \}\);\s*pruneLabelBindings\(synced\);\s*const refreshed = await refreshAccount\(ms\);\s*if \(stillCurrent\(\)\) pruneLabelBindings\(refreshed\?\.proposals \?\? synced\);/);
    expect(releaseFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: synced \}\);\s*pruneLabelBindings\(synced\);/);
    expect(execFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: synced \}\);\s*pruneLabelBindings\(synced\);/);
    expect(execFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: ms\.listProposals\(\) \}\);\s*pruneLabelBindings\(ms\.listProposals\(\)\);/);
    expect(execFn).toMatch(/const refreshed = await refreshAccount\(ms\);\s*if \(multisigRef\.current === ms\) \{\s*pruneLabelBindings\(refreshed\?\.proposals \?\? synced\);\s*refreshOnChainHistoryRef\.current\(\);\s*\}/);
    expect(offlineFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: ms\.listProposals\(\) \}\);\s*pruneLabelBindings\(ms\.listProposals\(\)\);/);
    expect(offlineFn).toContain('[assertLabelVerified, pruneLabelBindings, walletSource, breadLacksDedicatedRequests]');
    expect(importFn).toMatch(/setProposals\(\{ accountId: ms\.accountId, list: ms\.listProposals\(\) \}\);\s*pruneLabelBindings\(ms\.listProposals\(\)\);/);
    expect(ctx).toMatch(/await retryIfSessionDied\(\(\) => ms\.syncState\(\)\);\s*if \(multisigRef\.current !== ms\) return;\s*syncNonceAndLabelChecks\(ms\);/);
    expect(ctx).toMatch(/executingSends\.current\.delete\(proposalId\);\s*syncNonceAndLabelChecks\(ms, true\);/);
    expect(ctx).toMatch(/if \(merged !== prev && \(merged\.status === "verified" \|\| merged\.status === "mismatch" \|\| merged\.status === "unreadable"\)\) \{\s*checkedLabelsRef\.current\.set\(key, proposal\.metadata\.rawProposalType\);/);
    expect(ctx).toMatch(/if \(merged !== prev && \(merged\.status === "verified" \|\| merged\.status === "mismatch" \|\| merged\.status === "unreadable"\)\) \{\s*checkedLabelsRef\.current\.set\(nextKey, next\.metadata\.proposalType === "custom" \? next\.metadata\.rawProposalType : undefined\);/);
  });

  it('bindingsToKeepOnGuardianSwitch invalidates mutated labels on sameGuardian and keeps pruned-on-A strict verdicts matching checkedLabels', () => {
    const bindings = {
      v: { status: 'verified' as const },
      vSameMut: { status: 'verified' as const },
      c: { status: 'checking' as const },
      u: { status: 'unverifiable' as const, message: 'down' },
      '0xAA': { status: 'mismatch' as const, message: 'forged' },
      '0xBB': { status: 'unreadable' as const, message: 'bad' },
      '0xCC': { status: 'mismatch' as const, message: 'old-forged' },
      '0xDD': { status: 'mismatch' as const, message: 'unlisted' },
      '0xEE': { status: 'unreadable' as const, message: 'newly-seen' },
      '0xFF': { status: 'mismatch' as const, message: 'pruned-on-A-same-on-B' },
    };
    const checkedLabels = new Map<string, string | undefined>([
      ['vsamemut', 'lbl-v-old'],
      ['ff', 'lbl-ff'],
    ]);
    const prev = [
      { id: '0xaa', metadata: { proposalType: 'custom', rawProposalType: 'lbl1' } },
      { id: '0xbb', metadata: { proposalType: 'custom', rawProposalType: 'lbl2' } },
      { id: '0xcc', metadata: { proposalType: 'custom', rawProposalType: 'lbl3' } },
      { id: 'vSameMut', metadata: { proposalType: 'custom', rawProposalType: 'lbl-v-old' } },
    ];
    const next = [
      { id: '0xAA', metadata: { proposalType: 'custom', rawProposalType: 'lbl1' } },
      { id: '0xBB', metadata: { proposalType: 'custom', rawProposalType: 'lbl2' } },
      { id: '0xCC', metadata: { proposalType: 'custom', rawProposalType: 'lbl-changed' } },
      { id: '0xEE', metadata: { proposalType: 'custom', rawProposalType: 'lbl-new' } },
      { id: '0xFF', metadata: { proposalType: 'custom', rawProposalType: 'lbl-ff' } },
      { id: 'vSameMut', metadata: { proposalType: 'custom', rawProposalType: 'lbl-v-mutated' } },
    ];
    expect(Object.keys(bindingsToKeepOnGuardianSwitch(bindings, prev, next, true, checkedLabels)).sort())
      .toEqual(['aa', 'bb', 'dd', 'ee', 'ff', 'v']);
    const switched = bindingsToKeepOnGuardianSwitch(bindings, prev, next, false, checkedLabels);
    expect(Object.keys(switched).sort()).toEqual(['aa', 'bb', 'dd', 'ff']);
    expect(switched.aa).toEqual({ status: 'mismatch', message: 'forged' });
    expect(switched.bb).toEqual({ status: 'unreadable', message: 'bad' });
    expect(switched.dd).toEqual({ status: 'mismatch', message: 'unlisted' });
    expect(switched.ff).toEqual({ status: 'mismatch', message: 'pruned-on-A-same-on-B' });

    // Empty post-refresh fallback pruning drops non-strict bindings while preserving all strict verdicts.
    const emptyAfterSwitch = bindingsToKeepOnGuardianSwitch(bindings, prev, [], false, checkedLabels);
    expect(Object.keys(emptyAfterSwitch).sort()).toEqual(['aa', 'bb', 'cc', 'dd', 'ee', 'ff']);
    // Distinct preSwitch vs postRefresh lists invalidate mutated labels instead of masking them.
    const mutatedAfterSwitch = bindingsToKeepOnGuardianSwitch(
      { vSameMut: { status: 'verified' } },
      [{ id: 'vSameMut', metadata: { proposalType: 'custom', rawProposalType: 'lbl-old' } }],
      [{ id: 'vSameMut', metadata: { proposalType: 'custom', rawProposalType: 'lbl-new' } }],
      true,
      new Map([['vsamemut', 'lbl-old']]),
    );
    expect(mutatedAfterSwitch).toEqual({});
  });
});

describe('resolveBackgroundLabelResult', () => {
  it('drops stale gen/scope, retries transient results after a nonce shift, and stores static unreadable', () => {
    expect(resolveBackgroundLabelResult({
      startGen: 1, currentGen: 2, startScope: '0xa', currentScope: '0xa', startNonce: 5n, currentNonce: 5n, status: 'verified',
    })).toBe('drop');
    expect(resolveBackgroundLabelResult({
      startGen: 1, currentGen: 1, startScope: '0xa', currentScope: '0xb', startNonce: 5n, currentNonce: 5n, status: 'verified',
    })).toBe('drop');
    expect(resolveBackgroundLabelResult({
      startGen: 1, currentGen: 1, startScope: '0xa', currentScope: '0xa', startNonce: 5n, currentNonce: 6n, status: 'mismatch',
    })).toBe('retry');
    expect(resolveBackgroundLabelResult({
      startGen: 1, currentGen: 1, startScope: '0xa', currentScope: '0xa', startNonce: 5n, currentNonce: 6n, status: 'unreadable',
    })).toBe('store');
    expect(resolveBackgroundLabelResult({
      startGen: 1, currentGen: 1, startScope: '0xa', currentScope: '0xa', startNonce: 5n, currentNonce: 6n, status: 'verified',
    })).toBe('store');
    expect(resolveBackgroundLabelResult({
      startGen: 1, currentGen: 1, startScope: '0xa', currentScope: '0xa', startNonce: 5n, currentNonce: 5n, status: 'mismatch',
    })).toBe('store');
  });
});

describe('createSerialQueue', () => {
  it('serializes overlapping calls even after external generation bumps and recovers from rejections', async () => {
    const queue = createSerialQueue();
    let active = 0;
    let maxActive = 0;
    let finishFirst!: () => void;
    const order: string[] = [];

    const first = queue.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('first:start');
      await new Promise<void>((res) => { finishFirst = res; });
      order.push('first:end');
      active -= 1;
      throw new Error('boom');
    });
    expect(queue.busy).toBe(true);

    const second = queue.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('second:start');
      await Promise.resolve();
      order.push('second:end');
      active -= 1;
      return 'ok';
    });

    await Promise.resolve();
    expect(order).toEqual(['first:start']);
    expect(maxActive).toBe(1);

    finishFirst();
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('ok');
    expect(maxActive).toBe(1);
    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    expect(queue.busy).toBe(false);
  });
});
