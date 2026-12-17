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

/**
 * Genesis commitment of Miden mainnet, as the node's Status reports it. A
 * second layer only: `localKeysEnabled` already refuses a build labelled
 * mainnet. If mainnet is ever re-launched with a new genesis, this check stops
 * catching a mislabelled build until the value is updated.
 */
export const MAINNET_GENESIS = '0x059cbb0195177b6e39f64f489912ef503cd8d3dffdf1a38b31f3cb504d1ebcef';

/**
 * Whether local keys may be set up against the node this app reached. The
 * build's network label is a setting; the node's genesis is the fact. A
 * production build refuses local keys on mainnet and when the node could not
 * be asked (`genesis` null). Development builds are not restricted.
 */
export function localKeysAllowedOnNode({ nodeEnv, genesis }: { nodeEnv: string | undefined; genesis: string | null }): boolean {
  if (nodeEnv !== 'production') return true;
  return genesis !== null && genesis.toLowerCase() !== MAINNET_GENESIS;
}

type Exclusive = <T>(run: () => Promise<T>) => Promise<T>;

/** One holder at a time across this origin's tabs (Web Locks); runs directly where the API is missing. */
const acrossTabs: Exclusive = (run) =>
  typeof navigator !== 'undefined' && navigator.locks
    ? (navigator.locks.request('miden-multisig-signer-keys', run) as ReturnType<typeof run>)
    : run();

/**
 * The stored local signer, or a new one generated and saved. Held under a
 * cross-tab lock: two tabs starting together would otherwise both find no
 * key, each generate one, and the later save would replace the key the other
 * tab is already using.
 */
export function loadOrCreateSigner<T>({ load, create, save, lock = acrossTabs }: {
  load: () => Promise<T | null>;
  create: () => T;
  save: (signer: T) => Promise<void>;
  lock?: Exclusive;
}): Promise<T> {
  return lock(async () => {
    const stored = await load();
    if (stored) return stored;
    const created = create();
    await save(created);
    return created;
  });
}

/** localStorage key holding the local key scheme the user chose. */
export const LOCAL_KEY_SCHEME_KEY = 'localKeyScheme';

/**
 * Which of the two local keys signs until an account says otherwise: the one
 * the user chose, else ECDSA. A transaction of a Falcon multisig takes about
 * three times as long to prove in the browser (about 61 s against 19 s for a
 * 1-of-1 on a 12-core laptop, single-threaded), which is longer than a
 * transaction stays valid.
 */
export function initialLocalKeyScheme(saved: string | null | undefined): 'ecdsa' | 'falcon' {
  return saved === 'falcon' ? 'falcon' : 'ecdsa';
}
