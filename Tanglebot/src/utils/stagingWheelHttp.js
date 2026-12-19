'use strict';

// Development HTTP boundary for the website and isolated bot. The local
// operator establishes a fixed staging identity; the browser supplies only
// an event/claim ID, never its own actor or winning number.
const http = require('node:http');
const { timingSafeEqual } = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const snowflake = value => typeof value === 'string' && /^[0-9]{15,22}$/.test(value);
function createStagingWheelHttp({ store, actor, token, origin, eventIds }) {
  if (!store || typeof store.status !== 'function' || typeof store.manualSpin !== 'function' ||
      !actor || !UUID.test(actor.userId) || !snowflake(actor.discordId) ||
      typeof token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(token) ||
      !/^http:\/\/(127\.0\.0\.1|localhost):[0-9]{1,5}$/.test(origin) ||
      !Array.isArray(eventIds) || !eventIds.length || !eventIds.every(id => UUID.test(id))) {
    throw new Error('Explicit local staging identity, event allowlist, origin and token required');
  }
  const events = new Set(eventIds);
  const expected = Buffer.from('Bearer ' + token);
  const userId = actor.userId, discordId = actor.discordId;
  function send(res, status, data) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff', 'Vary':'Origin',
    });
    res.end(JSON.stringify(data));
  }
  async function body(req) {
    let data = '', size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 2048) throw Error('Body too large');
      data += chunk.toString();
    }
    return JSON.parse(data);
  }
  return http.createServer(async (req,res) => {
    try {
      // Do not allow requests to a local listener through arbitrary DNS names.
      if (req.socket.remoteAddress !== '127.0.0.1' || !/^127\.0\.0\.1:[0-9]+$/.test(req.headers.host || '')) return send(res,403,{error:'Local staging only'});
      if (req.headers.origin && req.headers.origin !== origin) return send(res,403,{error:'Origin denied'});
      if (req.headers.origin === origin) res.setHeader('Access-Control-Allow-Origin',origin);
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers','authorization, content-type');
        res.writeHead(204); return res.end();
      }
      const incoming = Buffer.from(req.headers.authorization || '');
      if (incoming.length !== expected.length || !timingSafeEqual(incoming,expected)) return send(res,401,{error:'Staging token required'});
      const url = new URL(req.url,'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/wheel') {
        const eventId = url.searchParams.get('event');
        if (!events.has(eventId)) return send(res,404,{error:'Staging event not allowed'});
        return send(res,200,await store.status(eventId,userId,discordId));
      }
      if (req.method === 'POST' && url.pathname === '/wheel/spin') {
        if (req.headers['content-type'] !== 'application/json') return send(res,415,{error:'JSON required'});
        let input;
        try { input = await body(req); } catch { return send(res,400,{error:'Invalid body'}); }
        if (!input || typeof input !== 'object' || Object.keys(input).sort().join(',') !== 'claimId,eventId' ||
            !events.has(input.eventId) || !UUID.test(input.claimId || '')) return send(res,400,{error:'Invalid event or claim'});
        return send(res,200,await store.manualSpin(input.eventId,input.claimId,userId,discordId));
      }
      return send(res,404,{error:'Not found'});
    } catch (err) {
      // No DB errors, credentials, backup contents or internal stack in responses.
      return send(res,err?.code === '42501' ? 403 : 409,{error:'Staging operation blocked or uncertain. Refresh status before retrying.'});
    }
  });
}
async function listenStagingWheelHttp(options, port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Explicit local staging port required');
  const server = createStagingWheelHttp(options);
  await new Promise((resolve,reject)=>{server.once('error',reject); server.listen(port,'127.0.0.1',resolve);});
  return server;
}
module.exports = { createStagingWheelHttp, listenStagingWheelHttp };
