import { describe, expect, it, vi } from 'vitest';
import { createKeyedScan } from '@/lib/history/scanCache';

// The history scans the chain from block 0. Its answer depends only on the account and the
// refresh tick, so a run started because the fee faucet resolved or the local history changed
// must join the scan in flight (or reuse its answer), never abort it and start again.
describe('createKeyedScan', () => {
  function deferredScan() {
    const started: { signal: AbortSignal; resolve: (v: string) => void; reject: (e: unknown) => void }[] = [];
    const start = vi.fn((signal: AbortSignal) => new Promise<string>((resolve, reject) => {
      started.push({ signal, resolve, reject });
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    return { started, start };
  }

  it('joins the scan in flight for the same key', async () => {
    const scan = createKeyedScan<string>();
    const { started, start } = deferredScan();
    const a = scan.get('acc|0', start);
    const b = scan.get('acc|0', start);
    expect(start).toHaveBeenCalledTimes(1);
    started[0].resolve('page');
    await expect(Promise.all([a, b])).resolves.toEqual(['page', 'page']);
  });

  it('reuses a finished scan for the same key', async () => {
    const scan = createKeyedScan<string>();
    const { started, start } = deferredScan();
    const a = scan.get('acc|0', start);
    started[0].resolve('page');
    await a;
    await expect(scan.get('acc|0', start)).resolves.toBe('page');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('aborts the scan in flight when the key changes, and starts the new one', async () => {
    const scan = createKeyedScan<string>();
    const { started, start } = deferredScan();
    const a = scan.get('acc|0', start);
    const b = scan.get('acc|1', start);
    expect(started[0].signal.aborted).toBe(true);
    await expect(a).rejects.toBeDefined();
    started[1].resolve('fresh');
    await expect(b).resolves.toBe('fresh');
  });

  it('aborts the scan in flight when it is cancelled (unmount), and scans again afterwards', async () => {
    const scan = createKeyedScan<string>();
    const { started, start } = deferredScan();
    const a = scan.get('acc|0', start);
    scan.cancel();
    expect(started[0].signal.aborted).toBe(true);
    await expect(a).rejects.toBeDefined();
    scan.get('acc|0', start);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed scan', async () => {
    const scan = createKeyedScan<string>();
    const { started, start } = deferredScan();
    const a = scan.get('acc|0', start);
    started[0].reject(new Error('node down'));
    await expect(a).rejects.toThrow('node down');
    scan.get('acc|0', start);
    expect(start).toHaveBeenCalledTimes(2);
  });
});
