# Deploying the USDCx Admin Console to Vercel

This covers deploying `bin/coordinator-frontend` in **admin mode**
(`NEXT_PUBLIC_APP_MODE=admin`) to Vercel, and the manual end-to-end
checklist to run against that deployment afterward. The same app also builds
as the default **wallet mode** (omit `NEXT_PUBLIC_APP_MODE`, or set it to
anything other than `admin`) -- `src/config/appMode.ts` is the only switch.
`NEXT_PUBLIC_*` values are inlined at build time, so one build is one mode on
one network.

Versions this build runs (see `bin/coordinator-frontend/README.md`):
`@miden-sdk/*` 0.19.2, and the Guardian packages
(`@openzeppelin/guardian-client`, `@openzeppelin/miden-multisig-client`)
0.22.0. For this app they send Guardian the same requests as 0.21.0,
which was checked against Guardian 0.20.0 servers.

## Project setup

This is a monorepo: the Next.js app lives at `bin/coordinator-frontend`, not
the repo root.

- **Root Directory:** set the Vercel project's Root Directory to
  `bin/coordinator-frontend`. `vercel.json` in that directory pins
  `framework: nextjs`, `installCommand: npm ci`, and `buildCommand: npm run
  build`.
- `next.config.mjs` sets `output: 'standalone'`. That setting is for the
  Docker self-host path (`Dockerfile.coordinator-frontend`) -- Vercel's
  builder ignores it and supplies its own output/runtime packaging. No
  action needed; it is harmless to leave in place for a Vercel deploy.
