import { beforeEach, describe, expect, it, vi } from 'vitest';

// The vendored module's default export is its async initializer (fetch + instantiate the wasm).
// It is replaced here so the test can count instantiations and decide when each one settles.
const init = vi.fn<() => Promise<unknown>>();
vi.mock('@/lib/usdcxAdminWasm/usdcx_admin_notes', () => ({ default: init }));

async function freshModule() {
  vi.resetModules();
  return import('@/lib/admin/noteBuilders');
}

beforeEach(() => {
  init.mockReset();
});

describe('initAdminWasm', () => {
  it('instantiates the wasm once for callers that arrive while it is still loading', async () => {
    let finish!: () => void;
    init.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const { initAdminWasm } = await freshModule();

    const callers = [initAdminWasm(), initAdminWasm(), initAdminWasm()];
    expect(init).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all(callers);

    await initAdminWasm();
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('fails every waiting caller when loading fails, then tries again on the next call', async () => {
    init.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(undefined);
    const { initAdminWasm } = await freshModule();

    const [a, b] = await Promise.allSettled([initAdminWasm(), initAdminWasm()]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('rejected');
    expect(init).toHaveBeenCalledTimes(1);

    await expect(initAdminWasm()).resolves.toBeUndefined();
    expect(init).toHaveBeenCalledTimes(2);
    await initAdminWasm();
    expect(init).toHaveBeenCalledTimes(2);
  });

  it('does not load the wasm at all once a test has marked it initialized', async () => {
    const { initAdminWasm, __setInitializedForTests } = await freshModule();
    __setInitializedForTests();
    await initAdminWasm();
    expect(init).not.toHaveBeenCalled();
  });
});
