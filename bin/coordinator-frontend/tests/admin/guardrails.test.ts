import { describe, it, expect } from 'vitest';
import {
  decideLastAdmin,
  decideRoleSeparation,
  decideRevokeInFlight,
  decideAdminChurnInFlight,
  decideSetRoleAdmin,
  decideRoleMembership,
  inflightAdminRecipes,
  type GuardrailResult,
} from '@/lib/admin/guardrails';
import { encodeRecipeLabel, type AdminRecipe } from '@/lib/admin/recipe';
import { AGGLAYER_PROFILE, USDCX_PROFILE } from '@/lib/admin/target';

// Per ruling R-pre1: unit-test only the PURE `decide*` functions with injected data.
// `runGuardrails` wraps `rbac_role_members` over a real serialized faucet `Account`, which this
// suite does not attempt to construct (infeasible in JS) -- it is proven by the Rust crate's own
// tests and exercised end-to-end in Task 14.

const SELF = '0xaaa';
const OTHER = '0xbbb';
const salt = '0x' + '1'.repeat(64);

function recipe(overrides: Partial<AdminRecipe> = {}): AdminRecipe {
  return {
    recipeVersion: 1,
    action: 'rbac_revoke',
    senderAccountId: SELF,
    faucetId: '0xfff',
    feeFaucetId: '0xfee',
    networkId: 'devnet',
    actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER },
    saltHex: salt,
    boundBlockNum: 42,
    ...overrides,
  };
}

function expectLevel(result: GuardrailResult, level: GuardrailResult['level']) {
  expect(result.level).toBe(level);
}

describe('decideLastAdmin', () => {
  it('blocks revoking the only ADMIN', () => {
    const r = recipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER } });
    const result = decideLastAdmin([OTHER], SELF, r, USDCX_PROFILE);
    expectLevel(result, 'block');
  });

  it('is ok revoking one of two ADMIN holders by a different account', () => {
    const r = recipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER } });
    const result = decideLastAdmin([OTHER, SELF], '0xccc', r, USDCX_PROFILE);
    expectLevel(result, 'ok');
  });

  it('warns when the acting multisig revokes its own (non-last) ADMIN', () => {
    const r = recipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: SELF } });
    const result = decideLastAdmin([SELF, OTHER], SELF, r, USDCX_PROFILE);
    expectLevel(result, 'warn');
  });

  it('is ok for a revoke of a non-ADMIN role', () => {
    const r = recipe({ actionArgs: { action: 'rbac_revoke', role: 'DOM_PAUSER', accountId: OTHER } });
    const result = decideLastAdmin([OTHER], SELF, r, USDCX_PROFILE);
    expectLevel(result, 'ok');
  });

  it('is ok for a non-revoke action', () => {
    const r = recipe({
      action: 'rbac_grant',
      actionArgs: { action: 'rbac_grant', role: 'ADMIN', accountId: OTHER },
    });
    const result = decideLastAdmin([OTHER], SELF, r, USDCX_PROFILE);
    expectLevel(result, 'ok');
  });

  it('is case-insensitive when comparing account ids', () => {
    const r = recipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER.toUpperCase() } });
    const result = decideLastAdmin([OTHER], SELF, r, USDCX_PROFILE);
    expectLevel(result, 'block');
  });
});

