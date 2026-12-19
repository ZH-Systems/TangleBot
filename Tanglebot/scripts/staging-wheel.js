'use strict';

// Separate executable. Never imports src/index.js or discovers legacy env vars.
const fs = require('node:fs');
const { Client: PgClient } = require('pg');
const { createStagingWheelStore, createIsolatedDiscordWheelTransport, runStagingWheelTick } = require('../src/utils/eventWheelDelivery');
const { listenStagingWheelHttp } = require('../src/utils/stagingWheelHttp');
async function main() {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/staging-wheel.js private-local-config.json');
  const c = JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
  if (c.mode !== 'isolated-staging' || c.db?.host !== '127.0.0.1' ||
      !Number.isInteger(c.db.port) || c.db.port < 1024 || c.db.port > 65535 ||
      !/^tangle_rollout_staging_[a-z0-9_]+$/.test(c.db.database || '') ||
      c.db.user !== 'postgres' || typeof c.db.password !== 'string' || !c.db.password ||
      c.http?.port !== 55891) throw Error('Only explicitly configured disposable local PostgreSQL is supported');
  const db = new PgClient({host:c.db.host,port:c.db.port,database:c.db.database,user:c.db.user,password:c.db.password,ssl:false,connectionTimeoutMillis:3000,query_timeout:10000});
  await db.connect();
  let server, client, stopping = false, timer;
  const cleanup = async () => {
    stopping = true; clearTimeout(timer);
    if (client) client.destroy();
    if (server) await new Promise(resolve=>server.close(resolve));
    await db.end();
  };
  try {
    const r = await db.query('SELECT clan_internal.stage_rollout_guard() AS allowed');
    if (r.rows?.[0]?.allowed !== true) throw Error('Database staging guard rejected connection');
    const store = createStagingWheelStore(db);
    server = await listenStagingWheelHttp({store,actor:c.actor,token:c.http.token,origin:c.http.origin,eventIds:c.eventIds},c.http.port);
    if (c.discord?.enabled === true) {
      if (typeof c.discord.token !== 'string' || !c.discord.token || !c.discord.guildId || !Array.isArray(c.discord.channelIds) ||
          c.discord.confirmIsolatedTestGuild !== true) throw Error('Dedicated test bot and explicit isolated guild required');
      const { Client, GatewayIntentBits, Events } = require('discord.js');
      client = new Client({intents:[GatewayIntentBits.Guilds]});
      // Only this dedicated staging client is logged in; no commands, event
      // handlers, migration runner or production startup alert are loaded.
      const ready = new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(Error('Staging Discord client not ready')),15000);
        client.once(Events.ClientReady,()=>{clearTimeout(timeout);resolve();});
        client.once('error',err=>{clearTimeout(timeout);reject(err);});
      });
      await client.login(c.discord.token);
      await ready;
      const { command,createStagedWheelCommandHandler } = require('../src/utils/stagedWheelCommand');
      const handle = createStagedWheelCommandHandler({store,guildId:c.discord.guildId,eventIds:c.eventIds});
      if (c.discord.registerTestCommand === true) {
        const guild = await client.guilds.fetch(c.discord.guildId);
        if (guild.id !== c.discord.guildId) throw Error('Wrong test guild');
        await guild.commands.create(command);
      }
      client.on(Events.InteractionCreate, interaction=>{void handle(interaction).catch(()=>console.error('Staging command failed.'));});
      const transport = createIsolatedDiscordWheelTransport(client,{guildId:c.discord.guildId,channelIds:c.discord.channelIds});
      async function tick() {
        if (stopping) return;
        try { const result = await runStagingWheelTick({store,transport}); console.log('Staging wheel tick:',result); }
        catch { console.error('Staging tick blocked; inspect local service.'); }
        finally { if (!stopping) timer=setTimeout(tick,15000); }
      }
      void tick();
    }
    console.log('Local staging wheel API ready at 127.0.0.1:55891. No production dispatcher loaded.');
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{void cleanup().finally(()=>process.exit(0));});
  } catch (e) { await cleanup(); throw e; }
}
main().catch(()=>{console.error('Staging wheel startup blocked. Verify the explicit local configuration.');process.exitCode=1;});
