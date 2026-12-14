import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {createGateDBridge,bridgeInternals} from '../experiments/tencent-gate-d-preview/server/gate-d-auth-bridge-core.js';

const require=createRequire(import.meta.url);
const core=require('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js');
const source=await readFile(new URL('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/index.js',import.meta.url),'utf8');
const model={role:'writer',provider:'deepseek',model:'deepseek-v4-pro'};
const grant=(extra={})=>({action:'authorize',request_id:crypto.randomUUID(),execution_mode:'byok',stages:['writer'],models:[model],confirm_cost:true,confirm_disclosure:true,...extra});
const feedback=(extra={})=>({action:'feedback_reserve',request_id:crypto.randomUUID(),message_hash:'a'.repeat(64),...extra});
const clock=()=>({now:Date.parse('2026-11-12T00:00:00.000Z')});
function database({onCleanupQuery=null,cleanupQueryError=false,cleanupRemoveError=false}={}){
  let rows=new Map(),queue=Promise.resolve();const queries=[],timeouts=[],retryCounts=[],configurations=[];
  const collection=(name,records)=>({
    options:options=>{timeouts.push(options.timeout);return collection(name,records);},
    doc:id=>({
      get:async()=>({data:records.has(name+':'+id)?[{_id:id,...structuredClone(records.get(name+':'+id))}]:[]}),
      set:async value=>{records.set(name+':'+id,structuredClone(value));return{};},
      remove:async()=>{
        if(cleanupRemoveError&&/gated_(feedback|auth_request)_/.test(id)){
          if(cleanupRemoveError==='sdk-result')return{code:'SYNTHETIC_DATABASE_FAILURE'};
          throw Error('synthetic cleanup failure');
        }
        records.delete(name+':'+id);return{};
      }
    }),
    where:filter=>{
      let limit=100,sortField=null;
      const query={limit:value=>{limit=value;return query;},orderBy:field=>{sortField=field;return query;},
        options:options=>{timeouts.push(options.timeout);limit=options.limit||100;sortField=null;return query;},
        get:async()=>{
          if(filter.purge_after)queries.push({filter,limit,sortField});
          if(filter.purge_after&&cleanupQueryError)throw Error('synthetic cleanup query failure');
          const result=[...records.entries()].filter(([key,value])=>key.startsWith(name+':')&&Object.entries(filter).every(([field,expected])=>
            expected&&typeof expected==='object'&&Object.hasOwn(expected,'lte')?Number.isSafeInteger(value[field])&&value[field]<=expected.lte:value[field]===expected));
          if(sortField)result.sort((a,b)=>a[1][sortField]-b[1][sortField]);
          const data=result.slice(0,limit).map(([key,value])=>({_id:key.slice(name.length+1),...structuredClone(value)}));
          if(filter.purge_after&&onCleanupQuery)onCleanupQuery(rows,data);
          return{data};
        }};
      return query;
    }
  });
  return{command:{lte:value=>({lte:value})},configurations,queries,timeouts,retryCounts,
    seed:(id,value)=>rows.set('ai_authorizations:'+id,structuredClone(value)),
    collection:name=>collection(name,rows),records:()=>[...rows.entries()],runTransaction:(operation,retries)=>{
    retryCounts.push(retries);
    const result=queue.then(async()=>{const pending=new Map(structuredClone([...rows]));const value=await operation({collection:name=>collection(name,pending)});rows=pending;return{result:value};});
    queue=result.catch(()=>{});return result;
  }};
}
function cloud({db=database(),time=clock(),uid='account-a',anonymous=false,config={}}={}){
  const env={DRAMAGO_PUBLIC_BYOK_ENABLED:'approved',...config};
  const sdk={SYMBOL_CURRENT_ENV:'synthetic',init:()=>({database:options=>{db.configurations?.push(options);return db;},auth:()=>({getUserInfo:()=>({uid,isAnonymous:anonymous})})})};
  const module={exports:{}},SyntheticDate=class extends Date{static now(){return time.now;}};
  runInNewContext('(function(require,module,exports,process){'+source+'\n})',{Date:SyntheticDate})(
    name=>name==='@cloudbase/node-sdk'?sdk:require(name==='./core.js'?'../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js':name),
    module,module.exports,{env});
  return{main:module.exports.main,db,time};
}
const origin='https://dramago.example',envId='dramago-v14-preview-d5bhad4950a4',subject='account-a';
const token='synthetic_access_token_1234567890',csrf='synthetic_csrf_token_01234567890123';
function request(path,{body={},signed=true,sameOrigin=true,withCsrf=true}={}){
  return new Request(origin+path,{method:'POST',headers:{'content-type':'application/json',origin:sameOrigin?origin:'https://other.example',
    'sec-fetch-site':sameOrigin?'same-origin':'cross-site',...(signed?{authorization:'Bearer '+token}:{}),
    ...(withCsrf?{'x-dramago-csrf':csrf,cookie:bridgeInternals.COOKIE_NAME+'='+csrf}:{})},body:JSON.stringify(body)});
}
function bridgeFixture({app=cloud(),feedbackExecute=null,providerExecute=null,...options}={}){
  const calls=[];
  const fetchImpl=async(url,options)=>{
    calls.push(url);
    if(url.includes('/token/introspect'))return Response.json({token_type:'Bearer',client_id:envId,sub:subject});
    return Response.json(await app.main(JSON.parse(options.body)));
  };
  return{app,calls,bridge:createGateDBridge({envId,functionName:'gate-d-preview-control',publicOrigin:origin,fetchImpl,
    providerExecutionMode:'byok',paidProviders:['deepseek'],randomToken:()=>csrf,feedbackExecute,providerExecute,...options})};
}
test('durable authorization caps cover concurrent calls from independent instances and owners',async()=>{
  const db=database(),time=clock(),a=cloud({db,time}),b=cloud({db,time});
  const results=await Promise.all(Array.from({length:12},(_,i)=>(i%2?a:b).main(grant())));
  assert.equal(results.filter(x=>x.ok).length,8);
  assert.equal(results.filter(x=>x.error==='AUTHORIZATION_ACTIVE_LIMIT').length,4);
  assert.equal(db.records().filter(([,r])=>r.type==='authorization').length,8);
  const small=database(),config={DRAMAGO_AUTH_GLOBAL_ACTIVE_LIMIT:'2'};
  const users=['one','two','three'].map(uid=>cloud({db:small,time,uid,config}));
  const global=await Promise.all(users.map(app=>app.main(grant())));
  assert.equal(global.filter(x=>x.ok).length,2);
  assert.equal(global.find(x=>!x.ok).error,'AUTHORIZATION_GLOBAL_LIMIT');
});
test('durable grant request IDs are idempotent and cannot change their consent scope',async()=>{
  const app=cloud(),body=grant();
  const responses=await Promise.all(Array.from({length:5},()=>app.main(body)));
  assert.ok(responses.every(x=>x.ok));
  assert.equal(new Set(responses.map(x=>x.authorization_id)).size,1);
  assert.equal(app.db.records().filter(([,r])=>r.type==='authorization').length,1);
  assert.equal((await app.main({...body,models:[{...model,model:'deepseek-flash'}]})).error,'AUTHORIZATION_IDEMPOTENCY_CONFLICT');
});
test('persistent hourly grant budgets survive instance recreation and expire independently of active leases',async()=>{
  const db=database(),time=clock(),config={DRAMAGO_AUTH_ACCOUNT_HOURLY_LIMIT:'2'};
  const app=cloud({db,time,config}),one=await app.main(grant()),two=await app.main(grant());
  assert.equal(one.ok,true);assert.equal(two.ok,true);
  time.now+=20*60*1000+1;
  assert.equal((await cloud({db,time,config}).main(grant())).error,'AUTHORIZATION_RATE_LIMITED');
  time.now+=60*60*1000;
  assert.equal((await cloud({db,time,config}).main(grant())).ok,true);
  assert.equal(db.records().some(([id])=>id.endsWith(':'+one.authorization_id)),false);
});
test('global hourly grant limits cover different accounts even when active limits have space',async()=>{
  const db=database(),time=clock(),config={DRAMAGO_AUTH_GLOBAL_HOURLY_LIMIT:'2'};
  for(const uid of ['one','two'])assert.equal((await cloud({db,time,uid,config}).main(grant())).ok,true);
  assert.equal((await cloud({db,time,uid:'three',config}).main(grant())).error,'AUTHORIZATION_RATE_LIMITED');
});
test('authorization documents and persistent quota documents remain separate typed capabilities',async()=>{
  const app=cloud(),authorized=await app.main(grant());assert.equal(authorized.ok,true);
  const [id]=app.db.records().find(([,r])=>r.type==='authorization_quota');
  const result=await app.main({action:'provider_claim',execution_mode:'byok',authorization_id:id.split(':')[1],request_id:'synthetic_request_123',
    ...model,target:'writer:deepseek:deepseek-v4-pro',owner_hash:'b'.repeat(64),request_hash:'c'.repeat(64)});
  assert.equal(result.error,'AUTHORIZATION_SCOPE_INVALID');
});
test('feedback reservation atomically deduplicates, preserves privacy and binds payload hash',async()=>{
  const db=database(),time=clock(),a=cloud({db,time}),b=cloud({db,time}),body=feedback({description:'synthetic-private-note',reply_email:'person@example.test'});
  const results=await Promise.all([a.main(body),b.main(body),a.main(body)]);
  assert.equal(results.filter(x=>x.can_send).length,1);
  assert.equal(new Set(results.map(x=>x.reference_id)).size,1);
  assert.equal(results[0].status,'reserved');
  assert.equal((await a.main({...body,message_hash:'b'.repeat(64)})).error,'FEEDBACK_IDEMPOTENCY_CONFLICT');
  const persisted=JSON.stringify(db.records());
  assert.equal(persisted.includes('synthetic-private-note'),false);assert.equal(persisted.includes('person@example.test'),false);
  assert.equal((await cloud({db,time,anonymous:true}).main(feedback())).error,'AUTH_REQUIRED');
});
test('feedback daily limits persist across instances and owners and rotate at the UTC day',async()=>{
  const db=database(),time=clock();
  for(let i=0;i<3;i++)assert.equal((await cloud({db,time}).main(feedback())).can_send,true);
  assert.equal((await cloud({db,time}).main(feedback())).error,'FEEDBACK_RATE_LIMITED');
  time.now+=24*60*60*1000;
  assert.equal((await cloud({db,time}).main(feedback())).can_send,true);
  const shared=database(),config={DRAMAGO_FEEDBACK_GLOBAL_DAILY_LIMIT:'2'};
  for(const uid of ['one','two'])assert.equal((await cloud({db:shared,time,uid,config}).main(feedback())).can_send,true);
  assert.equal((await cloud({db:shared,time,uid:'three',config}).main(feedback())).error,'FEEDBACK_RATE_LIMITED');
});
test('feedback finish is owner-scoped, terminal-idempotent and never reopens uncertain reservations',async()=>{
  const db=database(),time=clock(),app=cloud({db,time}),body=feedback(),reserved=await app.main(body);
  assert.equal(reserved.can_send,true);
  const finish={action:'feedback_finish',request_id:body.request_id,status:'sent'};
  assert.equal((await cloud({db,time,uid:'other'}).main(finish)).error,'FEEDBACK_NOT_FOUND');
  assert.equal((await app.main(finish)).status,'sent');
  assert.equal((await app.main(finish)).idempotent,true);
  assert.equal((await app.main({...finish,status:'failed'})).error,'FEEDBACK_STATE_INVALID');
  assert.equal((await app.main(body)).can_send,false);
  const second=feedback();await app.main(second);time.now+=6*60*1000;
  const expired=await app.main(second);assert.equal(expired.can_send,false);assert.equal(expired.status,'unknown');
});
test('feedback BFF availability is explicit and its executor receives only authenticated CSRF checked requests',async()=>{
  const closed=bridgeFixture(),session=await closed.bridge.handle(request('/api/session'));
  assert.equal((await session.json()).feedback_available,false);
  assert.equal((await closed.bridge.handle(request('/api/feedback'))).status,503);
  let executions=0;
  const open=bridgeFixture({feedbackExecute:async({body,identity,cloudInvoke})=>{
    executions++;assert.equal(identity.sub,subject);const result=await cloudInvoke(feedback({request_id:body.request_id}));
    return{ok:true,status:'accepted',reference_id:result.reference_id};
  }});
  assert.equal((await (await open.bridge.handle(request('/api/session'))).json()).feedback_available,true);
  for(const options of [{signed:false},{sameOrigin:false},{withCsrf:false}])assert.ok((await open.bridge.handle(request('/api/feedback',options))).status>=400);
  assert.equal(executions,0);
  const result=await open.bridge.handle(request('/api/feedback',{body:{request_id:crypto.randomUUID(),category:'problem',description:'A normal feedback note'}}));
  assert.equal(result.status,200);assert.equal(executions,1);
});
test('BFF identity introspection has an independent bounded concurrent budget',async()=>{
  let unblock,entered=0;const pending=new Promise(resolve=>{unblock=resolve;});
  const bridge=createGateDBridge({envId,functionName:'gate-d-preview-control',maxConcurrentAuthRequests:2,fetchImpl:async url=>{
    if(url.includes('/token/introspect')){entered++;await pending;return Response.json({token_type:'Bearer',client_id:envId,sub:subject});}
    return Response.json({ok:true,subject_hash:bridgeInternals.sha256('dramago-gate-d:'+subject),access_allowed:true});
  }});
  const first=bridge.handle(request('/api/session')),second=bridge.handle(request('/api/session'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(entered,2);
  try{const rejected=await Promise.race([bridge.handle(request('/api/session')),new Promise(resolve=>setTimeout(()=>resolve(null),50))]);
    assert.ok(rejected,'over-cap introspection must reject immediately');assert.equal(rejected.status,429);
  }finally{unblock();await Promise.all([first,second]);}
  assert.equal((await bridge.handle(request('/api/session'))).status,200);
});
test('BFF and durable control share a bounded twenty-minute grant across the slow five-stage workflow',async t=>{
  const time=clock();t.mock.method(Date,'now',()=>time.now);
  const app=cloud({time}),f=bridgeFixture({app,providerExecute:async({body,cloudInvoke})=>{
    const result=await cloudInvoke({action:'provider_claim',execution_mode:'byok',authorization_id:body.authorization_id,
      request_id:body.request_id,role:body.role,provider:body.provider,model:body.model,target:body.role+':'+body.provider+':'+body.model,
      owner_hash:'b'.repeat(64),request_hash:'c'.repeat(64)});return{...result,content:'synthetic no provider request'};
  }});
  const stages=['planner','writer','format_repair_1','format_repair_2','validator'],models=stages.map(role=>({...model,role,model:['planner','validator'].includes(role)?'deepseek-flash':model.model}));
  const response=await f.bridge.handle(request('/api/authorize',{body:grant({stages,models})})),authorization=await response.json();
  assert.equal(response.status,200);assert.equal(authorization.expires_at-time.now,20*60*1000);
  const started=time.now;
  for(const [i,row]of models.entries()){
    time.now=started+i*195_000;
    const req=request('/api/provider',{body:{...row,execution_mode:'byok',authorization_id:authorization.authorization_id,request_id:'normal_stage_request_'+i}});
    req.headers.set('x-dramago-provider-key','synthetic-key-only');
    assert.equal((await f.bridge.handle(req)).status,200,row.role);
  }
  time.now=started+20*60*1000;
  const next=grant(),direct=await app.main(next);assert.equal(direct.ok,true);
  time.now+=20*60*1000;
  assert.equal((await app.main({action:'provider_claim',execution_mode:'byok',authorization_id:direct.authorization_id,
    request_id:'normal_expired_request',...model,target:'writer:deepseek:deepseek-v4-pro',owner_hash:'b'.repeat(64),request_hash:'c'.repeat(64)})).error,'AUTHORIZATION_SCOPE_INVALID');
  const expiredReq=request('/api/provider',{body:{...model,execution_mode:'byok',authorization_id:authorization.authorization_id,request_id:'normal_expired_bff_request'}});
  expiredReq.headers.set('x-dramago-provider-key','synthetic-key-only');assert.equal((await f.bridge.handle(expiredReq)).status,403);
});

test('BFF retries of an already granted request remain idempotent at the local active cap',async t=>{
  const time=clock();t.mock.method(Date,'now',()=>time.now);
  const f=bridgeFixture({app:cloud({time})}),requests=Array.from({length:8},()=>grant()),responses=[];
  for(const body of requests){const response=await f.bridge.handle(request('/api/authorize',{body}));assert.equal(response.status,200);responses.push(await response.json());}
  const repeated=await f.bridge.handle(request('/api/authorize',{body:requests[0]}));
  assert.equal(repeated.status,200);
  assert.equal((await repeated.json()).authorization_id,responses[0].authorization_id);
  assert.equal((await f.bridge.handle(request('/api/authorize',{body:grant()}))).status,429);
});
test('cloud transaction quota rejection leaves no orphan grants or consumed feedback slots',async()=>{
  const app=cloud({config:{DRAMAGO_AUTH_GLOBAL_ACTIVE_LIMIT:'1',DRAMAGO_FEEDBACK_GLOBAL_DAILY_LIMIT:'1'}});
  await app.main(grant());const grantsBefore=JSON.stringify(app.db.records());
  assert.equal((await app.main(grant())).error,'AUTHORIZATION_GLOBAL_LIMIT');
  assert.equal(JSON.stringify(app.db.records()),grantsBefore);
  const other=cloud({db:app.db,time:app.time,uid:'other',config:{DRAMAGO_FEEDBACK_GLOBAL_DAILY_LIMIT:'1'}});
  await app.main(feedback());const before=JSON.stringify(app.db.records());
  assert.equal((await other.main(feedback())).error,'FEEDBACK_RATE_LIMITED');
  assert.equal(JSON.stringify(app.db.records()),before);
});
test('invalid quota configuration fails closed and feedback IDs and hashes are strictly typed',async()=>{
  for(const value of ['0','-1','2.5','bad','9']){
    const app=cloud({config:{DRAMAGO_AUTH_ACCOUNT_ACTIVE_LIMIT:value}});
    assert.equal((await app.main(grant())).error,'CONTROL_POLICY_INVALID');
    assert.equal(app.db.records().length,0);
  }
  const app=cloud();
  for(const request_id of [null,12,'short','x'.repeat(101)])assert.equal((await app.main(feedback({request_id}))).error,'REQUEST_ID_INVALID');
  for(const message_hash of [null,12,'not-a-sha256'])assert.equal((await app.main(feedback({message_hash}))).error,'FEEDBACK_HASH_INVALID');
  assert.equal(app.db.records().length,0);
});
test('both authorization boundaries accept just before expiry and reject exactly at twenty minutes',async t=>{
  const time=clock();t.mock.method(Date,'now',()=>time.now);
  const app=cloud({time});let executions=0;
  const f=bridgeFixture({app,providerExecute:async()=>{executions++;return{ok:true,content:'synthetic'};}});
  const response=await f.bridge.handle(request('/api/authorize',{body:grant()})),authorization=await response.json();
  const make=()=>{const result=request('/api/provider',{body:{...model,execution_mode:'byok',authorization_id:authorization.authorization_id,request_id:crypto.randomUUID()}});
    result.headers.set('x-dramago-provider-key','synthetic-key-only');return result;};
  time.now=authorization.expires_at-1;
  assert.equal((await f.bridge.handle(make())).status,200);assert.equal(executions,1);
  time.now++;
  const denied=await f.bridge.handle(make());assert.equal(denied.status,403);assert.equal((await denied.json()).error,'WORKBENCH_AUTHORIZATION_REQUIRED');assert.equal(executions,1);
  const scope={action:'provider_claim',execution_mode:'byok',authorization_id:authorization.authorization_id,
    request_id:'normal_expiry_cloud_123',...model,target:'writer:deepseek:deepseek-v4-pro',owner_hash:'b'.repeat(64),request_hash:'c'.repeat(64)};
  time.now--;assert.equal((await app.main(scope)).claimed,true);
  time.now++;assert.equal((await app.main({...scope,request_id:'normal_expired_cloud_123'})).error,'AUTHORIZATION_SCOPE_INVALID');
});

test('terminal workflow releases durable active slots while its hourly debit and spent grant stay closed',async()=>{
  const app=cloud({config:{DRAMAGO_AUTH_ACCOUNT_ACTIVE_LIMIT:'1',DRAMAGO_AUTH_ACCOUNT_HOURLY_LIMIT:'2'}});
  const models=[model,{role:'validator',provider:'deepseek',model:'deepseek-flash'}];
  const authorization=await app.main(grant({stages:['writer','validator'],models}));
  for(const [i,row]of models.entries()){
    const request_id='normal_terminal_request_'+i,owner_hash='b'.repeat(64);
    assert.equal((await app.main({action:'provider_claim',execution_mode:'byok',authorization_id:authorization.authorization_id,
      request_id,...row,target:row.role+':'+row.provider+':'+row.model,owner_hash,request_hash:'c'.repeat(64)})).claimed,true);
    assert.equal((await app.main({action:'provider_mark_sent',request_id,owner_hash})).status,'sent');
    assert.equal((await app.main({action:'provider_finish',request_id,owner_hash,status:'succeeded',error_code:null})).status,'succeeded');
    if(i===0)assert.equal((await app.main(grant())).error,'AUTHORIZATION_ACTIVE_LIMIT');
  }
  const old=app.db.records().find(([id])=>id.endsWith(':'+authorization.authorization_id))[1];
  assert.equal(old.status,'completed');
  assert.equal((await app.main(grant())).ok,true);
  assert.equal((await app.main(grant())).error,'AUTHORIZATION_RATE_LIMITED');
});

test('idempotent BFF replays still have bounded pending control work',async t=>{
  const time=clock();t.mock.method(Date,'now',()=>time.now);const app=cloud({time});
  let blocked=false,unblock;const waiting=new Promise(resolve=>{unblock=resolve;});
  const f=bridgeFixture({app,fetchImpl:async(url,options)=>{
    if(url.includes('/token/introspect'))return Response.json({token_type:'Bearer',client_id:envId,sub:subject});
    if(blocked)await waiting;
    return Response.json(await app.main(JSON.parse(options.body)));
  }});
  const body=grant();assert.equal((await f.bridge.handle(request('/api/authorize',{body}))).status,200);
  blocked=true;
  const pending=Array.from({length:8},()=>f.bridge.handle(request('/api/authorize',{body})));
  await new Promise(resolve=>setImmediate(resolve));
  try{
    const result=await Promise.race([f.bridge.handle(request('/api/authorize',{body})),new Promise(resolve=>setTimeout(()=>resolve(null),50))]);
    assert.ok(result,'pending duplicate work is bounded');assert.equal(result.status,429);
  }finally{unblock();assert.ok((await Promise.all(pending)).every(response=>response.status===200));}
});

const DAY=24*60*60*1000;
const receiptRecord=(time,type='authorization_request',extra={})=>({
  type,owner_hash:'a'.repeat(64),request_hash:'b'.repeat(64),
  created_at:time.now-(type==='feedback'?31:3)*DAY,expires_at:time.now-DAY,
  purge_after:time.now-DAY,...extra
});
test('receipt cleanup removes only managed expired metadata and preserves live, quota and unknown types',async()=>{
  const time=clock(),db=database(),app=cloud({db,time});
  const expiredAuth='gated_auth_request_'+'1'.repeat(40),expiredFeedback='gated_feedback_'+'2'.repeat(40);
  db.seed(expiredAuth,receiptRecord(time));db.seed(expiredFeedback,receiptRecord(time,'feedback',{status:'sent'}));
  const preserved=[
    ['gated_auth_request_'+'3'.repeat(40),receiptRecord(time,'authorization_request',{purge_after:time.now+1})],
    ['gated_feedback_'+'4'.repeat(40),receiptRecord(time,'feedback',{status:'reserved',expires_at:time.now+60000})],
    ['gated_auth_request_'+'5'.repeat(40),receiptRecord(time,'authorization_quota')],
    ['gated_auth_request_'+'6'.repeat(40),receiptRecord(time,'future_unknown_type')],
    ['gated_unknown_receipt_'+'7'.repeat(40),receiptRecord(time)],
    ['gated_auth_request_'+'8'.repeat(40),receiptRecord(time,'authorization_request',{created_at:time.now})]
  ];
  for(const [id,row]of preserved)db.seed(id,row);
  assert.equal((await app.main(grant())).ok,true);
  const ids=new Set(db.records().map(([key])=>key.split(':')[1]));
  assert.equal(ids.has(expiredAuth),false);assert.equal(ids.has(expiredFeedback),false);
  for(const [id]of preserved)assert.equal(ids.has(id),true,id);
});
test('receipt cleanup is globally interval leased, query bounded and uses short SDK timeouts',async()=>{
  const time=clock(),db=database();
  for(let i=0;i<20;i++)db.seed('gated_auth_request_'+String(i).padStart(40,'0'),receiptRecord(time));
  assert.equal((await cloud({db,time}).main(grant())).ok,true);
  assert.equal(db.queries.length,1);assert.ok(db.queries[0].limit<=8);
  assert.equal(db.queries[0].sortField,'purge_after');
  assert.equal(db.records().filter(([,row])=>row.type==='authorization_request').length,13); // 12 retained + new request receipt.
  assert.equal((await cloud({db,time}).main(grant())).ok,true);assert.equal(db.queries.length,1);
  time.now+=5*60*1000;
  assert.equal((await cloud({db,time}).main(grant())).ok,true);assert.equal(db.queries.length,2);
  assert.ok(db.configurations.some(options=>options?.timeout>0&&options.timeout<=1000));
  assert.ok(db.timeouts.every(timeout=>timeout>0&&timeout<=1000));
  assert.ok(db.retryCounts.includes(0),'maintenance transactions do not loop on conflicts');
});
test('receipt cleanup re-reads transaction state instead of deleting a stale query snapshot',async()=>{
  const time=clock(),old='gated_auth_request_'+'a'.repeat(40),changed='gated_feedback_'+'b'.repeat(40);
  const db=database({onCleanupQuery:rows=>{
    rows.set('ai_authorizations:'+old,receiptRecord(time,'authorization_request',{purge_after:time.now+DAY}));
    rows.set('ai_authorizations:'+changed,receiptRecord(time,'feedback_quota'));
  }});
  db.seed(old,receiptRecord(time));db.seed(changed,receiptRecord(time,'feedback',{status:'sent'}));
  assert.equal((await cloud({db,time}).main(feedback())).can_send,true);
  assert.equal(db.queries.length,1);
  assert.equal(db.records().some(([id])=>id.endsWith(':'+old)),true);
  assert.equal(db.records().some(([id])=>id.endsWith(':'+changed)),true);
});
test('receipt cleanup query and remove failures do not change reservation success or permit another send',async()=>{
  for(const settings of [{cleanupQueryError:true},{cleanupRemoveError:true},{cleanupRemoveError:'sdk-result'}]){
    const time=clock(),db=database(settings),app=cloud({db,time}),body=feedback();
    db.seed('gated_feedback_'+'d'.repeat(40),receiptRecord(time,'feedback',{status:'sent'}));
    const one=await app.main(body);assert.equal(one.can_send,true);
    assert.equal(db.queries.length,1);
    assert.equal(db.records().some(([id])=>id.endsWith(':'+'gated_feedback_'+'d'.repeat(40))),true);
    const repeated=await app.main(body);assert.equal(repeated.can_send,false);assert.equal(repeated.reference_id,one.reference_id);
    assert.equal((await app.main({action:'feedback_finish',request_id:body.request_id,status:'sent'})).status,'sent');
    assert.equal((await app.main(body)).can_send,false);
  }
});
test('slow receipt cleanup stops within its elapsed budget before creating the business reservation',async()=>{
  const time=clock(),db=database({onCleanupQuery:()=>{time.now+=3000;}});
  const id='gated_auth_request_'+'e'.repeat(40);db.seed(id,receiptRecord(time));
  const result=await cloud({db,time}).main(feedback());
  assert.equal(result.can_send,true);
  assert.equal(db.queries.length,1);
  assert.equal(db.records().some(([key])=>key.endsWith(':'+id)),true);
});