describe('decideRoleSeparation', () => {
  it('blocks granting DOM_PAUSER to the acting multisig', () => {
    const r = recipe({
      action: 'rbac_grant',
      actionArgs: { action: 'rbac_grant', role: 'DOM_PAUSER', accountId: SELF },
    });
    const result = decideRoleSeparation(r, SELF);
    expectLevel(result, 'block');
  });

  it('blocks granting BLK_MANAGER to the acting multisig', () => {
    const r = recipe({
      action: 'rbac_grant',
      actionArgs: { action: 'rbac_grant', role: 'BLK_MANAGER', accountId: SELF },
    });
    const result = decideRoleSeparation(r, SELF);
    expectLevel(result, 'block');
  });

  it('is ok granting DOM_PAUSER to a different account', () => {
    const r = recipe({
      action: 'rbac_grant',
      actionArgs: { action: 'rbac_grant', role: 'DOM_PAUSER', accountId: OTHER },
    });
    const result = decideRoleSeparation(r, SELF);
    expectLevel(result, 'ok');
  });

  it('is ok granting ADMIN or ATTEST_ADMIN to the acting multisig', () => {
    const grantAdmin = recipe({
      action: 'rbac_grant',
      actionArgs: { action: 'rbac_grant', role: 'ADMIN', accountId: SELF },
    });
    expectLevel(decideRoleSeparation(grantAdmin, SELF), 'ok');

    const grantAttest = recipe({
      action: 'rbac_grant',
      actionArgs: { action: 'rbac_grant', role: 'ATTEST_ADMIN', accountId: SELF },
    });
    expectLevel(decideRoleSeparation(grantAttest, SELF), 'ok');
  });

  it('is ok for a non-grant action', () => {
    const r = recipe();
    expectLevel(decideRoleSeparation(r, SELF), 'ok');
  });
});

describe('decideRevokeInFlight', () => {
  it('warns when an in-flight proposal was created by the soon-revoked holder', () => {
    const revoke = recipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER } });
    const inflight = recipe({
      senderAccountId: OTHER,
      action: 'set_min_burn',
      actionArgs: { action: 'set_min_burn', minBurn: '5' },
    });
    const result = decideRevokeInFlight(revoke, [inflight]);
    expectLevel(result, 'warn');
  });

  it('is ok with no in-flight proposals', () => {
    const revoke = recipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER } });
    expectLevel(decideRevokeInFlight(revoke, []), 'ok');
  });

  it('is ok when in-flight proposals were created by other accounts', () => {
    const revoke = recipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER } });
    const inflight = recipe({
      senderAccountId: '0xccc',
      action: 'set_min_burn',
      actionArgs: { action: 'set_min_burn', minBurn: '5' },
    });
    expectLevel(decideRevokeInFlight(revoke, [inflight]), 'ok');
  });

  it('is ok for a non-revoke action', () => {
    const grant = recipe({
      action: 'rbac_grant',
      actionArgs: { action: 'rbac_grant', role: 'ADMIN', accountId: OTHER },
    });
    const inflight = recipe({ senderAccountId: OTHER });
    expectLevel(decideRevokeInFlight(grant, [inflight]), 'ok');
  });
});

const bridgeRecipe = (over: Partial<AdminRecipe> = {}): AdminRecipe => recipe({ target: 'agglayer', ...over });

