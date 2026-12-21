import { TransactionSummary } from '@miden-sdk/miden-sdk';
import { GuardianHttpError, type AbandonStatus } from '@openzeppelin/guardian-client';
import type { Multisig } from '@openzeppelin/miden-multisig-client';
import { base64ToBytes } from './base64';
import { errorText } from './errors';

/**
 * Execute pushes the delta to Guardian, which co-signs it and records it as
 * the account's pending *candidate*, before the transaction is proved and
 * submitted. While a candidate exists Guardian refuses every other push for
 * the account (HTTP 409 `conflict_pending_delta`): the account is locked until
 * the candidate lands, is abandoned, or Guardian's worker gives up on it (about
 * 18 minutes after the push with Guardian's production settings).
 */
export function isPendingCandidateError(error: unknown): boolean {
  if (error instanceof GuardianHttpError && error.code === 'conflict_pending_delta') {
    return true;
  }
  const message = errorText(error) ?? (typeof error === 'string' || (error !== null && typeof error === 'object') ? '' : String(error));
  // Pre-0.18 Guardian wording, kept for older deployments.
  return message.includes('non-canonical delta pending') || message.includes('ConflictPendingDelta');
}

/**
 * How long a candidate must have been pending before any signer may abandon
 * it. No live execution takes this long: tokens with transfer policies expire
 * a transaction about a minute after its reference block, remote proofs take
 * seconds and the slowest in-browser proof about a minute and a half. Guardian
 * still re-checks the chain before releasing, and refuses if the transaction
 * landed.
 */
export const UNLOCK_AFTER_MS = 3 * 60_000;

/** The candidate holding an account's Guardian lock. */
export interface LockedCandidate {
  proposalId: string;
  nonce: number;
  /** When Guardian accepted the push, in ms since the epoch. */
  lockedAt: number;
}

interface DeltaReader {
  getDelta(accountId: string, nonce: number): Promise<{
    status: { status: string; timestamp?: string };
    deltaPayload?: { txSummary?: { data?: unknown } };
  }>;
}

/** A proposal's id is its transaction summary's commitment. */
function summaryCommitment(txSummaryBase64: string): string {
  const summary = TransactionSummary.deserialize(base64ToBytes(txSummaryBase64));
  try {
    const commitment = summary.toCommitment();
    try {
      return commitment.toHex();
    } finally {
      try { commitment.free(); } catch { /* best-effort WASM cleanup */ }
    }
  } finally {
    try { summary.free(); } catch { /* best-effort WASM cleanup */ }
  }
}

const sameWord = (a: string, b: string) => a.replace(/^0x/i, '').toLowerCase() === b.replace(/^0x/i, '').toLowerCase();

function guardianOf(multisig: object): DeltaReader | null {
  const guardian = (multisig as { guardian?: Partial<DeltaReader> }).guardian;
  return typeof guardian?.getDelta === 'function' ? (guardian as DeltaReader) : null;
}

export type CandidateLookup =
  | { kind: 'found'; candidate: LockedCandidate }
  | { kind: 'none' }
  | { kind: 'unknown'; reason: string };

/**
 * Finds which of the account's open proposals Guardian holds as the pending
 * candidate. Guardian stores an executed proposal's delta under the proposal's
 * nonce, so a read of each open proposal's nonce identifies the lock and its
 * age. Read-only: nothing is abandoned here.
 */
export async function findLockedCandidate(
  multisig: Pick<Multisig, 'accountId'> & object,
  proposals: ReadonlyArray<{ id: string; nonce: number }>,
  commitmentOf: (txSummaryBase64: string) => string = summaryCommitment,
): Promise<CandidateLookup> {
  const guardian = guardianOf(multisig);
  if (!guardian) return { kind: 'unknown', reason: 'Guardian client unavailable' };
  let failure: string | null = null;
  const seen = new Set<number>();
  for (const proposal of proposals) {
    if (seen.has(proposal.nonce)) continue;
    seen.add(proposal.nonce);
    try {
      const delta = await guardian.getDelta(multisig.accountId, proposal.nonce);
      if (delta.status.status !== 'candidate') continue;
      const lockedAt = Date.parse(delta.status.timestamp ?? '');
      if (!Number.isFinite(lockedAt)) return { kind: 'unknown', reason: 'Guardian returned no lock time' };
      // A proposal's id is the commitment of its summary, so the candidate is
      // named by the summary Guardian holds, whether or not the local list
      // (which can be stale) has it; Guardian checks the id again on abandon.
      // Several open proposals can share a nonce (Guardian 0.18.1 labels each
      // with the account nonce it reaches): without a summary, a lone proposal
      // is taken on trust and several are left unnamed.
      const sharing = proposals.filter((p) => p.nonce === proposal.nonce);
      const data = delta.deltaPayload?.txSummary?.data;
      const commitment = typeof data === 'string' ? commitmentOf(data) : '';
      const proposalId = commitment
        ? sharing.find((p) => sameWord(p.id, commitment))?.id ?? commitment
        : sharing.length === 1 ? proposal.id : '';
      return { kind: 'found', candidate: { proposalId, nonce: proposal.nonce, lockedAt } };
    } catch (error) {
      if (error instanceof GuardianHttpError && error.code === 'delta_not_found') continue;
      failure = errorText(error) ?? (typeof error === 'string' || (error !== null && typeof error === 'object') ? 'Unknown error' : String(error));
    }
  }
  return failure ? { kind: 'unknown', reason: failure } : { kind: 'none' };
}

