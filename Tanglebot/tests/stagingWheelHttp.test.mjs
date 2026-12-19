import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createStagingWheelHttp } = require('../src/utils/stagingWheelHttp');
const eventId='10000000-0000-4000-8000-000000000001';
const claimId='10000000-0000-4000-8000-000000000002';
const actor={userId:'10000000-0000-4000-8000-000000000003',discordId:'123456789012346000'};
const token='a'.repeat(43);
const origin='http://127.0.0.1:5173';
test('HTTP boundary binds actor server-side and rejects caller-supplied result',async()=>{
  const calls=[];
  const store={
    async status(...args){calls.push(['status',...args]);return {event_id:eventId,items:[]};},
    async manualSpin(...args){calls.push(['spin',...args]);return {claim_id:claimId,distance:2};},
  };
  const server=createStagingWheelHttp({store,actor,token,origin,eventIds:[eventId]});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  try {
    const base='http://127.0.0.1:'+server.address().port;
    const headers={authorization:'Bearer '+token,origin};
    assert.equal((await fetch(base+'/wheel?event='+eventId)).status,401);
    assert.equal((await fetch(base+'/wheel?event='+eventId,{headers:{...headers,origin:'http://example.test'}})).status,403);
    assert.equal((await fetch(base+'/wheel?event='+eventId,{headers})).status,200);
    assert.deepEqual(calls[0],['status',eventId,actor.userId,actor.discordId]);
    const post=body=>fetch(base+'/wheel/spin',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await post({eventId,claimId,distance:6})).status,400);
    assert.equal((await post({eventId,claimId,actorUserId:actor.userId})).status,400);
    assert.equal((await post({eventId:'10000000-0000-4000-8000-000000000009',claimId})).status,400);
    assert.equal((await post({eventId,claimId})).status,200);
    assert.deepEqual(calls[1],['spin',eventId,claimId,actor.userId,actor.discordId]);
    assert.equal(calls.length,2);
  } finally {await new Promise(resolve=>server.close(resolve));}
});
