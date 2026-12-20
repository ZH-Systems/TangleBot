'use strict';
const { randomUUID } = require('node:crypto');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validId=v=>typeof v==='string'&&UUID.test(v);
const snowflake=v=>typeof v==='string'&&/^[0-9]{15,22}$/.test(v);
const rsn=v=>typeof v==='string'&&/^[A-Za-z0-9 _-]{1,12}$/.test(v.trim())&&/[A-Za-z0-9]/.test(v);
const exactInt=v=>typeof v==='string'&&/^-?(0|[1-9][0-9]{0,18})$/.test(v)&&BigInt(v)>=-9223372036854775808n&&BigInt(v)<=9223372036854775807n;
const reason=v=>typeof v==='string'&&v.trim().length>0&&v.trim().length<=500;
const digest=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const fail=message=>{const e=Error(message);e.code='22023';throw e;};
const denied=()=>{const e=Error('Scope denied');e.code='42501';throw e;};
function shape(value, checks) {
  if (!value || typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==Object.keys(checks).sort().join(',')) fail('Invalid action input');
  for (const [key,check] of Object.entries(checks)) if(!check(value[key])) fail('Invalid '+key);
  return value;
}
function checkActor(a) {
  if(!a||!validId(a.clanId)||!snowflake(a.guildId)||!snowflake(a.discordId)||
      typeof a.displayName!=='string'||a.displayName.trim().length<1||a.displayName.trim().length>80||
      (a.userId!==null&&!validId(a.userId))) denied();
}
function createStagedRuntime({db,wom,onAccessQueued=()=>{}}) {
  if(!db?.query||!wom?.lookup) throw Error('Explicit staging database and read-only WOM transport required');
  const query=(sql,params=[])=>db.query(sql,params);
  async function one(sql,params=[]) { return (await query(sql,params)).rows[0]??null; }
  async function call(sql,params) { return (await one(sql,params))?.value??null; }
  async function guard(a) {
    checkActor(a);
    if(await call('SELECT clan_internal.stage_rollout_guard() AS value')!==true)denied();
    if(await call('SELECT EXISTS(SELECT 1 FROM public.clans WHERE id=$1::uuid AND active AND discord_server_id=$2::text) AS value',[a.clanId,a.guildId])!==true)denied();
  }
  async function staff(a,cap) {
    if(!a.userId||await call('SELECT clan_internal.preview_clan_capability($1::uuid,$2::uuid,$3::text,$4::text) AS value',[a.clanId,a.userId,a.discordId,cap])!==true)denied();
  }
  async function member(a, required=true) {
    const r=await query('SELECT id FROM public.clan_members WHERE discord_user_id=$1::text AND status=\'active\'',[a.discordId]);
    if(r.rows.length!==1) {if(required||r.rows.length>1)denied();return null;}return r.rows[0].id;
  }
  async function campaign(a) {
    const r=await query(`SELECT v.id,v.requirements_version,d.requirements_text,d.content_digest
      FROM clan_internal.registration_versions v JOIN clan_internal.registration_requirement_documents d ON d.version_id=v.id
      WHERE v.clan_id=$1::uuid AND v.status='active'`,[a.clanId]);
    if(r.rows.length!==1)denied();return r.rows[0];
  }
  async function reg(a,m,v) {
    return one('SELECT id,status,accepted_requirements_version FROM clan_internal.member_registrations WHERE version_id=$1::uuid AND clan_member_id=$2::uuid',[v.id,m]);
  }
  async function candidate(a,id) {
    const m=await member(a),v=await campaign(a);
    const row=await one(`SELECT c.id,c.submitted_rsn,c.lookup_revision,c.status,r.id AS registration_id,r.status AS registration_status,
      (SELECT max(o.recorded_at+make_interval(secs=>least(o.retry_after_seconds,86400)::double precision)) FROM clan_internal.registration_wom_observations o
      WHERE o.candidate_id=c.id AND o.lookup_revision=c.lookup_revision AND o.provider_outcome='retryable') AS retry_at
      FROM clan_internal.registration_candidates c JOIN clan_internal.member_registrations r ON r.id=c.registration_id
      WHERE c.id=$1::uuid AND r.version_id=$2::uuid AND r.clan_member_id=$3::uuid`,[id,v.id,m]);
    if(!row||row.registration_status!=='draft')denied();return {...row,memberId:m};
  }
  async function status(a) {
    const v=await campaign(a),m=await member(a,false),r=m?await reg(a,m,v):null;
    const rows=r?(await query(`SELECT c.id,c.submitted_rsn,c.desired_primary,c.status,a.display_name AS canonical_name,
      ra.verification_state, (SELECT o.disposition FROM clan_internal.registration_wom_observations o WHERE o.candidate_id=c.id AND o.lookup_revision=c.lookup_revision ORDER BY o.recorded_at DESC,o.attempt_id DESC LIMIT 1) AS latest_observation
      FROM clan_internal.registration_candidates c LEFT JOIN public.osrs_accounts a ON a.id=c.osrs_account_id
      LEFT JOIN clan_internal.registration_accounts ra ON ra.registration_id=c.registration_id AND ra.osrs_account_id=c.osrs_account_id
      WHERE c.registration_id=$1::uuid AND c.status<>'withdrawn' ORDER BY c.desired_primary DESC,c.created_at,c.id`,[r.id])).rows:[];
    const readiness=r&&r.status==='draft'?await call('SELECT clan_internal.registration_draft_readiness($1::uuid,$2::uuid,$3::text) AS value',[r.id,m,a.discordId]):r?.status??'not_started';
    const canComplete=r?.status==='draft'&&['primary_projection_required','ready_for_future_finalization'].includes(readiness);
    const bundle=r?await one(`SELECT s.operation_id AS submission_id,d.decision,d.reason,b.registration_id IS NOT NULL AS approved,
      coalesce(x.outcome,'pending') AS membership_state FROM clan_internal.registration_bundle_submissions s
      LEFT JOIN clan_internal.registration_bundle_decisions d ON d.submission_id=s.operation_id
      LEFT JOIN clan_internal.registration_bundle_access b ON b.registration_id=s.registration_id
      LEFT JOIN LATERAL(SELECT outcome FROM clan_internal.registration_bundle_membership_results z WHERE z.registration_id=b.registration_id ORDER BY z.recorded_at DESC,z.snapshot_id DESC LIMIT 1)x ON true
      WHERE s.registration_id=$1 ORDER BY s.recorded_at DESC,s.operation_id DESC LIMIT 1`,[r.id]):null;
    const accessDelivery=r?.status==='complete'?await call(`SELECT status AS value FROM clan_internal.role_delivery_jobs
      WHERE clan_id=$1::uuid AND clan_member_id=$2::uuid AND registration_id=$3::uuid ORDER BY created_at DESC,id DESC LIMIT 1`,[a.clanId,m,r.id]):null;
    return {campaign:v,registration:r,memberId:m,candidates:rows,readiness,canComplete:canComplete&&!bundle,lookupMode:wom.fixtureOnly?'fixture':'read-only',bundle,accessDelivery};
  }
  const id=validId, text=reason, gp=exactInt;
  const acts={
    'registration.status':async(a,b)=>{shape(b,{});return status(a);},
    'registration.intake':async(a,b)=>{
      shape(b,{operationId:id,main:rsn,alternates:v=>Array.isArray(v)&&v.length<=10&&v.every(rsn)});
      const names=[b.main,...b.alternates].map(x=>x.trim().toLowerCase().replace(/[_-]/g,' '));
      if(new Set(names).size!==names.length)fail('Duplicate account');
      const before=await status(a);if(before.bundle)denied();
      const v=await campaign(a);
      const m=await call('SELECT clan_internal.stage_registration_member($1::uuid,$2::uuid,$3::text,$4::text,$5::text) AS value',[b.operationId,a.clanId,a.guildId,a.discordId,a.displayName]);
      await call('SELECT clan_internal.save_questionnaire_intake($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::text[],$7::text) AS value',[b.operationId,v.id,m,a.discordId,b.main.trim(),b.alternates.map(x=>x.trim()),v.requirements_version]);
      await call('SELECT clan_internal.stage_queue_role_delivery($1::uuid,$2::uuid,$3::uuid) AS value',[b.operationId,a.clanId,m]);
      return status(a);
    },
    'registration.submitBundle':async(a,b)=>{
      shape(b,{operationId:id,main:rsn,alternates:v=>Array.isArray(v)&&v.length<=10&&v.every(rsn),contentDigest:digest,attested:v=>v===true});
      const names=[b.main,...b.alternates].map(x=>x.trim().toLowerCase().replace(/[_-]/g,' '));
      if(new Set(names).size!==names.length)fail('Duplicate account');
      const v=await campaign(a);if(v.content_digest!==b.contentDigest)denied();
      const m=await call('SELECT clan_internal.stage_registration_member($1::uuid,$2::uuid,$3::text,$4::text,$5::text) AS value',[b.operationId,a.clanId,a.guildId,a.discordId,a.displayName]);
      await call('SELECT clan_internal.stage_submit_registration_bundle($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::text[],$7::text,$8::boolean) AS value',[b.operationId,a.clanId,m,a.discordId,b.main.trim(),b.alternates.map(x=>x.trim()),b.contentDigest,true]);
      await call('SELECT clan_internal.stage_queue_role_delivery($1::uuid,$2::uuid,$3::uuid) AS value',[b.operationId,a.clanId,m]);
      return status(a);
    },
    'staff.bundleQueue':async(a,b)=>{
      shape(b,{});await staff(a,'registration.claims.verify');
      return (await query(`SELECT s.operation_id AS submission_id,s.registration_id,m.display_name,m.discord_user_id,s.recorded_at,
      jsonb_agg(jsonb_build_object('id',c.id,'rsn',c.submitted_rsn,'primary',c.desired_primary,'status',c.status,
       'outcome',o.provider_outcome,'womId',o.wom_player_id::text,'observedAt',o.observed_at) ORDER BY c.desired_primary DESC,c.id) AS accounts
      FROM clan_internal.registration_bundle_submissions s JOIN clan_internal.member_registrations r ON r.id=s.registration_id
      JOIN clan_internal.registration_versions v ON v.id=r.version_id JOIN public.clan_members m ON m.id=r.clan_member_id
      JOIN clan_internal.registration_candidates c ON c.registration_id=r.id AND c.status<>'withdrawn'
      LEFT JOIN LATERAL(SELECT * FROM clan_internal.registration_wom_observations x WHERE x.candidate_id=c.id AND (c.status<>'pending' OR x.lookup_revision=c.lookup_revision) ORDER BY x.recorded_at DESC,x.attempt_id DESC LIMIT 1)o ON true
      WHERE v.clan_id=$1 AND v.status='active' AND r.status='draft'
      AND NOT EXISTS(SELECT 1 FROM clan_internal.registration_bundle_decisions d WHERE d.submission_id=s.operation_id)
      AND NOT EXISTS(SELECT 1 FROM clan_internal.registration_bundle_submissions n WHERE n.registration_id=s.registration_id AND (n.recorded_at,n.operation_id)>(s.recorded_at,s.operation_id))
      GROUP BY s.operation_id,s.registration_id,m.display_name,m.discord_user_id,s.recorded_at ORDER BY s.recorded_at LIMIT 100`,[a.clanId])).rows;
    },
    'staff.bundleMembershipReview':async(a,b)=>{
      shape(b,{});await staff(a,'registration.claims.verify');
      return (await query(`SELECT m.display_name,m.discord_user_id,b.registration_id,x.recorded_at
       FROM clan_internal.registration_bundle_access b JOIN public.clan_members m ON m.id=b.clan_member_id
       JOIN clan_internal.member_registrations r ON r.id=b.registration_id JOIN clan_internal.registration_versions v ON v.id=r.version_id AND v.status='active'
       JOIN LATERAL(SELECT outcome,recorded_at FROM clan_internal.registration_bundle_membership_results y WHERE y.registration_id=b.registration_id ORDER BY y.recorded_at DESC,y.snapshot_id DESC LIMIT 1)x ON true
       WHERE b.clan_id=$1 AND m.status='active' AND x.outcome='membership_review' ORDER BY x.recorded_at DESC LIMIT 100`,[a.clanId])).rows;
    },
    'staff.bundleReview':async(a,b)=>{
      shape(b,{operationId:id,submissionId:id,decision:v=>['approved','corrections','rejected'].includes(v),reason:text});await staff(a,'registration.claims.verify');
      if(b.decision==='approved'){
       const pending=await one(`SELECT s.registration_id FROM clan_internal.registration_bundle_submissions s JOIN clan_internal.member_registrations r ON r.id=s.registration_id
       JOIN clan_internal.registration_versions v ON v.id=r.version_id WHERE s.operation_id=$1 AND v.clan_id=$2 AND v.status='active' AND r.status='draft'
       AND NOT EXISTS(SELECT 1 FROM clan_internal.registration_bundle_decisions d WHERE d.submission_id=s.operation_id)`,[b.submissionId,a.clanId]);
       if(pending){
        const candidates=(await query(`SELECT c.id,c.submitted_rsn,c.status,o.observed_at,o.provider_outcome FROM clan_internal.registration_candidates c
        LEFT JOIN LATERAL(SELECT * FROM clan_internal.registration_wom_observations x WHERE x.candidate_id=c.id AND (c.status<>'pending' OR x.lookup_revision=c.lookup_revision) ORDER BY x.recorded_at DESC,x.attempt_id DESC LIMIT 1)o ON true
        WHERE c.registration_id=$1 AND c.status<>'withdrawn'`,[pending.registration_id])).rows;
        for(const c of candidates){
         if(!['review','resolved'].includes(c.status)||c.provider_outcome!=='observed')fail('All accounts must resolve before approval');
         if(Date.parse(c.observed_at)>Date.now()-10*60*1000)continue;
         const r=await wom.lookup(c.submitted_rsn);
         if(r.status!=='observed'||!exactInt(r.womId)||!rsn(r.displayName))fail('WOM identity refresh unavailable; retry later');
         if(await call('SELECT clan_internal.stage_refresh_bundle_identity($1,$2,$3,$4,$5,$6,$7,$8) AS value',[randomUUID(),a.clanId,a.userId,a.discordId,b.submissionId,c.id,r.womId,r.displayName])!==true)fail('WOM identity changed; separate review required');
        }
       }
      }
      return call('SELECT clan_internal.stage_review_registration_bundle($1,$2,$3,$4,$5,$6,$7) AS value',[b.operationId,a.clanId,a.userId,a.discordId,b.submissionId,b.decision,b.reason]);
    },
    'registration.lookup':async(a,b)=>{
      shape(b,{candidateId:id});
      const c=await candidate(a,b.candidateId);
      if(c.status!=='pending')return {state:'not_pending'};
      if(c.retry_at&&Date.parse(c.retry_at)>Date.now())return {state:'retry_wait'};
      const r=await wom.lookup(c.submitted_rsn);
      if(!r||!['observed','not_found','retryable','review'].includes(r.status))fail('Invalid WOM result');
      const observed=r.status==='observed';
      if(observed&&(!rsn(r.displayName)||!exactInt(r.womId)||BigInt(r.womId)<=0n))fail('Invalid WOM observation');
      return {state:await call('SELECT clan_internal.record_registration_wom_observation($1::uuid,$2::uuid,$3::uuid,$4::text,$5::bigint,$6::text,clock_timestamp(),$7::bigint) AS value',
        [randomUUID(),c.id,c.lookup_revision,r.status,observed?r.womId:null,observed?r.displayName:null,r.status==='retryable'?Math.max(1,Math.min(86400,Number(r.retryAfterSeconds)||60)):null])};
    },
    'registration.confirm':async(a,b)=>{
      shape(b,{operationId:id,candidateId:id,name:rsn});const c=await candidate(a,b.candidateId);
      if(await call('SELECT EXISTS(SELECT 1 FROM clan_internal.registration_bundle_submissions WHERE registration_id=$1) AS value',[c.registration_id])===true)denied();
      return call('SELECT clan_internal.confirm_registration_candidate($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text) AS value',[b.operationId,c.id,c.memberId,a.discordId,b.name.trim()]);
    },
    'registration.accept':async(a,b)=>{
      shape(b,{operationId:id,contentDigest:digest,accepted:v=>v===true});const m=await member(a),v=await campaign(a),r=await reg(a,m,v);
      if(!r||v.content_digest!==b.contentDigest)denied();
      return call('SELECT clan_internal.accept_questionnaire_requirements($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::text,$7::boolean) AS value',[b.operationId,r.id,m,a.discordId,v.requirements_version,b.contentDigest,true]);
    },
    'registration.complete':async(a,b)=>{
      shape(b,{operationId:id});const m=await member(a),v=await campaign(a),r=await reg(a,m,v);if(!r)denied();
      if(await call('SELECT EXISTS(SELECT 1 FROM clan_internal.registration_bundle_submissions WHERE registration_id=$1) AS value',[r.id])===true)denied();
      const state=await call('SELECT clan_internal.stage_complete_registration($1::uuid,$2::uuid,$3::uuid,$4::text) AS value',[b.operationId,r.id,m,a.discordId]);
      const roleJob=await call('SELECT clan_internal.stage_queue_role_delivery($1::uuid,$2::uuid,$3::uuid) AS value',[b.operationId,a.clanId,m]);
      return {state,roleJob};
    },
    'nickname.options':async(a,b)=>{shape(b,{});const m=await member(a);const options=(await query('SELECT * FROM clan_internal.stage_nickname_options($1::uuid,$2::uuid,$3::text)',[a.clanId,m,a.discordId])).rows;const version=await call('SELECT coalesce((SELECT version FROM clan_internal.nickname_preferences WHERE clan_id=$1::uuid AND clan_member_id=$2::uuid),0) AS value',[a.clanId,m]);return {options,version};},
    'nickname.select':async(a,b)=>{shape(b,{operationId:id,accountId:id,expected:v=>Number.isSafeInteger(v)&&v>=0});return call('SELECT clan_internal.stage_select_nickname($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::integer) AS value',[b.operationId,a.clanId,await member(a),a.discordId,b.accountId,b.expected]);},
    'staff.reviewQueue':async(a,b)=>{
      shape(b,{});await staff(a,'registration.claims.verify');
      const pending=await query(`SELECT c.id AS candidate_id,r.clan_member_id,c.submitted_rsn,o.attempt_id AS source_attempt_id,o.provider_name,o.wom_player_id::text
       FROM clan_internal.registration_candidates c JOIN clan_internal.member_registrations r ON r.id=c.registration_id JOIN clan_internal.registration_versions v ON v.id=r.version_id
       JOIN LATERAL (SELECT * FROM clan_internal.registration_wom_observations x WHERE x.candidate_id=c.id AND (c.status<>'pending' OR x.lookup_revision=c.lookup_revision) ORDER BY x.recorded_at DESC,x.attempt_id DESC LIMIT 1) o ON true
       WHERE v.clan_id=$1::uuid AND v.status='active' AND r.status='draft' AND NOT EXISTS(SELECT 1 FROM clan_internal.registration_bundle_submissions s WHERE s.registration_id=r.id) AND c.status='review' AND o.provider_outcome='observed' LIMIT 100`,[a.clanId]);
      const reviews=await query(`SELECT q.id AS review_id,c.id AS candidate_id,r.clan_member_id,c.submitted_rsn,q.reason_code,ac.id AS claim_id,ac.updated_at::text AS claim_updated_at
       FROM clan_internal.registration_reviews q JOIN clan_internal.member_registrations r ON r.id=q.registration_id JOIN clan_internal.registration_versions v ON v.id=r.version_id
       JOIN clan_internal.registration_candidates c ON c.registration_id=r.id AND c.osrs_account_id=q.osrs_account_id AND c.status='resolved'
       LEFT JOIN public.account_claims ac ON ac.osrs_account_id=q.osrs_account_id AND ac.clan_member_id=r.clan_member_id AND ac.status::text='verified'
       WHERE v.clan_id=$1::uuid AND v.status='active' AND q.state='open' AND NOT EXISTS(SELECT 1 FROM clan_internal.registration_bundle_submissions s WHERE s.registration_id=r.id) LIMIT 100`,[a.clanId]);
      return {pending:pending.rows,reviews:reviews.rows};
    },
    'staff.provision':async(a,b)=>{shape(b,{operationId:id,candidateId:id,sourceAttemptId:id,reason:text});await staff(a,'registration.claims.verify');return call('SELECT clan_internal.stage_provision_observed_account($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::uuid,$7::text) AS value',[b.operationId,a.clanId,a.userId,a.discordId,b.candidateId,b.sourceAttemptId,b.reason]);},
    'staff.issueClaim':async(a,b)=>{shape(b,{operationId:id,reviewId:id,candidateId:id,reason:text});await staff(a,'registration.claims.verify');return call('SELECT clan_internal.stage_issue_first_claim($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::uuid,$7::text) AS value',[b.operationId,a.clanId,a.userId,a.discordId,b.reviewId,b.candidateId,b.reason]);},
    'staff.verifyClaim':async(a,b)=>{shape(b,{operationId:id,reviewId:id,claimId:id,updatedAt:v=>typeof v==='string'&&Number.isFinite(Date.parse(v)),reason:text});await staff(a,'registration.claims.verify');return call('SELECT clan_internal.preview_verify_existing_claim($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::uuid,$7::timestamptz,$8::text) AS value',[b.operationId,a.clanId,a.userId,a.discordId,b.reviewId,b.claimId,b.updatedAt,b.reason]);},
    'donation.preview':async(a,b)=>{shape(b,{memberId:id,delta:gp});await staff(a,'donations.manage');return call('SELECT clan_internal.stage_donation_preview($1::uuid,$2::uuid,$3::text,$4::uuid,$5::bigint) AS value',[a.clanId,a.userId,a.discordId,b.memberId,b.delta]);},
    'donation.confirm':async(a,b)=>{shape(b,{operationId:id,memberId:id,delta:gp,reason:text,expectedTotal:gp,expectedLast:gp,corrects:v=>v===null||gp(v)});await staff(a,'donations.manage');return call('SELECT clan_internal.stage_confirm_donation($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::bigint,$7::text,$8::bigint,$9::bigint,$10::bigint) AS value',[b.operationId,a.clanId,a.userId,a.discordId,b.memberId,b.delta,b.reason,b.expectedTotal,b.expectedLast,b.corrects]);},
    'pet.change':async(a,b)=>{shape(b,{operationId:id,memberId:id,accountId:id,petId:id,action:v=>['add','remove'].includes(v),expectedRevision:gp,reason:text});await staff(a,'pets.manage');return call('SELECT clan_internal.stage_pet_collection_change($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::uuid,$7::uuid,$8::text,\'manual\',NULL,NULL,NULL,$9::bigint,$10::text) AS value',[b.operationId,a.clanId,a.userId,a.discordId,b.memberId,b.accountId,b.petId,b.action,b.expectedRevision,b.reason]);},
    'gim.create':async(a,b)=>{shape(b,{groupId:id,name:v=>typeof v==='string'&&v.trim().length>=1&&v.trim().length<=80});await staff(a,'gim.manage');return call('SELECT clan_internal.stage_create_gim_group($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text) AS value',[b.groupId,a.clanId,a.userId,a.discordId,b.name]);},
    'gim.assign':async(a,b)=>{shape(b,{operationId:id,memberId:id,accountId:id,groupId:v=>v===null||id(v),expectedRevision:gp,reason:text});await staff(a,'gim.manage');return call('SELECT clan_internal.stage_assign_gim($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::text) AS value',[b.operationId,a.clanId,a.userId,a.discordId,b.memberId,b.accountId,b.groupId,b.expectedRevision,b.reason]);},
    'rank.change':async(a,b)=>{shape(b,{operationId:id,memberId:id,action:v=>['rank','suspend','restore'].includes(v),rank:v=>v===null||typeof v==='string'&&/^[a-z0-9_]{1,40}$/.test(v),expectedRevision:gp,reason:text});await staff(a,b.action==='rank'?'members.ranks':'members.inactivity');return call('SELECT clan_internal.stage_member_rank_change($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::text,$7::text,$8::bigint,$9::text) AS value',[b.operationId,a.clanId,a.userId,a.discordId,b.memberId,b.action,b.rank,b.expectedRevision,b.reason]);},
    'security.open':async(a,b)=>{shape(b,{caseId:id,kind:v=>['honeypot','permission','identity','delivery','other'].includes(v),reference:v=>typeof v==='string'&&v.trim().length>0&&v.length<=200});await staff(a,'security.manage');return call('SELECT clan_internal.stage_open_security_case($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::text) AS value',[b.caseId,a.clanId,a.userId,a.discordId,b.kind,b.reference]);},
    'security.review':async(a,b)=>{shape(b,{operationId:id,caseId:id,expectedRevision:gp,decision:v=>['investigating','dismissed','escalated','resolved','reopened'].includes(v),reason:text});await staff(a,'security.manage');if(await call('SELECT EXISTS(SELECT 1 FROM clan_internal.security_case_drafts WHERE id=$1::uuid AND clan_id=$2::uuid) AS value',[b.caseId,a.clanId])!==true)denied();return call('SELECT clan_internal.stage_review_security_case($1::uuid,$2::uuid,$3::uuid,$4::text,$5::bigint,$6::text,$7::text) AS value',[b.operationId,b.caseId,a.userId,a.discordId,b.expectedRevision,b.decision,b.reason]);},
    'board.refresh':async(a,b)=>{shape(b,{jobId:id,kind:v=>['donations','pets','competition','activity','gim'].includes(v),channelId:snowflake});await staff(a,'leaderboards.manage');return call('SELECT clan_internal.stage_queue_board_refresh($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::text) AS value',[b.jobId,a.clanId,a.userId,a.discordId,b.kind,b.channelId]);},
    'competition.plan':async(a,b)=>{shape(b,{planId:id,womId:gp,endsAt:v=>typeof v==='string'&&Number.isFinite(Date.parse(v)),players:v=>Array.isArray(v)&&v.length<=10000&&v.every(gp)});await staff(a,'competitions.manage');return call('SELECT clan_internal.stage_competition_plan($1::uuid,$2::uuid,$3::uuid,$4::text,$5::bigint,$6::timestamptz,$7::bigint[]) AS value',[b.planId,a.clanId,a.userId,a.discordId,b.womId,b.endsAt,b.players]);},
    'competition.announce':async(a,b)=>{shape(b,{announcementId:id,planId:id,channelId:snowflake});await staff(a,'announcements.manage');if(await call('SELECT EXISTS(SELECT 1 FROM clan_internal.competition_final_plans WHERE id=$1::uuid AND clan_id=$2::uuid) AS value',[b.planId,a.clanId])!==true)denied();return call('SELECT clan_internal.stage_competition_announcement($1::uuid,$2::uuid,$3::uuid,$4::text) AS value',[b.announcementId,b.planId,a.userId,a.discordId,b.channelId]);},
  };
  return {
    async invoke(actor,action,input){await guard(actor);if(typeof action!=='string'||!Object.hasOwn(acts,action))fail('Unknown action');const result=await acts[action](actor,input);
      if(['registration.intake','registration.submitBundle','registration.complete','nickname.select'].includes(action)||(action==='staff.bundleReview'&&input.decision==='approved')){
       try{onAccessQueued({allNicknames:action==='nickname.select'});}catch{/* Durable queue will be polled even if a wakeup fails. */}
      }
      return result;},
  };
}
module.exports={createStagedRuntime,checkActor};
