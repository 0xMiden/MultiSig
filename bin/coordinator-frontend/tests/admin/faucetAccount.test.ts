import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { Account } from '@miden-sdk/miden-sdk';
import { canSyncContracts, fetchFaucetAccount, observeAppSync, observeNonceChange, type FaucetAccountClient } from '@/lib/admin/faucetAccount';

const FAUCET = '0x4cbdcaffe75f0a317482224dae6436';

function fakeAccount(label: string): Account {
  return { label } as unknown as Account;
}

function fakeClient(overrides: Partial<FaucetAccountClient['accounts']> & { sync?: () => Promise<unknown> }) {
  const accounts = {
    get: vi.fn(async () => null as Account | null),
    import: vi.fn(async () => fakeAccount('imported')),
    ...overrides,
  };
  const sync = vi.fn(overrides.sync ?? (async () => undefined));
  return { client: { accounts, sync } satisfies FaucetAccountClient, accounts, sync };
}

describe('fetchFaucetAccount', () => {
  it('imports the faucet through the client when the local store does not track it', async () => {
    // The node flags any storage map over its per-response limit; the client's import path fills
    // such maps in via SyncAccountStorageMaps, which `RpcClient.getAccountDetails` does not.
    const { client, accounts, sync } = fakeClient({});

    const account = await fetchFaucetAccount(client, FAUCET);

    expect(accounts.import).toHaveBeenCalledWith(FAUCET);
    expect(account).toEqual(fakeAccount('imported'));
    expect(sync).not.toHaveBeenCalled();
  });

  it('syncs before reading a faucet the local store already tracks', async () => {
    const copies = [fakeAccount('stale'), fakeAccount('fresh')];
    const { client, accounts, sync } = fakeClient({ get: vi.fn(async () => copies.shift() ?? null) });

    const account = await fetchFaucetAccount(client, FAUCET);

    expect(sync).toHaveBeenCalledTimes(1);
    expect(accounts.import).not.toHaveBeenCalled();
    expect(account).toEqual(fakeAccount('fresh'));
  });

  it('still returns the local copy when the sync fails', async () => {
    const { client } = fakeClient({
      get: vi.fn(async () => fakeAccount('local')),
      sync: async () => {
        throw new Error('node unreachable');
      },
    });

    await expect(fetchFaucetAccount(client, FAUCET)).resolves.toEqual(fakeAccount('local'));
  });

  it('propagates the import error when the faucet is neither tracked nor fetchable', async () => {
    const { client } = fakeClient({
      import: vi.fn(async () => {
        throw new Error('account not found on the node');
      }),
    });

    await expect(fetchFaucetAccount(client, FAUCET)).rejects.toThrow('account not found on the node');
  });
});

