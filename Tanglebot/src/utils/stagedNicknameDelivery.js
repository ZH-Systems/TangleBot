'use strict';
const {randomUUID}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
function eligible(m,p){
  return m?.guildId===p.guild_id&&m.userId===p.discord_user_id&&m.manageable===true&&Array.isArray(m.roleIds)&&
    m.roleIds.includes(p.registered_role_id)&&!m.roleIds.includes(p.unregistered_role_id)&&!m.roleIds.includes(p.guest_role_id);
}
async function runStagedNicknameDelivery({store,transport,subject}){
  if(transport?.isolatedTestGuild!==true||!store?.plan||!store?.begin||!store?.finish)throw Error('Isolated nickname transport required');
  const p=await store.plan(subject);
  if(!p||typeof p.rsn!=='string'||!/^[A-Za-z0-9 _-]{1,12}$/.test(p.rsn))return 'blocked';
  let m=await transport.getMember(p.guild_id,p.discord_user_id);
  if(!eligible(m,p))return 'blocked';
  if(m.nickname===p.rsn)return 'already_current';
  const id=randomUUID();
  if(!await store.begin(id,subject,p,m.nickname??null))return 'stale';
  let outcome='unknown',observed=null;
  try{
    m=await transport.getMember(p.guild_id,p.discord_user_id);
    if(!eligible(m,p)||!isDeepStrictEqual(p,await store.plan(subject)))outcome='cancelled';
    else{
      if(m.nickname!==p.rsn)await transport.setNickname(p.guild_id,p.discord_user_id,p.rsn,p.registered_role_id,p.unregistered_role_id,p.guest_role_id);
      const after=await transport.getMember(p.guild_id,p.discord_user_id);
      observed=after.nickname??null;
      if(eligible(after,p)&&observed===p.rsn)outcome='observed';
    }
  }catch{/* uncertainty is recorded, next tick observes current nickname before deciding */}
  await store.finish(id,outcome,observed);
  return outcome;
}
module.exports={runStagedNicknameDelivery};
