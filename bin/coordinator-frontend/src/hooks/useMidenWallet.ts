'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import type { MessageSignerWalletAdapter } from '@miden-sdk/miden-wallet-adapter-base';
import { PrivateDataPermission } from '@miden-sdk/miden-wallet-adapter-base';
import { PublicKeyFormat } from '@openzeppelin/miden-multisig-client';
import type { ExternalWalletState } from '@/wallets/types';
import { MIDEN_NETWORK } from '@/config/psm';
import { walletConnectErrorMessage, walletNetworkFor } from '@/lib/midenWalletNetwork';

export function useMidenWallet(adapter: MessageSignerWalletAdapter | null) {
  const [session, setSession] = useState<ExternalWalletState>({
    source: 'miden-wallet',
    connected: false,
    publicKey: null,
    commitment: null,
    scheme: null,
    address: null,
  });
  const [connectError, setConnectError] = useState<string | null>(null);
  const connectingRef = useRef(false);
  const adapterGenRef = useRef(0);
  const connectAttemptRef = useRef(0);

  useEffect(() => {
    const adapterGen = ++adapterGenRef.current;
    setConnectError(null);
    if (!adapter) {
      setSession({
        source: 'miden-wallet',
        connected: false,
        publicKey: null,
        commitment: null,
        scheme: null,
        address: null,
      });
      return;
    }

    const handleConnect = (address: string) => {
      if (adapterGenRef.current !== adapterGen) return;
      const pk = adapter.publicKey;
      if (!pk) {
        setConnectError('Bread connected but did not provide a public key');
        return;
      }
      const { publicKeyHex, commitment } = PublicKeyFormat.parse(pk);
      // Bread keys are ECDSA; the length-based heuristic in PublicKeyFormat.parse
      // mislabels 32-byte keys as falcon, so force the scheme it actually uses.
      const scheme = 'ecdsa' as const;
      if (!commitment) {
        setConnectError(`Failed to derive commitment from ${scheme} public key (len=${pk.length})`);
        return;
      }
      // For a 32-byte key, PublicKeyFormat.parse takes its Falcon-commitment
      // branch and returns publicKeyHex === commitment, not a real secp256k1
      // point — passing that to MidenWalletSigner as an explicit key fails its
      // curve-point validation. Only trust publicKeyHex when the raw key is
      // actually EC-point-shaped; otherwise leave it null so the signer instead
      // recovers the real key from a produced signature.
      const isValidEcdsaPointLength = pk.length === 33 || pk.length === 65;
      setConnectError(null);
      setSession({
        source: 'miden-wallet',
        connected: true,
        publicKey: isValidEcdsaPointLength ? publicKeyHex : null,
        commitment,
        scheme,
        // Bread's current account, as a bech32 address. Direct admin actions are sent from it.
        address: adapter.address ?? address ?? null,
      });
    };

    const handleDisconnect = () => {
      if (adapterGenRef.current !== adapterGen) return;
      setConnectError(null);
      setSession((prev) => ({
        ...prev,
        connected: false,
        publicKey: null,
        commitment: null,
        scheme: null,
        address: null,
      }));
    };

    const handleError = (err: unknown) => {
      if (adapterGenRef.current !== adapterGen) return;
      setConnectError(walletConnectErrorMessage(err, MIDEN_NETWORK));
    };

    adapter.on('connect', handleConnect);
    adapter.on('disconnect', handleDisconnect);
    adapter.on('error', handleError);

    if (adapter.connected && adapter.address) {
      handleConnect(adapter.address);
    } else {
      setSession({
        source: 'miden-wallet',
        connected: false,
        publicKey: null,
        commitment: null,
        scheme: null,
        address: null,
      });
    }

    return () => {
      adapter.off('connect', handleConnect);
      adapter.off('disconnect', handleDisconnect);
      adapter.off('error', handleError);
    };
  }, [adapter]);

  const connect = useCallback(async () => {
    if (!adapter || connectingRef.current) return;
    const attempt = ++connectAttemptRef.current;
    const adapterGen = adapterGenRef.current;
    connectingRef.current = true;
    try {
      await adapter.connect(PrivateDataPermission.UponRequest, walletNetworkFor(MIDEN_NETWORK));
    } finally {
      if (connectAttemptRef.current === attempt && adapterGenRef.current === adapterGen) connectingRef.current = false;
    }
  }, [adapter]);

  const disconnect = useCallback(async () => {
    if (!adapter) return;
    adapterGenRef.current += 1;
    connectAttemptRef.current += 1;
    connectingRef.current = false;
    setConnectError(null);
    setSession({
      source: 'miden-wallet',
      connected: false,
      publicKey: null,
      commitment: null,
      scheme: null,
      address: null,
    });
    await adapter.disconnect();
  }, [adapter]);

  const signBytes = useCallback(
    async (data: Uint8Array, kind: 'word' | 'signingInputs'): Promise<Uint8Array> => {
      if (!adapter) throw new Error('Bread not connected');
      return adapter.signBytes(data, kind);
    },
    [adapter],
  );

  return { session, connect, disconnect, signBytes, connectError };
}
