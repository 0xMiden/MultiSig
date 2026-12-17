import {
  isProposalActionable,
  type DetectedMultisigConfig,
  type Proposal,
} from '@openzeppelin/miden-multisig-client';
import { getEffectiveThreshold } from '@/lib/procedures';

export type ProposalAction = 'sign' | 'execute' | 'retry' | 'recreate' | 'none';

export interface ProposalActionState {
  action: ProposalAction;
  actionLabel: string;
  statusLabel: string;
  signatureCount: number;
  requiredSignatures: number;
  hasSigned: boolean;
  signerEligible: boolean;
  disabled: boolean;
}

function sameCommitment(left: string, right: string): boolean {
  return left.replace(/^0x/i, '').toLowerCase() === right.replace(/^0x/i, '').toLowerCase();
}

export function getProposalActionState(
  proposal: Proposal,
  config: DetectedMultisigConfig | null,
  activeCommitment: string | null,
  fallbackThreshold = 0,
  accountNonce: bigint | null = null,
): ProposalActionState {
  const signatureCount = proposal.signatures.length;
  const requiredSignatures = proposal.metadata.requiredSignatures
    ?? (config
      ? getEffectiveThreshold(
          proposal.metadata.proposalType,
          config.threshold,
          config.procedureThresholds,
        )
      : fallbackThreshold);
  const hasSigned = Boolean(
    activeCommitment
      && proposal.signatures.some((signature) => sameCommitment(signature.signerId, activeCommitment)),
  );
  const signerEligible = Boolean(
    activeCommitment
      && config?.signerCommitments.some((commitment) => sameCommitment(commitment, activeCommitment)),
  );

  const common = { signatureCount, requiredSignatures, hasSigned, signerEligible };

  if (proposal.status === 'finalized') {
    return { ...common, action: 'none', actionLabel: 'Completed', statusLabel: 'Completed', disabled: true };
  }

  // Guardian 0.18.1 labels a proposal with the account nonce its transaction
  // reaches. At or below the account's nonce, another transaction already
  // took that slot: the proposal can never execute, so nobody should sign it.
  if (accountNonce !== null && BigInt(proposal.nonce) <= accountNonce) {
    return {
      ...common,
      action: 'recreate',
      actionLabel: 'Create again',
      statusLabel: 'Outdated: another transaction was executed first',
      disabled: false,
    };
  }

  // Multisig client 0.21 leaves a proposal this client has just created
  // unchecked: the next sync verifies it. The button runs that sync, so the
  // proposal never waits behind a disabled one.
  if (proposal.verification.status === 'unchecked') {
    return {
      ...common,
      action: 'retry',
      actionLabel: 'Verify',
      statusLabel: 'Not verified yet',
      disabled: false,
    };
  }

  if (proposal.verification.status === 'failed') {
    return proposal.verification.retryable
      ? {
          ...common,
          action: 'retry',
          actionLabel: 'Retry',
          statusLabel: 'Temporarily unavailable',
          disabled: false,
        }
      : {
          ...common,
          action: 'recreate',
          actionLabel: 'Create again',
          statusLabel: 'Proposal no longer valid',
          disabled: false,
        };
  }

  if (isProposalActionable(proposal)) {
    return {
      ...common,
      action: 'execute',
      actionLabel: 'Execute',
      statusLabel: 'Ready to execute',
      disabled: false,
    };
  }

  if (!activeCommitment) {
    return {
      ...common,
      action: 'none',
      actionLabel: 'Connect signer',
      statusLabel: 'Signer connection required',
      disabled: true,
    };
  }

  if (!signerEligible) {
    return {
      ...common,
      action: 'none',
      actionLabel: 'Not a signer',
      statusLabel: 'Current wallet cannot sign',
      disabled: true,
    };
  }

  if (hasSigned) {
    return {
      ...common,
      action: 'none',
      actionLabel: 'Signed',
      statusLabel: 'Your signature was added',
      disabled: true,
    };
  }

  if (requiredSignatures < 1) {
    return {
      ...common,
      action: 'none',
      actionLabel: 'Unavailable',
      statusLabel: 'Signature threshold unavailable',
      disabled: true,
    };
  }

  return {
    ...common,
    action: 'sign',
    actionLabel: 'Sign',
    statusLabel: `${signatureCount}/${requiredSignatures} signed`,
    disabled: false,
  };
}

/**
 * The open proposals a sync should verify without being asked: ones not
 * verified yet and ones whose verification failed for a passing reason. Each
 * is tried once (`tried`), so a proposal that stays unverified cannot loop.
 */
export function proposalsToVerify(proposals: readonly Proposal[], tried: ReadonlySet<string>): Proposal[] {
  return proposals.filter(
    (proposal) =>
      proposal.status !== 'finalized'
      && (proposal.verification.status === 'unchecked'
        || proposal.verification.status === 'failed' && proposal.verification.retryable)
      && !tried.has(proposal.id),
  );
}
