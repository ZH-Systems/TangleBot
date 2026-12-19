'use strict';
const { createHash, randomUUID } = require('node:crypto');
const snowflake = x => typeof x==='string'&&/^[0-9]{17,20}$/.test(x);
const uuid = x => typeof x==='string'&&/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(x);
const rsn = x => typeof x==='string'&&/^[A-Za-z0-9 _-]{1,12}$/.test(x)&&/[A-Za-z0-9]/.test(x);
const clean = x => x.replace(/[_-]/g,'\\$&');
const amount = x => {
  if(typeof x!=='string'||! /^-?\d{1,30}$/.test(x))throw Error('Invalid exact integer');
  return BigInt(x);
};
const fmt = n => n.toLocaleString('en-US');
function pack(heading, lines, instructions='') {
  if(lines.length>10000)throw Error('Board exceeds staging limit');
  const body=[heading,instructions,...(lines.length?lines:['No verified entries yet.'])].filter(Boolean).join('\n');
  if(body.length<=1900)return {content:body,attachment:null};
  // A single persistent message, with a bounded preview and the full ranking.
  let preview=[heading,instructions].filter(Boolean).join('\n');
  for(const line of lines){if(preview.length+line.length+100>1900)break;preview+='\n'+line;}
  const full=Buffer.from(body,'utf8');
  if(full.length>2*1024*1024)throw Error('Board attachment too large');
  return {content:preview+'\nFull standings in the attached file.',attachment:body};
}
function renderCompetition(results,competitionId) {
  if(!Array.isArray(results)||!results.length||results.length>10000||! /^\d+$/.test(String(competitionId)))throw Error('Invalid competition results');
  const seen=new Set();
  const rows=results.map(r=>{
    if(!Number.isSafeInteger(r.player_id)||r.player_id<1||seen.has(r.player_id)||!rsn(r.rsn)||
      !Number.isSafeInteger(r.gained)||!Number.isSafeInteger(r.rank)||r.rank<1)throw Error('Incomplete named standings');
    seen.add(r.player_id);return r;
  }).sort((a,b)=>b.gained-a.gained||a.player_id-b.player_id);
  let rank=1;
  const lines=rows.map((r,i)=>{
    if(i&&r.gained!==rows[i-1].gained)rank=i+1;
    if(r.rank!==rank)throw Error('Inconsistent rank');
    return `${rank}. **${clean(r.rsn)}** | ${fmt(BigInt(r.gained))}`;
  });
  return pack('**Final competition results**',lines,`WOM competition #${competitionId} · ${rows.length} participants`);
}
function renderBoard(kind,rows) {
  if(!['pets','donations'].includes(kind)||!Array.isArray(rows))throw Error('Unsupported board');
  const names=new Set();
  const values=rows.map(r=>{
    if(!rsn(r.name)||names.has(r.name.toLowerCase().replace(/[_-]/g,' ')))throw Error('Ambiguous board identity');
    names.add(r.name.toLowerCase().replace(/[_-]/g,' '));
    const value=amount(r.amount);if(value<=0n)throw Error('Invalid board amount');
    return {...r,value};
  }).sort((a,b)=>a.value===b.value?a.name.localeCompare(b.name):a.value>b.value?-1:1);
  let rank=0;
  const lines=values.map((r,i)=>{
    if(!i||r.value!==values[i-1].value)rank++;
    return `${rank===1?'🥇 ':''}${rank}. **${clean(r.name)}** | ${fmt(r.value)}${kind==='donations'?' GP':' pets'}`;
  });
  const total=values.reduce((n,r)=>n+r.value,0n);
  return kind==='donations'
    ?pack(`**💰 Donation high scores | Total donated: ${fmt(total)} GP**`,lines,'To donate, contact a Templar or submit a screenshot of your clan coffer donation.')
    :pack('**🐾 Pet high scores**',lines,'One collection per verified RSN. Pet submissions require approval.');
}
function wire(rendered,edit=false) {
  const p={content:rendered.content,allowedMentions:{parse:[]}};
  if(edit)p.attachments=[];
  if(rendered.attachment!==null)p.files=[{attachment:Buffer.from(rendered.attachment,'utf8'),name:'full-standings.txt'}];
  return p;
}
function createPublicationTransport(client,{guildId,channelIds}) {
  if(!snowflake(guildId)||!Array.isArray(channelIds)||!channelIds.length||!channelIds.every(snowflake)||!client?.channels?.fetch)throw Error('Explicit staging routes required');
  const allowed=new Set(channelIds);
  async function channel(g,c){
    if(g!==guildId||!allowed.has(c))throw Error('Unapproved publication route');
    const ch=await client.channels.fetch(c);
    if(ch?.id!==c||ch.guildId!==g||!ch.send||!ch.messages?.fetch)throw Error('Unexpected channel');
    return ch;
  }
  async function owned(g,c,id){
    const m=await(await channel(g,c)).messages.fetch(id);
    if(m?.id!==id||m.channelId!==c||m.author?.id!==client.user?.id)throw Error('Unverified previous message');
    return m;
  }
  return {isolated:true,
    async verify(g,c){await channel(g,c);},
    async verifyMessage(g,c,id){await owned(g,c,id);},
    async send(g,c,p){return (await(await channel(g,c)).send(p)).id;},
    async edit(g,c,id,p){const m=await owned(g,c,id);return (await m.edit(p)).id;}
  };
}
async function deliver({job,rendered,store,transport,operationId=randomUUID()}) {
  if(transport?.isolated!==true||!uuid(job.id))throw Error('Explicit staging publication required');
  await transport.verify(job.guild_id,job.channel_id);
  const digest=createHash('sha256').update(JSON.stringify({version:1,...rendered})).digest('hex');
  const intent=await store.begin(operationId,job.kind,job.id,digest);
  if(!intent)return 'not_claimed';
  let outcome='unknown',message=null;
  try{
    if(intent.guild_id!==job.guild_id||intent.channel_id!==job.channel_id)throw Error('Route changed');
    const previous=intent.previous_message_id;
    if(previous){
      if(!snowflake(previous))throw Error('Invalid prior message');
      await transport.verifyMessage(job.guild_id,job.channel_id,previous);
      if(intent.unchanged===true){message=previous;outcome='unchanged';}
      else{
        const id=await transport.edit(job.guild_id,job.channel_id,previous,wire(rendered,true));
        if(id!==previous)throw Error('Unexpected message edit');
        message=id;outcome='delivered';
      }
    }else{
      const id=await transport.send(job.guild_id,job.channel_id,wire(rendered));
      if(!snowflake(id))throw Error('Unknown Discord message');
      message=id;outcome='delivered';
    }
  }catch{/* Intent stays fenced and the unknown outcome requires review. */}
  await store.finish(operationId,outcome,message);
  return outcome;
}
function createPublicationWorker({db,transport,clanIds}) {
  if(!db?.query||transport?.isolated!==true||!Array.isArray(clanIds)||!clanIds.length||!clanIds.every(uuid))throw Error('Explicit staging publication scope required');
  async function call(sql,params=[]){return (await db.query(sql,params)).rows[0]?.value??null;}
  const store={
    begin:(o,k,id,d)=>call('SELECT clan_internal.stage_begin_publication($1::uuid,$2::text,$3::uuid,$4::text) AS value',[o,k,id,d]),
    finish:(o,s,m)=>call('SELECT clan_internal.stage_finish_publication($1::uuid,$2::text,$3::text) AS value',[o,s,m])
  };
  let running=false;
  return {async tick(){
    if(running)return {state:'already_running'};
    running=true;
    try{
      if(await call('SELECT clan_internal.stage_rollout_guard() AS value')!==true)throw Error('Staging guard denied');
      const counters={delivered:0,unchanged:0,unknown:0,not_claimed:0,blocked:0};
      const competitions=(await db.query(`
        SELECT a.id,a.guild_id,a.channel_id,p.wom_competition_id::text AS wom_id,s.results
        FROM clan_internal.competition_announcement_drafts a
        JOIN clan_internal.competition_final_plans p ON p.id=a.plan_id
        JOIN clan_internal.competition_final_snapshots s ON s.plan_id=p.id
        WHERE p.clan_id=ANY($1::uuid[]) AND clan_internal.stage_competition_announcement_state(a.id)='ready_for_staging_render'
        AND NOT EXISTS(SELECT 1 FROM clan_internal.publication_intents i WHERE i.announcement_id=a.id)
        ORDER BY a.created_at,a.id LIMIT 20`,[clanIds])).rows;
      const boards=(await db.query(`
        SELECT id,clan_id,board_kind,guild_id,channel_id
        FROM clan_internal.leaderboard_refresh_drafts WHERE clan_id=ANY($1::uuid[]) AND status='queued'
        AND board_kind IN('pets','donations') ORDER BY requested_at,id LIMIT 20`,[clanIds])).rows;
      for(const a of competitions){
        try{counters[await deliver({job:{...a,kind:'competition'},rendered:renderCompetition(a.results,a.wom_id),store,transport})]++;}
        catch{counters.blocked++;}
      }
      for(const b of boards){
        try{
          const rows=(await db.query('SELECT * FROM clan_internal.stage_publication_board_rows($1::uuid,$2::text) LIMIT 10001',[b.clan_id,b.board_kind])).rows;
          counters[await deliver({job:{...b,kind:'board'},rendered:renderBoard(b.board_kind,rows),store,transport})]++;
        }catch{counters.blocked++;}
      }
      return counters;
    }finally{running=false;}
  }};
}
module.exports={renderCompetition,renderBoard,createPublicationTransport,deliver,createPublicationWorker};
