import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {createStagedRuntime}=require('../src/utils/stagedRuntimeService');
const {createFixtureWomProvider,createReadOnlyWomProvider}=require('../src/utils/stagedWomProvider');
const {createStagedRuntimeHttp}=require('../src/utils/stagedRuntimeHttp');
const {createStagedRegistrationHandler}=require('../src/utils/stagedRegistrationCommand');
const {createStagedDiscordRoleTransport}=require('../src/utils/stagedDiscordRoleTransport');
const {createOperationalWorkers}=require('../src/utils/stagedOperationalWorkers');
const actor={clanId:'10000000-0000-0000-0000-000000000001',guildId:'123456789012346000',discordId:'123456789012346198',displayName:'Fixture',userId:null};
const uuid='10000000-0000-0000-0000-000000000002';
test('runtime denies arbitrary actions, duplicate RSNs and unauthorized staff before mutation',async()=>{
 const queries=[];
 const r=createStagedRuntime({db:{async query(sql){queries.push(sql);return {rows:[{value:true}]};}},wom:createFixtureWomProvider()});
 await assert.rejects(r.invoke(actor,'arbitrary.sql',{}),{code:'22023'});
 await assert.rejects(r.invoke(actor,'staff.reviewQueue',{}),{code:'42501'});
 await assert.rejects(r.invoke(actor,'registration.intake',{operationId:uuid,main:'Rune One',alternates:['Rune_One']}),{code:'22023'});
 assert(queries.every(q=>q.includes('stage_rollout_guard')||q.includes('public.clans')));
});
test('runtime fails closed before querying scoped state if staging guard is false',async()=>{
 let n=0;const r=createStagedRuntime({db:{async query(){n++;return {rows:[{value:false}]};}},wom:createFixtureWomProvider()});
 await assert.rejects(r.invoke(actor,'registration.status',{}),{code:'42501'});assert.equal(n,1);
});
test('HTTP persona actor is server-selected and foreign origins and caller actor rejected',async()=>{
 const seen=[];const token='x'.repeat(48);
 const server=createStagedRuntimeHttp({runtime:{async invoke(...args){seen.push(args);return 'ok';}},personas:[{actor,token}],origin:'http://127.0.0.1:5173'});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
  const post=(body,origin='http://127.0.0.1:5173',t=token)=>fetch('http://127.0.0.1:'+server.address().port+'/runtime',{method:'POST',headers:{Origin:origin,Authorization:'Bearer '+t,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await post({action:'registration.status',input:{}})).status,200);
  assert.deepEqual(seen,[[actor,'registration.status',{}]]);
  assert.equal((await post({action:'registration.status',input:{},actor})).status,400);
  assert.equal((await post({action:'registration.status',input:{}},'http://example.com')).status,403);
  assert.equal((await post({action:'registration.status',input:{}},undefined,'y'.repeat(48))).status,401);
  assert.equal(seen.length,1);
 }finally{await new Promise(r=>server.close(r));}
});
test('WOM lookup is GET-only and exact, rejects mismatched identity',async()=>{
 let request;
 const wom=createReadOnlyWomProvider({fetchFn:async(url,opts)=>{request={url,opts};return new Response(JSON.stringify({id:4,username:'wrong',displayName:'wrong',status:'active'}));}});
 assert.deepEqual(await wom.lookup('Rune Name'),{status:'review'});
 assert.match(request.url,/^https:\/\/api\.wiseoldman\.net\/v2\/players\//);assert.equal(request.opts.method,'GET');
});
test('WOM competition waits when participant update evidence is absent',async()=>{
 const end='2026-01-01T00:00:00Z';
 const wom=createReadOnlyWomProvider({competitionIds:['7'],now:()=>Date.parse('2026-01-02'),fetchFn:async()=>new Response(JSON.stringify({id:7,endsAt:end,participations:[{player:{id:4,updatedAt:'2026-01-02'},progress:{gained:20}}]}))});
 assert.deepEqual(await wom.competition('7',end),{complete:false,results:[]});
 await assert.rejects(wom.competition('8',end));
});
test('fixture WOM does not call network and does not treat unavailable group as empty complete',async()=>{
 const wom=createFixtureWomProvider();
 assert.deepEqual(await wom.membership('99'),{complete:false,members:[]});
 assert.deepEqual(await wom.lookup('Unknown'),{status:'not_found'});
});
test('Discord registration ignores unapproved guild and subject',async()=>{
 const h=createStagedRegistrationHandler({runtime:{invoke(){assert.fail('Unexpected execution');}},guildId:actor.guildId,actors:[actor]});
 assert.equal(await h({isChatInputCommand:()=>true,commandName:'staging-register',guildId:'123456789012346999'}),false);
 assert.equal(await h({isChatInputCommand:()=>true,commandName:'staging-register',guildId:actor.guildId,id:'123456789012346777',user:{id:'123456789012346888'}}),false);
});
test('role transport rejects unapproved targets before Discord fetch',async()=>{
 let n=0;const transport=createStagedDiscordRoleTransport({guilds:{fetch(){n++;}}},{guildId:actor.guildId,userIds:[actor.discordId],roleIds:['123456789012346001','123456789012346002','123456789012346003'],confirmIsolatedTestGuild:true});
 await assert.rejects(transport.getMember(actor.guildId,'123456789012346999'));
 await assert.rejects(transport.getRole(actor.guildId,'123456789012346999'));
 assert.equal(n,0);
});
test('membership worker completes only through fenced transaction after provider timeout',async()=>{
 const sqls=[];const db={async query(sql,params){sqls.push([sql,params]);let value=true;if(sql.includes('wom_group_id'))value='1';if(sql.includes('schedule_membership')||sql.includes('lease_membership'))value=uuid;if(sql.includes('finish_membership'))value={state:'partial'};return {rows:[{value}]};}};
 const wom={async membership(){throw Error('unavailable');},competition:async()=>({complete:false})};
 const workers=createOperationalWorkers({db,wom,clanIds:[actor.clanId]});
 assert.equal(await workers.pollClan(actor.clanId),'partial');
 assert.equal(sqls.at(-1)[1].at(-1),false);assert.match(sqls.at(-1)[0],/stage_finish_membership_observation/);
});

test('Discord intake passes both exact RSNs with a deterministic valid operation UUID',async()=>{
 const calls=[];let reply;
 const h=createStagedRegistrationHandler({runtime:{async invoke(...a){calls.push(a);return {readiness:'draft',campaign:{requirements_text:'Synthetic',content_digest:'digest'},candidates:[]};}},guildId:actor.guildId,actors:[actor]});
 const i={isChatInputCommand:()=>true,commandName:'staging-register',guildId:actor.guildId,id:'123456789012346777',user:{id:actor.discordId},options:{getSubcommand:()=> 'intake',getString:n=>({main:'Stage Main',alts:'Stage Alt'})[n]},deferReply:async()=>{},editReply:async r=>{reply=r;}};
 assert.equal(await h(i),true);assert.equal(calls[0][1],'registration.intake');
 assert.match(calls[0][2].operationId,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
 assert.equal(calls[0][2].main,'Stage Main');assert.deepEqual(calls[0][2].alternates,['Stage Alt']);
 assert.match(reply.content,/Status: draft/);
 await h(i);assert.equal(calls[0][2].operationId,calls[1][2].operationId);
});
test('Discord intake reports predefined validation errors without raw exceptions',async()=>{
 const logs=[];let reply;
 const error=Object.assign(Error('Invalid main'),{code:'22023'});
 const h=createStagedRegistrationHandler({runtime:{async invoke(){throw error;}},guildId:actor.guildId,actors:[actor],logger:{warn:(...a)=>logs.push(a)}});
 const i={isChatInputCommand:()=>true,commandName:'staging-register',guildId:actor.guildId,id:'123456789012346777',user:{id:actor.discordId},options:{getSubcommand:()=> 'intake',getString:()=> 'invalid'},deferReply:async()=>{},editReply:async r=>{reply=r;}};
 await h(i);assert.match(reply.content,/primary RSN/);assert.equal(logs[0][1].code,'22023');
 error.message='private secret from server';await h(i);assert.doesNotMatch(reply.content,/secret/);assert.doesNotMatch(JSON.stringify(logs),/secret/);
});
test('verified nickname options are rendered as an ephemeral select menu, not JSON',async()=>{
 const calls=[];let reply;
 const h=createStagedRegistrationHandler({runtime:{async invoke(...a){calls.push(a);return a[1]==='nickname.options'?{version:7,options:[{account_id:uuid,rsn:'Stage Main',is_primary:true}]}:'selection_saved';}},guildId:actor.guildId,actors:[actor]});
 const base={guildId:actor.guildId,id:'123456789012346777',user:{id:actor.discordId},deferReply:async o=>assert.equal(o.flags,64),editReply:async r=>{reply=r;}};
 await h({...base,isChatInputCommand:()=>true,commandName:'staging-register',options:{getSubcommand:()=> 'nicknames'}});
 assert.match(reply.content,/Choose your Discord nickname/);assert.doesNotMatch(reply.content,/account_id/);
 const menu=reply.components[0].components[0];assert.equal(menu.custom_id,'staging-nickname:7');assert.equal(menu.options[0].label,'Stage Main');
 await h({...base,id:'123456789012346778',isStringSelectMenu:()=>true,customId:menu.custom_id,values:[uuid]});
 assert.equal(calls[1][1],'nickname.select');assert.equal(calls[1][2].expected,7);assert.equal(calls[1][2].accountId,uuid);
 assert.match(reply.content,/preference saved/);
});
test('nickname delivery observes, fences and audits only a verified registered subject',async()=>{
 const {runStagedNicknameDelivery}=require('../src/utils/stagedNicknameDelivery');
 const p={guild_id:actor.guildId,discord_user_id:actor.discordId,registered_role_id:'reg',unregistered_role_id:'unreg',guest_role_id:'guest',rsn:'Stage Main'};
 let nick=null;let roles=['reg'];let desired=p;const receipts=[];let writes=0;
 const store={plan:async()=>desired,begin:async(id,s,v,prev)=>{receipts.push(['intent',v.rsn,prev]);return true;},finish:async(id,o,v)=>receipts.push([o,v])};
 const transport={isolatedTestGuild:true,getMember:async()=>({guildId:actor.guildId,userId:actor.discordId,manageable:true,roleIds:roles,nickname:nick}),setNickname:async(g,u,n)=>{writes++;nick=n;}};
 assert.equal(await runStagedNicknameDelivery({store,transport,subject:actor}),'observed');assert.equal(writes,1);assert.deepEqual(receipts,[['intent','Stage Main',null],['observed','Stage Main']]);
 assert.equal(await runStagedNicknameDelivery({store,transport,subject:actor}),'already_current');assert.equal(writes,1);
 roles=['unreg'];nick=null;assert.equal(await runStagedNicknameDelivery({store,transport,subject:actor}),'blocked');assert.equal(writes,1);
 roles=['reg'];store.begin=async()=>{desired={...p,rsn:'Stage Alt'};return true;};
 assert.equal(await runStagedNicknameDelivery({store,transport,subject:actor}),'cancelled');assert.equal(writes,1);
});

test('live registration is GET-only, projects only selected real group members and keeps synthetic competition fixtures',async()=>{
 const {createRegistrationReadOnlyWomProvider}=require('../src/utils/stagedWomProvider');
 const calls=[];let down=false;
 const fixtures={players:{'stage name':{status:'observed',womId:'999',displayName:'Stage Name'}},memberships:{'987654900':{complete:true,members:[{womId:'999',rsn:'Stage Name'}]}},competitions:{'8':{complete:true,results:[]}}};
 const provider=createRegistrationReadOnlyWomProvider({fixtures,registrationReadOnly:{fixtureGroupId:'987654900',groupId:'12447',memberRsns:['Rune One']},fetchFn:async(url,opts)=>{
  calls.push(url);assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');
  if(url.endsWith('/groups/12447'))return down?new Response('',{status:503}):new Response(JSON.stringify({id:12447,memberCount:2,memberships:[{playerId:4,player:{id:4,displayName:'Rune One'}},{playerId:5,player:{id:5,displayName:'Other Rune'}}]}));
  if(url.endsWith('/players/Rune%20One'))return new Response(JSON.stringify({id:4,username:'rune one',displayName:'Rune One',status:'active'}));
  return new Response('',{status:404});
 }});
 assert.deepEqual(await provider.lookup('Rune One'),{status:'observed',womId:'4',displayName:'Rune One'});
 assert.deepEqual(await provider.lookup('Stage Name'),{status:'not_found'});
 assert.deepEqual(await provider.membership('987654900'),{complete:true,members:[{womId:'999',rsn:'Stage Name'},{womId:'4',rsn:'Rune One'}]});
 assert.deepEqual(await provider.competition('8'),{complete:true,results:[]});
 assert.equal(calls.length,3);
 await assert.rejects(provider.membership('12447'));
 down=true;assert.deepEqual(await provider.membership('987654900'),{complete:false,members:[]});
});
