'use client';

import { useCallback } from 'react';
import { useRouter } from 'next/navigation';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { toast } from 'sonner';
import { isAdminMode } from '@/config/appMode';
import { useOptionalAdminTarget } from '@/contexts/AdminTargetContext';
import { useDashboardUI } from '@/contexts/DashboardUIContext';
import { resolveProposalRecreation } from '@/lib/proposalRecreation';
import { formatTokenAmount, getFaucetDecimals } from '@/lib/tokenAmounts';

export { resolveProposalRecreation, type RecreationAction } from '@/lib/proposalRecreation';

export function useProposalRecreation() {
  const router = useRouter();
  const adminTarget = useOptionalAdminTarget();
  const {
    openSendModal,
    openReceiveModal,
    setSettingsTab,
  } = useDashboardUI();

  return useCallback(async (proposal: Proposal) => {
    const action = resolveProposalRecreation(proposal, {
      isAdminMode,
      configuredTargets: adminTarget ? adminTarget.configured.map((t) => t.kind) : [],
    });
    switch (action.kind) {
      case 'p2id': {
        // Prefill in the token's own units; leave the amount for the user to
        // enter rather than guess a scale when the faucet can't be read.
        let amount = '';
        try {
          amount = formatTokenAmount(action.amount, await getFaucetDecimals(action.faucetId));
        } catch {
          toast.error('Could not read the token details; please re-enter the amount.');
        }
        router.push(action.route);
        openSendModal({
          recipientId: action.recipientId,
          faucetId: action.faucetId,
          amount,
          isPrivate: action.isPrivate,
        });
        break;
      }
      case 'consume_notes':
        if (action.route) router.push(action.route);
        openReceiveModal(action.noteIds);
        break;
      case 'settings':
        setSettingsTab(action.tab);
        router.push(action.route);
        break;
      case 'admin':
        adminTarget?.selectKind(action.targetKind);
        router.push(action.route);
        break;
      case 'toast':
        toast.info(action.message);
        break;
      default:
        router.push(action.route);
    }
  }, [adminTarget, openReceiveModal, openSendModal, router, setSettingsTab]);
}
