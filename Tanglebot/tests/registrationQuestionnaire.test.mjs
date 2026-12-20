import {test} from 'node:test';
import assert from 'node:assert/strict';
import lib from '../src/utils/registrationQuestionnaire.js';
const {createRegistrationQuestionnaire,registrationEntryMessage,buildModal,parseRegistrationInput,renderStatus}=lib;
const guild='111111111111111111', actor='222222222222222222', op='333333333333333333';
const token='A'.repeat(32), other='B'.repeat(32);
const state={status:'pending',candidates:[{submittedRsn:'Main RSN',primary:true,status:'resolved',canonicalName:'Main RSN',confirmToken:other},{submittedRsn:'Alt One',status:'not_found',trackToken:token}],editToken:token,addAltToken:other};
function interaction(kind='command',customId='',values={},overrides={}){
 const calls=[];
 const i={guildId:guild,user:{id:actor},id:op,commandName:'register',customId,
  isChatInputCommand:()=>kind==='command',isButton:()=>kind==='button',isModalSubmit:()=>kind==='modal',
  fields:{getTextInputValue:key=>values[key]},
  reply:async payload=>calls.push(['reply',payload]),
  deferReply:async payload=>calls.push(['defer',payload]),
  editReply:async payload=>calls.push(['edit',payload]),
  showModal:async payload=>calls.push(['modal',payload]),
  ...overrides};
 return {i,calls};
}
function handler(overrides={}){
 const service=Object.fromEntries(['startOrResume','saveIntake','addAlternates','acceptRequirements','confirmAccount','trackUnresolved'].map(k=>[k,async()=>state]));
 return createRegistrationQuestionnaire({enabled:true,allowedGuild:x=>x===guild,service:{...service,...overrides}});
}
test('disabled handler never acknowledges, calls service or registers anything',async()=>{
 const {i,calls}=interaction();
 assert.equal(await createRegistrationQuestionnaire()(i),false);assert.deepEqual(calls,[]);
 assert.throws(()=>createRegistrationQuestionnaire({enabled:true}),/Explicit trusted/);
});
test('public anchor contains only entry button; command and entry use same private state service',async()=>{
 const anchor=registrationEntryMessage();assert.equal(anchor.components[0].components[0].custom_id,'treg:v1:start');
 assert.ok(!anchor.content.includes('Main RSN'));
 let contexts=[];
 const h=handler({startOrResume:async c=>{contexts.push(c);return state;}});
 for(const kind of ['command','button']){
  const {i,calls}=interaction(kind,'treg:v1:start');
  assert.equal(await h(i),true);assert.equal(calls[0][0],'defer');assert.equal(calls[0][1].flags,64);
  assert.match(calls[1][1].content,/Main RSN/);assert.deepEqual(calls[1][1].allowedMentions,{parse:[]});
 }
 assert.ok(contexts.every(c=>c.discordUserId===actor&&c.guildId===guild&&c.operationId===op));
});
test('edit opens native modal as initial response, no asynchronous service lookup',async()=>{
 const {i,calls}=interaction('button','treg:v1:edit:'+token);
 const h=handler({startOrResume:async()=>{throw Error('no async call before modal');}});
 await h(i);assert.equal(calls.length,1);assert.equal(calls[0][0],'modal');
 const modal=calls[0][1];assert.equal(modal.custom_id,'treg:v1:submit:'+token);
 assert.equal(modal.components[0].components[0].max_length,12);
 assert.equal(modal.components[1].components[0].style,2);
 assert.equal(buildModal(token,true).components.length,1);
});
test('RSN input handles CRLF and rejects duplicate, invalid and oversized requests',()=>{
 assert.deepEqual(parseRegistrationInput(' Main RSN ','Alt One\r\n\r\nAlt Two'),{mainRsn:'Main RSN',alternateRsns:['Alt One','Alt Two']});
 assert.throws(()=>parseRegistrationInput('Main RSN','main_rsn'),/main cannot/);
 assert.throws(()=>parseRegistrationInput('Main RSN','Alt One\nalt_one'),/Duplicate/);
 assert.throws(()=>parseRegistrationInput('Synthetic RSN',''),/Invalid/);
 assert.throws(()=>parseRegistrationInput('Main','a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk'),/10 alternate/);
});
test('modal acknowledges before service and does not fabricate consent',async()=>{
 const {i,calls}=interaction('modal','treg:v1:submit:'+token,{main_rsn:'Main RSN',alternate_rsns:'Alt One'});
 const h=handler({saveIntake:async (c,p)=>{
  assert.equal(calls[0][0],'defer');assert.equal(calls[0][1].flags,64);
  assert.deepEqual(c,{guildId:guild,discordUserId:actor,operationId:op});
  assert.deepEqual(p,{token,mainRsn:'Main RSN',alternateRsns:['Alt One'],requirementsAccepted:false});
  return state;
 }});
 await h(i);assert.equal(calls[1][0],'edit');
});
test('invalid form leaves previous draft untouched',async()=>{
 let writes=0;const h=handler({saveIntake:async()=>{writes++;return state;}});
 const {i,calls}=interaction('modal','treg:v1:submit:'+token,{main_rsn:'Main RSN',alternate_rsns:'main_rsn'});
 await h(i);assert.equal(writes,0);assert.match(calls[1][1].content,/main cannot/);
});
test('additional alternates do not require main re-entry',async()=>{
 const {i,calls}=interaction('modal','treg:v1:alt_submit:'+token,{alternate_rsns:'New Alt'});
 await handler({addAlternates:async(c,p)=>{assert.deepEqual(p,{token,alternateRsns:['New Alt']});return state;}})(i);
 assert.equal(calls[0][0],'defer');
});
test('explicit requirements acceptance requires approved text and server token',async()=>{
 assert.throws(()=>renderStatus({...state,requirements:{acceptToken:token,text:'Draft text',approved:false}}),/Approved/);
 const result=renderStatus({...state,requirements:{acceptToken:token,text:'Synthetic approved requirements',approved:true}});
 assert.match(result.content,/Synthetic approved requirements/);
 const {i,calls}=interaction('button','treg:v1:accept:'+token);
 await handler({acceptRequirements:async(c,p)=>{assert.equal(p.token,token);return state;}})(i);
 assert.equal(calls[0][0],'defer');
});
test('tracking and confirmation are separate explicit actions with opaque token',async()=>{
 const actions=[];
 const h=handler({confirmAccount:async(c,p)=>{actions.push(['confirm',p]);return state;},trackUnresolved:async(c,p)=>{actions.push(['track',p]);return state;}});
 for(const kind of ['confirm','track'])await h(interaction('button','treg:v1:'+kind+':'+token).i);
 assert.deepEqual(actions,[['confirm',{token}],['track',{token,explicitlyRequested:true}]]);
});
test('scope, stale service rejection and errors remain private without raw owner data',async()=>{
 let writes=0;
 const h=handler({saveIntake:async()=>{writes++;throw Error('SECRET OTHER OWNER');}});
 const wrong=interaction('modal','treg:v1:submit:'+token,{main_rsn:'Main',alternate_rsns:''},{guildId:'999999999999999999'});
 await h(wrong.i);assert.equal(writes,0);assert.equal(wrong.calls[0][1].flags,64);
 const stale=interaction('modal','treg:v1:submit:'+token,{main_rsn:'Main',alternate_rsns:''});
 await h(stale.i);assert.equal(writes,1);assert.doesNotMatch(stale.calls[1][1].content,/SECRET OTHER OWNER/);
 assert.equal(await h(interaction('button','weeklyannounce:other').i),false);
});
test('readiness never claims actual completion or eligibility and ignores private fields',()=>{
 const result=renderStatus({...state,status:'ready',reviewerNotes:'SECRET',candidates:[{submittedRsn:'Main RSN',primary:true,status:'verified',claimOwner:'SECRET'},{submittedRsn:'Alt One',status:'review'}]});
 assert.match(result.content,/future finalization/);assert.match(result.content,/not active/);assert.doesNotMatch(result.content,/SECRET/);
});