- Node 20+ (the app's `engines.node` requirement); Vercel's current default
  Node runtime satisfies this.
- **Deploys are manual.** The two Vercel projects are deployed by hand with
  the Vercel CLI and are not connected to Git: pushing or merging does not
  deploy anything.

## Required environment variables (admin deploy)

Set these as Vercel Project → Settings → Environment Variables, scoped to
whichever Vercel environment (Production/Preview) is being used for the
admin console. Every endpoint is a full `https://` URL: the app has no
built-in endpoints, rejects SDK shorthands such as `devnet` or `testnet`, and
a missing or invalid value stops it at start-up with a message naming the
variable (`src/config/psm.ts`). The values below are for devnet; RPC, note
transport and Guardian must all be on the network named by
`NEXT_PUBLIC_MIDEN_NETWORK`, and nothing cross-checks that.

| Variable | Value | Notes |
|---|---|---|
| `NEXT_PUBLIC_APP_MODE` | `admin` | Switches the build to the admin console (`src/config/appMode.ts`). Without this the app builds and serves the wallet instead. |
| `NEXT_PUBLIC_USDCX_FAUCET_ID` | the USDCx faucet account ID this console administers | Each configured contract is read from the node at runtime; a missing id simply omits that contract. |
| `NEXT_PUBLIC_USDCX_FEE_FAUCET_ID` | the chain's native fee faucet account ID | Read-only reference used by `set_note_fee`. |
| `NEXT_PUBLIC_AGGLAYER_BRIDGE_ID` | the AggLayer bridge account id | Optional. When set, the console also administers the bridge; the console shown is the one where the connected account holds roles (a switcher appears when it holds roles on both). |
| `NEXT_PUBLIC_GUARDIAN_ENDPOINT` | `https://guardian-devnet.openzeppelin.com` | Full URL of the Guardian server (0.20.0) the console talks to. There is no fallback Guardian. |
| `NEXT_PUBLIC_MIDEN_RPC_URL` | `https://rpc.devnet.miden.io` | Full `https://` origin of the node RPC, no path, query or credentials. A shorthand such as `devnet` is rejected at start-up. Same network as Guardian. |
| `NEXT_PUBLIC_MIDEN_NOTE_TRANSPORT_URL` | the full `https://` origin of the note transport for that network | Same rules as the RPC URL; `devnet` is rejected. `.env.example` gives `https://transport.miden.io` for testnet. For devnet, `https://transport.devnet.miden.io` appears only in a test fixture and is **unverified** as the live endpoint; confirm it before use. |
| `NEXT_PUBLIC_MIDEN_NETWORK` | `devnet` | Required: one of `devnet`, `testnet`, `mainnet`, `local`, `custom`. Sets the wallet network, the Bech32 address prefix and the invitation-code rule (`src/lib/midenNetwork.ts`). It is not inferred from the RPC URL. |

Signers, as needed:

| Variable | Value | Notes |
|---|---|---|
| `NEXT_PUBLIC_PARA_API_KEY` | Para project API key | Para is offered only when a key is set; without one it appears nowhere in the app. |
| `NEXT_PUBLIC_PARA_ENVIRONMENT` | the key's environment: `sandbox`, `beta` (for `beta_…` keys) or `production` | Must match the key. The default, `development`, is Para's own local stack on `localhost` and is not for deployments. |
| `NEXT_PUBLIC_LOCAL_KEYS_ENABLED` | `true` | Opt-in. Offers local keys (a signing key kept unencrypted in the browser) in a production build on devnet, testnet or a local node. Never on mainnet or a custom network, whatever this is set to. Leave unset unless the deployment is for testing. |

Optional, deployment-dependent:

| Variable | When needed |
|---|---|
| `NEXT_PUBLIC_MIDEN_PROVER_URL` | Full `https://` origin of a remote prover; unset (or `local`) proves in the browser. See "Proving" below. A remote prover sees full transaction witnesses (including private note contents) -- a deliberate security trade-off, see `.env.example`. |
| `NEXT_PUBLIC_MIDEN_REGISTRATION_CODE` | Default node-registration invitation code on devnet, local and custom networks; defaults to `guardian`. Testnet pre-fills `00000`; mainnet has no default and requires the code the creator enters. |
| `NEXT_PUBLIC_GUARDIAN_ENDPOINTS` | Other Guardians users may switch to at runtime, as full URLs separated by commas. |
| `NEXT_PUBLIC_OTHER_NETWORK_APP_URL` | Full URL of the deployment for the other network, named in the notice shown when this site's local data was left by another network and had to be cleared. |
| `NEXT_PUBLIC_CHAT_ENDPOINT` | Assistant endpoint, if enabled. |
| `NEXT_PUBLIC_CSP_CONNECT_SRC` | See CSP section below. |

### Proving

A transaction stays valid only for a short time after it is built, and
executing, proving and submitting must fit inside it. Per the measurements in
`bin/coordinator-frontend/README.md` ("Proving in the browser", SDK 0.19.2):
an ECDSA multisig proves in the browser in about 20 s and executes, with less
margin on slower machines; a Falcon multisig took about 61 s and expired, so
a deployment used with Falcon keys needs `NEXT_PUBLIC_MIDEN_PROVER_URL`.
Ledger signs with ECDSA, and local keys do by default.

### Content-Security-Policy allowlist

`src/lib/securityHeaders.ts` builds `connect-src` from `'self'` plus the
origins of the configured services only -- there is no wildcard for Miden or
Guardian hosts: `NEXT_PUBLIC_GUARDIAN_ENDPOINT`, every
`NEXT_PUBLIC_GUARDIAN_ENDPOINTS` entry, `NEXT_PUBLIC_MIDEN_RPC_URL`,
`NEXT_PUBLIC_MIDEN_NOTE_TRANSPORT_URL`, `NEXT_PUBLIC_MIDEN_PROVER_URL` and
`NEXT_PUBLIC_CHAT_ENDPOINT`, and Para's origins (`https://*.getpara.com`,
`wss://*.getpara.com`, `https://*.usecapsule.com` for every Para environment
except `development`, which allows Para's local stack on `localhost`
instead).

So with the variables above set, **no `NEXT_PUBLIC_CSP_CONNECT_SRC` addition
is needed**. Add an origin there (space- or comma-separated) only for
something else the page must reach. A Guardian users should be able to switch
to at runtime belongs in `NEXT_PUBLIC_GUARDIAN_ENDPOINTS`: the console's
guardian-URL check (`src/lib/guardianUrl.ts`) refuses any other Guardian
(apart from an origin listed in `NEXT_PUBLIC_CSP_CONNECT_SRC`), and its
message names `NEXT_PUBLIC_GUARDIAN_ENDPOINTS`.

## CI gate

`.github/workflows/test.yml`'s `frontend` job builds **both** app modes on
every PR and on pushes to `main` and `next` (wallet `npm run build`, then an
admin build with `NEXT_PUBLIC_APP_MODE=admin` and placeholder contract IDs),
plus `npm run test:admin`. A Vercel deploy should never be the first place an
admin-mode compile error is discovered -- if the admin build step in CI is
red, do not deploy. Because the Vercel projects are not connected to Git,
nothing enforces this: check CI for the commit being deployed by hand.

