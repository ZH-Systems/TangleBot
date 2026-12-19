import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {command,createStagedWheelCommandHandler}=require('../src/utils/stagedWheelCommand');
const event='10000000-0000-4000-8000-000000000001';
const claim='10000000-0000-4000-8000-000000000002';
const guild='123456789012346000';
const subject='123456789012346001';
test('Discord command uses verified interaction context, not client-selected outcome',async()=>{
  const calls=[];
  const handle=createStagedWheelCommandHandler({store:{async discordManualSpin(...args){calls.push(args);return {claim_id:claim,distance:2};}},guildId:guild,eventIds:[event]});
  const interaction={isChatInputCommand:()=>true,commandName:command.name,guildId:guild,user:{id:subject},
    options:{getString:name=>name==='event'?event:claim},
    deferReply:async opt=>calls.push(opt),editReply:async opt=>calls.push(opt)};
  assert.equal(await handle({...interaction,guildId:'123456789012346099'}),false);
  assert.equal(calls.length,0);
  assert.equal(await handle(interaction),true);
  assert.deepEqual(calls[0],{flags:64});
  assert.deepEqual(calls[1],[event,claim,guild,subject]);
  assert.match(calls[2].content,/Wheel result committed: 2/);
  assert.deepEqual(calls[2].allowedMentions,{parse:[]});
});
