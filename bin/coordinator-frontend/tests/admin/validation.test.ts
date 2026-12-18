import { describe, it, expect } from 'vitest';
import { parseU64, parseMinBurn, parseWordHex, parseNoteScriptRoot, parseNoteFeeArgs, normalizeAccountId, ValidationError, isRoleSymbol } from '@/lib/admin/validation';
import { AccountId, AccountInterface, NetworkId } from '@miden-sdk/miden-sdk';

describe('parseU64', () => {
  it('accepts the max u64', () => { expect(parseU64('18446744073709551615')).toBe(18446744073709551615n); });
  it('rejects 2^64', () => { expect(() => parseU64('18446744073709551616')).toThrow(ValidationError); });
  it('rejects negative/empty/non-digit', () => {
    for (const bad of ['', '-1', '1.5', 'abc', ' ']) expect(() => parseU64(bad)).toThrow(ValidationError);
  });
});

describe('parseMinBurn', () => {
  it('rejects 0', () => { expect(() => parseMinBurn('0')).toThrow(ValidationError); });
  it('accepts 1', () => { expect(parseMinBurn('1')).toBe(1n); });
});

describe('parseWordHex', () => {
  it('accepts 64 hex chars with/without 0x', () => {
    const w = '0x' + 'a'.repeat(64);
    expect(parseWordHex(w)).toBe(w);
    expect(parseWordHex('a'.repeat(64))).toBe(w);
  });
  it('rejects wrong length', () => { expect(() => parseWordHex('0xabc')).toThrow(ValidationError); });
  it('rejects 64-hex values that exceed the Goldilocks modulus', () => {
    // 'f'.repeat(64) represents each 16-hex limb as 2^64-1, which exceeds the modulus p = 2^64-2^32+1
    expect(() => parseWordHex('f'.repeat(64))).toThrow(ValidationError);
  });
});

describe('parseNoteScriptRoot', () => {
  it('accepts 64 hex chars with/without 0x', () => {
    const w = '0x' + 'b'.repeat(64);
    expect(parseNoteScriptRoot(w)).toBe(w);
    expect(parseNoteScriptRoot('b'.repeat(64))).toBe(w);
  });
  it('rejects wrong length', () => { expect(() => parseNoteScriptRoot('0xdef')).toThrow(ValidationError); });
  it('rejects 64-hex values that exceed the Goldilocks modulus', () => {
    expect(() => parseNoteScriptRoot('f'.repeat(64))).toThrow(ValidationError);
  });
});

describe('normalizeAccountId', () => {
  it('rejects malformed', () => { expect(() => normalizeAccountId('not-an-id', 'devnet')).toThrow(ValidationError); });

  it('accepts hex account IDs on any network', () => {
    const hexId = '0xdeadc17b13b218c14cfa7801d10884';
    expect(normalizeAccountId(hexId, 'devnet')).toBe(hexId);
    expect(normalizeAccountId(hexId, 'testnet')).toBe(hexId);
  });

  it('accepts valid bech32 on matching devnet', () => {
    const hexId = '0xdeadc17b13b218c14cfa7801d10884';
    const accountId = AccountId.fromHex(hexId);
    const bech32 = accountId.toBech32(NetworkId.devnet(), AccountInterface.BasicWallet);
    accountId.free();
    expect(normalizeAccountId(bech32, 'devnet')).toBe(hexId);
  });

  it('accepts valid bech32 on matching testnet', () => {
    const hexId = '0xdeadc17b13b218c14cfa7801d10884';
    const accountId = AccountId.fromHex(hexId);
    const bech32 = accountId.toBech32(NetworkId.testnet(), AccountInterface.BasicWallet);
    accountId.free();
    expect(normalizeAccountId(bech32, 'testnet')).toBe(hexId);
  });

  it('rejects bech32 on mismatched network', () => {
    const hexId = '0xdeadc17b13b218c14cfa7801d10884';
    const accountId = AccountId.fromHex(hexId);
    const devnetBech32 = accountId.toBech32(NetworkId.devnet(), AccountInterface.BasicWallet);
    accountId.free();
    // Try to use devnet bech32 on testnet network
    expect(() => normalizeAccountId(devnetBech32, 'testnet')).toThrow(ValidationError);
  });

  // Every network the app can be configured for (`MidenNetwork`), with the prefix the shared
  // `BECH32_PREFIX` map gives it.
  it.each([
    ['devnet', 'mdev'],
    ['testnet', 'mtst'],
    ['mainnet', 'mm'],
    ['local', 'mlcl'],
    ['custom', 'mcst'],
  ])('accepts a bech32 account id of the configured network %s (%s...)', (network, prefix) => {
    const hexId = '0xdeadc17b13b218c14cfa7801d10884';
    const accountId = AccountId.fromHex(hexId);
    const bech32 = accountId.toBech32(NetworkId.custom(prefix), AccountInterface.BasicWallet);
    accountId.free();
    expect(bech32.startsWith(`${prefix}1`)).toBe(true);
    expect(normalizeAccountId(bech32, network)).toBe(hexId);
  });

  it('rejects a local-network address on a custom network, naming both prefixes', () => {
    const accountId = AccountId.fromHex('0xdeadc17b13b218c14cfa7801d10884');
    const local = accountId.toBech32(NetworkId.custom('mlcl'), AccountInterface.BasicWallet);
    accountId.free();
    expect(() => normalizeAccountId(local, 'custom')).toThrow(/mlcl.*mcst/);
  });

  it('still rejects a network name the app does not know', () => {
    const accountId = AccountId.fromHex('0xdeadc17b13b218c14cfa7801d10884');
    const bech32 = accountId.toBech32(NetworkId.devnet(), AccountInterface.BasicWallet);
    accountId.free();
    expect(() => normalizeAccountId(bech32, 'moonnet')).toThrow(/Unknown network: moonnet/);
    expect(() => normalizeAccountId(bech32, 'toString')).toThrow(/Unknown network/);
  });

  it('handles uppercase bech32 input', () => {
    const hexId = '0xdeadc17b13b218c14cfa7801d10884';
    const accountId = AccountId.fromHex(hexId);
    const bech32 = accountId.toBech32(NetworkId.devnet(), AccountInterface.BasicWallet);
    accountId.free();
    const upperBech32 = bech32.toUpperCase();
    expect(normalizeAccountId(upperBech32, 'devnet')).toBe(hexId);
  });
});

describe('isRoleSymbol', () => {
  it('accepts A-Z and _ up to 12 chars, rejects the rest', () => {
    for (const ok of ['ADMIN', 'PAUSER', 'GER_INJECTOR', 'A', 'FAUCET_MNGR']) expect(isRoleSymbol(ok)).toBe(true);
    for (const bad of ['', 'pauser', 'PAUSER ', 'A VERY LONG ROLE', 'ROLE-1', 'ADMINISTRATOR']) expect(isRoleSymbol(bad)).toBe(false);
  });
});

describe('parseNoteFeeArgs', () => {
  const root = '0x' + 'a'.repeat(64);
  it('refuses the form cleanly when no fee faucet is configured', () => {
    expect(() => parseNoteFeeArgs('', root, '7')).toThrow(ValidationError);
    expect(() => parseNoteFeeArgs('', root, '7')).toThrow(/fee faucet/i);
  });
  it('builds the args when the fee faucet is configured', () => {
    expect(parseNoteFeeArgs('0xfee', root, '7')).toEqual({ action: 'set_note_fee', noteScriptRoot: root, feeAmount: '7' });
  });
});
