'use client';

import { useMemo } from 'react';
import type { Proposal } from '@openzeppelin/miden-multisig-client';
import { decodeRecipeLabel, recipeContractStatus } from '@/lib/admin/recipe';
import type { AdminTarget } from '@/lib/admin/target';
import { proposalBelongsTo } from '@/lib/admin/targetSelection';
import { describeAdminRecipe } from '@/lib/admin/describe';
import { useAdminNoteConsumption } from '@/hooks/useAdminNoteConsumption';
import { useMultisig } from '@/contexts/MultisigContext';
import { useAdminTarget } from '@/contexts/AdminTargetContext';
import { adminRowAction, canRetryExecution, noteRejection, type ConsumptionState } from '@/lib/admin/consumption';
import { labelBindingDue, lookupLabelBinding, shownDescription } from '@/lib/admin/labelBinding';

const STATE_LABELS: Record<ConsumptionState, string> = {
  created: 'Created',
  collecting: 'Collecting signatures',
  threshold_reached: 'Ready to execute',
  outdated: 'Outdated: another transaction was executed first',
  executed: 'Executed',
  awaiting_consumption: 'Awaiting note consumption',
  applied: 'Applied',
  failed: 'Failed',
};

const STATE_COLORS: Record<ConsumptionState, string> = {
  created: 'bg-gray-100 text-gray-600',
  collecting: 'bg-gray-100 text-gray-600',
  threshold_reached: 'bg-blue-50 text-blue-700',
  outdated: 'bg-red-50 text-red-700',
  executed: 'bg-amber-50 text-amber-800',
  awaiting_consumption: 'bg-amber-50 text-amber-800',
  applied: 'bg-[#28A857]/10 text-[#1F7A3F]',
  failed: 'bg-red-50 text-red-700',
};

/**
 * One admin proposal's row: decodes its recipe once (memoized on the raw label string itself, NOT
 * on `proposal.metadata`, which is a fresh object every sync) so the recipe object identity is
 * stable across re-renders and `useAdminNoteConsumption`'s polling effect doesn't tear down and
 * restart on every render.
 */
