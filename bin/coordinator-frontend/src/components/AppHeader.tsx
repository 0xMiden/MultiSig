'use client';

import { GUARDIAN_ENDPOINT, PARA_ENABLED } from '@/config/psm';
import { GuardianChoices } from '@/components/GuardianChoices';
import React, { useState, useEffect, useRef } from 'react';
import { useMultisig } from '@/contexts/MultisigContext';
import { copyToClipboard, truncateHex, toBech32Address } from '@/lib/helpers';
import { toast } from 'sonner';
import { applyGuardianConnectResult } from '@/lib/guardianUrl';
import { SignerChip } from '@/components/SignerChip';
import { NetworkBadge } from '@/components/NetworkBadge';

export function AppHeader() {
  const {
    signer,
    generatingSigner,
    localKeysAvailable,
    activeScheme,
    multisig,
    walletSource,
    setWalletSource,
    setLocalKeyScheme,
    paraSession,
    midenWalletSession,
    connectingMidenWallet,
    connectMidenWallet,
    disconnectMidenWallet,
    openParaModal,
    ledger,
    accountOperationBusy,
    guardianStatus,
    guardianUrl,
    connectToGuardian,
  } = useMultisig();

  const [guardianPopoverOpen, setGuardianPopoverOpen] = useState(false);
  const [walletPopoverOpen, setWalletPopoverOpen] = useState(false);
  const [keysPopoverOpen, setKeysPopoverOpen] = useState(false);
  const [urlInput, setUrlInput] = useState(guardianUrl);
  const [guardianError, setGuardianError] = useState<string | null>(null);

  const guardianRef = useRef<HTMLDivElement>(null);
  const walletRef = useRef<HTMLDivElement>(null);
  const keysRef = useRef<HTMLDivElement>(null);

  useEffect(() => { setUrlInput(guardianUrl); }, [guardianUrl]);

  // Close popovers on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (guardianRef.current && !guardianRef.current.contains(e.target as Node)) setGuardianPopoverOpen(false);
      if (walletRef.current && !walletRef.current.contains(e.target as Node)) setWalletPopoverOpen(false);
      if (keysRef.current && !keysRef.current.contains(e.target as Node)) setKeysPopoverOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const handleGuardianSave = async () => {
    setGuardianError(null);
    // The URL is committed by connectToGuardian only once it is actually in use.
    const result = await connectToGuardian(urlInput.trim());
    applyGuardianConnectResult(result, {
      onSuccess: () => toast.success('Connected to Guardian'),
      onWarning: (warning) => toast.warning(warning),
      onError: (error) => setGuardianError(error),
      onClose: () => setGuardianPopoverOpen(false),
    });
  };

  const handleCopy = (text: string, label: string) => {
    copyToClipboard(text, () => toast.success(`${label} copied`));
  };

  return (
    <header className="flex items-center justify-between py-3 px-6 border-b border-[#00000019] bg-white font-dmmono">
      <div className="flex items-center gap-3">
        <div className="text-[14px] font-[500] uppercase">Miden Multisig</div>
        <NetworkBadge />
      </div>

      <div className="flex items-center gap-2">
        {/* Wallet Source Selector */}
        <div className="relative" ref={walletRef}>
          <button
            onClick={() => setWalletPopoverOpen(!walletPopoverOpen)}
            className={`px-3 py-1 border rounded-sm text-[11px] font-[500] uppercase transition-colors ${
              (paraSession.connected || midenWalletSession.connected || !!ledger.signer)
                ? 'border-[#FF5500] text-[#FF5500] hover:bg-[#FF5500]/5'
                : 'border-[#00000033] hover:border-[#FF5500]'
            }`}
          >
            {walletSource === 'local' && !paraSession.connected && !midenWalletSession.connected && 'LOCAL KEYS'}
            {walletSource === 'local' && paraSession.connected && 'LOCAL (PARA AVAIL)'}
            {walletSource === 'para' && (paraSession.connected ? 'PARA' : 'PARA · NOT CONNECTED')}
            {walletSource === 'miden-wallet' && (midenWalletSession.connected ? 'BREAD' : 'BREAD · NOT CONNECTED')}
            {walletSource === 'ledger' && (ledger.signer ? 'LEDGER ●' : 'LEDGER DISCONNECTED')}
            {(walletSource === 'para' && paraSession.connected) || (walletSource === 'miden-wallet' && midenWalletSession.connected) ? ' ●' : ''}
          </button>
          {walletPopoverOpen && (
            <div className="absolute right-0 top-full mt-1 w-[280px] bg-white border border-[#00000019] shadow-lg rounded-sm p-3 z-50">
              <div className="text-[12px] font-[500] mb-2">WALLET SOURCE</div>
              <div className="flex flex-col gap-1.5">
                <button type="button"
                  disabled={accountOperationBusy}
                  onClick={() => { ledger.show(); setWalletPopoverOpen(false); }}
                  className={`w-full text-left px-3 py-2 text-[11px] rounded-sm border disabled:opacity-50 ${walletSource === 'ledger' ? 'bg-[#FF5500] text-white border-[#FF5500]' : 'border-[#00000019] hover:border-[#FF5500]'}`}>
                  {ledger.signer ? 'CHANGE LEDGER ADDRESS' : 'CONNECT LEDGER (USB)'}
                </button>
                {ledger.selected && ledger.signer && <div className="px-3 text-[10px] break-all">
                  <div title={ledger.selected.path}>{ledger.selected.address}</div>
                  <button type="button" className="mt-1 text-gray-600 underline" onClick={() => handleCopy(ledger.signer!.commitment, 'Public key commitment')}>Copy public key commitment</button>
                  {walletSource !== 'ledger' && <button type="button" disabled={accountOperationBusy} onClick={() => { setWalletSource('ledger'); setWalletPopoverOpen(false); }} className="mt-1 ml-3 text-[#FF5500] underline disabled:opacity-50">Use Ledger</button>}
                  <button type="button" disabled={accountOperationBusy} onClick={ledger.disconnect} className="ml-3 text-red-600 underline disabled:opacity-50">Disconnect</button>
                </div>}
                {ledger.error && !ledger.open && <p role="alert" className="text-[10px] text-red-700">{ledger.error}</p>}
                {localKeysAvailable && (
                  <button
                    onClick={() => { setWalletSource('local'); setWalletPopoverOpen(false); }}
                    disabled={accountOperationBusy}
                    className={`w-full text-left px-3 py-2 text-[11px] rounded-sm border disabled:opacity-50 ${
                      walletSource === 'local' ? 'bg-[#FF5500] text-white border-[#FF5500]' : 'border-[#00000019] hover:border-[#FF5500]'
                    }`}
                  >
                    LOCAL KEYS
                  </button>
                )}

                {!PARA_ENABLED ? null : paraSession.connected ? (
                  <button
                    onClick={() => { setWalletSource('para'); setWalletPopoverOpen(false); }}
                    disabled={accountOperationBusy}
                    className={`w-full text-left px-3 py-2 text-[11px] rounded-sm border disabled:opacity-50 ${
                      walletSource === 'para' ? 'bg-[#FF5500] text-white border-[#FF5500]' : 'border-[#00000019] hover:border-[#FF5500]'
                    }`}
                  >
                    PARA WALLET (connected)
                  </button>
                ) : (
                  <button
                    onClick={() => { openParaModal(); setWalletPopoverOpen(false); }}
                    disabled={accountOperationBusy}
                    className="w-full text-left px-3 py-2 text-[11px] rounded-sm border border-[#00000019] hover:border-[#FF5500] disabled:opacity-50"
                  >
                    CONNECT PARA WALLET
                  </button>
                )}
                {PARA_ENABLED && paraSession.connected && paraSession.commitment && (
                  <div
                    className="text-[10px] text-gray-500 px-3 cursor-pointer hover:text-black break-all"
                    onClick={() => handleCopy(paraSession.commitment!, 'Para commitment')}
                  >
                    {truncateHex(paraSession.commitment, 10, 6)}
                  </div>
                )}

                {connectingMidenWallet ? (
                  <button
                    onClick={() => void disconnectMidenWallet()}
                    className="w-full text-left px-3 py-2 text-[11px] rounded-sm border border-red-300 text-red-600 hover:bg-red-50"
                  >
                    CANCEL BREAD
                  </button>
                ) : midenWalletSession.connected ? (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => { setWalletSource('miden-wallet'); setWalletPopoverOpen(false); }}
                      disabled={accountOperationBusy}
                      className={`flex-1 text-left px-3 py-2 text-[11px] rounded-sm border disabled:opacity-50 ${
                        walletSource === 'miden-wallet' ? 'bg-[#FF5500] text-white border-[#FF5500]' : 'border-[#00000019] hover:border-[#FF5500]'
                      }`}
                    >
                      BREAD (connected)
                    </button>
                    <button
                      onClick={() => void disconnectMidenWallet()}
                      disabled={accountOperationBusy}
                      className="px-2 py-2 text-[10px] text-red-500 hover:text-red-700 disabled:opacity-50"
                    >
                      X
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => { connectMidenWallet(); setWalletPopoverOpen(false); }}
                    disabled={accountOperationBusy}
                    className="w-full text-left px-3 py-2 text-[11px] rounded-sm border border-[#00000019] hover:border-[#FF5500] disabled:opacity-50"
                  >
                    CONNECT BREAD
                  </button>
                )}
                {midenWalletSession.connected && midenWalletSession.commitment && (
                  <div
                    className="text-[10px] text-gray-500 px-3 cursor-pointer hover:text-black break-all"
                    onClick={() => handleCopy(midenWalletSession.commitment!, 'Wallet commitment')}
                  >
                    {truncateHex(midenWalletSession.commitment, 10, 6)}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Signer Keys */}
        {generatingSigner ? (
          <span className="text-[11px] text-gray-400">Generating keys...</span>
        ) : signer ? (
          <div className="relative" ref={keysRef}>
            <button
              onClick={() => setKeysPopoverOpen(!keysPopoverOpen)}
              className="px-3 py-1 border border-[#00000033] rounded-sm text-[11px] font-[500] uppercase hover:border-[#FF5500] transition-colors"
            >
              KEYS ({activeScheme})
            </button>
            {keysPopoverOpen && (
              <div className="absolute right-0 top-full mt-1 w-[300px] bg-white border border-[#00000019] shadow-lg rounded-sm p-3 z-50">
                <div className="text-[12px] font-[500] mb-2">LOCAL SIGNER KEYS</div>
                <div className="flex flex-col gap-2">
                  {multisig?.accountId && (
                    <div>
                      <div className="text-[9px] text-gray-400 mb-0.5">Account ID</div>
                      <div
                        className="text-[10px] bg-gray-50 px-2 py-1.5 rounded-sm cursor-pointer hover:bg-gray-100 break-all"
                        onClick={() => handleCopy(multisig.accountId, 'Account ID')}
                        title="Click to copy hex account ID"
                      >
                        {truncateHex(multisig.accountId, 12, 8)}
                      </div>
                      {toBech32Address(multisig.accountId) && (
                        <>
                          <div className="text-[9px] text-gray-400 mb-0.5 mt-1.5">Address</div>
                          <div
                            className="text-[10px] bg-gray-50 px-2 py-1.5 rounded-sm cursor-pointer hover:bg-gray-100 break-all"
                            onClick={() => handleCopy(toBech32Address(multisig.accountId)!, 'Address')}
                            title="Click to copy address"
                          >
                            {toBech32Address(multisig.accountId)}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <button
                        type="button"
                        onClick={() => setLocalKeyScheme('falcon')}
                        disabled={walletSource !== 'local' || activeScheme === 'falcon' || accountOperationBusy}
                        title={activeScheme === 'falcon' ? undefined : 'Sign with this key'}
                        className={`px-2 py-0.5 text-[10px] rounded-sm ${
                          activeScheme === 'falcon' && walletSource === 'local' ? 'bg-[#FF5500] text-white' : 'bg-gray-100 text-gray-600 enabled:hover:bg-gray-200'
                        }`}
                      >
                        FALCON
                      </button>
                      {activeScheme === 'falcon' && walletSource === 'local' && (
                        <span className="text-[10px] text-gray-400">active</span>
                      )}
                    </div>
                    <div
                      className="text-[10px] bg-gray-50 px-2 py-1.5 rounded-sm cursor-pointer hover:bg-gray-100 break-all"
                      onClick={() => handleCopy(signer.falcon.commitment, 'Falcon commitment')}
                      title="Click to copy"
                    >
                      {truncateHex(signer.falcon.commitment, 12, 8)}
                    </div>
                  </div>
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <button
                        type="button"
                        onClick={() => setLocalKeyScheme('ecdsa')}
                        disabled={walletSource !== 'local' || activeScheme === 'ecdsa' || accountOperationBusy}
                        title={activeScheme === 'ecdsa' ? undefined : 'Sign with this key'}
                        className={`px-2 py-0.5 text-[10px] rounded-sm ${
                          activeScheme === 'ecdsa' && walletSource === 'local' ? 'bg-[#FF5500] text-white' : 'bg-gray-100 text-gray-600 enabled:hover:bg-gray-200'
                        }`}
                      >
                        ECDSA
                      </button>
                      {activeScheme === 'ecdsa' && walletSource === 'local' && (
                        <span className="text-[10px] text-gray-400">active</span>
                      )}
                    </div>
                    <div
                      className="text-[10px] bg-gray-50 px-2 py-1.5 rounded-sm cursor-pointer hover:bg-gray-100 break-all"
                      onClick={() => handleCopy(signer.ecdsa.commitment, 'ECDSA commitment')}
                      title="Click to copy"
                    >
                      {truncateHex(signer.ecdsa.commitment, 12, 8)}
                    </div>
                  </div>
                  <div className="text-[9px] text-gray-400">Click to copy</div>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {/* Guardian Status */}
        <div className="relative" ref={guardianRef}>
          <button
            onClick={() => setGuardianPopoverOpen(!guardianPopoverOpen)}
            className={`px-3 py-1 rounded-sm text-[11px] font-[500] uppercase transition-colors ${
              guardianStatus === 'connected'
                ? 'bg-green-600 text-white hover:bg-green-700'
                : guardianStatus === 'connecting'
                  ? 'bg-yellow-500 text-white hover:bg-yellow-600'
                  : 'bg-red-500 text-white hover:bg-red-600'
            }`}
          >
            GUARDIAN {guardianStatus === 'connected' ? '●' : guardianStatus === 'connecting' ? '◐' : '○'}
          </button>
          {guardianPopoverOpen && (
            <div className="absolute right-0 top-full mt-1 w-[320px] bg-white border border-[#00000019] shadow-lg rounded-sm p-3 z-50">
              <div className="text-[12px] font-[500] mb-1">GUARDIAN CONFIGURATION</div>
              <div className="text-[10px] text-gray-500 mb-3">
                {guardianStatus === 'connected' ? 'Connected to Guardian server' :
                 guardianStatus === 'connecting' ? 'Connecting...' : 'Failed to connect'}
              </div>
              <div className="mb-2">
                <label className="text-[10px] text-gray-500 uppercase mb-1 block">Endpoint URL</label>
                <input
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder={GUARDIAN_ENDPOINT || "https://guardian.example.com"}
                  className="w-full px-2 py-1.5 border border-[#00000019] rounded-sm text-[11px] focus:outline-hidden focus:border-[#FF5500]"
                />
              </div>
              <GuardianChoices current={urlInput} onPick={setUrlInput} />
              {guardianError && <p role="alert" className="text-[10px] text-red-700 mb-2 wrap-break-word">{guardianError}</p>}
              <button
                onClick={() => void handleGuardianSave()}
                disabled={accountOperationBusy}
                className="px-3 py-1.5 bg-[#FF5500] text-white text-[11px] rounded-sm hover:bg-[#E04A00] transition-colors disabled:opacity-50"
              >
                SAVE & RECONNECT
              </button>
            </div>
          )}
        </div>

        {/* Who am I: the connected signer's public key commitment, one click to copy. */}
        <SignerChip />
      </div>
    </header>
  );
}
