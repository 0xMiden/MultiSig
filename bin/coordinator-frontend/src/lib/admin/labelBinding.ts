import { decodeRecipeLabel, type AdminRecipe } from '@/lib/admin/recipe';

/**
 * The outcome of checking an admin proposal's description against the transaction it would sign.
 *
 * An admin proposal is a "custom" multisig proposal: the multisig client cannot rebuild it, so it
 * checks only that the proposal id is the commitment of its transaction summary. What the proposal
 * *does* is told by its label, which the proposer writes. A cosigner must not read or sign on that
 * label until the recipe in it has been rebuilt and shown to produce exactly that commitment.
 */
export type LabelBinding =
  | { status: 'verified' }
  /** The label describes another transaction, or another account's. */
  | { status: 'mismatch'; message: string }
  /** No label this console can decode, so nothing can be shown or checked. */
  | { status: 'unreadable'; message: string }
  /** The check could not run (node unreachable, chain behind). Not a match. */
  | { status: 'unverifiable'; message: string };

/** A binding as the UI holds it: the check may still be running. */
export type LabelBindingState = LabelBinding | { status: 'checking' };

interface LabelledProposal {
  id: string;
  metadata: { proposalType: string; rawProposalType?: string };
}

const hex = (value: string) => value.trim().replace(/^0x/i, '').toLowerCase();

/**
 * Rebuilds the transaction the label describes and compares its commitment with the proposal id.
 * `deriveCommitment` builds the admin request for a recipe and returns the commitment of the
 * summary it executes to (see `deriveAdminCommitment`); it is injected so this stays testable.
 */
