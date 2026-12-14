import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {HOSTED_PROVIDER_IDS,providerById} from '../worker/provider-registry.mjs';

const require=createRequire(import.meta.url);
const core=require('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js');
const source=await readFile(new URL('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/index.js',import.meta.url),'utf8');
const model={role:'writer',provider:'deepseek',model:'deepseek-v4-pro'};
const grant=(extra={})=>({action:'authorize',execution_mode:'byok',stages:['writer'],models:[model],confirm_cost:true,confirm_disclosure:true,...extra});
const claim=(authorizationId,extra={})=>({action:'provider_claim',execution_mode:'byok',authorization_id:authorizationId,
  request_id:'request_public_12345',...model,target:'writer:deepseek:deepseek-v4-pro',owner_hash:'a'.repeat(64),request_hash:'b'.repeat(64),...extra});

function fixture({enabled=false,customEnabled=false,allowed=false,user={uid:'account-a',isAnonymous:false}}={}){
  const env={...(enabled?{DRAMAGO_PUBLIC_BYOK_ENABLED:'approved'}:{}),
    ...(customEnabled?{DRAMAGO_PUBLIC_CUSTOM_BYOK_ENABLED:'approved'}:{}),
    ...(allowed?{PREVIEW_ALLOWED_UID_HASHES:core.hash(`dramago-gate-d:${user.uid}`)}:{})};
  let identity=user,rows=new Map(),queue=Promise.resolve();
  const collection=(name,records)=>({
    doc:id=>({get:async()=>({data:records.has(`${name}:${id}`)?[{_id:id,...structuredClone(records.get(`${name}:${id}`))}]:[]}),
      set:async value=>{records.set(`${name}:${id}`,structuredClone(value));return{};}}),
    where:filter=>({limit:limit=>({get:async()=>({data:[...records.entries()].filter(([key,value])=>key.startsWith(`${name}:`)
      &&Object.entries(filter).every(([field,expected])=>value[field]===expected)).slice(0,limit).map(([,value])=>structuredClone(value))})})})
  });
  const database={collection:name=>collection(name,rows),runTransaction:operation=>{
    const result=queue.then(async()=>{const pending=new Map(structuredClone([...rows]));
      const value=await operation({collection:name=>collection(name,pending)});rows=pending;return{result:value};});
    queue=result.catch(()=>{});return result;
  }};
  const sdk={SYMBOL_CURRENT_ENV:'synthetic',init:()=>({database:()=>database,auth:()=>({getUserInfo:()=>identity})})};
  const module={exports:{}};
  runInNewContext('(function(require,module,exports,process){'+source+'\n})',{})(
    name=>name==='@cloudbase/node-sdk'?sdk:require(name==='./core.js'?'../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js':name),
    module,module.exports,{env});
  return{main:module.exports.main,env,who:value=>{identity=value;},records:()=>[...rows.values()],
    expire:()=>{for(const row of rows.values())if(row.allowed_targets)row.expires_at=Date.now()-1;}};
}

test('public BYOK is explicit, rejects anonymous identities and keeps legacy preview allowlist',async()=>{
  const closed=fixture();
  assert.equal((await closed.main(grant())).error,'PREVIEW_ACCESS_DENIED');
  const publicApp=fixture({enabled:true});
  assert.equal((await publicApp.main({action:'fingerprint'})).access_allowed,true);
  assert.equal((await publicApp.main({action:'session'})).access_allowed,true);
  assert.equal((await publicApp.main(grant({execution_mode:undefined}))).error,'PREVIEW_ACCESS_DENIED');
  assert.equal((await publicApp.main(grant({execution_mode:'paid_smoke'}))).error,'PREVIEW_ACCESS_DENIED');
  for(const user of [null,{uid:''},{uid:'guest',isAnonymous:true},{uid:'unknown-type'}]){
    const app=fixture({enabled:true,user});
    assert.equal((await app.main(grant({userInfo:{uid:'account-a',isAnonymous:false}}))).ok,false);
  }
  const preview=fixture({allowed:true});
  assert.equal((await preview.main(grant({execution_mode:undefined}))).ok,true);
  assert.equal((await preview.main(grant({execution_mode:'paid_smoke'}))).ok,true);
});

