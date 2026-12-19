"use client";

import React, { useEffect, useState } from "react";
import { msUntilUnlockable } from "@/lib/pendingCandidate";
import { ledgerNotice } from "@/lib/ledgerNotice";
import { fundsOnRegistration } from "@/lib/midenNetwork";
import { MIDEN_NETWORK } from "@/config/psm";
import { createSubmitGuard } from "@/lib/proposalActions";
import type { AccountLock, MultisigContextValue } from "@/contexts/MultisigContext";
import { useMultisig } from "@/contexts/MultisigContext";

/**
 * Surfaces MultisigContext load/sync failures on the dashboard.
 *
 * Previously `error` was only rendered on the login page, so a failed
 * auto-load left the dashboard showing an account with "0 of 0" signers and
 * no explanation at all. The second case below catches exactly that state:
 * an account is loaded, but `detectedConfig` — the sole source of signers,
 * threshold and balances — never arrived.
 */
const AccountStatusBanner = () => {
  const {
    error,
    pendingCandidateWarning,
    lockedCandidate,
    releasingCandidate,
    unlockAccount,
    executingProposal,
    accountFunding,
    multisig,
    detectedConfig,
    loadingAccount,
    registeringOnGuardian,
    guardianRegistrationRequired,
    syncingState,
    handleSync,
    retryGuardianRegistration,
    retryAccountFunding,
    registerWithInvitationCode,
    walletSource,
    ledger,
    handleLoad,
    undeliveredNotes,
    retryPrivateDeliveries,
    privateNoteGuard,
    accountOperationBusy,
  } = useMultisig();

  // Node registration and the funding wait run in the background and do not
  // conflict with anything else, so they never disable unrelated Retry/Unlock buttons.
  const busy = accountOperationBusy || loadingAccount || registeringOnGuardian || syncingState || releasingCandidate || Boolean(executingProposal);
  const funds = fundsOnRegistration(MIDEN_NETWORK);
  const configMissing = Boolean(multisig) && !detectedConfig && !busy;
  // Auto-load skips Ledger and an unplug unloads the account, so a Ledger user
  // can land here with nothing loaded: offer the way back from the dashboard.
  const ledgerNeeded = walletSource === "ledger" && Boolean(ledger) && (!ledger.signer || !multisig || Boolean(ledger.error));

  // An executed private send whose note has not reached the recipient yet:
  // the funds are committed, so delivery must not be forgotten.
  const undelivered = undeliveredNotes ?? [];
  // No operation runs until earlier private notes have reached their recipients.
  const notesBlocked = privateNoteGuard?.phase === "blocked";
  // The check could not run: nothing is known to be undelivered, but the
  // account waits until it can confirm that.
  const notesUnverified = privateNoteGuard?.phase === "unverified";
  const notesChecking = privateNoteGuard?.phase === "checking";

  if (!error && !pendingCandidateWarning && !lockedCandidate && !configMissing && !ledgerNeeded && undelivered.length === 0 && !notesBlocked && !notesUnverified && !notesChecking && accountFunding.phase === "idle") return null;

  const retry = () => {
    const operation = guardianRegistrationRequired ? retryGuardianRegistration : handleSync;
    operation().catch(() => {
      /* handleSync already reports failures through `error` */
    });
  };

  return (
    <div className="w-full flex flex-col gap-2 mb-4">
      {notesChecking && (
        <div role="status" className="w-full rounded-[8px] border border-amber-200 bg-amber-50 px-3 py-2.5">
          <span className="text-[12px] font-[500] text-amber-800">
            Checking that earlier private notes reached their recipients…
          </span>
        </div>
      )}

      {notesUnverified && undelivered.length === 0 && (
        <div role="alert" className="w-full rounded-[8px] border border-amber-200 bg-amber-50 px-3 py-2.5 flex flex-row items-start justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px] font-[600] text-amber-800">
              Account paused: earlier private notes could not be checked
            </span>
            <span className="text-[12px] text-amber-700 wrap-break-word">
              {privateNoteGuard.error} Operations wait until the app can confirm that every private note from the last transaction reached its recipient.
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void retryPrivateDeliveries()}
            className="min-h-8 shrink-0 rounded-[6px] bg-amber-600 px-3 text-[12px] font-[500] text-white hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Check again
          </button>
        </div>
      )}

      {(undelivered.length > 0 || notesBlocked) && (
        <div role="alert" className="w-full rounded-[8px] border border-amber-200 bg-amber-50 px-3 py-2.5 flex flex-row items-start justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px] font-[600] text-amber-800">
              {notesBlocked ? "Account locked until a private note reaches its recipient" : "Private note not delivered yet"}
            </span>
            {notesBlocked && undelivered.length === 0 && (
              <span className="text-[12px] text-amber-700 wrap-break-word">
                {privateNoteGuard.error} No operation is allowed until it is delivered, so the recipient&apos;s funds cannot be lost.
              </span>
            )}
            {undelivered.map((note) => (
              <span key={note.proposalId} className="text-[12px] text-amber-700 wrap-break-word">
                Transfer to {note.recipientId.slice(0, 10)}…: {note.error} The recipient cannot use the funds until it is delivered.
              </span>
            ))}
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void retryPrivateDeliveries()}
            className="min-h-8 shrink-0 rounded-[6px] bg-amber-600 px-3 text-[12px] font-[500] text-white hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Retry delivery
          </button>
        </div>
      )}

      {ledgerNeeded && (
        <LedgerNotice ledger={ledger} accountLoaded={Boolean(multisig)} loading={loadingAccount} disabled={busy} onLoad={handleLoad} />
      )}

      {accountFunding.phase !== "idle" && (
        <div
          role={accountFunding.phase === "error" ? "alert" : "status"}
          className="w-full rounded-[8px] border border-[#FF550033] bg-[#FF55000A] px-3 py-2.5 flex flex-row items-start justify-between gap-3"
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px] font-[600] text-[#C2410C]">
              {accountFunding.phase === "registering" && "Registering account on the network"}
              {accountFunding.phase === "waiting-for-note" && "Waiting for funding"}
              {accountFunding.phase === "funding-available" && "Funding note ready"}
              {accountFunding.phase === "error" && (funds ? "Account funding needs attention" : "Node registration needs attention")}
            </span>
            <span className="text-[12px] font-[400] text-[#9A3412] wrap-break-word">
              {accountFunding.phase === "registering" && (funds ? "The node is registering this account and preparing its initial funding note." : "The node is registering this account.")}
              {accountFunding.phase === "waiting-for-note" && "The account is registered. Its funding note can take a few minutes to arrive; it will appear in Receive Funds."}
              {accountFunding.phase === "funding-available" && "Open Receive Funds, create a proposal for this note, then collect signatures to deploy and fund the account."}
              {accountFunding.phase === "error" && accountFunding.message}
            </span>
          </div>
          {accountFunding.phase === "error" && accountFunding.needsInvitationCode && (
            <InvitationCodeForm busy={busy} onRegister={registerWithInvitationCode} />
          )}
          {accountFunding.phase === "error" && !accountFunding.needsInvitationCode && (
            <button
              type="button"
              onClick={() => void retryAccountFunding()}
              disabled={busy}
              className="min-h-8 shrink-0 text-[12px] font-[500] text-[#9A3412] underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF5500] disabled:opacity-50"
            >
              {funds ? "Retry funding" : "Retry registration"}
            </button>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="w-full rounded-[8px] border border-red-200 bg-red-50 px-3 py-2.5 flex flex-row items-start justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px] font-[600] text-red-700">
              Account error
            </span>
            <span className="text-[12px] font-[400] text-red-600 wrap-break-word">
              {error}
            </span>
          </div>
          <button
            onClick={retry}
            disabled={busy}
            className="min-h-8 shrink-0 text-[12px] font-[500] text-red-700 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 disabled:opacity-50"
          >
            {busy ? "Retrying…" : guardianRegistrationRequired ? "Retry Guardian registration" : "Retry"}
          </button>
        </div>
      )}

      {configMissing && (
        <div role="status" className="w-full rounded-[8px] border border-[#FF550033] bg-[#FF55000A] px-3 py-2.5 flex flex-row items-start justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px] font-[600] text-[#FF5500]">
              Account details unavailable
            </span>
            <span className="text-[12px] font-[400] text-[#FF5500]">
              The account loaded, but its signers, threshold and balances
              could not be read.{" "}
              {error || pendingCandidateWarning
                ? "The reason is shown above."
                : "Retry to read them again."}
            </span>
          </div>
          <button
            onClick={retry}
            disabled={busy}
            className="min-h-8 shrink-0 text-[12px] font-[500] text-[#FF5500] underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF5500] disabled:opacity-50"
          >
            {busy ? "Retrying…" : guardianRegistrationRequired ? "Retry Guardian registration" : "Retry"}
          </button>
        </div>
      )}

      {lockedCandidate ? (
        <LockNotice
          lock={lockedCandidate}
          message={pendingCandidateWarning}
          busy={busy}
          releasing={releasingCandidate}
          onUnlock={() => void unlockAccount()}
        />
      ) : pendingCandidateWarning && (
        <div role="status" className="w-full rounded-[8px] border border-amber-200 bg-amber-50 px-3 py-2.5">
          <span className="text-[12px] font-[400] text-amber-700">{pendingCandidateWarning}</span>
        </div>
      )}
    </div>
  );
};

