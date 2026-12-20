'use strict';
// Explicit manual acceptance runner. Does not load .env or the production bot.
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {Client:PgClient}=require('pg');
const {Client,GatewayIntentBits,Events}=require('discord.js');
const {createFixtureWomProvider,createReadOnlyWomProvider}=require('../src/utils/stagedWomProvider');
const {createOperationalWorkers}=require('../src/utils/stagedOperationalWorkers');
const {createPublicationWorker,createPublicationTransport}=require('../src/utils/stagedPublication');
const {createStagingWheelStore,createIsolatedDiscordWheelTransport,runEventWheelDelivery}=require('../src/utils/eventWheelDelivery');
const {verifyDeliveredWheel}=require('../src/utils/stagedWheelVerification');
const fixed=n=>'a3000000-0000-4000-8000-'+String(n).padStart(12,'0');
const clan=fixed(1), event=fixed(3), team=fixed(4);
const plan=fixed(600), announcement=fixed(601), competition='987654903', end='2020-01-01T00:00:00.000Z';
async function main(){
 const verifyOnly=process.argv.length===4&&process.argv[3]==='--verify-delivered';
 if(process.argv.length!==3&&!verifyOnly)throw Error('Provide the existing private interactive staging configuration, optionally --verify-delivered');
 const c=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
 const a=c.actor, d=c.discord;
 assert(c.mode==='isolated-staging'&&c.db?.host==='127.0.0.1'&&c.db.port===55890&&c.db.database==='tangle_rollout_staging_smoke'&&c.db.user==='postgres');
 assert(c.runtime?.wom?.mode==='fixture'&&a?.clanId===clan&&a.userId===fixed(2)&&c.eventIds?.length===1&&c.eventIds[0]===event);
 assert(d?.enabled===true&&d.confirmIsolatedTestGuild===true&&/^\d{17,20}$/.test(d.applicationId)&&d.guildId===a.guildId&&d.channelIds?.length===1);
 const channel=d.channelIds[0], memberPersona=c.runtime.personas.find(p=>p.actor.clanId===clan&&p.actor.userId===null)?.actor;
 assert(memberPersona&&memberPersona.guildId===d.guildId&&memberPersona.discordId!==a.discordId);
 const db=new PgClient({host:c.db.host,port:c.db.port,database:c.db.database,user:c.db.user,password:c.db.password,ssl:false,connectionTimeoutMillis:3000,query_timeout:10000});
 const client=new Client({intents:[GatewayIntentBits.Guilds]});
 let readyTimer;
 const value=async(sql,args=[])=>(await db.query(sql,args)).rows[0]?.value??null;
 const check=async(sql,args=[])=>assert.equal(await value(sql,args),true);
 try{
  await db.connect();
  if(verifyOnly)await db.query('BEGIN READ ONLY');
  await check('SELECT clan_internal.stage_rollout_guard() AS value');
  await check("SELECT to_regprocedure('clan_internal.stage_begin_publication(uuid,text,uuid,text)') IS NOT NULL AS value");
  await check('SELECT EXISTS(SELECT 1 FROM public.clans WHERE id=$1 AND discord_server_id=$2 AND wom_group_id=987654900 AND active) AS value',[clan,d.guildId]);
  const ready=new Promise((resolve,reject)=>{readyTimer=setTimeout(()=>reject(Error('Discord ready timeout')),15000);client.once(Events.ClientReady,resolve);});
  // Attach a rejection handler before login to avoid a timeout becoming unhandled.
  ready.catch(()=>{});
  await client.login(d.token);await ready;clearTimeout(readyTimer);
  assert.equal(client.application.id,d.applicationId);assert.equal(client.guilds.cache.size,1);assert(client.guilds.cache.has(d.guildId));
  const transport=createPublicationTransport(client,{guildId:d.guildId,channelIds:[channel]});
  if(!verifyOnly)await transport.verify(d.guildId,channel);
  async function verifyWheelAndWom(){
    const row=(await db.query(`SELECT j.message_id,j.guild_id,j.channel_id,b.title AS completed,f.title AS landed,r.distance
      FROM clan_internal.event_wheel_animation_jobs j
      JOIN clan_internal.event_wheel_entitlements e ON e.claim_id=j.claim_id
      JOIN clan_internal.event_wheel_results r ON r.claim_id=j.claim_id
      JOIN public.board_tiles b ON b.id=e.tile_id
      JOIN public.board_tiles f ON f.id=r.final_tile_id
      WHERE e.submission_id=$1 AND e.event_id=$2 AND e.team_id=$3 AND j.state='delivered'`,[fixed(630),event,team])).rows[0];
    const verified=await verifyDeliveredWheel({client,guildId:d.guildId,channelId:channel,row});
    console.log('Wheel: exact three-line result and animation attachment verified.');
    console.log(verified.content);
    console.log('4/4: public WOM read-only lookup (not connected to the staging roster)');
    const live=createReadOnlyWomProvider();
    const observed=await live.lookup('Zezima');
    assert.equal(observed.status,'observed','Live WOM lookup must return an exact verified provider identity');
    console.log('WOM public lookup observed. No player update, group mutation or competition mutation.');
    console.log('Interactive publication checkpoint passed. No production changes.');
  }
  async function verifyExistingAccess(){
    const guild=await client.guilds.fetch(d.guildId);
    let approved=0;
    for(const {actor:p} of c.runtime.personas){
      if(p.userId!==null||p.clanId!==clan||p.guildId!==d.guildId)continue;
      const member=(await db.query(`SELECT m.id,r.id AS registration_id FROM public.clan_members m
        JOIN clan_internal.member_registrations r ON r.clan_member_id=m.id AND r.status='complete'
        JOIN clan_internal.registration_versions v ON v.id=r.version_id AND v.clan_id=$1 AND v.status='active'
        WHERE m.discord_user_id=$2 AND m.status='active'`,[clan,p.discordId])).rows[0];
      if(!member)continue;
      const access=await value('SELECT clan_internal.stage_desired_access_roles($1,$2) AS value',[clan,member.id]);
      const nick=await value('SELECT clan_internal.stage_nickname_delivery_plan($1,$2,$3) AS value',[clan,member.id,p.discordId]);
      assert(access&&nick,'Completed registration missing expected access or nickname plan');
      assert.equal(access.guild_id,d.guildId);
      assert.equal(access.discord_user_id,p.discordId);
      let observed;
      try{observed=await guild.members.fetch({user:p.discordId,force:true,cache:false});}
      catch(e){throw Object.assign(Error('Cannot verify approved staging member'),{code:e.code,phase:'member-read'});}
      assert.deepEqual(access.managed_role_ids.filter(id=>observed.roles.cache.has(id)).sort(),[...access.desired_role_ids].sort(),'Approved member managed roles do not match the database');
      assert.equal(observed.nickname,nick.rsn,'Approved member nickname does not match the database');
      approved++;
    }
    assert(approved>0,'No approved configured member could be verified');
    console.log('Registered roles and selected nicknames verified for '+approved+' staging member(s).');
  }
  if(verifyOnly){
    console.log('Read-only verification of existing checkpoint. No spins, sends, edits or database writes.');
    await check("SELECT count(*)=1 AS value FROM clan_internal.competition_delivery_receipts WHERE announcement_id=$1 AND outcome='delivered'",[announcement]);
    await check(`SELECT count(*)=4 AS value FROM clan_internal.publication_intents i
      JOIN clan_internal.publication_receipts r ON r.operation_id=i.operation_id
      WHERE i.board_job_id=ANY($1::uuid[]) AND r.outcome IN('delivered','unchanged')`,[[fixed(620),fixed(621),fixed(622),fixed(623)]]);
    console.log('1/4 and 2/4: prior competition and board receipts confirmed.');
    await verifyExistingAccess();
    console.log('3/4: fresh Discord message verification');
    await verifyWheelAndWom();return;
  }
  const worker=createPublicationWorker({db,transport,clanIds:[clan]});
  const results=[{player_id:987654901,rsn:'Stage Main',gained:1200,rank:1},{player_id:987654902,rsn:'Stage Alt',gained:750,rank:2}];
  console.log('1/4: complete competition results gate and single Discord announcement');
  await value('SELECT clan_internal.stage_competition_plan($1,$2,$3,$4,$5,$6,$7) AS value',[plan,clan,a.userId,a.discordId,competition,end,[987654901,987654902]]);
  await value('SELECT clan_internal.stage_competition_announcement($1,$2,$3,$4,$5) AS value',[announcement,plan,a.userId,a.discordId,channel]);
  const wasFinal=await value('SELECT EXISTS(SELECT 1 FROM clan_internal.competition_final_snapshots WHERE plan_id=$1) AS value',[plan]);
  if(!wasFinal){
    const incomplete=createOperationalWorkers({db,clanIds:[clan],wom:createFixtureWomProvider({competitions:{[competition]:{complete:true,results:results.slice(0,1)}}})});
    await incomplete.finalCompetitions();
    assert.equal(await value('SELECT clan_internal.stage_competition_announcement_state($1) AS value',[announcement]),'waiting_for_complete_results');
    // No publication attempt is possible without the full snapshot.
    const denied=await value('SELECT clan_internal.stage_begin_publication($1,$2,$3,$4) AS value',[fixed(602),'competition',announcement,'a'.repeat(64)]);
    assert.equal(denied,null);
  }
  const full=createOperationalWorkers({db,clanIds:[clan],wom:createFixtureWomProvider({competitions:{[competition]:{complete:true,results}}})});
  await full.finalCompetitions();await worker.tick();await worker.tick();
  assert.equal(await value('SELECT clan_internal.stage_competition_announcement_state($1) AS value',[announcement]),'delivered');
  await check("SELECT count(*)=1 AS value FROM clan_internal.competition_delivery_receipts WHERE announcement_id=$1 AND outcome='delivered'",[announcement]);
  console.log('Competition: full roster required, exactly one successful delivery.');
  console.log('2/4: scoped donations and RSN-level pets, persistent board refresh');
  const members=(await db.query("SELECT id FROM public.clan_members WHERE discord_user_id=$1 AND status='active'",[memberPersona.discordId])).rows;
  assert.equal(members.length,1);const member=members[0].id;
  const options=(await db.query('SELECT * FROM clan_internal.stage_nickname_options($1,$2,$3)',[clan,member,memberPersona.discordId])).rows;
  assert.deepEqual(options.map(o=>o.rsn).sort(),['Stage Alt','Stage Main']);
  const donation=async(op,delta)=>{
    if(await value('SELECT EXISTS(SELECT 1 FROM clan_internal.scoped_donation_receipts WHERE operation_id=$1) AS value',[op]))return;
    const v=await value('SELECT clan_internal.stage_donation_preview($1,$2,$3,$4,$5) AS value',[clan,a.userId,a.discordId,member,delta]);
    await value('SELECT clan_internal.stage_confirm_donation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS value',[op,clan,a.userId,a.discordId,member,delta,'Synthetic checkpoint donation',v.currentTotalGp,v.lastTransactionId,null]);
  };
  await donation(fixed(610),'1000000');
  const pet=fixed(611);
  await db.query('INSERT INTO public.pets(id) VALUES($1) ON CONFLICT DO NOTHING',[pet]);
  for(const [index,opt] of options.entries()){
    const op=opt.is_primary?fixed(612):fixed(613);
    if(await value('SELECT EXISTS(SELECT 1 FROM clan_internal.pet_collection_receipts WHERE operation_id=$1) AS value',[op]))continue;
    const rev=await value('SELECT coalesce(max(id),0)::text AS value FROM clan_internal.account_pet_events WHERE clan_id=$1 AND osrs_account_id=$2',[clan,opt.account_id]);
    await value('SELECT clan_internal.stage_pet_collection_change($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) AS value',
     [op,clan,a.userId,a.discordId,member,opt.account_id,pet,'add','manual',null,null,null,rev,'Synthetic independent pet collection']);
  }
  const petRows=(await db.query("SELECT * FROM clan_internal.stage_publication_board_rows($1,'pets')",[clan])).rows;
  assert(petRows.some(r=>r.name==='Stage Main')&&petRows.some(r=>r.name==='Stage Alt'));
  const refresh=async(n,kind)=>{
    const id=fixed(n);
    const queued=await value('SELECT clan_internal.stage_queue_board_refresh($1,$2,$3,$4,$5,$6) AS value',[id,clan,a.userId,a.discordId,kind,channel]);
    assert.equal(queued,id);await worker.tick();
    const row=(await db.query('SELECT r.outcome,r.provider_message_id FROM clan_internal.publication_intents i JOIN clan_internal.publication_receipts r ON r.operation_id=i.operation_id WHERE i.board_job_id=$1',[id])).rows[0];
    assert(row&&['delivered','unchanged'].includes(row.outcome));return row;
  };
  const first=await refresh(620,'donations'), pets=await refresh(621,'pets');
  const repeat=await refresh(622,'pets');
  assert.equal(repeat.outcome,'unchanged');assert.equal(repeat.provider_message_id,pets.provider_message_id);
  await donation(fixed(614),'250000');
  const changed=await refresh(623,'donations');
  assert.equal(changed.outcome,'delivered');assert.equal(changed.provider_message_id,first.provider_message_id);
  console.log('Boards: separate RSNs, unchanged refresh skipped, donation board edited in place.');
  console.log('3/4: simplified wheel announcement using actual committed tile names');
  const sub=fixed(630);
  const existing=await value('SELECT claim_id AS value FROM clan_internal.event_wheel_entitlements WHERE submission_id=$1',[sub]);
  if(!existing){
    await db.query('BEGIN');
    try{
      const row=(await db.query('SELECT b.id FROM public.board_tiles b JOIN public.teams t ON t.event_id=b.event_id AND t.current_progress_step=b.snake_step WHERE b.event_id=$1 AND t.id=$2 AND b.snake_step<20',[event,team])).rows;
      assert.equal(row.length,1);
      await db.query("INSERT INTO public.submissions(id,event_id,team_id,tile_id,status,reviewed_at) VALUES($1,$2,$3,$4,'approved',now())",[sub,event,team,row[0].id]);
      await db.query("SELECT public.award_moderated_submission_tile(s,e,t,b,clock_timestamp(),'Interactive staging tile clear') FROM public.submissions s JOIN public.events e ON e.id=s.event_id JOIN public.teams t ON t.id=s.team_id JOIN public.board_tiles b ON b.id=s.tile_id WHERE s.id=$1",[sub]);
      await db.query('COMMIT');
    }catch(e){await db.query('ROLLBACK');throw e;}
  }
  const claim=await value('SELECT claim_id AS value FROM clan_internal.event_wheel_entitlements WHERE submission_id=$1',[sub]);assert(claim);
  const wheelStore=createStagingWheelStore(db);
  await wheelStore.manualSpin(event,claim,a.userId,a.discordId);
  const wheelTransport=createIsolatedDiscordWheelTransport(client,{guildId:d.guildId,channelIds:[channel]});
  if(await value("SELECT state AS value FROM clan_internal.event_wheel_animation_jobs WHERE claim_id=$1",[claim])!=='delivered'){
    assert.equal(await runEventWheelDelivery({claimId:claim,store:wheelStore,transport:wheelTransport}),'delivered');
  }
  await verifyWheelAndWom();
 }finally{clearTimeout(readyTimer);client.destroy();if(verifyOnly)await db.query('ROLLBACK').catch(()=>{});await db.end();}
}
main().catch(e=>{console.error('Interactive checkpoint blocked:',e.code||e.name||'unknown');if(e.phase)console.error('Verification phase:',e.phase,e.message);else if(e.code==='ERR_ASSERTION')console.error(e.message);console.error('Inspect the last checkpoint line. No automatic retry of uncertain Discord delivery.');process.exitCode=1;});