describe('bridge guardrails', () => {
  it('blocks renouncing the last BRIDGE_ADMIN', () => {
    const r = bridgeRecipe({ action: 'rbac_renounce', actionArgs: { action: 'rbac_renounce', role: 'ADMIN' } });
    expectLevel(decideLastAdmin([SELF], SELF, r, AGGLAYER_PROFILE), 'block');
    expect(decideLastAdmin([SELF], SELF, r, AGGLAYER_PROFILE)).toMatchObject({ message: expect.stringContaining('BRIDGE_ADMIN') });
  });
  it('warns on renouncing BRIDGE_ADMIN while others remain, and ignores renouncing other roles', () => {
    const r = bridgeRecipe({ action: 'rbac_renounce', actionArgs: { action: 'rbac_renounce', role: 'ADMIN' } });
    expectLevel(decideLastAdmin([SELF, OTHER], SELF, r, AGGLAYER_PROFILE), 'warn');
    const p = bridgeRecipe({ action: 'rbac_renounce', actionArgs: { action: 'rbac_renounce', role: 'PAUSER' } });
    expectLevel(decideLastAdmin([SELF], SELF, p, AGGLAYER_PROFILE), 'ok');
  });
  it('blocks revoking the last BRIDGE_ADMIN with the bridge wording', () => {
    const r = bridgeRecipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER } });
    expect(decideLastAdmin([OTHER], SELF, r, AGGLAYER_PROFILE)).toMatchObject({ level: 'block', message: expect.stringContaining('bridge') });
  });
  it('USDCx wording still says ADMIN and faucet', () => {
    const r = recipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER } });
    expect(decideLastAdmin([OTHER], SELF, r, USDCX_PROFILE)).toMatchObject({ level: 'block', message: expect.stringContaining('faucet') });
  });
  it('warns when an ADMIN grant and an ADMIN revoke/renounce are in flight together', () => {
    const grant = bridgeRecipe({ action: 'rbac_grant', actionArgs: { action: 'rbac_grant', role: 'ADMIN', accountId: OTHER } });
    const revoke = bridgeRecipe({ actionArgs: { action: 'rbac_revoke', role: 'ADMIN', accountId: OTHER } });
    const renounce = bridgeRecipe({ action: 'rbac_renounce', actionArgs: { action: 'rbac_renounce', role: 'ADMIN' } });
    expectLevel(decideAdminChurnInFlight(grant, [revoke]), 'warn');
    expectLevel(decideAdminChurnInFlight(revoke, [grant]), 'warn');
    expectLevel(decideAdminChurnInFlight(renounce, [grant]), 'warn');
    expectLevel(decideAdminChurnInFlight(grant, [grant]), 'ok');
    const pauserGrant = bridgeRecipe({ action: 'rbac_grant', actionArgs: { action: 'rbac_grant', role: 'PAUSER', accountId: OTHER } });
    expectLevel(decideAdminChurnInFlight(pauserGrant, [revoke]), 'ok');
    // Not a USDCx rule.
    expectLevel(decideAdminChurnInFlight(recipe({ action: 'rbac_grant', actionArgs: { action: 'rbac_grant', role: 'ADMIN', accountId: OTHER } }), [recipe()]), 'ok');
  });
});

describe('decideSetRoleAdmin', () => {
  const setAdmin = (role: string, adminRole: string | null) =>
    recipe({ action: 'rbac_set_admin', target: 'agglayer', actionArgs: { action: 'rbac_set_admin', role, adminRole } });

  it('blocks re-parenting the root role to any other role', () => {
    const result = decideSetRoleAdmin(setAdmin('ADMIN', 'PAUSER'), AGGLAYER_PROFILE);
    expectLevel(result, 'block');
    expect(result.level === 'block' && result.message).toMatch(/delegate BRIDGE_ADMIN administration to another role; the root role must stay self-administered/);
    expectLevel(decideSetRoleAdmin(setAdmin('ADMIN', 'ADMIN'), AGGLAYER_PROFILE), 'block');
  });

  it('warns when another role is delegated to a non-root admin role', () => {
    const result = decideSetRoleAdmin(setAdmin('GER_INJECTOR', 'FAUCET_MNGR'), AGGLAYER_PROFILE);
    expectLevel(result, 'warn');
    expect(result.level === 'warn' && result.message).toBe(
      "GER_INJECTOR will then be granted/revoked by FAUCET_MNGR holders, not by BRIDGE_ADMIN; the console's action gating assumes the root admin.",
    );
  });

  it('is ok when clearing to the default root admin or naming the root itself', () => {
    expectLevel(decideSetRoleAdmin(setAdmin('PAUSER', null), AGGLAYER_PROFILE), 'ok');
    expectLevel(decideSetRoleAdmin(setAdmin('ADMIN', null), AGGLAYER_PROFILE), 'ok');
    expectLevel(decideSetRoleAdmin(setAdmin('PAUSER', 'ADMIN'), AGGLAYER_PROFILE), 'ok');
  });

  it('ignores other actions', () => {
    expectLevel(decideSetRoleAdmin(recipe(), USDCX_PROFILE), 'ok');
  });
});