/** Milliseconds until any signer may unlock this candidate; 0 when it already may. */
export function msUntilUnlockable(candidate: LockedCandidate, now: number = Date.now()): number {
  return Math.max(0, candidate.lockedAt + UNLOCK_AFTER_MS - now);
}

/**
 * Proof that an execute from this page reached Guardian. The prover workflow
 * runs only after Guardian accepted the push, so its start is recorded here.
 * In memory on purpose: it only has to survive until the same execute's error
 * handler reads it.
 */
const pushedExecutions = new Map<string, number>();

export function markExecutionPushed(accountId: string): void {
  pushedExecutions.set(accountId.toLowerCase(), Date.now());
}

export function clearExecutionPushed(accountId: string): void {
  pushedExecutions.delete(accountId.toLowerCase());
}

export function executionWasPushed(accountId: string): boolean {
  return pushedExecutions.has(accountId.toLowerCase());
}

export type ReleaseOutcome = Exclude<AbandonStatus, 'waiting'> | 'timeout';

export interface ReleaseOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Stop polling early (e.g. the user switched account); resolves 'timeout'. */
  cancelled?: () => boolean;
}

type AbandonApi = Pick<Multisig, 'abandonCandidate' | 'abandonStatus'>;

/**
 * Ask Guardian to abandon `candidate` and wait for the outcome.
 *
 * Guardian abandons one delta, named by its nonce and proposal id, and the
 * request returns that delta's commitment. Another delta can take the nonce
 * afterwards, so the outcome is polled by the commitment. A candidate this
 * page could not match to a proposal (`findLockedCandidate` left its id empty)
 * is refused before Guardian is asked.
 *
 * Guardian only releases the account after its worker confirms, over a short
 * quarantine, that the transaction did not land on-chain; if it did land the
 * request resolves to `'landed'` and nothing is discarded. `'retained'` means
 * the account was unlocked but the on-chain outcome is still unresolved: it
 * must never be read as "the transaction did not land". Retries are
 * idempotent, so calling this again after a timeout is safe.
 */
export async function releasePendingCandidate(
  multisig: AbandonApi,
  { nonce, proposalId }: Pick<LockedCandidate, 'nonce' | 'proposalId'>,
  { pollIntervalMs = 3_000, timeoutMs = 120_000, sleep = defaultSleep, cancelled = () => false }: ReleaseOptions = {},
): Promise<ReleaseOutcome> {
  if (!proposalId) {
    throw new Error('Guardian holds an execution this page cannot match to a proposal. Sync and try again.');
  }
  let commitment: string;
  try {
    const request = await multisig.abandonCandidate(nonce, proposalId);
    if (request.state === 'abandoned' || request.state === 'retained') return request.state;
    commitment = request.commitment;
  } catch (error) {
    if (error instanceof GuardianHttpError && error.code === 'candidate_landed') return 'landed';
    throw error;
  }

  for (let waited = 0; waited < timeoutMs; waited += pollIntervalMs) {
    await sleep(pollIntervalMs);
    if (cancelled()) return 'timeout';
    const status = await multisig.abandonStatus(nonce, commitment);
    if (status !== 'waiting') return status;
  }
  return 'timeout';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** What discarding a proposal does, given how Guardian answered the request to release it. */
export type CancelDecision =
  | { kind: 'discard' }
  /** Its transaction landed: it is recorded as executed, not hidden as discarded. */
  | { kind: 'executed'; message: string }
  /** Guardian may still land it, or could not be asked: nothing is recorded. */
  | { kind: 'unresolved'; message: string };

/**
 * A discard is recorded in this browser only and hides the proposal, so it must not hide one whose
 * transaction landed or may still land. `result` is {@link releasePendingCandidate}'s outcome, or
 * the error it threw.
 */
export function cancelDecision(
  result: { outcome: ReleaseOutcome } | { error: unknown },
  options: { classifyError?: (error: unknown) => string | null } = {},
): CancelDecision {
  if ('outcome' in result) {
    if (result.outcome === 'abandoned') return { kind: 'discard' };
    if (result.outcome === 'landed') {
      return { kind: 'executed', message: 'This transaction was executed after all, so it was not discarded.' };
    }
    return {
      kind: 'unresolved',
      message: 'Guardian still holds an execution of this proposal, which may yet land. It was not discarded; try again in a moment.',
    };
  }
  // Guardian holds no execution for this proposal: there is nothing to release.
  if (result.error instanceof GuardianHttpError && result.error.code === 'delta_not_found') return { kind: 'discard' };
  const classified = options.classifyError?.(result.error);
  if (classified) return { kind: 'unresolved', message: classified };
  const reason = errorText(result.error)
    ?? (typeof result.error === 'string' || (result.error !== null && typeof result.error === 'object') ? 'Unknown error' : String(result.error));
  return {
    kind: 'unresolved',
    message: `Guardian could not be asked whether this proposal is being executed (${reason}). It was not discarded; try again.`,
  };
}
