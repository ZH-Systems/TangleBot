import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {createStagedEnrollment}=require('../src/utils/stagedEnrollment');
const {createStagedOnboardingHandler,view}=require('../src/utils/stagedOnboardingInteraction');
const a={clanId:'10000000-0000-4000-8000-000000000001',guildId:'123456789012346000',discordId:'123456789012346198',displayName:'Stage User',userId:null};
const channel='123456789012346010',reg='123456789012346001',registered='123456789012346002',guest='123456789012346003';
test('enrollment detects only present member, fences prompt, requires unregistered role and sends only a DM',async()=>{
 let roles=[],present=false,intent=false,sends=0,dmRecipient=a.discordId,failSend=false;const calls=[];
 const db={query:async(sql,params)=>{
  calls.push(sql);let value=true;
  if(sql.includes('registration_versions'))value='campaign';
  if(sql.includes('stage_registration_member'))value='member';
  if(sql.includes('registration_enforcement_requirements'))value='requirement';
  if(sql.includes('stage_desired_access_roles'))value={guild_id:a.guildId,discord_user_id:a.discordId,desired_role_ids:[reg],managed_role_ids:[reg,registered,guest]};
  if(sql.includes('unregistered_role_id'))value=reg;
  if(sql.includes('FROM clan_internal.enrollment_dm_prompt_intents'))value=intent;
  if(sql.includes('stage_begin_enrollment_dm')){assert.deepEqual(params,['requirement',a.guildId,a.discordId,'123456789012346555']);value=intent?null:'intent';intent=true;}
  if(sql.includes('stage_finish_enrollment_dm'))assert.deepEqual(params,failSend?['intent','unknown',null]:['intent','sent','123456789012346111']);
  if(sql.includes('stage_enrollment_dm_allowed'))value=intent&&params[2]===a.discordId&&params[3]==='123456789012346555';
  return {rows:[{value}]};
 }};
 const roleTransport={isolatedTestGuild:true,getMember:async()=>{if(!present)throw Error('not joined');return {guildId:a.guildId,userId:a.discordId,manageable:true,roleIds:roles};}};
 const client={channels:{fetch:async()=>{throw Error('Public channel must not be fetched');}},users:{fetch:async id=>({id,bot:false,createDM:async()=>({id:'123456789012346555',recipientId:dmRecipient,type:1,send:async p=>{sends++;if(failSend)throw Object.assign(Error('closed DMs'),{code:50007});assert.deepEqual(p.allowedMentions,{parse:[]});assert(!p.content.includes('<@'));assert.equal(p.components[0].components[0].custom_id,'staging-onboard:start:'+a.discordId);return {id:'123456789012346111'};}})})}};
 const worker=createStagedEnrollment({db,roleTransport,client,guildId:a.guildId,channelId:channel,actors:[a]});
 assert.deepEqual(await worker.prepareAll(),[]);
 assert(!calls.some(s=>s.includes('stage_registration_member')));
 present=true;const prepared=await worker.prepareAll();assert.equal(prepared.length,1);
 assert.deepEqual(await worker.notifyAll(prepared),['not_ready']);
 roles=[reg,registered];assert.deepEqual(await worker.notifyAll(prepared),['not_ready']);
 roles=[reg];dmRecipient='123456789012346999';assert.deepEqual(await worker.notifyAll(prepared),['review']);assert.equal(intent,false);assert.equal(sends,0);
 dmRecipient=a.discordId;assert.deepEqual(await worker.notifyAll(prepared),['sent']);
 assert.deepEqual(await worker.notifyAll(prepared),['not_claimed']);assert.equal(sends,1);
 assert.equal(await worker.authorizeDm({guildId:null,user:{id:a.discordId},channelId:'123456789012346555'},a),true);
 assert.equal(await worker.authorizeDm({guildId:null,user:{id:a.discordId},channelId:channel},a),false);
 intent=false;failSend=true;assert.deepEqual(await worker.notifyAll(prepared),['unknown']);
 assert.deepEqual(await worker.notifyAll(prepared),['not_claimed']);assert.equal(sends,2);
});
test('only targeted user can open modal; intake automatically resolves candidate through runtime',async()=>{
 const calls=[],candidate='10000000-0000-4000-8000-000000000002';
 const status={registration:{status:'draft',accepted_requirements_version:null},readiness:'draft',campaign:{requirements_text:'Read me',content_digest:'a'.repeat(64)},candidates:[{id:candidate,submitted_rsn:'Stage Name',status:'pending',desired_primary:true}]};
 const h=createStagedOnboardingHandler({guildId:a.guildId,actors:[a],authorizeDm:async(i,actor)=>i.channelId==='123456789012346555'&&actor===a,runtime:{invoke:async(actor,action,input)=>{calls.push({actor,action,input});return status;}}});
 let modal;
 const button={guildId:a.guildId,user:{id:a.discordId},id:'123456789012346112',isButton:()=>true,showModal:async v=>{modal=v;}};
 assert.equal(await h({...button,customId:'staging-onboard:start:123456789012346999'}),false);
 assert.equal(await h({...button,customId:'staging-onboard:start:'+a.discordId}),true);
 assert.equal(modal.components[0].components[0].custom_id,'main');
 assert.equal(await h({...button,guildId:null,channelId:'123456789012346999',customId:'staging-onboard:start:'+a.discordId}),false);
 assert.equal(await h({...button,guildId:null,channelId:'123456789012346555',user:{id:'123456789012346999'},customId:'staging-onboard:start:'+a.discordId}),false);
 assert.equal(await h({...button,guildId:null,channelId:'123456789012346555',customId:'staging-onboard:start:'+a.discordId}),true);
 let reply;await h({guildId:null,channelId:'123456789012346555',user:{id:a.discordId},id:'123456789012346113',customId:'staging-onboard:intake',isModalSubmit:()=>true,fields:{getTextInputValue:k=>k==='main'?'Stage Name':''},deferReply:async()=>{},editReply:async p=>{reply=p;}});
 assert.deepEqual(calls.map(c=>c.action),['registration.intake','registration.lookup','registration.status']);
 assert.match(reply.content,/Read me/);
 assert(reply.components.flatMap(r=>r.components).some(b=>b.custom_id==='staging-onboard:accept:'+'a'.repeat(64)));
 assert(!reply.components.flatMap(r=>r.components).some(b=>b.custom_id==='staging-onboard:complete'));
});

