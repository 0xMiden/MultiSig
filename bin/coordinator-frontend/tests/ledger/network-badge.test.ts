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
    // A custom network may be mainnet behind another URL: never claim its funds are worthless.
    expect(networkBadge('custom').title).toBe('This app is connected to a custom network. Check which network it is before sending funds.');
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

describe('a deployment without a valid network setting', () => {
  it('says so instead of naming a network or claiming the funds have no value', () => {
    expect(networkBadge('custom', { networkSettingInvalid: true })).toEqual({
      label: 'NETWORK NOT CONFIGURED',
      realFunds: false,
      title: 'This deployment has no valid network setting. Do not send funds.',
    });
  });
});

describe('a build whose label and node disagree', () => {
  it('shows MAINNET with real funds when the node is mainnet, whatever the build was labelled', () => {
    for (const label of ['testnet', 'devnet', 'local', 'custom'] as const) {
      expect(networkBadge(label, { nodeIsMainnet: true })).toEqual({
        label: 'MAINNET',
        realFunds: true,
        title: 'This app is connected to Miden mainnet, although this deployment is set up for another network. Funds are real.',
      });
    }
  });

  it('wins over a missing network setting too', () => {
    expect(networkBadge('custom', { networkSettingInvalid: true, nodeIsMainnet: true }).label).toBe('MAINNET');
  });

  it('changes nothing for a mainnet build, or while the node has not answered', () => {
    expect(networkBadge('mainnet', { nodeIsMainnet: true })).toEqual(networkBadge('mainnet'));
    expect(networkBadge('testnet', { nodeIsMainnet: false })).toEqual(networkBadge('testnet'));
  });
});

describe('a node that could not be asked which network it is', () => {
  it('keeps the label but says the node did not confirm it', () => {
    expect(networkBadge('testnet', { nodeUnconfirmed: true })).toEqual({
      label: 'TESTNET',
      realFunds: false,
      title: 'This app is set up for Miden testnet, but the node could not confirm which network it is. Check before sending funds.',
    });
    expect(networkBadge('mainnet', { nodeUnconfirmed: true })).toEqual(networkBadge('mainnet'));
  });
});
