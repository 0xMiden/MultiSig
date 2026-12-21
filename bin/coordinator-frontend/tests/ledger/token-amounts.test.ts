import { describe, expect, it, vi } from 'vitest';
import { formatTokenAmount, parseTokenAmount } from '../../src/lib/tokenAmounts';

describe('parseTokenAmount (review C3)', () => {
  it('scales by the token decimals, not a fixed 6', () => {
    expect(parseTokenAmount('1', 6)).toBe(1_000_000n);
    expect(parseTokenAmount('1', 8)).toBe(100_000_000n);
    expect(parseTokenAmount('1.5', 2)).toBe(150n);
    expect(parseTokenAmount('0.01', 6)).toBe(10_000n);
    expect(parseTokenAmount('.5', 1)).toBe(5n);
    expect(parseTokenAmount('7', 0)).toBe(7n);
  });

  it('is exact where floating point is not', () => {
    // Number('9007199254.740993') * 1e6 rounds; string arithmetic does not.
    expect(parseTokenAmount('9007199254.740993', 6)).toBe(9_007_199_254_740_993n);
    expect(parseTokenAmount('0.000001', 6)).toBe(1n);
  });

  it('rejects more precision than the token has instead of rounding', () => {
    expect(() => parseTokenAmount('0.0000001', 6)).toThrow('at most 6 decimal places');
    expect(() => parseTokenAmount('1.5', 0)).toThrow('does not support fractional amounts');
  });

  it.each(['', ' ', '.', 'abc', '-1', '1e6', '1,000', '0', '0.000'])('rejects %j', (input) => {
    expect(() => parseTokenAmount(input, 6)).toThrow();
  });
});

describe('formatTokenAmount (review C4)', () => {
  it('formats base units in the token decimals and round-trips', () => {
    expect(formatTokenAmount(150n, 2)).toBe('1.5');
    expect(formatTokenAmount('100000000', 8)).toBe('1');
    expect(formatTokenAmount(10_000n, 6)).toBe('0.01');
    expect(formatTokenAmount(7n, 0)).toBe('7');
    expect(parseTokenAmount(formatTokenAmount(123_456_789n, 8), 8)).toBe(123_456_789n);
  });
});

