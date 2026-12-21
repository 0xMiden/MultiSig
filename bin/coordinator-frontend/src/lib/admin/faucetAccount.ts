import type { Account } from '@miden-sdk/miden-sdk';

/** The slice of `MidenClient` this module needs, kept structural so tests can fake it. */
export interface FaucetAccountClient {
  accounts: {
    get(accountId: string): Promise<Account | null>;
    import(accountId: string): Promise<Account>;
  };
  sync(): Promise<unknown>;
}

/**
 * Fetches the faucet `Account`, importing it into the client's local store the first time and
 * reading the store (after a best-effort sync) from then on. Shared by the admin target evaluation
 * (`useAdminTargets`), which needs the faucet's current role membership for role gating, the roles
 * page and the last-ADMIN guardrail.
 *
 * Why the import path and not `RpcClient.getAccountDetails`: the node caps how many entries of one
 * storage map a `GetAccount` response carries (1000) and flags a bigger map instead of returning
 * it. The SDK's `getAccountDetails` builds the `Account` straight from that response and refuses a
 * flagged map ("storage map slot '…' has too many entries"), which the USDCx faucet hits once its
 * `used_nonces` map passes the cap (one entry per attested mint). The client's import path fills
 * flagged maps in through `SyncAccountStorageMaps` before building the account, and `sync()` keeps
 * the tracked copy current with incremental map deltas afterwards.
 */
export async function fetchFaucetAccount(
  midenClient: FaucetAccountClient,
  faucetId: string,
  /**
   * `synced`: the client synced just now (the app's Sync finished), so no sync is needed.
   * `allowSync`: false while account tags are not yet registered or a sync is running.
   */
  opts: { synced?: boolean; allowSync?: boolean } = {},
): Promise<Account> {
  const tracked = await midenClient.accounts.get(faucetId);
  if (!tracked) {
    return sharedImport(midenClient, faucetId);
  }
  // A failed sync must not hide the faucet: the local copy is at worst a few blocks behind, and
  // the periodic re-read retries.
  if (!opts.synced && opts.allowSync !== false) await sharedSync(midenClient).catch(() => undefined);
  return (await midenClient.accounts.get(faucetId)) ?? tracked;
}

const importing = new WeakMap<FaucetAccountClient, Map<string, Promise<Account>>>();

/** One in-flight import per `(client, faucetId)`: parallel reads share it, failures clear it. */
function sharedImport(midenClient: FaucetAccountClient, faucetId: string): Promise<Account> {
  const key = faucetId.trim().toLowerCase();
  let byId = importing.get(midenClient);
  if (!byId) {
    byId = new Map();
    importing.set(midenClient, byId);
  }
  const inFlight = byId.get(key);
  if (inFlight) return inFlight;
  const run = midenClient.accounts.import(faucetId).finally(() => {
    byId!.delete(key);
  });
  byId.set(key, run);
  return run;
}

/**
 * Whether contract reads may trigger `midenClient.sync()` (never before note tags are registered).
 * With no multisig loaded, only when no saved one can still load behind the read: Bread acting
 * directly needs the contracts current too.
 */
export function canSyncContracts(state: {
  hasMultisig: boolean;
  /** No multisig is loaded yet, and a saved account id may still be loaded automatically. */
  savedAccountPending?: boolean;
  loadingAccount: boolean;
  creating: boolean;
  syncingState: boolean;
  registeringOnGuardian?: boolean;
  guardianRegistrationRequired?: boolean;
}): boolean {
  return (
    (state.hasMultisig || state.savedAccountPending === false)
    && !state.loadingAccount
    && !state.creating
    && !state.syncingState
    && !state.registeringOnGuardian
    && !state.guardianRegistrationRequired
  );
}

const syncing = new WeakMap<FaucetAccountClient, Promise<unknown>>();

/** One sync per client at a time: contracts read in parallel share the one in flight. */
function sharedSync(midenClient: FaucetAccountClient): Promise<unknown> {
  const inFlight = syncing.get(midenClient);
  if (inFlight) return inFlight;
  const run = midenClient.sync().finally(() => syncing.delete(midenClient));
  syncing.set(midenClient, run);
  return run;
}

/** The faucet's serialized bytes, as consumed by `evaluateRoles`/`runGuardrails`. */
export async function fetchFaucetBytes(
  midenClient: FaucetAccountClient,
  faucetId: string,
  opts: { synced?: boolean; allowSync?: boolean } = {},
): Promise<Uint8Array> {
  const account = await fetchFaucetAccount(midenClient, faucetId, opts);
  return account.serialize();
}

/** What the contract reader remembers of the app's Sync: whether one runs, and the success count when it began. */
export interface AppSyncTracker {
  syncing: boolean;
  countAtStart: number;
}

/**
 * Follows the app's Sync (`syncing`) and its count of successful chain syncs (`count`). `finished`
 * when a Sync just ended; `justSynced` only when its chain sync also succeeded, so the client store
 * is fresh and a re-read need not sync again.
 */
export function observeAppSync(
  prev: AppSyncTracker,
  syncing: boolean,
  count: number,
): { tracker: AppSyncTracker; finished: boolean; justSynced: boolean } {
  if (syncing && !prev.syncing) return { tracker: { syncing: true, countAtStart: count }, finished: false, justSynced: false };
  if (!syncing && prev.syncing) {
    return { tracker: { syncing: false, countAtStart: prev.countAtStart }, finished: true, justSynced: count > prev.countAtStart };
  }
  return { tracker: prev, finished: false, justSynced: false };
}

/**
 * Tracks `accountNonce` across contract reads: advances observed while `!allowSync` leave `last`
 * unchanged so the quiet reread fires once syncing is allowed again.
 */
export function observeNonceChange(
  last: bigint | null,
  current: bigint | null,
  allowSync: boolean,
): { last: bigint | null; changed: boolean } {
  if (!allowSync) return { last, changed: false };
  return { last: current, changed: last !== null && current !== null && current !== last };
}
