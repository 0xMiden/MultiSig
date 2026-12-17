import type { MidenNetwork } from '@/lib/midenNetwork';

export interface LocalKeysInput {
  nodeEnv: string | undefined;
  /** NEXT_PUBLIC_LOCAL_KEYS_ENABLED as given. */
  flag: string | undefined;
  network: MidenNetwork;
}

/**
 * Whether "local keys" are offered: a signing key generated and kept in this
 * browser's IndexedDB, unencrypted. Development builds always offer them. A
 * production build offers them only when the deployment opts in, and never on
 * mainnet or on a custom network, which may be mainnet behind another URL.
 */
export function localKeysEnabled({ nodeEnv, flag, network }: LocalKeysInput): boolean {
  if (nodeEnv !== 'production') return true;
  if (flag?.trim().toLowerCase() !== 'true') return false;
  return network === 'testnet' || network === 'devnet' || network === 'local';
}

/** Para is offered only when the deployment has a Para API key. */
export function paraEnabled(apiKey: string): boolean {
  return apiKey.trim().length > 0;
}

/** The signers a user can choose besides the Miden Wallet, as a phrase: "Ledger", "Ledger or Para", "Ledger, Para or local keys". */
export function signerAlternatives({ para, localKeys }: { para: boolean; localKeys: boolean }): string {
  const names = ['Ledger', ...(para ? ['Para'] : []), ...(localKeys ? ['local keys'] : [])];
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}
