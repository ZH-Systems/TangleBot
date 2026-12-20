'use strict';
const assert=require('node:assert/strict');
const {resultText}=require('./eventWheelDelivery');
const snowflake=x=>typeof x==='string'&&/^\d{17,20}$/.test(x);

async function verifyDeliveredWheel({client,guildId,channelId,row}){
  assert(row&&snowflake(row.message_id),'Committed wheel delivery receipt missing');
  assert.equal(row.guild_id,guildId,'Wheel receipt guild mismatch');
  assert.equal(row.channel_id,channelId,'Wheel receipt channel mismatch');
  const channel=await client.channels.fetch(channelId);
  assert(channel?.id===channelId&&channel.guildId===guildId,'Wrong verification channel');
  // A send followed by an edit can leave the cached Message object stale.
  // Force a provider GET and verify that response, not the local cache.
  const message=await channel.messages.fetch({message:row.message_id,force:true,cache:false});
  assert.equal(message.id,row.message_id,'Wheel message ID mismatch');
  assert.equal(message.channelId,channelId,'Wheel message channel mismatch');
  assert.equal(message.author?.id,client.user.id,'Wheel message author mismatch');
  const expected=resultText({task:row.completed,distance:row.distance,final_task:row.landed});
  assert.equal(message.content,expected,'Delivered wheel text mismatch');
  assert([...message.attachments.values()].some(a=>a.name==='wheel.gif'&&a.size>0),'Delivered wheel GIF missing');
  return {content:message.content,attachment:'wheel.gif'};
}
module.exports={verifyDeliveredWheel};
