const crypto=require('node:crypto');
const cloudbase=require('@cloudbase/node-sdk');
const {error,hash,executionMode,validateAuthorization,validateExecution,validateProviderClaim,validateProviderTransition,controlledResult,controlPolicy,validateFeedback,AUTHORIZATION_TTL_MS}=require('./core.js');

const app=cloudbase.init({env:cloudbase.SYMBOL_CURRENT_ENV});
const db=app.database(),auth=app.auth();
const COLLECTIONS={authorizations:'ai_authorizations',attempts:'ai_attempts'};
const AUTH_TTL_MS=AUTHORIZATION_TTL_MS;
const HOUR_MS=60*60*1000,DAY_MS=24*HOUR_MS,FEEDBACK_LEASE_MS=5*60*1000;
const CLEANUP_BATCH=8;
const RECEIPT_CLEANUP_INTERVAL_MS=5*60*1000,RECEIPT_CLEANUP_BUDGET_MS=2000,RECEIPT_DB_TIMEOUT_MS=250;
let receiptCleanupNotBefore=0;

function caller(){const info=auth.getUserInfo();if(typeof info?.uid!=='string'||!info.uid)error('AUTH_REQUIRED');return{uid_hash:hash(`dramago-gate-d:${info.uid}`),anonymous:info.isAnonymous!==false};}
function allowlist(){return new Set(String(process.env.PREVIEW_ALLOWED_UID_HASHES||'').split(',').map(value=>value.trim().toLowerCase()).filter(value=>/^[a-f0-9]{64}$/.test(value)));}
function publicByokAllowed(identity){return process.env.DRAMAGO_PUBLIC_BYOK_ENABLED==='approved'&&identity.anonymous===false;}
function assertCustomAllowed(identity){if(!publicByokAllowed(identity)||process.env.DRAMAGO_PUBLIC_CUSTOM_BYOK_ENABLED!=='approved')error('CUSTOM_PROVIDER_DISABLED');}
function accessAllowed(identity){return allowlist().has(identity.uid_hash)||publicByokAllowed(identity);}
function safeId(prefix){return`${prefix}_${crypto.randomBytes(18).toString('base64url')}`;}
function readData(result){const raw=Array.isArray(result?.data)?result.data[0]:result?.data;if(raw?.data&&typeof raw.data==='object')return{_id:raw._id,...raw.data};return raw||null;}
function publicError(exception){return{ok:false,error:/^[A-Z][A-Z0-9_]{1,80}$/.test(exception?.code||exception?.message||'')?(exception.code||exception.message):'REQUEST_FAILED'};}
function assertAllowed(identity,mode='preview_mock'){
  if(mode==='byok'){if(!publicByokAllowed(identity))error('PREVIEW_ACCESS_DENIED');}
  else if(!allowlist().has(identity.uid_hash))error('PREVIEW_ACCESS_DENIED');
}
function attemptId(identity,requestId){return`gated_attempt_${hash(`${identity.uid_hash}:${requestId}`).slice(0,40)}`;}
function authorizationRecord(row){return row&&(row.type===undefined||row.type==='authorization')&&Array.isArray(row.allowed_targets);}
function quotaState(row,type,now,windowMs){
  if(row&&(row.type!==type||!Number.isSafeInteger(row.count)||row.count<0||!Number.isSafeInteger(row.window_start)))error('CONTROL_STATE_INVALID');
  const window_start=Math.floor(now/windowMs)*windowMs;
  return{type,window_start,count:row?.window_start===window_start?row.count:0,updated_at:now};
}
function activeLeases(row){
  const active=row?.active||[];
  if(!Array.isArray(active)||active.some(value=>!value||!/^gated_auth_[A-Za-z0-9_-]{8,100}$/.test(value.id)||!Number.isSafeInteger(value.expires_at)))error('CONTROL_STATE_INVALID');
  return active;
}
function feedbackId(identity,requestId){return`gated_feedback_${hash(`${identity.uid_hash}:${requestId}`).slice(0,40)}`;}
function feedbackResponse(row,can_send=false){return{ok:true,reference_id:row.reference_id,status:row.status,can_send};}
function fieldsOf(row){const {_id,...fields}=row;return fields;}
function expiredReceipt(row,id,now){
  const retention=row?.type==='authorization_request'?2*DAY_MS:row?.type==='feedback'?30*DAY_MS:null;
  const expected=row?.type==='authorization_request'?/^gated_auth_request_[a-f0-9]{40}$/:/^gated_feedback_[a-f0-9]{40}$/;
  return retention!==null&&expected.test(id)&&/^[a-f0-9]{64}$/.test(row.owner_hash||'')
    &&Number.isSafeInteger(row.created_at)&&Number.isSafeInteger(row.expires_at)&&row.expires_at<=now
    &&Number.isSafeInteger(row.purge_after)&&row.purge_after<=now&&row.purge_after>=row.created_at+retention;
}
function cleanupData(result){if(result?.code)throw new Error('RECEIPT_CLEANUP_FAILED');return readData(result);}
async function maybeCleanupReceipts(){
  const now=Date.now();if(now<receiptCleanupNotBefore)return;
  receiptCleanupNotBefore=now+RECEIPT_CLEANUP_INTERVAL_MS;
  try{
    // A separate SDK DB config bounds transaction init/commit as well as document/query I/O.
    const maintenance=app.database({timeout:RECEIPT_DB_TIMEOUT_MS});
    if(typeof maintenance.command?.lte!=='function')return;
    const deadline=now+RECEIPT_CLEANUP_BUDGET_MS;
    const timely=()=>{if(Date.now()>=deadline)throw new Error('RECEIPT_CLEANUP_BUDGET');};
    const collection=transaction=>transaction.collection(COLLECTIONS.authorizations).options({timeout:RECEIPT_DB_TIMEOUT_MS});
    const leaseId='gated_receipt_cleanup_lease_v1';
    const leaseResult=await maintenance.runTransaction(async transaction=>{
      timely();const records=collection(transaction),lease=cleanupData(await records.doc(leaseId).get());timely();
      if(lease&&(lease.type!=='receipt_cleanup_lease'||!Number.isSafeInteger(lease.next_at)||lease.next_at>now))return false;
      cleanupData(await records.doc(leaseId).set({type:'receipt_cleanup_lease',next_at:now+RECEIPT_CLEANUP_INTERVAL_MS,updated_at:now}));return true;
    },0);
    if((leaseResult?.result??leaseResult)!==true)return;
    timely();
    // One numeric field and its ascending index; never fetch an unbounded collection.
    const result=await maintenance.collection(COLLECTIONS.authorizations)
      .where({purge_after:maintenance.command.lte(now)}).options({timeout:RECEIPT_DB_TIMEOUT_MS})
      .orderBy('purge_after','asc').limit(CLEANUP_BATCH).get();
    if(result?.code)throw new Error('RECEIPT_CLEANUP_FAILED');
    timely();
    const candidates=[...new Set((Array.isArray(result?.data)?result.data:[]).slice(0,CLEANUP_BATCH)
      .map(row=>row?._id).filter(id=>typeof id==='string'&&/^gated_(auth_request|feedback)_[a-f0-9]{40}$/.test(id)))];
    if(!candidates.length)return;
    await maintenance.runTransaction(async transaction=>{
      const records=collection(transaction),deletions=[];
      // Re-read every candidate in the transaction; query results are only hints.
      for(const id of candidates){timely();const row=cleanupData(await records.doc(id).get());if(expiredReceipt(row,id,now))deletions.push(id);}
      for(const id of deletions){timely();cleanupData(await records.doc(id).remove());}
      timely();
    },0);
  }catch{/* Retention maintenance cannot fail a business reservation or reopen a receipt. */}
}
async function completionUpdates(records,authorization,id,role,identity,now){
  if(authorization?.type!=='authorization'||authorization.status!=='active'
    ||(role!=='validator'&&authorization.used_calls<authorization.max_calls))return[];
  if(authorization.owner_hash!==identity.uid_hash)error('AUTHORIZATION_SCOPE_INVALID');
  const globalId='gated_quota_auth_global_v1',ownerId=`gated_quota_auth_owner_${identity.uid_hash}`;
  const global=readData(await records.doc(globalId).get()),owner=readData(await records.doc(ownerId).get());
  if(global?.type!=='authorization_quota'||owner?.type!=='authorization_quota')error('CONTROL_STATE_INVALID');
  return[
    [id,{...fieldsOf(authorization),status:'completed',completed_at:now}],
    [globalId,{...fieldsOf(global),active:activeLeases(global).filter(value=>value.id!==id),
      cleanup_pending:[...new Set([...(global.cleanup_pending||[]),id])],updated_at:now}],
    [ownerId,{...fieldsOf(owner),active:activeLeases(owner).filter(value=>value.id!==id),updated_at:now}]
  ];
}

