'use client';

import { useState, useCallback, useEffect, useMemo } from 'react';
import { useAccount, useClient, useParaStatus } from '@getpara/react-sdk-lite';
import type ParaWeb from '@getpara/web-sdk';
import type { Wallet } from '@getpara/web-sdk';
import { getUncompressedPublicKeyFromWallet, resolveEvmWallets } from '@miden-sdk/para';
import { tryComputeEcdsaCommitmentHex, EcdsaFormat } from '@openzeppelin/miden-multisig-client';
import { PARA_ENABLED } from '@/config/psm';
import type { ExternalWalletState } from '@/wallets/types';

export const DISCONNECTED_PARA_SESSION: ExternalWalletState = {
  source: 'para',
  connected: false,
  publicKey: null,
  commitment: null,
  scheme: null,
};

export async function runParaSessionDerivation(
  paraClient: ParaWeb,
  wallet: Wallet,
  isCancelled: () => boolean,
  onSession: (next: ExternalWalletState) => void,
  onError: (message: string | null) => void,
  derivePublicKey: typeof getUncompressedPublicKeyFromWallet = getUncompressedPublicKeyFromWallet,
): Promise<void> {
  try {
    const uncompressedPk = await derivePublicKey(paraClient, wallet);
    const compressedPk = EcdsaFormat.compressPublicKey(uncompressedPk);
    const commitmentHex = tryComputeEcdsaCommitmentHex(compressedPk);
    if (!commitmentHex) {
      throw new Error('Failed to derive ECDSA commitment from public key');
    }
    if (isCancelled()) return;
    onError(null);
    onSession({
      source: 'para',
      connected: true,
      publicKey: uncompressedPk,
      commitment: commitmentHex,
      scheme: 'ecdsa',
    });
  } catch (err) {
    if (isCancelled()) return;
    onSession(DISCONNECTED_PARA_SESSION);
    onError(err instanceof Error ? err.message : String(err));
  }
}

export function useParaSession() {
  const [session, setSession] = useState<ExternalWalletState>(DISCONNECTED_PARA_SESSION);
  const [derivationError, setDerivationError] = useState<string | null>(null);

  const paraClient = useClient();
  const { isConnected, embedded } = useAccount();
  const { error: statusError } = useParaStatus();

  const evmWallets = useMemo(() => {
    if (!paraClient || !isConnected || !embedded.wallets?.length) return [];
    return resolveEvmWallets(paraClient, embedded.wallets);
  }, [paraClient, isConnected, embedded.wallets]);

  const evmWallet = evmWallets[0] ?? null;
  const evmWalletId = evmWallet?.id ?? null;

  useEffect(() => {
    if (!paraClient || !evmWallet || !evmWalletId) {
      setSession(DISCONNECTED_PARA_SESSION);
      setDerivationError(null);
      return;
    }

    let cancelled = false;
    void runParaSessionDerivation(
      paraClient,
      evmWallet,
      () => cancelled,
      setSession,
      setDerivationError,
    );
    return () => {
      cancelled = true;
    };
  }, [paraClient, evmWallet, evmWalletId]);

  const getWalletId = useCallback((): string | null => evmWalletId, [evmWalletId]);

  const error = derivationError ?? (PARA_ENABLED && statusError ? statusError.message : null);

  return {
    session,
    paraClient: paraClient ?? null,
    error,
    getWalletId,
  };
}
