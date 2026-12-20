import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {verifyDeliveredWheel}=require('../src/utils/stagedWheelVerification');
const {resultText}=require('../src/utils/eventWheelDelivery');
const guildId='123456789012346000',channelId='123456789012346001',bot='123456789012346002';
const row={guild_id:guildId,channel_id:channelId,message_id:'123456789012346003',completed:'Completed task',distance:3,landed:'Next task'};
function fixture({denied=false,error=null}={}){
 let reads=0;
 const channel={id:channelId,guildId,permissionsFor:()=>({has:p=>!denied||p!=='ReadMessageHistory'}),messages:{fetch:async opts=>{
  reads++;assert.deepEqual(opts,{message:row.message_id,force:true,cache:false});
  if(error)throw Object.assign(Error('Discord provider error'),{code:error});
  return {id:row.message_id,channelId,author:{id:bot},content:resultText({task:row.completed,distance:row.distance,final_task:row.landed}),attachments:new Map([['1',{name:'wheel.gif',size:10}]])};
 }}};
 return {client:{user:{id:bot},channels:{fetch:async()=>channel}},reads:()=>reads};
}
test('read-only wheel verification requests the exact persisted message',async()=>{
 const f=fixture();await verifyDeliveredWheel({client:f.client,guildId,channelId,row});assert.equal(f.reads(),1);
});
test('missing channel permission is explicit and does not attempt a message fetch',async()=>{
 const f=fixture({denied:true});await assert.rejects(verifyDeliveredWheel({client:f.client,guildId,channelId,row}),{code:'STAGING_CHANNEL_READ_DENIED',phase:'channel-permissions'});assert.equal(f.reads(),0);
});
test('provider uncertainty remains read-only and identifies the failing phase',async()=>{
 const f=fixture({error:50001});await assert.rejects(verifyDeliveredWheel({client:f.client,guildId,channelId,row}),{code:50001,phase:'message-read'});assert.equal(f.reads(),1);
});
