"use client";

import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
} from "react";
import { toast } from "sonner";

import {
  type Multisig,
  type MultisigClient,
  type AccountState,
  type SyncStateResult,
  type DetectedMultisigConfig,
  type Proposal,
  type SignatureScheme,
  type ProcedureThreshold,
  type ProcedureName,
  type ParaSigningContext,
  AccountInspector,
} from "@openzeppelin/miden-multisig-client";
import { GuardianHttpError, type GuardianHttpClient, type SessionGrantFields, type Signer } from "@openzeppelin/guardian-client";
import { Note, NoteType, type MidenClient } from "@miden-sdk/miden-sdk";

import { normalizeCommitment } from "@/lib/helpers";
import { buildAdminTransactionRequest, createAdminProposalWith, deriveAdminCommitment } from "@/lib/admin/adminRequest";
import {
  bindingsToKeepAfterSync,
  bindingsToKeepOnGuardianSwitch,
  createSerialQueue,
  labelBindingDue,
  labelCheckScope,
  lookupLabelBinding,
  mergeLabelBinding,
  normalizeProposalId,
  resolveBackgroundLabelResult,
  verifiedProposalIdsKey,
  verifyAdminLabel,
  type LabelBindingState,
} from "@/lib/admin/labelBinding";
import { executeCustomProposal } from "@/lib/admin/adminExecute";
import { executedMatchesToRecord, markExecutedCustomProposals, observedProposalsFor, resolveAdminNoteId } from "@/lib/admin/consumption";
import { assertProposalSender, buildDirectAdminTransactionRequest, submitDirectAdminAction } from "@/lib/admin/directAction";
import { useOnChainHistory, type OnChainHistory } from "@/hooks/useOnChainHistory";
import { recipeTarget, type AdminRecipe } from "@/lib/admin/recipe";
import { profileOf } from "@/lib/admin/target";
import {
  recordObserved,
  recordExecuted,
  recordDiscarded,
  historyEntries,
  type ProposalHistoryEntry,
} from "@/lib/proposalHistory";
import { formatError, errorText, classifyWalletError, describeExecutionError, operationErrorMessage, UserFacingError, breadCannotSignMessage, hasGuardianHttpError } from "@/lib/errors";
import { createWalletConnectController } from "@/lib/midenWalletConnect";
import { withTimeout } from "@/lib/withTimeout";
import { breadDedicatedRequests, breadRequestProviders, copySignerCapabilities, getSignerCapabilities, hasBreadRequest, signerShowsSessionGrant } from "@/lib/breadRequests";
import {
  createMidenClient,
  initializeSigner as initSigner,
  loadSignerKeys,
  saveSignerKeys,
} from "@/lib/initClient";
import {
  initMultisigClient,
  createMultisigAccount,
  loadMultisigAccount,
  loadPendingMultisigAccount,
  createSigner,
  registerAccountNoteTag,
  getOutputNotesFromTxSummary,
  registerAccountOnNode,
  latestCanonicalPrivateNotes,
  noteChainChecks,
  multisigGuardian,
  nodeRegistrationMissing,
  type NoteChainChecks,
  type LatestPrivateNote,
} from "@/lib/multisigApi";
import type { ExternalSignerParams } from "@/lib/multisigApi";
import { CONFIG_ERRORS, GUARDIAN_ENDPOINT, LOCAL_KEYS_ENABLED, PARA_ENABLED, MIDEN_DB_NAME, MIDEN_NETWORK, MIDEN_RPC_URL, MIDEN_SDK_VERSION, OTHER_NETWORK_APP_URL } from "@/config/psm";
import { assertInvitationCodeValid, fundsOnRegistration, invitationCodeRequired } from "@/lib/midenNetwork";
import {
  assertConfigured,
  deriveStartupState,
  postCreateSessionChange,
  resetStoreExclusively,
  shouldReconnectLoadedAccountOnStart,
  shouldRunStartupGuardianConnect,
  startHoldingStoreLock,
  storeResetNotice,
  waitForClientParts,
  type StartupState,
} from "@/lib/clientStartup";
import { assertSupportedNode, readNodeStatus } from "@/lib/nodeRegistration";
import { LOCAL_KEY_SCHEME_KEY, MAINNET_GENESIS, loadOrCreateSigner, localKeysAllowedOnNode } from "@/lib/signerOptions";
import type { SignerInfo } from "@/types/psm";
import type { WalletSource } from "@/wallets/types";
import { canExecute, createOperationLock, getProposalActionState, liveProposals, openProposals, proposalsToVerify, waitUntilLockFree } from "@/lib/proposalActions";
import { extractProposalOutputNoteIds } from "@/lib/admin/txSummaryNotes";
import { withProposalSignLock } from "@/lib/batchSign";
import { useParaSession } from "@/hooks/useParaSession";
import { useLedgerSession, type LedgerSession } from "@/hooks/useLedgerSession";
import { deployedGuardianUrlProblem, normalizeGuardianUrl, switchGuardianProblem } from "@/lib/guardianUrl";
import {
  GUARDIAN_NOT_COSIGNER_MESSAGE,
  GuardianSessionManager,
  forgetAllSessionKeys,
  guardianEndpoint,
  retryIfSessionDied,
  sessionGrantRows,
  walletUsesSessions,
  type GuardianSessionState,
} from "@/lib/guardianSession";
import { guardianTargetLabel, runPostRegistrationRecovery, runRegistrationRetry } from "@/lib/registrationRetry";
import {
  decodeNote,
  deliverCommittedNotes,
  NoteNotOnChainError,
  encodeNote,
  pendingDeliveries,
  recordPendingDelivery,
  removePendingDelivery,
} from "@/lib/privateDelivery";
import { setWalletCookie } from "@/lib/walletCookie";
import { waitForFundingNote } from "@/lib/fundingWait";
import {
  ensureLatestPrivateNotesDelivered,
  isPrivateNoteBlockedMessage,
  PrivateNoteBlockedError,
  UndeliveredPrivateNoteError,
} from "@/lib/privateNoteGuard";
import { useMidenWallet } from "@/hooks/useMidenWallet";
import { MidenWalletAdapter } from "@miden-sdk/miden-wallet-adapter-miden";
import { diagnosticError, diagnosticLog, logReceiveFunding } from '@/lib/midenDiagnostics';
import {
  cancelDecision,
  clearExecutionPushed,
  executionWasPushed,
  markExecutionPushed,
  findLockedCandidate,
  isPendingCandidateError,
  msUntilUnlockable,
  releasePendingCandidate,
  type LockedCandidate,
} from "@/lib/pendingCandidate";

export type AccountLock = LockedCandidate & { accountId: string };

export type PrivateSendStep =
  | "idle"
  | "creating-proposal"
  | "done"
  | "error";

export interface PrivateSendProgress {
  step: PrivateSendStep;
  totalNotes: number;
  relayedNotes: number;
  error?: string;
}

export type AccountFundingPhase =
  | "idle"
  | "registering"
  | "waiting-for-note"
  | "funding-available"
  | "error";

export interface SessionGrantPrompt {
  id: number;
  rows: Array<{ label: string; value: string }>;
}

export interface AccountFundingState {
  phase: AccountFundingPhase;
  message?: string;
  /**
   * The account is not registered on the node and the code to register it is
   * not known here: the creator's code lives only in the creating tab's memory,
   * so after a reload or on another device it must be entered again (mainnet).
   */
  needsInvitationCode?: boolean;
}

/**
 * Track the account's note tag. Re-adding a tracked tag succeeds, so a failure
 * is real and incoming notes can go unseen: warn instead of hiding it.
 */
async function watchAccountNotes(midenClient: MidenClient, accountId: string): Promise<void> {
  try {
    await registerAccountNoteTag(midenClient, accountId);
  } catch (err) {
    toast.warning(`Could not watch this account's note tag: ${formatError(err)}. Incoming notes may not appear.`, { id: "note-tag" });
  }
}

/** Fetch private notes; having none is not an error, failing to reach the transport is. */
async function fetchPrivateNotes(midenClient: MidenClient): Promise<void> {
  try {
    await midenClient.notes.fetchPrivate();
  } catch (err) {
    toast.warning(`Could not fetch private notes: ${formatError(err)}. Private deposits may be missing until the next sync.`, { id: "private-fetch" });
  }
}

export interface UndeliveredNote { proposalId: string; recipientId: string; error: string }

/**
 * Whether the account may be used: no operation runs while a private note of
 * its latest transaction is neither delivered nor consumed (privateNoteGuard.ts).
 */
export type PrivateNoteGuardState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "clear" }
  /** A private note exists and could not be delivered. */
  | { phase: "blocked"; error: string }
  /** The check could not run (Guardian or node unreachable); the account waits for it. */
  | { phase: "unverified"; error: string };

/** The message to show for an operation's error: a user-facing one as it is, anything else via `describe`. */
/** How long the automatic Bread connect on page load may hold the account lock unanswered. */
const SILENT_WALLET_CONNECT_TIMEOUT_MS = 30_000;
const NOT_REGISTERED = "This account is not registered on the network yet, so its first transaction would be refused.";
const CODE_NEEDED = "This account is not registered on the network yet. Enter its invitation code to register it.";
const IDLE_PRIVATE_SEND: PrivateSendProgress = { step: "idle", totalNotes: 0, relayedNotes: 0 };

export type GuardianConnectResult = { ok: true; warning?: string } | { ok: false; error: string };

export interface MultisigContextValue {
  // Core state
  midenClient: MidenClient | null;
  multisigClient: MultisigClient | null;
  signer: SignerInfo | null;
  multisig: Multisig | null;
  error: string | null;
  pendingCandidateWarning: string | null;
  /** Set when Execute was refused because an earlier candidate is still pending on Guardian. */
  /** The execution holding this account's Guardian lock, when one was found. */
  lockedCandidate: AccountLock | null;
  releasingCandidate: boolean;
  accountFunding: AccountFundingState;

  // Guardian state
  guardianUrl: string;
  guardianStatus: "connected" | "connecting" | "error";
  guardianCommitment: string;
  guardianPublicKey: string | undefined;
  guardianState: AccountState | null;

  // Multisig data
  detectedConfig: DetectedMultisigConfig | null;
  proposals: Proposal[];
  consumableNotes: Array<{
    id: string;
    assets: Array<{ faucetId: string; amount: bigint }>;
  }>;

  // Wallet state
  ledger: LedgerSession;
  walletSource: WalletSource;
  activeCommitment: string | null;
  activeScheme: SignatureScheme;
  paraSession: {
    connected: boolean;
    commitment: string | null;
    publicKey: string | null;
  };
  midenWalletSession: { connected: boolean; commitment: string | null; address?: string | null };

  // Loading flags
  creating: boolean;
  registeringOnGuardian: boolean;
  guardianRegistrationRequired: boolean;
  loadingAccount: boolean;
  syncingState: boolean;
  /** Successful chain syncs of the Miden client this session, so readers can tell a fresh store. */
  chainSyncs: number;
  creatingProposal: boolean;
  signingProposal: string | null;
  executingProposal: string | null;
  generatingSigner: boolean;
  /** Whether local keys are offered: the build allows them and the node did not rule them out. */
  localKeysAvailable: boolean;
  /** What the node said about its network: not asked yet, mainnet, another network, or it could not be asked. */
  nodeNetwork: "pending" | "mainnet" | "other" | "unconfirmed";

  // Operations
  handleCreate: (
    otherSignerCommitments: string[],
    threshold: number,
    procedureThresholds?: ProcedureThreshold[],
    signatureScheme?: SignatureScheme,
    /** Node-registration invitation code from the create page (pre-filled per network, required on mainnet); sent on every network. */
    options?: { invitationCode?: string },
  ) => Promise<boolean>;
  handleLoad: (
    accountId: string,
    signatureScheme?: SignatureScheme,
  ) => Promise<boolean>;
  handleSync: () => Promise<void>;
  retryGuardianRegistration: () => Promise<void>;
  retryAccountFunding: () => Promise<void>;
  /** The loaded account's nonce, when known (outdated proposals). */
  accountNonce: bigint | null;
  /** The wallet's Guardian session (see guardianSession.ts). */
  guardianSession: GuardianSessionState;
  /** Starts it again after it failed, was declined or ended. */
  startGuardianSession: () => Promise<void>;
  /** Ends it on Guardian (logout). */
  endGuardianSession: () => Promise<void>;
  /** A session grant waiting for the user's confirmation, shown before the wallet signs it. */
  sessionGrantPrompt: SessionGrantPrompt | null;
  answerSessionGrant: (id: number, approved: boolean) => void;
  /** Registers the loaded account on the node with an invitation code typed in the banner. */
  registerWithInvitationCode: (code: string) => Promise<void>;
  retryProposalVerification: (proposalId: string) => Promise<void>;
  handleSignProposal: (proposalId: string) => Promise<void>;
  handleExecuteProposal: (proposalId: string) => Promise<void>;
  handleCancelProposal: (proposalId: string) => Promise<void>;
  /** Hides an executed proposal in this browser only; its record stays executed. */
  handleHideProposal: (proposalId: string) => void;
  cancelingProposal: string | null;
  dismissedProposalIds: ReadonlySet<string>;
  /** For each open admin (custom) proposal, whether its description was checked against its transaction. */
  labelBindings: Readonly<Record<string, LabelBindingState>>;
  /**
   * Durable, per-account proposal history (newest-first). Unlike `proposals`
   * (Guardian's pending-only, pruned-on-execute list), this records every
   * proposal this browser has seen with its decoded action and terminal status,
   * so executed/discarded proposals and accurate totals survive the prune.
   */
  proposalHistory: ProposalHistoryEntry[];
  /** Totals derived from `proposalHistory` for the Transaction-tab summary cards. */
  unlockAccount: () => Promise<void>;
  handleCreateP2idProposal: (
    recipientId: string,
    faucetId: string,
    amount: bigint,
  ) => Promise<void>;
  handleCreateAdminProposal: (
    recipe: Omit<AdminRecipe, "saltHex" | "boundBlockNum" | "noteIdHex"> &
      Partial<Pick<AdminRecipe, "saltHex" | "boundBlockNum">>,
  ) => Promise<void>;
  /**
   * Runs an admin action directly from the account connected through Bread (which must itself
   * hold the action's role): no proposal, Bread signs and submits. Resolves to the transaction id.
   */
  handleDirectAdminAction: (
    recipe: Omit<AdminRecipe, "saltHex" | "boundBlockNum" | "noteIdHex">,
  ) => Promise<string>;
  /** The loaded account's on-chain transaction history, read from the node (History page). */
  onChainHistory: OnChainHistory;
  handleSendPrivateNote: (
    recipientId: string,
    faucetId: string,
    amount: bigint,
  ) => Promise<void>;
  privateSendProgress: PrivateSendProgress;
  resetPrivateSendProgress: () => void;
  handleCreateConsumeNotesProposal: (noteIds: string[]) => Promise<void>;
  handleCreateAddSignerProposal: (
    commitment: string,
    increaseThreshold: boolean,
  ) => Promise<void>;
  handleCreateRemoveSignerProposal: (
    signerToRemove: string,
    newThreshold?: number,
  ) => Promise<void>;
  handleCreateChangeThresholdProposal: (newThreshold: number) => Promise<void>;
  /** Proposes a per-procedure signature threshold that overrides the account's default. */
  handleCreateProcedureThresholdProposal: (procedure: ProcedureName, threshold: number) => Promise<void>;
  handleCreateSwitchGuardianProposal: (
    newEndpoint: string,
    newPubkey: string,
  ) => Promise<void>;
  handleExportProposal: (proposalId: string) => void;
  handleSignProposalOffline: (proposalId: string) => Promise<void>;
  handleImportProposal: (json: string) => Promise<void>;
  handleDisconnect: () => void;
  setWalletSource: (source: WalletSource) => void;
  /** Choose which local key (ECDSA or Falcon) signs; refused while an account is loaded. */
  setLocalKeyScheme: (scheme: SignatureScheme) => void;
  /** Private notes of executed sends not yet delivered to their recipient. */
  undeliveredNotes: UndeliveredNote[];
  /** Try again to deliver this account's undelivered private notes. */
  retryPrivateDeliveries: () => Promise<void>;
  /** Whether earlier private notes have reached their recipients; operations wait for "clear". */
  privateNoteGuard: PrivateNoteGuardState;
  /** Start-up of the in-browser Miden client (downloads and compiles the SDK). */
  clientStartup: StartupState;
  /** Shown once after a start that cleared local data left by another network. */
  storeResetNotice: string | null;
  dismissStoreResetNotice: () => void;
  /** Start the Miden client again after a failed start-up. */
  retryClientStartup: () => Promise<void>;
  /** True while any account operation runs; wallet and Guardian changes wait for it. */
  accountOperationBusy: boolean;
  /** True only while startup's internal Guardian connection holds the startup lock (no account loaded). */
  startupGuardianConnecting: boolean;
  setGuardianUrl: (url: string) => void;
  /** Resolves (never rejects) with whether the app is now using this Guardian. */
  connectToGuardian: (url: string) => Promise<GuardianConnectResult>;
  dismissWarning: () => void;
  setError: (error: string | null) => void;

  // Wallet actions
  runAccountAction: <T>(lockId: string, run: () => Promise<T>, opts?: { silent?: boolean }) => Promise<{ ok: true; value: T } | { ok: false }>;
  connectingMidenWallet: boolean;
  connectMidenWallet: () => Promise<void>;
  disconnectMidenWallet: () => Promise<void>;
  openParaModal: () => void;
  paraModalOpen: boolean;
  closeParaModal: () => void;

}

const MultisigContext = createContext<MultisigContextValue | null>(null);

const NO_PROPOSALS: { accountId: string | null; list: Proposal[] } = { accountId: null, list: [] };

export function useMultisig(): MultisigContextValue {
  const ctx = useContext(MultisigContext);
  if (!ctx) throw new Error("useMultisig must be used within MultisigProvider");
  return ctx;
}

