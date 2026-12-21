import { describe, expect, it } from 'vitest';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { encodeRecipeLabel, type AdminRecipe } from '@/lib/admin/recipe';
import { resolveProposalRecreation } from '@/lib/proposalRecreation';

const usdcxRecipe: AdminRecipe = {
  recipeVersion: 1,
  action: 'pause',
  senderAccountId: '0x01',
  faucetId: '0x02',
  feeFaucetId: '0x03',
  networkId: 'testnet',
  actionArgs: { action: 'pause' },
  saltHex: '0x' + '1'.repeat(64),
  boundBlockNum: 10,
};
const aggRecipe: AdminRecipe = { ...usdcxRecipe, target: 'agglayer' };

function makeProposal(metadata: Proposal['metadata']): Proposal {
  return { id: '0xp1', metadata } as Proposal;
}

describe('resolveProposalRecreation', () => {
  it('routes a custom proposal in admin mode to /dashboard/admin with its decoded target kind when configured', () => {
    const res = resolveProposalRecreation(
      makeProposal({ proposalType: 'custom', description: '', rawProposalType: encodeRecipeLabel(aggRecipe) }),
      { isAdminMode: true, configuredTargets: ['usdcx', 'agglayer'] },
    );
    expect(res).toEqual({ kind: 'admin', targetKind: 'agglayer', route: '/dashboard/admin' });
  });

  it('toasts when a custom proposal in admin mode is undecodable or targets an unconfigured contract', () => {
    expect(resolveProposalRecreation(
      makeProposal({ proposalType: 'custom', description: '', rawProposalType: 'unknown_label' }),
      { isAdminMode: true, configuredTargets: ['usdcx'] },
    )).toEqual({
      kind: 'toast',
      message: 'This custom proposal cannot be recreated for the configured contracts.',
    });

    expect(resolveProposalRecreation(
      makeProposal({ proposalType: 'custom', description: '', rawProposalType: encodeRecipeLabel(aggRecipe) }),
      { isAdminMode: true, configuredTargets: ['usdcx'] },
    )).toEqual({
      kind: 'toast',
      message: 'This custom proposal cannot be recreated for the configured contracts.',
    });
  });

  it('toasts instead of navigating when recreating a custom proposal in wallet mode', () => {
    expect(resolveProposalRecreation(
      makeProposal({ proposalType: 'custom', description: '', rawProposalType: encodeRecipeLabel(usdcxRecipe) }),
      { isAdminMode: false, configuredTargets: [] },
    )).toEqual({
      kind: 'toast',
      message: 'Custom proposals can only be recreated in the admin console.',
    });
  });

  it('skips navigating to /dashboard/home for consume_notes in admin mode while keeping it in wallet mode', () => {
    const p = makeProposal({ proposalType: 'consume_notes', description: '', noteIds: ['0xn1'] });
    expect(resolveProposalRecreation(p, { isAdminMode: true, configuredTargets: ['usdcx'] })).toEqual({
      kind: 'consume_notes',
      route: null,
      noteIds: ['0xn1'],
    });
    expect(resolveProposalRecreation(p, { isAdminMode: false, configuredTargets: [] })).toEqual({
      kind: 'consume_notes',
      route: '/dashboard/home',
      noteIds: ['0xn1'],
    });
  });

  it('toasts for p2id in admin mode instead of fetching decimals or navigating to /dashboard/home', () => {
    const p = makeProposal({
      proposalType: 'p2id',
      description: '',
      recipientId: '0xr',
      faucetId: '0xf',
      amount: '10',
      noteType: 'private',
    });
    expect(resolveProposalRecreation(p, { isAdminMode: true, configuredTargets: ['usdcx'] })).toEqual({
      kind: 'toast',
      message: 'Send proposals can only be recreated in the wallet console.',
    });
    expect(resolveProposalRecreation(p, { isAdminMode: false, configuredTargets: [] })).toEqual({
      kind: 'p2id',
      route: '/dashboard/home',
      recipientId: '0xr',
      faucetId: '0xf',
      amount: '10',
      isPrivate: true,
    });
  });

  it('routes signer and guardian proposals to the matching settings tab', () => {
    expect(resolveProposalRecreation(
      makeProposal({ proposalType: 'add_signer', description: '', targetThreshold: 2, targetSignerCommitments: [] }),
      { isAdminMode: false, configuredTargets: [] },
    )).toEqual({ kind: 'settings', tab: 'signers', route: '/dashboard/settings' });
    expect(resolveProposalRecreation(
      makeProposal({ proposalType: 'switch_guardian', description: '', newGuardianEndpoint: 'https://g.example' } as never),
      { isAdminMode: true, configuredTargets: ['usdcx'] },
    )).toEqual({ kind: 'settings', tab: 'transactionguard', route: '/dashboard/settings' });
  });
});
