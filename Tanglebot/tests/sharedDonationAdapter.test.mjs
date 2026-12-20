import test from 'node:test';
import assert from 'node:assert/strict';
import adapter from '../src/utils/sharedDonationAdapter.js';
const {parseGp,createSharedDonationAdapter}=adapter;
const operationId='90000000-0000-0000-0000-000000000001',memberId='20000000-0000-0000-0000-000000000002';
test('exact raw GP and shorthand without rounding',()=>{
 assert.equal(parseGp('9,007,199,254,740,993'),'9007199254740993');
 assert.equal(parseGp('1.000001M'),'1000001'); assert.equal(parseGp('0.001K'),'1');
 for(const bad of ['0','1.2','0.0001K','1,00','1e3','-5','9223372036854775808'])assert.throws(()=>parseGp(bad));
});
test('adapter invokes explicit scoped authorized operation, returns persisted outcome',async()=>{
 const actor={fixture:true};let call;
 const a=createSharedDonationAdapter({executeAuthorizedOperation:async(name,payload)=>{call={name,payload};return {operationId,transactionId:'1',changeGp:'-1250',totalGp:'42',replayed:false};}});
 const result=await a.adjust({operationId,memberId,actor,amount:'1.25K',direction:'remove',reason:'Correction'});
 assert.equal(call.name,'donations.adjust');assert.equal(call.payload.changeGp,'-1250');assert.equal(call.payload.actor,actor);assert.equal(result.totalGp,'42');
});
test('no executor, missing reason or malformed result fails closed',async()=>{
 assert.throws(()=>createSharedDonationAdapter({}));
 const a=createSharedDonationAdapter({executeAuthorizedOperation:async()=>({totalGp:''})});
 await assert.rejects(a.adjust({operationId,memberId,actor:{},amount:'1',direction:'add',reason:''}),/Invalid donation request/);
 await assert.rejects(a.adjust({operationId,memberId,actor:{},amount:'1',direction:'add',reason:'x'}),/reconcile operation/);
});
