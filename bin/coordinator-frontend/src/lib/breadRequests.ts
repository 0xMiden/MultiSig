/**
 * Bread's dedicated multisig signing requests (0xMiden/wallet#2679).
 *
 * Since Bread 1.18.1 a raw `signBytes(data, 'word')` no longer gives a
 * signature Guardian or a multisig accepts. Since 1.19.6 Bread instead offers
 * two requests it can read and show: `requestGuardianAuth` and
 * `requestMultisigProposalApproval`. `MidenWalletSigner`
 * (`@openzeppelin/miden-multisig-client` 0.22.0) uses them through two
 * functions of its wallet context, `requestGuardianAuth` and
 * `requestProposalApproval`.
 *
 * The signer's requests are what Bread takes, field for field (the request
 * bytes of an account request as a `Uint8Array`, the transaction summary as
 * Base64), so they are passed on as they are. Bread answers with byte arrays
 * and the signer expects hex, so the answer is converted. The signer then
 * checks it: the scheme, the signed commitment and, for ECDSA, the key. This
 * module offers nothing for an older Bread.
 */
import type { WalletCosignature, WalletSigningContext } from '@openzeppelin/miden-multisig-client';
import { markDedicatedRequestError } from './errors';

/** The dedicated requests of `MidenWalletSigner`'s wallet context; each only when Bread offers it. */
export type BreadDedicatedRequests = Pick<WalletSigningContext, 'requestGuardianAuth' | 'requestProposalApproval'>;
export type BreadRequestName = 'requestGuardianAuth' | 'requestMultisigProposalApproval';
export type BreadWindow = { midenWallet?: unknown; miden?: unknown };

type ProviderMethod = (...args: [unknown]) => unknown;

function rawMethod(provider: unknown, name: BreadRequestName): { provider: object | ((...args: never[]) => unknown); fn: ProviderMethod } | undefined {
  if (provider === null || (typeof provider !== 'object' && typeof provider !== 'function')) return undefined;
  const value: unknown = Reflect.get(provider, name);
  return typeof value === 'function' ? { provider, fn: value as ProviderMethod } : undefined;
}

function findMethod(providers: readonly unknown[], name: BreadRequestName) {
  for (const provider of providers) {
    const found = rawMethod(provider, name);
    if (found) return found;
  }
  return undefined;
}