async function authorize(event,identity){
  assertAllowed(identity,executionMode(event.execution_mode));const input=validateAuthorization(event),policy=controlPolicy(process.env);
  if(input.has_custom)assertCustomAllowed(identity);
  await maybeCleanupReceipts();
  const authorizationId=safeId('gated_auth'),now=Date.now();
  const stage_limits=Object.fromEntries(input.stages.map(stage=>[stage,1]));
  const response={ok:true,authorization_id:authorizationId,authorized_stages:input.stages,max_calls:input.stages.length,expires_at:now+AUTH_TTL_MS,execution_mode:input.execution_mode,preview_mock:input.execution_mode!=='byok'};
  const requestHash=hash(JSON.stringify({stages:[...input.stages].sort(),targets:[...input.targets].sort(),scenario:input.scenario,mode:input.execution_mode}));
  const receiptId=input.request_id?`gated_auth_request_${hash(`${identity.uid_hash}:${input.request_id}`).slice(0,40)}`:null;
  const transactionResult=await db.runTransaction(async transaction=>{
    const records=transaction.collection(COLLECTIONS.authorizations);
    if(receiptId){
      const receipt=readData(await records.doc(receiptId).get());
      if(receipt){
        if(receipt.type!=='authorization_request'||receipt.owner_hash!==identity.uid_hash)error('CONTROL_STATE_INVALID');
        if(receipt.request_hash!==requestHash)error('AUTHORIZATION_IDEMPOTENCY_CONFLICT');
        if(receipt.expires_at<=now)error('AUTHORIZATION_EXPIRED');
        return{...receipt.response,idempotent:true};
      }
    }
    const globalId='gated_quota_auth_global_v1',ownerId=`gated_quota_auth_owner_${identity.uid_hash}`;
    const globalRow=readData(await records.doc(globalId).get()),ownerRow=readData(await records.doc(ownerId).get());
    const global=quotaState(globalRow,'authorization_quota',now,HOUR_MS),owner=quotaState(ownerRow,'authorization_quota',now,HOUR_MS);
    if(owner.count>=policy.account_hourly||global.count>=policy.global_hourly)error('AUTHORIZATION_RATE_LIMITED');
    const oldGlobal=activeLeases(globalRow),globalActive=oldGlobal.filter(value=>value.expires_at>now),ownerActive=activeLeases(ownerRow).filter(value=>value.expires_at>now);
    if(ownerActive.length>=policy.account_active)error('AUTHORIZATION_ACTIVE_LIMIT');
    if(globalActive.length>=policy.global_active)error('AUTHORIZATION_GLOBAL_LIMIT');
    const pending=globalRow?.cleanup_pending||[];
    if(!Array.isArray(pending)||pending.some(id=>!/^gated_auth_[A-Za-z0-9_-]{8,100}$/.test(id)))error('CONTROL_STATE_INVALID');
    const cleanup=[...new Set([...pending,...oldGlobal.filter(value=>value.expires_at<=now).map(value=>value.id)])];
    const toRemove=[];
    // Bounded opportunistic physical cleanup; expiry checks never depend on cleanup timing.
    for(const id of cleanup.slice(0,CLEANUP_BATCH)){
      const expired=readData(await records.doc(id).get());
      if(expired&&!authorizationRecord(expired))error('CONTROL_STATE_INVALID');
      if(expired&&(expired.expires_at<=now||expired.status==='completed'))toRemove.push(id);
    }
    await records.doc(authorizationId).set({
      type:'authorization',owner_hash:identity.uid_hash,status:'active',allowed_targets:input.targets,stage_limits,stage_used:{},scenario:input.scenario,
      max_calls:input.stages.length,used_calls:0,execution_mode:input.execution_mode,test_only:input.execution_mode!=='byok',created_at:now,expires_at:response.expires_at
    });
    const lease={id:authorizationId,expires_at:response.expires_at};
    await records.doc(globalId).set({...global,count:global.count+1,active:[...globalActive,lease],cleanup_pending:cleanup.slice(CLEANUP_BATCH)});
    await records.doc(ownerId).set({...owner,owner_hash:identity.uid_hash,count:owner.count+1,active:[...ownerActive,lease]});
    if(receiptId)await records.doc(receiptId).set({type:'authorization_request',owner_hash:identity.uid_hash,request_hash:requestHash,response,created_at:now,expires_at:response.expires_at,purge_after:now+2*DAY_MS});
    for(const id of toRemove)await records.doc(id).remove();
    return response;
  });
  return transactionResult?.result||transactionResult;
}

