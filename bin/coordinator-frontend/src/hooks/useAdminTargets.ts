'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMultisig } from '@/contexts/MultisigContext';
import { getAdminTargets } from '@/config/adminConfig';
import { initAdminWasm } from '@/lib/admin/noteBuilders';
import { accountIdHexFromBech32 } from '@/lib/admin/directAction';
import { evaluateRoles } from '@/lib/admin/roles';
import { canSyncContracts, fetchFaucetBytes, observeAppSync, observeNonceChange, type AppSyncTracker } from '@/lib/admin/faucetAccount';
import type { TargetEvaluation } from '@/lib/admin/targetSelection';

/** The per-target contract bytes, as the forms and guardrails consume them. */
export type FaucetBytesState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; bytes: Uint8Array };

export type AdminTargetsState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; evaluations: TargetEvaluation[] };

/**
 * Reads every configured contract from the node and evaluates the roles of the acting multisig
 * and, when Bread is the active wallet source, of the Bread account. One target failing (private,
 * missing, RPC error) is reported on that target only; it never degrades to "no roles".
 * The contracts are read whenever a Miden client exists, connected or not (the state card and the
 * roles page need no account); a party that is absent has `null` roles. `idle` only without a client.
 */
const QUIET_REREAD_MS = 30_000;

/** The account id the app loads automatically after start-up, if one is saved. */
function savedAccountId(): string | null {
  try {
    return localStorage.getItem('currentWalletId');
  } catch {
    return null;
  }
}

export function useAdminTargets(): { state: AdminTargetsState; refresh: () => void } {
  const {
    midenClient,
    multisig,
    walletSource,
    midenWalletSession,
    syncingState,
    loadingAccount,
    creating,
    guardianRegistrationRequired,
    registeringOnGuardian,
    chainSyncs,
    accountNonce,
  } = useMultisig();
  const allowSync = canSyncContracts({
    hasMultisig: Boolean(multisig),
    savedAccountPending: !multisig && savedAccountId() !== null,
    loadingAccount,
    creating,
    syncingState,
    guardianRegistrationRequired,
    registeringOnGuardian,
  });
  const allowSyncRef = useRef(allowSync);
  allowSyncRef.current = allowSync;
  const [state, setState] = useState<AdminTargetsState>({ status: 'idle' });
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  // Quiet re-reads keep the current state on screen until the new one arrives, so the page
  // does not flash "Detecting roles" for a routine check. The contracts change under this tab:
  // another admin or a Bread account can pause, grant or revoke at any time, and the acting
  // multisig's own executes land after the first read. So: after every Sync, whenever the acting
  // multisig's nonce moves (it executed something), and every 30 s while the tab is visible.
  const quiet = useRef(false);
  const [quietTick, setQuietTick] = useState(0);
  const reread = useCallback(() => {
    quiet.current = true;
    setQuietTick((t) => t + 1);
  }, []);
  // A re-read right after the app's Sync reads the store that Sync just brought up to date, but
  // only if its chain sync succeeded: after a failed one, the re-read syncs for itself.
  const appSync = useRef<AppSyncTracker>({ syncing: syncingState, countAtStart: chainSyncs });
  const justSynced = useRef(false);
  useEffect(() => {
    const seen = observeAppSync(appSync.current, syncingState, chainSyncs);
    appSync.current = seen.tracker;
    if (seen.finished) {
      justSynced.current = seen.justSynced;
      reread();
    }
  }, [syncingState, chainSyncs, reread]);
  const lastNonce = useRef(accountNonce);
  useEffect(() => {
    const next = observeNonceChange(lastNonce.current, accountNonce, allowSync);
    lastNonce.current = next.last;
    if (next.changed) reread();
  }, [accountNonce, allowSync, reread]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (allowSyncRef.current && document.visibilityState === 'visible') reread();
    }, QUIET_REREAD_MS);
    return () => clearInterval(timer);
  }, [reread]);

  const breadAddress =
    walletSource === 'miden-wallet' && midenWalletSession.connected ? (midenWalletSession.address ?? null) : null;

  useEffect(() => {
    if (!midenClient) {
      setState({ status: 'idle' });
      return;
    }
    let cancelled = false;
    const silent = quiet.current;
    quiet.current = false;
    const synced = justSynced.current;
    justSynced.current = false;
    if (!silent) setState({ status: 'loading' });
    (async () => {
      await initAdminWasm();
      if (cancelled) return;
      const breadAccountId = breadAddress ? accountIdHexFromBech32(breadAddress) : null;
      const actingAccountId = multisig ? (() => {
        const id = multisig.account.id();
        try {
          return id.toString();
        } finally {
          try { id.free(); } catch { /* best-effort WASM cleanup */ }
        }
      })() : null;
      const evaluations = await Promise.all(
        getAdminTargets().map(async (target): Promise<TargetEvaluation> => {
          try {
            const bytes = await fetchFaucetBytes(midenClient, target.contractId, { synced, allowSync: allowSyncRef.current });
            return {
              target,
              status: 'ready',
              bytes,
              roles: actingAccountId ? evaluateRoles(bytes, actingAccountId, target) : null,
              breadRoles: breadAccountId ? evaluateRoles(bytes, breadAccountId, target) : null,
              breadAccountId,
            };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return { target, status: 'error', roles: null, breadRoles: null, breadAccountId, message: `Could not read the ${target.labels.contractNoun}: ${message}` };
          }
        }),
      );
      if (!cancelled) setState({ status: 'ready', evaluations });
    })().catch((err) => {
      // initAdminWasm or bech32 parsing failed: every target is unreadable.
      if (cancelled) return;
      const message = err instanceof Error ? err.message : String(err);
      setState({
        status: 'ready',
        evaluations: getAdminTargets().map((target) => ({ target, status: 'error', roles: null, breadRoles: null, breadAccountId: null, message })),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [midenClient, multisig, breadAddress, tick, quietTick]);

  return { state, refresh };
}

/** The active target's bytes in the shape the action forms and guardrails take. */
export function bytesStateOf(active: TargetEvaluation | null, state: AdminTargetsState): FaucetBytesState {
  if (state.status !== 'ready' || !active) return { status: 'loading' };
  if (active.status === 'error') return { status: 'error', message: active.message ?? 'unreadable' };
  return { status: 'ready', bytes: active.bytes! };
}
