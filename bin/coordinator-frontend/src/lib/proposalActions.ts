import {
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

  if (canExecute(proposal)) {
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
 * Whether a proposal with its signatures can be executed. Multisig client 0.21
 * leaves a proposal this client built `unchecked` (one from Guardian's listing
 * is always verified or failed), and verifies it itself before signing and
 * before executing, so only a failed verification holds a proposal back.
 */
export function canExecute(proposal: Proposal): boolean {
  return proposal.status === 'ready' && proposal.verification.status !== 'failed';
}

/**
 * The open proposals whose verification failed for a passing reason, which a
 * sync retries without being asked. Each is tried once (`tried`), so a
 * proposal that keeps failing cannot loop.
 */
export function proposalsToVerify(proposals: readonly Proposal[], tried: ReadonlySet<string>): Proposal[] {
  return proposals.filter(
    (proposal) =>
      proposal.status !== 'finalized'
      && proposal.verification.status === 'failed' && proposal.verification.retryable
      && !tried.has(proposal.id),
  );
}

/**
 * The proposals that can still execute: open, not discarded in this browser, not outdated (their
 * nonce slot taken, once the account nonce is known) and not failed verification for good.
 * Background work and single-purpose checks consider only these.
 */
export function liveProposals<P extends {
  id: string;
  status: string;
  nonce?: number;
  verification?: { status: string; retryable?: boolean };
}>(proposals: readonly P[], dismissed: ReadonlySet<string>, accountNonce: bigint | null): P[] {
  return openProposals(proposals, dismissed).filter((p) =>
    !(accountNonce !== null && p.nonce !== undefined && BigInt(p.nonce) <= accountNonce)
    && !(p.verification?.status === 'failed' && p.verification.retryable === false));
}

/**
 * Whether a live proposal already asks to bring receiving down to a single signer. One discarded
 * here or outdated will never execute, so it must not hold back asking again.
 */
export function singleSignerReceivePending(
  proposals: ReadonlyArray<Parameters<typeof liveProposals>[0][number] & {
    metadata: { proposalType: string; targetProcedure?: string; targetThreshold?: number };
  }>,
  dismissed: ReadonlySet<string>,
  accountNonce: bigint | null,
): boolean {
  return liveProposals(proposals, dismissed, accountNonce).some(
    (p) =>
      p.metadata.proposalType === 'update_procedure_threshold'
      && p.metadata.targetProcedure === 'receive_asset'
      && p.metadata.targetThreshold === 1,
  );
}

/** The proposals still open and not discarded in this browser: what lists and background work consider. */
export function openProposals<P extends { id: string; status: string }>(proposals: readonly P[], dismissed: ReadonlySet<string>): P[] {
  return proposals.filter((p) => (p.status === 'pending' || p.status === 'ready') && !dismissed.has(p.id));
}

/**
 * A synchronous lock for one account operation at a time. React state updates land a render
 * later, so two clicks in the same tick would both pass a state check; this one does not.
 */
export interface OperationLock {
  readonly holder: string | null;
  /** Takes the lock for `id`; false while any operation holds it. */
  tryAcquire(id: string): boolean;
  /** Releases the lock if `id` holds it. */
  release(id: string): void;
  /** Resolves once the lock is currently free (or after the active holder releases it). */
  waitUntilFree(): Promise<void>;
}

export function createOperationLock(): OperationLock {
  let holder: string | null = null;
  let waiters: Array<() => void> = [];
  return {
    get holder() {
      return holder;
    },
    tryAcquire(id) {
      if (holder !== null) return false;
      holder = id;
      return true;
    },
    release(id) {
      if (holder !== id) return;
      holder = null;
      const pending = waiters;
      waiters = [];
      for (const wake of pending) wake();
    },
    waitUntilFree() {
      if (holder === null) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}

/**
 * Waits until `lock` is free after all intervening holders release.
 * Returns `false` if `isCancelled` becomes true before returning control.
 */
export async function waitUntilLockFree(
  lock: OperationLock,
  isCancelled?: () => boolean,
): Promise<boolean> {
  while (lock.holder !== null) {
    await lock.waitUntilFree();
    if (isCancelled?.()) return false;
  }
  return !isCancelled?.();
}

/** Synchronous single-flight guard for async submit handlers before React commits `disabled`. */
export interface SubmitGuard {
  readonly active: boolean;
  run<T>(fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
}

export function createSubmitGuard(): SubmitGuard {
  let active = false;
  return {
    get active() {
      return active;
    },
    async run(fn) {
      if (active) return { ran: false };
      active = true;
      try {
        return { ran: true, value: await fn() };
      } finally {
        active = false;
      }
    },
  };
}

/** What runs on the account, as a proposal's action button sees it. */
export interface ProposalButtonOps {
  signingProposal: string | null;
  executingProposal: string | null;
  releasingCandidate: boolean;
  /** Any account operation in flight (signing, executing, loading, syncing, …). */
  accountOperationBusy: boolean;
  /** This button's action is a retry and a sync is running. */
  retrySyncing: boolean;
}

/**
 * Whether a proposal's button is labelled as signing or executing, and whether it is disabled:
 * every proposal's button is, while any account operation runs, not only the one in progress.
 */
export function proposalButtonBusy(
  proposalId: string,
  ops: ProposalButtonOps,
): { signing: boolean; executing: boolean; busy: boolean } {
  const signing = ops.signingProposal === proposalId;
  const executing = ops.executingProposal === proposalId;
  const busy = signing || executing || ops.signingProposal !== null || ops.executingProposal !== null
    || ops.releasingCandidate || ops.accountOperationBusy || ops.retrySyncing;
  return { signing, executing, busy };
}
