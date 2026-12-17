import type { MidenNetwork } from '@/lib/midenNetwork';

export interface NetworkBadgeInfo {
  label: string;
  /** Only mainnet holds funds of value; the badge is drawn solid for it. */
  realFunds: boolean;
  title: string;
}

const LABELS: Record<MidenNetwork, string> = {
  mainnet: 'MAINNET',
  testnet: 'TESTNET',
  devnet: 'DEVNET',
  local: 'LOCAL NODE',
  custom: 'CUSTOM NETWORK',
};

const NAMES: Record<MidenNetwork, string> = {
  mainnet: 'Miden mainnet',
  testnet: 'Miden testnet',
  devnet: 'Miden devnet',
  local: 'a local node',
  custom: 'a custom network',
};

/** What the header shows so a user always knows which network this deployment is on. */
export function networkBadge(network: MidenNetwork): NetworkBadgeInfo {
  const realFunds = network === 'mainnet';
  return {
    label: LABELS[network],
    realFunds,
    title: `This app is connected to ${NAMES[network]}. Funds ${realFunds ? 'are real' : 'have no value'}.`,
  };
}

const DISPLAY_NAMES: Record<MidenNetwork, string> = {
  mainnet: 'Miden Mainnet',
  testnet: 'Miden Testnet',
  devnet: 'Miden Devnet',
  local: 'Local node',
  custom: 'Custom network',
};

/** The network's name as shown in forms, such as the one that creates an account. */
export function networkName(network: MidenNetwork): string {
  return DISPLAY_NAMES[network];
}

/**
 * The fields of a create-account form saved in the browser that may be
 * restored. The network is left out: it is this deployment's, and a saved
 * form may carry an older label or the empty one a loaded account writes.
 */
export function restorableFormFields(saved: Record<string, unknown>): [string, unknown][] {
  return Object.entries(saved).filter(([key]) => key !== 'network');
}
