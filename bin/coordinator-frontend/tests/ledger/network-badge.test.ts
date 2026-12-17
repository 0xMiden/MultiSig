import { describe, expect, it } from 'vitest';
import { networkBadge, networkName, restorableFormFields } from '../../src/lib/networkBadge';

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

describe('hover titles', () => {
  it('say for every network whether the funds are real', () => {
    expect(networkBadge('devnet').title).toBe('This app is connected to Miden devnet. Funds have no value.');
    expect(networkBadge('local').title).toBe('This app is connected to a local node. Funds have no value.');
    expect(networkBadge('custom').title).toBe('This app is connected to a custom network. Funds have no value.');
  });
});

describe('restorableFormFields (the create-account form saved in the browser)', () => {
  it('never restores the network: it is the deployment\'s, not something a saved form decides', () => {
    const saved = { walletName: 'treasury', network: 'Miden Network', signatureThreshold: '2' };
    expect(restorableFormFields(saved)).toEqual([['walletName', 'treasury'], ['signatureThreshold', '2']]);
  });

  it('also drops the empty network a loaded account leaves behind', () => {
    expect(restorableFormFields({ walletName: 'a', network: '' })).toEqual([['walletName', 'a']]);
  });
});
