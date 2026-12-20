import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { checkPlan, resultText, runEventWheelDelivery, createIsolatedDiscordWheelTransport, createStagingWheelStore, runStagingWheelTick } = require('../src/utils/eventWheelDelivery');
const claim = '10000000-0000-4000-8000-000000000001';
const token = '10000000-0000-4000-8000-000000000002';
const guild = '123456789012346000';
const channel = '123456789012346010';
const message = '123456789012346011';
const plan = { claim_id: claim, lease_token: token, guild_id: guild, channel_id: channel,
  slices: [1,2,2,6], slice_index: 3, distance: 2, start_step: 1, landing_step: 3, connector_step: 4, final_step: 4,
  team: 'Team @everyone', task: 'Complete Vorkath', final_task: 'Defeat Zulrah', automatic: true };
function fixture({ candidate = plan, fail = null } = {}) {
  const calls = [];
  const store = {
    async currentAnimation() { return true; },
    async claimAnimation(id) { calls.push(['claim',id]); return candidate; },
    async finishAnimation(...args) { calls.push(['finish', ...args]); return args[2]; },
  };
  const transport = {
    isolated: true,
    async isAllowed(g,c) { calls.push(['allowed',g,c]); return fail !== 'route'; },
    async send(g,c,p) { calls.push(['send',g,c,p]); if (fail === 'send') throw Error('unknown'); return message; },
    async reveal(g,c,m,p) { calls.push(['reveal',g,c,m,p]); if (fail === 'reveal') throw Error('unknown'); },
  };
  const render = async p => { calls.push(['render',p.slice_index]); if (fail === 'render') throw Error('failed'); return { bytes: Buffer.from('GIF89a'), durationMs: 0 }; };
  return { calls, store, transport, render, sleep: async () => {} };
}
test('render exactly committed duplicate slice, send once and reveal on same message', async () => {
  const f = fixture();
  assert.equal(await runEventWheelDelivery({ claimId: claim, ...f }), 'delivered');
  assert.deepEqual(f.calls.map(c => c[0]), ['claim','allowed','render','send','reveal','finish']);
  assert.deepEqual(f.calls[2], ['render',3]);
  assert.deepEqual(f.calls[3][3].allowedMentions, { parse: [] });
  assert.equal(f.calls[4][3],message);
  assert.equal(f.calls[3][3].content, 'Completed: Complete Vorkath\nSpinning the wheel…');
  assert.equal(f.calls[4][4].content, 'Completed: Complete Vorkath\nWheel result: 2\nLanded on: Defeat Zulrah');
  assert.deepEqual(f.calls[4][4].allowedMentions, { parse: [] });
  assert.deepEqual(f.calls.at(-1), ['finish',claim,token,'delivered',message]);
});
test('invalid result, disallowed route and failed render never send', async () => {
  for (const f of [fixture({ candidate: {...plan,distance: 6} }), fixture({candidate: {...plan,final_task:null}}), fixture({candidate:{...plan,final_task:'  '}}), fixture({fail:'route'}), fixture({fail:'render'})]) {
    assert.equal(await runEventWheelDelivery({claimId: claim,...f}),'no_send');
    assert.ok(!f.calls.some(c=>c[0]==='send'));
  }
});
test('uncertain send or reveal never retries, outcome is unknown', async () => {
  for (const fail of ['send','reveal']) {
    const f = fixture({fail});
    assert.equal(await runEventWheelDelivery({claimId:claim,...f}),'unknown');
    assert.equal(f.calls.filter(c=>c[0]==='send').length,1);
    assert.deepEqual(f.calls.at(-1), ['finish',claim,token,'unknown',null]);
  }
});
test('claim unavailable or persistence failure cannot produce repeat send', async () => {
  const no = fixture({candidate:null});
  assert.equal(await runEventWheelDelivery({claimId:claim,...no}),'not_claimed');
  assert.equal(no.calls.length,1);
  const f = fixture();
  f.store.finishAnimation = async () => { throw Error('DB disconnected'); };
  await assert.rejects(runEventWheelDelivery({claimId:claim,...f}),/DB disconnected/);
  assert.equal(f.calls.filter(c=>c[0]==='send').length,1);
});
test('allowlist checks exact Discord guild and message author', async () => {
  const fake = { user: {id:'bot'}, channels: {fetch: async id => ({
    id, guildId:guild, send:async()=>({id:message}), messages:{fetch:async()=>({id:message,channelId:id,author:{id:'someone else'},edit:async()=>assert.fail()})}
  })} };
  const transport = createIsolatedDiscordWheelTransport(fake,{guildId:guild,channelIds:[channel]});
  assert.equal(await transport.isAllowed(guild,channel),true);
  await assert.rejects(transport.isAllowed('123456789012346099',channel));
  await assert.rejects(transport.reveal(guild,channel,message,{}),/Wrong animation message/);
});
test('store refuses database identity and uses bound parameters', async () => {
  const bad = createStagingWheelStore({query:async()=>({rows:[{allowed:false}]})});
  await assert.rejects(bad.spin(claim,null,null,true),/Wrong staging/);
  const calls = [];
  const store = createStagingWheelStore({query:async(sql,params)=>{calls.push([sql,params]);return {rows:[sql.includes('AS allowed')?{allowed:true}:{value:plan}]};}});
  assert.equal(await store.spin(claim,null,null,true),plan);
  assert.deepEqual(calls[1][1],[claim,null,null,true]);
  assert.match(calls[1][0],/\$1::uuid/);
});
test('tick executes due spins then queued delivery without rerolling animation',async()=>{
  const f = fixture();
  f.store.due=async()=>[claim];
  f.store.spin=async()=>{f.calls.push(['spin']);return plan;};
  f.store.animations=async()=>[claim];
  assert.deepEqual(await runStagingWheelTick(f),{spins:1,blocked:0,deliveries:1,deliveryReview:0,noSend:0,deliveryErrors:0});
  assert.equal(f.calls.filter(c=>c[0]==='spin').length,1);
});

