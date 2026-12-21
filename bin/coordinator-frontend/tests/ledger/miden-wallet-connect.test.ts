import { describe, expect, it, vi } from 'vitest';
import { createWalletConnectController } from '../../src/lib/midenWalletConnect';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createWalletConnectController', () => {
  it('tracks connecting state across a normal connect', async () => {
    const ctrl = createWalletConnectController();
    const d = deferred<void>();
    const states: boolean[] = [];
    const onError = vi.fn();

    const p = ctrl.start(() => d.promise, {
      onStateChange: (c) => states.push(c),
      onError,
    });
    expect(ctrl.connecting).toBe(true);
    expect(states).toEqual([true]);

    d.resolve();
    expect(await p).toBe('done');
    expect(ctrl.connecting).toBe(false);
    expect(states).toEqual([true, false]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports active connect errors once', async () => {
    const ctrl = createWalletConnectController();
    const onError = vi.fn();
    const err = new Error('rejected by user');

    const result = await ctrl.start(() => Promise.reject(err), { onError });
    expect(result).toBe('error');
    expect(ctrl.connecting).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(err);
  });

  it('cancels a hung connect once, suppresses late rejection, and isolates a newer attempt', async () => {
    const ctrl = createWalletConnectController();
    const first = deferred<void>();
    const second = deferred<void>();
    const states1: boolean[] = [];
    const errors1 = vi.fn();
    const states2: boolean[] = [];
    const errors2 = vi.fn();

    const p1 = ctrl.start(() => first.promise, {
      onStateChange: (c) => states1.push(c),
      onError: errors1,
    });
    expect(ctrl.connecting).toBe(true);

    // First cancel succeeds; a same-tick second cancel is a no-op.
    expect(ctrl.cancel()).toBe(true);
    expect(ctrl.cancel()).toBe(false);
    expect(ctrl.connecting).toBe(false);
    expect(await p1).toBe('cancelled');
    expect(states1).toEqual([true, false]);

    // Start a fresh attempt before the first hung promise settles.
    const p2 = ctrl.start(() => second.promise, {
      onStateChange: (c) => states2.push(c),
      onError: errors2,
    });
    expect(ctrl.connecting).toBe(true);

    // Late rejection from attempt 1 must not toast or clear attempt 2.
    first.reject(new Error('late timeout'));
    await Promise.resolve();
    await Promise.resolve();
    expect(errors1).not.toHaveBeenCalled();
    expect(errors2).not.toHaveBeenCalled();
    expect(ctrl.connecting).toBe(true);
    expect(states2).toEqual([true]);

    second.resolve();
    expect(await p2).toBe('done');
    expect(ctrl.connecting).toBe(false);
    expect(states2).toEqual([true, false]);
  });
  // A silent connect on page load holds the account lock: a wallet that never answers must not
  // hold it forever.
  it('gives up on an attempt that outlives timeoutMs, and ignores its late settlement', async () => {
    vi.useFakeTimers();
    try {
      const ctrl = createWalletConnectController();
      let rejectHung!: (err: unknown) => void;
      const hung = new Promise<void>((_, reject) => { rejectHung = reject; });
      const states: boolean[] = [];
      const onError = vi.fn();
      const attempt = ctrl.start(() => hung, { onStateChange: (c) => states.push(c), onError, timeoutMs: 30_000 });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(ctrl.connecting).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(await attempt).toBe('timeout');
      expect(ctrl.connecting).toBe(false);
      expect(states).toEqual([true, false]);
      rejectHung(new Error('late'));
      await vi.advanceTimersByTimeAsync(0);
      expect(onError).not.toHaveBeenCalled();
      expect(ctrl.cancel()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not time out an attempt that settles first, and leaves no timer behind', async () => {
    vi.useFakeTimers();
    try {
      const ctrl = createWalletConnectController();
      const states: boolean[] = [];
      const attempt = ctrl.start(async () => {}, { onStateChange: (c) => states.push(c), timeoutMs: 30_000 });
      expect(await attempt).toBe('done');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(states).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});
