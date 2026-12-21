import { describe, expect, it, vi } from 'vitest';
import { GuardianHttpError } from '@openzeppelin/guardian-client';
import { BREAD_CANNOT_SIGN, breadCannotSign, breadCannotSignMessage, classifyWalletError, describeExecutionError, errorText, formatError, markDedicatedRequestError } from '../../src/lib/errors';

// What Bread 1.18.1+ answers to signBytes(word) for a Guardian account.
const refusal = Object.assign(
  new Error('This wallet signs only arbitrary signing inputs; it does not sign raw words for Guardian accounts.'),
  { code: 'INVALID_PARAMS' },
);
const invalidParamsOnly = Object.assign(new Error('Invalid params'), { name: 'INVALID_PARAMS' });
// Matches WalletTransactionError from @miden-sdk/miden-wallet-adapter-base (stores original error on .error without copying .code).
const wrappedInvalidParams = Object.assign(new Error('Invalid params'), {
  name: 'WalletTransactionError',
  error: { code: 'INVALID_PARAMS', message: 'Invalid params' },
});
// What Guardian answers when Bread signed a domain-separated commitment instead.
const unauthorized = new GuardianHttpError(401, 'Unauthorized', '{"code":"authentication_failed","error":"bad signature"}');
const older = { breadLacksDedicatedRequests: true };

