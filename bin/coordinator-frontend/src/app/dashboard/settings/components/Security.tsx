import React from "react";
import { PARA_ENABLED } from "@/config/psm";
import { useMultisig } from "@/contexts/MultisigContext";
import { copyToClipboard } from "@/lib/helpers";
import { toast } from "sonner";

const Security = () => {
  const {
    walletSource,
    setWalletSource,
    activeCommitment,
    activeScheme,
    signer,
    paraSession,
    localKeysAvailable,
    midenWalletSession,
    connectingMidenWallet,
    connectMidenWallet,
    disconnectMidenWallet,
    openParaModal,
    guardianUrl,
    guardianStatus,
    accountOperationBusy,
  } = useMultisig();

  const handleCopy = (text: string) => {
    copyToClipboard(text, () => toast.success("Copied!"));
  };

  return (
    <div className="w-full h-full">
      <div className="space-y-6">
        {/* Wallet Source Section */}
        <div className="border border-gray-200 rounded-[10px] p-6">
          <h3 className="text-[16px] font-[500] mb-4">WALLET SOURCE</h3>
          <div className="flex gap-3 mb-4">
            {localKeysAvailable && (
              <button
                onClick={() => setWalletSource('local')}
                disabled={accountOperationBusy}
                className={`px-4 py-2 text-[12px] border rounded-sm disabled:opacity-50 ${
                  walletSource === 'local' ? 'bg-[#FF5500] text-white border-[#FF5500]' : 'border-gray-200 hover:border-[#FF5500]'
                }`}
              >
                LOCAL KEYS
              </button>
            )}
            {PARA_ENABLED && (
              <button
                onClick={() => {
                  if (paraSession.connected) setWalletSource('para');
                  else openParaModal();
                }}
                disabled={accountOperationBusy}
                className={`px-4 py-2 text-[12px] border rounded-sm disabled:opacity-50 ${
                  walletSource === 'para' ? 'bg-[#FF5500] text-white border-[#FF5500]' : 'border-gray-200 hover:border-[#FF5500]'
                }`}
              >
                PARA WALLET {paraSession.connected ? '(connected)' : ''}
              </button>
            )}
            {connectingMidenWallet ? (
              <button
                onClick={() => void disconnectMidenWallet()}
                className="px-4 py-2 text-[12px] border border-red-300 text-red-600 rounded-sm hover:bg-red-50"
              >
                CANCEL BREAD
              </button>
            ) : (
              <button
                onClick={() => {
                  if (midenWalletSession.connected) setWalletSource('miden-wallet');
                  else connectMidenWallet();
                }}
                disabled={accountOperationBusy}
                className={`px-4 py-2 text-[12px] border rounded-sm disabled:opacity-50 ${
                  walletSource === 'miden-wallet' ? 'bg-[#FF5500] text-white border-[#FF5500]' : 'border-gray-200 hover:border-[#FF5500]'
                }`}
              >
                BREAD {midenWalletSession.connected ? '(connected)' : ''}
              </button>
            )}
          </div>

          {/* Active Commitment */}
          <div className="bg-gray-50 p-3 rounded-sm">
            <div className="text-[10px] text-gray-500 uppercase mb-1">Active Commitment ({activeScheme})</div>
            <div
              className="text-[11px] cursor-pointer hover:bg-gray-100 p-1 rounded-sm break-all"
              onClick={() => activeCommitment && handleCopy(activeCommitment)}
              title="Click to copy"
            >
              {activeCommitment || "Not connected"}
            </div>
          </div>

          {/* Disconnect Bread */}
          {midenWalletSession.connected && walletSource === 'miden-wallet' && (
            <button
              onClick={() => void disconnectMidenWallet()}
              disabled={accountOperationBusy}
              className="mt-3 px-4 py-2 text-[12px] border border-red-300 text-red-600 rounded-sm hover:bg-red-50 disabled:opacity-50"
            >
              DISCONNECT BREAD
            </button>
          )}
        </div>

        {/* Local Signer Keys Section */}
        {localKeysAvailable && signer && (
          <div className="border border-gray-200 rounded-[10px] p-6">
            <h3 className="text-[16px] font-[500] mb-4">LOCAL SIGNER KEYS</h3>
            <div className="space-y-3">
              <div className="bg-gray-50 p-3 rounded-sm">
                <div className="text-[10px] text-gray-500 uppercase mb-1">Falcon Commitment</div>
                <div
                  className="text-[11px] cursor-pointer hover:bg-gray-100 p-1 rounded-sm break-all"
                  onClick={() => handleCopy(signer.falcon.commitment)}
                  title="Click to copy"
                >
                  {signer.falcon.commitment}
                </div>
              </div>
              <div className="bg-gray-50 p-3 rounded-sm">
                <div className="text-[10px] text-gray-500 uppercase mb-1">ECDSA Commitment</div>
                <div
                  className="text-[11px] cursor-pointer hover:bg-gray-100 p-1 rounded-sm break-all"
                  onClick={() => handleCopy(signer.ecdsa.commitment)}
                  title="Click to copy"
                >
                  {signer.ecdsa.commitment}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Guardian Connection */}
        <div className="border border-gray-200 rounded-lg p-6">
          <h3 className="text-[16px] font-[500] mb-4">GUARDIAN CONNECTION</h3>
          <div className="flex items-center gap-2 mb-2">
            <span className={`w-2 h-2 rounded-full ${
              guardianStatus === 'connected' ? 'bg-green-500' :
              guardianStatus === 'connecting' ? 'bg-yellow-500 animate-pulse' : 'bg-red-500'
            }`} />
            <span className="text-[12px]">{guardianStatus}</span>
          </div>
          <div className="text-[11px] text-gray-500 break-all">{guardianUrl}</div>
        </div>
      </div>
    </div>
  );
};

export default Security;
