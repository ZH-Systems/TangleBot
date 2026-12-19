'use strict';

// Disconnected contract runner for staging fixtures. Do not import into
// live Discord dispatch or shared DB startup. All side effects are injected.
const snowflake = value => typeof value === 'string' && /^[0-9]{15,22}$/.test(value);
const arrayIds = list => Array.isArray(list) && list.every(snowflake) && new Set(list).size === list.length;
function validatePlan(plan) {
  if (!plan || typeof plan.job_id !== 'string' || typeof plan.lease_token !== 'string' ||
    !snowflake(plan.guild_id) || !snowflake(plan.discord_user_id) ||
    !arrayIds(plan.managed_role_ids) || plan.managed_role_ids.length !== 3 ||
    !arrayIds(plan.protected_role_ids) || !arrayIds(plan.desired_role_ids) || plan.desired_role_ids.length !== 1 ||
    plan.managed_role_ids.some(id => plan.protected_role_ids.includes(id) || id === plan.guild_id) ||
    !plan.desired_role_ids.every(id => plan.managed_role_ids.includes(id))) {
    throw new Error('Invalid managed-access plan');
  }
}
async function runStagedRoleDelivery({ mode, jobId, store, transport }) {
  if (!store || !transport || !((mode === 'fixture' && transport.fixtureOnly === true) || (mode === 'isolated-test-guild' && transport.isolatedTestGuild === true))) {
    throw new Error('Only disconnected fixture or explicit isolated test guild transport is supported');
  }
  const plan = await store.claim(jobId);
  if (!plan) return 'not_claimed';
  let attemptedMutation = false;
  const record = (outcome, observed = null) => store.record(plan.job_id, plan.lease_token, outcome, observed);
  const current = () => store.current(plan.job_id, plan.lease_token);
  const execute = async () => {
    try { validatePlan(plan); } catch { return ['blocked', null]; }
    if (plan.job_id !== jobId) return ['blocked', null];
    if (await current() !== true) return ['cancelled', null];
    const member = await transport.getMember(plan.guild_id, plan.discord_user_id);
    if (!member || member.guildId !== plan.guild_id || member.userId !== plan.discord_user_id ||
        member.manageable !== true || !arrayIds(member.roleIds)) {
      return ['blocked', null];
    }
    // Query only the configured managed IDs, never modify ranks or protected roles.
    for (const id of plan.managed_role_ids) {
      const role = await transport.getRole(plan.guild_id, id);
      if (!role || role.id !== id || role.guildId !== plan.guild_id || role.editable !== true ||
          role.integrationManaged !== false || role.safeOrdinaryAccess !== true || role.privileged !== false) {
        return ['blocked', null];
      }
    }
    const currentManaged = member.roleIds.filter(id => plan.managed_role_ids.includes(id));
    const removals = currentManaged.filter(id => !plan.desired_role_ids.includes(id));
    const additions = plan.desired_role_ids.filter(id => !currentManaged.includes(id));
    for (const [kind, ids] of [['remove', removals], ['add', additions]]) {
      for (const roleId of ids) {
        if (await current() !== true) return [attemptedMutation ? 'unknown' : 'cancelled', null];
        attemptedMutation = true; // Even a thrown provider response may have applied the operation.
        if (kind === 'remove') await transport.removeRole(plan.guild_id, plan.discord_user_id, roleId);
        else await transport.addRole(plan.guild_id, plan.discord_user_id, roleId);
      }
    }
    const observed = await transport.getMember(plan.guild_id, plan.discord_user_id);
    if (!observed || observed.guildId !== plan.guild_id || observed.userId !== plan.discord_user_id || !arrayIds(observed.roleIds)) {
      return ['unknown', null];
    } else if (await current() !== true) {
      return [attemptedMutation ? 'unknown' : 'cancelled', null];
    } else {
      return ['observed', observed.roleIds.filter(id => plan.managed_role_ids.includes(id))];
    }
  };
  let result;
  try { result = await execute(); } catch {
    // A caller receiving an error cannot assume a write was not applied.
    result = [attemptedMutation ? 'unknown' : 'retryable_no_write', null];
  }
  // Persist once. If this fails after a provider write, the lease must expire
  // into unknown; never rerun a write or fabricate successful delivery.
  return record(...result);
}
module.exports = { runStagedRoleDelivery, validatePlan };
