'use client';

import { useState, useCallback, useEffect, useMemo } from 'react';
import { useAccount, useClient, useParaStatus } from '@getpara/react-sdk-lite';
import type ParaWeb from '@getpara/web-sdk';
import type { Wallet } from '@getpara/web-sdk';
import { resolveEvmWallets } from '@miden-sdk/para';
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

export interface OwnedParaSessionState {
  paraClient: ParaWeb | null;
  walletId: string | null;
  sourcePublicKey: string | null;
  session: ExternalWalletState;
  error: string | null;
}

const EMPTY_OWNED_STATE: OwnedParaSessionState = {
  paraClient: null,
  walletId: null,
  sourcePublicKey: null,
  session: DISCONNECTED_PARA_SESSION,
  error: null,
};

type EmbeddedWalletCandidate = Pick<Wallet, 'id'> & {
  type?: string;
  publicKey?: string;
  isExternal?: boolean;
  isExternalConnectionOnly?: boolean;
};

function isEmbeddedEvmWallet(wallet: EmbeddedWalletCandidate): boolean {
  return wallet.type === 'EVM' && !wallet.isExternal && !wallet.isExternalConnectionOnly;
}

export function filterEmbeddedEvmWallets(
  paraClient: ParaWeb,
  wallets: EmbeddedWalletCandidate[],
): Wallet[] {
  const embeddedOnly = wallets.filter(isEmbeddedEvmWallet);
  if (embeddedOnly.length === 0) return [];
  const embeddedIds = new Set(embeddedOnly.map((w) => w.id));
  return resolveEvmWallets(paraClient, embeddedOnly).filter(
    (w) => embeddedIds.has(w.id) && isEmbeddedEvmWallet(w),
  );
}

function decodeBase64Url(segment: string): string {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return atob(normalized + padding);
}

export async function getParaPublicKey(
  para: Pick<ParaWeb, 'issueJwt'>,
  wallet: Pick<Wallet, 'id' | 'publicKey'>,
): Promise<string> {
  if (wallet.publicKey) {
    return wallet.publicKey;
  }
  const { token } = await para.issueJwt();
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) {
    throw new Error('Got invalid jwt token');
  }
  const payload = JSON.parse(decodeBase64Url(parts[1])) as {
    data?: { connectedWallets?: unknown };
  };
  const wallets = payload?.data?.connectedWallets;
  if (!Array.isArray(wallets)) {
    throw new Error('Got invalid jwt token');
  }
  const match = wallets.find(
    (connected): connected is { id: string; publicKey?: string } =>
      typeof connected === 'object' && connected !== null && 'id' in connected && connected.id === wallet.id,
  );
  if (!match) {
    throw new Error('Wallet Not Found in jwt data');
  }
  if (!match.publicKey) {
    throw new Error('Wallet in jwt data has no public key');
  }
  return match.publicKey;
}

export async function runParaSessionDerivation(
  paraClient: ParaWeb,
  wallet: Pick<Wallet, 'id' | 'publicKey'>,
  isCancelled: () => boolean,
  onSession: (next: ExternalWalletState) => void,
  onError: (message: string | null) => void,
  derivePublicKey: typeof getParaPublicKey = getParaPublicKey,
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
    const message = err instanceof Error ? err.message : String(err);
    onError(message || 'Failed to derive Para wallet key');
  }
}

export function selectParaSessionSnapshot(
  stored: OwnedParaSessionState,
  paraClient: ParaWeb | null,
  evmWalletId: string | null,
  evmWalletPublicKey: string | null,
  statusError: Error | null,
  isReady: boolean,
  paraEnabled: boolean,
): {
  session: ExternalWalletState;
  walletId: string | null;
  error: string | null;
} {
  const owned = paraClient !== null && evmWalletId !== null
    && stored.paraClient === paraClient
    && stored.walletId === evmWalletId
    && stored.sourcePublicKey === evmWalletPublicKey;
  const session = owned ? stored.session : DISCONNECTED_PARA_SESSION;
  const walletId = owned && stored.session.connected ? stored.walletId : null;
  const derivationError = owned ? stored.error : null;
  // Setup errors (!isReady) are reported by ParaModalWrapper when the user opens Para.
  const runtimeStatusError = paraEnabled && isReady && statusError
    ? (statusError.message || 'Para connection failed')
    : null;
  return {
    session,
    walletId,
    error: derivationError || runtimeStatusError || null,
  };
}

export function useParaSession() {
  const [stored, setStored] = useState<OwnedParaSessionState>(EMPTY_OWNED_STATE);

  const paraClient = useClient() ?? null;
  const { isConnected, embedded } = useAccount();
  const { isReady, error: statusError } = useParaStatus();

  const evmWallets = useMemo(() => {
    if (!paraClient || !isConnected || !embedded.wallets?.length) return [];
    return filterEmbeddedEvmWallets(paraClient, embedded.wallets);
  }, [paraClient, isConnected, embedded.wallets]);

  const evmWallet = evmWallets[0] ?? null;
  const evmWalletId = evmWallet?.id ?? null;
  const evmWalletPublicKey = evmWallet?.publicKey ?? null;
  const hasParaAccount = paraClient !== null && evmWalletId !== null;

  useEffect(() => {
    if (!paraClient || !evmWalletId) {
      setStored(EMPTY_OWNED_STATE);
      return;
    }

    setStored({
      paraClient,
      walletId: evmWalletId,
      sourcePublicKey: evmWalletPublicKey,
      session: DISCONNECTED_PARA_SESSION,
      error: null,
    });

    const isSameOwner = (prev: OwnedParaSessionState) =>
      prev.paraClient === paraClient
      && prev.walletId === evmWalletId
      && prev.sourcePublicKey === evmWalletPublicKey;

    let cancelled = false;
    void runParaSessionDerivation(
      paraClient,
      { id: evmWalletId, publicKey: evmWalletPublicKey ?? undefined },
      () => cancelled,
      (nextSession) => {
        setStored((prev) => ({
          paraClient,
          walletId: evmWalletId,
          sourcePublicKey: evmWalletPublicKey,
          session: nextSession,
          error: isSameOwner(prev) ? prev.error : null,
        }));
      },
      (nextError) => {
        setStored((prev) => ({
          paraClient,
          walletId: evmWalletId,
          sourcePublicKey: evmWalletPublicKey,
          session: isSameOwner(prev) ? prev.session : DISCONNECTED_PARA_SESSION,
          error: nextError,
        }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [paraClient, evmWalletId, evmWalletPublicKey]);

  const snapshot = selectParaSessionSnapshot(
    stored,
    paraClient,
    evmWalletId,
    evmWalletPublicKey,
    statusError,
    isReady,
    PARA_ENABLED,
  );

  const getWalletId = useCallback((): string | null => snapshot.walletId, [snapshot.walletId]);

  return {
    session: snapshot.session,
    paraClient,
    hasParaAccount,
    error: snapshot.error,
    getWalletId,
  };
}
