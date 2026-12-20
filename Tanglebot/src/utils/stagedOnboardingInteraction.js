'use strict';
const {operationId}=require('./stagedRegistrationCommand');
const prefix='staging-onboard:';
const button=(label,id,style=2)=>({type:2,style,label,custom_id:prefix+id});
function view(status){
 const r=status.registration;
 const text=['**Registration**',`Status: ${status.readiness}`];
 const buttons=[];
 if(!r){buttons.push(button('Enter RSNs','start-self',1));}
 else if(r.status!=='complete'){
  for(const c of status.candidates){
   text.push(`${c.desired_primary?'Primary':'Alternate'}: ${c.submitted_rsn} | ${c.verification_state||c.status}`);
   if(c.status==='pending')buttons.push(button('Look up '+c.submitted_rsn,'lookup:'+c.id));
   if(c.status==='resolved'&&c.canonical_name&&c.verification_state!=='verified')buttons.push(button('Confirm '+c.canonical_name,'confirm:'+c.id,1));
  }
  const requirements=status.campaign.requirements_text;
  if(!r.accepted_requirements_version&&typeof requirements==='string'&&requirements.length<=1100){
   text.push('', '**Requirements**',requirements);
   buttons.push(button('Accept requirements','accept:'+status.campaign.content_digest,1));
  }else if(!r.accepted_requirements_version)text.push('Read and accept the full requirements in the staging website.');
  if(r.accepted_requirements_version)buttons.push(button('Complete registration','complete',3));
 }
 text.push('If staff review is required, wait for approval and refresh.');
 buttons.push(button('Refresh status','refresh'));
 const rows=[];for(let i=0;i<buttons.length;i+=5)rows.push({type:1,components:buttons.slice(i,i+5)});
 return {content:text.join('\n').slice(0,1950),components:rows,allowedMentions:{parse:[]}};
}
function createStagedOnboardingHandler({runtime,guildId,actors,authorizeDm=async()=>false}){
 const allowed=new Map(actors.filter(a=>a.guildId===guildId&&a.userId===null).map(a=>[a.discordId,a]));
 return async i=>{
  if(!allowed.has(i.user?.id)||typeof i.customId!=='string'||!i.customId.startsWith(prefix))return false;
  const a=allowed.get(i.user.id),action=i.customId.slice(prefix.length);
  if(i.guildId!==guildId&&(i.guildId!=null||!await authorizeDm(i,a)))return false;
  if(i.isButton?.()&&(action==='start-self'||action==='start:'+a.discordId)){
   await i.showModal({title:'Register your RuneScape accounts',custom_id:prefix+'intake',components:[
    {type:1,components:[{type:4,custom_id:'main',label:'Primary RSN',style:1,required:true,min_length:1,max_length:12}]},
    {type:1,components:[{type:4,custom_id:'alts',label:'Alternate RSNs (comma separated)',style:1,required:false,max_length:140}]}]});
   return true;
  }
  if(action.startsWith('start:'))return false;
  if(!i.isButton?.()&&!(i.isModalSubmit?.()&&action==='intake'))return false;
  await i.deferReply(i.guildId==null?{}:{flags:64});
  try{
   const invoke=(name,input={})=>runtime.invoke(a,name,input);
   const op=operationId(i.id,action);
   if(action==='intake'&&i.isModalSubmit?.()){
    const status=await invoke('registration.intake',{operationId:op,main:i.fields.getTextInputValue('main'),alternates:(i.fields.getTextInputValue('alts')||'').split(',').map(s=>s.trim()).filter(Boolean)});
    for(const c of status.candidates.filter(c=>c.status==='pending'))await invoke('registration.lookup',{candidateId:c.id});
   }else if(action.startsWith('lookup:'))await invoke('registration.lookup',{candidateId:action.slice(7)});
   else if(action.startsWith('confirm:')){
    const candidateId=action.slice(8),status=await invoke('registration.status'),c=status.candidates.find(c=>c.id===candidateId);
    if(!c?.canonical_name)throw Error('Candidate not resolved');
    await invoke('registration.confirm',{operationId:op,candidateId,name:c.canonical_name});
   }else if(action.startsWith('accept:'))await invoke('registration.accept',{operationId:op,contentDigest:action.slice(7),accepted:true});
   else if(action==='complete')await invoke('registration.complete',{operationId:op});
   else if(action!=='refresh')throw Error('Unknown enrollment action');
   await i.editReply(view(await invoke('registration.status')));
  }catch{await i.editReply({content:'Registration could not advance. Refresh your status or ask staging staff for review.',components:[{type:1,components:[button('Refresh status','refresh')]}],allowedMentions:{parse:[]}});}
  return true;
 };
}
module.exports={createStagedOnboardingHandler,view};
