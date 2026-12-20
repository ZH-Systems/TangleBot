'use strict';
// Explicit local config opt-in. Never calls Discord or WOM, or writes a database.
const fs=require('node:fs');
const path=require('node:path');
const [file,groupId,...memberRsns]=process.argv.slice(2);
const rsn=s=>typeof s==='string'&&/^[A-Za-z0-9 _-]{1,12}$/.test(s)&&/[A-Za-z0-9]/.test(s);
const norm=s=>s.trim().toLowerCase().replace(/[_-]/g,' ');
try{
 if(!file||!/^[1-9][0-9]{0,17}$/.test(groupId||'')||groupId==='987654900'||!memberRsns.length||memberRsns.length>20||!memberRsns.every(rsn)||new Set(memberRsns.map(norm)).size!==memberRsns.length)throw Error('Usage: node scripts/enable-staging-registration-wom.js private-config.json live-group-id "Primary RSN" "Alternate RSN"');
 const target=path.resolve(file);
 const c=JSON.parse(fs.readFileSync(target,'utf8'));
 const fixtureGroupId='987654900',clan='a3000000-0000-4000-8000-000000000001';
 if(c.mode!=='isolated-staging'||c.db?.host!=='127.0.0.1'||c.db.port!==55890||c.db.database!=='tangle_rollout_staging_smoke'||c.actor?.clanId!==clan||
  c.discord?.confirmIsolatedTestGuild!==true||c.runtime?.wom?.mode!=='fixture'||c.runtime?.workers!==true||
  c.runtime.wom.fixtures?.memberships?.[fixtureGroupId]?.complete!==true)throw Error('Dedicated interactive staging configuration required');
 const selected=new Set(memberRsns.map(norm));
 if(c.runtime.wom.fixtures.memberships[fixtureGroupId].members.some(m=>selected.has(norm(m.rsn))))throw Error('Live RSNs must not overlap fictional fixtures');
 const prior=c.runtime.wom.registrationReadOnly;
 const next={groupId,fixtureGroupId,memberRsns};
 if(prior){
  if(prior.groupId!==groupId||prior.fixtureGroupId!==fixtureGroupId||prior.memberRsns.some(s=>!selected.has(norm(s))))throw Error('Changing or removing prior membership scope requires separate review');
  if(JSON.stringify(prior)===JSON.stringify(next)){console.log('Read-only WOM registration already configured.');process.exit(0);}
 }
 const stamp=new Date().toISOString().replace(/[^0-9]/g,'');
 fs.copyFileSync(target,target+'.before-live-wom-'+stamp+'.bak',fs.constants.COPYFILE_EXCL);
 c.runtime.wom.registrationReadOnly=next;
 const tmp=target+'.live-wom-'+stamp+'.tmp';
 try{fs.writeFileSync(tmp,JSON.stringify(c,null,2),{mode:0o600,flag:'wx'});fs.renameSync(tmp,target);}
 finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
 console.log('Live read-only WOM registration configured; selected group members only, all competition fixtures preserved. Restart staging bot.');
}catch(e){console.error('Configuration unchanged or requires review:',e.message==='Dedicated interactive staging configuration required'||e.message.startsWith('Usage:')||e.message.startsWith('Changing or')||e.message.startsWith('Live RSNs')?e.message:'Local config validation/write failed.');process.exitCode=1;}
