import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {bundleView,createStagedRegistrationBundle}=require('../src/utils/stagedRegistrationBundle');
const actor={discordId:'123456789012345677',guildId:'123456789012345678',clanId:'10000000-0000-4000-8000-000000000001'};
const channel='123456789012345679',message='123456789012345680',bot='123456789012345681';
const campaign={requirements_text:'Test requirements',content_digest:'a'.repeat(64)};
test('one message progresses from consent to verification to approval without more actions',()=>{
 const start=bundleView({campaign,candidates:[]});
 assert.match(start.content,/Test requirements/);assert.match(start.components[0].components[0].custom_id,/start:/);
 const status={campaign,registration:{status:'draft'},bundle:{decision:null},candidates:[{desired_primary:true,submitted_rsn:'Rune Main',status:'pending'}]};
 assert.equal(bundleView(status).components.length,0);
 assert.match(bundleView(status).content,/Verifying/);
 status.candidates[0].status='review';assert.match(bundleView(status).content,/Awaiting staff approval/);
 status.registration.status='complete';status.bundle={decision:'approved',membership_state:'pending'};
 assert.match(bundleView(status).content,/Registration approved/);assert.match(bundleView(status).content,/synchronize separately/);
});
test('only original recipient message may submit; worker edits in place with no send',async()=>{
 let status={campaign,candidates:[]},edits=0,submitted=0;
 const db={query:async()=>({rows:[{channel_id:channel,message_id:message}]})};
 const runtime={invoke:async(a,action,input)=>{if(action==='registration.submitBundle'){assert.equal(input.attested,true);assert.equal(input.contentDigest,campaign.content_digest);submitted++;status={campaign,registration:{status:'draft'},bundle:{decision:null},candidates:[{status:'review',submitted_rsn:input.main,desired_primary:true}]};}return status;}};
 const client={user:{id:bot},users:{fetch:async()=>({id:actor.discordId,createDM:async()=>({id:channel,recipientId:actor.discordId,type:1,messages:{fetch:async()=>({id:message,author:{id:bot},edit:async()=>{edits++;}})}})})}};
 const h=createStagedRegistrationBundle({db,runtime,client,guildId:actor.guildId,actors:[actor],authorizeDm:async()=>true});
 const base={guildId:null,channelId:channel,user:{id:actor.discordId},message:{id:message},id:'123456789012345682',customId:'staging-bundle:submit:'+campaign.content_digest,isModalSubmit:()=>true,isFromMessage:()=>true,deferUpdate:async()=>{},fields:{getTextInputValue:k=>({main:'Rune Main',alts:'',consent:'I ACCEPT'}[k])}};
 assert.equal(await h.handle({...base,message:{id:'123456789012345999'}}),false);
 await h.handle(base);assert.equal(submitted,1);assert.equal(edits,1);
 await h.refreshAll();assert.equal(edits,1);
 status={...status,registration:{status:'complete'},bundle:{decision:'approved',membership_state:'pending'}};
 await h.refreshAll();assert.equal(edits,2);
});
test('a committed submission is never reported as rejected because the DM edit failed',async()=>{
 let status={campaign,candidates:[]},edits=0,submitted=0,fallbacks=0;
 const db={query:async()=>({rows:[{channel_id:channel,message_id:message}]})};
 const runtime={invoke:async(a,action,input)=>{
  if(action==='registration.submitBundle'){
   submitted++;status={campaign,registration:{status:'draft'},bundle:{submission_id:input.operationId,decision:null},candidates:[{status:'review',submitted_rsn:'Rune Main',desired_primary:true}]};
   throw Error('response lost after commit');
  }
  return status;
 }};
 const client={user:{id:bot},users:{fetch:async()=>({id:actor.discordId,createDM:async()=>({id:channel,recipientId:actor.discordId,type:1,messages:{fetch:async()=>({id:message,author:{id:bot},edit:async()=>{if(++edits===1)throw Error('DM edit unavailable');}})}})})}};
 const h=createStagedRegistrationBundle({db,runtime,client,guildId:actor.guildId,actors:[actor],authorizeDm:async()=>true});
 await h.handle({guildId:null,channelId:channel,user:{id:actor.discordId},message:{id:message},id:'123456789012345682',customId:'staging-bundle:submit:'+campaign.content_digest,isModalSubmit:()=>true,isFromMessage:()=>true,deferUpdate:async()=>{},editReply:async()=>{fallbacks++;},fields:{getTextInputValue:k=>({main:'Rune Main',alts:'',consent:'I ACCEPT'}[k])}});
 assert.equal(submitted,1);assert.equal(fallbacks,0);
 await h.refreshAll();assert.equal(edits,2);assert.equal(submitted,1);
});
test('approved DM reflects confirmed role delivery separately from WOM membership',()=>{
 const s={campaign,registration:{status:'complete'},bundle:{decision:'approved',membership_state:'pending'},candidates:[],accessDelivery:'complete'};
 assert.match(bundleView(s).content,/Registered role has been applied/);
 assert.match(bundleView(s).content,/membership will synchronize separately/);
});
