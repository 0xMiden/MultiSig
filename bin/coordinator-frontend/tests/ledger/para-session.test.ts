import { describe, expect, it, vi } from 'vitest';
import type ParaWeb from '@getpara/web-sdk';
import type { Wallet } from '@getpara/web-sdk';
import {
  DISCONNECTED_PARA_SESSION,
  filterEmbeddedEvmWallets,
  getParaPublicKey,
  runParaSessionDerivation,
  selectParaSessionSnapshot,
} from '@/hooks/useParaSession';
import type { ExternalWalletState } from '@/wallets/types';

function makeUncompressedKey(): string {
  // Standard secp256k1 generator point G uncompressed SEC1 hex (65 bytes = 0x04 + x + y).
  return (
    '0x04' +
    '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8'
  );
}

function makeUncompressedKey2(): string {
  // 2 * G uncompressed SEC1 hex.
  return (
    '0x04' +
    'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5' +
    '1ae168fea63dc339a3c58419466ceaeef7f632653266d0e1236431a950cfe52a'
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function toBase64Url(value: string): string {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

describe('runParaSessionDerivation', () => {
  it('ignores stale resolution after cancellation on disconnect', async () => {
    const pending = deferred<string>();
    let cancelled = false;
    let session: ExternalWalletState = DISCONNECTED_PARA_SESSION;
    let error: string | null = null;
    const onSession = vi.fn((next: ExternalWalletState) => { session = next; });
    const onError = vi.fn((msg: string | null) => { error = msg; });

    const run = runParaSessionDerivation(
      {} as ParaWeb,
      { id: 'w1' } as Wallet,
      () => cancelled,
      onSession,
      onError,
      () => pending.promise,
    );

    cancelled = true;
    pending.resolve(makeUncompressedKey());
    await run;

    expect(session).toEqual(DISCONNECTED_PARA_SESSION);
    expect(session.scheme).toBeNull();
    expect(error).toBeNull();
    expect(onSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores stale rejection after cancellation', async () => {
    const pending = deferred<string>();
    let cancelled = false;
    const onSession = vi.fn();
    const onError = vi.fn();

    const run = runParaSessionDerivation(
      {} as ParaWeb,
      { id: 'w1' } as Wallet,
      () => cancelled,
      onSession,
      onError,
      () => pending.promise,
    );

    cancelled = true;
    pending.reject(new Error('late failure'));
    await run;

    expect(onSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps the latest wallet commitment when switching wallets mid-flight and clears prior error', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    let firstCancelled = false;
    let session: ExternalWalletState = DISCONNECTED_PARA_SESSION;
    let error: string | null = 'previous failure';
    const onSession = (next: ExternalWalletState) => { session = next; };
    const onError = (msg: string | null) => { error = msg; };

    const run1 = runParaSessionDerivation(
      {} as ParaWeb,
      { id: 'w1' } as Wallet,
      () => firstCancelled,
      onSession,
      onError,
      () => first.promise,
    );

    firstCancelled = true;
    const run2 = runParaSessionDerivation(
      {} as ParaWeb,
      { id: 'w2' } as Wallet,
      () => false,
      onSession,
      onError,
      () => second.promise,
    );

    second.resolve(makeUncompressedKey2());
    await run2;
    const wallet2Commitment = session.commitment;
    expect(session.connected).toBe(true);
    expect(wallet2Commitment).toBeTruthy();
    expect(error).toBeNull();

    first.resolve(makeUncompressedKey());
    await run1;

    expect(session.connected).toBe(true);
    expect(session.publicKey).toBe(makeUncompressedKey2());
    expect(session.commitment).toBe(wallet2Commitment);
    expect(session.scheme).toBe('ecdsa');
    expect(error).toBeNull();
  });

  it('resets session and reports non-empty errors for Error, empty Error, string, and invalid key', async () => {
    let session: ExternalWalletState = {
      source: 'para',
      connected: true,
      publicKey: makeUncompressedKey(),
      commitment: '0xabc',
      scheme: 'ecdsa',
    };
    let error: string | null = null;

    await runParaSessionDerivation(
      {} as ParaWeb,
      { id: 'w1' } as Wallet,
      () => false,
      (next) => { session = next; },
      (msg) => { error = msg; },
      async () => { throw new Error('Wallet in jwt data has no public key'); },
    );
    expect(session).toEqual(DISCONNECTED_PARA_SESSION);
    expect(error).toBe('Wallet in jwt data has no public key');

    await runParaSessionDerivation(
      {} as ParaWeb,
      { id: 'w1' } as Wallet,
      () => false,
      (next) => { session = next; },
      (msg) => { error = msg; },
      async () => { throw new Error(''); },
    );
    expect(error).toBe('Failed to derive Para wallet key');

    await runParaSessionDerivation(
      {} as ParaWeb,
      { id: 'w1' } as Wallet,
      () => false,
      (next) => { session = next; },
      (msg) => { error = msg; },
      async () => { throw 'string boom'; },
    );
    expect(error).toBe('string boom');

    await runParaSessionDerivation(
      {} as ParaWeb,
      { id: 'w1' } as Wallet,
      () => false,
      (next) => { session = next; },
      (msg) => { error = msg; },
      async () => '0xdeadbeef',
    );
    expect(session).toEqual(DISCONNECTED_PARA_SESSION);
    expect(error).toBeTruthy();
  });
});

describe('getParaPublicKey', () => {
  it('returns wallet.publicKey directly without calling issueJwt', async () => {
    const issueJwt = vi.fn();
    const key = await getParaPublicKey({ issueJwt }, { id: 'w1', publicKey: makeUncompressedKey() });
    expect(key).toBe(makeUncompressedKey());
    expect(issueJwt).not.toHaveBeenCalled();
  });

  it('decodes RFC 7519 base64url JWT payloads containing - and _ without padding', async () => {
    // Include bytes producing both '-' and '_' in base64url (0xfb -> '-' and 0xff -> '_').
    const payload = JSON.stringify({
      pad: '>>>???',
      data: { connectedWallets: [{ id: 'w1', publicKey: makeUncompressedKey() }] },
    });
    const encoded = toBase64Url(payload);
    expect(encoded).toContain('-');
    expect(encoded).toContain('_');
    const token = `${toBase64Url('{"alg":"none"}')}.${encoded}.sig`;
    const key = await getParaPublicKey(
      { issueJwt: async () => ({ token, keyId: 'k1' }) },
      { id: 'w1' },
    );
    expect(key).toBe(makeUncompressedKey());
  });

  it('rejects malformed JWT payloads where connectedWallets is missing or not an array', async () => {
    const missingToken = `${toBase64Url('{}')}.${toBase64Url(JSON.stringify({ data: {} }))}.sig`;
    await expect(
      getParaPublicKey({ issueJwt: async () => ({ token: missingToken, keyId: 'k1' }) }, { id: 'w1' }),
    ).rejects.toThrow('Got invalid jwt token');
    const token = `${toBase64Url('{}')}.${toBase64Url(JSON.stringify({ data: { connectedWallets: 'bad' } }))}.sig`;
    await expect(
      getParaPublicKey({ issueJwt: async () => ({ token, keyId: 'k1' }) }, { id: 'w1' }),
    ).rejects.toThrow('Got invalid jwt token');
  });
});

describe('filterEmbeddedEvmWallets', () => {
  it('ignores external, connection-only, and non-EVM wallets without falling back to getWalletsByType', () => {
    const getWalletsByType = vi.fn(() => [
      { id: 'ext1', type: 'EVM' },
      { id: 'ext2', type: 'EVM' },
    ]);
    const para = { getWalletsByType } as unknown as ParaWeb;
    expect(filterEmbeddedEvmWallets(para, [
      { id: 'ext1', type: 'EVM', isExternal: true },
      { id: 'ext2', type: 'EVM', isExternalConnectionOnly: true },
    ])).toEqual([]);
    expect(filterEmbeddedEvmWallets(para, [
      { id: 'sol1', type: 'SOLANA' },
      { id: 'ext1', type: 'EVM', isExternal: true },
    ])).toEqual([]);
    expect(getWalletsByType).not.toHaveBeenCalled();
  });

  it('resolves only embedded EVM wallets even when getWalletsByType returns extra external or unlisted entries', () => {
    const ext1Full = { id: 'ext1', type: 'EVM', publicKey: makeUncompressedKey() } as Wallet;
    const ext2Full = { id: 'ext2', type: 'EVM', publicKey: makeUncompressedKey() } as Wallet;
    const unlistedFull = { id: 'unlisted', type: 'EVM', publicKey: makeUncompressedKey2() } as Wallet;
    const full = { id: 'emb1', type: 'EVM', publicKey: makeUncompressedKey() } as Wallet;
    const getWalletsByType = vi.fn(() => [ext1Full, ext2Full, unlistedFull, full]);
    const para = { getWalletsByType } as unknown as ParaWeb;
    const wallets = filterEmbeddedEvmWallets(para, [
      { id: 'ext1', type: 'EVM', isExternal: true },
      { id: 'ext2', type: 'EVM', isExternalConnectionOnly: true },
      { id: 'emb1', type: 'EVM' },
    ]);
    expect(wallets).toEqual([full]);
  });

  it('rejects getWalletsByType records sharing an embedded id if flagged external, connection-only, or non-EVM', () => {
    const para = (returned: unknown[]) => ({
      getWalletsByType: vi.fn(() => returned),
    }) as unknown as ParaWeb;
    const input = [{ id: 'emb1', type: 'EVM' }];
    expect(filterEmbeddedEvmWallets(para([{ id: 'emb1', type: 'EVM', isExternal: true }]), input)).toEqual([]);
    expect(filterEmbeddedEvmWallets(para([{ id: 'emb1', type: 'EVM', isExternalConnectionOnly: true }]), input)).toEqual([]);
    expect(filterEmbeddedEvmWallets(para([{ id: 'emb1', type: 'SOLANA' }]), input)).toEqual([]);
    expect(filterEmbeddedEvmWallets(para([{ id: 'emb1' }]), input)).toEqual([]);
  });
});

describe('selectParaSessionSnapshot', () => {
  it('synchronously hides previous wallet session, walletId, and error on wallet, client, or publicKey switch', () => {
    const para1 = { id: 'p1' } as unknown as ParaWeb;
    const para2 = { id: 'p2' } as unknown as ParaWeb;
    const connected: ExternalWalletState = {
      source: 'para',
      connected: true,
      publicKey: makeUncompressedKey(),
      commitment: '0x123',
      scheme: 'ecdsa',
    };
    const stored = {
      paraClient: para1,
      walletId: 'w1',
      sourcePublicKey: 'pk1',
      session: connected,
      error: 'old err',
    };

    expect(selectParaSessionSnapshot(stored, para1, 'w1', 'pk1', null, true, true)).toEqual({
      session: connected,
      walletId: 'w1',
      error: 'old err',
    });
    expect(selectParaSessionSnapshot(stored, para1, 'w2', 'pk1', null, true, true)).toEqual({
      session: DISCONNECTED_PARA_SESSION,
      walletId: null,
      error: null,
    });
    expect(selectParaSessionSnapshot(stored, para2, 'w1', 'pk1', null, true, true)).toEqual({
      session: DISCONNECTED_PARA_SESSION,
      walletId: null,
      error: null,
    });
    expect(selectParaSessionSnapshot(stored, para1, 'w1', 'pk2', null, true, true)).toEqual({
      session: DISCONNECTED_PARA_SESSION,
      walletId: null,
      error: null,
    });
  });

  it('suppresses setup errors while !isReady and surfaces runtime errors when ready and enabled', () => {
    const para = { id: 'p1' } as unknown as ParaWeb;
    const stored = {
      paraClient: para,
      walletId: 'w1',
      sourcePublicKey: 'pk1',
      session: DISCONNECTED_PARA_SESSION,
      error: '',
    };
    const statusErr = new Error('session expired');

    expect(selectParaSessionSnapshot(stored, para, 'w1', 'pk1', statusErr, false, true).error).toBeNull();
    expect(selectParaSessionSnapshot(stored, para, 'w1', 'pk1', statusErr, true, false).error).toBeNull();
    expect(selectParaSessionSnapshot(stored, para, 'w1', 'pk1', statusErr, true, true).error).toBe('session expired');
    expect(selectParaSessionSnapshot(stored, para, 'w1', 'pk1', new Error(''), true, true).error).toBe('Para connection failed');
  });
});
