import { GuardianHttpError } from '@openzeppelin/guardian-client';

/**
 * Whether a failed Guardian call is worth repeating unchanged: server-side or
 * network trouble, or an error Guardian itself marks retryable. Client errors
 * (bad input, limits, conflicts, auth) are not retried.
 */
export function isTransientGuardianError(error: unknown): boolean {
  if (error instanceof GuardianHttpError) {
    return error.status >= 500 || error.status === 429 || error.meta?.retryable === true;
  }
  // fetch() rejects with a TypeError when the request never got a response.
  return error instanceof TypeError && /fetch|network/i.test(error.message);
}

export interface RetryOptions {
  attempts?: number;
  delaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, error: unknown) => void;
}

type PushDeltaProposal = (...args: unknown[]) => Promise<unknown>;

interface GuardianPusher {
  pushDeltaProposal: PushDeltaProposal;
}

/** Guardian clients already retrying: one client serves every multisig of a session. */
const retrying = new WeakSet<object>();

/**
 * Makes the multisig's Guardian client re-send a proposal push that fails for
 * a transient reason. The SDK builds each proposal (nonce, salt, summary),
 * signs it when it signs on create, and then makes one `pushDeltaProposal`
 * call; the retry repeats that call with the same request, so the proposal is
 * neither rebuilt nor signed again. Guardian keys a proposal by its summary's
 * commitment (its id) and answers a repeated push with the stored copy, so a
 * push whose response was lost does not create a duplicate.
 *
 * Each attempt authenticates afresh inside the Guardian client. With a
 * Guardian session that is silent; without one (declined, expired or
 * unsupported) the wallet signs every request, so a retry is another wallet
 * or Ledger approval, as it was when the retry wrapped `createProposal`.
 *
 * A Guardian client is wrapped once, however many multisigs share it; the
 * options of the first call apply. A client the multisig is later pointed at
 * (`setGuardianClient`, a Guardian switch) is wrapped when it is set. Returns
 * false, leaving the SDK untouched, if the multisig has no Guardian client
 * with that method.
 */
export function retryProposalSubmission(multisig: object, options: RetryOptions = {}): boolean {
  const target = multisig as GuardianUser;
  if (!wrapGuardian(target.guardian, options)) return false;
  usedBy(target.guardian as object, target);
  const setGuardianClient = target.setGuardianClient;
  if (typeof setGuardianClient === 'function') {
    target.setGuardianClient = function setAndWrap(client: unknown) {
      setGuardianClient.call(multisig, client);
      if (wrapGuardian(client, options)) usedBy(client as object, target);
    };
  }
  return true;
}

interface GuardianUser { guardian?: unknown; setGuardianClient?: (client: unknown) => void }

// The multisigs that were given each wrapped Guardian client. A retry goes
// ahead only while one of them still points at that client: after a Guardian
// switch, a waiting retry must not submit to the Guardian the user left.
const users = new WeakMap<object, Set<GuardianUser>>();
function usedBy(client: object, multisig: GuardianUser): void {
  const set = users.get(client) ?? new Set<GuardianUser>();
  set.add(multisig);
  users.set(client, set);
}
function stillInUse(client: object): boolean {
  const set = users.get(client);
  if (!set) return true;
  for (const multisig of set) if (multisig.guardian === client) return true;
  return false;
}

function wrapGuardian(client: unknown, options: RetryOptions): boolean {
  const guardian = client as Partial<GuardianPusher> | null | undefined;
  const original = guardian?.pushDeltaProposal;
  if (!guardian || typeof original !== 'function') return false;
  if (retrying.has(guardian)) return true;
  const {
    attempts = 3,
    delaysMs = [1_000, 3_000],
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    onRetry,
  } = options;

  guardian.pushDeltaProposal = async function pushWithRetry(...args: unknown[]) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await original.apply(guardian, args);
      } catch (error) {
        if (attempt >= attempts || !isTransientGuardianError(error)) throw error;
        onRetry?.(attempt, error);
        await sleep(delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 0);
        if (!stillInUse(guardian)) throw error;
      }
    }
  };
  retrying.add(guardian);
  return true;
}
