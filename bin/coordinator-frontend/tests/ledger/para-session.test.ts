import { describe, expect, it, vi } from 'vitest';
import type ParaWeb from '@getpara/web-sdk';
import type { Wallet } from '@getpara/web-sdk';
import { DISCONNECTED_PARA_SESSION, runParaSessionDerivation } from '@/hooks/useParaSession';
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

  it('keeps the latest wallet commitment when switching wallets mid-flight', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    let firstCancelled = false;
    let session: ExternalWalletState = DISCONNECTED_PARA_SESSION;
    let error: string | null = null;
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

    first.resolve(makeUncompressedKey());
    await run1;

    expect(session.connected).toBe(true);
    expect(session.publicKey).toBe(makeUncompressedKey2());
    expect(session.commitment).toBe(wallet2Commitment);
    expect(session.scheme).toBe('ecdsa');
    expect(error).toBeNull();
  });

  it('resets session and scheme and reports error when derivation fails', async () => {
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
  });
});
