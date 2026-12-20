'use strict';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const snowflake = value => typeof value === 'string' && /^[0-9]{15,22}$/.test(value);
const command = {
  name:'staging-event-wheel', description:'Commit a wheel result for an approved staging snake tile',
  options:[
    {name:'event',description:'Staging event ID',type:3,required:true},
    {name:'claim',description:'Approved tile claim ID',type:3,required:true},
  ],
};
function createStagedWheelCommandHandler({store,guildId,eventIds}) {
  if (!store?.discordManualSpin || !snowflake(guildId) || !Array.isArray(eventIds) || !eventIds.every(id=>UUID.test(id)))
    throw Error('Explicit isolated command scope required');
  const allowed = new Set(eventIds);
  return async interaction => {
    if (!interaction.isChatInputCommand?.() || interaction.commandName !== command.name) return false;
    if (interaction.guildId !== guildId || !snowflake(interaction.user?.id)) return false;
    const eventId=interaction.options.getString('event',true), claimId=interaction.options.getString('claim',true);
    if (!allowed.has(eventId) || !UUID.test(claimId)) {
      await interaction.reply({content:'This event or claim is not permitted in staging.',flags:64,allowedMentions:{parse:[]}});
      return true;
    }
    await interaction.deferReply({flags:64});
    let text;
    try {
      const result=await store.discordManualSpin(eventId,claimId,interaction.guildId,interaction.user.id);
      text=result?.claim_id===claimId
        ? 'Wheel result committed: '+result.distance+'. The animation worker will publish it in the configured staging channel.'
        : 'Movement not committed. Review status in the staging event dashboard.';
    } catch { text='Operation blocked or uncertain. Refresh the staging dashboard before retrying.'; }
    await interaction.editReply({content:text,allowedMentions:{parse:[]}});
    return true;
  };
}
module.exports={command,createStagedWheelCommandHandler};
