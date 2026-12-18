import {
  Multisig,
  AccountInspector,
  type MultisigClient,
  type MultisigConfig,
  type ProcedureThreshold,
  type ParaSigningContext,
  type WalletSigningContext,
  MultisigClient as MultisigClientClass,
  FalconSigner,
  EcdsaSigner,
  ParaSigner,
  MidenWalletSigner,
  type SignatureScheme,
} from '@openzeppelin/miden-multisig-client';
import type { GuardianHttpClient, HistoryEntry, Signer } from '@openzeppelin/guardian-client';
import {
  AccountId,
  Endpoint,
  NoteScript,
  NoteTag,
  NoteType,
  RpcClient,
  TransactionSummary,
  type Note,
  type NoteId,
  type NoteInclusionProof,
  type MidenClient,
} from '@miden-sdk/miden-sdk';
import type { SignerInfo } from '@/types/psm';
import { rememberSignerShowsSessionGrant, type BreadDedicatedRequests } from './breadRequests';
import type { WalletSource } from '@/wallets/types';
import { normalizeCommitment } from '@/lib/helpers';
import { LOCAL_KEYS_ENABLED, PARA_ENABLED, MIDEN_NETWORK, MIDEN_REGISTRATION_CODE, MIDEN_RPC_URL } from '@/config/psm';
import { DEFAULT_RPC_TIMEOUT_MS } from '@/lib/withTimeout';
import { base64ToBytes } from './base64';
import { diagnosticError, diagnosticLog, instrumentMultisig } from './midenDiagnostics';
import { registerNodeAccount } from './nodeRegistration';
import { registrationInvitationCode } from './midenNetwork';
import { configureProverWorkflow } from './proverFallback';
import { markExecutionPushed } from './pendingCandidate';
import { retryProposalSubmission } from './proposalSubmission';
import { toast } from 'sonner';

const registrationRequests = new Map<string, Promise<void>>();

/**
 * Registers a new account with the Miden node, on every network. The direct
 * RPC (nodeRegistration.ts) is used because the SDK's own path skips the call
 * when the node already allows the account. On testnet, registration also
 * funds a new account (see fundsOnRegistration). The invitation code is the one the creator confirmed on
 * the create page, else the network default (see defaultInvitationCode).
 */
