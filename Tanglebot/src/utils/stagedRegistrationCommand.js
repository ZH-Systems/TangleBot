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
  for(const c of r.candidates.slice(0,8))lines.push(`${c.desired_primary?'Main':'Alt'}: ${c.submitted_rsn} | ${c.verification_state||(c.latest_observation==='not_found'?'Not found on WOM; check spelling':c.latest_observation==='retryable'?'WOM unavailable; retry later':c.status)} | ${c.id}`);
  if(r.candidates.length>8)lines.push('Additional candidates are available in the staging website.');
  return lines.join('\n').slice(0,1950);
}
// Only safe predefined diagnostics are surfaced. Never include raw SQL or tokens.
function failureReason(error){
  const known=new Map([
    ['Invalid main','Enter only the primary RSN (1–12 characters; letters, numbers, spaces, underscores or hyphens).'],
    ['Invalid alternates','Enter up to ten alternate RSNs separated by commas. Each RSN must be 1–12 characters.'],
    ['Duplicate account','The primary and alternate RSNs must be different.'],
    ['Invalid operationId','The interaction operation ID was invalid.'],
    ['Invalid candidateId','Copy the candidate UUID from the status command.'],
    ['Invalid name','Enter the exact confirmed RuneScape name.'],
    ['Invalid contentDigest','Copy the exact requirements digest from status.'],
    ['Invalid accountId','Copy the account UUID from nickname options.'],
    ['Invalid expected','Copy the current nickname revision from nickname options.'],
    ['Query read timeout','The local database query timed out. Refresh status before retrying.']
  ]);
  if(known.has(error?.message))return known.get(error.message);
  if(error?.code==='42501')return 'The current registration state or permission does not allow this operation.';
  if(error?.code==='40001'||error?.code==='40P01')return 'The operation conflicted with another transaction. Refresh status.';
  if(error?.code==='22023')return 'The operation input was rejected. Refresh status.';
  return 'Operation blocked or uncertain. Refresh staging registration status.';
}
function createStagedRegistrationHandler({runtime,guildId,actors,logger=console}){
  if(!runtime?.invoke||!snowflake(guildId)||!Array.isArray(actors))throw Error('Explicit staging registration scope required');
  const allowed=new Map(actors.filter(a=>a.guildId===guildId).map(a=>[a.discordId,Object.freeze({...a})]));
  return async interaction=>{
    if(interaction.isStringSelectMenu?.()&&typeof interaction.customId==='string'&&/^staging-nickname:[0-9]+$/.test(interaction.customId)){
      if(interaction.guildId!==guildId||!snowflake(interaction.id)||!allowed.has(interaction.user?.id))return false;
      const a=allowed.get(interaction.user.id),expected=Number(interaction.customId.split(':')[1]);
      await interaction.deferReply({flags:64});
      let content;
      try{
        await runtime.invoke(a,'nickname.select',{operationId:operationId(interaction.id,'nickname'),accountId:interaction.values[0],expected});
        content='Nickname preference saved. Discord delivery will follow after the worker verifies your registration and role.';
      }catch(error){content=failureReason(error);}
      await interaction.editReply({content,allowedMentions:{parse:[]}});
      return true;
    }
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
    let content,components=[];
    try{
      const r=await runtime.invoke(actor,action,input);
      content=action==='registration.status'||action==='registration.intake'?statusText(r):
        action==='nickname.options'?(r.options.length?'**Choose your Discord nickname**\nSelect one of your verified RuneScape accounts below. The primary RSN is the default.':'No verified nickname options available.'):
        action==='nickname.select'?'Nickname preference saved. Discord delivery will follow after verification.':
        action==='registration.lookup'&&r.state==='not_found'?'Account not found on WOM. Check spelling or edit the RSN.':
        action==='registration.lookup'&&['retryable','retry_wait'].includes(r.state)?'WOM unavailable or rate limited. Retry later.':
        'Staging operation: '+(typeof r==='string'?r:JSON.stringify(r))+'\nUse /staging-register status to refresh.';
      if(action==='nickname.options'&&r.options.length)components=[{type:1,components:[{type:3,custom_id:'staging-nickname:'+r.version,placeholder:'Choose a verified RSN',min_values:1,max_values:1,options:r.options.slice(0,25).map(o=>({label:o.rsn,value:o.account_id,description:o.is_primary?'Primary RSN':'Alternate RSN'}))}]}];
    }catch(error){
      content=failureReason(error);
      const code=typeof error?.code==='string'&&/^[0-9A-Z]{5}$/.test(error.code)?error.code:'local';
      logger.warn('[Staging registration]',{action,code,reason:content});
    }
    await interaction.editReply({content:content.slice(0,1950),components,allowedMentions:{parse:[]}});
    return true;
  };
}
module.exports={command,operationId,createStagedRegistrationHandler};
