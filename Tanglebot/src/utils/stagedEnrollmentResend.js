'use strict';
const {enrollmentPrompt}=require('./stagedEnrollment');
const snowflake=x=>typeof x==='string'&&/^\d{15,22}$/.test(x);
function requirePermissions(channel,member,permissions,label){
 const actual=channel.permissionsFor(member);
 const missing=permissions.filter(p=>!actual?.has(p));
 if(missing.length)throw Error(label+' missing channel permissions: '+missing.join(', '));
}
async function resendEnrollment({db,client,actor,subject,guildId,channelId}){
 if(!db?.query||actor?.userId==null||subject?.userId!==null||actor.clanId!==subject.clanId||
    actor.guildId!==guildId||subject.guildId!==guildId||actor.discordId===subject.discordId||
    ![guildId,channelId,subject.discordId].every(snowflake))throw Error('Explicit isolated resend scope required');
 const call=async(sql,args=[])=>(await db.query(sql,args)).rows[0]?.value??null;
 if(await call('SELECT clan_internal.stage_rollout_guard() AS value')!==true)throw Error('Staging resend denied');
 if(await call("SELECT clan_internal.preview_clan_capability($1,$2,$3,'registration.claims.verify') AS value",[actor.clanId,actor.userId,actor.discordId])!==true)throw Error('Operator lacks registration review permission');
 const rows=(await db.query(`SELECT q.id,q.clan_member_id,m.discord_user_id,d.unregistered_role_id,d.registered_role_id,d.guest_role_id
   FROM clan_internal.enrollment_prompt_intents i
   JOIN clan_internal.enrollment_prompt_receipts r ON r.requirement_id=i.requirement_id AND r.outcome='unknown'
   JOIN clan_internal.registration_enforcement_requirements q ON q.id=i.requirement_id AND q.status='required' AND q.reason_code='new_member'
   JOIN clan_internal.registration_versions v ON v.id=q.version_id AND v.clan_id=q.clan_id AND v.status='active'
   JOIN public.clan_members m ON m.id=q.clan_member_id AND m.status='active' AND m.discord_user_id=i.discord_user_id
   JOIN clan_internal.managed_access_role_drafts d ON d.clan_id=q.clan_id AND d.guild_id=i.guild_id
   WHERE q.clan_id=$1 AND i.guild_id=$2 AND i.channel_id=$3 AND i.discord_user_id=$4`,
   [actor.clanId,guildId,channelId,subject.discordId])).rows;
 if(rows.length!==1)throw Error('Expected exactly one pending uncertain enrollment prompt');
 const row=rows[0];
 const already=await call('SELECT EXISTS(SELECT 1 FROM clan_internal.enrollment_manual_resend_intents WHERE requirement_id=$1) AS value',[row.id]);
 if(already)return {state:'already_attempted'};
 const guild=await client.guilds.fetch(guildId);
 const channel=await client.channels.fetch(channelId);
 if(guild?.id!==guildId||channel?.id!==channelId||channel.guildId!==guildId||!channel.send||!channel.messages?.fetch)throw Error('Wrong staging channel');
 const bot=await guild.members.fetch({user:client.user.id,force:true});
 const member=await guild.members.fetch({user:subject.discordId,force:true});
 if(member?.id!==subject.discordId||member.guild?.id!==guildId||member.user?.bot||bot?.id!==client.user.id)throw Error('Wrong staging member');
 if(!member.roles.cache.has(row.unregistered_role_id)||member.roles.cache.has(row.registered_role_id)||member.roles.cache.has(row.guest_role_id))
  throw Error('Test user is not currently assigned only the Unregistered managed role');
 requirePermissions(channel,bot,['ViewChannel','SendMessages','ReadMessageHistory'],'Staging bot');
 requirePermissions(channel,member,['ViewChannel','ReadMessageHistory'],'Test user');
 const recent=await channel.messages.fetch({limit:50,cache:false});
 const existing=[...recent.values()].find(m=>m.author?.id===client.user.id&&m.components?.some(r=>r.components?.some(b=>b.customId==='staging-onboard:start:'+subject.discordId)));
 if(existing)return {state:'existing_message',messageId:existing.id};
 const intent=await call('SELECT clan_internal.stage_begin_enrollment_resend($1,$2,$3,$4,$5,$6,$7) AS value',
  [row.id,actor.clanId,actor.userId,actor.discordId,guildId,channelId,subject.discordId]);
 if(!intent)return {state:'not_claimed'};
 let messageId=null,outcome='unknown',providerCode=null;
 try{const m=await channel.send(enrollmentPrompt(subject.discordId));if(snowflake(m?.id)){messageId=m.id;outcome='sent';}}
 catch(e){providerCode=/^\d{5}$/.test(String(e?.code))?String(e.code):'provider_uncertain';}
 await call('SELECT clan_internal.stage_finish_enrollment_resend($1,$2,$3) AS value',[intent,outcome,messageId]);
 return {state:outcome,messageId,providerCode};
}
module.exports={resendEnrollment,requirePermissions};