export function MultisigProvider({ children }: { children: React.ReactNode }) {
  const [midenClient, setMidenClient] = useState<MidenClient | null>(null);
  const [multisigClient, setMultisigClient] = useState<MultisigClient | null>(
    null,
  );
  const [signer, setSigner] = useState<SignerInfo | null>(null);
  const [generatingSigner, setGeneratingSigner] = useState(false);
  // False once the node turned out to be one local keys are refused on (see startClient).
  const [localKeysAvailable, setLocalKeysAvailable] = useState(LOCAL_KEYS_ENABLED);
  // True once the node reported mainnet's genesis: the header badge shows it whatever the build is labelled.
  const [nodeNetwork, setNodeNetwork] = useState<"pending" | "mainnet" | "other" | "unconfirmed">("pending");
  const [multisig, setMultisig] = useState<Multisig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingCandidateWarning, setPendingCandidateWarning] = useState<
    string | null
  >(null);
  const [lockedCandidate, setLockedCandidate] = useState<AccountLock | null>(null);
  const [releasingCandidate, setReleasingCandidate] = useState(false);
  // One synchronous lock across all account-mutating, signing, sync, import, and registration ops.
  const opLock = useRef(createOperationLock());
  const creatingRef = useRef(false);
  const loadingAccountRef = useRef(false);
  const [importingProposal, setImportingProposal] = useState(false);
  // Long-running work checks this after every await and stops touching state
  // once the user has moved to another account.
  const multisigRef = useRef<Multisig | null>(null);
  // Invitation codes entered at creation, per account, so Retry funding reuses them.
  const invitationCodes = useRef(new Map<string, string>());
  // Bumped on every account clear/switch so stale async continuations stop mutating state.
  const accountSessionRun = useRef(0);
  // Shared counter so starting a create invalidates a waiting load and vice versa.
  const accountStartRun = useRef(0);
  const guardianConnectRun = useRef(0);
  const createRun = useRef(0);
  const loadRun = useRef(0);
  const refreshOnChainHistoryRef = useRef<() => void>(() => {});
  const automaticVerificationRetries = useRef(new Set<string>());
  const fundingAccountId = useRef<string | null>(null);
  // Each funding attempt's number: a newer attempt stops an older one's wait.
  const fundingRun = useRef(0);
  // Background registration or funding failures, per account (lowercase ID),
  // so Retry funding is offered again when that account is loaded.
  const fundingFailures = useRef(new Map<string, string>());
  const [accountFunding, setAccountFunding] = useState<AccountFundingState>({
    phase: "idle",
  });

  const [guardianUrl, setGuardianUrlState] = useState(GUARDIAN_ENDPOINT);
  const guardianUrlRef = useRef(guardianUrl);
  guardianUrlRef.current = guardianUrl;
  const setGuardianUrl = useCallback((url: string) => {
    guardianUrlRef.current = url;
    setGuardianUrlState(url);
  }, []);
  const [guardianStatus, setGuardianStatusState] = useState<
    "connected" | "connecting" | "error"
  >("connecting");
  const guardianStatusRef = useRef<"connected" | "connecting" | "error">("connecting");
  const setGuardianStatus = useCallback((status: "connected" | "connecting" | "error") => {
    guardianStatusRef.current = status;
    setGuardianStatusState(status);
  }, []);
  const [guardianCommitment, setGuardianCommitment] = useState("");
  // Start-up: only whether a build is running and why the last one failed are
  // tracked; the phase is derived from the client parts (see deriveStartupState).
  const [startupBuilding, setStartupBuilding] = useState(true);
  const [startupError, setStartupError] = useState<string | null>(null);
  const [storeResetNoticeText, setStoreResetNoticeText] = useState<string | null>(null);
  const dismissStoreResetNotice = useCallback(() => setStoreResetNoticeText(null), []);
  const [undeliveredNotes, setUndeliveredNotes] = useState<UndeliveredNote[]>([]);
  const [privateNoteGuard, setPrivateNoteGuard] = useState<PrivateNoteGuardState>({ phase: "idle" });
  // The loaded account's nonce: proposals labelled at or below it are outdated.
  const [accountNonce, setAccountNonce] = useState<bigint | null>(null);
  const accountNonceRef = useRef<bigint | null>(null);
  const privateNoteGuardRef = useRef(privateNoteGuard);
  privateNoteGuardRef.current = privateNoteGuard;
  // Action handlers are defined before the delivery code; they reach the guard
  // through this ref (assigned below, next to checkPrivateNotes).
  const ensurePrivateNotesClearRef = useRef<(ms: Multisig) => Promise<void>>(async () => {});
  const [guardianPublicKey, setGuardianPublicKeyState] = useState<
    string | undefined
  >(undefined);
  const guardianPublicKeyRef = useRef<string | undefined>(undefined);
  guardianPublicKeyRef.current = guardianPublicKey;
  const setGuardianPublicKey = useCallback((next: string | undefined) => {
    guardianPublicKeyRef.current = next;
    setGuardianPublicKeyState(next);
  }, []);
  const [guardianState, setGuardianState] = useState<AccountState | null>(null);

  const [creating, setCreatingState] = useState(false);
  const commitCreating = useCallback((value: boolean) => {
    creatingRef.current = value;
    setCreatingState(value);
  }, []);
  const [registeringOnGuardian, setRegisteringOnGuardian] = useState(false);
  const [connectingGuardian, setConnectingGuardian] = useState(false);
  const [walletActionBusy, setWalletActionBusy] = useState(false);
  const [startupGuardianConnecting, setStartupGuardianConnecting] = useState(false);
  const startingClientRef = useRef(false);
  const startupRunRef = useRef(0);
  const [guardianRegistrationRequired, setGuardianRegistrationRequiredState] = useState(false);
  const guardianRegistrationRequiredRef = useRef(false);
  const setGuardianRegistrationRequired = useCallback((required: boolean) => {
    guardianRegistrationRequiredRef.current = required;
    setGuardianRegistrationRequiredState(required);
  }, []);
  const requestAccountFundingRef = useRef<(targetMultisig?: Multisig, opts?: { waitInBackground?: boolean }) => Promise<boolean>>(async () => false);
  const registrationRetryInProgress = useRef(false);
  const [loadingAccount, setLoadingAccountState] = useState(false);
  const commitLoadingAccount = useCallback((value: boolean) => {
    loadingAccountRef.current = value;
    setLoadingAccountState(value);
  }, []);
  const [detectedConfig, setDetectedConfig] =
    useState<DetectedMultisigConfig | null>(null);
  const [syncingState, setSyncingState] = useState(false);
  const [chainSyncs, setChainSyncs] = useState(0);

  // Guardian's proposals, with the account they were fetched for: during a load or a switch the
  // list still belongs to the previous account (or is empty), and nothing may be recorded for the
  // loaded account from it.
  const [ownedProposals, setProposals] = useState<{ accountId: string | null; list: Proposal[] }>(NO_PROPOSALS);
  const proposals = ownedProposals.list;
  const proposalsAccountId = ownedProposals.accountId;
  const [proposalHistory, setProposalHistory] = useState<ProposalHistoryEntry[]>([]);
  const [creatingProposal, setCreatingProposal] = useState(false);
  const [signingProposal, setSigningProposal] = useState<string | null>(null);
  const [cancelingProposal, setCancelingProposal] = useState<string | null>(null);
  const [dismissedProposalIds, setDismissedProposalIds] = useState<ReadonlySet<string>>(new Set());
  const [labelBindings, setLabelBindings] = useState<Readonly<Record<string, LabelBindingState>>>({});
  const labelBindingsRef = useRef<Readonly<Record<string, LabelBindingState>>>({});
  const checkedLabelsRef = useRef<Map<string, string | undefined>>(new Map());
  const labelCheckGen = useRef(0);
  // Ids of custom proposals whose label was rebuilt into their transaction: only these get a title
  // from their label outside the checked lists.
  const verifiedLabelsKey = verifiedProposalIdsKey(labelBindings);
  const verifiedLabels = useMemo(
    () => new Set(verifiedLabelsKey ? verifiedLabelsKey.split(',') : []),
    [verifiedLabelsKey],
  );
  // The chain's fee faucet, for classifying fee notes in the history (wallet mode has no configured one).
  const [chainFeeFaucetId, setChainFeeFaucetId] = useState<string | null>(null);
  const [executingProposal, setExecutingProposal] = useState<string | null>(
    null,
  );
  const privateSendRunRef = useRef(0);
  const [privateSendProgress, setPrivateSendProgress] =
    useState<PrivateSendProgress>(IDLE_PRIVATE_SEND);

  const [consumableNotes, setConsumableNotes] = useState<
    Array<{ id: string; assets: Array<{ faucetId: string; amount: bigint }> }>
  >([]);

  const [walletSource, setWalletSourceState] = useState<WalletSource>(() => {
    if (typeof window === "undefined") return "miden-wallet";
    const saved = localStorage.getItem("currentWalletSource") as WalletSource | null;
    if (saved === "local" && !LOCAL_KEYS_ENABLED) return "miden-wallet";
    if (saved === "para" && !PARA_ENABLED) return "miden-wallet";
    return saved ?? "miden-wallet";
  });
  const [paraModalOpen, setParaModalOpen] = useState(false);
  const ledger = useLedgerSession();
  const disconnectLedger = ledger.disconnect;
  const latestLedgerSigner = useRef(ledger.signer);
  latestLedgerSigner.current = ledger.signer;
  // Latest client parts and start-up state, for handlers that wait for start-up:
  // a click during start-up must use the clients that exist once it finishes,
  // not the empty values captured when it was clicked.
  const clientPartsRef = useRef<{ midenClient: MidenClient; multisigClient: MultisigClient; guardianCommitment: string; guardianPublicKey?: string } | null>(null);
  clientPartsRef.current = midenClient && multisigClient && guardianCommitment
    ? { midenClient, multisigClient, guardianCommitment, guardianPublicKey }
    : null;
  const clientStartup = useMemo(
    () => deriveStartupState({
      ready: Boolean(midenClient && multisigClient && guardianCommitment),
      building: startupBuilding,
      error: startupError,
      guardianFailed: guardianStatus === "error",
    }),
    [midenClient, multisigClient, guardianCommitment, startupBuilding, startupError, guardianStatus],
  );
  const clientStartupRef = useRef<StartupState>(clientStartup);
  clientStartupRef.current = clientStartup;
  const midenClientRef = useRef(midenClient);
  midenClientRef.current = midenClient;
  const signerRef = useRef(signer);
  signerRef.current = signer;
  const guardianStateRef = useRef(guardianState);
  const commitMultisig = useCallback((ms: Multisig | null) => {
    multisigRef.current = ms;
    setMultisig(ms);
  }, []);
  const commitGuardianState = useCallback((next: AccountState | null) => {
    guardianStateRef.current = next;
    setGuardianState(next);
  }, []);
  const commitAccountNonce = useCallback((next: bigint | null) => {
    accountNonceRef.current = next;
    setAccountNonce(next);
  }, []);
  const updateLabelBindings = useCallback((next: Readonly<Record<string, LabelBindingState>>) => {
    labelBindingsRef.current = next;
    setLabelBindings(next);
  }, []);
  const pruneLabelBindings = useCallback((nextProposals?: ReadonlyArray<{ id: string; metadata: { proposalType: string; rawProposalType?: string } }>) => {
    labelCheckGen.current += 1;
    const kept = bindingsToKeepAfterSync(labelBindingsRef.current, { nextProposals, checkedLabels: checkedLabelsRef.current });
    for (const key of [...checkedLabelsRef.current.keys()]) {
      if (!Object.hasOwn(kept, key)) checkedLabelsRef.current.delete(key);
    }
    updateLabelBindings(kept);
  }, [updateLabelBindings]);
  const syncNonceAndLabelChecks = useCallback((ms: Multisig, alwaysPrune = false) => {
    if (multisigRef.current !== ms) return;
    const nextNonce = ms.account.nonce().asInt();
    const changed = accountNonceRef.current === null || nextNonce !== accountNonceRef.current;
    if (changed) commitAccountNonce(nextNonce);
    if (changed || alwaysPrune) pruneLabelBindings(ms.listProposals());
  }, [commitAccountNonce, pruneLabelBindings]);
  const waitForClient = useCallback(
    () => waitForClientParts(
      () => (clientStartupRef.current.phase === "ready" ? clientPartsRef.current : null),
      () => clientStartupRef.current,
    ),
    [],
  );

  // Pull Guardian state (unless the caller already has it), proposals and notes
  // for a multisig, and publish them with the account's config.
  const refreshAccount = useCallback(async (
    ms: Multisig,
    knownSync?: SyncStateResult,
    opts?: { isCurrent?: () => boolean },
  ): Promise<{ proposals: Proposal[]; nonce: bigint } | null> => {
    const sync = knownSync ?? await ms.syncState();
    const [synced, notes] = await Promise.all([ms.syncProposals(), ms.getConsumableNotes()]);
    let nextGuardianState: AccountState | undefined;
    if (sync.source === "guardian") nextGuardianState = sync.state;
    else if (!guardianStateRef.current) nextGuardianState = await ms.fetchState();
    const isCurrent = opts?.isCurrent ?? (() => multisigRef.current === ms);
    if (!isCurrent()) return null;
    if (nextGuardianState !== undefined) commitGuardianState(nextGuardianState);
    const nonce = ms.account.nonce().asInt();
    setDetectedConfig(AccountInspector.fromAccount(ms.account));
    commitAccountNonce(nonce);
    setProposals({ accountId: ms.accountId, list: synced });
    setConsumableNotes(notes);
    return { proposals: synced, nonce };
  }, [commitGuardianState, commitAccountNonce]);

  // Any account operation in flight: wallets and Guardian must not change under it.
  const accountOperationBusy = creating || loadingAccount || creatingProposal || importingProposal || Boolean(signingProposal)
    || Boolean(executingProposal) || Boolean(cancelingProposal) || releasingCandidate || syncingState || registeringOnGuardian
    || connectingGuardian || walletActionBusy || privateSendProgress.step === "creating-proposal";

  const runAccountAction = useCallback(async <T,>(
    lockId: string,
    run: () => Promise<T>,
    opts?: { silent?: boolean },
  ): Promise<{ ok: true; value: T } | { ok: false }> => {
    if (accountOperationBusy || creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire(lockId)) {
      if (!opts?.silent) toast.error("Finish or cancel the current account operation before starting another wallet action.");
      return { ok: false };
    }
    setWalletActionBusy(true);
    try {
      return { ok: true, value: await run() };
    } finally {
      opLock.current.release(lockId);
      setWalletActionBusy(false);
    }
  }, [accountOperationBusy]);

  // A sync that fails on the nonce right after execute usually means Guardian
  // has not caught up. If the chain confirms the local state, show its config;
  // returns true when the failure is that benign "local is ahead" case.
  const handleLocalStateAhead = useCallback(async (ms: Multisig, message: string): Promise<boolean> => {
    if (message.includes("nonce")) {
      try {
        await ms.verifyStateCommitment();
        if (multisigRef.current === ms) setDetectedConfig(AccountInspector.fromAccount(ms.account));
      } catch {
        /* the chain has not confirmed the local state yet */
      }
    }
    if (multisigRef.current !== ms) return false;
    if (!message.includes("account nonce is too low to import")) return false;
    setPendingCandidateWarning(
      "Sync warning: local state is ahead of the on-chain state. " +
        "This can happen right after executing a transaction. Please wait a moment and sync again.",
    );
    return true;
  }, []);

  const clearLoadedAccount = useCallback((opts?: { keepError?: boolean }) => {
    accountSessionRun.current += 1;
    labelCheckGen.current += 1;
    fundingRun.current += 1;
    fundingAccountId.current = null;
    commitMultisig(null);
    commitGuardianState(null);
    commitAccountNonce(null);
    setDetectedConfig(null);
    setGuardianRegistrationRequired(false);
    setProposals(NO_PROPOSALS);
    setProposalHistory([]);
    setDismissedProposalIds(new Set());
    setConsumableNotes([]);
    setAccountFunding({ phase: "idle" });
    checkedLabelsRef.current.clear();
    updateLabelBindings({});
    automaticVerificationRetries.current.clear();
    setLockedCandidate(null);
    setPendingCandidateWarning(null);
    setReleasingCandidate(false);
    setUndeliveredNotes([]);
    privateSendRunRef.current += 1;
    setPrivateSendProgress(IDLE_PRIVATE_SEND);
    privateNoteGuardRef.current = { phase: "idle" };
    setPrivateNoteGuard({ phase: "idle" });
    if (!opts?.keepError) setError(null);
  }, [commitMultisig, commitGuardianState, commitAccountNonce, updateLabelBindings]);

  const setWalletSource = useCallback((source: WalletSource) => {
    if (source === walletSource) return;
    if (source === "local" && !localKeysAvailable) return;
    if (source === "para" && !PARA_ENABLED) return;
    if (accountOperationBusy || creatingRef.current || loadingAccountRef.current || opLock.current.holder !== null) {
      toast.error("Finish or cancel the current account operation before switching wallets.");
      return;
    }
    if (walletSource === "ledger") disconnectLedger();
    // Multisig instances bind their signer at construction; require an explicit reload.
    clearLoadedAccount();
    localStorage.setItem("currentWalletSource", source);
    setWalletSourceState(source);
  }, [walletSource, disconnectLedger, accountOperationBusy, localKeysAvailable, clearLoadedAccount]);

  const previousLedgerSigner = useRef(ledger.signer);
  useEffect(() => {
    if (accountOperationBusy || creatingRef.current || loadingAccountRef.current || opLock.current.holder !== null) return;
    const previous = previousLedgerSigner.current;
    previousLedgerSigner.current = ledger.signer;
    if (ledger.signer && ledger.signer !== previous) setWalletSource("ledger");
  }, [ledger.signer, accountOperationBusy, setWalletSource]);

  // A loaded account is bound to the Ledger signer it was loaded with. Unload
  // it when that signer goes away or is swapped for another address.
  const boundLedgerSigner = useRef(ledger.signer);
  useEffect(() => {
    const previous = boundLedgerSigner.current;
    boundLedgerSigner.current = ledger.signer;
    const swapped = previous !== null && ledger.signer !== null && previous !== ledger.signer;
    if (walletSource === "ledger" && (multisigRef.current !== null || (previous !== null && !ledger.signer) || swapped) && (!ledger.signer || swapped)) {
      clearLoadedAccount();
    }
  }, [walletSource, ledger.signer, multisig, clearLoadedAccount]);


  const { session: paraSession, paraClient, hasParaAccount, getWalletId, error: paraError } = useParaSession();
  const [midenWalletAdapter, setMidenWalletAdapter] = useState(
    () => new MidenWalletAdapter({ appName: "Miden Multisig" }),
  );
  const {
    session: midenWalletSession,
    connect: connectMidenWalletRaw,
    disconnect: disconnectMidenWalletRaw,
    signBytes,
    connectError: midenWalletConnectError,
  } = useMidenWallet(midenWalletAdapter);

  useEffect(() => {
    if (midenWalletConnectError) {
      toast.error(midenWalletConnectError);
    }
  }, [midenWalletConnectError]);

  useEffect(() => {
    if (paraError) toast.error(`Para connection failed: ${paraError}`);
  }, [paraError]);

  const wasParaConnected = useRef(false);
  useEffect(() => {
    if (accountOperationBusy || creatingRef.current || loadingAccountRef.current || opLock.current.holder !== null) return;
    if (!hasParaAccount) {
      wasParaConnected.current = false;
      return;
    }
    if (paraSession.connected && (!wasParaConnected.current || paraModalOpen)) {
      setWalletSource("para");
      if (paraModalOpen) setParaModalOpen(false);
      wasParaConnected.current = true;
    }
  }, [hasParaAccount, paraSession.connected, paraModalOpen, accountOperationBusy, setWalletSource]);

  const wasMidenConnected = useRef(false);
  useEffect(() => {
    if (accountOperationBusy || creatingRef.current || loadingAccountRef.current || opLock.current.holder !== null) return;
    if (midenWalletSession.connected && !wasMidenConnected.current) {
      setWalletSource("miden-wallet");
    }
    wasMidenConnected.current = midenWalletSession.connected;
  }, [midenWalletSession.connected, accountOperationBusy, setWalletSource]);

  const walletConnectCtrl = useState(() => createWalletConnectController())[0];
  const [connectingMidenWallet, setConnectingMidenWallet] = useState(false);
  const midenWalletConnectedRef = useRef(midenWalletSession.connected);
  midenWalletConnectedRef.current = midenWalletSession.connected;

  const startMidenWalletConnect = useCallback(async (opts: { silent: boolean }) => {
    await runAccountAction("connect-wallet", async () => {
      autoConnectAttempted.current = true;
      const outcome = await walletConnectCtrl.start(connectMidenWalletRaw, {
        onStateChange: setConnectingMidenWallet,
        onError: opts.silent ? undefined : (err) => toast.error(classifyWalletError(err)),
        // The automatic connect shows nothing while it holds the account lock: a wallet that
        // does not answer must not keep every other action disabled.
        timeoutMs: opts.silent ? SILENT_WALLET_CONNECT_TIMEOUT_MS : undefined,
      });
      if (outcome === "timeout") {
        // As a cancelled connect: drop the attempt's adapter so a later connect starts clean.
        void disconnectMidenWalletRaw().catch(() => {});
        setMidenWalletAdapter(new MidenWalletAdapter({ appName: "Miden Multisig" }));
      }
    }, opts);
  }, [runAccountAction, walletConnectCtrl, connectMidenWalletRaw, disconnectMidenWalletRaw]);

  // Attempt to auto-connect external wallets once the Miden client exists. The
  // wallet's connect handler derives the key commitment with the SDK's WASM,
  // which is loaded while the client is created; connecting any earlier (on
  // mount) fails in that handler and leaves the wallet "not connected".
  const autoConnectAttempted = useRef(false);
  useEffect(() => {
    if (
      clientStartup.phase !== "ready"
      || autoConnectAttempted.current
      || accountOperationBusy
      || creatingRef.current
      || loadingAccountRef.current
      || opLock.current.holder !== null
    ) return;
    const savedSource = localStorage.getItem("currentWalletSource");
    if (savedSource !== "miden-wallet" || midenWalletConnectedRef.current) {
      autoConnectAttempted.current = true;
      return;
    }
    void startMidenWalletConnect({ silent: true });
  }, [clientStartup.phase, accountOperationBusy, startMidenWalletConnect]);

  // Null means "not connected": an external wallet source never borrows the
  // browser's local key.
  // Chooses which local key signs. An account binds its signer when it is
  // created or loaded, so the choice is open only while none is loaded.
  const setLocalKeyScheme = useCallback((scheme: SignatureScheme) => {
    if (multisig || multisigRef.current) {
      toast.error("Log out of this account to change the key type.");
      return;
    }
    if (accountOperationBusy || creatingRef.current || loadingAccountRef.current || opLock.current.holder !== null) {
      toast.error("Finish or cancel the current account operation before changing the key type.");
      return;
    }
    try { localStorage.setItem(LOCAL_KEY_SCHEME_KEY, scheme); } catch { /* the choice then lasts for this visit */ }
    setSigner((current) => (current ? { ...current, activeScheme: scheme } : current));
  }, [multisig, accountOperationBusy]);

  const activeCommitment = useMemo(() => {
    if (walletSource === "ledger") return ledger.signer?.commitment ?? null;
    if (walletSource === "para")
      return paraSession.connected ? paraSession.commitment : null;
    if (walletSource === "miden-wallet")
      return midenWalletSession.connected ? midenWalletSession.commitment : null;
    if (!LOCAL_KEYS_ENABLED || !signer) return null;
    return signer.activeScheme === "ecdsa"
      ? signer.ecdsa.commitment
      : signer.falcon.commitment;
  }, [walletSource, paraSession, midenWalletSession, signer, ledger.signer]);

  const activeScheme = useMemo((): SignatureScheme => {
    if (walletSource === "para" || walletSource === "ledger") return "ecdsa";
    if (walletSource === "miden-wallet" && midenWalletSession.scheme)
      return midenWalletSession.scheme;
    return signer?.activeScheme ?? "falcon";
  }, [walletSource, midenWalletSession, signer]);

  const buildExternalParams = useCallback(():
    | ExternalSignerParams
    | undefined => {
    if (walletSource === "ledger") {
      if (!ledger.signer) throw new Error("Connect and select a Ledger account first");
      return { walletSource: "ledger", ledgerSigner: ledger.signer };
    }
    // Every external source fails closed: a disconnected wallet must never fall
    // through to a key the user did not choose.
    if (walletSource === "para") {
      if (!paraSession.connected || !paraClient) throw new Error("Connect your Para wallet first");
      const walletId = getWalletId();
      if (!walletId || !paraSession.commitment || !paraSession.publicKey)
        throw new Error("Your Para session is incomplete. Reconnect Para and try again");
      return {
        walletSource: "para",
        paraContext: {
          para: paraClient as ParaSigningContext,
          walletId,
          commitment: paraSession.commitment,
          publicKey: paraSession.publicKey,
        },
      };
    }
    if (walletSource === "miden-wallet") {
      if (!midenWalletSession.connected) throw new Error("Connect Bread first");
      if (!midenWalletSession.commitment || !midenWalletSession.scheme) {
        throw new Error("Bread did not share its signing key. Reconnect it and try again");
      }
      return {
        walletSource: "miden-wallet",
        midenWalletContext: {
          // Bread's dedicated requests, when this Bread has them: the signer then uses only those.
          // An older Bread is asked through signBytes, which it refuses for a multisig.
          wallet: { signBytes, ...breadDedicatedRequests(...breadRequestProviders(midenWalletAdapter)) },
          commitment: midenWalletSession.commitment,
          scheme: midenWalletSession.scheme,
          publicKey: midenWalletSession.publicKey ?? undefined,
        },
      };
    }
    return undefined;
  }, [
    walletSource,
    paraSession,
    paraClient,
    getWalletId,
    midenWalletSession,
    midenWalletAdapter,
    signBytes,
    ledger.signer,
  ]);

  /** Bread is the wallet and lacks the dedicated request needed for `kind` (a build before 0xMiden/wallet#2679). */
  const breadLacksDedicatedRequests = useCallback(
    (kind: "auth" | "proposal" = "auth", target?: object | null) => {
      if (walletSource !== "miden-wallet") return false;
      const caps = getSignerCapabilities(target);
      if (caps) return kind === "proposal" ? !caps.proposal : !caps.auth;
      return !hasBreadRequest(
        midenWalletAdapter,
        kind === "proposal" ? "requestMultisigProposalApproval" : "requestGuardianAuth",
      );
    },
    [walletSource, midenWalletAdapter],
  );
  const breadLacksAuthRef = useRef<(target?: object | null) => boolean>(() => false);
  breadLacksAuthRef.current = (target) => breadLacksDedicatedRequests("auth", target);

  // Guardian sessions (guardianSession.ts): one approval, then Guardian reads
  // and proposal requests stop prompting. The manager holds every session of
  // the connected wallet on this Guardian; another wallet or Guardian, or
  // logout, ends them all.
  const [guardianSession, setGuardianSession] = useState<GuardianSessionState>({ phase: "off" });
  const [sessionGrantPrompt, setSessionGrantPrompt] = useState<SessionGrantPrompt | null>(null);
  const grantAnswer = useRef<{ id: number; resolve: (approved: boolean) => void } | null>(null);
  const grantPromptId = useRef(0);
  const answerSessionGrant = useCallback((id: number, approved: boolean) => {
    const pending = grantAnswer.current;
    if (!pending || pending.id !== id) return;
    grantAnswer.current = null;
    setSessionGrantPrompt(null);
    pending.resolve(approved);
  }, []);
  const cancelSessionGrant = useCallback(() => {
    const pending = grantAnswer.current;
    grantAnswer.current = null;
    setSessionGrantPrompt(null);
    pending?.resolve(false);
  }, []);
  const confirmSessionGrant = useCallback((grant: SessionGrantFields) => new Promise<boolean>((resolve) => {
    grantAnswer.current?.resolve(false);
    const id = ++grantPromptId.current;
    grantAnswer.current = { id, resolve };
    setSessionGrantPrompt({ id, rows: sessionGrantRows(grant) });
  }), []);
  const guardianSessionPhaseRef = useRef<GuardianSessionState["phase"]>("off");
  const guardianSessionRef = useRef<GuardianSessionState>({ phase: "off" });
  const commitGuardianSession = useCallback((next: GuardianSessionState) => {
    guardianSessionPhaseRef.current = next.phase;
    guardianSessionRef.current = next;
    setGuardianSession(next);
  }, []);
  const [sessions] = useState(() => new GuardianSessionManager({
    confirm: confirmSessionGrant,
    // Bread with its dedicated request shows the grant itself.
    walletShowsGrant: signerShowsSessionGrant,
    classifyError: (err, sessionSigner) => breadCannotSignMessage(err, breadLacksAuthRef.current(sessionSigner)),
    cancelConfirm: cancelSessionGrant,
    onState: commitGuardianSession,
  }));

  const sessionKeyFor = useCallback((url: string) =>
    activeCommitment && walletUsesSessions(walletSource)
      ? `${walletSource}|${activeCommitment.toLowerCase()}|${normalizeGuardianUrl(url) ?? url}`
      : null,
  [activeCommitment, walletSource]);
  const walletSessionKey = sessionKeyFor(guardianUrl);
  // Another wallet or Guardian (or a disconnected wallet) ends the sessions.
  useEffect(() => {
    void sessions.setWallet(walletSessionKey);
  }, [sessions, walletSessionKey]);

  /**
   * Resumes this wallet's session on `guardian`, or starts one (one approval),
   * before an account is loaded or right after one is created: Guardian grants
   * sessions only to a cosigner, and the requests that follow then need no
   * wallet. Never throws; a failure leaves the wallet signing.
   */
  const openGuardianSession = useCallback(async (guardian: GuardianHttpClient, walletSigner: Signer, url: string) => {
    const key = sessionKeyFor(url);
    if (!key) return;
    await sessions.setWallet(key);
    await sessions.ensure(guardian, walletSigner);
  }, [sessions, sessionKeyFor]);

  // A loaded account of this wallet may use its own Guardian client object:
  // put the stored session on it too (no prompt). An account that moved to
  // another Guardian (a switch_guardian execute) ends this Guardian's sessions.
  useEffect(() => {
    if (connectingGuardian || !multisig || !walletSessionKey || sessions.walletKey !== walletSessionKey) return;
    if (multisig.signerCommitment.toLowerCase() !== activeCommitment?.toLowerCase()) return;
    const guardian = multisigGuardian(multisig);
    if ((normalizeGuardianUrl(guardianEndpoint(guardian)) ?? "") !== (normalizeGuardianUrl(guardianUrl) ?? guardianUrl)) {
      void sessions.endAll();
      return;
    }
    if (guardianSessionPhaseRef.current === "failed" || guardianSessionPhaseRef.current === "unsupported" || guardianSessionPhaseRef.current === "ended") return;
    if (sessions.holds(guardian)) return;
    try {
      void sessions.resume(guardian, createSigner(signer, activeScheme, buildExternalParams()));
    } catch {
      /* the wallet is not ready: its requests keep using the wallet */
    }
  }, [connectingGuardian, multisig, walletSessionKey, sessions, activeCommitment, guardianUrl, signer, activeScheme, buildExternalParams]);

  /** "Start session" in the signer chip, after a decline, failure or expiry. */
  const startGuardianSession = useCallback(async () => {
    await runAccountAction("start-session", async () => {
      const currentMs = multisigRef.current;
      const ownAccount = currentMs && currentMs.signerCommitment.toLowerCase() === activeCommitment?.toLowerCase();
      const guardian = ownAccount ? multisigGuardian(currentMs) : clientPartsRef.current?.multisigClient.guardianClient;
      if (!guardian) return;
      let walletSigner: Signer;
      try {
        walletSigner = createSigner(signer, activeScheme, buildExternalParams());
      } catch (err) {
        commitGuardianSession({ phase: "failed", message: formatError(err) });
        return;
      }
      await openGuardianSession(guardian, walletSigner, guardianUrlRef.current);
    });
  }, [runAccountAction, activeCommitment, signer, activeScheme, buildExternalParams, openGuardianSession, commitGuardianSession]);

  /** Logout: every stored session key of this site is deleted, then every session is revoked. */
  const endGuardianSession = useCallback(async () => {
    await forgetAllSessionKeys();
    await sessions.endAll();
  }, [sessions]);

  const connectToGuardian = useCallback(
    async (url: string, clientParam?: MidenClient): Promise<GuardianConnectResult> => {
      // `accountAffected` is false when the app is still on its working
      // Guardian: the caller shows the reason, the account banner stays clear.
      const fail = (message: string, accountAffected = true): GuardianConnectResult => {
        if (accountAffected) setError(message);
        return { ok: false, error: message };
      };
      if (!url.trim()) {
        setGuardianStatus("error");
        return fail("Set NEXT_PUBLIC_GUARDIAN_ENDPOINT to a Guardian 0.18 endpoint on the same Miden network.");
      }
      // A URL the CSP blocks would only fail as an opaque network error; keep
      // the current Guardian and say why instead.
      const blocked = deployedGuardianUrlProblem(url);
      if (blocked) return fail(blocked, !multisigClient);
      url = normalizeGuardianUrl(url) ?? url;
      const previousGuardianUrl = guardianUrlRef.current;
      const activeMs = multisigRef.current;
      const isStartupConnect = clientParam !== undefined && activeMs === null;
      const lockId = isStartupConnect ? "connect-guardian-startup" : "connect-guardian";
      // Always lock even when activeMs === null; exempt only startClient()'s internal call
      // with no active account from creatingRef/loadingAccountRef while Create/Load await waitForClient().
      const blockedByStart = !isStartupConnect && (creatingRef.current || loadingAccountRef.current);
      if (blockedByStart || !opLock.current.tryAcquire(lockId)) {
        return { ok: false, error: "Another account operation is still running; try connecting again once it finishes." };
      }
      setConnectingGuardian(true);
      setStartupGuardianConnecting(isStartupConnect);
      const connectRun = ++guardianConnectRun.current;
      const prevStatus = guardianStatusRef.current;
      const staleConnect = () =>
        guardianConnectRun.current !== connectRun
        || multisigRef.current !== activeMs
        || (!isStartupConnect && (creatingRef.current || loadingAccountRef.current));
      const restoreConnecting = () => {
        if (guardianConnectRun.current === connectRun) setGuardianStatus(prevStatus);
      };
      setGuardianStatus("connecting");
      setError(null);
      try {
        const mc = clientParam ?? midenClientRef.current;
        if (!mc) {
          // No MidenClient yet — fetch pubkey directly from Guardian HTTP API
          const { GuardianHttpClient } =
            await import("@openzeppelin/guardian-client");
          if (staleConnect()) {
            restoreConnecting();
            return { ok: false, error: "Account changed while connecting to Guardian." };
          }
          const guardianHttp = new GuardianHttpClient(url);
          const pubkeyResp = await guardianHttp.getPubkey();
          if (staleConnect()) {
            restoreConnecting();
            return { ok: false, error: "Account changed while connecting to Guardian." };
          }
          setGuardianCommitment(pubkeyResp.commitment ?? "");
          setGuardianPublicKey(pubkeyResp.pubkey);
          setGuardianStatus("connected");
          setGuardianUrl(url);
          return { ok: true };
        }

        const {
          client: msClient,
          guardianCommitment: commitment,
          guardianPubkey: pubkey,
        } = await initMultisigClient(mc, url);
        if (staleConnect()) {
          restoreConnecting();
          return { ok: false, error: "Account changed while connecting to Guardian." };
        }
        const commitGuardianClient = () => {
          clientPartsRef.current = mc && msClient && commitment
            ? { midenClient: mc, multisigClient: msClient, guardianCommitment: commitment, guardianPublicKey: pubkey }
            : null;
          setGuardianCommitment(commitment);
          setGuardianPublicKey(pubkey);
          setMultisigClient(msClient);
          setGuardianStatus("connected");
          // A start-up error from an earlier failed connection no longer applies.
          setStartupError(null);
          setGuardianUrl(url);
        };

        if (activeMs) {
          const wasRegistrationRequired = guardianRegistrationRequiredRef.current;
          const switchingGuardian = url !== previousGuardianUrl;
          const deferSession = switchingGuardian || wasRegistrationRequired;
          let preLoadCosignerRejected = false;
          let clientSigner: ReturnType<typeof createSigner> | undefined;
          const ledgerChanged = () => walletSource === "ledger" && clientSigner !== latestLedgerSigner.current;
          const warnLedgerChanged = (): GuardianConnectResult => {
            const warning = "Ledger session changed; load the account again.";
            setError(warning);
            return { ok: true, warning };
          };
          const previousGuardianClient = multisigGuardian(activeMs);
          let committed = false;
          let repointedActiveMs = false;
          let registeredOnNewGuardian = false;
          const rollbackActiveMs = () => {
            if (repointedActiveMs && previousGuardianClient && !registeredOnNewGuardian) {
              activeMs.setGuardianClient(previousGuardianClient);
              copySignerCapabilities(activeMs, previousGuardianClient);
              repointedActiveMs = false;
            }
          };
          const activeMsLacksBreadAuth = breadLacksDedicatedRequests("auth", activeMs);
          let clientSignerLacksBreadAuth = activeMsLacksBreadAuth;
          setRegisteringOnGuardian(true);
          try {
            try {
              clientSigner = createSigner(
                signer,
                walletSource === "ledger" ? "ecdsa" : signer?.activeScheme ?? activeScheme,
                buildExternalParams(),
              );
              clientSignerLacksBreadAuth = breadLacksDedicatedRequests("auth", clientSigner);
              // A session on this Guardian before reloading the account on it.
              // When switching Guardians or completing pending registration, defer until
              // after commit so a failed load/register never revokes the previous Guardian's
              // session or hits a premature 403.
              if (!deferSession) {
                await openGuardianSession(msClient.guardianClient, clientSigner, url);
                preLoadCosignerRejected =
                  guardianSessionRef.current.phase === "failed"
                  && guardianSessionRef.current.message === GUARDIAN_NOT_COSIGNER_MESSAGE;
                if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
                if (ledgerChanged()) return fail("Ledger session changed; load the account again.");
              }
            } catch (prepErr) {
              if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
              const breadMsg = breadCannotSignMessage(prepErr, clientSignerLacksBreadAuth);
              if (breadMsg) return fail(breadMsg);
              return fail(`Failed to load account from Guardian: ${formatError(prepErr)}`);
            }
            let reloadedMs: Multisig;
            try {
              reloadedMs = await loadMultisigAccount(
                msClient,
                activeMs.accountId,
                clientSigner,
              );
            } catch (loadErr) {
              const isNotFound =
                loadErr instanceof GuardianHttpError && loadErr.status === 404;
              const loadMessage = errorText(loadErr) ?? "";
              const isNonceTooLow =
                loadMessage.includes("nonce") &&
                loadMessage.includes("too low");

              if (isNotFound || isNonceTooLow) {
                const preSwitchProposals = activeMs.listProposals();
                const prunePreSwitchLabels = () => {
                  if (multisigRef.current !== activeMs) return;
                  const kept = bindingsToKeepOnGuardianSwitch(
                    labelBindingsRef.current,
                    preSwitchProposals,
                    [],
                    false,
                    checkedLabelsRef.current,
                  );
                  for (const key of [...checkedLabelsRef.current.keys()]) {
                    if (!Object.hasOwn(kept, key)) checkedLabelsRef.current.delete(key);
                  }
                  updateLabelBindings(kept);
                };
                try {
                  // The account is not (or not currently) on the new Guardian:
                  // keep the old Guardian's pending note data, repoint, and
                  // register the account there, as a switch execute would have.
                  if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
                  if (ledgerChanged()) return fail("Ledger session changed; load the account again.");
                  await activeMs.preservePreSwitchProposalNotes();
                  if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
                  if (ledgerChanged()) return fail("Ledger session changed; load the account again.");
                  activeMs.setGuardianClient(msClient.guardianClient);
                  copySignerCapabilities(activeMs, msClient.guardianClient);
                  repointedActiveMs = true;
                  await activeMs.registerOnGuardian();
                  registeredOnNewGuardian = true;
                } catch (registerErr) {
                  rollbackActiveMs();
                  if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
                  const breadMsg = breadCannotSignMessage(registerErr, activeMsLacksBreadAuth);
                  if (breadMsg) return fail(breadMsg);
                  return fail(`Failed to register account on ${guardianTargetLabel(!switchingGuardian)}: ${formatError(registerErr)}`);
                }
                if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
                if (ledgerChanged()) {
                  commitGuardianClient();
                  committed = true;
                  labelCheckGen.current += 1;
                  setGuardianRegistrationRequired(false);
                  prunePreSwitchLabels();
                  return warnLedgerChanged();
                }
                // Registration succeeded: rollback is no longer valid, so commit the new Guardian now.
                commitGuardianClient();
                committed = true;
                labelCheckGen.current += 1;
                setGuardianRegistrationRequired(false);
                try {
                  if (deferSession || (registeredOnNewGuardian && preLoadCosignerRejected)) {
                    if (staleConnect()) {
                      prunePreSwitchLabels();
                      return { ok: true };
                    }
                    if (ledgerChanged()) {
                      prunePreSwitchLabels();
                      return warnLedgerChanged();
                    }
                    if (clientSigner) {
                      await openGuardianSession(msClient.guardianClient, clientSigner, url);
                    }
                    if (staleConnect()) {
                      prunePreSwitchLabels();
                      return { ok: true };
                    }
                    if (ledgerChanged()) {
                      prunePreSwitchLabels();
                      return warnLedgerChanged();
                    }
                  }
                  if (activeMs.accountId) await watchAccountNotes(mc, activeMs.accountId);
                  if (staleConnect()) {
                    prunePreSwitchLabels();
                    return { ok: true };
                  }
                  if (ledgerChanged()) {
                    prunePreSwitchLabels();
                    return warnLedgerChanged();
                  }
                  await runPostRegistrationRecovery({
                    wasRegistrationRequired,
                    hasAccountId: Boolean(activeMs.accountId),
                    isCurrent: () => !staleConnect() && !ledgerChanged(),
                    readNonce: async () => (await mc.accounts.get(activeMs.accountId))?.nonce().asInt() ?? null,
                    requestFunding: () => {
                      void requestAccountFundingRef.current(activeMs, { waitInBackground: true }).catch(() => {});
                    },
                    syncChain: async () => {
                      await mc.sync();
                      if (!staleConnect() && !ledgerChanged()) setChainSyncs((n) => n + 1);
                    },
                    fetchPrivateNotes: () => fetchPrivateNotes(mc),
                  });
                  if (staleConnect()) {
                    prunePreSwitchLabels();
                    return { ok: true };
                  }
                  if (ledgerChanged()) {
                    prunePreSwitchLabels();
                    return warnLedgerChanged();
                  }
                } catch (postCommitErr) {
                  prunePreSwitchLabels();
                  if (staleConnect()) return { ok: true };
                  if (ledgerChanged()) return warnLedgerChanged();
                  const warning = breadCannotSignMessage(postCommitErr, breadLacksDedicatedRequests("auth", multisigGuardian(activeMs)))
                    ?? `Account registered on ${guardianTargetLabel(!switchingGuardian)}, but failed to finish setup: ${formatError(postCommitErr)}`;
                  setError(warning);
                  return { ok: true, warning };
                }
                try {
                  const refreshedAfterReg = await refreshAccount(activeMs, undefined, { isCurrent: () => !staleConnect() && !ledgerChanged() });
                  if (staleConnect()) {
                    prunePreSwitchLabels();
                    return { ok: true };
                  }
                  if (ledgerChanged()) {
                    prunePreSwitchLabels();
                    return warnLedgerChanged();
                  }
                  if (!refreshedAfterReg) {
                    prunePreSwitchLabels();
                    const warning = `Account registered on ${guardianTargetLabel(!switchingGuardian)}, but failed to refresh account state.`;
                    setError(warning);
                    return { ok: true, warning };
                  }
                  const kept = bindingsToKeepOnGuardianSwitch(
                    labelBindingsRef.current,
                    preSwitchProposals,
                    refreshedAfterReg.proposals,
                    url === previousGuardianUrl,
                    checkedLabelsRef.current,
                  );
                  for (const key of [...checkedLabelsRef.current.keys()]) {
                    if (!Object.hasOwn(kept, key)) checkedLabelsRef.current.delete(key);
                  }
                  updateLabelBindings(kept);
                  pruneLabelBindings(refreshedAfterReg.proposals);
                  toast.success(`Account registered on ${guardianTargetLabel(!switchingGuardian)}`);
                  return { ok: true };
                } catch (refreshErr) {
                  prunePreSwitchLabels();
                  if (staleConnect()) return { ok: true };
                  if (ledgerChanged()) return warnLedgerChanged();
                  const warning = breadCannotSignMessage(refreshErr, breadLacksDedicatedRequests("auth", multisigGuardian(activeMs)))
                    ?? `Account registered on ${guardianTargetLabel(!switchingGuardian)}, but failed to refresh: ${formatError(refreshErr)}`;
                  setError(warning);
                  return { ok: true, warning };
                }
              } else {
                if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
                const breadMsg = breadCannotSignMessage(loadErr, clientSignerLacksBreadAuth);
                if (breadMsg) return fail(breadMsg);
                return fail(`Failed to load account from Guardian: ${formatError(loadErr)}`);
              }
            }
            let refreshed: Awaited<ReturnType<typeof refreshAccount>> = null;
            try {
              if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
              if (ledgerChanged()) return fail("Ledger session changed; load the account again.");
              // Refresh before committing so a 404/nonce-too-low fallback still sees multisigRef.current === activeMs.
              refreshed = await refreshAccount(reloadedMs, undefined, { isCurrent: () => !staleConnect() && !ledgerChanged() });
            } catch (postLoadErr) {
              if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
              const breadMsg = breadCannotSignMessage(postLoadErr, clientSignerLacksBreadAuth);
              if (breadMsg) return fail(breadMsg);
              return fail(`Failed to load account from Guardian: ${formatError(postLoadErr)}`);
            }
            if (staleConnect()) return { ok: false, error: "Account changed while connecting to Guardian." };
            if (ledgerChanged()) return fail("Ledger session changed; load the account again.");
            if (!refreshed) return { ok: false, error: "Account changed while connecting to Guardian." };
            commitGuardianClient();
            committed = true;
            commitMultisig(reloadedMs);
            setGuardianRegistrationRequired(false);
            const reloadedStale = () =>
              guardianConnectRun.current !== connectRun
              || multisigRef.current !== reloadedMs
              || (!isStartupConnect && (creatingRef.current || loadingAccountRef.current));
            try {
              labelCheckGen.current += 1;
              const kept = bindingsToKeepOnGuardianSwitch(
                labelBindingsRef.current,
                activeMs.listProposals(),
                reloadedMs.listProposals(),
                url === previousGuardianUrl,
                checkedLabelsRef.current,
              );
              for (const key of [...checkedLabelsRef.current.keys()]) {
                if (!Object.hasOwn(kept, key)) checkedLabelsRef.current.delete(key);
              }
              updateLabelBindings(kept);
              if (deferSession || preLoadCosignerRejected) {
                if (reloadedStale()) return { ok: true };
                if (ledgerChanged()) return warnLedgerChanged();
                await openGuardianSession(msClient.guardianClient, clientSigner, url);
                if (reloadedStale()) return { ok: true };
                if (ledgerChanged()) return warnLedgerChanged();
              }
              if (reloadedMs.accountId) await watchAccountNotes(mc, reloadedMs.accountId);
              if (reloadedStale()) return { ok: true };
              if (ledgerChanged()) return warnLedgerChanged();
              await runPostRegistrationRecovery({
                wasRegistrationRequired,
                hasAccountId: Boolean(reloadedMs.accountId),
                isCurrent: () => !reloadedStale() && !ledgerChanged(),
                readNonce: async () => (await mc.accounts.get(reloadedMs.accountId))?.nonce().asInt() ?? null,
                requestFunding: () => {
                  void requestAccountFundingRef.current(reloadedMs, { waitInBackground: true }).catch(() => {});
                },
                syncChain: async () => {
                  await mc.sync();
                  if (!reloadedStale() && !ledgerChanged()) setChainSyncs((n) => n + 1);
                },
                fetchPrivateNotes: () => fetchPrivateNotes(mc),
              });
              if (reloadedStale()) return { ok: true };
              if (ledgerChanged()) return warnLedgerChanged();
              if (wasRegistrationRequired) {
                const notes = await reloadedMs.getConsumableNotes();
                if (reloadedStale()) return { ok: true };
                if (ledgerChanged()) return warnLedgerChanged();
                setConsumableNotes(notes);
              }
              toast.success("Account loaded from Guardian");
            } catch (postCommitErr) {
              if (reloadedStale()) return { ok: true };
              if (ledgerChanged()) return warnLedgerChanged();
              const warning = breadCannotSignMessage(postCommitErr, breadLacksDedicatedRequests("auth", multisigGuardian(reloadedMs)))
                ?? `Account loaded from Guardian, but failed to finish setup: ${formatError(postCommitErr)}`;
              setError(warning);
              return { ok: true, warning };
            }
          } finally {
            if (!committed) {
              rollbackActiveMs();
              restoreConnecting();
            }
            if (guardianConnectRun.current === connectRun) setRegisteringOnGuardian(false);
          }
        } else {
          commitGuardianClient();
        }
        return { ok: true };
      } catch (err) {
        if (staleConnect()) {
          restoreConnecting();
          return { ok: false, error: "Account changed while connecting to Guardian." };
        }
        const msg = formatError(err);
        // Switching failed before anything was replaced: keep the working Guardian.
        if (multisigClient && url !== previousGuardianUrl) {
          setGuardianStatus("connected");
          return fail(`Could not connect to ${url}: ${msg}. Still using ${previousGuardianUrl}.`, false);
        }
        clientPartsRef.current = null;
        setGuardianStatus("error");
        setGuardianCommitment("");
        setGuardianPublicKey(undefined);
        return fail(`Failed to connect to Guardian: ${msg}`);
      } finally {
        opLock.current.release(lockId);
        setConnectingGuardian(false);
        setStartupGuardianConnecting(false);
      }
    },
    [midenClient, multisig, multisigClient, guardianUrl, signer, buildExternalParams, walletSource, activeScheme, refreshAccount, openGuardianSession, updateLabelBindings, pruneLabelBindings, breadLacksDedicatedRequests],
  );

  // Initialization. Starting the in-browser Miden client downloads and compiles
  // the SDK (tens of MB of WASM), so it can take a while on a first visit;
  // Create/Load wait for it (waitForClient) instead of failing.
  const connectToGuardianRef = useRef(connectToGuardian);
  connectToGuardianRef.current = connectToGuardian;
  const startClient = useCallback(async () => {
    if (startingClientRef.current) return;
    startingClientRef.current = true;
    const run = ++startupRunRef.current;
    setStartupBuilding(true);
    setStartupError(null);
    try {
      assertConfigured(CONFIG_ERRORS);
      // A retry after a Guardian failure keeps the client it already built: a
      // second client on the same store would leak the first, and a failed
      // second build could reset the store under it.
      // Asked once per start: the store check and the local-key check both need it.
      // The genesis is read whatever the node's version: which network this is
      // does not depend on the protocol generation. Only the store check, which
      // speaks the protocol, requires a supported version.
      let status: ReturnType<typeof readNodeStatus> | null = null;
      const nodeStatus = () => (status ??= readNodeStatus(MIDEN_RPC_URL));
      const nodeIdentity = () => nodeStatus().then(assertSupportedNode);
      void nodeStatus().then(
        (node) => setNodeNetwork(node.genesis.toLowerCase() === MAINNET_GENESIS ? "mainnet" : "other"),
        (reason) => {
          console.warn("Could not ask the node which network it is; the network badge shows this deployment's setting only.", reason);
          setNodeNetwork("unconfirmed");
        },
      );
      let client = midenClientRef.current;
      if (!client) {
        // Holds the store's shared lock from before it is opened, so another
        // tab's reset cannot run while this one starts (see clientStartup.ts).
        client = await startHoldingStoreLock({
          create: () => createMidenClient(),
          reset: () => resetStoreExclusively(MIDEN_DB_NAME),
          sdkVersion: MIDEN_SDK_VERSION,
          // The node URL and genesis identify the network: a domain that moved
          // networks keeps its IndexedDB, which the new network's node rejects.
          network: async () => `${MIDEN_RPC_URL} genesis ${(await nodeIdentity()).genesis}`,
          onReset: (reason, kind) => {
            console.warn(`Resetting the Miden client's local data: ${reason}.`);
            const notice = storeResetNotice(kind, MIDEN_NETWORK, OTHER_NETWORK_APP_URL);
            if (notice) setStoreResetNoticeText(notice);
          },
        });
        setMidenClient(client);
        midenClientRef.current = client;
      }

      // Local keys need no Guardian: set them up first, so a Guardian failure
      // does not leave the app without a signer once it reconnects. Unreadable
      // keys are reported, but do not stop start-up: other signers still work.
      let keyProblem: string | null = null;
      if (LOCAL_KEYS_ENABLED && !signerRef.current) {
        setGeneratingSigner(true);
        try {
          // The build's network label is a setting; ask the node which network this is.
          const genesis = process.env.NODE_ENV === "production"
            ? await nodeStatus().then((node) => node.genesis, () => null)
            : null;
          if (!localKeysAllowedOnNode({ nodeEnv: process.env.NODE_ENV, genesis })) {
            // Take local keys out of the menus, and off as the selected signer.
            setLocalKeysAvailable(false);
            setWalletSourceState((source) => (source === "local" ? "miden-wallet" : source));
            throw new Error(genesis
              ? "this deployment is connected to Miden mainnet, where browser-held keys are not allowed"
              : "the Miden node could not be asked which network this is");
          }
          // A retry that reaches the node after an earlier refusal offers local keys again.
          setLocalKeysAvailable(true);
          setSigner(await loadOrCreateSigner({ load: loadSignerKeys, create: initSigner, save: saveSignerKeys }));
        } catch (keyError) {
          keyProblem = formatError(keyError, "Local keys unavailable");
          toast.error(keyProblem);
        }
      }

      if (!(await waitUntilLockFree(opLock.current, () => startupRunRef.current !== run))) return;
      if (shouldRunStartupGuardianConnect({ hasClientParts: clientPartsRef.current !== null, hasActiveAccount: multisigRef.current !== null })) {
        const connected = await connectToGuardianRef.current(guardianUrlRef.current, client);
        if (startupRunRef.current === run) {
          if (!connected.ok) setStartupError(connected.error);
          // After connecting, which clears the account error.
          else if (keyProblem) setError(keyProblem);
        }
      } else if (shouldReconnectLoadedAccountOnStart({ hasClientParts: clientPartsRef.current !== null, hasActiveAccount: multisigRef.current !== null })) {
        // A failed reconnect to the same endpoint left the account loaded without a Guardian.
        const connected = await connectToGuardianRef.current(guardianUrlRef.current);
        if (startupRunRef.current === run) {
          if (!connected.ok) setStartupError(connected.error);
          else if (keyProblem) setError(keyProblem);
        }
      } else if (startupRunRef.current === run && keyProblem) {
        setError(keyProblem);
      }
    } catch (err) {
      if (startupRunRef.current === run) {
        const message = formatError(err, "Initialization failed");
        setStartupError(message);
        setError(message);
      }
    } finally {
      if (startupRunRef.current === run) {
        startingClientRef.current = false;
        setGeneratingSigner(false);
        setStartupBuilding(false);
      }
    }
  }, []);

  useEffect(() => {
    void startClient();
    // Start once on mount; retryClientStartup starts it again on demand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const requestAccountFunding = useCallback(
    async (targetMultisig?: Multisig, { waitInBackground = false } = {}): Promise<boolean> => {
      const account = targetMultisig ?? multisig;
      // The latest client: this may run from a click made during start-up.
      const liveClient = clientPartsRef.current?.midenClient ?? midenClient;
      if (!account || !liveClient) {
        throw new Error("The Miden client and multisig account must be ready before funding.");
      }

      fundingAccountId.current = account.accountId;
      const run = ++fundingRun.current;
      // Checked after every await: the user may have switched account, or a
      // newer attempt (Retry funding) may have taken over, meanwhile.
      const stillCurrent = () =>
        fundingRun.current === run &&
        fundingAccountId.current === account.accountId &&
        multisigRef.current?.accountId === account.accountId;
      const failureKey = account.accountId.toLowerCase();
      const failurePrefix = fundsOnRegistration(MIDEN_NETWORK) ? "Account funding failed" : "Node registration failed";
      // This runs in the background: a failure after the user switched away is
      // kept, and shown (with Retry funding) when the account is loaded again.
      const recordFailure = (message: string) => {
        fundingFailures.current.set(failureKey, message);
        if (multisigRef.current?.accountId !== account.accountId) {
          toast.error(`Account ${account.accountId.slice(0, 10)}…: ${message}`);
        }
      };
      if (invitationCodeRequired(MIDEN_NETWORK) && !invitationCodes.current.get(account.accountId)?.trim()) {
        setAccountFunding({ phase: "error", message: CODE_NEEDED, needsInvitationCode: true });
        return false;
      }
      setAccountFunding({ phase: "registering" });
      try {
        await registerAccountOnNode(liveClient, account.accountId, invitationCodes.current.get(account.accountId));
        fundingFailures.current.delete(failureKey);
        if (!stillCurrent()) return false;
        // Only testnet funds a new account on registration; elsewhere there is
        // no funding note to wait for.
        if (!fundsOnRegistration(MIDEN_NETWORK)) {
          setAccountFunding({ phase: "idle" });
          toast.success("Account registered on the network");
          return false;
        }
        // The funding note can take a few minutes to arrive. Wait for it in the
        // background when asked, so other work is not held up. The wait is
        // bounded (fundingWait.ts); the SDK queues these syncs with the user's
        // own calls, so polling cannot overlap them.
        const waitForNote = async () => {
          setAccountFunding({ phase: "waiting-for-note" });
          let feeFaucetHex: string | undefined;
          const outcome = await waitForFundingNote({
            isCurrent: stillCurrent,
            check: async () => {
              // The funding note is public: chain state is enough, without the
              // note transport fetch that sync() adds (and fails on).
              await liveClient.syncChain();
              // Known only once the store has synced (SDK feeFaucetId).
              if (!feeFaucetHex) {
                const feeFaucet = await liveClient.feeFaucetId();
                feeFaucetHex = feeFaucet.toString().toLowerCase();
                feeFaucet.free();
              }
              const notes = await account.getConsumableNotes();
              if (!stillCurrent()) return false;
              // Only when the list changed: a new array on every poll would
              // re-render every consumer of this context.
              setConsumableNotes((current) =>
                current.length === notes.length && current.every((n, i) => n.id === notes[i].id) ? current : notes);
              return notes.some(note => note.assets.some(asset =>
                asset.faucetId.toLowerCase() === feeFaucetHex && asset.amount > 0n));
            },
          });
          if (outcome !== "found" || !stillCurrent()) return false;
          setAccountFunding({ phase: "funding-available" });
          return true;
        };
        if (!waitInBackground) return await waitForNote();
        void waitForNote().catch((waitError) => {
          const message = formatError(waitError, failurePrefix);
          recordFailure(message);
          if (stillCurrent()) setAccountFunding({ phase: "error", message });
        });
        return false;
      } catch (fundingError) {
        const message = formatError(fundingError, failurePrefix);
        recordFailure(message);
        if (!stillCurrent()) return false;
        setAccountFunding({ phase: "error", message });
        throw fundingError;
      }
    },
    [midenClient, multisig],
  );
  requestAccountFundingRef.current = requestAccountFunding;

  const retryAccountFunding = useCallback(async () => {
    try {
      // False when superseded (e.g. the user switched account meanwhile).
      if (await requestAccountFunding()) toast.success("Funding note is ready to receive");
    } catch (fundingError) {
      toast.error(formatError(fundingError, "Account funding failed"));
    }
  }, [requestAccountFunding]);

  const registerWithInvitationCode = useCallback(async (code: string) => {
    const ms = multisig;
    const liveClient = clientPartsRef.current?.midenClient ?? midenClient;
    const trimmed = code.trim();
    if (!ms || !liveClient || !trimmed) return;
    try {
      // Checked with the node first where it can, like at create.
      await assertInvitationCodeValid(liveClient.accounts, trimmed);
      invitationCodes.current.set(ms.accountId, trimmed);
      await requestAccountFunding(ms, { waitInBackground: true });
    } catch (registrationError) {
      // Rejected: ask for the code again rather than retrying a bad one.
      invitationCodes.current.delete(ms.accountId);
      if (multisigRef.current !== ms) return;
      const message = operationErrorMessage(registrationError, (e) => formatError(e, "Node registration failed"));
      setAccountFunding({ phase: "error", message, needsInvitationCode: invitationCodeRequired(MIDEN_NETWORK) });
    }
  }, [multisig, midenClient, requestAccountFunding]);

  const handleCreate = useCallback(
    async (
      otherSignerCommitments: string[],
      threshold: number,
      procedureThresholds?: ProcedureThreshold[],
      signatureScheme: SignatureScheme = walletSource === "ledger" ? "ecdsa" : "falcon",
      options?: { invitationCode?: string },
    ) => {
      if (invitationCodeRequired(MIDEN_NETWORK) && !options?.invitationCode?.trim()) {
        const msg = "Enter the invitation code to register the account on this network.";
        setError(msg);
        throw new Error(msg);
      }
      if (!guardianUrlRef.current.trim()) {
        const msg = "Set NEXT_PUBLIC_GUARDIAN_ENDPOINT to a Guardian 0.18 endpoint on the same Miden network.";
        setError(msg);
        throw new Error(msg);
      }
      // Wait for start-up rather than failing a click that came in during it.
      if (creatingRef.current || loadingAccountRef.current || (opLock.current.holder !== null && opLock.current.holder !== "connect-guardian-startup")) {
        const msg = "Another account operation is still running; try again once it finishes.";
        throw new UserFacingError(msg);
      }
      const myStartRun = ++accountStartRun.current;
      const myCreateRun = ++createRun.current;
      let lockAcquired = false;
      commitCreating(true);
      try {
        let ready;
        try {
          ready = await waitForClient();
        } catch (startupErr) {
          if (createRun.current === myCreateRun) setError(formatError(startupErr));
          throw startupErr;
        }
        if (accountStartRun.current !== myStartRun) return false;
        if (!opLock.current.tryAcquire("create")) throw new UserFacingError("Another account operation is still running; try again once it finishes.");
        lockAcquired = true;
        const { multisigClient, guardianCommitment, midenClient } = ready;

        clearLoadedAccount();
        const run = accountSessionRun.current;
        let clientSigner: Signer | null = null;
        try {
        // A required invitation code is checked with the node first, so a
        // mistyped one is corrected before an account exists that cannot register.
        if (invitationCodeRequired(MIDEN_NETWORK)) {
          await assertInvitationCodeValid(midenClient.accounts, options?.invitationCode?.trim() ?? "");
          if (accountSessionRun.current !== run) return false;
        }
        setSigner((prev) =>
          prev ? { ...prev, activeScheme: signatureScheme } : prev,
        );
        let ackPublicKey = ready.guardianPublicKey ?? guardianPublicKeyRef.current;
        let accountGuardianCommitment = guardianCommitment;
        if (signatureScheme === "ecdsa") {
          const pubkeyResp =
            await multisigClient.guardianClient.getPubkey("ecdsa");
          if (accountSessionRun.current !== run) return false;
          if (!ackPublicKey) {
            ackPublicKey = pubkeyResp.pubkey;
            setGuardianPublicKey(pubkeyResp.pubkey);
          }
          accountGuardianCommitment = pubkeyResp.commitment;
          setGuardianCommitment(pubkeyResp.commitment);
        }

        const externalParams = buildExternalParams();
        clientSigner = createSigner(
          signerRef.current,
          signatureScheme,
          externalParams,
        );
        const signerCommitment =
          externalParams?.ledgerSigner?.commitment ??
          externalParams?.paraContext?.commitment ??
          externalParams?.midenWalletContext?.commitment ??
          clientSigner.commitment;

        const ms = await createMultisigAccount(
          multisigClient,
          signerCommitment,
          otherSignerCommitments,
          threshold,
          accountGuardianCommitment,
          clientSigner,
          ackPublicKey,
          procedureThresholds,
          signatureScheme,
        );
        const sessionChanged = accountSessionRun.current !== run;
        const ledgerChanged = walletSource === "ledger" && clientSigner !== latestLedgerSigner.current;
        if (sessionChanged || ledgerChanged) {
          const recovery = postCreateSessionChange({
            accountId: ms.accountId,
            hasLoadedAccount: multisigRef.current !== null,
            ledgerChanged,
          });
          if (recovery.shouldPersist && ms.accountId) {
            localStorage.setItem("currentWalletId", ms.accountId);
            localStorage.setItem("currentWalletSource", walletSource);
            localStorage.setItem("currentWalletScheme", signatureScheme);
            setWalletCookie(ms.accountId);
          }
          throw new UserFacingError(recovery.message);
        }
        commitMultisig(ms);
        if (options?.invitationCode?.trim()) invitationCodes.current.set(ms.accountId, options.invitationCode.trim());

        // Persist account ID so middleware allows dashboard access
        if (ms.accountId) {
          localStorage.setItem("currentWalletId", ms.accountId);
          localStorage.setItem("currentWalletSource", walletSource);
          localStorage.setItem("currentWalletScheme", signatureScheme);
          setWalletCookie(ms.accountId);
        }

        setRegisteringOnGuardian(true);
        let registeredOnGuardian = false;
        try {
          setGuardianRegistrationRequired(true);
          await ms.registerOnGuardian();
          registeredOnGuardian = true;
          if (multisigRef.current !== ms) return false;
          setGuardianRegistrationRequired(false);
          // Guardian grants sessions only to a cosigner: the first chance is now.
          await openGuardianSession(multisigGuardian(ms), clientSigner, guardianUrlRef.current);
          if (multisigRef.current !== ms) return false;
          if (midenClient && ms.accountId) {
            await watchAccountNotes(midenClient, ms.accountId);
            if (multisigRef.current !== ms) return false;
            // Node registration and the funding wait run in the background: a
            // slow node must not hold up creation (the account already exists
            // and is on Guardian). Failures show in the funding banner.
            void requestAccountFunding(ms, { waitInBackground: true }).catch(() => {});
            try {
              await midenClient.sync();
              if (multisigRef.current === ms) setChainSyncs((n) => n + 1);
            } catch {
              /* non-fatal */
            }
            if (multisigRef.current !== ms) return false;
            await fetchPrivateNotes(midenClient);
            if (multisigRef.current !== ms) return false;
          }
          const refreshed = await refreshAccount(ms);
          if (!refreshed || multisigRef.current !== ms) return false;
        } catch (guardianErr) {
          console.error("Guardian registration after create failed", guardianErr);
          const olderBreadMsg = breadCannotSignMessage(guardianErr, breadLacksDedicatedRequests("auth", multisigGuardian(ms)));
          if (multisigRef.current === ms) {
            setError(
              olderBreadMsg
                ? `${olderBreadMsg} The account was created locally; do not create it again. Load it after updating Bread or switching to Ledger.`
                : `${registeredOnGuardian ? "Registered on Guardian but failed to sync" : "Created but failed to register on Guardian"}: ${errorText(guardianErr) ?? "Unknown"}`,
            );
          }
          if (olderBreadMsg) return false;
        } finally {
          if (createRun.current === myCreateRun) setRegisteringOnGuardian(false);
        }
        return multisigRef.current === ms;
      } catch (err) {
        const message = operationErrorMessage(err, (e) =>
          walletSource !== "local"
            ? classifyWalletError(e, { breadLacksDedicatedRequests: breadLacksDedicatedRequests("auth", clientSigner) })
            : formatError(e, "Failed to create"));
        if (accountSessionRun.current === run) {
          setError(message);
        }
        if (walletSource !== "local" && !(err instanceof UserFacingError)) {
          throw new UserFacingError(message);
        }
        throw err;
      }
      } finally {
        if (lockAcquired) opLock.current.release("create");
        if (createRun.current === myCreateRun) commitCreating(false);
      }
    },
    [
      waitForClient,
      clearLoadedAccount,
      commitMultisig,
      commitCreating,
      refreshAccount,
      guardianUrl,
      walletSource,
      buildExternalParams,
      breadLacksDedicatedRequests,
      requestAccountFunding,
      openGuardianSession,
    ],
  );

  const handleLoad = useCallback(
    async (accountId: string, signatureScheme: SignatureScheme = walletSource === "ledger" ? "ecdsa" : "falcon") => {
      if (!guardianUrlRef.current.trim()) {
        const msg = "Set NEXT_PUBLIC_GUARDIAN_ENDPOINT to a Guardian 0.18 endpoint on the same Miden network.";
        setError(msg);
        throw new Error(msg);
      }
      // Wait for start-up rather than failing a click that came in during it.
      if (creatingRef.current || loadingAccountRef.current || (opLock.current.holder !== null && opLock.current.holder !== "connect-guardian-startup")) {
        const msg = "Another account operation is still running; try again once it finishes.";
        throw new UserFacingError(msg);
      }
      const myStartRun = ++accountStartRun.current;
      const myLoadRun = ++loadRun.current;
      let lockAcquired = false;
      commitLoadingAccount(true);
      try {
        let ready;
        try {
          ready = await waitForClient();
        } catch (startupErr) {
          if (loadRun.current === myLoadRun) setError(formatError(startupErr));
          throw startupErr;
        }
        if (accountStartRun.current !== myStartRun) return false;
        if (!opLock.current.tryAcquire("load")) throw new UserFacingError("Another account operation is still running; try again once it finishes.");
        lockAcquired = true;
        const { multisigClient, midenClient } = ready;

        let normalizedId = accountId;
        if (!normalizedId.startsWith("0x")) {
          normalizedId = `0x${normalizedId}`;
        }

        clearLoadedAccount();
        const run = accountSessionRun.current;
        let clientSigner: Signer | null = null;
        try {
        setSigner((prev) =>
          prev ? { ...prev, activeScheme: signatureScheme } : prev,
        );

        const externalParams = buildExternalParams();
        const createdSigner = createSigner(
          signerRef.current,
          signatureScheme,
          externalParams,
        );
        clientSigner = createdSigner;

        // The Guardian session first (none on a reload, at most one approval),
        // so the load's own Guardian requests need no wallet: on Ledger they
        // would otherwise queue behind the grant on the device.
        await openGuardianSession(multisigClient.guardianClient, createdSigner, guardianUrlRef.current);
        if (accountSessionRun.current !== run) return false;

        let pendingRegistration = false;
        const ms = await loadMultisigAccount(
          multisigClient,
          normalizedId,
          createdSigner,
        ).catch(async (err: unknown) => {
          if (!(err instanceof GuardianHttpError) || err.code !== "account_not_found" || !midenClient) throw err;
          const pending = await loadPendingMultisigAccount(multisigClient, midenClient, normalizedId, createdSigner);
          pendingRegistration = true;
          if (accountSessionRun.current === run) setGuardianRegistrationRequired(true);
          return pending;
        });
        if (accountSessionRun.current !== run) return false;
        if (walletSource === "ledger" && createdSigner !== latestLedgerSigner.current) throw new Error("Ledger session changed; load the account again.");
        commitMultisig(ms);

        // Persist account ID so middleware allows dashboard access
        if (ms.accountId) {
          localStorage.setItem("currentWalletId", ms.accountId);
          localStorage.setItem("currentWalletSource", walletSource);
          localStorage.setItem("currentWalletScheme", signatureScheme);
          setWalletCookie(ms.accountId);
        }

        if (pendingRegistration) {
          setError("This account is saved locally but is not registered on Guardian. Retry Guardian registration.");
          return true;
        }

        if (midenClient && ms.accountId) {
          await watchAccountNotes(midenClient, ms.accountId);
          if (multisigRef.current !== ms) return false;
          try {
            await midenClient.sync();
            if (multisigRef.current === ms) setChainSyncs((n) => n + 1);
          } catch {
            /* non-fatal */
          }
          if (multisigRef.current !== ms) return false;
          await fetchPrivateNotes(midenClient);
          if (multisigRef.current !== ms) return false;
        }

        const refreshed = await refreshAccount(ms);
        return Boolean(refreshed && multisigRef.current === ms);
      } catch (err) {
        console.error("Loading the account failed", err);
        const olderBreadMsg = err instanceof UserFacingError
          ? null
          : breadCannotSignMessage(err, breadLacksDedicatedRequests("auth", clientSigner));
        if (accountSessionRun.current === run) {
          if (err instanceof GuardianHttpError && err.code === "account_not_found") {
            setGuardianRegistrationRequired(true);
          }
          setError(operationErrorMessage(err, (e) => {
            if (olderBreadMsg) return olderBreadMsg;
            const message = errorText(e) ?? "Unknown";
            return message.includes("404") || message.includes("not found")
              ? "Account not found on Guardian"
              : `Failed to load: ${message}`;
          }));
        }
        throw olderBreadMsg && !(err instanceof UserFacingError) ? new UserFacingError(olderBreadMsg) : err;
      }
      } finally {
        if (lockAcquired) opLock.current.release("load");
        if (loadRun.current === myLoadRun) commitLoadingAccount(false);
      }
    },
    [
      waitForClient,
      clearLoadedAccount,
      commitMultisig,
      commitLoadingAccount,
      refreshAccount,
      guardianUrl,
      walletSource,
      buildExternalParams,
      breadLacksDedicatedRequests,
      openGuardianSession,
    ],
  );

  // Auto-load saved account after initialization completes
  const autoLoadAttemptedRef = useRef(false);
  useEffect(() => {
    if (autoLoadAttemptedRef.current) return;
    if (!multisigClient || !guardianCommitment) return;

    const savedId = localStorage.getItem("currentWalletId");
    if (!savedId) return;
    // Just created or loaded in this session, or an account operation is already running:
    // reloading would replace the account (and cancel work bound to it, such as the funding wait).
    if (
      multisigRef.current !== null
      || creatingRef.current
      || loadingAccountRef.current
      || opLock.current.holder !== null
    ) {
      const deferringForLock =
        multisigRef.current === null
        && !creatingRef.current
        && !loadingAccountRef.current
        && (opLock.current.holder === "connect-wallet" || opLock.current.holder === "connect-guardian-startup");
      if (!deferringForLock) autoLoadAttemptedRef.current = true;
      return;
    }

    const savedSource = localStorage.getItem(
      "currentWalletSource",
    ) as WalletSource | null;
    const savedScheme = localStorage.getItem(
      "currentWalletScheme",
    ) as SignatureScheme | null;

    if (savedSource === "ledger" || walletSource === "ledger") return;
    if ((savedSource ?? walletSource) === "local" && (!LOCAL_KEYS_ENABLED || !signer)) return;
    if (savedSource === "para" && !paraSession.connected) return;
    if (savedSource === "miden-wallet" && !midenWalletSession.connected) return;

    if (savedSource && savedSource !== walletSource) {
      setWalletSource(savedSource);
      return;
    }

    const timer = setTimeout(() => {
      if (
        autoLoadAttemptedRef.current
        || multisigRef.current !== null
        || creatingRef.current
        || loadingAccountRef.current
        || opLock.current.holder !== null
      ) {
        const deferringForLock =
          multisigRef.current === null
          && !creatingRef.current
          && !loadingAccountRef.current
          && (opLock.current.holder === "connect-wallet" || opLock.current.holder === "connect-guardian-startup");
        if (!deferringForLock) autoLoadAttemptedRef.current = true;
        return;
      }
      autoLoadAttemptedRef.current = true;
      handleLoad(savedId, savedScheme ?? "falcon").catch(() => { /* reported through `error` */ });
    }, 100);
    return () => clearTimeout(timer);
  }, [
    setWalletSource,
    multisigClient,
    signer,
    guardianCommitment,
    handleLoad,
    paraSession.connected,
    midenWalletSession.connected,
    walletSource,
    accountOperationBusy,
  ]);

  // Internal unlocked sync: callers either hold `opLock` or go through `handleSync`.
  const syncAccount = useCallback(async (ms: Multisig) => {
    if (!midenClient) return;

    setSyncingState(true);
    setError(null);
    setPendingCandidateWarning(null);
    try {
      if (ms.accountId) {
        await watchAccountNotes(midenClient, ms.accountId);
        if (multisigRef.current !== ms) return;
      }
      // Guardian's account state is synced even when the chain sync fails
      // (e.g. the note transport is down): proposals are labelled with this
      // state's nonce, and a stale one would reuse a nonce already taken.
      let chainError: unknown = null;
      try {
        await midenClient.sync();
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await midenClient.sync().catch((err: unknown) => { chainError = err; });
      }
      if (multisigRef.current !== ms) return;
      if (!chainError) setChainSyncs((n) => n + 1);
      if (!chainError) {
        await fetchPrivateNotes(midenClient);
        if (multisigRef.current !== ms) return;
      }

      const state = await retryIfSessionDied(() => ms.syncState()).catch((err: unknown) => {
        if (multisigRef.current === ms && err instanceof GuardianHttpError && err.code === "account_not_found") {
          setGuardianRegistrationRequired(true);
        }
        throw err;
      });
      if (multisigRef.current !== ms) return;
      syncNonceAndLabelChecks(ms);
      setGuardianRegistrationRequired(false);
      const refreshed = await refreshAccount(ms, state);
      if (refreshed && multisigRef.current === ms) {
        pruneLabelBindings(refreshed.proposals);
        refreshOnChainHistoryRef.current();
      }
      if (chainError) throw chainError;
    } catch (err) {
      if (multisigRef.current !== ms) return;
      const message = errorText(err) ?? "";
      if (await handleLocalStateAhead(ms, message)) {
        setError(null);
      } else if (multisigRef.current === ms) {
        setError(
          breadCannotSignMessage(err, breadLacksDedicatedRequests("auth", multisigGuardian(ms)))
            ?? formatError(err, "Sync failed"),
        );
      }
    } finally {
      setSyncingState(false);
    }
  }, [midenClient, refreshAccount, handleLocalStateAhead, syncNonceAndLabelChecks, pruneLabelBindings, breadLacksDedicatedRequests]);

  const handleSync = useCallback(async () => {
    const ms = multisigRef.current;
    if (!ms || !midenClient) return;
    if (creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire("sync")) return;
    try {
      await syncAccount(ms);
    } finally {
      opLock.current.release("sync");
    }
  }, [midenClient, syncAccount]);

  const retryGuardianRegistration = useCallback(async () => {
    const ms = multisigRef.current;
    if (!ms || !midenClient || !guardianRegistrationRequired || registrationRetryInProgress.current) return;
    if (walletSource === "ledger" && !ledger.signer) {
      setError("Reconnect the Ledger signer before retrying Guardian registration.");
      return;
    }
    if (creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire("register")) return;

    registrationRetryInProgress.current = true;
    setRegisteringOnGuardian(true);
    setError(null);
    try {
      const signerAtStart = ledger.signer;
      const result = await runRegistrationRetry({
        register: () => ms.registerOnGuardian(),
        sessionUnchanged: () => walletSource !== "ledger" || signerAtStart === latestLedgerSigner.current,
        registerNoteTag: () => registerAccountNoteTag(midenClient, ms.accountId),
        // Node registration and the funding note run in the background, like at
        // create. An account already on chain was registered before: skip it.
        requestFunding: async () => {
          const account = await midenClient.accounts.get(ms.accountId);
          if (account && account.nonce().asInt() !== 0n) return;
          void requestAccountFunding(ms, { waitInBackground: true }).catch(() => {});
        },
        sync: () => syncAccount(ms),
      });
      if (multisigRef.current === ms) {
        if (result.registered) setGuardianRegistrationRequired(false);
        if (result.error) {
          setError(
            breadCannotSignMessage(result.error, breadLacksDedicatedRequests("auth", multisigGuardian(ms)))
              ?? formatError(result.error, "Guardian registration recovery failed"),
          );
        }
      }
    } finally {
      opLock.current.release("register");
      registrationRetryInProgress.current = false;
      setRegisteringOnGuardian(false);
    }
  }, [midenClient, guardianRegistrationRequired, walletSource, ledger.signer, requestAccountFunding, syncAccount, breadLacksDedicatedRequests]);

  // Re-sync (which re-verifies every proposal), then report this proposal's result.
  const retryProposalVerification = useCallback(
    async (proposalId: string) => {
      const ms = multisigRef.current;
      if (!ms || !midenClient) return;
      if (creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire("verify-retry")) {
        toast.info("Another account operation is still running; try again once it finishes.");
        return;
      }
      try {
        await syncAccount(ms);
        if (multisigRef.current !== ms) return;
        const proposal = ms.listProposals().find((item) => item.id === proposalId);
        if (!proposal) {
          toast.info("The proposal is no longer on Guardian.");
        } else if (proposal.verification.status === "failed") {
          toast.error(`Still not verified: ${proposal.verification.message}`);
        } else if (proposal.verification.status === "verified") {
          toast.success("Proposal verified");
        }
      } finally {
        opLock.current.release("verify-retry");
      }
    },
    [midenClient, syncAccount],
  );

  useEffect(() => {
    for (const proposal of proposals) {
      if (
        proposal.verification.status === "verified"
        || proposal.verification.status === "failed" && !proposal.verification.retryable
        || proposal.status === "finalized"
      ) {
        automaticVerificationRetries.current.delete(proposal.id);
      }
    }

    // Only proposals that can still execute: one discarded here or outdated is not worth a sync.
    if (!multisig || !midenClient || accountOperationBusy || opLock.current.holder !== null || walletSource === "ledger") return;
    const live = liveProposals(proposals, dismissedProposalIds, accountNonce);
    const retryable = proposalsToVerify(live, automaticVerificationRetries.current);
    if (retryable.length === 0) return;

    retryable.forEach((proposal) => automaticVerificationRetries.current.add(proposal.id));
    void handleSync();
  }, [multisig, midenClient, handleSync, proposals, dismissedProposalIds, accountNonce, accountOperationBusy, walletSource]);

  /** On a 409, ask Guardian which open proposal holds the lock and since when. */
  const inspectAccountLock = useCallback(async (ms: Multisig) => {
    const stillCurrent = () => multisigRef.current === ms;
    let proposals: Proposal[];
    try {
      proposals = await ms.syncProposals();
    } catch {
      proposals = ms.listProposals();
    }
    const lookup = await findLockedCandidate(ms, proposals);
    if (!stillCurrent()) return;
    if (lookup.kind === "found") {
      setLockedCandidate({ ...lookup.candidate, accountId: ms.accountId });
      setPendingCandidateWarning(null);
    } else if (lookup.kind === "none") {
      setLockedCandidate(null);
      setPendingCandidateWarning(
        "Guardian reported a pending execution for this account that is no longer pending. Sync and try again.",
      );
    } else {
      setLockedCandidate(null);
      setPendingCandidateWarning(
        "Another execution holds this account's lock and Guardian could not be asked which one. " +
          "Guardian releases stale locks automatically within about 20 minutes; try again then.",
      );
    }
  }, []);

  /**
   * The one contract every proposal handler follows: resolves with the created
   * proposal, or rejects after reporting why. Success UI must only run after it
   * resolves. A transient Guardian failure while submitting is retried with the
   * same data (see proposalSubmission.ts); a 409 shows the account's lock.
   */
  const runProposalCreation = useCallback(
    async <T,>(label: string, create: (ms: Multisig) => Promise<T>): Promise<T> => {
      const ms = multisigRef.current;
      if (!ms) throw new Error("Load an account first");
      const lockId = "create-proposal";
      if (creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire(lockId)) {
        throw new UserFacingError("Another account operation is still running; try again once it finishes.");
      }
      setCreatingProposal(true);
      setError(null);
      setPendingCandidateWarning(null);
      try {
        await ensurePrivateNotesClearRef.current(ms);
        if (multisigRef.current !== ms) throw new UserFacingError("Account changed while creating proposal.");
        // Bring the client to the chain tip first. Building a proposal executes
        // the transaction, which loads foreign accounts (the fee faucet) at the
        // store's sync height, and the node prunes that state after about 50
        // blocks: a tab left unsynced for a few minutes otherwise fails with
        // "before_foreign_load". The multisig client syncs before executing a
        // proposal, but not before creating one.
        const liveClient = clientPartsRef.current?.midenClient ?? midenClient;
        if (liveClient) {
          // Once more on a transient failure, as the multisig client does.
          await liveClient.syncChain().catch(async () => {
            await new Promise((resolve) => setTimeout(resolve, 500));
            await liveClient.syncChain();
          });
          if (multisigRef.current !== ms) throw new UserFacingError("Account changed while creating proposal.");
        }
        // And to Guardian's account state: 0.18.1 labels a proposal with the
        // local account's nonce + 1, so a tab that missed another cosigner's
        // execute would label it with a nonce already taken, and it could
        // never execute.
        await retryIfSessionDied(() => ms.syncState());
        if (multisigRef.current !== ms) throw new UserFacingError("Account changed while creating proposal.");
        syncNonceAndLabelChecks(ms);
        const created = await create(ms);
        if (multisigRef.current === ms) {
          setProposals({ accountId: ms.accountId, list: ms.listProposals() });
          pruneLabelBindings(ms.listProposals());
        }
        toast.success(`${label} proposal created`);
        return created;
      } catch (err) {
        const pendingCandidate = isPendingCandidateError(err);
        const lacksAuth = breadLacksDedicatedRequests("auth", multisigGuardian(ms));
        const olderBreadMsg = pendingCandidate || err instanceof UserFacingError
          ? null
          : breadCannotSignMessage(err, lacksAuth);
        if (multisigRef.current === ms) {
          if (pendingCandidate) {
            await inspectAccountLock(ms);
          } else {
            setError(operationErrorMessage(err, (e) =>
              olderBreadMsg ?? describeExecutionError(e, `Failed to create the ${label.toLowerCase()} proposal`)));
          }
        }
        throw olderBreadMsg && !pendingCandidate && !(err instanceof UserFacingError)
          ? new UserFacingError(olderBreadMsg)
          : err;
      } finally {
        opLock.current.release(lockId);
        setCreatingProposal(false);
      }
    },
    [midenClient, inspectAccountLock, syncNonceAndLabelChecks, pruneLabelBindings, breadLacksDedicatedRequests],
  );

  const handleCreateAddSignerProposal = useCallback(
    async (commitment: string, increaseThreshold: boolean) => {
      let normalizedCommitment: string;
      try {
        normalizedCommitment = normalizeCommitment(commitment);
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : "Invalid commitment";
        setError(message);
        throw new Error(message);
      }
      await runProposalCreation("Add signer", (ms) =>
        ms.createAddSignerProposal(normalizedCommitment, {
          newThreshold: increaseThreshold ? ms.threshold + 1 : undefined,
        }),
      );
    },
    [runProposalCreation],
  );

  const handleCreateRemoveSignerProposal = useCallback(
    async (signerToRemove: string, newThreshold?: number) => {
      await runProposalCreation("Remove signer", (ms) =>
        ms.createRemoveSignerProposal(signerToRemove, { newThreshold }),
      );
    },
    [runProposalCreation],
  );

  const handleCreateChangeThresholdProposal = useCallback(
    async (newThreshold: number) => {
      await runProposalCreation("Change threshold", (ms) => ms.createChangeThresholdProposal(newThreshold));
    },
    [runProposalCreation],
  );

  const handleCreateProcedureThresholdProposal = useCallback(
    async (procedure: ProcedureName, threshold: number) => {
      await runProposalCreation("Procedure threshold", (ms) =>
        ms.createUpdateProcedureThresholdProposal(procedure, threshold),
      );
    },
    [runProposalCreation],
  );

  const handleCreateConsumeNotesProposal = useCallback(
    async (noteIds: string[]) => {
      const selectedNotes = consumableNotes.filter((n) => noteIds.includes(n.id));
      try {
        await runProposalCreation("Receive", async (ms) => {
          if (midenClient) await logReceiveFunding(midenClient, ms, selectedNotes);
          return ms.createConsumeNotesProposal(noteIds);
        });
      } catch (err) {
        diagnosticLog('receive.FAIL', { accountId: multisig?.accountId, noteIds, error: diagnosticError(err) });
        throw err;
      }
      if (accountFunding.phase === "funding-available") {
        setAccountFunding({ phase: "idle" });
      }
    },
    [accountFunding.phase, multisig, consumableNotes, midenClient, runProposalCreation],
  );

  const handleCreateP2idProposal = useCallback(
    async (recipientId: string, faucetId: string, amount: bigint) => {
      await runProposalCreation("Send", (ms) => ms.createP2idProposal(recipientId, faucetId, amount));
    },
    [runProposalCreation],
  );

  const handleCreateAdminProposal = useCallback(
    async (
      recipe: Omit<AdminRecipe, "saltHex" | "boundBlockNum" | "noteIdHex"> &
        Partial<Pick<AdminRecipe, "saltHex" | "boundBlockNum">>,
    ) => {
      await runProposalCreation(`${profileOf(recipeTarget(recipe)).labels.contractShort} ${recipe.action}`, async (ms) => {
        if (!midenClient) throw new Error("Load an account first");
        // The note is built for the recipe's sender: it must be the multisig proposing it.
        assertProposalSender(recipe, ms.accountId);
        const draft: AdminRecipe = {
          ...recipe,
          saltHex: recipe.saltHex ?? "",
          boundBlockNum: recipe.boundBlockNum ?? 0,
        };
        const built = await buildAdminTransactionRequest(midenClient, draft);
        const noteIdHex = resolveAdminNoteId(built.recipe);
        return createAdminProposalWith(ms, built, noteIdHex);
      });
    },
    [runProposalCreation, midenClient],
  );

  const handleDirectAdminAction = useCallback(
    async (recipe: Omit<AdminRecipe, "saltHex" | "boundBlockNum" | "noteIdHex">): Promise<string> => {
      const outcome = await runAccountAction("direct-admin", async () => {
        if (walletSource !== "miden-wallet" || !midenWalletSession.connected || !midenWalletSession.address) {
          throw new Error("Connect Bread first");
        }
        const built = await buildDirectAdminTransactionRequest({ ...recipe, saltHex: "", boundBlockNum: 0 });
        return submitDirectAdminAction(midenWalletAdapter, midenWalletSession.address, built);
      }, { silent: true });
      if (!outcome.ok) throw new UserFacingError("Finish or cancel the current account operation before submitting.");
      return outcome.value;
    },
    [runAccountAction, walletSource, midenWalletSession, midenWalletAdapter],
  );

  // Creates the private send proposal only. The note is delivered after the
  // transaction lands (the note transport needs its inclusion proof): see
  // handleExecuteProposal and the private-note guard (privateNoteGuard.ts),
  // which blocks the account until it is delivered or consumed.
  const handleSendPrivateNote = useCallback(
    async (recipientId: string, faucetId: string, amount: bigint) => {
      if (creatingRef.current || loadingAccountRef.current || opLock.current.holder !== null)
        throw new UserFacingError("Finish or cancel the current account operation before creating a proposal.");
      const run = ++privateSendRunRef.current;
      const startMs = multisigRef.current;
      setPrivateSendProgress({ step: "creating-proposal", totalNotes: 0, relayedNotes: 0 });
      try {
        await runProposalCreation("Private send", (ms) =>
          ms.createP2idProposal(recipientId, faucetId, amount, { noteType: NoteType.Private }),
        );
        if (privateSendRunRef.current === run) {
          setPrivateSendProgress(multisigRef.current === startMs ? (prev) => ({ ...prev, step: "done" }) : IDLE_PRIVATE_SEND);
        }
      } catch (err) {
        if (privateSendRunRef.current === run) {
          const message = errorText(err) ?? "Unknown error";
          setPrivateSendProgress(multisigRef.current === startMs ? (prev) => ({ ...prev, step: "error", error: message }) : IDLE_PRIVATE_SEND);
        }
        throw err;
      }
    },
    [runProposalCreation],
  );

  const resetPrivateSendProgress = useCallback(() => {
    privateSendRunRef.current += 1;
    setPrivateSendProgress(IDLE_PRIVATE_SEND);
  }, []);

  const handleCreateSwitchGuardianProposal = useCallback(
    async (newEndpoint: string, newPubkey: string) => {
      // Checked before the lock check and sync, which on Ledger cost approvals.
      const problem = deployedGuardianUrlProblem(newEndpoint);
      if (problem) {
        setError(problem);
        throw new UserFacingError(problem);
      }
      const endpoint = normalizeGuardianUrl(newEndpoint) ?? newEndpoint;
      await runProposalCreation("Switch Guardian", (ms) => ms.createSwitchGuardianProposal(endpoint, newPubkey));
    },
    [runProposalCreation],
  );

  // An admin proposal's description is its label, which the proposer writes and the multisig
  // client cannot check. Signing one is refused until the recipe in the label has been rebuilt
  // and shown to produce exactly the transaction being signed. Always checked afresh here.
  const assertLabelVerified = useCallback(
    async (ms: Multisig, proposal: Proposal) => {
      if (proposal.metadata.proposalType !== "custom") return;
      if (!midenClient) throw new UserFacingError("The Miden client is not ready, so this proposal cannot be checked before signing.");
      const startScope = labelCheckScope(ms.accountId);
      const startGen = labelCheckGen.current;
      const key = normalizeProposalId(proposal.id);
      const binding = await labelCheckQueueRef.current.run(() =>
        verifyAdminLabel(proposal, ms.accountId, (recipe) => deriveAdminCommitment(midenClient, ms.accountId, recipe)),
      );
      if (startGen === labelCheckGen.current && labelCheckScope(multisigRef.current?.accountId) === startScope) {
        const prev = lookupLabelBinding(labelBindingsRef.current, key);
        const merged = mergeLabelBinding(prev, binding, "foreground");
        if (merged !== prev && (merged.status === "verified" || merged.status === "mismatch" || merged.status === "unreadable")) {
          checkedLabelsRef.current.set(key, proposal.metadata.rawProposalType);
        }
        updateLabelBindings({ ...labelBindingsRef.current, [key]: merged });
      }
      if (binding.status !== "verified") throw new UserFacingError(binding.message);
    },
    [midenClient, updateLabelBindings],
  );

  // The same check in the background, so the lists show a description only once it is verified.
  // One proposal at a time, and never while an operation runs: the rebuild executes in the VM.
  const labelCheckQueueRef = useRef(createSerialQueue());
  // Bumped when a check ends, so the effect takes the next one even if nothing else changed (a
  // result dropped for an account that was left, for one).
  const [labelCheckDone, setLabelCheckDone] = useState(0);
  // Results belong to the account, not to the Multisig object: an execute reloads the same
  // account into a new object, and what was checked stays checked.
  const labelScope = labelCheckScope(multisig?.accountId);
  useEffect(() => {
    labelCheckGen.current += 1;
    checkedLabelsRef.current.clear();
    updateLabelBindings({});
  }, [labelScope, updateLabelBindings]);
  useEffect(() => {
    if (
      !multisig
      || !midenClient
      || accountOperationBusy
      || opLock.current.holder !== null
      || labelCheckQueueRef.current.busy
      || accountNonce === null
      || !proposalsAccountId
      || labelCheckScope(proposalsAccountId) !== labelCheckScope(multisig.accountId)
    ) {
      return;
    }
    const next = openProposals(proposals, dismissedProposalIds)
      .find((p) => labelBindingDue(p, accountNonce) && !Object.hasOwn(labelBindingsRef.current, normalizeProposalId(p.id)));
    if (!next) return;
    const nextKey = normalizeProposalId(next.id);
    const startGen = labelCheckGen.current;
    const startNonce = accountNonceRef.current;
    const startScope = labelCheckScope(multisig.accountId);
    updateLabelBindings({ ...labelBindingsRef.current, [nextKey]: { status: "checking" } });
    void labelCheckQueueRef.current.run(() =>
      verifyAdminLabel(next, multisig.accountId, (recipe) => deriveAdminCommitment(midenClient, multisig.accountId, recipe)),
    )
      .then((binding) => {
        const action = resolveBackgroundLabelResult({
          startGen,
          currentGen: labelCheckGen.current,
          startScope,
          currentScope: labelCheckScope(multisigRef.current?.accountId),
          startNonce,
          currentNonce: accountNonceRef.current,
          status: binding.status,
        });
        if (action === "drop") return;
        if (action === "retry") {
          if (labelBindingsRef.current[nextKey]?.status !== "checking") return;
          const rest = { ...labelBindingsRef.current };
          delete rest[nextKey];
          checkedLabelsRef.current.delete(nextKey);
          updateLabelBindings(rest);
          return;
        }
        const prev = lookupLabelBinding(labelBindingsRef.current, nextKey);
        const merged = mergeLabelBinding(prev, binding, "background");
        if (merged !== prev && (merged.status === "verified" || merged.status === "mismatch" || merged.status === "unreadable")) {
          checkedLabelsRef.current.set(nextKey, next.metadata.proposalType === "custom" ? next.metadata.rawProposalType : undefined);
        }
        updateLabelBindings({ ...labelBindingsRef.current, [nextKey]: merged });
      })
      .finally(() => {
        setLabelCheckDone((n) => n + 1);
      });
  }, [multisig, midenClient, proposals, proposalsAccountId, dismissedProposalIds, accountNonce, accountOperationBusy, labelCheckDone, updateLabelBindings]);

  const handleSignProposal = useCallback(
    async (proposalId: string) => {
      const ms = multisigRef.current;
      if (!ms) throw new UserFacingError("No account is loaded; proposal was not signed.");
      const lockId = `sign:${proposalId}`;
      const current = () => multisigRef.current === ms;
      // Synchronous: two clicks in one tick both see the state from before either started, and
      // sequential batch signing advances in a microtask before React re-renders `accountOperationBusy`.
      await withProposalSignLock(
        opLock.current,
        lockId,
        {
          isBlocked: () => creatingRef.current || loadingAccountRef.current,
          isCurrent: current,
          busyError: () => new UserFacingError("Another account operation is still running; sign again once it finishes."),
          changedError: () => new UserFacingError("Account changed while signing; proposal was not signed."),
        },
        async () => {
          setSigningProposal(proposalId);
          setError(null);
          let authPhase: "auth" | "proposal" = "auth";
          try {
            // Checked on the cached proposal first: the lock check and the sync
            // below are signed Guardian requests (device approvals on Ledger).
            const cached = ms.listProposals().find((proposal) => proposal.id === proposalId);
            const blockedSwitch = cached && switchGuardianProblem(cached);
            if (blockedSwitch) throw new UserFacingError(blockedSwitch);
            await ensurePrivateNotesClearRef.current(ms);
            if (multisigRef.current !== ms) throw new UserFacingError("Account changed while signing; proposal was not signed.");
            const synced = await ms.syncProposals();
            if (current()) {
              setProposals({ accountId: ms.accountId, list: synced });
              pruneLabelBindings(synced);
            }
            else throw new UserFacingError("Account changed while signing; proposal was not signed.");
            const fresh = synced.find((proposal) => proposal.id === proposalId);
            if (!fresh) throw new Error("Proposal no longer exists on Guardian.");
            const unreachable = switchGuardianProblem(fresh);
            if (unreachable) throw new UserFacingError(unreachable);
            const action = getProposalActionState(fresh, detectedConfig, activeCommitment, 0, accountNonceRef.current);
            if (action.action !== "sign") {
              throw new Error(action.statusLabel);
            }
            await assertLabelVerified(ms, fresh);
            if (multisigRef.current !== ms) throw new UserFacingError("Account changed while signing; proposal was not signed.");
            authPhase = "proposal";
            await ms.signProposal(proposalId);
            if (current()) {
              setProposals({ accountId: ms.accountId, list: ms.listProposals() });
              pruneLabelBindings(ms.listProposals());
            }
          } catch (err) {
            const lacksAuth = breadLacksDedicatedRequests("auth", multisigGuardian(ms));
            const lacks = authPhase === "auth" || hasGuardianHttpError(err)
              ? lacksAuth
              : lacksAuth || breadLacksDedicatedRequests("proposal", ms);
            const message = operationErrorMessage(err, (e) =>
              walletSource !== "local"
                ? classifyWalletError(e, { breadLacksDedicatedRequests: lacks })
                : `Failed to sign: ${errorText(e) ?? "Unknown"}`);
            // A failure on an account no longer loaded is not this account's error.
            if (current()) setError(message);
            if (walletSource !== "local" && !(err instanceof UserFacingError)) {
              throw new UserFacingError(message);
            }
            throw err;
          } finally {
            setSigningProposal((now) => (now === proposalId ? null : now));
          }
        },
      );
    },
    [activeCommitment, detectedConfig, walletSource, assertLabelVerified, pruneLabelBindings, breadLacksDedicatedRequests],
  );

  const loadedAccountId = multisig?.accountId ?? null;

  // Locally-dismissed (cancelled) proposal ids, per account. The Guardian has no delete-proposal
  // API, so a stuck proposal that will never execute is hidden client-side; the account lock, if
  // any, is released via abandonCandidate in handleCancelProposal.
  useEffect(() => {
    if (!loadedAccountId || typeof window === "undefined") {
      setDismissedProposalIds(new Set());
      return;
    }
    try {
      const raw = window.localStorage.getItem(`dismissedProposals:${loadedAccountId}`);
      setDismissedProposalIds(new Set<string>(raw ? (JSON.parse(raw) as string[]) : []));
    } catch {
      setDismissedProposalIds(new Set());
    }
  }, [loadedAccountId]);

  // Fold every observed proposal into the durable per-account history (which
  // outlives Guardian's prune-on-execute), and surface it newest-first. Loading
  // an account with an empty proposal list still refreshes from storage, so
  // prior history shows immediately.
  useEffect(() => {
    if (!loadedAccountId) {
      setProposalHistory([]);
      return;
    }
    const observed = observedProposalsFor(loadedAccountId, proposalsAccountId, proposals);
    const map = recordObserved(loadedAccountId, observed, Date.now(), verifiedLabels, extractProposalOutputNoteIds);
    setProposalHistory(historyEntries(map));
  }, [proposals, proposalsAccountId, loadedAccountId, verifiedLabels]);

  // The account's on-chain history from the node. Besides feeding the History page, it is the
  // one record of execution that does not depend on which browser pressed Execute: a custom
  // (admin) proposal is never reported finalized by Guardian, so a proposal executed elsewhere
  // would otherwise sit in this browser's history as "pending" forever. Any pending proposal
  // whose admin note is on chain is marked executed here, with the transaction that carried it.
  // The chain's fee faucet is known once the client has synced; asked again after each sync until it is.
  useEffect(() => {
    if (!midenClient || chainFeeFaucetId || syncingState) return;
    let current = true;
    void midenClient.feeFaucetId().then((id) => {
      const hex = id.toString().toLowerCase();
      id.free();
      if (current) setChainFeeFaucetId(hex);
    }, () => { /* not synced yet: the configured fee faucet, if any, is used meanwhile */ });
    return () => { current = false; };
  }, [midenClient, chainFeeFaucetId, syncingState]);
  const onChainHistory = useOnChainHistory(loadedAccountId, proposalHistory, chainFeeFaucetId, {
    labelBindings,
    accountNonce,
  });
  const { executedOnChain, refresh: refreshOnChainHistory } = onChainHistory;
  refreshOnChainHistoryRef.current = refreshOnChainHistory;
  useEffect(() => {
    if (!loadedAccountId || executedOnChain.length === 0) return;
    let map: ReturnType<typeof recordExecuted> | null = null;
    // A label copied from an executed proposal matches its note too: a proposal Guardian still
    // lists at a nonce the account has not reached is not marked (acceptExecutedMatches), and
    // nothing is until Guardian's proposals and the nonce are in for this account.
    const view = { loadedAccountId, proposalsAccountId, proposals, accountNonce, labelBindings };
    for (const m of executedMatchesToRecord(executedOnChain, view, extractProposalOutputNoteIds)) {
      map = recordExecuted(loadedAccountId, m.proposalId, m.txIdHex);
    }
    if (map) setProposalHistory(historyEntries(map));
  }, [executedOnChain, loadedAccountId, proposals, proposalsAccountId, accountNonce, labelBindings]);

  // Hides a proposal in this browser only (stored per account), without asking Guardian anything.
  const dismissLocally = useCallback((accountId: string, proposalId: string) => {
    setDismissedProposalIds((prev) => {
      const next = new Set(prev);
      next.add(proposalId);
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(`dismissedProposals:${accountId}`, JSON.stringify([...next]));
        } catch {
          /* storage unavailable: the dismissal lasts for this session */
        }
      }
      return next;
    });
  }, []);

  const handleCancelProposal = useCallback(
    async (proposalId: string) => {
      const ms = multisigRef.current;
      const lockId = `cancel:${proposalId}`;
      // One cancel at a time, and none while another operation runs on the account.
      if (!ms || creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire(lockId)) return;
      const stillCurrent = () => multisigRef.current === ms;
      setCancelingProposal(proposalId);
      try {
        const proposal = ms.listProposals().find((p) => p.id === proposalId);
        // A discard is recorded in this browser only. It must not hide a proposal whose
        // transaction landed, or that Guardian may still land (cancelDecision). Releasing the
        // account lock is harmless and idempotent when there is none.
        let decision: ReturnType<typeof cancelDecision> = { kind: "discard" };
        if (proposal) {
          decision = cancelDecision(
            await releasePendingCandidate(ms, { nonce: proposal.nonce, proposalId }, {
              pollIntervalMs: 2_000,
              timeoutMs: 16_000,
              cancelled: () => !stillCurrent(),
            }).then((outcome) => ({ outcome }), (error: unknown) => ({ error })),
            { classifyError: (err) => breadCannotSignMessage(err, breadLacksDedicatedRequests("auth", multisigGuardian(ms))) },
          );
        }
        // The user moved to another account meanwhile: record nothing on this one's screen.
        if (!stillCurrent()) return;
        if (decision.kind === "executed") {
          pruneLabelBindings(ms.listProposals());
          setProposalHistory(historyEntries(recordExecuted(ms.accountId, proposalId)));
          toast.info(decision.message);
        } else if (decision.kind === "unresolved") {
          toast.error(decision.message);
        } else {
          dismissLocally(ms.accountId, proposalId);
          // Recorded durably, so it stays out of the counts and shows as "Discarded" (this browser
          // only: Guardian has no cross-signer delete). An executed record is never overwritten.
          setProposalHistory(historyEntries(recordDiscarded(ms.accountId, proposalId)));
        }
        try {
          const synced = await ms.syncProposals();
          if (!stillCurrent()) return;
          setProposals({ accountId: ms.accountId, list: synced });
          pruneLabelBindings(synced);
          const refreshed = await refreshAccount(ms);
          if (stillCurrent()) pruneLabelBindings(refreshed?.proposals ?? synced);
          if (decision.kind === "executed" && stillCurrent()) refreshOnChainHistoryRef.current();
        } catch {
          /* keep the current view if the refresh fails */
        }
        if (decision.kind === "discard" && stillCurrent()) toast.success("Request cancelled");
      } catch (err) {
        if (stillCurrent()) {
          toast.error(
            breadCannotSignMessage(err, breadLacksDedicatedRequests("auth", multisigGuardian(ms)))
              ?? `Failed to cancel: ${errorText(err) ?? "Unknown"}`,
          );
        }
      } finally {
        opLock.current.release(lockId);
        setCancelingProposal(null);
      }
    },
    [refreshAccount, dismissLocally, pruneLabelBindings, breadLacksDedicatedRequests],
  );

  // Hides an executed proposal's row in this browser: there is nothing to release on Guardian, and
  // its history record stays "executed".
  const handleHideProposal = useCallback(
    (proposalId: string) => {
      const ms = multisigRef.current;
      if (ms) dismissLocally(ms.accountId, proposalId);
    },
    [dismissLocally],
  );

  // Switching account starts a fresh session: nothing from the previous
  // account's lock, warnings or funding carries over. A background
  // registration that failed for the loaded account is offered again.
  useEffect(() => {
    setLockedCandidate(null);
    setPendingCandidateWarning(null);
    setReleasingCandidate(false);
    setUndeliveredNotes([]);
    privateSendRunRef.current += 1;
    setPrivateSendProgress(IDLE_PRIVATE_SEND);
    privateNoteGuardRef.current = { phase: "idle" };
    setPrivateNoteGuard({ phase: "idle" });
    commitAccountNonce(null);
    const fundingFailure = loadedAccountId ? fundingFailures.current.get(loadedAccountId.toLowerCase()) : undefined;
    if (fundingFailure && fundingAccountId.current !== loadedAccountId) {
      fundingAccountId.current = loadedAccountId;
      setAccountFunding({ phase: "error", message: fundingFailure });
    } else if (fundingAccountId.current && fundingAccountId.current !== loadedAccountId) {
      fundingAccountId.current = null;
      setAccountFunding({ phase: "idle" });
    }
  }, [loadedAccountId, commitAccountNonce]);

  // On load: an account with no transaction yet must be registered on the node
  // before its first one (mainnet's allow-list), and only the node knows whether
  // it is. Ask it, so a loaded account, or one whose registration never
  // finished, can be registered from here. One node call, no wallet prompt;
  // skipped while create or a Retry is already registering it.
  useEffect(() => {
    const ms = multisigRef.current;
    const client = midenClientRef.current;
    if (!loadedAccountId || clientStartup.phase !== "ready" || creating || loadingAccount) return;
    if (!ms || !client || ms.accountId !== loadedAccountId || fundingAccountId.current === loadedAccountId) return;
    let cancelled = false;
    void nodeRegistrationMissing(client.accounts, ms.accountId).then((missing) => {
      if (!missing || cancelled || multisigRef.current !== ms || fundingAccountId.current === ms.accountId) return;
      fundingAccountId.current = ms.accountId;
      const needsInvitationCode = invitationCodeRequired(MIDEN_NETWORK) && !invitationCodes.current.get(ms.accountId)?.trim();
      setAccountFunding({ phase: "error", message: needsInvitationCode ? CODE_NEEDED : NOT_REGISTERED, needsInvitationCode });
    }).catch(() => {
      /* Unknown: nothing to show; registration reports its own errors. */
    });
    return () => {
      cancelled = true;
    };
  }, [loadedAccountId, clientStartup.phase, creating, loadingAccount]);

  // Deliver this account's pending private notes (see privateDelivery.ts):
  // right after execute with a long wait for the commit, and on load or retry
  // with a short one. A note stays pending until the transport accepts it, or
  // until it is clear its transaction did not commit (Guardian is then the source).
  // Deliveries in progress, by proposal: a later check, even one for a reloaded
  // account object, waits for a running delivery instead of skipping it.
  const deliveringNotes = useRef(new Map<string, Promise<void>>());
  // Private sends whose execution is still running in this tab.
  const executingSends = useRef(new Set<string>());
  const deliverPendingNotes = useCallback(async (accountId: string, timeoutMs: number, checks: NoteChainChecks) => {
    // Delivery needs only the Miden client (node and note transport), not
    // Guardian: read it directly, so it also works while Guardian is down.
    const client = midenClientRef.current;
    if (!client) return;
    for (const pending of pendingDeliveries(accountId)) {
      const running = deliveringNotes.current.get(pending.proposalId);
      if (running) {
        await running;
        continue;
      }
      const stillPending = () => pendingDeliveries(accountId).some((p) => p.proposalId === pending.proposalId);
      const forget = () => setUndeliveredNotes((all) => all.filter((n) => n.proposalId !== pending.proposalId));
      const delivery = (async () => {
        try {
          const notes = pending.notes.map((encoded) => decodeNote(encoded, (bytes) => Note.deserialize(bytes)));
          const outcome = await deliverCommittedNotes(client, notes, pending.recipientId, {
            fetchProof: checks.fetchProofById,
            stillPending,
            timeoutMs,
          });
          if (outcome === "dropped") return;
          removePendingDelivery(pending.proposalId);
          forget();
          toast.success("Private note delivered to the recipient");
        } catch (err) {
          // Its execute failed meanwhile and dropped the note: nothing was sent.
          if (!stillPending()) return;
          // Not on-chain although its execution is over: the node accepted the
          // transaction but has not committed it. Drop the copy and let Guardian
          // decide, as after a reload: its candidate lock holds the account (with
          // Unlock) until the transaction lands, then its canonical delta is delivered.
          if (err instanceof NoteNotOnChainError && !executingSends.current.has(pending.proposalId)) {
            removePendingDelivery(pending.proposalId);
            forget();
            return;
          }
          if (multisigRef.current?.accountId !== accountId) return;
          const error = formatError(err);
          setUndeliveredNotes((all) => [
            ...all.filter((n) => n.proposalId !== pending.proposalId),
            { proposalId: pending.proposalId, recipientId: pending.recipientId, error },
          ]);
        }
      })();
      deliveringNotes.current.set(pending.proposalId, delivery);
      try {
        await delivery;
      } finally {
        deliveringNotes.current.delete(pending.proposalId);
      }
    }
  }, []);

  // The guard (see privateNoteGuard.ts). One check per account object at a
  // time; callers that arrive while it runs share its result. Resolves with
  // the refusal for operations, or null when the account may be used.
  const privateNoteCheck = useRef<{ ms: Multisig; run: Promise<PrivateNoteBlockedError | null> } | null>(null);
  const checkPrivateNotes = useCallback(
    (ms: Multisig, localWaitMs = 60_000, { fresh = false } = {}): Promise<PrivateNoteBlockedError | null> => {
      const inFlight = privateNoteCheck.current;
      // A caller that needs the current state (after an execution) must not
      // join a check that started before it: run a new one after it instead.
      if (inFlight?.ms === ms && !fresh) return inFlight.run;
      const previous = inFlight?.ms === ms ? inFlight.run.catch(() => null) : Promise.resolve(null);
      const run = previous.then(async (): Promise<PrivateNoteBlockedError | null> => {
        const stillCurrent = () => multisigRef.current === ms;
        const report = (blocked: PrivateNoteBlockedError | null) => {
          if (!stillCurrent()) return blocked;
          setPrivateNoteGuard(
            blocked === null
              ? { phase: "clear" }
              : { phase: blocked.undelivered ? "blocked" : "unverified", error: blocked.reason },
          );
          // An operation refused while blocked left its error up; unlocking clears it.
          if (blocked === null) setError((current) => (isPrivateNoteBlockedMessage(current) ? null : current));
          return blocked;
        };
        // Once clear, stay shown as clear while re-checking (it runs before
        // every operation), unless a note from this tab is waiting to be
        // delivered: that check can take a while, so say what it waits for.
        if (stillCurrent()) {
          const delivering = pendingDeliveries(ms.accountId).length > 0;
          setPrivateNoteGuard((g) => (g.phase === "clear" && !delivering ? g : { phase: "checking" }));
        }
        // One node connection for every lookup of this check.
        const checks = noteChainChecks();
        try {
          // A private send executed in this tab, possibly not canonical yet.
          // Needs only the Miden client, so it runs even while Guardian is down.
          await deliverPendingNotes(ms.accountId, localWaitMs, checks);
          if (pendingDeliveries(ms.accountId).length > 0) {
            return report(new PrivateNoteBlockedError("A private note from the last send has not reached its recipient yet.", true));
          }
          // Reloaded meanwhile: the operation that asked belongs to the old
          // account object (and on Ledger, Guardian would prompt for nothing).
          if (!stillCurrent()) return new PrivateNoteBlockedError("The account was reloaded during the check. Try again.", false);
          const client = midenClientRef.current;
          if (!client) return report(new PrivateNoteBlockedError("The Miden client is not running.", false));
          // The latest canonical transaction, as Guardian keeps it: covers sends
          // executed by another signer, on another device, or before a reload.
          await ensureLatestPrivateNotesDelivered<LatestPrivateNote>({
            latestPrivateNotes: () => retryIfSessionDied(() => latestCanonicalPrivateNotes(ms)).catch((err: unknown) => {
              const breadMsg = breadCannotSignMessage(err, breadLacksAuthRef.current(multisigGuardian(ms)));
              if (breadMsg) throw new UserFacingError(breadMsg);
              throw new Error(`Could not read the last transaction from Guardian: ${formatError(err)}`);
            }),
            committedAt: (n) => checks.committedAt(n.note).catch((err: unknown) => {
              throw new Error(`Could not reach the Miden node: ${formatError(err)}`);
            }),
            isConsumed: (n, block) => checks.isConsumed(n.note, block).catch((err: unknown) => {
              throw new Error(`Could not reach the Miden node: ${formatError(err)}`);
            }),
            deliver: async (n, to) => {
              const inclusionProof = await checks.fetchProof(n.note);
              if (!inclusionProof) throw new Error("its inclusion proof is not available yet");
              await client.notes.sendPrivate({ note: n.note, to, inclusionProof });
            },
          });
          return report(null);
        } catch (err) {
          return report(
            new PrivateNoteBlockedError(
              err instanceof UserFacingError ? err.message : formatError(err),
              err instanceof UndeliveredPrivateNoteError,
            ),
          );
        } finally {
          checks.free();
        }
      });
      privateNoteCheck.current = { ms, run };
      void run.finally(() => {
        if (privateNoteCheck.current?.run === run) privateNoteCheck.current = null;
      });
      return run;
    },
    [deliverPendingNotes],
  );
  // Before every operation, not only on load: another signer may have
  // executed a private send from another device meanwhile. An account Guardian
  // does not know yet has no history to check: say what is missing instead.
  ensurePrivateNotesClearRef.current = async (ms: Multisig) => {
    if (guardianRegistrationRequired && multisigRef.current === ms) {
      throw new UserFacingError("This account is not registered on Guardian yet. Use Retry Guardian registration first.");
    }
    const blocked = await checkPrivateNotes(ms);
    if (blocked !== null) throw blocked;
  };

  // On load, and again once a pending Guardian registration completes: an
  // account Guardian does not know yet has no history to check (it answers 404).
  // Not while the account is still loading: its own Guardian requests come
  // first (on Ledger, each one is a device approval).
  const accountOnGuardian = !guardianRegistrationRequired && !registeringOnGuardian && !loadingAccount;
  useEffect(() => {
    const ms = multisigRef.current;
    if (loadedAccountId && clientStartup.phase === "ready" && accountOnGuardian && ms?.accountId === loadedAccountId) {
      void checkPrivateNotes(ms, 15_000);
    }
  }, [loadedAccountId, clientStartup.phase, accountOnGuardian, checkPrivateNotes]);

  const retryPrivateDeliveries = useCallback(async () => {
    if (multisigRef.current) await checkPrivateNotes(multisigRef.current, 60_000);
  }, [checkPrivateNotes]);

  /**
   * Asks Guardian to abandon `candidate` and reports the outcome.
   * Guardian re-checks the chain first and refuses if the transaction landed.
   */
  const releaseLock = useCallback(
    async (ms: Multisig, candidate: { proposalId: string; nonce: number }) => {
      const stillCurrent = () => multisigRef.current === ms;
      // Still released on Guardian, but the screen belongs to the account now
      // shown: its finally would never reset these.
      if (stillCurrent()) {
        setReleasingCandidate(true);
        setPendingCandidateWarning(
          "Unlocking the account. Guardian first confirms the transaction did not land, which can take up to a minute.",
        );
      }
      try {
        let outcome;
        try {
          outcome = await releasePendingCandidate(ms, candidate, { cancelled: () => !stillCurrent() });
        } catch (err) {
          if (!stillCurrent()) return;
          setPendingCandidateWarning(null);
          setError(
            breadCannotSignMessage(err, breadLacksDedicatedRequests("auth", multisigGuardian(ms)))
              ?? `${describeExecutionError(err, "Could not unlock the account")} It is safe to try again.`,
          );
          return;
        }
        diagnosticLog("lock.RELEASE_OUTCOME", { accountId: ms.accountId, ...candidate, outcome });
        if (!stillCurrent()) return;

        switch (outcome) {
          case "abandoned": {
            // Guardian confirmed the transaction did not land and discarded it.
            setLockedCandidate(null);
            // So its private note will never exist: drop the pending delivery,
            // which would otherwise lock the account (privateNoteGuard) until
            // the record expires, and re-check the account.
            removePendingDelivery(candidate.proposalId);
            setUndeliveredNotes((all) => all.filter((n) => n.proposalId !== candidate.proposalId));
            let proposalSurvived: boolean;
            try {
              const synced = await ms.syncProposals();
              if (!stillCurrent()) return;
              setProposals({ accountId: ms.accountId, list: synced });
              pruneLabelBindings(synced);
              proposalSurvived = synced.some((p) => p.id === candidate.proposalId && canExecute(p));
            } catch {
              if (!stillCurrent()) return;
              setPendingCandidateWarning(
                "The account is unlocked, but proposals could not be refreshed. Sync before executing or re-creating anything.",
              );
              return;
            } finally {
              // After the refresh, not alongside it: on Ledger each is a device approval.
              if (stillCurrent()) void checkPrivateNotes(ms, 15_000, { fresh: true });
            }
            toast.success("The account is unlocked.");
            setPendingCandidateWarning(
              proposalSurvived
                ? "The account is unlocked. Nothing from the stuck execution reached the chain; you can execute the proposal again."
                : "The account is unlocked and Guardian discarded the stuck proposal. Nothing from it reached the chain, so create it again to continue.",
            );
            return;
          }
          case "retained":
            // Unlocked, but Guardian could not rule out that it landed; it may
            // still be promoted. Never present this as "did not happen".
            setLockedCandidate(null);
            await syncAccount(ms).catch(() => {});
            if (!stillCurrent()) return;
            void checkPrivateNotes(ms, 60_000, { fresh: true });
            setPendingCandidateWarning(
              "Guardian unlocked the account but could not confirm whether the earlier transaction landed. " +
                "Do not re-create it yet: sync again in a few minutes and check balances and history first.",
            );
            return;
          case "landed":
            setLockedCandidate(null);
            setPendingCandidateWarning("The earlier transaction did land on-chain, so nothing was unlocked. Syncing…");
            await syncAccount(ms).catch(() => {});
            // Its private note (if any) is delivered from Guardian's record of it.
            if (stillCurrent()) void checkPrivateNotes(ms, 60_000, { fresh: true });
            return;
          case "timeout":
            setPendingCandidateWarning("Guardian has not finished unlocking yet. It is safe to try again in a moment.");
            return;
          default:
            setLockedCandidate(null);
            await syncAccount(ms).catch(() => {});
            if (!stillCurrent()) return;
            setPendingCandidateWarning(
              "Guardian no longer holds this execution as pending; it was resolved another way. Check the synced state before retrying.",
            );
        }
      } finally {
        if (stillCurrent()) setReleasingCandidate(false);
      }
    },
    [syncAccount, checkPrivateNotes, pruneLabelBindings, breadLacksDedicatedRequests],
  );

  const handleExecuteProposal = useCallback(
    async (proposalId: string) => {
      const ms = multisigRef.current;
      const lockId = `execute:${proposalId}`;
      if (!ms || creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire(lockId)) return;

      setExecutingProposal(proposalId);
      setError(null);
      setPendingCandidateWarning(null);
      setLockedCandidate(null);
      clearExecutionPushed(ms.accountId);
      let executing: { id: string; nonce: number } | undefined;
      try {
        await ensurePrivateNotesClearRef.current(ms);
        if (multisigRef.current !== ms) return;
        // This tab's copy of the account must match Guardian's: 0.18.1 refuses
        // to execute a proposal made for another state than the one held here.
        await retryIfSessionDied(() => ms.syncState());
        if (multisigRef.current !== ms) return;
        syncNonceAndLabelChecks(ms);
        // Align local proposal cache with Guardian before executing. After any
        // previous execute, Guardian's proposal state can diverge from the local
        // cache — re-syncing here ensures getDeltaProposal inside executeProposal
        // finds a current, signed proposal instead of returning 404.
        const synced = await ms.syncProposals();
        if (multisigRef.current !== ms) return;
        setProposals({ accountId: ms.accountId, list: synced });
        pruneLabelBindings(synced);
        const fresh = synced.find((p) => p.id === proposalId);
        if (!fresh) {
          throw new Error(
            "Proposal no longer exists on Guardian. This usually means the account state " +
              "has advanced since this proposal was created. Try creating a new proposal.",
          );
        }
        if (!canExecute(fresh)) {
          throw new Error(
            fresh.verification.status === "failed"
              ? `Proposal verification failed: ${fresh.verification.message}`
              : `Proposal is not ready to execute (status: ${fresh.status}).`,
          );
        }
        const unreachable = switchGuardianProblem(fresh);
        if (unreachable) throw new UserFacingError(unreachable);
        // Labelled with the nonce its transaction reaches: at or below the
        // synced account's nonce, another transaction took that slot, and the
        // multisig client would refuse it on the pinned state anyway.
        if (BigInt(fresh.nonce) <= ms.account.nonce().asInt()) {
          throw new UserFacingError(
            "Another transaction was executed first, so this proposal can no longer execute. " +
              "Discard it and create it again if the change is still needed.",
          );
        }
        executing = { id: fresh.id, nonce: fresh.nonce };

        // A private note is delivered after the transaction commits (the note
        // transport needs its inclusion proof). Keep it in memory so it can be
        // relayed as soon as it lands; after a failure or a reload, Guardian's
        // copy is used instead (privateNoteGuard.ts). Refuse a private send
        // whose summary holds no note: nobody could reconstruct it.
        let privateDelivery = false;
        if (fresh.metadata.proposalType === "p2id" && fresh.metadata.noteType === "private") {
          const notes = getOutputNotesFromTxSummary(fresh.txSummary);
          if (notes.length === 0) {
            throw new Error("This private send has no private note to deliver, so it cannot be executed safely.");
          }
          recordPendingDelivery({
            accountId: ms.accountId,
            proposalId: fresh.id,
            recipientId: fresh.metadata.recipientId,
            notes: notes.map(encodeNote),
            createdAt: Date.now(),
          });
          executingSends.current.add(fresh.id);
          privateDelivery = true;
        }

        // Built-ins execute via Guardian's own signed-proposal pipeline. A CUSTOM admin
        // proposal (e.g. a USDCx admin action) instead needs its deterministic request
        // rebuilt from its recipe and the resulting execution advice folded in — see
        // `executeCustomProposal`.
        if (fresh.metadata.proposalType === "custom") {
          if (!midenClient) throw new Error("The Miden client is not ready to execute this proposal.");
          // The push happens inside, well before the prover: mark it there, so a failure in
          // between still releases Guardian's lock below.
          await executeCustomProposal(ms, midenClient, fresh, () => markExecutionPushed(ms.accountId));
        } else {
          await ms.executeProposal(proposalId);
        }
        executingSends.current.delete(proposalId);
        syncNonceAndLabelChecks(ms, true);
        // Durable record: Guardian prunes this from `proposals` once it is no
        // longer pending (and never canonicalizes custom proposals at all), so
        // without this the execution would vanish from the Transaction tab.
        const recordedExecuted = recordExecuted(ms.accountId, proposalId);
        if (multisigRef.current === ms) {
          setProposalHistory(historyEntries(recordedExecuted));
          toast.success("Proposal executed successfully");
        }
        // The user may have switched or reloaded the account meanwhile: never
        // show this account's results on another one. A reloaded account
        // still gets its new note delivered and history refreshed.
        if (multisigRef.current !== ms) {
          const reloaded = multisigRef.current;
          if (reloaded?.accountId === ms.accountId) {
            refreshOnChainHistoryRef.current();
            void checkPrivateNotes(reloaded, privateDelivery ? 180_000 : 15_000, { fresh: true });
          }
          return;
        }
        setProposals({ accountId: ms.accountId, list: ms.listProposals() });
        pruneLabelBindings(ms.listProposals());

        // Sync after execution
        if (midenClient) {
          setSyncingState(true);
          try {
            try {
              await midenClient.sync();
            } catch {
              await new Promise((resolve) => setTimeout(resolve, 500));
              await midenClient.sync();
            }
            if (multisigRef.current !== ms) return;
            setChainSyncs((n) => n + 1);
            const refreshed = await refreshAccount(ms);
            if (multisigRef.current === ms) {
              pruneLabelBindings(refreshed?.proposals ?? synced);
              refreshOnChainHistoryRef.current();
            }
          } catch (syncErr) {
            const message = errorText(syncErr) ?? "";
            if (multisigRef.current === ms) await handleLocalStateAhead(ms, message);
          } finally {
            setSyncingState(false);
          }
        } else if (multisigRef.current === ms) {
          pruneLabelBindings(ms.listProposals());
          refreshOnChainHistoryRef.current();
        }
        // Deliver the new private note (if any) and re-check the account,
        // after the refresh rather than alongside it: on Ledger each Guardian
        // request is a device prompt, and they would queue up together.
        if (multisigRef.current === ms) {
          void checkPrivateNotes(ms, privateDelivery ? 180_000 : 15_000, { fresh: true });
        }
      } catch (err) {
        const pendingCandidate = isPendingCandidateError(err);
        // Drop the in-memory note whatever the failure. If the transaction
        // landed after all (an unclear submit), Guardian records it as
        // canonical and the private-note guard delivers it from there.
        const droppedNote = Boolean(executing)
          && pendingDeliveries(ms.accountId).some((p) => p.proposalId === executing?.id);
        if (executing) {
          removePendingDelivery(executing.id);
          if (multisigRef.current === ms) {
            setUndeliveredNotes((all) => all.filter((n) => n.proposalId !== executing?.id));
          }
        }
        if (pendingCandidate) {
          // Another execution already holds the account's Guardian lock.
          if (multisigRef.current === ms) await inspectAccountLock(ms);
        } else {
          const message = operationErrorMessage(err, (e) =>
            breadCannotSignMessage(e, breadLacksDedicatedRequests("auth", multisigGuardian(ms)))
              ?? describeExecutionError(e, "Execute failed"));
          if (multisigRef.current === ms) setError(message);
          toast.error(message);
          // Guardian accepted this execute's push before it failed, so the lock is
          // ours and can never land: release it right away instead of leaving the
          // account locked until Guardian gives up on it.
          if (executing && executionWasPushed(ms.accountId)) {
            setExecutingProposal((current) => (current === proposalId ? null : current));
            await releaseLock(ms, { proposalId: executing.id, nonce: executing.nonce });
          }
        }
        // An operation tried while this send was proving was refused on its
        // note, and left the account shown as locked. That note is gone now:
        // check again so the lock lifts. Only then, since on Ledger each check
        // is a device approval.
        if (droppedNote && multisigRef.current === ms
          && (privateNoteGuardRef.current.phase === "blocked" || privateNoteGuardRef.current.phase === "unverified")) {
          void checkPrivateNotes(ms, 15_000, { fresh: true });
        }
        throw err;
      } finally {
        executingSends.current.delete(proposalId);
        clearExecutionPushed(ms.accountId);
        // Cleared even if the account changed meanwhile, or it stays "Executing…".
        setExecutingProposal((current) => (current === proposalId ? null : current));
        opLock.current.release(lockId);
      }
    },
    [midenClient, inspectAccountLock, releaseLock, refreshAccount, handleLocalStateAhead, checkPrivateNotes, syncNonceAndLabelChecks, pruneLabelBindings, breadLacksDedicatedRequests],
  );

  /** Lets any signer release a lock that has outlived every live execution. */
  const unlockAccount = useCallback(async () => {
    const ms = multisigRef.current;
    const lock = lockedCandidate;
    if (!ms || !lock) return;
    if (lock.accountId.toLowerCase() !== ms.accountId.toLowerCase()) return;
    if (msUntilUnlockable(lock) > 0) return;
    if (creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire("unlock")) return;
    setError(null);
    try {
      await releaseLock(ms, lock);
    } finally {
      opLock.current.release("unlock");
    }
  }, [lockedCandidate, releaseLock]);

  const handleExportProposal = useCallback(
    (proposalId: string) => {
      if (!multisig) return;

      try {
        const json = multisig.exportProposalToJson(proposalId);
        navigator.clipboard.writeText(json);
        toast.success("Proposal JSON copied to clipboard");
      } catch (err) {
        setError(
          `Failed to export: ${err instanceof Error ? err.message : "Unknown"}`,
        );
      }
    },
    [multisig],
  );

  const handleSignProposalOffline = useCallback(
    async (proposalId: string) => {
      const ms = multisigRef.current;
      const lockId = `sign-offline:${proposalId}`;
      if (!ms || creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire(lockId)) return;

      setSigningProposal(proposalId);
      try {
        const proposal = ms.listProposals().find((p) => p.id === proposalId);
        const unreachable = proposal && switchGuardianProblem(proposal);
        if (unreachable) throw new UserFacingError(unreachable);
        await ensurePrivateNotesClearRef.current(ms);
        if (multisigRef.current !== ms) return;
        if (proposal) await assertLabelVerified(ms, proposal);
        if (multisigRef.current !== ms) return;
        const json = await ms.signProposalOffline(proposalId);
        if (multisigRef.current !== ms) return;
        navigator.clipboard.writeText(json);
        setProposals({ accountId: ms.accountId, list: ms.listProposals() });
        pruneLabelBindings(ms.listProposals());
        toast.success("Signed! Updated proposal JSON copied to clipboard");
      } catch (err) {
        if (multisigRef.current === ms) {
          setError(operationErrorMessage(err, (e) =>
            walletSource !== "local"
              ? classifyWalletError(e, { breadLacksDedicatedRequests: breadLacksDedicatedRequests("proposal", ms) })
              : `Failed to sign offline: ${errorText(e) ?? "Unknown"}`));
        }
      } finally {
        opLock.current.release(lockId);
        setSigningProposal((now) => (now === proposalId ? null : now));
      }
    },
    [assertLabelVerified, pruneLabelBindings, walletSource, breadLacksDedicatedRequests],
  );

  const handleImportProposal = useCallback(
    async (json: string) => {
      const ms = multisigRef.current;
      if (!ms || !json.trim()) return;
      if (creatingRef.current || loadingAccountRef.current || !opLock.current.tryAcquire("import")) return;

      setImportingProposal(true);
      try {
        await ensurePrivateNotesClearRef.current(ms);
        if (multisigRef.current !== ms) return;
        const proposal = await ms.importProposal(json.trim());
        if (multisigRef.current !== ms) return;
        setProposals({ accountId: ms.accountId, list: ms.listProposals() });
        pruneLabelBindings(ms.listProposals());
        toast.success(`Proposal imported: ${proposal.id.slice(0, 12)}...`);
      } catch (err) {
        if (multisigRef.current === ms) {
          setError(operationErrorMessage(err, (e) => `Failed to import: ${errorText(e) ?? "Unknown"}`));
        }
      } finally {
        opLock.current.release("import");
        setImportingProposal(false);
      }
    },
    [pruneLabelBindings],
  );

  const handleDisconnect = useCallback(() => {
    if (accountOperationBusy || creatingRef.current || loadingAccountRef.current || opLock.current.holder !== null) {
      toast.error("Finish or cancel the current account operation before disconnecting.");
      return;
    }
    if (walletSource === "ledger") disconnectLedger();
    clearLoadedAccount();
  }, [walletSource, disconnectLedger, accountOperationBusy, clearLoadedAccount]);

  const connectMidenWallet = useCallback(async () => {
    await startMidenWalletConnect({ silent: false });
  }, [startMidenWalletConnect]);

  const disconnectMidenWallet = useCallback(async () => {
    autoConnectAttempted.current = true;
    if (opLock.current.holder === "connect-wallet") {
      if (!walletConnectCtrl.cancel()) return;
      void disconnectMidenWalletRaw().catch(() => {});
      setMidenWalletAdapter(
        new MidenWalletAdapter({ appName: "Miden Multisig" }),
      );
      return;
    }
    await runAccountAction("disconnect-wallet", async () => {
      try {
        await withTimeout(disconnectMidenWalletRaw(), 2_000, "Bread disconnect timed out");
      } catch (err) {
        toast.error(classifyWalletError(err));
      } finally {
        // Recreate the adapter so the next connect() gets a clean instance —
        // the extension may leave window.midenWallet in a stale state after disconnect.
        setMidenWalletAdapter(
          new MidenWalletAdapter({ appName: "Miden Multisig" }),
        );
      }
    });
  }, [runAccountAction, walletConnectCtrl, disconnectMidenWalletRaw]);

  const openParaModal = useCallback(() => {
    if (accountOperationBusy || creatingRef.current || loadingAccountRef.current || opLock.current.holder !== null) {
      toast.error("Finish or cancel the current account operation before connecting Para.");
      return;
    }
    setParaModalOpen(true);
  }, [accountOperationBusy]);

  const closeParaModal = useCallback(() => {
    setParaModalOpen(false);
  }, []);

  // What consumers see: Guardian never finalizes a custom proposal, so the ones recorded as
  // executed are marked finalized here (markExecutedCustomProposals). Handlers keep reading
  // Guardian's own list.
  const shownProposals = useMemo(
    () => markExecutedCustomProposals(proposals, proposalHistory, accountNonce) as Proposal[],
    [proposals, proposalHistory, accountNonce],
  );

  const value = useMemo(
    (): MultisigContextValue => ({
      ledger,
      midenClient,
      multisigClient,
      signer,
      multisig,
      error,
      pendingCandidateWarning,
      lockedCandidate,
      releasingCandidate,
      accountFunding,

      guardianUrl,
      guardianStatus,
      guardianCommitment,
      guardianPublicKey,
      guardianState,

      detectedConfig,
      proposals: shownProposals,
      consumableNotes,

      walletSource,
      activeCommitment,
      activeScheme,
      paraSession: {
        connected: paraSession.connected,
        commitment: paraSession.commitment,
        publicKey: paraSession.publicKey,
      },
      midenWalletSession: {
        connected: midenWalletSession.connected,
        commitment: midenWalletSession.commitment,
        // The connected account's address: what identifies the Bread account for role detection
        // and direct admin actions. Dropping it here left the admin page blind to Bread's roles.
        address: midenWalletSession.address ?? null,
      },

      creating,
      registeringOnGuardian,
      guardianRegistrationRequired,
      loadingAccount,
      syncingState,
      chainSyncs,
      creatingProposal,
      signingProposal,
      executingProposal,
      generatingSigner,
      localKeysAvailable,
      nodeNetwork,

      handleCreate,
      handleLoad,
      handleSync,
      retryGuardianRegistration,
      retryAccountFunding,
      registerWithInvitationCode,
      guardianSession,
      accountNonce,
      startGuardianSession,
      endGuardianSession,
      sessionGrantPrompt,
      answerSessionGrant,
      retryProposalVerification,
      handleSignProposal,
      handleExecuteProposal,
      handleCancelProposal,
      handleHideProposal,
      cancelingProposal,
      dismissedProposalIds,
      labelBindings,
      proposalHistory,
      unlockAccount,
      handleCreateP2idProposal,
      handleCreateAdminProposal,
      handleDirectAdminAction,
      onChainHistory,
      handleSendPrivateNote,
      privateSendProgress,
      resetPrivateSendProgress,
      handleCreateConsumeNotesProposal,
      handleCreateAddSignerProposal,
      handleCreateRemoveSignerProposal,
      handleCreateChangeThresholdProposal,
      handleCreateProcedureThresholdProposal,
      handleCreateSwitchGuardianProposal,
      handleExportProposal,
      handleSignProposalOffline,
      handleImportProposal,
      handleDisconnect,
      setWalletSource,
      setLocalKeyScheme,
      clientStartup,
      retryClientStartup: startClient,
      storeResetNotice: storeResetNoticeText,
      dismissStoreResetNotice,
      undeliveredNotes,
      retryPrivateDeliveries,
      privateNoteGuard,
      accountOperationBusy,
      startupGuardianConnecting,
      setGuardianUrl,
      connectToGuardian,
      dismissWarning: () => setPendingCandidateWarning(null),
      setError,

      runAccountAction,
      connectingMidenWallet,
      connectMidenWallet,
      disconnectMidenWallet,
      openParaModal,
      paraModalOpen,
      closeParaModal,

    }),
    [
      undeliveredNotes,
      retryPrivateDeliveries,
      privateNoteGuard,
      clientStartup,
      startClient,
      storeResetNoticeText,
      dismissStoreResetNotice,
      accountOperationBusy,
      startupGuardianConnecting,
      runAccountAction,
      openParaModal,
      closeParaModal,
      ledger,
      setWalletSource,
      setLocalKeyScheme,
      midenClient,
      multisigClient,
      signer,
      multisig,
      error,
      pendingCandidateWarning,
      lockedCandidate,
      releasingCandidate,
      accountFunding,
      guardianUrl,
      guardianStatus,
      guardianCommitment,
      guardianPublicKey,
      guardianState,
      detectedConfig,
      shownProposals,
      consumableNotes,
      walletSource,
      activeCommitment,
      activeScheme,
      paraSession.connected,
      paraSession.commitment,
      paraSession.publicKey,
      midenWalletSession.connected,
      midenWalletSession.commitment,
      midenWalletSession.address,
      creating,
      registeringOnGuardian,
      guardianRegistrationRequired,
      loadingAccount,
      syncingState,
      chainSyncs,
      creatingProposal,
      signingProposal,
      executingProposal,
      generatingSigner,
      localKeysAvailable,
      nodeNetwork,
      handleCreate,
      handleLoad,
      handleSync,
      retryGuardianRegistration,
      retryAccountFunding,
      registerWithInvitationCode,
      guardianSession,
      accountNonce,
      startGuardianSession,
      endGuardianSession,
      sessionGrantPrompt,
      answerSessionGrant,
      retryProposalVerification,
      handleSignProposal,
      handleExecuteProposal,
      handleCancelProposal,
      handleHideProposal,
      cancelingProposal,
      dismissedProposalIds,
      labelBindings,
      proposalHistory,
      unlockAccount,
      handleCreateP2idProposal,
      handleCreateAdminProposal,
      handleDirectAdminAction,
      onChainHistory,
      handleSendPrivateNote,
      privateSendProgress,
      resetPrivateSendProgress,
      handleCreateConsumeNotesProposal,
      handleCreateAddSignerProposal,
      handleCreateRemoveSignerProposal,
      handleCreateChangeThresholdProposal,
      handleCreateProcedureThresholdProposal,
      handleCreateSwitchGuardianProposal,
      handleExportProposal,
      handleSignProposalOffline,
      handleImportProposal,
      handleDisconnect,
      connectToGuardian,
      connectingMidenWallet,
      connectMidenWallet,
      disconnectMidenWallet,
      paraModalOpen,
    ],
  );

  return (
    <MultisigContext.Provider value={value}>
      {children}
    </MultisigContext.Provider>
  );
}
