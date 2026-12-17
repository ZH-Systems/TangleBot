import test from 'node:test';
import assert from 'node:assert/strict';
import contract from '../src/utils/sharedDatabaseContract.js';
const {databaseMode, assertLegacyMigrationsAllowed, checkSharedDatabase}=contract;
test('legacy default preserved, unknown modes fail closed, shared cannot run DDL',()=>{
 assert.equal(databaseMode({}),'legacy');
 assert.doesNotThrow(()=>assertLegacyMigrationsAllowed({}));
 assert.throws(()=>assertLegacyMigrationsAllowed({TANGLEBOT_DATABASE_MODE:'shared'}),/prohibited/);
 assert.throws(()=>databaseMode({TANGLEBOT_DATABASE_MODE:'typo'}),/Unknown/);
});
test('shared check issues only fixed read-only identity/version query', async()=>{
 const calls=[];
 const db={query:async(...args)=>{calls.push(args);return {rows:[{database_name:'isolated',role_name:'tanglebot',contract_version:'1'}]}}};
 const r=await checkSharedDatabase(db,{expectedDatabase:'isolated'});
 assert.equal(r.activationReady,false);
 assert.equal(calls.length,1); assert.match(calls[0][0],/^select /i);
});
test('wrong role/database/version and connection failure reject',async()=>{
 for(const row of [
 {database_name:'wrong',role_name:'tanglebot',contract_version:'1'},
 {database_name:'isolated',role_name:'postgres',contract_version:'1'},
 {database_name:'isolated',role_name:'tanglebot',contract_version:null}
 ]) await assert.rejects(checkSharedDatabase({query:async()=>({rows:[row]})},{expectedDatabase:'isolated'}),/mismatch/);
 await assert.rejects(checkSharedDatabase({query:async()=>{throw Error('offline')}},{expectedDatabase:'isolated'}),/offline/);
});
