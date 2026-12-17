'use strict';

// Parse raw GP or K/M/B/T notation without floating-point rounding.
function parseGp(input) {
  if (typeof input !== 'string' || input.length>64) throw new Error('Invalid GP amount');
  const m=input.trim().match(/^((?:\d+|\d{1,3}(?:,\d{3})+))(?:\.(\d+))?\s*([kmbt])?$/i);
  if(!m)throw new Error('Invalid GP amount');
  const places={k:3,m:6,b:9,t:12};
  const decimals=m[2]||'', power=m[3]?places[m[3].toLowerCase()]:0;
  if(decimals.length>power && /[1-9]/.test(decimals.slice(power)))throw new Error('GP amount must be a whole number');
  const whole=BigInt(m[1].replace(/,/g,''))*10n**BigInt(power);
  const fraction=BigInt((decimals.slice(0,power).padEnd(power,'0')||'0'));
  const result=whole+fraction;
  if(result<=0n||result>9223372036854775807n)throw new Error('GP amount outside bigint range');
  return result.toString();
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function createSharedDonationAdapter({ executeAuthorizedOperation }) {
  if(typeof executeAuthorizedOperation!=='function')throw new Error('Authorized shared operation executor required');
  return Object.freeze({
    async adjust({operationId,memberId,actor,amount,direction,reason}){
      if(!uuid.test(operationId||'')||!uuid.test(memberId||'')||!actor||!['add','remove'].includes(direction)||
       typeof reason!=='string'||!reason.trim()||reason.trim().length>500)throw new Error('Invalid donation request');
      const gp=parseGp(amount);
      // Actor carries trusted caller context to the authorization service, not an
      // unverified Discord ID used to bypass access controls. No raw DB call here.
      const result=await executeAuthorizedOperation('donations.adjust',{
        operationId,memberId,actor,changeGp:direction==='remove'?'-'+gp:gp,reason:reason.trim()
      });
      if(!result||result.operationId!==operationId||!/^\d+$/.test(result.totalGp||'')||
        !/^\d+$/.test(result.transactionId||'')||result.changeGp!==(direction==='remove'?'-'+gp:gp))
        throw new Error('Invalid shared donation result; reconcile operation before retry');
      return result;
    }
  });
}
module.exports={parseGp,createSharedDonationAdapter};