export async function verifyAdminLabel(
  proposal: LabelledProposal,
  accountId: string,
  deriveCommitment: (recipe: AdminRecipe) => Promise<string>,
): Promise<LabelBinding> {
  const label = proposal.metadata.rawProposalType;
  const recipe = label ? decodeRecipeLabel(label) : null;
  if (!recipe) {
    return {
      status: 'unreadable',
      message: 'This proposal carries no description this console can read, so there is nothing to check before signing it.',
    };
  }
  const mismatch: LabelBinding = {
    status: 'mismatch',
    message: 'This proposal\'s description does not match the transaction it would sign. Do not sign it.',
  };
  // A recipe for another sender can never be this account's transaction.
  if (hex(recipe.senderAccountId) !== hex(accountId)) return mismatch;
  let derived: string;
  try {
    derived = await deriveCommitment(recipe);
  } catch (error) {
    return {
      status: 'unverifiable',
      message: `The description could not be checked against the transaction: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return hex(derived) === hex(proposal.id) ? { status: 'verified' } : mismatch;
}

/**
 * Whether a proposal's label is checked in the background. Only open custom proposals that are
 * still current: the rebuild runs on the account's present state, so a finished proposal, or one
 * whose nonce slot another transaction took, would not reproduce its commitment and can no longer
 * be signed anyway.
 */
export function labelBindingDue(
  proposal: { nonce: number; status: string; metadata: { proposalType: string } },
  accountNonce: bigint | null,
): boolean {
  if (proposal.metadata.proposalType !== 'custom') return false;
  if (proposal.status !== 'pending' && proposal.status !== 'ready') return false;
  return accountNonce === null || BigInt(proposal.nonce) > accountNonce;
}

/** How a list shows a custom proposal's description for a binding state. */
export interface DescriptionDisplay {
  /** Whether the decoded description may be shown at all. */
  show: boolean;
  tone: 'ok' | 'muted' | 'warn' | 'danger';
  note: string | null;
}

/**
 * `due` is {@link labelBindingDue} for the proposal. A description is shown as fact only once
 * verified; while the check runs it is held back, and on a mismatch it is replaced by the warning.
 */
export function shownDescription(binding: LabelBindingState | undefined, due: boolean): DescriptionDisplay {
  // A result from this session still holds after the proposal leaves the signable set.
  if (!due && binding?.status === 'verified') return { show: true, tone: 'ok', note: null };
  // A label proven forged or unreadable stays hidden: its description is never shown as history.
  if (!due && (binding?.status === 'mismatch' || binding?.status === 'unreadable')) {
    return { show: false, tone: 'danger', note: binding.message };
  }
  if (!due) {
    return { show: true, tone: 'muted', note: 'As described by its proposer; no longer checked, since it cannot be signed.' };
  }
  switch (binding?.status) {
    case 'verified':
      return { show: true, tone: 'ok', note: null };
    case 'mismatch':
    case 'unreadable':
      return { show: false, tone: 'danger', note: binding.message };
    case 'unverifiable':
      // Nothing a proposer wrote is shown unchecked: a rebuild that fails can be provoked.
      return { show: false, tone: 'warn', note: `${binding.message} Signing checks again.` };
    default:
      return { show: false, tone: 'muted', note: 'Checking this description against the transaction…' };
  }
}

/**
 * The scope label-check results belong to: the loaded account, not the `Multisig` object holding
 * it. A reload of the same account (after an execute, for one) keeps the results; another account,
 * or none, drops them. `null` with no account loaded.
 */
export function labelCheckScope(accountId: string | null | undefined): string | null {
  if (!accountId) return null;
  return accountId.replace(/^0x/i, '').toLowerCase();
}

/** Normalizes a proposal id for label-binding and verified-set keys (trim, strip `0x`, lowercase). */
export const normalizeProposalId = (id: string): string => hex(id);

const BINDING_PRECEDENCE: Readonly<Record<string, number>> = {
  mismatch: 4,
  unreadable: 3,
  unverifiable: 2,
  checking: 1,
  verified: 0,
};

/** Looks up a label binding by normalized hex proposal id, preferring stricter statuses if duplicate keys exist. */
export function lookupLabelBinding<T extends { status: string }>(
  bindings: Readonly<Record<string, T>> | undefined,
  proposalId: string,
): T | undefined {
  if (!bindings) return undefined;
  const target = normalizeProposalId(proposalId);
  let best: T | undefined;
  for (const [key, value] of Object.entries(bindings)) {
    if (normalizeProposalId(key) !== target) continue;
    if (!best || (BINDING_PRECEDENCE[value.status] ?? -1) > (BINDING_PRECEDENCE[best.status] ?? -1)) {
      best = value;
    }
  }
  return best;
}

/**
 * Returns normalized proposal ids whose highest-precedence binding is `'verified'`.
 * Conflicting stricter or transient keys exclude the id from verified sets.
 */
export function verifiedProposalIds(
  bindings: Readonly<Record<string, LabelBindingState>>,
): Set<string> {
  const best = new Map<string, { status: string; rank: number }>();
  for (const [key, value] of Object.entries(bindings)) {
    const id = normalizeProposalId(key);
    const rank = BINDING_PRECEDENCE[value.status] ?? -1;
    const prev = best.get(id);
    if (!prev || rank > prev.rank) best.set(id, { status: value.status, rank });
  }
  const verified = new Set<string>();
  for (const [id, entry] of best) {
    if (entry.status === 'verified') verified.add(id);
  }
  return verified;
}

/** Sorted comma-joined key of {@link verifiedProposalIds} for referentially stable React memos. */
export function verifiedProposalIdsKey(
  bindings: Readonly<Record<string, LabelBindingState>>,
): string {
  return [...verifiedProposalIds(bindings)].sort().join(',');
}

/** Single-flight async serializer: at most one task runs at a time and rejections never poison the queue. */
export function createSerialQueue(): {
  readonly busy: boolean;
  run<T>(fn: () => Promise<T>): Promise<T>;
} {
  let tail: Promise<void> = Promise.resolve();
  let inFlight = 0;
  return {
    get busy() {
      return inFlight > 0;
    },
    run<T>(fn: () => Promise<T>): Promise<T> {
      inFlight += 1;
      const runTask = async (): Promise<T> => {
        try {
          return await fn();
        } finally {
          inFlight -= 1;
        }
      };
      const result = tail.then(runTask, runTask);
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
}

/**
 * Merges a completed label check into the existing state for a proposal id:
 * - `'background'`: never overwrites a non-checking verdict with `'checking'`/`'unverifiable'`,
 *   and never downgrades `'mismatch'`/`'unreadable'` to a weaker status;
 * - `'foreground'`: allows a fresh decisive verdict, but never lets transient `'unverifiable'`
 *   erase an existing `'mismatch'`/`'unreadable'` verdict.
 */
export function mergeLabelBinding(
  prev: LabelBindingState | undefined,
  next: LabelBindingState,
  source: 'background' | 'foreground',
): LabelBindingState {
  if (!prev) return next;
  const isStrict = (status: string) => status === 'mismatch' || status === 'unreadable';
  if (source === 'background') {
    if (prev.status === 'checking') return next;
    if (next.status === 'checking' || next.status === 'unverifiable') return prev;
    if (isStrict(prev.status)) {
      return (BINDING_PRECEDENCE[next.status] ?? -1) > (BINDING_PRECEDENCE[prev.status] ?? -1) ? next : prev;
    }
    return next;
  }
  if (next.status === 'unverifiable' && isStrict(prev.status)) return prev;
  return next;
}

/**
 * Keeps verified, unreadable, and proven mismatch label checks across a sync under normalized keys,
 * dropping only transient unverifiable/checking entries so neither a sync error nor a nonce shift
 * interrupting a re-check can hide a proven forged description as muted history.
 */
export function bindingsToKeepAfterSync(
  bindings: Readonly<Record<string, LabelBindingState>>,
  opts?: {
    prevProposals?: ReadonlyArray<LabelledProposal>;
    nextProposals?: ReadonlyArray<LabelledProposal>;
    checkedLabels?: ReadonlyMap<string, string | undefined>;
  },
): Record<string, LabelBindingState> {
  const prevRaw = new Map<string, string | undefined>();
  if (opts?.prevProposals) {
    for (const p of opts.prevProposals) prevRaw.set(normalizeProposalId(p.id), p.metadata.rawProposalType);
  }
  const nextRaw = new Map<string, string | undefined>();
  if (opts?.nextProposals) {
    for (const p of opts.nextProposals) nextRaw.set(normalizeProposalId(p.id), p.metadata.rawProposalType);
  }
  const kept: Record<string, LabelBindingState> = {};
  for (const [id, binding] of Object.entries(bindings)) {
    if (binding.status === 'verified' || binding.status === 'unreadable' || binding.status === 'mismatch') {
      const key = normalizeProposalId(id);
      if (nextRaw.has(key)) {
        const hasBaseline = opts?.checkedLabels?.has(key) || prevRaw.has(key);
        const baseline = opts?.checkedLabels?.has(key) ? opts.checkedLabels.get(key) : prevRaw.get(key);
        if (hasBaseline && nextRaw.get(key) !== baseline) continue;
      }
      const prev = kept[key];
      if (!prev || (BINDING_PRECEDENCE[binding.status] ?? -1) > (BINDING_PRECEDENCE[prev.status] ?? -1)) {
        kept[key] = binding;
      }
    }
  }
  return kept;
}

/**
 * Preserves label-check verdicts across a Guardian reconnect or switch:
 * - On the same Guardian URL (`sameGuardian`), delegates to `bindingsToKeepAfterSync`
 *   so mutated `rawProposalType` entries are still invalidated.
 * - On a different Guardian URL, drops `'verified'`, `'checking'`, and `'unverifiable'`
 *   (labels are mutable per Guardian), while preserving proven `'mismatch'`/`'unreadable'`
 *   verdicts unless the proposal appears in `nextProposals` without a matching checked/prior `rawProposalType`.
 */
export function bindingsToKeepOnGuardianSwitch(
  bindings: Readonly<Record<string, LabelBindingState>>,
  prevProposals: ReadonlyArray<LabelledProposal>,
  nextProposals: ReadonlyArray<LabelledProposal>,
  sameGuardian: boolean,
  checkedLabels?: ReadonlyMap<string, string | undefined>,
): Record<string, LabelBindingState> {
  if (sameGuardian) {
    return bindingsToKeepAfterSync(bindings, { prevProposals, nextProposals, checkedLabels });
  }
  const prevRaw = new Map<string, string | undefined>();
  for (const p of prevProposals) prevRaw.set(normalizeProposalId(p.id), p.metadata.rawProposalType);
  const nextRaw = new Map<string, string | undefined>();
  for (const p of nextProposals) nextRaw.set(normalizeProposalId(p.id), p.metadata.rawProposalType);
  const kept: Record<string, LabelBindingState> = {};
  for (const [id, binding] of Object.entries(bindings)) {
    if (binding.status !== 'mismatch' && binding.status !== 'unreadable') continue;
    const key = normalizeProposalId(id);
    if (nextRaw.has(key)) {
      const hasBaseline = checkedLabels?.has(key) || prevRaw.has(key);
      const baseline = checkedLabels?.has(key) ? checkedLabels.get(key) : prevRaw.get(key);
      if (!hasBaseline || nextRaw.get(key) !== baseline) continue;
    }
    const prev = kept[key];
    if (!prev || (BINDING_PRECEDENCE[binding.status] ?? -1) > (BINDING_PRECEDENCE[prev.status] ?? -1)) {
      kept[key] = binding;
    }
  }
  return kept;
}

/**
 * Decides what to do with a background `verifyAdminLabel` result when it completes:
 * - `'drop'` if the account or generation changed meanwhile;
 * - `'retry'` if a nonce-dependent non-verified result raced with a nonce advance (static `'unreadable'` always stores);
 * - `'store'` otherwise.
 */
export function resolveBackgroundLabelResult(args: {
  startGen: number;
  currentGen: number;
  startScope: string | null;
  currentScope: string | null;
  startNonce: bigint | null;
  currentNonce: bigint | null;
  status: LabelBinding['status'];
}): 'drop' | 'retry' | 'store' {
  if (args.startGen !== args.currentGen || args.startScope !== args.currentScope) return 'drop';
  if (args.status !== 'verified' && args.status !== 'unreadable' && args.startNonce !== args.currentNonce) return 'retry';
  return 'store';
}