/**
 * Ledger connection state on the dashboard: the last Ledger error, and the
 * next step (connect the device, or load the account with it).
 */
/** The node-registration invitation code, when this tab does not know it (see AccountFundingState). */
function InvitationCodeForm({ busy, onRegister }: { busy: boolean; onRegister: (code: string) => Promise<void> }) {
  const [code, setCode] = useState("");
  const [registering, setRegistering] = useState(false);
  const [registerGuard] = useState(() => createSubmitGuard());
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    await registerGuard.run(async () => {
      setRegistering(true);
      try {
        await onRegister(code);
      } finally {
        setRegistering(false);
      }
    });
  };
  return (
    <form onSubmit={(event) => void submit(event)} className="flex shrink-0 flex-row items-center gap-2">
      <input
        value={code}
        onChange={(event) => setCode(event.target.value)}
        placeholder="Invitation code"
        aria-label="Invitation code"
        autoComplete="off"
        className="min-h-8 w-36 rounded-[6px] border border-[#FF550033] bg-white px-2 text-[12px] text-[#9A3412] focus-visible:outline-2 focus-visible:outline-[#FF5500]"
      />
      <button
        type="submit"
        disabled={busy || registering || !code.trim()}
        className="min-h-8 rounded-[6px] bg-[#C2410C] px-3 text-[12px] font-[500] text-white disabled:opacity-50"
      >
        {registering ? "Registering…" : "Register"}
      </button>
    </form>
  );
}