async function feedbackReserve(event,identity){
  if(identity.anonymous)error('AUTH_REQUIRED');
  const input=validateFeedback(event),policy=controlPolicy(process.env);
  await maybeCleanupReceipts();
  const id=feedbackId(identity,input.request_id),now=Date.now();
  const referenceId=`FB-${crypto.randomBytes(9).toString('hex').toUpperCase()}`;
  const transactionResult=await db.runTransaction(async transaction=>{
    const records=transaction.collection(COLLECTIONS.authorizations),existing=readData(await records.doc(id).get());
    if(existing){
      if(existing.type!=='feedback'||existing.owner_hash!==identity.uid_hash)error('CONTROL_STATE_INVALID');
      if(existing.message_hash!==input.message_hash)error('FEEDBACK_IDEMPOTENCY_CONFLICT');
      if(existing.status==='reserved'&&existing.expires_at<=now){
        const {_id,...fields}=existing;await records.doc(id).set({...fields,status:'unknown',finished_at:now});existing.status='unknown';
      }
      return feedbackResponse(existing);
    }
    const ownerId=`gated_quota_feedback_owner_${identity.uid_hash}`,globalId='gated_quota_feedback_global_v1';
    const owner=quotaState(readData(await records.doc(ownerId).get()),'feedback_quota',now,DAY_MS);
    const global=quotaState(readData(await records.doc(globalId).get()),'feedback_quota',now,DAY_MS);
    if(owner.count>=policy.feedback_account_daily||global.count>=policy.feedback_global_daily)error('FEEDBACK_RATE_LIMITED');
    const record={type:'feedback',owner_hash:identity.uid_hash,request_id_hash:hash(input.request_id),message_hash:input.message_hash,
      reference_id:referenceId,status:'reserved',created_at:now,expires_at:now+FEEDBACK_LEASE_MS,purge_after:now+30*DAY_MS};
    await records.doc(id).set(record);
    await records.doc(ownerId).set({...owner,owner_hash:identity.uid_hash,count:owner.count+1});
    await records.doc(globalId).set({...global,count:global.count+1});
    return feedbackResponse(record,true);
  });
  return transactionResult?.result||transactionResult;
}
async function feedbackFinish(event,identity){
  if(identity.anonymous)error('AUTH_REQUIRED');
  const input=validateFeedback(event,{finish:true}),id=feedbackId(identity,input.request_id),now=Date.now();
  const transactionResult=await db.runTransaction(async transaction=>{
    const records=transaction.collection(COLLECTIONS.authorizations),record=readData(await records.doc(id).get());
    if(!record||record.type!=='feedback'||record.owner_hash!==identity.uid_hash)error('FEEDBACK_NOT_FOUND');
    if(record.status!=='reserved'){
      if(record.status!==input.status)error('FEEDBACK_STATE_INVALID');
      return{ok:true,reference_id:record.reference_id,status:record.status,idempotent:true};
    }
    const {_id,...fields}=record;
    await records.doc(id).set({...fields,status:input.status,finished_at:now});
    return{ok:true,reference_id:record.reference_id,status:input.status,idempotent:false};
  });
  return transactionResult?.result||transactionResult;
}

