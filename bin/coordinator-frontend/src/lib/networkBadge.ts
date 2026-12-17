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
export interface NetworkBadgeFacts {
  /** NEXT_PUBLIC_MIDEN_NETWORK is missing or not a known network. */
  networkSettingInvalid?: boolean;
  /** The node this app reached reports mainnet's genesis. */
  nodeIsMainnet?: boolean;
  /** The node could not be asked which network it is, so the label is the build's setting only. */
  nodeUnconfirmed?: boolean;
}

export function networkBadge(network: MidenNetwork, { networkSettingInvalid = false, nodeIsMainnet = false, nodeUnconfirmed = false }: NetworkBadgeFacts = {}): NetworkBadgeInfo {
  // The label is a setting; the node is the fact. A build set up for another
  // network but connected to mainnet must never say its funds have no value.
  if (nodeIsMainnet && network !== 'mainnet') {
    return {
      label: LABELS.mainnet,
      realFunds: true,
      title: 'This app is connected to Miden mainnet, although this deployment is set up for another network. Funds are real.',
    };
  }
  // An invalid NEXT_PUBLIC_MIDEN_NETWORK falls back to "custom": name the
  // problem rather than a network.
  if (networkSettingInvalid) {
    return {
      label: 'NETWORK NOT CONFIGURED',
      realFunds: false,
      title: 'This deployment has no valid network setting. Do not send funds.',
    };
  }
  // A test-network label the node did not confirm is only the build's word for it.
  if (nodeUnconfirmed && network !== 'mainnet') {
    return {
      label: LABELS[network],
      realFunds: false,
      title: `This app is set up for ${NAMES[network]}, but the node could not confirm which network it is. Check before sending funds.`,
    };
  }
  const realFunds = network === 'mainnet';
  // A custom network may be mainnet behind another URL, so nothing is claimed about its funds.
  const funds = network === 'custom'
    ? 'Check which network it is before sending funds'
    : `Funds ${realFunds ? 'are real' : 'have no value'}`;
  return { label: LABELS[network], realFunds, title: `This app is connected to ${NAMES[network]}. ${funds}.` };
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
 * restored. The form no longer has a network field (the label comes from the
 * deployment's setting), but forms saved by earlier versions still carry one.
 */
export function restorableFormFields(saved: Record<string, unknown>): [string, unknown][] {
  return Object.entries(saved).filter(([key]) => key !== 'network');
}