function LedgerNotice({ ledger, accountLoaded, loading, disabled = false, onLoad }: {
  ledger: MultisigContextValue["ledger"];
  accountLoaded: boolean;
  loading: boolean;
  disabled?: boolean;
  onLoad: MultisigContextValue["handleLoad"];
}) {
  const [savedId] = useState(() => {
    try { return localStorage.getItem("currentWalletId"); } catch { return null; }
  });
  if (ledger.open) return null;

  const notice = ledgerNotice({
    connected: Boolean(ledger.signer),
    accountLoaded,
    savedId,
    address: ledger.selected?.address ?? null,
    error: ledger.error,
  });
  const run = {
    connect: ledger.show,
    options: ledger.show,
    load: () => { if (savedId) onLoad(savedId, "ecdsa").catch(() => { /* reported through `error` */ }); },
  };
  const action = notice.action === "choose" ? null : notice.action;
  const label = action === "load" && loading ? "Loading…" : notice.label;
  const title = notice.title;
  const text = notice.text;

  return (
    <div role={ledger.error ? "alert" : "status"} className="w-full rounded-[8px] border border-[#FF550033] bg-[#FF55000A] px-3 py-2.5 flex flex-row items-center justify-between gap-3">
      <div className="flex flex-col gap-0.5">
        <span className="text-[12px] font-[600] text-[#C2410C]">{title}</span>
        <span className="text-[12px] font-[400] text-[#9A3412] wrap-break-word">{text}</span>
      </div>
      {action ? (
        <button
          type="button"
          onClick={run[action]}
          disabled={disabled || loading || ledger.busy}
          className="min-h-8 shrink-0 rounded-[6px] bg-[#FF5500] px-3 text-[12px] font-[500] text-white hover:bg-[#E64A00] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF5500] disabled:cursor-not-allowed disabled:opacity-60"
        >
          {label}
        </button>
      ) : notice.action === "choose" && (
        <a href="/login" className="min-h-8 shrink-0 inline-flex items-center text-[12px] font-[500] text-[#9A3412] underline underline-offset-2">Choose an account</a>
      )}
    </div>
  );
}


/** The account's Guardian lock, with its age and a live countdown to Unlock. */
function LockNotice({ lock, message, busy, releasing, onUnlock }: {
  lock: AccountLock;
  message: string | null;
  busy: boolean;
  releasing: boolean;
  onUnlock: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const waitMs = msUntilUnlockable(lock, now);
  const age = formatDuration(now - lock.lockedAt);
  const text = message ?? (waitMs > 0
    ? `Another execution of this account started ${age} ago and is still in progress, possibly from another signer. ` +
      `If it does not finish, you can unlock the account in ${formatDuration(waitMs)}.`
    : `An execution has held this account's lock for ${age} without reaching the chain, so it can no longer complete. ` +
      "Unlock the account to continue.");

  return (
    <div role="status" className="w-full rounded-[8px] border border-amber-200 bg-amber-50 px-3 py-2.5 flex flex-row items-center justify-between gap-3">
      <div className="flex flex-col gap-0.5">
        <span className="text-[12px] font-[600] text-amber-800">Account locked</span>
        <span className="text-[12px] font-[400] text-amber-700">{text}</span>
      </div>
      <button
        type="button"
        onClick={onUnlock}
        disabled={busy || waitMs > 0}
        aria-busy={releasing}
        className="min-h-8 shrink-0 inline-flex items-center gap-2 rounded-[6px] bg-amber-600 px-3 text-[12px] font-[500] text-white hover:bg-amber-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {releasing && (
          <span aria-hidden className="h-3 w-3 rounded-full border-2 border-white border-t-transparent animate-spin" />
        )}
        {releasing ? "Unlocking…" : waitMs > 0 ? `Unlock in ${formatDuration(waitMs)}` : "Unlock account"}
      </button>
    </div>
  );
}

export default AccountStatusBanner;

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}