describe('classifyWalletError: a Bread that cannot sign for a multisig', () => {
  it('says so when Bread lacks the dedicated requests and refuses the raw word', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(classifyWalletError(refusal, older)).toBe(BREAD_CANNOT_SIGN);
      expect(classifyWalletError(invalidParamsOnly, older)).toBe(BREAD_CANNOT_SIGN);
      expect(classifyWalletError(wrappedInvalidParams, older)).toBe(BREAD_CANNOT_SIGN);
      expect(warn).toHaveBeenCalledWith('Bread cannot sign for a multisig:', wrappedInvalidParams);
    } finally {
      warn.mockRestore();
    }
  });

  it('says so when Bread lacks the dedicated requests and Guardian answers authentication_failed 401', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(classifyWalletError(unauthorized, older)).toBe(BREAD_CANNOT_SIGN);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not rewrite unrelated 401s or arbitrary invalid_params substrings to BREAD_CANNOT_SIGN', () => {
    expect(breadCannotSign(new GuardianHttpError(401, 'Unauthorized', '{"code":"authentication_replay","message":"replayed","meta":{"retryable":false}}'), true)).toBe(false);
    expect(breadCannotSign(new GuardianHttpError(401, 'Unauthorized', '{"code":"session_expired","message":"expired","meta":{"retryable":false}}'), true)).toBe(false);
    expect(breadCannotSign(new GuardianHttpError(401, 'Unauthorized', '{"code":"session_revoked","message":"revoked","meta":{"retryable":false}}'), true)).toBe(false);
    expect(breadCannotSign(new GuardianHttpError(401, 'Unauthorized', '{"code":"authentication_replay"}'), true)).toBe(false);
    expect(breadCannotSign(new GuardianHttpError(401, 'Unauthorized', 'Unauthorized'), true)).toBe(false);
    expect(breadCannotSign(new GuardianHttpError(401, 'Unauthorized', '{"code":"authentication_failed","message":"bad signature","meta":{"retryable":false}}'), true)).toBe(true);
    expect(breadCannotSign({ status: 401, message: 'proxy auth required' }, true)).toBe(false);
    expect(breadCannotSign(new Error('Upstream returned invalid_params in query'), true)).toBe(false);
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
    expect(breadCannotSign(wrappedInvalidParams, true)).toBe(true);
    expect(breadCannotSign(unauthorized, true)).toBe(true);
    expect(breadCannotSign(unauthorized, false)).toBe(false);
    expect(breadCannotSign(new Error('x'), true)).toBe(false);
  });

  it('inspects both .error and .cause branches when both are present', () => {
    const dualBranch = Object.assign(new Error('wrapper'), {
      error: { message: 'uninformative inner error' },
      cause: { code: 'INVALID_PARAMS', message: 'Invalid params' },
    });
    expect(breadCannotSign(dualBranch, true)).toBe(true);
    const wrappedNotReady = Object.assign(new Error('outer'), {
      error: { name: 'WalletNotReadyError', message: 'unavailable' },
    });
    expect(classifyWalletError(wrappedNotReady)).toBe('Wallet extension not detected. Please install the Bread browser extension.');
    const wrappedReject = Object.assign(new Error('outer wrapper'), {
      error: { message: 'User rejected the request', code: 'USER_REJECTED' },
    });
    expect(classifyWalletError(wrappedReject)).toBe('Signing was cancelled');
    expect(errorText('')).toBeNull();
    expect(errorText('   ')).toBeNull();
    expect(classifyWalletError('')).toBe('Unknown wallet error');
    expect(classifyWalletError('   ')).toBe('Unknown wallet error');
    const directNotFound = new GuardianHttpError(404, 'Not Found', '{"code":"account_not_found","message":"Proposal not found","meta":{"retryable":false}}');
    expect(classifyWalletError(directNotFound)).not.toContain('extension not detected');
    const blankWrappedNotFound = Object.assign(new Error(''), { cause: directNotFound });
    expect(classifyWalletError(blankWrappedNotFound)).not.toContain('extension not detected');
    const wrappedNotFound = Object.assign(new Error('wrapper'), { cause: directNotFound });
    expect(classifyWalletError(wrappedNotFound)).not.toContain('extension not detected');
    const wrappedGuardianDenied = Object.assign(new Error('wrapper'), {
      cause: new GuardianHttpError(403, 'Forbidden', '{"code":"forbidden","message":"user denied","meta":{"retryable":false}}'),
    });
    expect(classifyWalletError(wrappedGuardianDenied)).toBe('wrapper');
    const wrappedNotConnected = Object.assign(new Error('outer'), {
      error: { message: 'Wallet not connected' },
    });
    expect(classifyWalletError(wrappedNotConnected)).toBe('Wallet is not connected');
    const wrappedBadSig = Object.assign(new Error('outer'), {
      error: { message: 'Invalid signature' },
    });
    expect(classifyWalletError(wrappedBadSig)).toBe('Invalid signature format');
    expect(classifyWalletError('WalletNotReadyError')).toBe('Wallet extension not detected. Please install the Bread browser extension.');
    expect(classifyWalletError(new Error('WalletNotReadyError: unavailable'))).toBe('Wallet extension not detected. Please install the Bread browser extension.');
    expect(classifyWalletError(new GuardianHttpError(500, 'Error', '{"message":"WalletNotReadyError"}'))).not.toContain('extension not detected');
    expect(classifyWalletError({ name: '   ', cause: { name: 'SomeWalletError' } })).toBe('SomeWalletError');
    expect(classifyWalletError({ name: '   ' })).toBe('Unknown wallet error');
    expect(classifyWalletError(null)).toBe('Unknown wallet error');
    expect(classifyWalletError(undefined)).toBe('Unknown wallet error');
    expect(classifyWalletError({ cause: { name: 'SomeWalletError' } })).toBe('SomeWalletError');
    const fromDedicated = Object.assign(new Error('Invalid params'), { code: 'INVALID_PARAMS' });
    markDedicatedRequestError(fromDedicated);
    expect(breadCannotSign(fromDedicated, true)).toBe(false);
    const wrappedFromDedicated = Object.assign(new Error('Invalid params'), {
      code: 'INVALID_PARAMS',
      cause: fromDedicated,
    });
    expect(breadCannotSign(wrappedFromDedicated, true)).toBe(false);
    const dedicated401 = new GuardianHttpError(401, 'Unauthorized', '{"code":"authentication_failed","message":"bad signature","meta":{"retryable":false}}');
    markDedicatedRequestError(dedicated401);
    expect(breadCannotSign(dedicated401, true)).toBe(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(breadCannotSignMessage(wrappedInvalidParams, true)).toBe(BREAD_CANNOT_SIGN);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

// A wallet extension rejects with objects from its own realm: not `instanceof Error` here.
describe('error helpers: rejections that are not an Error of this page', () => {
  it('formatError shows the message of an error-like object, with its code', () => {
    expect(formatError({ message: 'User rejected the request', code: 'USER_REJECTED' }, 'Failed'))
      .toBe('Failed: User rejected the request (USER_REJECTED)');
    expect(formatError({ message: 'Guardian endpoint is not allowed' })).toBe('Guardian endpoint is not allowed');
  });
  it('formatError still says Unknown error for a value with nothing to show', () => {
    expect(formatError({})).toBe('Unknown error');
    expect(formatError(undefined, 'Failed')).toBe('Failed: Unknown error');
    expect(formatError({ message: '   ' })).toBe('Unknown error');
  });
  it('classifyWalletError classifies and formats cross-realm wallet rejections without [object Object]', () => {
    expect(classifyWalletError({ message: 'User rejected the request', code: 'USER_REJECTED' })).toBe('Signing was cancelled');
    expect(classifyWalletError({ message: 'Provider unavailable', name: 'WalletNotReadyError' }))
      .toBe('Wallet extension not detected. Please install the Bread browser extension.');
    expect(classifyWalletError({ message: 'boom', code: 'E_FAIL' })).toBe('boom (E_FAIL)');
    expect(classifyWalletError({})).toBe('Unknown wallet error');
  });
  it('describeExecutionError formats cross-realm rejections without [object Object]', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(describeExecutionError({ message: 'User rejected the request', code: 'USER_REJECTED' }, 'Failed'))
        .toBe('Failed: User rejected the request (USER_REJECTED).');
      expect(describeExecutionError({}, 'Failed')).toBe('Failed: Unknown error.');
    } finally {
      log.mockRestore();
    }
  });
});
