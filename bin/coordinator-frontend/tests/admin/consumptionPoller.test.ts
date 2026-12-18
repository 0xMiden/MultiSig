import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startConsumptionPoll, type AdminNoteConsumption } from '@/lib/admin/consumptionPoller';
import type { NetworkNoteConsumption } from '@/lib/admin/consumption';

type Net = NetworkNoteConsumption | 'not_found';

/** A promise the test settles by hand, to hold a poll "in flight" for as long as it likes. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const INTERVAL = 4_000;

function harness(networkStatus: () => Promise<Net>, locallyConsumed: () => Promise<boolean> = async () => false, extra: { maxNotFound?: number } = {}) {
  const results: AdminNoteConsumption[] = [];
  const net = vi.fn(networkStatus);
  const local = vi.fn(locallyConsumed);
  const cancel = startConsumptionPoll({
    networkStatus: net,
    locallyConsumed: local,
    onResult: (r) => results.push(r),
    intervalMs: INTERVAL,
    maxErrors: 3,
    ...extra,
  });
  return { results, net, local, cancel };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('startConsumptionPoll', () => {
  it('polls again one interval after a check completes, until the note applies', async () => {
    const answers: Net[] = [{ state: 'awaiting_consumption' }, { state: 'awaiting_consumption', detail: 'retrying' }, { state: 'applied' }];
    const h = harness(async () => answers.shift()!);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.net).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(h.net).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(h.results).toEqual([
      { state: 'awaiting_consumption', detail: undefined },
      { state: 'awaiting_consumption', detail: 'retrying' },
      { state: 'applied' },
    ]);
    // Terminal: nothing polls any more.
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(h.net).toHaveBeenCalledTimes(3);
  });

  it('never starts a check while the previous one is still in flight', async () => {
    const first: Net = { state: 'awaiting_consumption' };
    const slow = deferred<Net>();
    let call = 0;
    const h = harness(() => (++call === 1 ? Promise.resolve(first) : slow.promise));
    await vi.advanceTimersByTimeAsync(INTERVAL); // second check starts and hangs
    expect(h.net).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(INTERVAL * 5); // many intervals pass while it is in flight
    expect(h.net).toHaveBeenCalledTimes(2);
    slow.resolve({ state: 'awaiting_consumption' });
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(h.net).toHaveBeenCalledTimes(3);
  });

  it('reports a terminal result once: a slower check that answers afterwards cannot overwrite it', async () => {
    // One check's local fallback hangs. If a second check could overlap it and report `failed`,
    // the first answering later would put `applied` over that verdict.
    const localSlow = deferred<boolean>();
    const answers: Net[] = ['not_found', { state: 'failed', detail: 'rejected by the faucet' }];
    const h = harness(async () => answers.shift() ?? { state: 'awaiting_consumption' }, () => localSlow.promise);
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    localSlow.resolve(true);
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    const terminal = h.results.filter((r) => r.state === 'applied' || r.state === 'failed');
    expect(terminal).toHaveLength(1);
    expect(h.results.at(-1)).toBe(terminal[0]);
    const callsAtTerminal = h.net.mock.calls.length;
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(h.net).toHaveBeenCalledTimes(callsAtTerminal);
  });

  it('reports nothing and stops polling once cancelled, even for a check already in flight', async () => {
    const slow = deferred<Net>();
    const h = harness(() => slow.promise);
    await vi.advanceTimersByTimeAsync(0);
    h.cancel();
    slow.resolve({ state: 'applied' });
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(h.results).toEqual([]);
    expect(h.net).toHaveBeenCalledTimes(1);
  });

  it('falls back to the local check when the node has no record, and applies on it', async () => {
    let consumed = false;
    const h = harness(async () => 'not_found', async () => consumed);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.results).toEqual([]);
    consumed = true;
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(h.results).toEqual([{ state: 'applied' }]);
  });

  // Failing to ask is not the note failing: after maxErrors checks in a row fail, the row says the
  // status could not be checked (never that the contract discarded the note), and the poll keeps
  // asking, less often, so a node that comes back is noticed.
  it('reports a status it could not check after maxErrors in a row, without calling the note failed', async () => {
    const script: (Net | Error)[] = [new Error('a'), new Error('b'), { state: 'awaiting_consumption' }, new Error('c'), new Error('d'), new Error('node down')];
    const h = harness(async () => {
      const next = script.shift() ?? new Error('still down');
      if (next instanceof Error) throw next;
      return next;
    });
    await vi.advanceTimersByTimeAsync(INTERVAL * 4); // a, b, ok, c, d
    expect(h.results).toEqual([{ state: 'awaiting_consumption', detail: undefined }]);
    await vi.advanceTimersByTimeAsync(INTERVAL); // third in a row
    expect(h.results.at(-1)).toEqual({ state: 'awaiting_consumption', checkError: 'node down' });
    expect(h.results.some((r) => r.state === 'failed')).toBe(false);
  });

  it('keeps polling, backing off, after the node fails maxErrors in a row, and recovers when it answers', async () => {
    let down = true;
    const h = harness(async () => {
      if (down) throw new Error('node down');
      return { state: 'applied' };
    });
    await vi.advanceTimersByTimeAsync(INTERVAL * 2); // three failures
    const calls = h.net.mock.calls.length;
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(INTERVAL); // backing off: not asked again yet
    expect(h.net).toHaveBeenCalledTimes(3);
    down = false;
    await vi.advanceTimersByTimeAsync(INTERVAL * 20);
    expect(h.results.at(-1)).toEqual({ state: 'applied' });
  });

  it('clears a reported check error once the node answers again, even when it does not know the note', async () => {
    let down = true;
    const h = harness(async () => {
      if (down) throw new Error('node down');
      return 'not_found';
    });
    await vi.advanceTimersByTimeAsync(INTERVAL * 2); // three failures
    expect(h.results.at(-1)).toEqual({ state: 'awaiting_consumption', checkError: 'node down' });
    down = false;
    await vi.advanceTimersByTimeAsync(INTERVAL * 20);
    expect(h.results.at(-1)).toEqual({ state: 'awaiting_consumption' });
    const errorsCleared = h.results.length;
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(h.results).toHaveLength(errorsCleared); // cleared once, not re-reported on every answer
  });
});

describe('startConsumptionPoll: stopping', () => {
  it('schedules nothing more once its own result handler cancels it', async () => {
    const net = vi.fn(async (): Promise<Net> => ({ state: 'awaiting_consumption' }));
    let cancel = () => {};
    cancel = startConsumptionPoll({
      networkStatus: net,
      locallyConsumed: async () => false,
      onResult: () => cancel(),
      intervalMs: INTERVAL,
      maxErrors: 3,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(net).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(net).toHaveBeenCalledTimes(1);
  });

  it('stops asking about a note the node never heard of, after a bound, without claiming a result', async () => {
    const { results, net } = harness(async () => 'not_found', async () => false, { maxNotFound: 3 });
    await vi.advanceTimersByTimeAsync(INTERVAL * 20);
    expect(net).toHaveBeenCalledTimes(3);
    expect(results).toEqual([]);
  });

  it('counts only consecutive not-found answers toward that bound', async () => {
    const answers: Net[] = ['not_found', 'not_found', { state: 'awaiting_consumption' }, 'not_found', 'not_found'];
    const { net } = harness(async () => answers.shift() ?? 'not_found', async () => false, { maxNotFound: 3 });
    await vi.advanceTimersByTimeAsync(INTERVAL * 20);
    expect(net).toHaveBeenCalledTimes(6);
  });
});
