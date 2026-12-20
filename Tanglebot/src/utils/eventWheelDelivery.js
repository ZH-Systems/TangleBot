'use strict';

// Shared canonical wheel delivery. No legacy startup registration; the caller
// must supply a staging database and an explicitly isolated Discord transport.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const snowflake = value => typeof value === 'string' && /^[0-9]{17,20}$/.test(value);
function checkPlan(plan, claimId) {
  if (!plan || !UUID.test(claimId) || plan.claim_id !== claimId ||
      typeof plan.lease_token !== 'string' || !UUID.test(plan.lease_token) ||
      !snowflake(plan.guild_id) || !snowflake(plan.channel_id) ||
      !Array.isArray(plan.slices) || plan.slices.length < 2 || plan.slices.length > 50 ||
      !plan.slices.every(n => Number.isSafeInteger(n) && n > 0 && n <= 10000) ||
      !Number.isSafeInteger(plan.slice_index) || plan.slice_index < 1 || plan.slice_index > plan.slices.length ||
      plan.distance !== plan.slices[plan.slice_index - 1] ||
      ![plan.start_step, plan.landing_step, plan.connector_step, plan.final_step].every(n => Number.isSafeInteger(n) && n > 0 && n <= 10000) ||
      plan.final_step !== Math.max(plan.start_step, plan.connector_step) ||
      plan.landing_step < plan.start_step || plan.landing_step > plan.start_step + plan.distance ||
      typeof plan.team !== 'string' || typeof plan.task !== 'string' || !plan.task.trim() ||
      typeof plan.final_task !== 'string' || !plan.final_task.trim() || typeof plan.automatic !== 'boolean') {
    throw new Error('Invalid immutable wheel result');
  }
}
const clip = text => text.replace(/[\r\n]/g, ' ').slice(0, 160);
function resultText(plan) {
  return [
    `Completed: ${clip(plan.task)}`,
    `Wheel result: ${plan.distance}`,
    `Landed on: ${clip(plan.final_task)}`,
  ].join('\n');
}
async function renderCommittedWheel(plan) {
  const { createSpinGif, GIF_TOTAL_MS } = require('../commands/spinwheel');
  return { bytes: createSpinGif(plan.slices.map(String), plan.slice_index - 1), durationMs: GIF_TOTAL_MS };
}
async function runEventWheelDelivery({ claimId, store, transport, render = renderCommittedWheel, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  if (!store || typeof store.claimAnimation !== 'function' || typeof store.currentAnimation !== 'function' || !transport || transport.isolated !== true || !UUID.test(claimId)) {
    throw new Error('Explicit isolated wheel transport and store required');
  }
  const plan = await store.claimAnimation(claimId);
  if (!plan) return 'not_claimed';
  let attemptedSend = false;
  let responseId = null;
  let outcome;
  try {
    checkPlan(plan, claimId);
    if (!await transport.isAllowed(plan.guild_id, plan.channel_id)) throw new Error('Unapproved destination');
    const rendered = await render(plan);
    if (!Buffer.isBuffer(rendered.bytes) || rendered.bytes.length === 0 || rendered.bytes.length > 10 * 1024 * 1024 ||
        !Number.isFinite(rendered.durationMs) || rendered.durationMs < 0 || rendered.durationMs > 20000) throw new Error('Invalid animation');
    // Render before attempting a provider write. A timeout after send starts
    // cannot prove that Discord did not receive the message.
    if (await store.currentAnimation(claimId, plan.lease_token) !== true) throw new Error('Animation lease expired');
    attemptedSend = true;
    responseId = await transport.send(plan.guild_id, plan.channel_id, {
      content: `Completed: ${clip(plan.task)}\nSpinning the wheel…`,
      files: [{ attachment: rendered.bytes, name: 'wheel.gif' }],
      allowedMentions: { parse: [] },
    });
    if (!snowflake(responseId)) throw new Error('Missing Discord message identity');
    await sleep(rendered.durationMs);
    await transport.reveal(plan.guild_id, plan.channel_id, responseId, { content: resultText(plan), allowedMentions: { parse: [] } });
    outcome = 'delivered';
  } catch {
    outcome = attemptedSend ? 'unknown' : 'no_send';
  }
  // Never retry a provider write when persistence itself is uncertain.
  await store.finishAnimation(claimId, plan.lease_token, outcome, outcome === 'delivered' ? responseId : null);
  return outcome;
}
function createIsolatedDiscordWheelTransport(client, { guildId, channelIds } = {}) {
  if (!snowflake(guildId) || !Array.isArray(channelIds) || !channelIds.length ||
      !channelIds.every(snowflake) || !client?.channels?.fetch) throw new Error('Explicit staging guild and channels required');
  const allowed = new Set(channelIds);
  async function channel(expectedGuild, id) {
    if (expectedGuild !== guildId || !allowed.has(id)) throw new Error('Destination not allowlisted');
    const value = await client.channels.fetch(id);
    if (!value || value.id !== id || value.guildId !== guildId || typeof value.send !== 'function' || !value.messages?.fetch) throw new Error('Wrong Discord destination');
    return value;
  }
  return {
    isolated: true,
    async isAllowed(g, c) { await channel(g, c); return true; },
    async send(g, c, payload) { return (await (await channel(g, c)).send(payload)).id; },
    async reveal(g, c, id, payload) {
      const message = await (await channel(g, c)).messages.fetch(id);
      if (message.id !== id || message.channelId !== c || message.author?.id !== client.user?.id) throw new Error('Wrong animation message');
      await message.edit(payload);
    },
  };
}
function createStagingWheelStore(db) {
  if (!db || typeof db.query !== 'function') throw new Error('Explicit staging query client required');
  async function guard() {
    const r = await db.query('SELECT clan_internal.stage_rollout_guard() AS allowed');
    if (r.rows?.[0]?.allowed !== true) throw new Error('Wrong staging database or contract');
  }
  async function call(sql, params) {
    await guard(); return (await db.query(sql, params)).rows?.[0]?.value ?? null;
  }
  return {
    async spin(claimId, actorUserId, discordId, automatic = false) {
      return call('SELECT clan_internal.stage_event_wheel_spin($1::uuid,$2::uuid,$3::text,$4::boolean) AS value', [claimId, actorUserId, discordId, automatic]);
    },
    async status(eventId, actorUserId, discordId) {
      return call('SELECT clan_internal.stage_event_wheel_status($1::uuid,$2::uuid,$3::text) AS value', [eventId,actorUserId,discordId]);
    },
    async manualSpin(eventId, claimId, actorUserId, discordId) {
      return call('SELECT clan_internal.stage_event_wheel_manual($1::uuid,$2::uuid,$3::uuid,$4::text) AS value', [eventId,claimId,actorUserId,discordId]);
    },
    async discordManualSpin(eventId, claimId, guildId, discordId) {
      return call('SELECT clan_internal.stage_event_wheel_discord_manual($1::uuid,$2::uuid,$3::text,$4::text) AS value', [eventId,claimId,guildId,discordId]);
    },
    async currentAnimation(id, lease) {
      return call("SELECT EXISTS(SELECT 1 FROM clan_internal.event_wheel_animation_jobs WHERE claim_id=$1::uuid AND lease_token=$2::uuid AND state='rendering' AND lease_until>clock_timestamp()) AS value", [id,lease]);
    },
    async claimAnimation(id) {
      // Resolve the actual committed final tile, not the pre-connector landing
      // step or the team's potentially newer position. Preserve an empty claim.
      return call(`
        WITH claimed AS MATERIALIZED (
          SELECT clan_internal.stage_claim_wheel_animation($1::uuid) AS value
        )
        SELECT CASE WHEN c.value IS NULL THEN NULL ELSE
          c.value || jsonb_build_object('final_task', (
            SELECT b.title FROM public.board_tiles b
            JOIN clan_internal.event_wheel_entitlements x ON x.event_id=b.event_id
            WHERE x.claim_id=$1::uuid AND b.id=(c.value->>'final_tile_id')::uuid
          ))
        END AS value FROM claimed c`, [id]);
    },
    async finishAnimation(id, lease, outcome, message) { return call('SELECT clan_internal.stage_finish_wheel_animation($1::uuid,$2::uuid,$3::text,$4::text) AS value', [id, lease, outcome, message]); },
    async due(limit = 20) {
      await guard();
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid batch limit');
      const result = await db.query(`
        SELECT x.claim_id FROM clan_internal.event_wheel_entitlements x
        WHERE x.due_at<=clock_timestamp()
          AND NOT EXISTS(SELECT 1 FROM clan_internal.event_wheel_results r WHERE r.claim_id=x.claim_id)
        ORDER BY x.cleared_at,x.claim_id LIMIT $1`, [limit]);
      return result.rows.map(row => row.claim_id);
    },
    async animations(limit = 20) {
      await guard();
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid batch limit');
      const result = await db.query(`
        SELECT claim_id FROM clan_internal.event_wheel_animation_jobs
        WHERE state='queued' OR (state='rendering' AND lease_until<=clock_timestamp())
        ORDER BY recorded_at,claim_id LIMIT $1`, [limit]);
      return result.rows.map(row => row.claim_id);
    },
  };
}
async function runStagingWheelTick({ store, transport, render, sleep, limit = 20 }) {
  // No interval registration or credentials here. The explicit staging host
  // schedules this non-overlapping tick. Database locks serialize competing ticks.
  if (!transport || transport.isolated !== true) throw new Error('Only isolated staging transport supported');
  const results = { spins: 0, blocked: 0, deliveries: 0, deliveryReview: 0, noSend: 0, deliveryErrors: 0 };
  for (const id of await store.due(limit)) {
    try {
      const result = await store.spin(id, null, null, true);
      if (result?.claim_id === id) results.spins++; else results.blocked++;
    } catch { results.blocked++; }
  }
  for (const id of await store.animations(limit)) {
    try {
      const state = await runEventWheelDelivery({ claimId: id, store, transport, render, sleep });
      if (state === 'delivered') results.deliveries++;
      else if (state === 'unknown') results.deliveryReview++;
      else if (state === 'no_send') results.noSend++;
    } catch { results.deliveryErrors++; }
  }
  return results;
}
module.exports = { checkPlan, resultText, renderCommittedWheel, runEventWheelDelivery, createIsolatedDiscordWheelTransport, createStagingWheelStore, runStagingWheelTick };