export function registerAccountOnNode(
  midenClient: MidenClient,
  accountId: string,
  userInvitationCode?: string,
): Promise<void> {
  const key = `${MIDEN_RPC_URL}:${accountId.toLowerCase()}`;
  const existing = registrationRequests.get(key);
  if (existing) return existing;

  let code: string;
  try {
    code = registrationInvitationCode(MIDEN_NETWORK, MIDEN_REGISTRATION_CODE, userInvitationCode);
  } catch (error) {
    return Promise.reject(error);
  }
  const request = (async () => {
    diagnosticLog('registration.START', { accountId, network: MIDEN_NETWORK, withInvitation: Boolean(code) });
    try {
      await registerNodeAccount(MIDEN_RPC_URL, accountId, code, (identity) => {
        diagnosticLog('registration.NETWORK_IDENTITY', { accountId, ...identity });
      });
      diagnosticLog('registration.OK', { accountId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const duplicate = /\bALREADY_REGISTERED\b|\balready registered\b/i.test(message);
      const allowed = /\bACCOUNT_ALREADY_ALLOWED\b|\balready allowed on the network\b/i.test(message);
      // Already registered is fine once the node confirms it accepts the
      // account; never swallow unrelated failures.
      // A failing isAllowed must not replace the original error.
      if ((duplicate || allowed) && await midenClient.accounts.isAllowed(accountId).catch(() => false)) {
        diagnosticLog('registration.ALREADY_ALLOWED', { accountId });
        return;
      }
      diagnosticLog('registration.FAIL', { accountId, error: diagnosticError(error) });
      throw error;
    }
  })();

  registrationRequests.set(key, request);
  request.finally(() => registrationRequests.delete(key)).catch(() => undefined);
  return request;
}

export interface ExternalSignerParams {
  walletSource: WalletSource;
  ledgerSigner?: Signer;
  paraContext?: { para: ParaSigningContext; walletId: string; commitment: string; publicKey: string };
  midenWalletContext?: {
    wallet: DedicatedWalletSigningContext;
    commitment: string;
    scheme: SignatureScheme;
    publicKey?: string;
    /** The Guardian in use, shown by Bread in its dedicated requests. */
    guardianEndpoint?: string;
  };
}

/**
 * The wallet context of `MidenWalletSigner` with Bread's dedicated requests
 * (OpenZeppelin/guardian#649). The installed 0.21.0 typings do not know them,
 * and that release ignores them; a release with #649 uses them instead of
 * `signBytes` for Guardian authentication and proposal approval.
 */
export interface DedicatedWalletSigningContext extends WalletSigningContext, BreadDedicatedRequests {}

/** `MidenWalletSigner`'s constructor with #649's 6th argument; 0.21.0 ignores it. */
type MidenWalletSignerWithOptions = new (
  wallet: DedicatedWalletSigningContext,
  commitment: string,
  scheme: SignatureScheme,
  localAuthSigner: Signer | undefined,
  publicKey: string | undefined,
  options: { guardianEndpoint?: string },
) => MidenWalletSigner;
const MidenWalletSignerWithOptions: MidenWalletSignerWithOptions = MidenWalletSigner;

export function createSigner(
  signerInfo: SignerInfo | null,
  signatureScheme: SignatureScheme,
  external?: ExternalSignerParams,
): Signer {
  if (external?.walletSource === 'ledger') {
    if (!external.ledgerSigner) throw new Error('Connect and select a Ledger account first');
    if (signatureScheme !== 'ecdsa') throw new Error('Ledger requires an ECDSA multisig account');
    return external.ledgerSigner;
  }
  if (external?.walletSource === 'para' && external.paraContext) {
    const ctx = external.paraContext;
    return new ParaSigner(ctx.para, ctx.walletId, ctx.commitment, ctx.publicKey);
  }

  if (external?.walletSource === 'miden-wallet' && external.midenWalletContext) {
    const ctx = external.midenWalletContext;
    const signer = new MidenWalletSignerWithOptions(ctx.wallet, ctx.commitment, ctx.scheme, undefined, ctx.publicKey, {
      guardianEndpoint: ctx.guardianEndpoint,
    });
    // Bread shows a session grant itself when it signs it through its dedicated request.
    if (ctx.wallet.requestGuardianAuth) rememberSignerShowsSessionGrant(signer);
    return signer;
  }

  // Only the explicit "local keys" source reaches this point; every external
  // source either returned above or was refused by the caller.
  if (!LOCAL_KEYS_ENABLED) {
    throw new Error(`Connect a wallet (${PARA_ENABLED ? 'Ledger, Para' : 'Ledger'} or Bread) first.`);
  }
  if (!signerInfo) throw new Error('Local keys are still being generated, or are not available in this deployment. Try again in a moment, or choose another wallet.');
  const activeSigner = signatureScheme === 'ecdsa' ? signerInfo.ecdsa : signerInfo.falcon;
  return signatureScheme === 'ecdsa'
    ? new EcdsaSigner(activeSigner.secretKey)
    : new FalconSigner(activeSigner.secretKey);
}

/**
 * Extracts the full output notes a proposal's transaction will create, by
 * deserializing its own `txSummary` — no Guardian call, no chain sync, no
 * ambiguity between proposals. Same reconstruction `verifyProposalMetadataBinding`
 * already runs internally on every syncProposals().
 */
export function getOutputNotesFromTxSummary(txSummaryBase64: string): Note[] {
  const freeSafe = (handle: { free?: () => void } | undefined) => {
    try { handle?.free?.(); } catch { /* best-effort WASM cleanup */ }
  };
  const summary = TransactionSummary.deserialize(base64ToBytes(txSummaryBase64));
  try {
    const outputNotes = summary.outputNotes();
    try {
      const rawNotes = outputNotes.notes();
      const privateNotes: Note[] = [];
      let freedFrom = 0;
      try {
        for (let i = 0; i < rawNotes.length; i += 1) {
          const outNote = rawNotes[i];
          let full: Note | undefined;
          try {
            full = outNote.intoFull();
            if (full !== undefined) {
              const meta = full.metadata();
              let isPrivate = false;
              try {
                isPrivate = meta.noteType() === NoteType.Private;
              } finally {
                freeSafe(meta);
              }
              if (isPrivate) privateNotes.push(full);
              else freeSafe(full);
            }
          } catch (err) {
            if (full !== undefined && !privateNotes.includes(full)) freeSafe(full);
            for (const kept of privateNotes) freeSafe(kept);
            throw err;
          } finally {
            freedFrom = i + 1;
            freeSafe(outNote);
          }
        }
        return privateNotes;
      } finally {
        for (let i = freedFrom; i < rawNotes.length; i += 1) freeSafe(rawNotes[i]);
      }
    } finally {
      freeSafe(outputNotes);
    }
  } finally {
    freeSafe(summary);
  }
}

/**
 * The recipient account of a P2ID note, read from the note's storage (the
 * target account's suffix, then prefix); undefined for any other note script.
 */
export function p2idRecipient(note: Note): string | undefined {
  const freeSafe = (handle: { free?: () => void } | undefined) => {
    try { handle?.free?.(); } catch { /* best-effort WASM cleanup */ }
  };
  const recipient = note.recipient();
  try {
    const script = recipient.script();
    const p2idScript = NoteScript.p2id();
    try {
      const root = script.root();
      const p2idRoot = p2idScript.root();
      try {
        if (root.toHex() !== p2idRoot.toHex()) return undefined;
      } finally {
        freeSafe(p2idRoot);
        freeSafe(root);
      }
    } finally {
      freeSafe(p2idScript);
      freeSafe(script);
    }
    const storage = recipient.storage();
    try {
      const items = storage.items();
      try {
        const [suffix, prefix] = items.map((felt) => felt.asInt().toString(16).padStart(16, '0'));
        if (!suffix || !prefix) return undefined;
        // The suffix felt carries the ID's last 7 bytes followed by a zero byte.
        return `0x${prefix}${suffix.slice(0, 14)}`;
      } finally {
        for (const felt of items) freeSafe(felt);
      }
    } finally {
      freeSafe(storage);
    }
  } finally {
    freeSafe(recipient);
  }
}

/**
 * The Guardian client a Multisig signs its requests with. The class keeps it
 * private and exposes only `deltaHistory`; `MultisigClient.guardianClient` is
 * not a substitute: the app replaces it on a Guardian reconnect, and it has no
 * signer after an auto-load ("No signer configured").
 */
export function multisigGuardian(multisig: Multisig): GuardianHttpClient {
  return (multisig as unknown as { guardian: GuardianHttpClient }).guardian;
}

export interface LatestPrivateNote {
  id: string;
  recipientId: string | undefined;
  note: Note;
}

/**
 * Guardian lists history newest-first by its storage key: `Date.now()` for
 * proposals made by TypeScript clients through 0.18.0, the account's next
 * nonce since 0.18.1. Old rows keep their keys, and a timestamp sorts above any
 * account nonce, so on an account used before the switch (or by a cosigner
 * still on 0.18.0) the first entries are not the latest transaction.
 */
const TIMESTAMP_KEY = 1e12;

function canonicalAt(entry: HistoryEntry): number {
  // RFC 3339; Date.parse keeps milliseconds, so drop finer digits first.
  const time = Date.parse(entry.timestamp.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(time) ? -Infinity : time;
}

/**
 * The account's latest canonical transaction: the history entry that became
 * canonical last. One request for one row when the newest row is keyed by
 * account nonce (Guardian decodes every row it returns in full, so the common
 * case asks for no more); otherwise the timestamp-keyed rows, which come
 * first, are read up to the first nonce-keyed row (the newest of those, which
 * follow in chain order).
 */
export async function latestHistoryEntry(multisig: Pick<Multisig, 'deltaHistory'>): Promise<HistoryEntry | undefined> {
  let page = await multisig.deltaHistory({ limit: 1 });
  let latest = page.entries[0];
  if (!latest || latest.nonce < TIMESTAMP_KEY) return latest;
  for (;;) {
    for (const entry of page.entries) {
      if (canonicalAt(entry) > canonicalAt(latest)) latest = entry;
      if (entry.nonce < TIMESTAMP_KEY) return latest;
    }
    if (!page.nextCursor) return latest;
    page = await multisig.deltaHistory({ limit: 500, cursor: page.nextCursor });
  }
}

/**
 * The private notes of the account's latest canonical transaction, rebuilt
 * from the transaction summary Guardian keeps with the delta. Guardian
 * acknowledges every execution before it reaches the chain, so any signer can
 * read these notes from any device.
 */
export async function latestCanonicalPrivateNotes(
  multisig: Pick<Multisig, 'accountId' | 'deltaHistory'>,
  guardian: Pick<GuardianHttpClient, 'getDelta'> = multisigGuardian(multisig as Multisig),
  readNotes: (txSummaryBase64: string) => Note[] = getOutputNotesFromTxSummary,
): Promise<LatestPrivateNote[]> {
  const latest = await latestHistoryEntry(multisig);
  if (!latest) return [];
  // Guardian's history already says which output notes are private. Without
  // any (and nothing it failed to decode) there is nothing to deliver, so skip
  // the second request: each one is a signature, a device approval on Ledger.
  const listedPrivate = latest.outputNotes.filter((n) => n.noteType === 'private').length;
  if (listedPrivate === 0 && latest.decodeWarnings.length === 0) return [];
  const delta = await guardian.getDelta(multisig.accountId, latest.nonce);
  const txSummary = (delta.deltaPayload as { txSummary?: { data?: unknown } } | undefined)?.txSummary?.data;
  if (typeof txSummary !== 'string') {
    throw new Error("Guardian's record of the latest transaction has no transaction summary, so its private notes cannot be checked.");
  }
  const rawNotes = readNotes(txSummary);
  const notes: Array<{ id: string; recipientId: string | undefined; note: Note }> = [];
  let keepNotes = false;
  try {
    for (const note of rawNotes) {
      const noteId = note.id();
      let id: string;
      try {
        id = noteId.toString();
      } finally {
        try { (noteId as { free?: () => void } | undefined)?.free?.(); } catch { /* best-effort WASM cleanup */ }
      }
      notes.push({ id, recipientId: p2idRecipient(note), note });
    }
    // Never report "clear" on fewer notes than Guardian lists.
    if (notes.length < listedPrivate) {
      throw new Error(
        `Guardian lists ${listedPrivate} private note(s) in the latest transaction, but only ${notes.length} could be read, so they cannot be checked.`,
      );
    }
    keepNotes = true;
    return notes;
  } finally {
    if (!keepNotes) {
      for (const note of rawNotes) {
        try { (note as { free?: () => void } | undefined)?.free?.(); } catch { /* best-effort WASM cleanup */ }
      }
    }
  }
}

/**
 * Whether an account still has to be registered on the node: it has made no
 * transaction yet (an account on-chain was registered before) and the node
 * does not allow it. A node without an allow-list (testnet) allows every account.
 */
export async function nodeRegistrationMissing(
  accounts: Pick<MidenClient['accounts'], 'get' | 'isAllowed'>,
  accountId: string,
): Promise<boolean> {
  const account = await accounts.get(accountId);
  if (!account || account.nonce().asInt() !== 0n) return false;
  return !(await accounts.isAllowed(accountId));
}

export type NoteChainChecks = ReturnType<typeof noteChainChecks>;

/**
 * Node-side checks for private notes, over one RPC connection: where a note
 * was committed, whether it has been consumed, and its inclusion proof.
 * `free()` releases the connection.
 */
export function noteChainChecks(
  rpcUrl: string = MIDEN_RPC_URL,
  opts: {
    timeoutMs?: number;
    createClient?: (url: string) => Pick<RpcClient, 'getNotesById' | 'getNullifierCommitHeight' | 'free'>;
  } = {},
) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const createClient = opts.createClient ?? ((url: string) => new RpcClient(new Endpoint(url)));
  // Built on the first lookup: most checks have nothing to look up.
  let client: Pick<RpcClient, 'getNotesById' | 'getNullifierCommitHeight' | 'free'> | undefined;
  let freed = false;
  let inFlight = 0;
  const maybeFreeClient = () => {
    if (freed && inFlight === 0 && client) {
      const toFree = client;
      client = undefined;
      try {
        toFree.free();
      } catch {
        // Best-effort WASM cleanup.
      }
    }
  };
  const rpc = () => {
    if (freed) throw new Error('NoteChainChecks is already closed');
    return (client ??= createClient(rpcUrl));
  };
  const freeEntries = (
    entries: ReadonlyArray<{ inclusionProof?: { free(): void }; free(): void }>,
    keepFirstProof: boolean,
  ) => {
    entries.forEach((entry, index) => {
      try {
        if (!keepFirstProof || index > 0) entry.inclusionProof?.free();
      } catch {
        // Continue freeing remaining handles even if one WASM free throws.
      } finally {
        try {
          entry.free();
        } catch {
          // Continue freeing remaining handles even if one WASM free throws.
        }
      }
    });
  };
  const runTracked = <T, R>(
    raw: Promise<T>,
    label: string,
    use: (value: T) => R,
    onLateResolve?: (value: T) => void,
  ): Promise<R> => {
    inFlight += 1;
    const onDone = () => {
      inFlight -= 1;
      maybeFreeClient();
    };
    return new Promise<R>((resolve, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      // Gate cleanup on timeout (never on `freed`) so a pre-timeout free() leaves
      // `use` to release handles once, a post-timeout resolve frees immediately even
      // while `checks` stays open, and `client.free()` waits until `use` finishes.
      raw.then(
        (value) => {
          clearTimeout(timer);
          if (timedOut) {
            try {
              onLateResolve?.(value);
            } catch {
              // Detached post-timeout cleanup must not surface an unhandled rejection.
            } finally {
              onDone();
            }
            return;
          }
          try {
            resolve(use(value));
          } catch (err) {
            reject(err);
          } finally {
            onDone();
          }
        },
        (err: unknown) => {
          clearTimeout(timer);
          onDone();
          if (!timedOut) reject(err);
        },
      );
    });
  };
  const fetchProofById = async (noteId: NoteId): Promise<NoteInclusionProof | undefined> => {
    const activeClient = rpc();
    return runTracked(
      activeClient.getNotesById([noteId]),
      'getNotesById',
      (fetched) => {
        const keepProof = !freed;
        const proof = fetched[0]?.inclusionProof;
        freeEntries(fetched, keepProof);
        return keepProof ? proof : undefined;
      },
      (entries) => freeEntries(entries, false),
    );
  };
  // The proof committedAt read, kept for the delivery that follows it. Handed
  // out once: sending a note consumes its proof.
  const proofs = new Map<string, NoteInclusionProof>();
  const freeProofSafe = (proof: { free(): void } | undefined) => {
    try {
      proof?.free();
    } catch {
      // Best-effort WASM cleanup.
    }
  };
  const fetchProof = async (note: Note): Promise<NoteInclusionProof | undefined> => {
    if (freed) throw new Error('NoteChainChecks is already closed');
    const noteId = note.id();
    try {
      const key = noteId.toString();
      const kept = proofs.get(key);
      if (!kept) return await fetchProofById(noteId);
      proofs.delete(key);
      return kept;
    } finally {
      freeProofSafe(noteId);
    }
  };
  return {
    fetchProof,
    fetchProofById,
    async committedAt(note: Note): Promise<number | undefined> {
      const noteId = note.id();
      let proof: NoteInclusionProof | undefined;
      let key: string;
      try {
        key = noteId.toString();
        proof = await fetchProofById(noteId);
      } finally {
        freeProofSafe(noteId);
      }
      if (!proof) return undefined;
      if (freed) {
        freeProofSafe(proof);
        return undefined;
      }
      freeProofSafe(proofs.get(key));
      proofs.set(key, proof);
      const location = proof.location();
      try {
        return location.blockNum();
      } finally {
        freeProofSafe(location);
      }
    },
    async isConsumed(note: Note, fromBlock: number): Promise<boolean> {
      const activeClient = rpc();
      const nullifier = note.nullifier();
      try {
        return (await runTracked(activeClient.getNullifierCommitHeight(nullifier, fromBlock), 'getNullifierCommitHeight', (h) => h)) !== undefined;
      } finally {
        freeProofSafe(nullifier);
      }
    },
    free: () => {
      freed = true;
      for (const proof of proofs.values()) freeProofSafe(proof);
      proofs.clear();
      maybeFreeClient();
    },
  };
}

export async function registerAccountNoteTag(
  midenClient: MidenClient,
  accountId: string,
): Promise<void> {
  const id = AccountId.fromHex(accountId);
  const tag = NoteTag.withAccountTarget(id);
  await midenClient.tags.add(tag.asU32());
}

/**
 * Wires each multisig for the app: sync before executing with a local-proving
 * fallback (proverFallback.ts), and re-submission of a built proposal when the
 * Guardian push fails transiently (proposalSubmission.ts).
 */
function prepareMultisig(multisig: Multisig): Multisig {
  retryProposalSubmission(multisig, {
    onRetry(attempt, error) {
      console.warn(`Guardian did not accept the proposal (attempt ${attempt}); retrying with the same data.`, error);
    },
  });
  configureProverWorkflow(multisig, {
    onPushed() {
      markExecutionPushed(multisig.accountId);
    },
    onFallback(error) {
      console.warn('Remote prover failed; proving on this device instead.', error);
      toast.info('The remote prover did not respond, so this transaction is being proved on this device. This can take a minute or two; keep this tab open.');
    },
  });
  return multisig;
}

export async function initMultisigClient(
  midenClient: MidenClient,
  guardianEndpoint: string,
  scheme?: SignatureScheme,
): Promise<{ client: MultisigClient; guardianCommitment: string; guardianPubkey?: string }> {
  const client = new MultisigClientClass(midenClient, {
    guardianEndpoint,
    midenRpcEndpoint: MIDEN_RPC_URL,
  });
  const pubkeyResp = await client.guardianClient.getPubkey(scheme);
  return { client, guardianCommitment: pubkeyResp.commitment, guardianPubkey: pubkeyResp.pubkey };
}

export async function createMultisigAccount(
  multisigClient: MultisigClient,
  signerCommitment: string,
  otherCommitments: string[],
  threshold: number,
  guardianCommitment: string,
  signer: Signer,
  guardianPublicKey?: string,
  procedureThresholds?: ProcedureThreshold[],
  signatureScheme: SignatureScheme = 'falcon',
): Promise<Multisig> {
  const signerCommitments = [signerCommitment, ...otherCommitments].map(normalizeCommitment);
  const config: MultisigConfig = {
    threshold,
    signerCommitments,
    guardianCommitment,
    guardianPublicKey,
    procedureThresholds,
    storageMode: 'private',
    signatureScheme,
  };
  const multisig = await multisigClient.create(config, signer);
  instrumentMultisig(multisig, multisigClient);
  return prepareMultisig(multisig);
}

export async function loadMultisigAccount(
  multisigClient: MultisigClient,
  accountId: string,
  signer: Signer,
): Promise<Multisig> {
  const multisig = await multisigClient.load(accountId, signer);
  instrumentMultisig(multisig, multisigClient);
  return prepareMultisig(multisig);
}

/** Restore an unused local account after Guardian registration was interrupted. */
export async function loadPendingMultisigAccount(
  multisigClient: MultisigClient,
  midenClient: MidenClient,
  accountId: string,
  signer: Signer,
): Promise<Multisig> {
  const account = await midenClient.accounts.get(accountId);
  if (!account || account.nonce().asInt() !== 0n) {
    throw new Error('No unused local account is available for Guardian registration recovery');
  }
  const signerCommitments = AccountInspector.getSignerPublicKeyCommitments(account);
  if (!signerCommitments.map(normalizeCommitment).includes(normalizeCommitment(signer.commitment))) {
    throw new Error('The selected signer is not authorized for this local account');
  }
  const guardianCommitment = AccountInspector.getGuardianPublicKeyCommitment(account);
  const guardian = multisigClient.guardianClient;
  const pubkey = await guardian.getPubkey(signer.scheme);
  if (normalizeCommitment(pubkey.commitment) !== normalizeCommitment(guardianCommitment)) {
    throw new Error('The local account belongs to a different Guardian');
  }
  const detected = AccountInspector.fromAccount(account);
  const config: MultisigConfig = {
    threshold: detected.threshold,
    signerCommitments,
    guardianCommitment,
    guardianPublicKey: pubkey.pubkey,
    signatureScheme: signer.scheme,
    procedureThresholds: Array.from(detected.procedureThresholds, ([procedure, threshold]) => ({ procedure, threshold })),
  };
  guardian.setSigner(signer);
  const multisig = new Multisig(account, config, guardian, signer, midenClient, accountId, MIDEN_RPC_URL);
  instrumentMultisig(multisig, multisigClient);
  return prepareMultisig(multisig);
}
