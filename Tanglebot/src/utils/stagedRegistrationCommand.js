'use strict';
const {createHash}=require('node:crypto');
const snowflake=v=>typeof v==='string'&&/^[0-9]{15,22}$/.test(v);
const option=(name,description,required=true)=>({name,description,type:3,required});
const sub=(name,description,options=[])=>({name,description,type:1,options});
const command={name:'staging-register',description:'Private isolated registration workflow',options:[
  sub('status','Show registration status and requirements'),
  sub('intake','Enter account names',[option('main','Primary RuneScape name'),option('alts','Alternate names separated by comma',false)]),
  sub('lookup','Look up a pending account',[option('candidate','Candidate ID from status')]),
  sub('confirm','Confirm exact account identity',[option('candidate','Candidate ID from status'),option('name','Confirmed RuneScape name')]),
  sub('accept','Explicitly accept displayed requirements',[option('digest','Requirements digest from status')]),
  sub('complete','Complete when claims and requirements are approved'),
  sub('nickname','Select one of your verified accounts',[option('account','Account ID from nickname options'),option('version','Current nickname revision')]),
  sub('nicknames','Show verified nickname options'),
]};
function operationId(interactionId,action){
  const h=createHash('sha256').update('tangle-staging:'+interactionId+':'+action).digest().subarray(0,16);
  h[6]=(h[6]&15)|64;h[8]=(h[8]&63)|128;
  const s=h.toString('hex');return [s.slice(0,8),s.slice(8,12),s.slice(12,16),s.slice(16,20),s.slice(20)].join('-');
}
function statusText(r){
  const lines=['**Staging registration**',`Status: ${r.readiness}`,`Requirements: ${r.campaign.requirements_text}`,`Digest: ${r.campaign.content_digest}`];
  for(const c of r.candidates.slice(0,8))lines.push(`${c.desired_primary?'Main':'Alt'}: ${c.submitted_rsn} | ${c.verification_state||c.status} | ${c.id}`);
  if(r.candidates.length>8)lines.push('Additional candidates are available in the staging website.');
  return lines.join('\n').slice(0,1950);
}
function createStagedRegistrationHandler({runtime,guildId,actors}){
  if(!runtime?.invoke||!snowflake(guildId)||!Array.isArray(actors))throw Error('Explicit staging registration scope required');
  const allowed=new Map(actors.filter(a=>a.guildId===guildId).map(a=>[a.discordId,Object.freeze({...a})]));
  return async interaction=>{
    if(!interaction.isChatInputCommand?.()||interaction.commandName!==command.name)return false;
    if(interaction.guildId!==guildId||!snowflake(interaction.id)||!allowed.has(interaction.user?.id))return false;
    const actor=allowed.get(interaction.user.id),s=interaction.options.getSubcommand(),get=n=>interaction.options.getString(n);
    const op=operationId(interaction.id,s);
    let action,input;
    switch(s){
      case 'status':action='registration.status';input={};break;
      case 'intake':action='registration.intake';input={operationId:op,main:get('main'),alternates:(get('alts')||'').split(',').map(x=>x.trim()).filter(Boolean)};break;
      case 'lookup':action='registration.lookup';input={candidateId:get('candidate')};break;
      case 'confirm':action='registration.confirm';input={operationId:op,candidateId:get('candidate'),name:get('name')};break;
      case 'accept':action='registration.accept';input={operationId:op,contentDigest:get('digest'),accepted:true};break;
      case 'complete':action='registration.complete';input={operationId:op};break;
      case 'nicknames':action='nickname.options';input={};break;
      case 'nickname':action='nickname.select';input={operationId:op,accountId:get('account'),expected:Number(get('version'))};break;
      default:return false;
    }
    await interaction.deferReply({flags:64});
    let content;
    try{
      const r=await runtime.invoke(actor,action,input);
      content=action==='registration.status'||action==='registration.intake'?statusText(r):
        action==='nickname.options'?JSON.stringify(r,null,2).slice(0,1900):
        'Staging operation: '+(typeof r==='string'?r:JSON.stringify(r))+'\nUse /staging-register status to refresh.';
    }catch{content='Operation blocked or uncertain. Refresh staging registration status.';}
    await interaction.editReply({content:content.slice(0,1950),allowedMentions:{parse:[]}});
    return true;
  };
}
module.exports={command,operationId,createStagedRegistrationHandler};
