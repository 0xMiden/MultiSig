import { describe, expect, it } from 'vitest';
import { localKeysEnabled, paraEnabled, signerAlternatives } from '../../src/lib/signerOptions';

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