async function execute(event,identity){
  assertAllowed(identity);const input=validateExecution(event),documentId=attemptId(identity,input.request_id),now=Date.now();
  const transactionResult=await db.runTransaction(async transaction=>{
    const authResult=await transaction.collection(COLLECTIONS.authorizations).doc(input.authorization_id).get(),authorization=readData(authResult);
    if(!authorizationRecord(authorization)||authorization.owner_hash!==identity.uid_hash||authorization.status!=='active'||Number(authorization.expires_at)<=now)error('AUTHORIZATION_SCOPE_INVALID');
    if(executionMode(authorization.execution_mode)!=='preview_mock')error('AUTHORIZATION_SCOPE_INVALID');
    if(!Array.isArray(authorization.allowed_targets)||!authorization.allowed_targets.includes(input.target))error('AUTHORIZATION_SCOPE_INVALID');
    const existing=readData(await transaction.collection(COLLECTIONS.attempts).doc(documentId).get());
    if(existing)return{acquired:false,status:existing.status,error_code:existing.error_code||null};
    const used={...(authorization.stage_used||{})},limits=authorization.stage_limits||{};
    if(Number(used[input.role]||0)>=Number(limits[input.role]||0)||Number(authorization.used_calls||0)>=Number(authorization.max_calls||0))error('AUTHORIZATION_SCOPE_INVALID');
    used[input.role]=Number(used[input.role]||0)+1;
    const updated={...fieldsOf(authorization),stage_used:used,used_calls:Number(authorization.used_calls||0)+1,updated_at:now};
    const completion=await completionUpdates(transaction.collection(COLLECTIONS.authorizations),updated,input.authorization_id,input.role,identity,now);
    await transaction.collection(COLLECTIONS.authorizations).doc(input.authorization_id).set(updated);
    for(const [id,value]of completion)await transaction.collection(COLLECTIONS.authorizations).doc(id).set(value);
    await transaction.collection(COLLECTIONS.attempts).doc(documentId).set({owner_hash:identity.uid_hash,request_id_hash:hash(input.request_id),authorization_id:input.authorization_id,role:input.role,provider:event.provider,model:event.model,status:'succeeded',error_code:null,test_only:true,prepared_at:now,sent_at:now,finished_at:now});
    return{acquired:true,scenario:authorization.scenario||''};
  });
  const claimed=transactionResult?.result||transactionResult;if(!claimed.acquired)error('DUPLICATE_REQUEST');
  const payload=controlledResult(input,claimed.scenario);
  return{ok:true,content:typeof payload==='string'?payload:JSON.stringify(payload),model:event.model,usage:null,controlled:false,preview_mock:true};
}

