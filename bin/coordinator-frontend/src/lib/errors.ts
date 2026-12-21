import { GuardianHttpError } from '@openzeppelin/guardian-client';

/**
 * An error whose message is written for the user: handlers show it as it is,
 * never reworded into a wallet or network error.
 */
export class UserFacingError extends Error {
  override name = 'UserFacingError';
}

const MAX_ERROR_CHAIN_NODES = 8;

/** Walk an error and any wrapped `.error` / `.cause` objects (cycle-safe, bounded BFS). */
export function errorChain(err: unknown): object[] {
  const seen = new Set<object>();
  const queue: unknown[] = [err];
  const chain: object[] = [];
  while (queue.length > 0 && chain.length < MAX_ERROR_CHAIN_NODES) {
    const cur = queue.shift();
    if (cur === null || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    chain.push(cur);
    const wrapped: unknown = Reflect.get(cur, 'error');
    const cause: unknown = Reflect.get(cur, 'cause');
    if (wrapped !== null && typeof wrapped === 'object' && !seen.has(wrapped)) {
      queue.push(wrapped);
    }
    if (cause !== null && typeof cause === 'object' && !seen.has(cause)) {
      queue.push(cause);
    }
  }
  return chain;
}

function stringField(obj: object, key: string): string {
  const value: unknown = Reflect.get(obj, key);
  return typeof value === 'string' ? value : '';
}

/** Whether `err` or any wrapped `.error` / `.cause` object in its bounded chain is a `GuardianHttpError`. */
export function hasGuardianHttpError(err: unknown): boolean {
  return err !== null && typeof err === 'object' && errorChain(err).some((cur) => cur instanceof GuardianHttpError);
}

/**
 * What a thrown value says. A wallet extension rejects with objects of its own realm, which are
 * not `instanceof Error` on this page: their `message` (and `code`) is read all the same.
 */
export function errorText(err: unknown): string | null {
  if (typeof err === 'string') return err.trim() ? err : null;
  if (err === null || typeof err !== 'object') return null;
  if (err instanceof Error && err.message.trim()) return err.message;
  for (const cur of errorChain(err)) {
    const message = stringField(cur, 'message');
    if (!message.trim()) continue;
    const code = stringField(cur, 'code');
    return code.trim() ? `${message} (${code})` : message;
  }
  return null;
}

/** First non-empty trimmed `name` on `err` or its bounded `.error` / `.cause` chain. */
export function firstErrorName(err: unknown, chain?: object[]): string {
  if (err === null || typeof err !== 'object') return '';
  const top = stringField(err, 'name').trim();
  if (top) return top;
  for (const cur of chain ?? errorChain(err)) {
    const name = stringField(cur, 'name').trim();
    if (name) return name;
  }
  return '';
}

/** Return `errorText(err)`, or `fallback` when empty/blank, nullish, or object-like. */
export function errorTextOrFallback(err: unknown, fallback: string): string {
  return errorText(err) ?? (err == null || typeof err === 'string' || typeof err === 'object' ? fallback : String(err));
}

export function formatError(err: unknown, prefix?: string): string {
  const message = errorText(err) ?? 'Unknown error';
  return prefix ? `${prefix}: ${message}` : message;
}

export const BREAD_CANNOT_SIGN =
  'This Bread version cannot sign for a multisig. Update Bread, or use Ledger.';

function guardianAuthFailed401(err: GuardianHttpError): boolean {
  if (err.status !== 401) return false;
  if (err.code === 'authentication_failed') return true;
  if (err.code !== null || err.rawCode !== null) return false;
  try {
    const parsed: unknown = JSON.parse(err.body);
    if (parsed !== null && typeof parsed === 'object') {
      return stringField(parsed, 'code').trim().toLowerCase() === 'authentication_failed';
    }
  } catch {
    return false;
  }
  return false;
}

const dedicatedRequestErrors = new WeakSet<object>();

/** Record that an error came from a dedicated Bread request (not raw `signBytes`). */
export function markDedicatedRequestError(err: unknown): void {
  if (err !== null && typeof err === 'object') dedicatedRequestErrors.add(err);
}

/**
 * Whether `err` is how a Bread without the dedicated multisig requests fails:
 * it refuses the raw word (INVALID_PARAMS, "signs only arbitrary signing
 * inputs"), or signs a domain-separated commitment that Guardian answers with
 * 401 `authentication_failed`. Only meaningful when that Bread lacks the requests.
 */
export function breadCannotSign(err: unknown, breadLacksDedicatedRequests: boolean): boolean {
  if (!breadLacksDedicatedRequests || err === null || typeof err !== 'object') return false;
  const chain = errorChain(err);
  if (chain.some((cur) => dedicatedRequestErrors.has(cur))) return false;
  for (const cur of chain) {
    if (cur instanceof GuardianHttpError && guardianAuthFailed401(cur)) {
      return true;
    }
    const message = stringField(cur, 'message').toLowerCase();
    if (message.includes('signs only arbitrary signing inputs')) return true;
    const name = stringField(cur, 'name').trim().toLowerCase();
    const code = stringField(cur, 'code').trim().toLowerCase();
    if (name === 'invalid_params' || code === 'invalid_params') {
      return true;
    }
  }
  return false;
}

/**
 * Like `breadCannotSign`, but also logs the original error once before callers
 * replace it with `BREAD_CANNOT_SIGN`.
 */
export function breadCannotSignMessage(err: unknown, breadLacksDedicatedRequests: boolean): string | null {
  if (!breadCannotSign(err, breadLacksDedicatedRequests)) return null;
  console.warn('Bread cannot sign for a multisig:', err);
  return BREAD_CANNOT_SIGN;
}

export function classifyWalletError(
  err: unknown,
  options: { breadLacksDedicatedRequests?: boolean } = {},
): string {
  const breadMessage = breadCannotSignMessage(err, options.breadLacksDedicatedRequests ?? false);
  if (breadMessage) return breadMessage;
  const msg = errorTextOrFallback(err, '');
  const chain = err !== null && typeof err === 'object' ? errorChain(err) : [];
  const walletChain = chain.filter((cur) => !(cur instanceof GuardianHttpError));
  const fallbackName = firstErrorName(err, chain);
  const walletLower = typeof err === 'string'
    ? msg.toLowerCase()
    : walletChain.flatMap((cur) => [stringField(cur, 'message'), stringField(cur, 'name')]).join(' ').toLowerCase();

  if (walletLower.includes('user cancelled') || walletLower.includes('user rejected') || walletLower.includes('user denied')) {
    return 'Signing was cancelled';
  }
  if (
    walletLower.includes('walletnotready')
    || walletLower.includes('not detected')
    || walletLower.includes('not found')
    || walletLower.includes('not installed')
  ) {
    return 'Wallet extension not detected. Please install the Bread browser extension.';
  }
  if (walletLower.includes('not connected') || walletLower.includes('no wallet')) {
    return 'Wallet is not connected';
  }
  if (walletLower.includes('invalid signature') || walletLower.includes('signature format')) {
    return 'Invalid signature format';
  }
  return msg || fallbackName || 'Unknown wallet error';
}

/**
 * User-facing text for a failed execute or release. Known failure modes get a
 * plain explanation; anything else falls back to Guardian's user-safe message
 * or a trimmed first line. The raw error is logged for diagnostics.
 */
export function describeExecutionError(err: unknown, prefix: string): string {
  console.error(`${prefix}:`, err);
  const raw = errorTextOrFallback(err, '');
  const lower = raw.toLowerCase();

  if (lower.includes('transaction expired')) {
    return `${prefix}: the transaction expired before it could be submitted. Proving took too long; try again.`;
  }
  if (lower.includes('failed to prove transaction') || lower.includes('bodystreambuffer was aborted')) {
    return `${prefix}: the transaction prover did not respond. Try again in a moment.`;
  }
  if (lower.includes('failed to submit proven transaction')) {
    return `${prefix}: the Miden node rejected the transaction. Sync and try again.`;
  }
  // The multisig client refuses, before anything is pushed, to execute a
  // proposal pinned to another account state than this client holds (its
  // message names two 64-hex commitments, which would push its advice past
  // the cut-off). The execute handler syncs the account first, so by the time
  // this is seen the account has moved past the proposal's state: another
  // transaction took its slot, and no retry can help.
  if (lower.includes('was made for account state')) {
    return `${prefix}: another transaction was executed first, so this proposal can no longer execute. Discard it and create it again if the change is still needed.`;
  }
  // Before the network check: "failed to fetch account snapshot" is a local
  // IndexedDB failure, not a network one.
  if (lower.includes('database-related') || lower.includes('prematurecommiterror')) {
    return `${prefix}: this browser's local Miden data could not be read. Reload the page and try again.`;
  }
  // The browser's own network failure ("TypeError: Failed to fetch" in
  // Chromium, "NetworkError when attempting to fetch resource" in Firefox),
  // not SDK messages such as "failed to fetch transaction inputs from the data
  // store", which are lower-case.
  if (raw.includes('Failed to fetch') || raw.includes('NetworkError')) {
    return `${prefix}: could not reach the network. Check your connection and try again.`;
  }

  const userMessage = (err as { userMessage?: unknown } | null)?.userMessage;
  if (typeof userMessage === 'string' && userMessage.trim()) {
    return sentence(`${prefix}: ${userMessage.trim()}`);
  }
  const firstLine = raw.split('\n')[0].trim();
  return sentence(`${prefix}: ${firstLine.length > 200 ? `${firstLine.slice(0, 197)}…` : firstLine || 'Unknown error'}`);
}

function sentence(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

/** The message to show for an operation's error: a user-facing one as it is, anything else via `describe`. */
export function operationErrorMessage(err: unknown, describe: (err: unknown) => string): string {
  return err instanceof UserFacingError ? err.message : describe(err);
}

/** Show `UserFacingError` verbatim (without logging or rewording), else explain via `describeExecutionError`. */
export function executionErrorMessage(err: unknown, prefix: string): string {
  return operationErrorMessage(err, (e) => describeExecutionError(e, prefix));
}
