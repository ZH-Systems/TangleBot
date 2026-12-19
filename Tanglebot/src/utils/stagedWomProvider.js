'use strict';
// No production WOM client, API key, tracking/update POST, group changes or
// competition changes. Fixtures are the default for acceptance.
const rsn=v=>typeof v==='string'&&/^[A-Za-z0-9 _-]{1,12}$/.test(v.trim())&&/[A-Za-z0-9]/.test(v);
const normalize=v=>v.trim().toLowerCase().replace(/[_-]/g,' ');
const positive=v=>typeof v==='string'&&/^[1-9][0-9]{0,17}$/.test(v);
const id=v=>Number.isSafeInteger(v)&&v>0?String(v):positive(v)?v:null;
const retry=seconds=>({status:'retryable',retryAfterSeconds:seconds});
function createFixtureWomProvider({players={},memberships={},competitions={}}={}) {
  return {
    fixtureOnly:true,
    async lookup(name){if(!rsn(name))return {status:'review'};return structuredClone(players[normalize(name)]??{status:'not_found'});},
    async membership(group){return structuredClone(memberships[String(group)]??{complete:false,members:[]});},
    async competition(comp){return structuredClone(competitions[String(comp)]??{complete:false,results:[]});},
  };
}
function createReadOnlyWomProvider({fetchFn=fetch,groupIds=[],competitionIds=[],now=Date.now}={}) {
  if(!Array.isArray(groupIds)||!Array.isArray(competitionIds)||!groupIds.every(positive)||!competitionIds.every(positive))throw Error('Explicit WOM ID allowlists required');
  const groups=new Set(groupIds), comps=new Set(competitionIds);
  const starts=[];
  let blockedUntil=0;
  async function get(path) {
    const t=now();while(starts.length&&starts[0]<=t-60000)starts.shift();
    if(t<blockedUntil||starts.length>=10)return {status:429,seconds:Math.ceil(Math.max(blockedUntil,starts[0]+60000||t+60000)-t)/1000};
    starts.push(t);
    try {
      const response=await fetchFn('https://api.wiseoldman.net/v2'+path,{method:'GET',redirect:'error',headers:{Accept:'application/json'},signal:AbortSignal.timeout(10000)});
      if(response.status===429){const n=Number(response.headers.get('Retry-After'));const seconds=Number.isSafeInteger(n)&&n>0?Math.min(3600,n):60;blockedUntil=now()+seconds*1000;return {status:429,seconds};}
      if(response.status!==200)return {status:response.status};
      const content=await response.text();
      if(content.length>4_000_000)return {status:503};
      return {status:200,data:JSON.parse(content)};
    } catch{return {status:503};}
  }
  return {
    fixtureOnly:false,
    async lookup(name){
      if(!rsn(name))return {status:'review'};
      const r=await get('/players/'+encodeURIComponent(name.trim()));
      if(r.status===404)return {status:'not_found'};
      if(r.status!==200)return retry(Math.ceil(r.seconds||60));
      const p=r.data,womId=id(p?.id);
      if(!womId||!rsn(p.username)||!rsn(p.displayName)||p.status!=='active'||normalize(p.username)!==normalize(name)||normalize(p.displayName)!==normalize(name))return {status:'review'};
      return {status:'observed',womId,displayName:p.displayName};
    },
    async membership(group){
      if(!groups.has(String(group)))throw Error('Group not allowlisted');
      const r=await get('/groups/'+group);
      if(r.status!==200||id(r.data?.id)!==String(group)||!Array.isArray(r.data.memberships))return {complete:false,members:[]};
      const members=r.data.memberships.map(m=>({womId:id(m.playerId),rsn:m.player?.displayName,playerId:id(m.player?.id)}));
      // Fail closed on malformed, duplicated, or mismatched identities.
      if(members.some(m=>!m.womId||m.womId!==m.playerId||!rsn(m.rsn))||new Set(members.map(m=>m.womId)).size!==members.length)return {complete:false,members:[]};
      return {complete:true,members:members.map(({womId,rsn})=>({womId,rsn}))};
    },
    async competition(comp,expectedEnd){
      if(!comps.has(String(comp)))throw Error('Competition not allowlisted');
      const r=await get('/competitions/'+comp);
      if(r.status!==200||id(r.data?.id)!==String(comp)||!Array.isArray(r.data.participations)||
        Date.parse(r.data.endsAt)!==Date.parse(expectedEnd)||Date.parse(expectedEnd)>now())return {complete:false,results:[]};
      const parts=r.data.participations;
      // A successful HTTP response alone is not final results. Every participant
      // must have a finite integer result and evidence of an update after end.
      if(parts.some(p=>!id(p.player?.id)||!Number.isSafeInteger(p.progress?.gained)||
       !Number.isFinite(Date.parse(p.updatedAt))||
       Date.parse(p.updatedAt)<Date.parse(expectedEnd)))return {complete:false,results:[]};
      if(new Set(parts.map(p=>id(p.player.id))).size!==parts.length)return {complete:false,results:[]};
      const rows=parts.map(p=>({player_id:Number(id(p.player.id)),gained:p.progress.gained})).sort((a,b)=>b.gained-a.gained);
      if(rows.some(p=>!Number.isSafeInteger(p.player_id)))return {complete:false,results:[]};
      return {complete:true,results:rows.map(p=>({...p,rank:1+rows.filter(q=>q.gained>p.gained).length}))};
    },
  };
}
module.exports={createFixtureWomProvider,createReadOnlyWomProvider};
