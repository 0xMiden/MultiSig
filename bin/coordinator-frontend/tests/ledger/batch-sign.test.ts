import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { batchSignDisabled, signEach } from '../../src/lib/batchSign';
import { createOperationLock } from '../../src/lib/proposalActions';

describe('signEach', () => {
  it('keeps each failure and its reason when later items succeed', async () => {
    const result = await signEach(['a', 'b', 'c'], async (id) => {
      if (id === 'a') throw new Error('Ledger rejected');
      if (id === 'b') throw 'Guardian unavailable';
    });
    expect(result.signed).toEqual(['c']);
    expect(result.failed).toEqual([
      { id: 'a', message: 'Ledger rejected' },
      { id: 'b', message: 'Guardian unavailable' },
    ]);
  });

  it('signs in order, one at a time', async () => {
    const order: string[] = [];
    await signEach(['x', 'y'], async (id) => { order.push(`start ${id}`); await Promise.resolve(); order.push(`end ${id}`); });
    expect(order).toEqual(['start x', 'end x', 'start y', 'end y']);
  });

  it('stops before signing subsequent items when shouldContinue returns false', async () => {
    const seen: string[] = [];
    let keepGoing = true;
    const result = await signEach(
      ['a', 'b', 'c'],
      async (id) => {
        seen.push(id);
        if (id === 'a') keepGoing = false;
      },
      { shouldContinue: () => keepGoing },
    );
    expect(seen).toEqual(['a']);
    expect(result).toEqual({ signed: ['a'], failed: [] });
  });

  it('allows sequential signing through a synchronous opLock without waiting for a render', async () => {
    const lock = createOperationLock();
    const result = await signEach(['a', 'b'], async (id) => {
      if (!lock.tryAcquire(`sign:${id}`)) throw new Error('busy');
      try {
        await Promise.resolve();
      } finally {
        lock.release(`sign:${id}`);
      }
    });
    expect(result).toEqual({ signed: ['a', 'b'], failed: [] });
  });
});

// Each signature refuses while any account operation runs (a Sync, for one): the batch button is
// held back then too, rather than failing every selected proposal.
describe('batchSignDisabled', () => {
  it('is disabled while the batch runs or any account operation runs', () => {
    expect(batchSignDisabled({ batchSigning: true, accountOperationBusy: false })).toBe(true);
    expect(batchSignDisabled({ batchSigning: false, accountOperationBusy: true })).toBe(true);
    expect(batchSignDisabled({ batchSigning: false, accountOperationBusy: false })).toBe(false);
  });
});

describe('ApproveModal close effect', () => {
  it('resets batchSigning to false when open becomes false so reopening never wedges the modal', () => {
    const source = readFileSync(
      new URL('../../src/app/dashboard/home/components/ApproveModal.tsx', import.meta.url),
      'utf8',
    );
    const closeEffect = source.match(/useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!open\)[\s\S]*?\},\s*\[open\]\);/);
    expect(closeEffect?.[0]).toMatch(/batchRunRef\.current\s*\+=\s*1;/);
    expect(closeEffect?.[0]).toMatch(/setBatchSigning\(false\);/);
    expect(source).toMatch(/batchRunRef\.current\s*===\s*run\)\s*setBatchSigning\(false\);/);
  });
});
