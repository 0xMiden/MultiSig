'use client';

import React, { useState, useEffect } from 'react';
import { Provider } from 'react-redux';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ParaProvider, ParaModal, Environment, useParaStatus } from '@getpara/react-sdk-lite';
import '@getpara/react-sdk-lite/styles.css';
import { Toaster, toast } from 'sonner';

import { store } from '../store';
import { MultisigProvider, useMultisig } from '../contexts/MultisigContext';
import { PARA_API_KEY, PARA_ENABLED, PARA_ENVIRONMENT } from '@/config/psm';
import { resolveParaModalState } from '@/lib/paraModalState';
import { LedgerPanel } from './LedgerPanel';
import { SessionGrantDialog } from './SessionGrantDialog';



const queryClient = new QueryClient();
// development is Para's local stack (localhost); the rest are hosted by Para.
const paraEnv = {
  development: Environment.DEV,
  sandbox: Environment.SANDBOX,
  beta: Environment.BETA,
  production: Environment.PROD,
}[PARA_ENVIRONMENT];

function LedgerPanelWrapper() {
  const { ledger, accountOperationBusy } = useMultisig();
  return <LedgerPanel ledger={ledger} busy={accountOperationBusy} />;
}

const MemoParaModal = React.memo(ParaModal);

export function ParaModalWrapper() {
  const { paraModalOpen, closeParaModal } = useMultisig();
  const { isReady, error } = useParaStatus();
  const modalState = resolveParaModalState({ paraModalOpen, isReady, error });
  const errorMessage = modalState.action === 'error' ? modalState.message : null;

  useEffect(() => {
    if (modalState.action === 'error' && errorMessage !== null) {
      toast.error(`Para is unavailable: ${errorMessage}`);
      closeParaModal();
    } else if (modalState.action === 'pending') {
      toast.info('Para is still initializing. Try again in a moment.');
      closeParaModal();
    }
  }, [modalState.action, errorMessage, closeParaModal]);

  // Keep ParaModal mounted once ready and toggle via isOpen so Para's close/reset
  // lifecycle runs (clearing AUTH_IFRAME and PreloadIFrame's animation loop).
  if (modalState.action !== 'render') return null;
  return <MemoParaModal isOpen={paraModalOpen} onClose={closeParaModal} />;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) {
    return null;
  }

  // Never block the app on waitForReady: an invalid or mismatched Para key
  // would otherwise render null and lock out Ledger, Miden Wallet, and local keys.
  // disableEmbeddedModal prevents mounting a second ParaModal alongside ParaModalWrapper.
  return (
    <QueryClientProvider client={queryClient}>
      <ParaProvider
        waitForReady={false}
        paraClientConfig={{ apiKey: PARA_ENABLED ? PARA_API_KEY.trim() : 'placeholder', env: paraEnv }}
        config={{ appName: 'Miden Multisig', disableEmbeddedModal: true }}
      >
        <Provider store={store}>
          <MultisigProvider>
            {children}
            <LedgerPanelWrapper />
            {PARA_ENABLED && <ParaModalWrapper />}
            <SessionGrantDialog />
            <Toaster position="bottom-right" />
          </MultisigProvider>
        </Provider>
      </ParaProvider>
    </QueryClientProvider>
  );
}
