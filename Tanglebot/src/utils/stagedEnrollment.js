'use strict';
const {createHash}=require('node:crypto');
const snowflake=x=>typeof x==='string'&&/^\d{15,22}$/.test(x);
function opId(...parts){
 const b=createHash('sha256').update(parts.join(':')).digest().subarray(0,16);
 b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
 const s=b.toString('hex');return [s.slice(0,8),s.slice(8,12),s.slice(12,16),s.slice(16,20),s.slice(20)].join('-');
}
function enrollmentPrompt(discordId,{direct=false}={}){
 return {content:`${direct?"":"<@"+discordId+"> "}Welcome! Registration is required before joining clan events. Click **Start registration** to enter your RuneScape accounts.`,
  allowedMentions:direct?{parse:[]}:{parse:[],users:[discordId]},components:[{type:1,components:[{type:2,style:1,label:'Start registration',custom_id:'staging-onboard:start:'+discordId}]}]};
}
function createStagedEnrollment({db,roleTransport,client,guildId,channelId,actors,renderPrompt=null}){
 if(!db?.query||roleTransport?.isolatedTestGuild!==true||!snowflake(guildId)||!snowflake(channelId)||
    !Array.isArray(actors)||!actors.length||!actors.every(a=>a.guildId===guildId&&a.userId===null&&snowflake(a.discordId)))throw Error('Explicit isolated enrollment scope required');
 const call=async(sql,args=[])=>(await db.query(sql,args)).rows[0]?.value??null;
 async function guard(){if(await call('SELECT clan_internal.stage_rollout_guard() AS value')!==true)throw Error('Staging enrollment denied');}
 async function prepare(a){
  const m=await roleTransport.getMember(guildId,a.discordId);
  if(m?.guildId!==guildId||m.userId!==a.discordId||!m.manageable)return null;
  const campaign=await call("SELECT id AS value FROM clan_internal.registration_versions WHERE clan_id=$1 AND status='active'",[a.clanId]);
  if(!campaign)return null;
  const op=opId('onboard',campaign,a.discordId);
  const memberId=await call('SELECT clan_internal.stage_registration_member($1,$2,$3,$4,$5) AS value',[op,a.clanId,guildId,a.discordId,a.displayName]);
  // Only a pending requirement can queue the enrollment access transition.
  const requirement=await call("SELECT id AS value FROM clan_internal.registration_enforcement_requirements WHERE clan_id=$1 AND version_id=$2 AND clan_member_id=$3 AND status='required' AND reason_code='new_member'",[a.clanId,campaign,memberId]);
  if(!requirement)return null;
  await call('SELECT clan_internal.stage_queue_role_delivery($1,$2,$3) AS value',[op,a.clanId,memberId]);
  return {actor:a,memberId,requirement};
 }
 async function notify(p){
  const a=p.actor;
  const plan=await call('SELECT clan_internal.stage_desired_access_roles($1,$2) AS value',[a.clanId,p.memberId]);
  const role=await call('SELECT unregistered_role_id AS value FROM clan_internal.managed_access_role_drafts WHERE clan_id=$1 AND guild_id=$2',[a.clanId,guildId]);
  if(!role||plan?.guild_id!==guildId||plan?.discord_user_id!==a.discordId||plan?.desired_role_ids?.length!==1||plan.desired_role_ids[0]!==role)return 'not_ready';
  const observed=await roleTransport.getMember(guildId,a.discordId);
  if(observed?.guildId!==guildId||observed.userId!==a.discordId||!observed.roleIds?.includes(role)||
     plan.managed_role_ids.filter(id=>observed.roleIds.includes(id)).length!==1)return 'not_ready';
  if(await call('SELECT EXISTS(SELECT 1 FROM clan_internal.enrollment_dm_prompt_intents WHERE requirement_id=$1) AS value',[p.requirement]))return 'not_claimed';
  const user=await client.users.fetch(a.discordId,{force:true});
  if(user?.id!==a.discordId||user.bot)throw Error('Wrong enrollment user');
  const channel=await user.createDM();
  if(!snowflake(channel?.id)||channel.recipientId!==a.discordId||channel.type!==1||!channel.send)throw Error('Wrong enrollment DM destination');
  const intent=await call('SELECT clan_internal.stage_begin_enrollment_dm($1,$2,$3,$4) AS value',[p.requirement,guildId,a.discordId,channel.id]);
  if(!intent)return 'not_claimed';
  let outcome='unknown',messageId=null;
  try{
   const sent=await channel.send(renderPrompt?await renderPrompt(a):enrollmentPrompt(a.discordId,{direct:true}));
   if(snowflake(sent?.id)){outcome='sent';messageId=sent.id;}
  }catch(e){console.warn('Staging enrollment send failed:',/^\d{5}$/.test(String(e?.code))?String(e.code):'provider_uncertain');/* A committed intent is never automatically resent. */}
  await call('SELECT clan_internal.stage_finish_enrollment_dm($1,$2,$3) AS value',[intent,outcome,messageId]);
  return outcome;
 }
 return {async authorizeDm(i,a){
   if(i.guildId!=null||!actors.includes(a)||i.user?.id!==a.discordId||!snowflake(i.channelId))return false;
   if(await call('SELECT clan_internal.stage_enrollment_dm_allowed($1,$2,$3,$4) AS value',[a.clanId,guildId,a.discordId,i.channelId])!==true)return false;
   const m=await roleTransport.getMember(guildId,a.discordId);
   return m?.guildId===guildId&&m.userId===a.discordId;
  },async prepareAll(){await guard();const prepared=[];for(const a of actors){try{const p=await prepare(a);if(p)prepared.push(p);}catch{/* A not-yet-joined or inaccessible member is not provisioned. */}}return prepared;},
   async notifyAll(prepared){await guard();const states=[];for(const p of prepared){if(!actors.includes(p.actor))throw Error('Unapproved enrollment subject');try{states.push(await notify(p));}catch{states.push('review');}}return states;}};
}
module.exports={createStagedEnrollment,opId,enrollmentPrompt};
