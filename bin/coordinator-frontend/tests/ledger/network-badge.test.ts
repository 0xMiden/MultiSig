import { describe, expect, it } from 'vitest';
import { networkBadge, networkName } from '../../src/lib/networkBadge';

describe('networkBadge', () => {
  it('names each network in words a user reads at a glance', () => {
    expect(networkBadge('mainnet').label).toBe('MAINNET');
    expect(networkBadge('testnet').label).toBe('TESTNET');
    expect(networkBadge('devnet').label).toBe('DEVNET');
    expect(networkBadge('local').label).toBe('LOCAL NODE');
    expect(networkBadge('custom').label).toBe('CUSTOM NETWORK');
  });

  it('marks mainnet as the only network holding real funds', () => {
    expect(networkBadge('mainnet').realFunds).toBe(true);
    for (const network of ['testnet', 'devnet', 'local', 'custom'] as const) {
      expect(networkBadge(network).realFunds).toBe(false);
    }
  });

  it('says in a sentence what the network means for the funds', () => {
    expect(networkBadge('mainnet').title).toBe('This app is connected to Miden mainnet. Funds are real.');
    expect(networkBadge('testnet').title).toBe('This app is connected to Miden testnet. Funds have no value.');
  });
});

describe('networkName', () => {
  it('names the network the account is created on, never just "Miden Network"', () => {
    expect(networkName('mainnet')).toBe('Miden Mainnet');
    expect(networkName('testnet')).toBe('Miden Testnet');
    expect(networkName('devnet')).toBe('Miden Devnet');
    expect(networkName('local')).toBe('Local node');
    expect(networkName('custom')).toBe('Custom network');
  });
});
