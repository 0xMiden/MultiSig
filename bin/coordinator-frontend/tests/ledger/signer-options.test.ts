import { describe, expect, it } from 'vitest';
import { MAINNET_GENESIS, initialLocalKeyScheme, loadOrCreateSigner, localKeysAllowedOnNode, localKeysEnabled, paraEnabled, signerAlternatives } from '../../src/lib/signerOptions';

describe('localKeysEnabled (a signing key kept unencrypted in the browser)', () => {
  it('is always on in a development build', () => {
    expect(localKeysEnabled({ nodeEnv: 'development', flag: undefined, network: 'mainnet' })).toBe(true);
  });

  it('is off in a production build unless the deployment opts in', () => {
    expect(localKeysEnabled({ nodeEnv: 'production', flag: undefined, network: 'testnet' })).toBe(false);
    expect(localKeysEnabled({ nodeEnv: 'production', flag: 'false', network: 'testnet' })).toBe(false);
    expect(localKeysEnabled({ nodeEnv: 'production', flag: 'true', network: 'testnet' })).toBe(true);
    expect(localKeysEnabled({ nodeEnv: 'production', flag: ' TRUE ', network: 'devnet' })).toBe(true);
  });

  it('can never be switched on for a production build on mainnet, where funds are real', () => {
    expect(localKeysEnabled({ nodeEnv: 'production', flag: 'true', network: 'mainnet' })).toBe(false);
  });

  it('stays off on a custom network, which may be mainnet behind another URL', () => {
    expect(localKeysEnabled({ nodeEnv: 'production', flag: 'true', network: 'custom' })).toBe(false);
  });
});

describe('paraEnabled', () => {
  it('offers Para only when the deployment has a Para API key', () => {
    expect(paraEnabled('')).toBe(false);
    expect(paraEnabled('   ')).toBe(false);
    expect(paraEnabled('beta_123')).toBe(true);
  });
});

describe('signerAlternatives', () => {
  it('names only the signers this deployment offers', () => {
    expect(signerAlternatives({ para: false, localKeys: false })).toBe('Ledger');
    expect(signerAlternatives({ para: true, localKeys: false })).toBe('Ledger or Para');
    expect(signerAlternatives({ para: false, localKeys: true })).toBe('Ledger or local keys');
    expect(signerAlternatives({ para: true, localKeys: true })).toBe('Ledger, Para or local keys');
  });
});

describe('localKeysAllowedOnNode (the node, not the build label, says which network this is)', () => {
  const TESTNET_GENESIS = '0x280189b64c3a22c9d8e6e6c2cd567f58c528fee3b73724a6d855066642d7e567';

  it('refuses local keys in a production build whose node is mainnet, whatever the build was labelled', () => {
    expect(localKeysAllowedOnNode({ nodeEnv: 'production', genesis: MAINNET_GENESIS })).toBe(false);
    expect(localKeysAllowedOnNode({ nodeEnv: 'production', genesis: MAINNET_GENESIS.toUpperCase().replace('0X', '0x') })).toBe(false);
  });

  it('refuses them in a production build when the node could not be asked', () => {
    expect(localKeysAllowedOnNode({ nodeEnv: 'production', genesis: null })).toBe(false);
  });

  it('allows them in a production build on another network', () => {
    expect(localKeysAllowedOnNode({ nodeEnv: 'production', genesis: TESTNET_GENESIS })).toBe(true);
  });

  it('leaves development builds as they were', () => {
    expect(localKeysAllowedOnNode({ nodeEnv: 'development', genesis: null })).toBe(true);
    expect(localKeysAllowedOnNode({ nodeEnv: 'development', genesis: MAINNET_GENESIS })).toBe(true);
  });
});

describe('loadOrCreateSigner (two tabs starting at once)', () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
  function store() {
    let saved: string | null = null;
    let made = 0;
    return {
      load: async () => { await tick(); return saved; },
      create: () => { made += 1; return `key-${made}`; },
      save: async (key: string) => { await tick(); saved = key; },
      get made() { return made; },
      get saved() { return saved; },
    };
  }
  // What the Web Locks API gives two tabs: one holder at a time.
  function exclusive() {
    let tail: Promise<unknown> = Promise.resolve();
    return <T>(run: () => Promise<T>): Promise<T> => {
      const next = tail.then(run, run);
      tail = next.catch(() => undefined);
      return next;
    };
  }

  it('generates one key and gives both tabs the same one', async () => {
    const s = store();
    const lock = exclusive();
    const [a, b] = await Promise.all([
      loadOrCreateSigner({ load: s.load, create: s.create, save: s.save, lock }),
      loadOrCreateSigner({ load: s.load, create: s.create, save: s.save, lock }),
    ]);
    expect(s.made).toBe(1);
    expect(a).toBe('key-1');
    expect(b).toBe('key-1');
    expect(s.saved).toBe('key-1');
  });

  it('returns the stored key without generating', async () => {
    const s = store();
    await s.save('existing');
    await expect(loadOrCreateSigner({ load: s.load, create: s.create, save: s.save, lock: exclusive() })).resolves.toBe('existing');
    expect(s.made).toBe(0);
  });
});

describe('initialLocalKeyScheme (which of the two local keys signs)', () => {
  it('is ECDSA by default: its transactions prove in about a third of the time of Falcon ones', () => {
    expect(initialLocalKeyScheme(null)).toBe('ecdsa');
    expect(initialLocalKeyScheme('')).toBe('ecdsa');
    expect(initialLocalKeyScheme('rsa')).toBe('ecdsa');
  });

  it('keeps the scheme the user chose', () => {
    expect(initialLocalKeyScheme('falcon')).toBe('falcon');
    expect(initialLocalKeyScheme('ecdsa')).toBe('ecdsa');
  });
});
