import { AccountId, BasicFungibleFaucetComponent, Endpoint, RpcClient } from '@miden-sdk/miden-sdk';
import { MIDEN_RPC_URL } from '@/config/psm';
import { DEFAULT_RPC_TIMEOUT_MS, withTimeout } from '@/lib/withTimeout';

/**
 * Converts a user-entered decimal amount into base units for a token with
 * `decimals` decimal places. Exact string arithmetic: no floating point, and
 * more fractional digits than the token supports is an error rather than a
 * silent rounding.
 */
export function parseTokenAmount(input: string, decimals: number): bigint {
  const value = input.trim();
  const match = /^(\d*)(?:\.(\d*))?$/.exec(value);
  if (!value || !match || (match[1] === '' && !match[2])) {
    throw new Error('Enter a valid amount');
  }
  const [, whole, fraction = ''] = match;
  if (fraction.length > decimals) {
    throw new Error(
      decimals === 0
        ? 'This token does not support fractional amounts'
        : `This token supports at most ${decimals} decimal places`,
    );
  }
  const units = BigInt(`${whole || '0'}${fraction.padEnd(decimals, '0')}`);
  if (units <= 0n) throw new Error('Amount must be greater than zero');
  return units;
}

/**
 * Groups a non-negative integer string in thousands (e.g. "1000000" -> "1,000,000"). Bigint-safe:
 * operates on the string, so it never loses precision the way `Number(...).toLocaleString()` would
 * for base-unit amounts above `Number.MAX_SAFE_INTEGER`.
 */
export function groupDigits(value: string): string {
  return value.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Formats base units as a decimal string, dropping trailing fractional zeros. */
export function formatTokenAmount(units: bigint | string, decimals: number): string {
  const value = BigInt(units);
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = decimals === 0 ? '' : (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** What the UI needs to show a token amount. */
export interface TokenInfo {
  decimals: number;
  symbol: string;
}

const tokenInfoCache = new Map<string, TokenInfo>();
const tokenInfoInFlight = new Map<string, { promise: Promise<TokenInfo>; expiresAt: number }>();

/** Max lifetime for reusing a hung in-flight metadata lookup across retries. */
export const TOKEN_INFO_INFLIGHT_MAX_MS = 60_000;

function freeSafe(handle: unknown): void {
  try {
    if (handle && typeof (handle as { free?: unknown }).free === 'function') {
      (handle as { free: () => void }).free();
    }
  } catch {
    // Best-effort WASM cleanup.
  }
}

/** Upper bound on the metadata lookup; the SDK's RPC transport has no deadline of its own. */
export const DECIMALS_LOOKUP_TIMEOUT_MS = DEFAULT_RPC_TIMEOUT_MS;

/**
 * Decimals and symbol of a fungible faucet, read from its on-chain metadata
 * without importing the faucet into the local store. Throws when the faucet is
 * not a readable public fungible faucet, so callers fail closed instead of
 * guessing. Cached per faucet; failures are not cached, while an in-flight
 * lookup is reused across caller timeouts (bounded by `TOKEN_INFO_INFLIGHT_MAX_MS`)
 * so slow nodes do not multiply RPCs.
 */
export function getTokenInfo(
  faucetId: string,
  timeoutMs: number = DECIMALS_LOOKUP_TIMEOUT_MS,
): Promise<TokenInfo> {
  const key = faucetId.trim().toLowerCase();
  const cached = tokenInfoCache.get(key);
  if (cached) return Promise.resolve(cached);
  const now = performance.now();
  let entry = tokenInfoInFlight.get(key);
  if (!entry || now >= entry.expiresAt) {
    const raw = fetchTokenInfo(key);
    const next = { promise: raw, expiresAt: now + TOKEN_INFO_INFLIGHT_MAX_MS };
    tokenInfoInFlight.set(key, next);
    entry = next;
    // Do not cache failures: only resolved values persist; in-flight entry clears on settle
    // only if it is still the active entry (so a late evicted RPC cannot delete a newer retry).
    raw
      .then(
        (info) => {
          tokenInfoCache.set(key, info);
        },
        () => {},
      )
      .finally(() => {
        if (tokenInfoInFlight.get(key) === next) tokenInfoInFlight.delete(key);
      });
  }
  return withTimeout(
    entry.promise,
    timeoutMs,
    `Could not read token details for ${key}: the Miden node did not respond in time.`,
  );
}

export async function getFaucetDecimals(
  faucetId: string,
  timeoutMs: number = DECIMALS_LOOKUP_TIMEOUT_MS,
): Promise<number> {
  return (await getTokenInfo(faucetId, timeoutMs)).decimals;
}

async function fetchTokenInfo(faucetId: string): Promise<TokenInfo> {
  const rpc = new RpcClient(new Endpoint(MIDEN_RPC_URL));
  let accountId: ReturnType<typeof AccountId.fromHex> | undefined;
  let fetched: Awaited<ReturnType<typeof rpc.getAccountDetails>> | undefined;
  let account: ReturnType<NonNullable<typeof fetched>['account']> | undefined;
  let faucet: ReturnType<typeof BasicFungibleFaucetComponent.fromAccount> | undefined;
  let symObj: ReturnType<NonNullable<typeof faucet>['symbol']> | undefined;
  try {
    accountId = AccountId.fromHex(faucetId);
    fetched = await rpc.getAccountDetails(accountId);
    account = fetched.account();
    if (!account) throw new Error('faucet state is private');
    faucet = BasicFungibleFaucetComponent.fromAccount(account);
    const decimals = faucet.decimals();
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      throw new Error(`unexpected decimals ${decimals}`);
    }
    symObj = faucet.symbol();
    const symbol = symObj.toString().trim();
    return { decimals, symbol: symbol || shortFaucetId(faucetId) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not read token details for ${faucetId}: ${reason}`);
  } finally {
    freeSafe(symObj);
    freeSafe(faucet);
    freeSafe(account);
    freeSafe(fetched);
    freeSafe(accountId);
    freeSafe(rpc);
  }
}

/** Fallback label when a token has no readable symbol: never a well-known name. */
export function shortFaucetId(faucetId: string): string {
  const id = faucetId.trim();
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}
