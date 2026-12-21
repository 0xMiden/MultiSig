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

/** The dedicated requests of `MidenWalletSigner`'s wallet context; each only when Bread offers it. */
export type BreadDedicatedRequests = Pick<WalletSigningContext, 'requestGuardianAuth' | 'requestProposalApproval'>;

type ProviderMethod = (request: unknown) => Promise<unknown>;

function method(provider: unknown, name: string): ProviderMethod | undefined {
  if (provider === null || (typeof provider !== 'object' && typeof provider !== 'function')) return undefined;
  const value: unknown = Reflect.get(provider, name);
  return typeof value === 'function' ? async (request) => Reflect.apply(value, provider, [request]) : undefined;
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
 * The dedicated requests `provider` offers, each detected on its own, in the
 * shape `MidenWalletSigner` takes. Empty for a missing provider or an older
 * Bread. A wallet error is passed through unchanged.
 */
export function breadDedicatedRequests(provider: unknown): BreadDedicatedRequests {
  const requests: BreadDedicatedRequests = {};
  const guardianAuth = method(provider, 'requestGuardianAuth');
  if (guardianAuth) {
    requests.requestGuardianAuth = async (request) => toCosignature(await guardianAuth(request));
  }
  const proposalApproval = method(provider, 'requestMultisigProposalApproval');
  if (proposalApproval) {
    requests.requestProposalApproval = async (request) => toCosignature(await proposalApproval(request));
  }
  return requests;
}

function offersARequest(provider: unknown): boolean {
  return method(provider, 'requestGuardianAuth') !== undefined
    || method(provider, 'requestMultisigProposalApproval') !== undefined;
}

function pageWindow(): { midenWallet?: unknown } | undefined {
  return typeof window === 'undefined' ? undefined : (window as { midenWallet?: unknown });
}

/**
 * Where the requests come from: the wallet adapter once it exposes them,
 * else Bread's injected `window.midenWallet`. Nothing during server rendering
 * or without Bread.
 */
export function breadRequestProvider(adapter: unknown, win: { midenWallet?: unknown } | undefined = pageWindow()): unknown {
  if (offersARequest(adapter)) return adapter;
  const injected = win?.midenWallet;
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
