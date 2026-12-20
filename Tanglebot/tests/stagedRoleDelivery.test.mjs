import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/utils/stagedRoleDelivery.js';

const guild='123456789012346000', unregistered='123456789012346001', registered='123456789012346002', guest='123456789012346003', protectedRole='123456789012346004', user='123456789012345699';
const base={job_id:'job',lease_token:'lease',guild_id:guild,discord_user_id:user,managed_role_ids:[unregistered,registered,guest],protected_role_ids:[protectedRole],desired_role_ids:[registered]};
function fixture(overrides={}){
 const calls=[],roles=new Set([unregistered,protectedRole]);
 const plan={...base,...overrides};
 const store={claim:async()=>plan,current:async()=>true,record:async(id,token,outcome,observed)=>{calls.push(['record',id,token,outcome,observed]);return outcome}};
 const transport={fixtureOnly:true,getMember:async()=>({guildId:guild,userId:user,manageable:true,roleIds:[...roles]}),
 getRole:async(g,id)=>({id,guildId:g,editable:true,integrationManaged:false,safeOrdinaryAccess:true,privileged:false}),
 removeRole:async(g,u,id)=>{calls.push(['remove',id]);roles.delete(id)},addRole:async(g,u,id)=>{calls.push(['add',id]);roles.add(id)}};
 return {mode:'fixture',jobId:'job',store,transport,calls,roles};
}
test('managed-only differential update preserves unrelated and protected roles',async()=>{
 const f=fixture();
 assert.equal(await worker.runStagedRoleDelivery(f),'observed');
 assert.deepEqual(f.calls.slice(0,2),[['remove',unregistered],['add',registered]]);
 assert.deepEqual([...f.roles].sort(),[protectedRole,registered].sort());
 assert.deepEqual(f.calls.at(-1).slice(-1),[[registered]]);
});
test('current desired state already observed performs no edits',async()=>{
 const f=fixture();f.roles.delete(unregistered);f.roles.add(registered);
 assert.equal(await worker.runStagedRoleDelivery(f),'observed');
 assert.equal(f.calls.length,1);
});
test('stale job cancels without modifying roles',async()=>{
 const f=fixture();f.store.current=async()=>false;
 assert.equal(await worker.runStagedRoleDelivery(f),'cancelled');
 assert.equal(f.calls.length,1);
});
test('privileged or unmanageable role configuration blocks before edits',async()=>{
 const f=fixture();f.transport.getRole=async(g,id)=>({id,guildId:g,editable:true,integrationManaged:false,safeOrdinaryAccess:true,privileged:id===registered});
 assert.equal(await worker.runStagedRoleDelivery(f),'blocked');assert.equal(f.calls.length,1);
 const h=fixture();h.transport.getMember=async()=>({guildId:guild,userId:user,manageable:false,roleIds:[]});
 assert.equal(await worker.runStagedRoleDelivery(h),'blocked');assert.equal(h.calls.length,1);
});
test('uncertain write is never retried automatically',async()=>{
 const f=fixture();f.transport.removeRole=async()=>{throw Error('ambiguous provider response')};
 assert.equal(await worker.runStagedRoleDelivery(f),'unknown');
 assert.deepEqual(f.calls.map(x=>x[0]),['record']);
});
test('state change between writes stops subsequent mutation',async()=>{
 const f=fixture();let n=0;f.store.current=async()=>++n<3;
 assert.equal(await worker.runStagedRoleDelivery(f),'unknown');
 assert.deepEqual(f.calls.slice(0,1),[['remove',unregistered]]);
 assert.equal(f.roles.has(registered),false);
});
test('fixture only, invalid protected target and recording failure do not authorize repeats',async()=>{
 const f=fixture();
 await assert.rejects(worker.runStagedRoleDelivery({...f,mode:'shared'}),/fixture/);
 const bad=fixture({desired_role_ids:[protectedRole]});
 assert.equal(await worker.runStagedRoleDelivery(bad),'blocked');
 const g=fixture();g.store.record=async()=>{throw Error('record unavailable')};
 await assert.rejects(worker.runStagedRoleDelivery(g),/record unavailable/);
 assert.deepEqual(g.calls,[['remove',unregistered],['add',registered]]);
});
