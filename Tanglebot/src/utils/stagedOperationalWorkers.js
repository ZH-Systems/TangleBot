'use strict';
const {randomUUID}=require('node:crypto');
const {runStagedRoleDelivery}=require('./stagedRoleDelivery');
const {runStagedNicknameDelivery}=require('./stagedNicknameDelivery');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function createOperationalWorkers({db,wom,clanIds,roleTransport=null,roleMode='fixture',nicknameSubjects=[]}){
  if(!db?.query||!wom?.membership||!wom?.competition||!Array.isArray(clanIds)||!clanIds.length||!clanIds.every(x=>UUID.test(x)))throw Error('Explicit staging worker scope required');
  const query=(sql,params=[])=>db.query(sql,params);
  const call=async(sql,params)=>(await query(sql,params)).rows[0]?.value??null;
  const guard=async()=>{if(await call('SELECT clan_internal.stage_rollout_guard() AS value')!==true)throw Error('Staging guard denied');};
  const roleStore={
    claim:id=>call('SELECT clan_internal.stage_claim_role_delivery($1::uuid) AS value',[id]),
    current:(id,t)=>call('SELECT clan_internal.stage_role_delivery_current($1::uuid,$2::uuid) AS value',[id,t]),
    record:(id,t,o,roles)=>call('SELECT clan_internal.stage_record_role_delivery($1::uuid,$2::uuid,$3::text,$4::text[]) AS value',[id,t,o,roles]),
  };
  async function pollClan(clan){
    await guard();
    const group=await call('SELECT wom_group_id::text AS value FROM public.clans WHERE id=$1::uuid AND active',[clan]);
    if(!group)return 'no_group';
    const job=await call('SELECT clan_internal.stage_schedule_membership_poll($1::uuid) AS value',[clan]);
    const token=await call('SELECT clan_internal.stage_lease_membership_poll($1::uuid) AS value',[job]);
    if(!token)return 'not_claimed';
    let data;
    try{data=await wom.membership(group);}catch{data={complete:false,members:[]};}
    const complete=data?.complete===true&&Array.isArray(data.members);
    const result=await call('SELECT clan_internal.stage_finish_membership_observation($1::uuid,$2::uuid,$3::uuid,$4::jsonb,$5::boolean) AS value',
      [job,token,randomUUID(),JSON.stringify(complete?data.members:[]),complete]);
    return result?.state??'review';
  }
  async function finalCompetitions(){
    await guard();
    const rows=(await query(`SELECT id,wom_competition_id::text,ends_at FROM clan_internal.competition_final_plans p
      WHERE clan_id=ANY($1::uuid[]) AND ends_at<=clock_timestamp() AND NOT EXISTS(SELECT 1 FROM clan_internal.competition_final_snapshots s WHERE s.plan_id=p.id)
      ORDER BY ends_at,id LIMIT 20`,[clanIds])).rows;
    let complete=0,waiting=0;
    for(const p of rows){
      try{
        const data=await wom.competition(p.wom_competition_id,p.ends_at);
        if(data?.complete!==true||!Array.isArray(data.results)){waiting++;continue;}
        const state=await call('SELECT clan_internal.stage_competition_final($1::uuid,$2::uuid,clock_timestamp(),$3::boolean,$4::jsonb) AS value',[randomUUID(),p.id,true,JSON.stringify(data.results)]);
        if(state==='staging_final'||state==='already_recorded')complete++;else waiting++;
      }catch{waiting++;}
    }
    return {complete,waiting};
  }
  async function deliverRoles(onCompleted=()=>{}){
    await guard();
    if(!roleTransport)return {attempted:0};
    const rows=(await query(`SELECT j.id,j.desired_state->>'discord_user_id' AS discord_user_id FROM clan_internal.role_delivery_jobs j
      WHERE j.clan_id=ANY($1::uuid[]) AND ((j.status IN('queued','retry') AND coalesce(j.next_attempt_at,clock_timestamp())<=clock_timestamp()) OR j.status='running') ORDER BY j.created_at,j.id LIMIT 20`,[clanIds])).rows;
    let attempted=0;for(const row of rows){try{const state=await runStagedRoleDelivery({mode:roleMode,jobId:row.id,store:roleStore,transport:roleTransport});attempted++;if(state==='complete')onCompleted(row.discord_user_id);}catch{/* lease reconciliation owns uncertainty */}}
    return {attempted};
  }
  async function deliverNicknames(onlyDiscordIds=null){
    await guard();
    if(!roleTransport||!nicknameSubjects.length)return {attempted:0};
    const store={
      plan:s=>call('SELECT clan_internal.stage_nickname_delivery_plan($1::uuid,$2::uuid,$3::text) AS value',[s.clanId,s.memberId,s.discordId]),
      begin:(op,s,p,prev)=>call('SELECT clan_internal.stage_begin_nickname_delivery($1::uuid,$2::uuid,$3::uuid,$4::text,$5::jsonb,$6::text) AS value',[op,s.clanId,s.memberId,s.discordId,JSON.stringify(p),prev]),
      finish:(op,o,obs)=>call('SELECT clan_internal.stage_finish_nickname_delivery($1::uuid,$2::text,$3::text) AS value',[op,o,obs])
    };
    let attempted=0;
    for(const s of nicknameSubjects){
      if(!clanIds.includes(s.clanId)||(onlyDiscordIds&&!onlyDiscordIds.has(s.discordId)))continue;
      try{
        const rows=(await query("SELECT id FROM public.clan_members WHERE discord_user_id=$1::text AND status='active'",[s.discordId])).rows;
        if(rows.length!==1)continue;
        const state=await runStagedNicknameDelivery({store,transport:roleTransport,subject:{...s,memberId:rows[0].id}});
        if(state==='observed'||state==='unknown')attempted++;
      }catch{/* No unverified mutation; incomplete evidence remains for review. */}
    }
    return {attempted};
  }
  let running=false,accessInFlight=null,lastNicknameSweep=0,requestedNicknameSweep=false;
  // A separate, bounded lane handles Discord only. A slow or failed WOM
  // request cannot delay newly queued role delivery.
  function accessTick({allNicknames=false}={}){
    requestedNicknameSweep=requestedNicknameSweep||allNicknames;
    if(accessInFlight)return accessInFlight;
    accessInFlight=(async()=>{
      const completed=new Set();
      const roles=await deliverRoles(id=>{if(id)completed.add(id);});
      const sweep=requestedNicknameSweep||Date.now()-lastNicknameSweep>=60000;requestedNicknameSweep=false;
      const nicknames=await deliverNicknames(sweep?null:completed);
      if(sweep)lastNicknameSweep=Date.now();
      return {roles,nicknames};
    })().finally(()=>{accessInFlight=null;});
    return accessInFlight;
  }
  return{pollClan:clan=>{if(!clanIds.includes(clan))throw Error('Clan outside scope');return pollClan(clan);},finalCompetitions,deliverRoles,deliverNicknames,accessTick,
    async tick({skipAccess=false}={}){if(running)return {state:'already_running'};running=true;try{
      const before=skipAccess?null:await accessTick({allNicknames:true});
      const membership=[];for(const clan of clanIds){try{membership.push(await pollClan(clan));}catch{membership.push('review');}}
      const after=skipAccess?null:await accessTick({allNicknames:true});
      return {membership,competitions:await finalCompetitions(),...(skipAccess?{}:{roles:{attempted:before.roles.attempted+after.roles.attempted},nicknames:{attempted:before.nicknames.attempted+after.nicknames.attempted}})};
    }finally{running=false;}}};
}
module.exports={createOperationalWorkers};