// Every configured contract is read in parallel, every 30 s and right after each Sync: the
// client's sync must not run once per contract, nor again right after the app synced.
describe('fetchFaucetAccount syncs the client once per read', () => {
  it('shares one sync between contracts read at the same time', async () => {
    let finish: () => void = () => undefined;
    const { client, sync } = fakeClient({
      get: vi.fn(async () => fakeAccount('local')),
      sync: () => new Promise<void>((resolve) => { finish = resolve; }),
    });
    const reads = Promise.all([fetchFaucetAccount(client, FAUCET), fetchFaucetAccount(client, '0x1'), fetchFaucetAccount(client, '0x2')]);
    await Promise.resolve();
    finish();
    await reads;
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('syncs again for a later read', async () => {
    const { client, sync } = fakeClient({ get: vi.fn(async () => fakeAccount('local')) });
    await fetchFaucetAccount(client, FAUCET);
    await fetchFaucetAccount(client, FAUCET);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('does not sync when the client was just synced', async () => {
    const { client, sync } = fakeClient({ get: vi.fn(async () => fakeAccount('local')) });
    await expect(fetchFaucetAccount(client, FAUCET, { synced: true })).resolves.toEqual(fakeAccount('local'));
    expect(sync).not.toHaveBeenCalled();
  });
});

// The contracts are re-read when the app's Sync finishes. The client store is fresh only if that
// Sync's chain sync succeeded: after a failed one, the re-read must sync for itself.
describe('observeAppSync', () => {
  const idle = { syncing: false, countAtStart: 0 };
  it('reports nothing while a sync starts or runs', () => {
    const started = observeAppSync(idle, true, 4);
    expect(started).toEqual({ tracker: { syncing: true, countAtStart: 4 }, finished: false, justSynced: false });
    expect(observeAppSync(started.tracker, true, 5)).toMatchObject({ finished: false, justSynced: false });
  });
  it('reports a fresh store when the chain sync succeeded during it', () => {
    const started = observeAppSync(idle, true, 4).tracker;
    expect(observeAppSync(started, false, 5)).toEqual({ tracker: { syncing: false, countAtStart: 4 }, finished: true, justSynced: true });
  });
  it('reports a finished sync but no fresh store when the chain sync failed', () => {
    const started = observeAppSync(idle, true, 4).tracker;
    expect(observeAppSync(started, false, 4)).toMatchObject({ finished: true, justSynced: false });
  });
});

describe('fetchFaucetAccount import dedup and sync policy', () => {
  it('shares one in-flight import per (client, faucetId) and retries after failure', async () => {
    let resolveFirst!: (a: Account) => void;
    let calls = 0;
    const { client, accounts } = fakeClient({
      import: vi.fn(async () => {
        calls += 1;
        if (calls === 1) return new Promise<Account>((res) => { resolveFirst = res; });
        return fakeAccount('retry-ok');
      }),
    });

    const p1 = fetchFaucetAccount(client, FAUCET.toUpperCase());
    const p2 = fetchFaucetAccount(client, FAUCET.toLowerCase());
    await Promise.resolve();
    await Promise.resolve();
    resolveFirst(fakeAccount('first'));
    await expect(Promise.all([p1, p2])).resolves.toEqual([fakeAccount('first'), fakeAccount('first')]);
    expect(accounts.import).toHaveBeenCalledTimes(1);

    // Failed import must not stay cached.
    let failCalls = 0;
    let rejectFail!: (err: Error) => void;
    const client2 = fakeClient({
      import: vi.fn(async () => {
        failCalls += 1;
        if (failCalls === 1) {
          return new Promise<Account>((_res, rej) => { rejectFail = rej; });
        }
        return fakeAccount('after-fail');
      }),
    });
    const f1 = fetchFaucetAccount(client2.client, FAUCET);
    await Promise.resolve();
    await Promise.resolve();
    rejectFail(new Error('boom'));
    await expect(f1).rejects.toThrow('boom');
    await expect(fetchFaucetAccount(client2.client, FAUCET)).resolves.toEqual(fakeAccount('after-fail'));
    expect(client2.accounts.import).toHaveBeenCalledTimes(2);
  });

  it('skips client.sync() when allowSync is false', async () => {
    const { client, sync } = fakeClient({ get: vi.fn(async () => fakeAccount('local')) });
    await expect(fetchFaucetAccount(client, FAUCET, { allowSync: false })).resolves.toEqual(fakeAccount('local'));
    expect(sync).not.toHaveBeenCalled();
  });

  it('canSyncContracts permits syncing only when a multisig is loaded and idle', () => {
    // No multisig, but a saved one may still load: a sync now could run before its tags are registered.
    expect(canSyncContracts({ hasMultisig: false, savedAccountPending: true, loadingAccount: false, creating: false, syncingState: false })).toBe(false);
    expect(canSyncContracts({ hasMultisig: true, loadingAccount: true, creating: false, syncingState: false })).toBe(false);
    expect(canSyncContracts({ hasMultisig: true, loadingAccount: false, creating: true, syncingState: false })).toBe(false);
    expect(canSyncContracts({ hasMultisig: true, loadingAccount: false, creating: false, syncingState: true })).toBe(false);
    expect(canSyncContracts({ hasMultisig: true, loadingAccount: false, creating: false, syncingState: false, registeringOnGuardian: true })).toBe(false);
    expect(canSyncContracts({ hasMultisig: true, loadingAccount: false, creating: false, syncingState: false, registeringOnGuardian: false })).toBe(true);
    expect(canSyncContracts({ hasMultisig: true, loadingAccount: false, creating: false, syncingState: false, registeringOnGuardian: false, guardianRegistrationRequired: true })).toBe(false);
    expect(canSyncContracts({ hasMultisig: true, loadingAccount: false, creating: false, syncingState: false, registeringOnGuardian: false, guardianRegistrationRequired: false })).toBe(true);
  });

  // Bread acting directly with no multisig: nothing can load behind the read, so the contract
  // state must stay current (sync before reading, and the periodic re-read).
  it('canSyncContracts permits syncing with no multisig when no saved account can still load', () => {
    const idle = { loadingAccount: false, creating: false, syncingState: false };
    expect(canSyncContracts({ hasMultisig: false, savedAccountPending: false, ...idle })).toBe(true);
    expect(canSyncContracts({ hasMultisig: false, savedAccountPending: false, ...idle, loadingAccount: true })).toBe(false);
    expect(canSyncContracts({ hasMultisig: false, savedAccountPending: false, ...idle, creating: true })).toBe(false);
    expect(canSyncContracts({ hasMultisig: true, savedAccountPending: true, ...idle })).toBe(true);
  });

  it('observeNonceChange defers nonce advances observed while !allowSync until syncing is allowed', () => {
    expect(observeNonceChange(1n, 2n, false)).toEqual({ last: 1n, changed: false });
    expect(observeNonceChange(1n, 2n, true)).toEqual({ last: 2n, changed: true });
    expect(observeNonceChange(2n, 2n, true)).toEqual({ last: 2n, changed: false });
    expect(observeNonceChange(null, 2n, true)).toEqual({ last: 2n, changed: false });
    expect(observeNonceChange(2n, null, true)).toEqual({ last: null, changed: false });
  });

  it('useAdminTargets keeps allowSync out of fetch deps and reads allowSyncRef after WASM init', () => {
    const source = readFileSync(new URL('../../src/hooks/useAdminTargets.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/const\s*\{[^}]*\bregisteringOnGuardian\b[^}]*\}\s*=\s*useMultisig\(\);/);
    expect(source).toMatch(/canSyncContracts\(\{[^}]*registeringOnGuardian,?\s*\}\)/);
    expect(source).toMatch(/await initAdminWasm\(\);[\s\S]{0,700}fetchFaucetBytes\(midenClient,\s*target\.contractId,\s*\{\s*synced,\s*allowSync:\s*allowSyncRef\.current\s*\}\)/);
    expect(source).toContain('}, [midenClient, multisig, breadAddress, tick, quietTick]);');
    expect(source).toContain('observeNonceChange(lastNonce.current, accountNonce, allowSync)');
  });
});
