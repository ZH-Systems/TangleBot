'use strict';
const http=require('node:http');
const {timingSafeEqual}=require('node:crypto');
const {checkActor}=require('./stagedRuntimeService');
function createStagedRuntimeHttp({runtime,personas,origin}){
  if(!runtime?.invoke||!Array.isArray(personas)||!personas.length||!/^http:\/\/(127\.0\.0\.1|localhost):[0-9]{1,5}$/.test(origin))throw Error('Explicit local runtime configuration required');
  const entries=personas.map(p=>{
    checkActor(p.actor);
    if(typeof p.token!=='string'||!/^[A-Za-z0-9_-]{43,128}$/.test(p.token))throw Error('Invalid local persona token');
    return {key:Buffer.from('Bearer '+p.token),actor:Object.freeze({...p.actor})};
  });
  if(new Set(personas.map(p=>p.token)).size!==personas.length)throw Error('Duplicate persona token');
  function send(res,status,data){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Vary':'Origin'});res.end(JSON.stringify(data));}
  return http.createServer(async(req,res)=>{
    try{
      if(req.socket.remoteAddress!=='127.0.0.1'||!/^127\.0\.0\.1:[0-9]+$/.test(req.headers.host||''))return send(res,403,{error:'Local staging only'});
      if(req.headers.origin&&req.headers.origin!==origin)return send(res,403,{error:'Origin denied'});
      if(req.headers.origin===origin)res.setHeader('Access-Control-Allow-Origin',origin);
      if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','authorization, content-type');res.writeHead(204);return res.end();}
      const key=Buffer.from(req.headers.authorization||'');
      const entry=entries.find(e=>key.length===e.key.length&&timingSafeEqual(key,e.key));
      if(!entry)return send(res,401,{error:'Staging token required'});
      if(req.method!=='POST'||req.url!=='/runtime'||req.headers['content-type']!=='application/json')return send(res,404,{error:'Unknown runtime route'});
      let raw='',size=0;
      for await(const chunk of req){size+=chunk.length;if(size>100000)return send(res,413,{error:'Request too large'});raw+=chunk.toString();}
      let input;try{input=JSON.parse(raw);}catch{return send(res,400,{error:'Invalid JSON'});}
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join(',')!=='action,input'||typeof input.action!=='string')return send(res,400,{error:'Invalid runtime request'});
      return send(res,200,{result:await runtime.invoke(entry.actor,input.action,input.input)});
    }catch(e){return send(res,e?.code==='42501'?403:e?.code==='22023'?400:409,{error:'Operation blocked or uncertain. Refresh status before retrying.'});}
  });
}
async function listenStagedRuntimeHttp(options,port=55892){
  if(port!==55892)throw Error('Fixed local staging runtime port required');
  const server=createStagedRuntimeHttp(options);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  return server;
}
module.exports={createStagedRuntimeHttp,listenStagedRuntimeHttp};