function hex(value: Uint8Array): string {
  return `0x${Array.from(value, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function bytesField(answer: object, field: string): Uint8Array | undefined {
  const value: unknown = Reflect.get(answer, field);
  if (value === undefined) return undefined;
  if (!(value instanceof Uint8Array)) {
    throw new Error(`Bread answered with a ${field} that is not bytes. Update Bread and try again.`);
  }
  return value;
}

/** Bread's answer (byte arrays) as the signer expects it (hex). */
function toCosignature(answer: unknown): WalletCosignature {
  if (answer === null || typeof answer !== 'object') {
    throw new Error('Bread gave no answer to the signing request. Update Bread and try again.');
  }
  const scheme: unknown = Reflect.get(answer, 'scheme');
  if (scheme !== 'ecdsa' && scheme !== 'falcon') {
    throw new Error(`Bread answered with an unknown signature scheme (${String(scheme)}).`);
  }
  const signature = bytesField(answer, 'signature');
  const signedCommitment = bytesField(answer, 'signedCommitment');
  if (!signature) throw new Error('Bread answered without a signature. Update Bread and try again.');
  if (!signedCommitment) throw new Error('Bread answered without the signedCommitment. Update Bread and try again.');
  const publicKey = bytesField(answer, 'publicKey');
  return {
    signature: hex(signature),
    scheme,
    ...(publicKey ? { publicKey: hex(publicKey) } : {}),
    signedCommitment: hex(signedCommitment),
  };
}

/**
 * The dedicated requests offered across `provider` and any `fallbacks`, each
 * resolved independently in order, in the shape `MidenWalletSigner` takes.
 * Empty for missing providers or an older Bread. A wallet error is passed
 * through unchanged.
 */
export function breadDedicatedRequests(...providers: unknown[]): BreadDedicatedRequests {
  const requests: BreadDedicatedRequests = {};
  const guardianAuth = findMethod(providers, 'requestGuardianAuth');
  if (guardianAuth) {
    requests.requestGuardianAuth = async (request) => {
      try {
        return toCosignature(await Reflect.apply(guardianAuth.fn, guardianAuth.provider, [request]));
      } catch (err) {
        markDedicatedRequestError(err);
        throw err;
      }
    };
  }
  const proposalApproval = findMethod(providers, 'requestMultisigProposalApproval');
  if (proposalApproval) {
    requests.requestProposalApproval = async (request) => {
      try {
        return toCosignature(await Reflect.apply(proposalApproval.fn, proposalApproval.provider, [request]));
      } catch (err) {
        markDedicatedRequestError(err);
        throw err;
      }
    };
  }
  return requests;
}

function offersARequest(provider: unknown): boolean {
  return rawMethod(provider, 'requestGuardianAuth') !== undefined
    || rawMethod(provider, 'requestMultisigProposalApproval') !== undefined;
}

function pageWindow(): BreadWindow | undefined {
  return typeof window === 'undefined' ? undefined : (window as BreadWindow);
}

/**
 * Candidate providers in preference order: adapter first, then Bread's injected
 * `window.midenWallet`, then `window.miden` (matching `MidenWalletAdapter`).
 */
export function breadRequestProviders(adapter: unknown, win: BreadWindow | undefined = pageWindow()): unknown[] {
  return [adapter, win?.midenWallet, win?.miden].filter((p) => p !== null && p !== undefined);
}

/**
 * Whether any candidate provider exposes `name`, without allocating request
 * wrappers.
 */
export function hasBreadRequest(
  adapter: unknown,
  name: BreadRequestName,
  win: BreadWindow | undefined = pageWindow(),
): boolean {
  return findMethod(breadRequestProviders(adapter, win), name) !== undefined;
}

/**
 * Where the requests come from: the first candidate exposing a dedicated
 * request, else Bread's injected `window.midenWallet` or `window.miden`. Nothing
 * during server rendering or without Bread.
 */
export function breadRequestProvider(adapter: unknown, win: BreadWindow | undefined = pageWindow()): unknown {
  if (offersARequest(adapter)) return adapter;
  const midenWallet = win?.midenWallet;
  if (offersARequest(midenWallet)) return midenWallet;
  const miden = win?.miden;
  if (offersARequest(miden)) return miden;
  const injected = midenWallet ?? miden;
  return injected === null || injected === undefined ? undefined : injected;
}

/**
 * Signers whose wallet shows a Guardian session grant itself (Bread with
 * `requestGuardianAuth`), so the app does not ask for it a second time.
 */
const showsSessionGrant = new WeakSet<object>();

export function rememberSignerShowsSessionGrant(signer: object): void {
  showsSessionGrant.add(signer);
}

export function signerShowsSessionGrant(signer: object): boolean {
  return showsSessionGrant.has(signer);
}

export interface BreadRequestCapabilities {
  auth: boolean;
  proposal: boolean;
}

/** Dedicated request capabilities captured when a Bread signer was constructed. */
const signerCapabilities = new WeakMap<object, BreadRequestCapabilities>();

export function rememberSignerCapabilities(target: object, capabilities: BreadRequestCapabilities): void {
  signerCapabilities.set(target, capabilities);
}

export function getSignerCapabilities(target: object | null | undefined): BreadRequestCapabilities | undefined {
  return target ? signerCapabilities.get(target) : undefined;
}

export function copySignerCapabilities(from: object | null | undefined, to: object | null | undefined): void {
  const caps = getSignerCapabilities(from);
  if (caps && to) signerCapabilities.set(to, caps);
}
