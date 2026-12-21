import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { decodeRecipeLabel, recipeTarget } from '@/lib/admin/recipe';
import type { AdminTargetKind } from '@/lib/admin/target';

export type RecreationAction =
  | { kind: 'p2id'; route: '/dashboard/home'; recipientId: string; faucetId: string; amount: string; isPrivate: boolean }
  | { kind: 'consume_notes'; route: '/dashboard/home' | null; noteIds: string[] }
  | { kind: 'settings'; tab: 'signers' | 'transactionguard'; route: '/dashboard/settings' }
  | { kind: 'admin'; targetKind: AdminTargetKind; route: '/dashboard/admin' }
  | { kind: 'toast'; message: string }
  | { kind: 'fallback'; route: '/dashboard/transactions' };

export function resolveProposalRecreation(
  proposal: Proposal,
  ctx: { isAdminMode: boolean; configuredTargets: readonly AdminTargetKind[] },
): RecreationAction {
  const md = proposal.metadata;
  switch (md.proposalType) {
    case 'p2id':
      if (ctx.isAdminMode) {
        return { kind: 'toast', message: 'Send proposals can only be recreated in the wallet console.' };
      }
      return {
        kind: 'p2id',
        route: '/dashboard/home',
        recipientId: md.recipientId,
        faucetId: md.faucetId,
        amount: md.amount,
        isPrivate: md.noteType === 'private',
      };
    case 'consume_notes':
      return {
        kind: 'consume_notes',
        route: ctx.isAdminMode ? null : '/dashboard/home',
        noteIds: md.noteIds,
      };
    case 'add_signer':
    case 'remove_signer':
    case 'change_threshold':
    case 'update_procedure_threshold':
      return { kind: 'settings', tab: 'signers', route: '/dashboard/settings' };
    case 'switch_guardian':
      return { kind: 'settings', tab: 'transactionguard', route: '/dashboard/settings' };
    case 'custom': {
      if (!ctx.isAdminMode) {
        return { kind: 'toast', message: 'Custom proposals can only be recreated in the admin console.' };
      }
      const recipe = md.rawProposalType ? decodeRecipeLabel(md.rawProposalType) : null;
      const targetKind = recipe ? recipeTarget(recipe) : null;
      if (!targetKind || !ctx.configuredTargets.includes(targetKind)) {
        return { kind: 'toast', message: 'This custom proposal cannot be recreated for the configured contracts.' };
      }
      return { kind: 'admin', targetKind, route: '/dashboard/admin' };
    }
    default:
      return { kind: 'fallback', route: '/dashboard/transactions' };
  }
}