async function providerClaim(event,identity){
  assertAllowed(identity,executionMode(event.execution_mode));const input=validateProviderClaim(event),documentId=attemptId(identity,input.request_id),now=Date.now();
  if(input.provider==='custom')assertCustomAllowed(identity);
  const transactionResult=await db.runTransaction(async transaction=>{
    const authorization=readData(await transaction.collection(COLLECTIONS.authorizations).doc(input.authorization_id).get());
    if(!authorizationRecord(authorization)||authorization.owner_hash!==identity.uid_hash||authorization.status!=='active'||Number(authorization.expires_at)<=now)error('AUTHORIZATION_SCOPE_INVALID');
    if(executionMode(authorization.execution_mode)!==input.execution_mode)error('AUTHORIZATION_SCOPE_INVALID');
    if(!Array.isArray(authorization.allowed_targets)||!authorization.allowed_targets.includes(input.target))error('AUTHORIZATION_SCOPE_INVALID');
    const existing=readData(await transaction.collection(COLLECTIONS.attempts).doc(documentId).get());
    if(existing)return{claimed:false,status:existing.status,error_code:existing.error_code||null};
    const used={...(authorization.stage_used||{})},limits=authorization.stage_limits||{};
    if(Number(used[input.role]||0)>=Number(limits[input.role]||0)||Number(authorization.used_calls||0)>=Number(authorization.max_calls||0))error('AUTHORIZATION_SCOPE_INVALID');
    used[input.role]=Number(used[input.role]||0)+1;
    const {_id,...fields}=authorization;
    await transaction.collection(COLLECTIONS.authorizations).doc(input.authorization_id).set({...fields,stage_used:used,used_calls:Number(authorization.used_calls||0)+1,updated_at:now});
    await transaction.collection(COLLECTIONS.attempts).doc(documentId).set({
      owner_hash:identity.uid_hash,lease_owner_hash:input.owner_hash,request_id_hash:hash(input.request_id),request_hash:input.request_hash,
      authorization_id:input.authorization_id,role:input.role,provider:input.provider,model:input.model,target:input.target,
      ...(input.provider==='custom'?{endpoint_hash:input.endpoint_hash}:{}),
      status:'prepared',error_code:null,execution_mode:input.execution_mode,test_only:input.execution_mode!=='byok',
      channel:input.execution_mode==='byok'?'web_byok':'edgeone_provider_preview',prepared_at:now,sent_at:null,finished_at:null
    });
    return{claimed:true,status:'prepared'};
  });
  return transactionResult?.result||transactionResult;
}

