'use strict';
// A committed access job is durable in PostgreSQL. Wakeups merely accelerate
// delivery, and the five-second poll catches external SQL writes or missed wakeups.
function createStagedAccessPump({run,onError=()=>{},intervalMs=5000,setTimer=setTimeout,clearTimer=clearTimeout}){
 if(typeof run!=='function'||!Number.isInteger(intervalMs)||intervalMs<1000)throw Error('Bounded access pump required');
 let active=false,running=false,timer=null,requested=false,nicknames=false;
 const schedule=delay=>{if(timer!==null)clearTimer(timer);timer=setTimer(()=>{timer=null;void tick();},delay);};
 async function tick(){
  if(!active||running)return;
  running=true;requested=false;const allNicknames=nicknames;nicknames=false;
  try{await run({allNicknames});}catch(e){onError(e);}
  finally{running=false;if(active)schedule(requested?0:intervalMs);}
 }
 function poke({allNicknames=false}={}){
  if(!active)return;
  requested=true;nicknames=nicknames||allNicknames;
  if(!running)schedule(0);
 }
 return {
  start(){if(!active){active=true;poke();}},
  poke,
  stop(){active=false;requested=false;nicknames=false;if(timer!==null){clearTimer(timer);timer=null;}}
 };
}
module.exports={createStagedAccessPump};
