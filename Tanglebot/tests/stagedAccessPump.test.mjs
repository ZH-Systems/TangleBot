import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {createStagedAccessPump}=require('../src/utils/stagedAccessPump');
const {createOperationalWorkers}=require('../src/utils/stagedOperationalWorkers');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('approval interrupts idle poll, coalesces wakeups and never overlaps role writes',async()=>{
 let timerId=0,pending=new Map(),calls=[],release;
 const pump=createStagedAccessPump({
  run:async o=>{calls.push(o);await new Promise(r=>release=r);},
  setTimer:(fn,delay)=>{const id=++timerId;pending.set(id,{fn,delay});return id;},
  clearTimer:id=>pending.delete(id)
 });
 function fire(delay){assert.equal(pending.size,1);const [[id,t]]=pending;assert.equal(t.delay,delay);pending.delete(id);t.fn();}
 pump.start();fire(0);assert.equal(calls.length,1);
 pump.poke();pump.poke({allNicknames:true});assert.equal(pending.size,0);assert.equal(calls.length,1);
 release();await flush();fire(0);assert.deepEqual(calls,[{allNicknames:false},{allNicknames:true}]);
 release();await flush();assert.equal([...pending.values()][0].delay,5000);
 pump.poke();fire(0);assert.equal(calls.length,3);
 pump.stop();release();await flush();assert.equal(pending.size,0);
});
test('access worker can run while WOM membership is stalled',async()=>{
 const clan='10000000-0000-4000-8000-000000000001',job='10000000-0000-4000-8000-000000000002';
 let releaseWom,roleQueries=0,womStarted=false;
 const db={query:async sql=>{
  if(sql.includes('stage_rollout_guard'))return {rows:[{value:true}]};
  if(sql.includes('wom_group_id'))return {rows:[{value:'123'}]};
  if(sql.includes('stage_schedule_membership_poll'))return {rows:[{value:job}]};
  if(sql.includes('stage_lease_membership_poll'))return {rows:[{value:job}]};
  if(sql.includes('stage_finish_membership_observation'))return {rows:[{value:{state:'complete'}}]};
  if(sql.includes('role_delivery_jobs')){roleQueries++;return {rows:[]};}
  if(sql.includes('competition_final_plans'))return {rows:[]};
  throw Error('Unexpected SQL '+sql);
 }};
 const wom={membership:async()=>{womStarted=true;return new Promise(r=>releaseWom=r);},competition:async()=>({complete:false})};
 const workers=createOperationalWorkers({db,wom,clanIds:[clan],roleTransport:{isolatedTestGuild:true},roleMode:'isolated-test-guild'});
 const slow=workers.tick({skipAccess:true});
 await flush();assert(womStarted);
 await workers.accessTick();assert.equal(roleQueries,1);
 releaseWom({complete:true,members:[]});await slow;assert.equal(roleQueries,1);
});