test('public BYOK stores only a bounded mode-bound grant and validates consent and registered targets',async()=>{
  const app=fixture({enabled:true});
  const accepted=await app.main(grant({creative_brief:'synthetic-sensitive-content',api_key:'synthetic-never-store'}));
  assert.equal(accepted.ok,true);assert.equal(accepted.execution_mode,'byok');assert.equal(accepted.preview_mock,false);
  const [row]=app.records();assert.equal(row.execution_mode,'byok');assert.equal(row.max_calls,1);
  assert.equal(row.owner_hash,core.hash('dramago-gate-d:account-a'));
  assert.ok(!JSON.stringify(app.records()).includes('synthetic-sensitive-content'));
  assert.ok(!JSON.stringify(app.records()).includes('synthetic-never-store'));
  for(const extra of [{confirm_cost:false},{confirm_disclosure:false},{stages:['writer','writer'],models:[model,model]},
    {models:[{...model,model:'unregistered-model'}]},{models:[{...model,provider:'custom'}]},
    {models:[{...model,role:'validator'}]},{scenario:'writer_invalid_once'},{execution_mode:'paid'}]){
    assert.equal((await app.main(grant(extra))).ok,false);
  }
});

test('public BYOK model capabilities agree with the hosted registry',()=>{
  for(const provider of HOSTED_PROVIDER_IDS)for(const registered of providerById(provider).models)for(const role of ['planner','writer','validator']){
    const request=grant({stages:[role],models:[{role,provider,model:registered.model_id}]});
    if(registered.capabilities.includes(role))assert.equal(core.validateAuthorization(request).execution_mode,'byok');
    else assert.throws(()=>core.validateAuthorization(request),/AUTHORIZATION_SCOPE_INVALID/u);
  }
});

test('public grants cannot be spent by legacy execution, another account, mode, target, or after expiry',async()=>{
  const app=fixture({enabled:true}),authorization=await app.main(grant());
  assert.equal(authorization.ok,true);
  const id=authorization.authorization_id;
  assert.equal((await app.main({...claim(id),action:'execute',operation:'CREATE',expected_output_kind:'full'})).ok,false);
  app.who({uid:'account-b',isAnonymous:false});
  assert.equal((await app.main(claim(id))).error,'AUTHORIZATION_SCOPE_INVALID');
  app.who({uid:'account-a',isAnonymous:false});
  for(const extra of [{execution_mode:undefined},{execution_mode:'paid_smoke'},{model:'deepseek-flash',target:'writer:deepseek:deepseek-flash'},
    {role:'validator',model:'deepseek-flash',target:'validator:deepseek:deepseek-flash'}]){
    assert.equal((await app.main(claim(id,extra))).ok,false);
  }
  app.expire();assert.equal((await app.main(claim(id))).error,'AUTHORIZATION_SCOPE_INVALID');
});

test('public attempts preserve atomic duplicate and stage budgets, owner leases and terminal states',async()=>{
  const app=fixture({enabled:true}),authorization=await app.main(grant());assert.equal(authorization.ok,true);
  const request=claim(authorization.authorization_id),parallel=await Promise.all([app.main(request),app.main(request)]);
  assert.equal(parallel.filter(value=>value.claimed===true).length,1);
  assert.equal(parallel.filter(value=>value.claimed===false).length,1);
  assert.equal((await app.main({...request,request_id:'request_second_12345'})).error,'AUTHORIZATION_SCOPE_INVALID');
  const transition={action:'provider_mark_sent',request_id:request.request_id,owner_hash:request.owner_hash};
  assert.equal((await app.main({...transition,owner_hash:'c'.repeat(64)})).error,'ATTEMPT_BINDING_INVALID');
  assert.equal((await app.main(transition)).status,'sent');
  const finish={...transition,action:'provider_finish',status:'succeeded',error_code:null};
  assert.equal((await app.main(finish)).status,'succeeded');assert.equal((await app.main(finish)).idempotent,true);
  assert.equal((await app.main({...finish,status:'failed',error_code:'NETWORK_ERROR'})).error,'ATTEMPT_STATE_INVALID');
  const report=await app.main({action:'inspect'});assert.equal(report.attempt_count,1);assert.equal(report.attempts[0].status,'succeeded');
  app.who({uid:'account-b',isAnonymous:false});assert.equal((await app.main({action:'inspect'})).attempt_count,0);
});

test('removing explicit public approval blocks outstanding public grants and attempts',async()=>{
  const app=fixture({enabled:true}),authorization=await app.main(grant());assert.equal(authorization.ok,true);
  delete app.env.DRAMAGO_PUBLIC_BYOK_ENABLED;
  assert.equal((await app.main(claim(authorization.authorization_id))).ok,false);
  assert.equal((await app.main({action:'session'})).access_allowed,false);
});