test('manual resend checks permissions, searches for original and records just one explicit retry',async()=>{
 const {resendEnrollment}=require('../src/utils/stagedEnrollmentResend');
 const actor={...a,discordId:'123456789012346199',userId:'10000000-0000-4000-8000-000000000009'};
 const row={id:'10000000-0000-4000-8000-000000000010',unregistered_role_id:reg,registered_role_id:registered,guest_role_id:guest};
 let claimed=false,existing=false,permission=false,sends=0;
 const db={query:async(sql,params)=>{
  if(sql.includes('FROM clan_internal.enrollment_prompt_intents'))return {rows:[row]};
  let value=true;
  if(sql.includes('enrollment_manual_resend_intents'))value=claimed;
  if(sql.includes('stage_begin_enrollment_resend')){value=row.id;claimed=true;}
  if(sql.includes('stage_finish_enrollment_resend'))assert.deepEqual(params,[row.id,'sent','123456789012346111']);
  return {rows:[{value}]};
 }};
 const bot='123456789012346999';
 const client={user:{id:bot},guilds:{fetch:async()=>({id:a.guildId,members:{fetch:async({user})=>({id:user,guild:{id:a.guildId},user:{bot:user===bot},roles:{cache:new Map([[reg,true]])}})}})},
 channels:{fetch:async()=>({id:channel,guildId:a.guildId,permissionsFor:()=>({has:()=>permission}),messages:{fetch:async()=>new Map(existing?[['x',{id:'123456789012346222',author:{id:bot},components:[{components:[{customId:'staging-onboard:start:'+a.discordId}]}]}]]:[])},
 send:async()=>{sends++;return {id:'123456789012346111'};}})}};
 const args={db,client,actor,subject:a,guildId:a.guildId,channelId:channel};
 await assert.rejects(resendEnrollment(args),/Staging bot missing channel permissions/);
 assert.equal(claimed,false);
 permission=true;existing=true;
 assert.equal((await resendEnrollment(args)).state,'existing_message');assert.equal(sends,0);
 existing=false;assert.equal((await resendEnrollment(args)).state,'sent');assert.equal(sends,1);
 assert.equal((await resendEnrollment(args)).state,'already_attempted');assert.equal(sends,1);
});

test('unresolved primary displays missing and retryable outcomes, permits editing and hides complete',async()=>{
 const status={registration:{status:'draft',accepted_requirements_version:'v1'},readiness:'main_unresolved',canComplete:false,lookupMode:'read-only',campaign:{requirements_text:'Requirements',content_digest:'a'.repeat(64)},candidates:[
 {id:'missing',submitted_rsn:'Wrong Name',desired_primary:true,status:'pending',latest_observation:'not_found'},
 {id:'retry',submitted_rsn:'Other Name',status:'pending',latest_observation:'retryable'}]};
 const rendered=view(status),buttons=rendered.components.flatMap(row=>row.components);
 assert.match(rendered.content,/Not found on WOM/);assert.match(rendered.content,/Retry later/);
 assert(buttons.some(b=>b.label==='Edit account names'));assert(!buttons.some(b=>b.label==='Complete registration'));
 const calls=[];const h=createStagedOnboardingHandler({runtime:{invoke:async(a,action)=>{calls.push(action);return status;}},guildId:a.guildId,actors:[a]});
 await h({guildId:a.guildId,user:{id:a.discordId},id:'123456789012346113',isButton:()=>true,customId:'staging-onboard:complete',deferReply:async()=>{},editReply:async()=>{}});
 assert.deepEqual(calls,['registration.status']);
 const ready={...status,readiness:'primary_projection_required',canComplete:true,candidates:[{...status.candidates[0],status:'resolved',verification_state:'verified'}]};
 assert(view(ready).components.flatMap(r=>r.components).some(b=>b.label==='Complete registration'));
});
