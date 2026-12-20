'use strict';

// Separate executable. Never imports src/index.js or discovers legacy env vars.
const fs = require('node:fs');
const { Client: PgClient } = require('pg');
const { createStagingWheelStore, createIsolatedDiscordWheelTransport, runStagingWheelTick } = require('../src/utils/eventWheelDelivery');
const { listenStagingWheelHttp } = require('../src/utils/stagingWheelHttp');
async function main() {
  const resendId=process.argv.length===5&&process.argv[3]==='--resend-enrollment'&&/^\d{15,22}$/.test(process.argv[4])?process.argv[4]:null;
  if (process.argv.length !== 3&&!resendId) throw Error('Usage: node scripts/staging-wheel.js private-local-config.json [--resend-enrollment discordId]');
  const c = JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
  if (c.mode !== 'isolated-staging' || c.db?.host !== '127.0.0.1' ||
      !Number.isInteger(c.db.port) || c.db.port < 1024 || c.db.port > 65535 ||
      !/^tangle_rollout_staging_[a-z0-9_]+$/.test(c.db.database || '') ||
      c.db.user !== 'postgres' || typeof c.db.password !== 'string' || !c.db.password ||
      c.http?.port !== 55891) throw Error('Only explicitly configured disposable local PostgreSQL is supported');
  const db = new PgClient({host:c.db.host,port:c.db.port,database:c.db.database,user:c.db.user,password:c.db.password,ssl:false,connectionTimeoutMillis:3000,query_timeout:10000});
  await db.connect();
  let server, runtimeServer, client, stopping = false, timer, runtimeTimer, accessPump, workers, runtime, publication, enrollment, bundle;
  const cleanup = async () => {
    stopping = true; clearTimeout(timer); clearTimeout(runtimeTimer);accessPump?.stop();
    if (client) client.destroy();
    if (runtimeServer) await new Promise(resolve=>runtimeServer.close(resolve));
    if (server) await new Promise(resolve=>server.close(resolve));
    await db.end();
  };
  try {
    const r = await db.query('SELECT clan_internal.stage_rollout_guard() AS allowed');
    if (r.rows?.[0]?.allowed !== true) throw Error('Database staging guard rejected connection');
    const store = createStagingWheelStore(db);
    server = await listenStagingWheelHttp({store,actor:c.actor,token:c.http.token,origin:c.http.origin,eventIds:c.eventIds},c.http.port);
    let wom, roleTransport, nicknameSubjects=[];
    if (c.runtime?.enabled === true) {
      const {createStagedRuntime}=require('../src/utils/stagedRuntimeService');
      const {createFixtureWomProvider,createReadOnlyWomProvider,createRegistrationReadOnlyWomProvider}=require('../src/utils/stagedWomProvider');
      const {listenStagedRuntimeHttp}=require('../src/utils/stagedRuntimeHttp');
      if (!Array.isArray(c.runtime.personas)||!c.runtime.personas.length||!Array.isArray(c.runtime.clanIds)||
          !c.runtime.personas.every(p=>c.runtime.clanIds.includes(p.actor?.clanId))) throw Error('Runtime persona scope required');
      if (c.runtime.wom?.mode==='read-only') wom=createReadOnlyWomProvider(c.runtime.wom);
      else if (c.runtime.wom?.mode==='fixture') {
        if(c.runtime.wom.registrationReadOnly){
          if(c.db.port!==55890||c.db.database!=='tangle_rollout_staging_smoke'||c.runtime.wom.registrationReadOnly.fixtureGroupId!=='987654900')throw Error('Dedicated interactive registration staging required');
          wom=createRegistrationReadOnlyWomProvider(c.runtime.wom);
          console.log('WOM registration: live GET only; membership restricted to explicitly selected test RSNs; competitions synthetic.');
        }else wom=createFixtureWomProvider(c.runtime.wom.fixtures);
      }
      else throw Error('Explicit WOM mode required');
      runtime=createStagedRuntime({db,wom,onAccessQueued:options=>accessPump?.poke(options)});
      runtimeServer=await listenStagedRuntimeHttp({runtime,personas:c.runtime.personas,origin:c.runtime.origin},55892);
    }
    if (c.discord?.enabled === true) {
      if (typeof c.discord.token !== 'string' || !c.discord.token || !c.discord.guildId || !Array.isArray(c.discord.channelIds) ||
          c.discord.confirmIsolatedTestGuild !== true) throw Error('Dedicated test bot and explicit isolated guild required');
      const { Client, GatewayIntentBits, Events, Partials } = require('discord.js');
      client = new Client({intents:[GatewayIntentBits.Guilds,GatewayIntentBits.DirectMessages],partials:[Partials.Channel]});
      // Only this dedicated staging client is logged in; no commands, event
      // handlers, migration runner or production startup alert are loaded.
      const ready = new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(Error('Staging Discord client not ready')),15000);
        client.once(Events.ClientReady,()=>{clearTimeout(timeout);resolve();});
        client.once('error',err=>{clearTimeout(timeout);reject(err);});
      });
      await client.login(c.discord.token);
      await ready;
      if(c.discord.applicationId!==undefined && client.application?.id!==c.discord.applicationId)throw Error('Unexpected staging application');
      if(c.discord.applicationId!==undefined && (client.guilds.cache.size!==1 || !client.guilds.cache.has(c.discord.guildId)))throw Error('Staging bot must belong only to the declared test guild');
      const allowedChannel=i=>i.guildId===c.discord.guildId&&c.discord.channelIds.includes(i.channelId);
      const { command,createStagedWheelCommandHandler } = require('../src/utils/stagedWheelCommand');
      const handle = createStagedWheelCommandHandler({store,guildId:c.discord.guildId,eventIds:c.eventIds});
      if (c.discord.registerTestCommand === true) {
        const guild = await client.guilds.fetch(c.discord.guildId);
        if (guild.id !== c.discord.guildId) throw Error('Wrong test guild');
        await guild.commands.create(command);
        if(runtime) await guild.commands.create(require('../src/utils/stagedRegistrationCommand').command);
      }
      client.on(Events.InteractionCreate, interaction=>{if(!allowedChannel(interaction))return;void handle(interaction).catch(()=>console.error('Staging command failed.'));});
      if(runtime) {
        const {createStagedRegistrationHandler}=require('../src/utils/stagedRegistrationCommand');
        const register=createStagedRegistrationHandler({runtime,guildId:c.discord.guildId,actors:c.runtime.personas.map(p=>p.actor)});
        client.on(Events.InteractionCreate,i=>{if(!allowedChannel(i))return;void register(i).catch(()=>console.error('Staged registration blocked.'));});
        if(c.runtime.roleDelivery?.enabled===true) {
          const {createStagedDiscordRoleTransport}=require('../src/utils/stagedDiscordRoleTransport');
          const personaIds=c.runtime.personas.filter(p=>p.actor.guildId===c.discord.guildId).map(p=>p.actor.discordId);
          const userIds=c.runtime.roleDelivery.userIds??personaIds;
          if(!Array.isArray(userIds)||!userIds.length||!userIds.every(id=>personaIds.includes(id)))throw Error('Invalid role delivery subject allowlist');
          roleTransport=createStagedDiscordRoleTransport(client,{guildId:c.discord.guildId,userIds,roleIds:c.runtime.roleDelivery.roleIds,confirmIsolatedTestGuild:true});
          if(c.discord.applicationId!==undefined)nicknameSubjects=c.runtime.personas.filter(p=>p.actor.guildId===c.discord.guildId&&p.actor.userId===null&&userIds.includes(p.actor.discordId)).map(p=>({clanId:p.actor.clanId,discordId:p.actor.discordId}));
          if(c.runtime.enrollment?.enabled===true){
            const e=c.runtime.enrollment;
            if(c.discord.applicationId===undefined||c.runtime.workers!==true||!Array.isArray(e.userIds)||!e.userIds.length||
               !e.userIds.every(id=>userIds.includes(id))||!c.discord.channelIds.includes(e.channelId))throw Error('Invalid isolated enrollment routing');
            const actors=c.runtime.personas.map(p=>p.actor).filter(a=>a.guildId===c.discord.guildId&&a.userId===null&&e.userIds.includes(a.discordId));
            if(actors.length!==e.userIds.length)throw Error('Invalid enrollment actors');
            const {createStagedEnrollment}=require('../src/utils/stagedEnrollment');
            const {createStagedOnboardingHandler}=require('../src/utils/stagedOnboardingInteraction');
            const {createStagedRegistrationBundle}=require('../src/utils/stagedRegistrationBundle');
            enrollment=createStagedEnrollment({db,roleTransport,client,guildId:c.discord.guildId,channelId:e.channelId,actors,renderPrompt:a=>bundle.render(a)});
            bundle=createStagedRegistrationBundle({db,runtime,client,guildId:c.discord.guildId,actors,authorizeDm:enrollment.authorizeDm});
            client.on(Events.InteractionCreate,i=>{void bundle.handle(i).catch(()=>console.error('Staged bundle interaction blocked.'));});
            const onboard=createStagedOnboardingHandler({runtime,guildId:c.discord.guildId,actors,authorizeDm:enrollment.authorizeDm});
            client.on(Events.InteractionCreate,i=>{if(i.guildId==null||i.channelId!==e.channelId||!allowedChannel(i))return;void onboard(i).catch(()=>console.error('Staged enrollment interaction blocked.'));});
            if(resendId){
              const subject=actors.find(a=>a.discordId===resendId);
              if(!subject)throw Error('Resend subject not allowlisted');
              const {resendEnrollment}=require('../src/utils/stagedEnrollmentResend');
              try{console.log('Manual enrollment resend:',await resendEnrollment({db,client,actor:c.actor,subject,guildId:c.discord.guildId,channelId:e.channelId}));}
              catch(error){
                const message=String(error?.message||'');
                const safe=/^(Staging bot missing channel permissions:|Test user missing channel permissions:|Test user is not currently|Expected exactly one pending|Operator lacks)/.test(message)?message:null;
                console.error('Manual enrollment resend blocked:',safe||(/^\d{5}$/.test(String(error?.code))?String(error.code):'local verification failed'));
              }
            }
          }
        }
      }
      if (runtime && c.runtime.publication?.enabled===true) {
        const {createPublicationWorker,createPublicationTransport}=require('../src/utils/stagedPublication');
        publication=createPublicationWorker({db,clanIds:c.runtime.clanIds,transport:createPublicationTransport(client,{guildId:c.discord.guildId,channelIds:c.discord.channelIds})});
      }
      const transport = createIsolatedDiscordWheelTransport(client,{guildId:c.discord.guildId,channelIds:c.discord.channelIds});
      async function tick() {
        if (stopping) return;
        try { const result = await runStagingWheelTick({store,transport}); console.log('Staging wheel tick:',result); }
        catch { console.error('Staging tick blocked; inspect local service.'); }
        finally { if (!stopping) timer=setTimeout(tick,15000); }
      }
      void tick();
    }
    if(runtime) {
      const {createOperationalWorkers}=require('../src/utils/stagedOperationalWorkers');
      workers=createOperationalWorkers({db,wom,clanIds:c.runtime.clanIds,roleTransport,roleMode:roleTransport?'isolated-test-guild':'fixture',nicknameSubjects});
      const {createStagedAccessPump}=require('../src/utils/stagedAccessPump');
      accessPump=createStagedAccessPump({run:options=>workers.accessTick(options),onError:()=>console.error('Staged Discord access delivery blocked.')});
      async function runtimeTick(){
        if(stopping)return;
        try{const pending=enrollment?await enrollment.prepareAll():[];if(pending.length)await workers.accessTick();if(enrollment&&pending.length)console.log('Staging enrollment:',await enrollment.notifyAll(pending));if(bundle)await bundle.refreshAll();await workers.tick({skipAccess:true});if(publication)console.log('Staging publications:',await publication.tick());}catch{console.error('Staged operational tick blocked.');}
        finally{if(!stopping)runtimeTimer=setTimeout(runtimeTick,60000);}
      }
      if(c.runtime.workers===true){
        if(roleTransport){accessPump.start();console.log('Staged Discord access worker: immediate wakeup, 5-second queue poll. WOM sync independent.');}
        void runtimeTick();
      }
      console.log('Staged operations API ready at 127.0.0.1:55892.');
    }
    console.log('Local staging wheel API ready at 127.0.0.1:55891. No production dispatcher loaded.');
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{void cleanup().finally(()=>process.exit(0));});
  } catch (e) { await cleanup(); throw e; }
}
main().catch(()=>{console.error('Staging wheel startup blocked. Verify the explicit local configuration.');process.exitCode=1;});
