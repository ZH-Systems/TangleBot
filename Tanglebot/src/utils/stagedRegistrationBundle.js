'use strict';
const {operationId}=require('./stagedRegistrationCommand');
const prefix='staging-bundle:';
const button=(label,id)=>({type:1,components:[{type:2,style:1,label,custom_id:prefix+id}]});
function bundleView(s){
 const {registration:r,bundle:b,campaign:v,candidates=[]}=s;
 const accounts=candidates.map(c=>(c.desired_primary?'Primary: ':'Alternate: ')+c.submitted_rsn);
 const text=['**Clan registration**'];let components=[];
 if(r?.status==='complete'){
  text.push('Registration approved.',...accounts);
  text.push(s.accessDelivery==='complete'?'Your Registered role has been applied.':'Your Registered role and nickname will be applied automatically.');
  if(b?.membership_state==='membership_review')text.push('Clan membership needs staff review. Your registration remains approved.');
  else if(b?.membership_state==='pending')text.push('Clan membership will synchronize separately.');
 }else if(b?.decision==='rejected'){
  text.push('Registration rejected.',b.reason);
 }else if(!b||b.decision==='corrections'||candidates.some(c=>c.status==='pending'&&c.latest_observation==='not_found')){
  if(b?.decision==='corrections')text.push('Please correct your registration:',b.reason);
  else if(b)text.push('One or more RSNs were not found on WOM. Check the spelling:',...candidates.filter(c=>c.latest_observation==='not_found').map(c=>c.submitted_rsn));
  else text.push('Enter your RuneScape accounts and accept the clan requirements.');
  if(typeof v.requirements_text==='string'&&v.requirements_text.length<=1300&&/^[a-f0-9]{64}$/.test(v.content_digest)){
   text.push('', '**Clan requirements**',v.requirements_text,'By submitting, you confirm that you own the listed accounts and accept the requirements.');
   components=[button(b?'Edit registration':'Start registration','start:'+v.content_digest)];
  }else text.push('The requirements cannot be displayed safely here. Ask staff for help.');
 }else {
  const checking=candidates.some(c=>c.status==='pending');
  text.push(checking?'Verifying your RuneScape accounts. You do not need to do anything.':'Awaiting staff approval. You do not need to do anything.',...accounts);
  if(candidates.some(c=>c.latest_observation==='retryable'))text.push('WOM is temporarily unavailable. Verification will retry automatically.');
 }
 return {content:text.join('\n').slice(0,1950),components,allowedMentions:{parse:[]}};
}
function createStagedRegistrationBundle({db,runtime,client,guildId,actors,authorizeDm}){
 const subjects=new Map(actors.map(a=>[a.discordId,a])),cache=new Map(),busy=new Set();
 const row=async(sql,args)=>(await db.query(sql,args)).rows[0];
 async function receipt(a){
  return row(`SELECT i.channel_id,r.message_id FROM clan_internal.enrollment_dm_prompt_intents i
   JOIN clan_internal.enrollment_dm_prompt_receipts r ON r.requirement_id=i.requirement_id AND r.outcome='sent'
   JOIN clan_internal.registration_enforcement_requirements q ON q.id=i.requirement_id JOIN clan_internal.registration_versions v ON v.id=q.version_id AND v.status='active'
   WHERE q.clan_id=$1 AND i.guild_id=$2 AND i.discord_user_id=$3 ORDER BY i.recorded_at DESC LIMIT 1`,[a.clanId,guildId,a.discordId]);
 }
 async function refresh(a,{force=false,lookup=true}={}){
  if(busy.has(a.discordId))return;busy.add(a.discordId);
  let phase='receipt';
  try{
   const route=await receipt(a);if(!route||!await authorizeDm({guildId:null,channelId:route.channel_id,user:{id:a.discordId}},a))return;
   phase='registration_status';let status=await runtime.invoke(a,'registration.status',{});
   if(lookup&&status.bundle&&!status.bundle.decision&&status.registration?.status==='draft'){
    for(const c of status.candidates.filter(c=>c.status==='pending'&&c.latest_observation!=='not_found')){
     try{await runtime.invoke(a,'registration.lookup',{candidateId:c.id});}catch{/* Timed worker retries without generating messages. */}
    }
    status=await runtime.invoke(a,'registration.status',{});
   }
   phase='message_payload';const payload=bundleView(status),key=JSON.stringify(payload);
   if(!force&&cache.get(route.message_id)===key)return;
   phase='dm_user';const user=await client.users.fetch(a.discordId,{force:true});
   if(user.id!==a.discordId||user.bot)throw Error('Wrong DM subject');
   phase='dm_channel';const channel=await user.createDM();
   if(channel.id!==route.channel_id||channel.recipientId!==a.discordId||channel.type!==1)throw Error('Wrong DM channel');
   phase='dm_message';const message=await channel.messages.fetch({message:route.message_id,force:true});
   if(message.id!==route.message_id||message.author?.id!==client.user.id)throw Error('Wrong enrollment message');
   phase='dm_edit';await message.edit(payload);cache.set(route.message_id,key);
  }catch(error){throw Object.assign(Error('DM update blocked'),{phase,code:error?.code});}finally{busy.delete(a.discordId);}
 }
 return {
  render:async a=>bundleView(await runtime.invoke(a,'registration.status',{})),
  async refreshAll(){for(const a of actors){try{await refresh(a);}catch(e){console.warn('Staging bundle DM edit blocked:',e.phase||'local',/^[A-Z0-9]{5}$/.test(String(e?.code))?e.code:'local');}}},
  async handle(i){
   if(i.guildId!=null||!subjects.has(i.user?.id)||typeof i.customId!=='string'||!i.customId.startsWith(prefix))return false;
   const a=subjects.get(i.user.id),action=i.customId.slice(prefix.length),route=await receipt(a);
   if(!route||route.channel_id!==i.channelId||i.message?.id!==route.message_id||!await authorizeDm(i,a))return false;
   if(i.isButton?.()&&action.startsWith('start:')){
    const s=await runtime.invoke(a,'registration.status',{}),d=action.slice(6);
    if(s.campaign.content_digest!==d||!bundleView(s).components.length)return false;
    await i.showModal({title:'Submit clan registration',custom_id:prefix+'submit:'+d,components:[
     {type:1,components:[{type:4,custom_id:'main',label:'Primary RSN',style:1,required:true,max_length:12,...(s.candidates.find(c=>c.desired_primary)?{value:s.candidates.find(c=>c.desired_primary).submitted_rsn}:{})}]},
     {type:1,components:[{type:4,custom_id:'alts',label:'Alternate RSNs (comma separated)',style:1,required:false,max_length:140,value:s.candidates.filter(c=>!c.desired_primary).map(c=>c.submitted_rsn).join(', ').slice(0,140)}]},
     {type:1,components:[{type:4,custom_id:'consent',label:'I own the accounts and accept the rules',placeholder:'Type I ACCEPT',style:1,required:true,max_length:20}]}]});
    return true;
   }
   if(!i.isModalSubmit?.()||!i.isFromMessage?.()||!action.startsWith('submit:'))return false;
   await i.deferUpdate();
   const operation=operationId(i.id,'bundle');
   try{
    if(i.fields.getTextInputValue('consent').trim().toUpperCase()!=='I ACCEPT')throw Error('Consent required');
    await runtime.invoke(a,'registration.submitBundle',{operationId:operation,main:i.fields.getTextInputValue('main'),alternates:(i.fields.getTextInputValue('alts')||'').split(',').map(x=>x.trim()).filter(Boolean),contentDigest:action.slice(7),attested:true});
   }catch(e){
    console.warn('Staging registration submission blocked:',/^[0-9A-Z]{5}$/.test(String(e?.code))?e.code:'local');
    // A transport failure may have occurred after commit. Inspect durable
    // state, never instruct the member to submit again if it was committed.
    let s;try{s=await runtime.invoke(a,'registration.status',{});}catch{return true;}
    const payload=bundleView(s);
    if(s.bundle?.submission_id!==operation){
     await i.editReply({...payload,content:('Registration could not be confirmed. Check your account names and consent, or wait for a refresh.\n'+payload.content).slice(0,1950)});
     return true;
    }
   }
   // Submission and DM delivery are separate. If the reply edit fails the
   // worker reconciles the original message, without another submission.
   try{await refresh(a,{force:true,lookup:false});}catch(e){
    console.warn('Staging bundle DM edit blocked:',e.phase||'local',/^[A-Z0-9]{5}$/.test(String(e?.code))?e.code:'local');
   }
   return true;
  }
 };
}
module.exports={bundleView,createStagedRegistrationBundle};
