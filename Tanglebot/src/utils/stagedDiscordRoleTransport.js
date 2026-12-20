'use strict';
const snowflake=v=>typeof v==='string'&&/^[0-9]{15,22}$/.test(v);
const ordinary=new Set(['ViewChannel','SendMessages','SendMessagesInThreads','ReadMessageHistory','AddReactions','AttachFiles','EmbedLinks','UseExternalEmojis','UseExternalStickers','UseApplicationCommands','Connect','Speak','Stream','UseVAD','ChangeNickname','UseSoundboard','UseExternalSounds','CreatePublicThreads','CreatePrivateThreads']);
function createStagedDiscordRoleTransport(client,{guildId,userIds,roleIds,confirmIsolatedTestGuild}={}){
  if(confirmIsolatedTestGuild!==true||!snowflake(guildId)||!Array.isArray(userIds)||!userIds.length||!userIds.every(snowflake)||
     !Array.isArray(roleIds)||roleIds.length!==3||new Set(roleIds).size!==3||!roleIds.every(snowflake)||!client?.guilds?.fetch)throw Error('Dedicated test guild, subjects and three ordinary roles required');
  const users=new Set(userIds),roles=new Set(roleIds);
  async function guild(g){if(g!==guildId)throw Error('Guild not allowed');const value=await client.guilds.fetch(g);if(value?.id!==g)throw Error('Guild mismatch');return value;}
  async function member(g,u){if(!users.has(u))throw Error('Member not allowed');const value=await (await guild(g)).members.fetch({user:u,force:true});if(value?.id!==u||value.guild?.id!==g||value.user?.bot===true)throw Error('Member mismatch');return value;}
  async function role(g,r){if(!roles.has(r)||r===g)throw Error('Role not allowed');const value=await (await guild(g)).roles.fetch(r,{force:true});if(value?.id!==r||value.guild?.id!==g)throw Error('Role mismatch');return value;}
  function safe(r){return r.editable===true&&r.managed===false&&typeof r.permissions?.toArray==='function'&&r.permissions.toArray().every(x=>ordinary.has(x));}
  return {
    isolatedTestGuild:true,
    async getMember(g,u){const m=await member(g,u);return {guildId:g,userId:u,manageable:m.manageable,nickname:m.nickname??null,roleIds:[...m.roles.cache.keys()]};},
    async getRole(g,r){const v=await role(g,r);return {id:r,guildId:g,editable:v.editable,integrationManaged:v.managed,safeOrdinaryAccess:safe(v),privileged:!safe(v)};},
    async addRole(g,u,r){const m=await member(g,u);if(!m.manageable||!safe(await role(g,r)))throw Error('Role/member changed');await m.roles.add(r,'Isolated staging registration');},
    async setNickname(g,u,name,registered,unregistered,guest){
      if(typeof name!=='string'||!/^[A-Za-z0-9 _-]{1,12}$/.test(name)||!name.trim()||new Set([registered,unregistered,guest]).size!==3||![registered,unregistered,guest].every(r=>roles.has(r)))throw Error('Unsafe nickname scope');
      const m=await member(g,u);
      if(!m.manageable||!m.roles.cache.has(registered)||m.roles.cache.has(unregistered)||m.roles.cache.has(guest)||!safe(await role(g,registered)))throw Error('Nickname eligibility changed');
      if(m.nickname!==name)await m.setNickname(name,'Isolated staging verified RSN');
    },
    async removeRole(g,u,r){const m=await member(g,u);if(!m.manageable||!safe(await role(g,r)))throw Error('Role/member changed');await m.roles.remove(r,'Isolated staging registration');},
  };
}
module.exports={createStagedDiscordRoleTransport};