describe('decideRoleMembership', () => {
  it('warns when granting a role the account already holds', () => {
    const r = recipe({ action: 'rbac_grant', actionArgs: { action: 'rbac_grant', role: 'DOM_PAUSER', accountId: OTHER } });
    const result = decideRoleMembership([OTHER, '0xddd'], r, USDCX_PROFILE);
    expectLevel(result, 'warn');
    expect(result.level === 'warn' && result.message).toContain('already holds');
  });

  it('is ok granting a role to an account that does not hold it', () => {
    const r = recipe({ action: 'rbac_grant', actionArgs: { action: 'rbac_grant', role: 'DOM_PAUSER', accountId: OTHER } });
    expectLevel(decideRoleMembership(['0xddd'], r, USDCX_PROFILE), 'ok');
  });

  it('warns when revoking a role the account does not hold', () => {
    const r = recipe({ actionArgs: { action: 'rbac_revoke', role: 'DOM_PAUSER', accountId: OTHER } });
    const result = decideRoleMembership(['0xddd'], r, USDCX_PROFILE);
    expectLevel(result, 'warn');
    expect(result.level === 'warn' && result.message).toContain('does not hold');
  });

  it('is ok revoking a role the account holds', () => {
    const r = recipe({ actionArgs: { action: 'rbac_revoke', role: 'DOM_PAUSER', accountId: OTHER } });
    expectLevel(decideRoleMembership([OTHER], r, USDCX_PROFILE), 'ok');
  });

  it('compares account ids case-insensitively and ignores other actions', () => {
    const r = recipe({ action: 'rbac_grant', actionArgs: { action: 'rbac_grant', role: 'DOM_PAUSER', accountId: '0xBBB' } });
    expectLevel(decideRoleMembership([OTHER], r, USDCX_PROFILE), 'warn');
    expectLevel(decideRoleMembership([OTHER], recipe({ action: 'pause', actionArgs: { action: 'pause' } }), USDCX_PROFILE), 'ok');
  });
});

describe('inflightAdminRecipes (the open admin proposals the guardrails weigh a new one against)', () => {
  const recipe: AdminRecipe = {
    recipeVersion: 1, action: 'pause', senderAccountId: '0xms', faucetId: '0xfff', feeFaucetId: '0xfee',
    networkId: 'testnet', actionArgs: { action: 'pause' }, saltHex: '0x' + '1'.repeat(64), boundBlockNum: 1,
  };
  const p = (id: string, status: string, proposalType = 'custom') =>
    ({ id, status, metadata: { proposalType, rawProposalType: encodeRecipeLabel(recipe) } });

  it('counts open admin proposals', () => {
    expect(inflightAdminRecipes([p('0xa', 'pending'), p('0xb', 'ready')], new Set())).toEqual([recipe, recipe]);
  });

  it('leaves out finished proposals, other types, unreadable labels and ones this browser discarded', () => {
    const list = [
      p('0xa', 'finalized'), p('0xb', 'pending', 'p2id'), p('0xc', 'pending'),
      { id: '0xd', status: 'pending', metadata: { proposalType: 'custom', rawProposalType: 'nonsense' } },
    ];
    expect(inflightAdminRecipes(list, new Set(['0xc']))).toEqual([]);
  });

  // An outdated proposal (its nonce slot taken) or one whose verification failed for good can
  // never execute: counting it would warn about churn that cannot happen.
  it('leaves out proposals that can no longer execute', () => {
    const at = (id: string, nonce: number, verification: { status: string; retryable?: boolean } = { status: 'verified' }) => ({ ...p(id, 'pending'), nonce, verification });
    const list = [at('0xold', 5), at('0xbad', 9, { status: 'failed', retryable: false }), at('0xlive', 6), at('0xretry', 7, { status: 'failed', retryable: true })];
    expect(inflightAdminRecipes(list, new Set(), 5n)).toEqual([recipe, recipe]);
    expect(inflightAdminRecipes(list, new Set(), null)).toHaveLength(3);
  });
});