## Operational window: proposal expiry

A custom admin proposal built by this console carries a specific block number
(`boundBlockNum` in its recipe, `src/lib/admin/recipe.ts`), fixed at creation
so every signer rebuilds the same transaction. A proposal therefore has to be
**signed and executed while that binding is still valid**; after that it can
no longer be executed and must be **re-created** from scratch (new proposal,
new bound block, fresh signatures). Executing too late fails with the node's
error, which `describeExecutionError` (`src/lib/errors.ts`) rewords for an
expired transaction.

How long the window is has not been re-measured for this build. The figures
this document gave for Miden 0.17 (account history pruned after about 50
blocks, a transaction expiring about 20 blocks after its reference block) are
**unverified** against the current nodes; treat them as an order of magnitude
and re-create a proposal that has waited.

## Manual devnet end-to-end checklist

This is a **manual** checklist to run by hand against a live devnet
deployment after it goes up -- it is not automated by Task 14 or by CI. Use
at least two signer identities (e.g. two Ledger/Para accounts, or two local
keys, which a deployed build offers only with
`NEXT_PUBLIC_LOCAL_KEYS_ENABLED=true`) so the second-signer and role-gating
checks are real.

For **each of the 9 USDCx faucet actions** (`set_max_supply`, `set_min_burn`,
`set_note_fee`, `rbac_grant`, `rbac_revoke`, `set_attester`, `pause`,
`unpause`, `blocklist` -- `USDCX_PROFILE.actions` in
`src/lib/admin/target.ts`), and, when `NEXT_PUBLIC_AGGLAYER_BRIDGE_ID` is
set, each AggLayer bridge action (`rbac_grant`, `rbac_revoke`,
`rbac_set_admin`, `rbac_renounce`, `pause`, `unpause` --
`AGGLAYER_PROFILE.actions`), verify the full lifecycle:

1. **Create** the proposal from the admin console.
2. **Sign** with enough signers to reach the faucet's multisig threshold.
3. **Execute** the proposal.
4. **The contract consumes it** -- the consumption poller
   (`src/lib/admin/consumptionPoller.ts`, shown in the pending-proposal UI)
   reaches the terminal `applied` state, not just `executed` /
   `awaiting_consumption`.

Additional scenario checks (run once, against whichever actions naturally
exercise them):

- **Pause via a 1-of-N `DOM_PAUSER` multisig.** A multisig admin account
  where any single member holds `DOM_PAUSER` can pause the faucet with one
  signature -- confirm `pause` executes and applies with only one signer.
- **Unpause via a `DOM_UNPAUSER` majority.** Unlike pause, unpausing needs
  the multisig's normal signature threshold from members holding
  `DOM_UNPAUSER` -- confirm a single signature is *not* enough and the
  proposal only executes once threshold is met.
- **Unauthorized-role attempt is gated.** Attempt an action (e.g.
  `set_attester`) from an account that lacks the required role
  (`ATTEST_ADMIN`) and confirm the console blocks/greys out the action
  rather than allowing a doomed on-chain attempt (the target profile's
  `actionRole` mapping in `src/lib/admin/target.ts`, enforced in the admin
  UI).
- **Wrong-network account input is rejected.** Enter an account ID/address
  from a different network (e.g. testnet while the console is configured for
  devnet) into an admin form and confirm it is rejected client-side rather
  than silently accepted.
- **Browser-reload reconstruction.** Mid-flow (after creating a proposal,
  before it reaches `applied`), reload the browser tab and confirm the
  in-progress proposal state and its deterministic recipe reconstruct
  identically (byte-identical `TransactionRequest`, per ruling 4 in the task
  plan) rather than being lost or silently re-derived differently.
- **Second-signer reconstruction.** Have a second signer, on a separate
  browser/profile/device, open the same pending proposal and confirm they
  reconstruct and can sign the identical transaction bytes the first signer
  created (cross-signer determinism, not just same-browser persistence).
- **Last-ADMIN revoke is blocked.** Attempt an `rbac_revoke` of `ADMIN` that
  would leave the faucet with zero `ADMIN` members and confirm the
  guardrail in `src/lib/admin/guardrails.ts` blocks it (or, if the ADMIN
  member set could not be verified from the on-chain role scan, confirm the
  fallback typed-confirmation dialog appears instead of a silent allow).