test('allowlisted accounts cannot convert a BYOK grant into legacy execution or a paid-server claim',async()=>{
  const app=fixture({enabled:true,allowed:true}),authorization=await app.main(grant());assert.equal(authorization.ok,true);
  const request=claim(authorization.authorization_id);
  assert.equal((await app.main({...request,action:'execute',operation:'CREATE',target_scope_type:'full',expected_output_kind:'full'})).error,'AUTHORIZATION_SCOPE_INVALID');
  assert.equal((await app.main({...request,execution_mode:undefined})).error,'AUTHORIZATION_SCOPE_INVALID');
  assert.equal((await app.main({...request,execution_mode:'paid_smoke'})).error,'AUTHORIZATION_SCOPE_INVALID');
  const smoke=await app.main(grant({execution_mode:'paid_smoke'}));assert.equal(smoke.ok,true);
  assert.equal((await app.main(claim(smoke.authorization_id,{execution_mode:'paid_smoke'}))).claimed,true);
});

test('a full public pipeline grants exactly one call per approved stage including two repair slots',async()=>{
  const app=fixture({enabled:true});
  const stages=['planner','writer','format_repair_1','format_repair_2','validator'];
  const models=stages.map(role=>({...model,role,model:['planner','validator'].includes(role)?'deepseek-flash':model.model}));
  const authorization=await app.main(grant({stages,models}));assert.equal(authorization.ok,true);assert.equal(authorization.max_calls,5);
  for(const [index,item]of models.entries()){
    const request=claim(authorization.authorization_id,{...item,target:`${item.role}:${item.provider}:${item.model}`,request_id:`request_stage_${index}_12345`});
    assert.equal((await app.main(request)).claimed,true);
    assert.equal((await app.main({...request,request_id:`request_again_${index}_12345`})).error,'AUTHORIZATION_SCOPE_INVALID');
  }
  const authorizationRow=app.records().find(row=>row.allowed_targets);assert.equal(authorizationRow.used_calls,5);
  assert.deepEqual(authorizationRow.stage_used,Object.fromEntries(stages.map(stage=>[stage,1])));
});

test('custom CloudBase grants require separate public approval and carry only endpoint hashes',async()=>{
  const endpointHash=core.hash('https://llm.example.com/v1/chat/completions');
  const custom={role:'writer',provider:'custom',model:'compatible-model',endpoint_hash:endpointHash};
  for(const settings of [{},{enabled:true},{customEnabled:true},{enabled:true,customEnabled:true,user:{uid:'guest',isAnonymous:true}}]){
    const app=fixture(settings);assert.equal((await app.main(grant({models:[custom]}))).ok,false);
  }
  const app=fixture({enabled:true,customEnabled:true}),authorization=await app.main(grant({models:[custom]}));
  assert.equal(authorization.ok,true);assert.deepEqual(app.records()[0].allowed_targets,[`writer:custom:compatible-model:${endpointHash}`]);
  assert.equal(JSON.stringify(app.records()).includes('https://'),false);
  for(const mode of ['preview_mock','paid_smoke']){
    const preview=fixture({enabled:true,customEnabled:true,allowed:true});
    assert.equal((await preview.main(grant({models:[custom],execution_mode:mode}))).ok,false);
  }
  for(const invalid of [{endpoint_hash:'not-a-hash'},{endpoint_hash:undefined},{model:''},{model:'x'.repeat(121)},
    {model:' model '},{model:'invalid\nmodel'},{model:'invalid\u0000model'}]){
    assert.equal((await app.main(grant({models:[{...custom,...invalid}]}))).ok,false);
  }
});

test('custom claims bind account, endpoint hash, model and stage and approval revocation stops transitions',async()=>{
  const app=fixture({enabled:true,customEnabled:true}),endpointHash='c'.repeat(64),custom={...model,provider:'custom',model:'model/compatible',endpoint_hash:endpointHash};
  const authorization=await app.main(grant({models:[custom]}));assert.equal(authorization.ok,true);
  const request=claim(authorization.authorization_id,{...custom,target:`writer:custom:model/compatible:${endpointHash}`});
  for(const extra of [{endpoint_hash:'d'.repeat(64),target:`writer:custom:model/compatible:${'d'.repeat(64)}`},
    {endpoint_hash:undefined},{model:'other-model',target:`writer:custom:other-model:${endpointHash}`},
    {target:'writer:custom:model/compatible'},{execution_mode:'preview_mock'}]){
    assert.equal((await app.main({...request,...extra})).ok,false);
  }
  app.who({uid:'account-b',isAnonymous:false});assert.equal((await app.main(request)).ok,false);
  app.who({uid:'account-a',isAnonymous:false});assert.equal((await app.main(request)).claimed,true);
  assert.equal(app.records().find(row=>row.provider==='custom').endpoint_hash,endpointHash);
  delete app.env.DRAMAGO_PUBLIC_CUSTOM_BYOK_ENABLED;
  assert.equal((await app.main({...request,request_id:'custom_next_request_123'})).ok,false);
  assert.equal((await app.main({action:'provider_mark_sent',request_id:request.request_id,owner_hash:request.owner_hash})).ok,false);
});
