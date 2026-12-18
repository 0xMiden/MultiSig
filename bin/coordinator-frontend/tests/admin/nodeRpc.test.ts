import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAccountTransactions, MAX_SYNC_PAGES, NODE_REQUEST_TIMEOUT_MS } from '@/lib/history/nodeRpc';
import { miden } from '@/lib/history/proto/miden_node';

const ACCOUNT = '0x93a6e276fa374b417db5b93f716e0d';
const { StatusResponse, SyncTransactionsRequest, SyncTransactionsResponse } = miden.node.v1;

function frame(flag: number, payload: Uint8Array): Uint8Array {
  const f = new Uint8Array(5 + payload.length);
  f[0] = flag;
  new DataView(f.buffer).setUint32(1, payload.length);
  f.set(payload, 5);
  return f;
}

function grpcResponse(message: Uint8Array): Response {
  const trailer = frame(0x80, new TextEncoder().encode('grpc-status: 0\r\n'));
  const body = new Uint8Array(5 + message.length + trailer.length);
  body.set(frame(0, message), 0);
  body.set(trailer, 5 + message.length);
  return new Response(body, { status: 200, headers: { 'content-type': 'application/grpc-web+proto' } });
}

interface Call {
  method: string;
  headers: Record<string, string>;
  blockFrom?: number;
  blockTo?: number;
}

/**
 * A stand-in node: `Status` reports `version` and `tip`; `SyncTransactions` answers each request
 * through `page`, which says how far that page reached.
 */
function stubNode(opts: { version?: string; tip: number; page: (blockFrom: number, blockTo: number) => number }) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const method = String(url).split('/').pop()!;
    const headers = init.headers as Record<string, string>;
    if (method === 'Status') {
      calls.push({ method, headers });
      return grpcResponse(StatusResponse.encode(StatusResponse.fromObject({ version: opts.version ?? '0.18.4', chainTip: opts.tip })).finish());
    }
    const request = SyncTransactionsRequest.decode((init.body as Uint8Array).subarray(5));
    const blockFrom = Number(request.blockRange?.blockFrom);
    const blockTo = Number(request.blockRange?.blockTo);
    calls.push({ method, headers, blockFrom, blockTo });
    const blockNum = opts.page(blockFrom, blockTo);
    return grpcResponse(
      SyncTransactionsResponse.encode(
        SyncTransactionsResponse.fromObject({ paginationInfo: { chainTip: opts.tip, blockNum }, transactions: [{ blockNum }] }),
      ).finish(),
    );
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchAccountTransactions pagination', () => {
  it('follows the pages to the chain tip and says the history is complete', async () => {
    const calls = stubNode({ tip: 100, page: (from) => Math.min(from + 49, 100) });
    const result = await fetchAccountTransactions(ACCOUNT);
    const pages = calls.filter((c) => c.method === 'SyncTransactions');
    expect(pages.map((c) => [c.blockFrom, c.blockTo])).toEqual([[0, 100], [50, 100], [100, 100]]);
    expect(result.records.map((r) => r.blockNum)).toEqual([49, 99, 100]);
    expect(result.chainTip).toBe(100);
    expect(result.complete).toBe(true);
    expect(result.scannedToBlock).toBe(100);
  });

  it('says so when it stops at the page limit before the chain tip', async () => {
    // One block per page: the page limit is reached long before block 1,000,000.
    const calls = stubNode({ tip: 1_000_000, page: (from) => from });
    const result = await fetchAccountTransactions(ACCOUNT);
    expect(calls.filter((c) => c.method === 'SyncTransactions')).toHaveLength(MAX_SYNC_PAGES);
    expect(result.records).toHaveLength(MAX_SYNC_PAGES);
    expect(result.complete).toBe(false);
    expect(result.scannedToBlock).toBe(MAX_SYNC_PAGES - 1);
    expect(result.chainTip).toBe(1_000_000);
  });

  it('reports an incomplete scan, not an endless one, when the node makes no progress', async () => {
    const calls = stubNode({ tip: 500, page: () => 10 });
    const result = await fetchAccountTransactions(ACCOUNT, 20);
    expect(calls.filter((c) => c.method === 'SyncTransactions')).toHaveLength(1);
    expect(result.complete).toBe(false);
  });
});

describe('the accept header nodeRpc sends', () => {
  const accepts = (calls: Call[], method: string) => calls.filter((c) => c.method === method).map((c) => c.headers.accept);

  it.each(['0.18.4', '0.17.1', '0.19.0-rc.1'])('names the version the node itself reports (%s), not a pinned one', async (version) => {
    const calls = stubNode({ version, tip: 5, page: () => 5 });
    await fetchAccountTransactions(ACCOUNT);
    expect(accepts(calls, 'SyncTransactions')).toEqual([`application/vnd.miden; version=${version}`]);
  });

  it('asks for Status without a version, as it cannot know one yet', async () => {
    const calls = stubNode({ tip: 5, page: () => 5 });
    await fetchAccountTransactions(ACCOUNT);
    expect(accepts(calls, 'Status')).toEqual([undefined]);
  });

  it.each(['', 'latest', '0.18.4; genesis=0xabc', '0.18.4\r\nx-evil: 1'])(
    'sends the bare media type when the node reports no usable version (%j)',
    async (version) => {
      const calls = stubNode({ version, tip: 5, page: () => 5 });
      await fetchAccountTransactions(ACCOUNT);
      expect(accepts(calls, 'SyncTransactions')).toEqual(['application/vnd.miden']);
    },
  );

  it('passes on the reason when the node refuses a request in its response headers', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(new Uint8Array(), {
        status: 200,
        headers: {
          'content-type': 'application/grpc-web+proto',
          'grpc-status': '3',
          'grpc-message': 'server%20does%20not%20support%20any%20of%20the%20specified%20application/vnd.miden%20content%20types',
        },
      }),
    );
    await expect(fetchAccountTransactions(ACCOUNT)).rejects.toThrow(
      /grpc-status 3: server does not support any of the specified application\/vnd\.miden content types/,
    );
  });
});

// A request the node never answers must not hold the history (and the proposals it marks
// executed) forever, and a history the page no longer shows must stop fetching.
describe('node requests end', () => {
  /** A node that never answers; each request ends only when its signal aborts. */
  function stubSilentNode() {
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      const signal = init.signal!;
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
      });
    });
    return signals;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('time out when the node does not answer', async () => {
    vi.useFakeTimers();
    const signals = stubSilentNode();
    const pending = fetchAccountTransactions(ACCOUNT);
    const outcome = expect(pending).rejects.toThrow(/did not answer/);
    await vi.advanceTimersByTimeAsync(NODE_REQUEST_TIMEOUT_MS + 1);
    await outcome;
    expect(signals).toHaveLength(1);
  });

  it('stop when the caller aborts, without asking for further pages', async () => {
    const signals = stubSilentNode();
    const controller = new AbortController();
    const pending = fetchAccountTransactions(ACCOUNT, 0, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(signals).toHaveLength(1);
  });

  it('are not started for a caller that already aborted', async () => {
    const signals = stubSilentNode();
    const controller = new AbortController();
    controller.abort();
    await expect(fetchAccountTransactions(ACCOUNT, 0, controller.signal)).rejects.toThrow();
    expect(signals).toHaveLength(0);
  });
});
