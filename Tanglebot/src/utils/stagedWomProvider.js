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
    const t=now();while(starts.length&&starts[0]<=t-86400000)starts.shift();
    // Conservative process-local caps under the documented anonymous limits.
    // Do not share a production API key or assume a restart resets provider limits.
    let waitUntil=blockedUntil;
    for(const [window,limit] of [[60000,10],[3600000,450],[86400000,2500]]){
      const recent=starts.filter(start=>start>t-window);
      if(recent.length>=limit)waitUntil=Math.max(waitUntil,recent[recent.length-limit]+window);
    }
    if(t<waitUntil)return {status:429,seconds:Math.ceil((waitUntil-t)/1000)};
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
      if(r.status!==200||id(r.data?.id)!==String(group)||!Array.isArray(r.data.memberships)||r.data.memberCount!==r.data.memberships.length)return {complete:false,members:[]};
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
      const metric=r.data.metrics;
      // Only single-metric individual competitions can use the current integer
      // result contract. Weighted/multi-metric and team standings need review.
      if(r.data.type!=='classic'||!Array.isArray(metric)||metric.length!==1||
        typeof metric[0]?.metric!=='string'||metric[0].weight!==1||
        r.data.participantCount!==parts.length||parts.length===0||
        !Number.isFinite(Date.parse(expectedEnd)))return {complete:false,results:[]};
      const rows=[];
      for(const p of parts){
        const playerId=id(p.player?.id), delta=p.deltas;
        if(!playerId||id(p.playerId)!==playerId||id(p.competitionId)!==String(comp)||
          !rsn(p.player?.displayName)||!Array.isArray(delta)||delta.length!==1||
          delta[0]?.metric!==metric[0].metric||!Number.isSafeInteger(delta[0]?.values?.gained)||
          !Number.isFinite(Date.parse(p.updatedAt))||Date.parse(p.updatedAt)<Date.parse(expectedEnd))
          return {complete:false,results:[]};
        rows.push({player_id:Number(playerId),gained:delta[0].values.gained,rsn:p.player.displayName});
      }
      if(rows.some(p=>!Number.isSafeInteger(p.player_id))||new Set(rows.map(p=>p.player_id)).size!==rows.length)
        return {complete:false,results:[]};
      rows.sort((a,b)=>b.gained-a.gained||a.player_id-b.player_id);
      let rank=1;
      return {complete:true,results:rows.map((p,i)=>{if(i&&p.gained!==rows[i-1].gained)rank=i+1;return {...p,rank};})};
    },
  };
}
// Only the explicitly selected live test RSNs may enter the synthetic group's
// membership snapshot. The full live roster is never written to staging.
// Existing synthetic participants and competition scenarios remain isolated.
function createRegistrationReadOnlyWomProvider({fixtures,registrationReadOnly,fetchFn,now}){
 const {groupId,memberRsns,fixtureGroupId}=registrationReadOnly||{};
 if(!positive(groupId)||!positive(fixtureGroupId)||groupId===fixtureGroupId||
  !Array.isArray(memberRsns)||!memberRsns.length||memberRsns.length>20||!memberRsns.every(rsn)||
  new Set(memberRsns.map(normalize)).size!==memberRsns.length)throw Error('Explicit live registration WOM scope required');
 const fixture=createFixtureWomProvider(fixtures),live=createReadOnlyWomProvider({groupIds:[groupId],fetchFn,now});
 const selected=new Set(memberRsns.map(normalize));
 const unavailable=()=>({complete:false,members:[]});
 return {
  fixtureOnly:false,registrationReadOnly:true,
  lookup:name=>live.lookup(name),
  competition:comp=>fixture.competition(comp),
  async membership(group){
   if(String(group)!==fixtureGroupId)throw Error('Unexpected synthetic registration group');
   const seed=await fixture.membership(group);
   if(seed.complete!==true||!Array.isArray(seed.members))return unavailable();
   const observed=await live.membership(groupId);
   if(!observed.complete)return unavailable();
   const matches=observed.members.filter(m=>selected.has(normalize(m.rsn)));
   const combined=[...seed.members,...matches];
   if(combined.some(m=>!positive(m.womId)||!rsn(m.rsn))||
     new Set(combined.map(m=>m.womId)).size!==combined.length||
     new Set(combined.map(m=>normalize(m.rsn))).size!==combined.length)return unavailable();
   return {complete:true,members:combined};
  }
 };
}
module.exports={createFixtureWomProvider,createReadOnlyWomProvider,createRegistrationReadOnlyWomProvider};