async function providerMarkSent(event,identity){
  const input=validateProviderTransition(event),documentId=attemptId(identity,input.request_id),now=Date.now();
  const transactionResult=await db.runTransaction(async transaction=>{
    const attempt=readData(await transaction.collection(COLLECTIONS.attempts).doc(documentId).get());
    if(!attempt||attempt.owner_hash!==identity.uid_hash||attempt.lease_owner_hash!==input.owner_hash)error('ATTEMPT_BINDING_INVALID');
    assertAllowed(identity,executionMode(attempt.execution_mode));
    if(attempt.provider==='custom')assertCustomAllowed(identity);
    if(attempt.status!=='prepared')error('ATTEMPT_STATE_INVALID');
    const {_id,...fields}=attempt;
    await transaction.collection(COLLECTIONS.attempts).doc(documentId).set({...fields,status:'sent',sent_at:now});
    return{ok:true,status:'sent'};
  });
  return transactionResult?.result||transactionResult;
}

async function providerFinish(event,identity){
  const input=validateProviderTransition(event,{finish:true}),documentId=attemptId(identity,input.request_id),now=Date.now();
  const transactionResult=await db.runTransaction(async transaction=>{
    const attempt=readData(await transaction.collection(COLLECTIONS.attempts).doc(documentId).get());
    if(!attempt||attempt.owner_hash!==identity.uid_hash||attempt.lease_owner_hash!==input.owner_hash)error('ATTEMPT_BINDING_INVALID');
    assertAllowed(identity,executionMode(attempt.execution_mode));
    if(attempt.provider==='custom')assertCustomAllowed(identity);
    if(['succeeded','failed','outcome_unknown'].includes(attempt.status)){
      if(attempt.status===input.status&&(attempt.error_code||null)===input.error_code)return{ok:true,status:attempt.status,idempotent:true};
      error('ATTEMPT_STATE_INVALID');
    }
    if(input.status==='succeeded'&&attempt.status!=='sent')error('ATTEMPT_STATE_INVALID');
    if(input.status==='outcome_unknown'&&attempt.status!=='sent')error('ATTEMPT_STATE_INVALID');
    if(input.status==='failed'&&!['prepared','sent'].includes(attempt.status))error('ATTEMPT_STATE_INVALID');
    const records=transaction.collection(COLLECTIONS.authorizations),authorization=readData(await records.doc(attempt.authorization_id).get());
    const completion=await completionUpdates(records,authorization,attempt.authorization_id,attempt.role,identity,now);
    const {_id,...fields}=attempt;
    for(const [id,value]of completion)await records.doc(id).set(value);
    await transaction.collection(COLLECTIONS.attempts).doc(documentId).set({...fields,status:input.status,error_code:input.error_code,diagnostics:input.diagnostics,finished_at:now});
    return{ok:true,status:input.status,idempotent:false};
  });
  return transactionResult?.result||transactionResult;
}

async function inspect(identity){
  if(!accessAllowed(identity))error('PREVIEW_ACCESS_DENIED');
  const attempts=await db.collection(COLLECTIONS.attempts).where({owner_hash:identity.uid_hash}).limit(100).get();
  const rows=Array.isArray(attempts?.data)?attempts.data:[];
  return{ok:true,authenticated:true,access_allowed:true,attempt_count:rows.length,attempts:rows.map(row=>({role:row.role,status:row.status,error_code:row.error_code||null,diagnostics:row.diagnostics||null,channel:row.channel||'legacy_preview_mock',prepared_at:row.prepared_at,sent_at:row.sent_at,finished_at:row.finished_at}))};
}

exports.main=async(event={})=>{
  try{
    const identity=caller();
    if(event.action==='fingerprint')return{ok:true,subject_hash:identity.uid_hash,access_allowed:accessAllowed(identity)};
    if(event.action==='session')return{ok:true,authenticated:true,access_allowed:accessAllowed(identity)};
    if(event.action==='authorize')return await authorize(event,identity);
    if(event.action==='feedback_reserve')return await feedbackReserve(event,identity);
    if(event.action==='feedback_finish')return await feedbackFinish(event,identity);
    if(event.action==='execute')return await execute(event,identity);
    if(event.action==='provider_claim')return await providerClaim(event,identity);
    if(event.action==='provider_mark_sent')return await providerMarkSent(event,identity);
    if(event.action==='provider_finish')return await providerFinish(event,identity);
    if(event.action==='inspect')return await inspect(identity);
    error('UNKNOWN_ACTION');
  }catch(exception){return publicError(exception);}
};