test('manual and automatic results use the same player-facing tile names', () => {
  const expected = 'Completed: Complete Vorkath\nWheel result: 2\nLanded on: Defeat Zulrah';
  assert.equal(resultText(plan), expected);
  assert.equal(resultText({...plan, automatic:false}), expected);
});
test('animation claim resolves final tile by committed identity within its event', async () => {
  const calls = [];
  const store = createStagingWheelStore({query:async(sql,params)=>{
    calls.push([sql,params]);
    return {rows:[sql.includes('AS allowed')?{allowed:true}:{value:plan}]};
  }});
  assert.equal(await store.claimAnimation(claim),plan);
  assert.deepEqual(calls[1][1],[claim]);
  assert.match(calls[1][0],/stage_claim_wheel_animation/);
  assert.match(calls[1][0],/final_tile_id/);
  assert.match(calls[1][0],/x.event_id=b.event_id/);
  assert.match(calls[1][0],/WHEN c.value IS NULL THEN NULL/);
  const empty = createStagingWheelStore({query:async(sql)=>({rows:[sql.includes('AS allowed')?{allowed:true}:{value:null}]})});
  assert.equal(await empty.claimAnimation(claim),null);
});

test('delivered wheel verification fetches fresh Discord message and checks exact GIF', async () => {
  const {verifyDeliveredWheel}=require('../src/utils/stagedWheelVerification');
  const row={message_id:message,guild_id:guild,channel_id:channel,completed:'Complete Vorkath',landed:'Defeat Zulrah',distance:2};
  const response={id:message,channelId:channel,author:{id:'bot'},content:resultText(plan),attachments:new Map([['gif',{name:'wheel.gif',size:12}]])};
  const calls=[];
  const client={user:{id:'bot'},channels:{fetch:async id=>({id,guildId:guild,messages:{fetch:async opts=>{calls.push(opts);return response;}}})}};
  const args={client,guildId:guild,channelId:channel,row};
  assert.deepEqual(await verifyDeliveredWheel(args),{content:resultText(plan),attachment:'wheel.gif'});
  assert.deepEqual(calls,[{message,force:true,cache:false}]);
  response.content='Spinning the wheel';
  await assert.rejects(verifyDeliveredWheel(args),/Delivered wheel text mismatch/);
  response.content=resultText(plan);response.attachments.clear();
  await assert.rejects(verifyDeliveredWheel(args),/Delivered wheel GIF missing/);
  await assert.rejects(verifyDeliveredWheel({...args,row:{...row,guild_id:'999999999999999999'}}),/guild mismatch/);
});
