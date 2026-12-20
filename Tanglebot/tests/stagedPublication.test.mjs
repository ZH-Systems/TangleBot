import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {renderCompetition,renderBoard,deliver,createPublicationTransport,createPublicationWorker}=require('../src/utils/stagedPublication');
const {createReadOnlyWomProvider}=require('../src/utils/stagedWomProvider');
const id='10000000-0000-4000-8000-000000000001';
const guild='123456789012346000', channel='123456789012346010', message='123456789012346011';
const job={id,kind:'board',guild_id:guild,channel_id:channel};
const board=renderBoard('pets',[{name:'Stage Main',amount:'2'},{name:'Stage Alt',amount:'2'}]);
test('pet board separates RSNs and exact GP never rounds',()=>{
 assert.match(board.content,/1\. \*\*Stage Main\*\* \| 2 pets/);
 assert.match(board.content,/1\. \*\*Stage Alt\*\* \| 2 pets/);
 const result=renderBoard('donations',[{name:'Stage Main',amount:'9007199254740993'},{name:'Stage Alt',amount:'1'}]);
 assert.match(result.content,/9,007,199,254,740,994 GP/);
 assert.throws(()=>renderBoard('pets',[{name:'@everyone',amount:'2'}]));
 assert.throws(()=>renderBoard('activity',[]));
});
test('overflow attaches all rows and validates ranks and identities',()=>{
 const rows=Array.from({length:250},(_,i)=>({player_id:i+1,rsn:'Stage '+i,gained:500-i,rank:i+1}));
 const a=renderCompetition(rows,'7');
 assert(a.content.length<2000);
 assert.match(a.attachment,/Stage 249/);
 assert.throws(()=>renderCompetition([{...rows[0],rank:2}],'7'));
 assert.throws(()=>renderCompetition([{player_id:1,gained:2,rank:1}],'7'));
});
function fixture({previous=null,unchanged=false,fail=false}={}){
 const calls=[];let claimed=false;
 const store={
  async begin(){calls.push('begin');if(claimed)return null;claimed=true;return {guild_id:guild,channel_id:channel,previous_message_id:previous,unchanged};},
  async finish(o,s,m){calls.push([s,m]);}
 };
 const transport={isolated:true,verify:async()=>calls.push('verify'),verifyMessage:async()=>calls.push('verifyMessage'),
  send:async(g,c,p)=>{calls.push('send');assert.deepEqual(p.allowedMentions,{parse:[]});if(fail)throw Error('uncertain');return message;},
  edit:async(g,c,id,p)=>{calls.push('edit');assert.equal(id,message);assert.deepEqual(p.attachments,[]);if(fail)throw Error('uncertain');return id;}};
 return {calls,store,transport};
}
test('one send only, same board message edited, unchanged verified without write',async()=>{
 for(const [options,expected,write] of [[{},'delivered','send'],[{previous:message},'delivered','edit'],[{previous:message,unchanged:true},'unchanged',null]]){
  const f=fixture(options);
  assert.equal(await deliver({job,rendered:board,...f}),expected);
  assert.deepEqual(f.calls.at(-1),[expected,message]);
  assert.equal(await deliver({job,rendered:board,...f}),'not_claimed');
  assert.equal(f.calls.filter(x=>x==='send'||x==='edit').length,write?1:0);
 }
});
test('failed send or edit has durable uncertain result and no second provider write',async()=>{
 for(const previous of [null,message]){
  const f=fixture({previous,fail:true});
  assert.equal(await deliver({job,rendered:board,...f}),'unknown');
  assert.deepEqual(f.calls.at(-1),['unknown',null]);
  assert.equal(await deliver({job,rendered:board,...f}),'not_claimed');
  assert.equal(f.calls.filter(x=>x==='send'||x==='edit').length,1);
 }
});
test('Discord rejects wrong guild and foreign message author',async()=>{
 const transport=createPublicationTransport({user:{id:'bot'},channels:{fetch:async()=>({id:channel,guildId:guild,send:async()=>assert.fail(),messages:{fetch:async()=>({id:message,channelId:channel,author:{id:'other'}})}})}},{guildId:guild,channelIds:[channel]});
 await assert.rejects(transport.verify('123456789012346999',channel));
 await assert.rejects(transport.edit(guild,channel,message,{}));
});
test('worker fails before reading any rows if staging guard denied',async()=>{
 const worker=createPublicationWorker({db:{query:async sql=>{assert.match(sql,/stage_rollout_guard/);return {rows:[{value:false}]};}},transport:{isolated:true},clanIds:[id]});
 await assert.rejects(worker.tick(),/Staging guard/);
});
test('WOM current response contract, count and post-end proof required',async()=>{
 const end='2025-01-01T00:00:00Z';
 const data={id:7,type:'classic',metrics:[{metric:'agility',weight:1}],endsAt:end,participantCount:2,participations:[
 {playerId:4,competitionId:7,updatedAt:'2025-01-02T00:00:00Z',player:{id:4,displayName:'Stage Main'},deltas:[{metric:'agility',values:{gained:100}}]},
 {playerId:5,competitionId:7,updatedAt:'2025-01-02T00:00:00Z',player:{id:5,displayName:'Stage Alt'},deltas:[{metric:'agility',values:{gained:50}}]}]};
 const wom=createReadOnlyWomProvider({competitionIds:['7'],now:()=>Date.parse('2025-01-03'),fetchFn:async(url,o)=>{assert.equal(o.method,'GET');return new Response(JSON.stringify(data));}});
 assert.deepEqual(await wom.competition('7',end),{complete:true,results:[{player_id:4,gained:100,rsn:'Stage Main',rank:1},{player_id:5,gained:50,rsn:'Stage Alt',rank:2}]});
 data.participantCount=3;
 assert.equal((await wom.competition('7',end)).complete,false);
 data.participantCount=2;data.participations[1].updatedAt='2024-12-31';
 assert.equal((await wom.competition('7',end)).complete,false);
 data.participations[1].updatedAt='2025-01-02';data.type='team';
 assert.equal((await wom.competition('7',end)).complete,false);
});
test('group membership count prevents partial snapshot',async()=>{
 const data={id:7,memberCount:2,memberships:[{playerId:4,player:{id:4,displayName:'Stage Main'}}]};
 const wom=createReadOnlyWomProvider({groupIds:['7'],fetchFn:async()=>new Response(JSON.stringify(data))});
 assert.equal((await wom.membership('7')).complete,false);
 data.memberCount=1;assert.equal((await wom.membership('7')).complete,true);
});
