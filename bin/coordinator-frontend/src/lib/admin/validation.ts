import { AccountId, Word } from '@miden-sdk/miden-sdk';
import { BECH32_PREFIX } from '@/lib/midenNetwork';
import type { AdminActionArgs } from '@/lib/admin/recipe';

const U64_MAX = (1n << 64n) - 1n;

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export function parseU64(input: string): bigint {
  const trimmed = input.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new ValidationError('Enter a whole number');
  }
  const v = BigInt(trimmed);
  if (v > U64_MAX) {
    throw new ValidationError('Value must fit in a u64');
  }
  return v;
}

export function parseMinBurn(input: string): bigint {
  const v = parseU64(input);
  if (v < 1n) {
    throw new ValidationError('Burn amount must be at least 1');
  }
  return v;
}

function parseWord(input: string, label: string): string {
  const trimmed = input.trim();
  const normalized = trimmed.toLowerCase().startsWith('0x')
    ? trimmed.toLowerCase().slice(2)
    : trimmed.toLowerCase();

  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new ValidationError(`${label} must be exactly 64 hex characters`);
  }

  // Cross-check with Word.fromHex to ensure field elements don't exceed modulus
  try {
    Word.fromHex(`0x${normalized}`);
  } catch {
    throw new ValidationError(`Invalid ${label}: field elements exceed modulus`);
  }

  return `0x${normalized}`;
}

export function parseWordHex(input: string): string {
  return parseWord(input, 'Word');
}

export function parseNoteScriptRoot(input: string): string {
  return parseWord(input, 'NoteScriptRoot');
}

/**
 * The set_note_fee form's args. The fee faucet is read-only and comes from the target: with none
 * configured the note cannot be built, so the form is refused here rather than at build time.
 */
export function parseNoteFeeArgs(
  feeFaucetId: string,
  noteScriptRoot: string,
  feeAmount: string,
): Extract<AdminActionArgs, { action: 'set_note_fee' }> {
  if (!feeFaucetId) throw new ValidationError('No fee faucet is configured for this network');
  return {
    action: 'set_note_fee',
    noteScriptRoot: parseNoteScriptRoot(noteScriptRoot),
    feeAmount: parseU64(feeAmount).toString(),
  };
}

export function normalizeAccountId(input: string, networkId: string): string {
  const trimmed = input.trim();

  // Try AccountId.fromHex first
  try {
    const accountId = AccountId.fromHex(trimmed);
    const result = accountId.toString();
    accountId.free();
    return result;
  } catch {
    // Try AccountId.fromBech32 (convert to lowercase first for case-insensitive handling).
    // Accept both the plain account address and the full Address form (`<addr>_<routing>`):
    // only the part before the separator is the account id.
    try {
      const lowerTrimmed = trimmed.toLowerCase().split('_')[0];
      const accountId = AccountId.fromBech32(lowerTrimmed);
      // Validate network ID matches
      validateBech32Network(lowerTrimmed, networkId);
      const result = accountId.toString();
      accountId.free();
      return result;
    } catch (e) {
      if (e instanceof ValidationError) {
        throw e;
      }
      throw new ValidationError('Invalid account ID format');
    }
  }
}

/**
 * Validate that a bech32-encoded account ID's network matches the expected network.
 * Extracts the HRP from the bech32 string and compares it to the expected HRP for the given network.
 */
function validateBech32Network(bech32: string, networkId: string): void {
  // The app's one map of network -> bech32 prefix, so every network it can be configured for
  // (including `local` and `custom`) is accepted here too.
  const expectedHrp = Object.hasOwn(BECH32_PREFIX, networkId)
    ? BECH32_PREFIX[networkId as keyof typeof BECH32_PREFIX]
    : undefined;
  if (!expectedHrp) {
    throw new ValidationError(`Unknown network: ${networkId}`);
  }

  // Lowercase the bech32 input for case-insensitive comparison
  const lowerBech32 = bech32.toLowerCase();
  // Extract HRP: everything before the first '1' (bech32 separator)
  const separatorIndex = lowerBech32.indexOf('1');
  if (separatorIndex === -1) {
    throw new ValidationError('Invalid bech32 format');
  }

  const hrp = lowerBech32.slice(0, separatorIndex);
  if (hrp !== expectedHrp) {
    throw new ValidationError(`Account ID is on network ${hrp}, expected ${expectedHrp}`);
  }
}

/** A miden-standards `RoleSymbol`: 1-12 characters from A-Z and underscore. */
export function isRoleSymbol(input: string): boolean {
  return /^[A-Z_]{1,12}$/.test(input);
}