describe('getFaucetDecimals timeout (review finding 22)', () => {
  it('reuses the in-flight lookup across timeouts and retries only after settlement', async () => {
    vi.resetModules();
    let calls = 0;
    let rejectPending!: (err: Error) => void;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', onUnhandled);
    try {
      vi.doMock('@miden-sdk/miden-sdk', () => ({
        AccountId: { fromHex: (hex: string) => hex },
        BasicFungibleFaucetComponent: { fromAccount: () => ({ decimals: () => 6, symbol: () => ({ toString: () => 'TST' }) }) },
        Endpoint: class {},
        RpcClient: class {
          getAccountDetails() {
            calls += 1;
            if (calls === 1) return new Promise((_, reject) => { rejectPending = reject; });
            return Promise.reject(new Error('node down'));
          }
          free() {}
        },
      }));
      const { getFaucetDecimals } = await import('../../src/lib/tokenAmounts');
      const faucet = '0x7cf0a4456218bfb111c55a10d5435a';
      await expect(getFaucetDecimals(faucet, 20)).rejects.toThrow('did not respond in time');
      await expect(getFaucetDecimals(faucet, 20)).rejects.toThrow('did not respond in time');
      expect(calls).toBe(1);
      rejectPending(new Error('node down'));
      await new Promise((r) => setTimeout(r, 15));
      await expect(getFaucetDecimals(faucet, 20)).rejects.toThrow('node down');
      expect(calls).toBe(2);
      expect(unhandled).toEqual([]);
      vi.doUnmock('@miden-sdk/miden-sdk');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('evicts a hung in-flight lookup after TOKEN_INFO_INFLIGHT_MAX_MS using monotonic time and ignores its late rejection', async () => {
    vi.resetModules();
    let calls = 0;
    let monoNow = 1_000;
    let wallNow = 1_000_000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => monoNow);
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallNow);
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (value: { account: () => object }) => void;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', onUnhandled);
    try {
      vi.doMock('@miden-sdk/miden-sdk', () => ({
        AccountId: { fromHex: (hex: string) => hex },
        BasicFungibleFaucetComponent: { fromAccount: () => ({ decimals: () => 6, symbol: () => ({ toString: () => 'USDCX' }) }) },
        Endpoint: class {},
        RpcClient: class {
          getAccountDetails() {
            calls += 1;
            if (calls === 1) return new Promise((_, reject) => { rejectFirst = reject; });
            if (calls === 2) return new Promise((resolve) => { resolveSecond = resolve; });
            return Promise.reject(new Error('unexpected third call'));
          }
          free() {}
        },
      }));
      const { getTokenInfo, TOKEN_INFO_INFLIGHT_MAX_MS } = await import('../../src/lib/tokenAmounts');
      const faucet = '0x7cf0a4456218bfb111c55a10d5435a';
      await expect(getTokenInfo(faucet, 15)).rejects.toThrow('did not respond in time');
      monoNow += TOKEN_INFO_INFLIGHT_MAX_MS - 1;
      wallNow += TOKEN_INFO_INFLIGHT_MAX_MS - 1;
      await expect(getTokenInfo(faucet, 15)).rejects.toThrow('did not respond in time');
      expect(calls).toBe(1);

      monoNow += 1;
      // Step wall clock backward past the eviction window: monotonic time must still evict.
      wallNow -= 120_000;
      const retryPromise = getTokenInfo(faucet, 200);
      expect(calls).toBe(2);

      // Late failure from the evicted first call must not clear the second in-flight entry.
      rejectFirst(new Error('hung rpc eventually failed'));
      await new Promise((r) => setTimeout(r, 15));
      const dedupedPromise = getTokenInfo(faucet, 200);
      expect(calls).toBe(2);

      resolveSecond({ account: () => ({}) });
      await expect(retryPromise).resolves.toEqual({ decimals: 6, symbol: 'USDCX' });
      await expect(dedupedPromise).resolves.toEqual({ decimals: 6, symbol: 'USDCX' });
      expect(unhandled).toEqual([]);
      vi.doUnmock('@miden-sdk/miden-sdk');
    } finally {
      perfSpy.mockRestore();
      nowSpy.mockRestore();
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('getTokenInfo (review finding 3)', () => {
  async function load(symbol: string, decimals = 8) {
    vi.resetModules();
    vi.doMock('@miden-sdk/miden-sdk', () => ({
      AccountId: { fromHex: (hex: string) => hex },
      BasicFungibleFaucetComponent: { fromAccount: () => ({ decimals: () => decimals, symbol: () => ({ toString: () => symbol }) }) },
      Endpoint: class {},
      RpcClient: class {
        async getAccountDetails() { return { account: () => ({}) }; }
        free() {}
      },
    }));
    return import('../../src/lib/tokenAmounts');
  }

  it("reads each token's own decimals and symbol", async () => {
    const { getTokenInfo } = await load('USDCX', 6);
    await expect(getTokenInfo('0x7cf0a4456218bfb111c55a10d5435a')).resolves.toEqual({ decimals: 6, symbol: 'USDCX' });
    vi.doUnmock('@miden-sdk/miden-sdk');
  });

  it('labels a token without a symbol by its faucet id, never by a well-known name', async () => {
    const { getTokenInfo } = await load('   ');
    await expect(getTokenInfo('0x1234567890abcdef1234567890abcd')).resolves.toEqual({ decimals: 8, symbol: '0x123456…abcd' });
    vi.doUnmock('@miden-sdk/miden-sdk');
  });

  it('frees every WASM handle allocated by fetchTokenInfo', async () => {
    vi.resetModules();
    const accountIdFree = vi.fn();
    const fetchedFree = vi.fn();
    const accountFree = vi.fn();
    const faucetFree = vi.fn();
    const symbolFree = vi.fn();
    const rpcFree = vi.fn();
    vi.doMock('@miden-sdk/miden-sdk', () => ({
      AccountId: { fromHex: () => ({ free: accountIdFree }) },
      BasicFungibleFaucetComponent: {
        fromAccount: () => ({
          decimals: () => 6,
          symbol: () => ({ toString: () => 'USDCX', free: symbolFree }),
          free: faucetFree,
        }),
      },
      Endpoint: class {},
      RpcClient: class {
        async getAccountDetails() {
          return { account: () => ({ free: accountFree }), free: fetchedFree };
        }
        free() { rpcFree(); }
      },
    }));
    const { getTokenInfo } = await import('../../src/lib/tokenAmounts');
    await expect(getTokenInfo('0x7cf0a4456218bfb111c55a10d5435a')).resolves.toEqual({ decimals: 6, symbol: 'USDCX' });
    expect(accountIdFree).toHaveBeenCalledTimes(1);
    expect(fetchedFree).toHaveBeenCalledTimes(1);
    expect(accountFree).toHaveBeenCalledTimes(1);
    expect(faucetFree).toHaveBeenCalledTimes(1);
    expect(symbolFree).toHaveBeenCalledTimes(1);
    expect(rpcFree).toHaveBeenCalledTimes(1);
    vi.doUnmock('@miden-sdk/miden-sdk');
  });
});
