import { describe, expect, it } from 'vitest';
import { GuardianHttpError } from '@openzeppelin/guardian-client';
import { BREAD_CANNOT_SIGN, breadCannotSign, classifyWalletError, formatError } from '../../src/lib/errors';

// What Bread 1.18.1+ answers to signBytes(word) for a Guardian account.
const refusal = Object.assign(
  new Error('This wallet signs only arbitrary signing inputs; it does not sign raw words for Guardian accounts.'),
  { code: 'INVALID_PARAMS' },
);
const invalidParamsOnly = Object.assign(new Error('Invalid params'), { name: 'INVALID_PARAMS' });
// What Guardian answers when Bread signed a domain-separated commitment instead.
const unauthorized = new GuardianHttpError(401, 'Unauthorized', '{"code":"authentication_failed","error":"bad signature"}');
const older = { breadLacksDedicatedRequests: true };

describe('classifyWalletError: a Bread that cannot sign for a multisig', () => {
  it('says so when Bread lacks the dedicated requests and refuses the raw word', () => {
    expect(classifyWalletError(refusal, older)).toBe(BREAD_CANNOT_SIGN);
    expect(classifyWalletError(invalidParamsOnly, older)).toBe(BREAD_CANNOT_SIGN);
  });

  it('says so when Bread lacks the dedicated requests and Guardian answers 401', () => {
    expect(classifyWalletError(unauthorized, older)).toBe(BREAD_CANNOT_SIGN);
  });

  it('the message tells the user to update Bread or use Ledger', () => {
    expect(BREAD_CANNOT_SIGN).toMatch(/Bread/);
    expect(BREAD_CANNOT_SIGN).toMatch(/update Bread/i);
    expect(BREAD_CANNOT_SIGN).toMatch(/Ledger/);
  });

  it('keeps the existing answers when Bread has the requests, or for another wallet', () => {
    expect(classifyWalletError(refusal)).toBe(refusal.message);
    expect(classifyWalletError(refusal, { breadLacksDedicatedRequests: false })).toBe(refusal.message);
    expect(classifyWalletError(unauthorized)).not.toBe(BREAD_CANNOT_SIGN);
  });

  it('other errors keep their classification for an older Bread', () => {
    expect(classifyWalletError(new Error('User rejected the request'), older)).toBe('Signing was cancelled');
    expect(classifyWalletError(new GuardianHttpError(500, 'Server Error', 'boom'), older)).not.toBe(BREAD_CANNOT_SIGN);
    expect(classifyWalletError(new Error('network down'), older)).toBe('network down');
  });

  it('breadCannotSign answers the same question for callers that format errors themselves', () => {
    expect(breadCannotSign(refusal, true)).toBe(true);
    expect(breadCannotSign(unauthorized, true)).toBe(true);
    expect(breadCannotSign(unauthorized, false)).toBe(false);
    expect(breadCannotSign(new Error('x'), true)).toBe(false);
  });
});

// A wallet extension rejects with objects from its own realm: not `instanceof Error` here.
describe('formatError: a rejection that is not an Error of this page', () => {
  it('shows the message of an error-like object, with its code', () => {
    expect(formatError({ message: 'User rejected the request', code: 'USER_REJECTED' }, 'Failed'))
      .toBe('Failed: User rejected the request (USER_REJECTED)');
    expect(formatError({ message: 'Guardian endpoint is not allowed' })).toBe('Guardian endpoint is not allowed');
  });
  it('still says Unknown error for a value with nothing to show', () => {
    expect(formatError({})).toBe('Unknown error');
    expect(formatError(undefined, 'Failed')).toBe('Failed: Unknown error');
    expect(formatError({ message: '   ' })).toBe('Unknown error');
  });
});
