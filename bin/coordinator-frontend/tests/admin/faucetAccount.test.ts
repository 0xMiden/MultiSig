import { describe, expect, it, vi } from 'vitest';
import type { Account } from '@miden-sdk/miden-sdk';
import { fetchFaucetAccount, observeAppSync, type FaucetAccountClient } from '@/lib/admin/faucetAccount';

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
