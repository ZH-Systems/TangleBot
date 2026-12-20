'use strict';

// M05 candidate contract. Remains opt-in; shared runtime activation is deliberately
// blocked until domain adapters and grants are implemented and verified.
const CONTRACT_VERSION = 1;
const SUPPORTED_MODE = new Set(['legacy', 'shared']);
function databaseMode(env = process.env) {
  const mode = env.TANGLEBOT_DATABASE_MODE ?? 'legacy';
  if (!SUPPORTED_MODE.has(mode)) throw new Error('Unknown TANGLEBOT_DATABASE_MODE');
  return mode;
}
function assertLegacyMigrationsAllowed(env = process.env) {
  if (databaseMode(env) !== 'legacy') {
    throw new Error('Legacy migrations prohibited in shared mode');
  }
}
async function checkSharedDatabase(db, { expectedDatabase, expectedRole = 'tanglebot' } = {}) {
  if (!expectedDatabase || typeof expectedDatabase !== 'string') throw new Error('Expected database identity required');
  if (!db || typeof db.query !== 'function') throw new Error('Explicit DB client required');
  const result = await db.query(
    'select current_database() as database_name, current_user as role_name, version::text as contract_version from clan_internal.rollout_contract where singleton = true'
  );
  const row = result.rows?.[0];
  if (!row || row.database_name !== expectedDatabase || row.role_name !== expectedRole ||
      row.contract_version !== String(CONTRACT_VERSION)) {
    throw new Error('Shared database identity/contract mismatch');
  }
  // A version/identity check alone cannot prove complete permissions or adapters.
  return { version: CONTRACT_VERSION, role: expectedRole, mode: 'shared', activationReady: false };
}
module.exports = { databaseMode, assertLegacyMigrationsAllowed, checkSharedDatabase, CONTRACT_VERSION };