function AdminProposalRow({ proposal, contractNoun }: { proposal: Proposal; contractNoun: string }) {
  const rawProposalType = proposal.metadata.proposalType === 'custom' ? proposal.metadata.rawProposalType : null;
  // Keyed on the raw label string alone (not `proposal.metadata`, a fresh object every sync, and
  // not `proposal.id`, which eslint correctly flags as redundant: each row is one component
  // instance per id via the list's `key`, so `proposal.id` never changes within it).
  const recipe = useMemo(() => (rawProposalType ? decodeRecipeLabel(rawProposalType) : null), [rawProposalType]);
  const { handleCancelProposal, handleHideProposal, cancelingProposal, handleExecuteProposal, executingProposal, labelBindings, accountNonce, accountOperationBusy } = useMultisig();
  const binding = lookupLabelBinding(labelBindings, proposal.id);
  const consumptionRecipe = binding?.status === 'mismatch' || binding?.status === 'unreadable' ? null : recipe;
  const consumption = useAdminNoteConsumption(proposal, consumptionRecipe, binding?.status);
  const { state } = consumption;
  const rowAction = adminRowAction(state);
  const rejection = noteRejection(contractNoun, consumption);
  // The label is the proposer's word until it was rebuilt into this proposal's transaction.
  const display = shownDescription(binding, labelBindingDue(proposal, accountNonce));
  const { configured } = useAdminTarget();
  const unknownContract = recipe !== null && recipeContractStatus(recipe, configured) === 'unknown_contract';

  // Retry re-syncs and re-executes a fully signed proposal that has not executed. If its signed
  // block binding has expired, the retry fails the same way and Discard is the resolution.
  const canRetry = canRetryExecution(state);
  const isRetrying = executingProposal === proposal.id;

  return (
    <div className="py-2.5 border-b border-[rgba(0,0,0,0.06)] last:border-0">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[12px] font-[500] text-[#111] truncate">
            {!display.show ? 'Admin proposal' : recipe ? describeAdminRecipe(recipe).title : 'Unknown admin action'}
          </div>
          {display.note && (
            <div
              role={display.tone === 'danger' ? 'alert' : undefined}
              className={`text-[11px] leading-snug ${
                { ok: '', muted: 'text-[rgba(0,0,0,0.45)]', warn: 'text-amber-700', danger: 'text-red-700 font-[600]' }[display.tone]
              }`}
            >
              {display.note}
            </div>
          )}
          {display.show && unknownContract && (
            <span
              className="inline-block mt-0.5 text-[11px] font-[500] px-2 py-0.5 rounded-full bg-red-50 text-red-700 font-mono break-all"
              title="This proposal targets a contract this console is not configured for"
            >
              Unknown contract {recipe.faucetId}
            </span>
          )}
          <div className="text-[11px] text-[rgba(0,0,0,0.45)] font-mono truncate" title={proposal.id}>
            {proposal.id.slice(0, 16)}…
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className={`text-[11px] font-[500] px-2 py-1 rounded-full ${STATE_COLORS[state]}`}>
            {STATE_LABELS[state]}
          </span>
          {canRetry && (
            <button
              type="button"
              onClick={() => handleExecuteProposal(proposal.id).catch(() => {})}
              disabled={accountOperationBusy || isRetrying || cancelingProposal === proposal.id}
              title="Retry: re-sync and re-execute this fully-signed proposal at the current chain tip"
              className="text-[11px] font-[500] text-[#FF5500] hover:text-[#cc4400] disabled:opacity-50 cursor-pointer"
            >
              {isRetrying ? '…' : 'Retry'}
            </button>
          )}
          {rowAction === 'hide' && (
            <button
              type="button"
              onClick={() => handleHideProposal(proposal.id)}
              title="Hide this executed request in this browser. It stays recorded as executed."
              className="text-[11px] font-[500] text-[rgba(0,0,0,0.55)] hover:text-[#111] cursor-pointer"
            >
              Hide
            </button>
          )}
          {rowAction === 'discard' && (
            <button
              type="button"
              onClick={() => handleCancelProposal(proposal.id)}
              disabled={accountOperationBusy || cancelingProposal === proposal.id || isRetrying}
              title="Discard this request: release any account lock and record it as discarded (this browser only — Guardian cannot propagate a discard to other signers)"
              className="text-[11px] font-[500] text-red-600 hover:text-red-700 disabled:opacity-50 cursor-pointer"
            >
              {cancelingProposal === proposal.id ? '…' : 'Discard'}
            </button>
          )}
        </div>
      </div>
      {rejection && (
        // The contract's own execution error for this note, from the node's network-tx-builder. Shown
        // whether the note has been `failed` (discarded) or is still being retried — a deterministic
        // rejection (e.g. "new max supply is less than current token supply") may be retried
        // indefinitely without ever being discarded, so this is often the only place the user sees why.
        <div
          className={`mt-1.5 text-[11px] leading-snug break-words rounded-[6px] px-2 py-1 ${
            state === 'failed' ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-800'
          }`}
        >
          <span className="font-[600]">{rejection.heading}</span>{rejection.detail && ` ${rejection.detail}`}
        </div>
      )}
    </div>
  );
}

/** Lifecycle status for the shown contract's admin ('custom' proposalType) proposals: proposal-level
 * state, and once executed, whether the admin note it carries has actually been consumed at the faucet. */
export function AdminProposalList({ proposals, target }: { proposals: Proposal[]; target: AdminTarget }) {
  const { dismissedProposalIds } = useMultisig();
  const adminProposals = useMemo(
    () => proposals.filter((p) => proposalBelongsTo(p.metadata, target.kind) && !dismissedProposalIds.has(p.id)),
    [proposals, dismissedProposalIds, target],
  );

  if (adminProposals.length === 0) return null;

  return (
    <div className="rounded-[10px] border border-[rgba(0,0,0,0.08)] p-4 md:p-5 bg-white">
      <div className="text-[14px] font-[600] text-[#111] mb-1">{target.labels.contractShort} admin proposals</div>
      <div className="flex flex-col">
        {adminProposals.map((proposal) => (
          <AdminProposalRow key={proposal.id} proposal={proposal} contractNoun={target.labels.contractNoun} />
        ))}
      </div>
    </div>
  );
}
