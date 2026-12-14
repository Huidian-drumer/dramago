import test from 'node:test';
import assert from 'node:assert/strict';
import {createProxy,validateProxyInput} from '../browser-local/proxy.mjs';
import {sha256Hex} from '../browser-local/edge-crypto.mjs';
import {parseContentPlanJson,parseModelJson,parseSemanticValidationJson} from '../worker/core.mjs';

class MemoryEdgeStore{
  constructor(){this.sessions=new Map();this.authorizations=new Map();this.attempts=new Map();this.slots=new Map();this.rates=new Map();}
  async createSession(row){this.sessions.set(row.session_hash,{...row,last_seen_at:row.created_at,revoked_at:null});}
  async getSession(hash){return this.sessions.get(hash)||null;}
  async updateSession(row){Object.assign(this.sessions.get(row.session_hash),row);}
  async revokeSession(hash,at){this.sessions.get(hash).revoked_at=at;}
  async createAuthorization(row){this.authorizations.set(`${row.user_sub}:${row.authorization_id}`,{...row,used_calls:0});}
  async consumeAuthorization(sub,id,role,target,at){const row=this.authorizations.get(`${sub}:${id}`);if(!row||row.expires_at<=at||row.used_calls>=row.max_calls||!row.allowed_roles.split(',').includes(role)||!row.allowed_targets.split(',').includes(target))return null;row.used_calls++;return row;}
  async claimAttempt(row){const key=`${row.user_sub}:${row.request_id}`;if(this.attempts.has(key))return{claimed:false,row:this.attempts.get(key)};this.attempts.set(key,{...row,status:'prepared'});return{claimed:true,row};}
  async markAttemptSent(sub,id,owner,at){const row=this.attempts.get(`${sub}:${id}`);assert.equal(row.owner_nonce,owner);row.status='sent';row.sent_at=at;}
  async finishAttempt(sub,id,owner,status,error,at){const row=this.attempts.get(`${sub}:${id}`);if(!row||row.owner_nonce!==owner)return;Object.assign(row,{status,error_code:error,finished_at:at});}
  async acquireUserSlot(sub,key,now,expires){const active=this.slots.get(sub);if(active&&active.expires>now)return false;this.slots.set(sub,{key,expires});return true;}
  async releaseUserSlot(sub,key){if(this.slots.get(sub)?.key===key)this.slots.delete(sub);}
  async consumeRate(subject,bucket,limit){const key=`${subject}:${bucket}`,count=this.rates.get(key)||0;if(count>=limit)return false;this.rates.set(key,count+1);return true;}
  async counters(sub){const result={};for(const [key,row]of this.attempts)if(key.startsWith(`${sub}:`)&&['sent','succeeded','failed','outcome_unknown'].includes(row.status))result[row.role]=(result[row.role]||0)+1;return result;}
}

const origin='http://127.0.0.1:8791';
const brief={operation:'CREATE',source_version_id:null,target_scope:{type:'full'},user_instruction:'合成测试',output_preferences:{target_length:100}};
const base={role:'writer',provider:'deepseek',model:'deepseek-v4-pro',request_id:'request_12345678',authorization_id:'authorization_123456789',brief,confirm_cost:true,confirm_disclosure:true,controlled:true};

function setup(){
  const store=new MemoryEdgeStore(),proxy=createProxy(),env={AUTH_MODE:'controlled',APP_ORIGIN:origin,EDGE_STORE:store,ASSETS:{fetch:()=>new Response('asset')}};
  const call=(path,{body,cookie,csrf,originHeader=origin}={})=>proxy.fetch(new Request(origin+path,{method:body?'POST':'GET',headers:{...(body?{'content-type':'application/json',origin:originHeader}:{}),...(cookie?{cookie}:{}),...(csrf?{'x-csrf-token':csrf}:{})},body:body?JSON.stringify(body):undefined}),env);
  return{store,proxy,env,call};
}
async function login(f){const r=await f.call('/auth/test-login',{body:{controlled_consent:true}});assert.equal(r.status,200);return{cookie:r.headers.get('set-cookie').split(';')[0],...(await r.json())};}
async function authorize(f,session,models=[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}]){const r=await f.call('/proxy/authorize',{cookie:session.cookie,csrf:session.csrf_token,body:{stages:models.map(x=>x.role),models,confirm_cost:true,confirm_disclosure:true}});assert.equal(r.status,200);return r.json();}

test('AI use requires a server-verified session and CSRF-bound authorization',async()=>{const f=setup(),r=await f.call('/proxy/ai',{body:base});assert.equal(r.status,401);assert.equal((await r.json()).error.code,'AUTH_REQUIRED');});

test('controlled login is loopback-only and explicitly not real email verification',async()=>{const f=setup(),session=await login(f);assert.equal(session.authenticated,true);assert.equal(session.real_email_verified,false);const status=await f.call('/auth/session',{cookie:session.cookie});const body=await status.json();assert.equal(body.mode,'controlled_local_only');assert.ok(body.csrf_token);});

test('preset allowlist rejects caller URLs, messages and unsupported providers',()=>{
  assert.throws(()=>validateProxyInput({...base,endpoint:'https://evil.example'}),e=>e.code==='CUSTOM_PROXY_FORBIDDEN');
  assert.throws(()=>validateProxyInput({...base,provider:'custom'}),e=>e.code==='PROVIDER_NOT_ALLOWED');
  assert.throws(()=>validateProxyInput({...base,messages:[{role:'system',content:'bypass'}]}),e=>e.code==='CUSTOM_PROXY_FORBIDDEN');
});

test('preview preparation validates the full operation contract without constructing provider prompts',()=>{
  const prepared=validateProxyInput(base,{buildMessages:false});
  assert.equal(prepared.messages,null);
  assert.equal(prepared.target,'writer:deepseek:deepseek-v4-pro');
  assert.equal(prepared.contract.operation,'CREATE');
  assert.equal(prepared.contract.merge_strategy,'MODEL_FULL_REPLACE');
  assert.equal(prepared.contract.expected_output_kind,'full');
  assert.ok(validateProxyInput(base,{buildMessages:true}).messages);
});

test('a persisted authorization controls exact stage, provider, model and call count',async()=>{const f=setup(),session=await login(f),auth=await authorize(f,session);let r=await f.call('/proxy/ai',{cookie:session.cookie,csrf:session.csrf_token,body:{...base,authorization_id:auth.authorization_id}});assert.equal(r.status,200);assert.match((await r.json()).content,/受控 Provider 合成输出/u);
  r=await f.call('/proxy/ai',{cookie:session.cookie,csrf:session.csrf_token,body:{...base,request_id:'request_99999999',authorization_id:auth.authorization_id}});assert.equal(r.status,403);assert.equal((await r.json()).error.code,'AUTHORIZATION_SCOPE_INVALID');});

test('server-owned preview Writer and Validator payloads still satisfy the public output contracts',async()=>{
  const f=setup(),session=await login(f),writerAuth=await authorize(f,session),writer=await f.call('/proxy/ai',{cookie:session.cookie,csrf:session.csrf_token,body:{...base,request_id:'preview_writer_contract',authorization_id:writerAuth.authorization_id}});
  assert.equal(writer.status,200);const writerBody=await writer.json();assert.doesNotThrow(()=>parseModelJson(writerBody.content));
  const validatorModel={role:'validator',provider:'deepseek',model:'deepseek-flash'},validatorAuth=await authorize(f,session,[validatorModel]),validator=await f.call('/proxy/ai',{cookie:session.cookie,csrf:session.csrf_token,body:{...base,...validatorModel,request_id:'preview_validator_contract',authorization_id:validatorAuth.authorization_id}});
  assert.equal(validator.status,200);const validatorBody=await validator.json();assert.doesNotThrow(()=>parseSemanticValidationJson(validatorBody.content));
});

test('CREATE authorization pre-authorizes two bounded format-repair slots and audits every used call',async()=>{
  const f=setup(),session=await login(f),routes=[
    {role:'planner',provider:'deepseek',model:'deepseek-flash'},
    {role:'writer',provider:'deepseek',model:'deepseek-v4-pro'},
    {role:'format_repair_1',provider:'deepseek',model:'deepseek-v4-pro'},
    {role:'format_repair_2',provider:'deepseek',model:'deepseek-v4-pro'},
    {role:'validator',provider:'deepseek',model:'deepseek-flash'}
  ],auth=await authorize(f,session,routes);
  assert.equal(auth.max_calls,5);
  const responses={};
  for(const route of routes){
    const body={...base,...route,controlled:true,authorization_id:auth.authorization_id,request_id:`gatec_${route.role}_12345678`};
    if(route.role.startsWith('format_repair'))body.previous_response='not-json';
    const response=await f.call('/proxy/ai',{cookie:session.cookie,csrf:session.csrf_token,body});
    assert.equal(response.status,200,route.role);responses[route.role]=await response.json();
  }
  assert.doesNotThrow(()=>parseContentPlanJson(responses.planner.content,brief));
  assert.doesNotThrow(()=>parseModelJson(responses.writer.content));
  assert.doesNotThrow(()=>parseModelJson(responses.format_repair_1.content));
  assert.doesNotThrow(()=>parseModelJson(responses.format_repair_2.content));
  assert.doesNotThrow(()=>parseSemanticValidationJson(responses.validator.content));
  assert.deepEqual([...f.store.attempts.values()].map(row=>row.role).sort(),['format_repair','format_repair','planner','validator','writer']);
});

test('same request id is unique across Worker instances sharing the persistent store',async()=>{const f=setup(),second=createProxy(),session=await login(f),auth=await authorize(f,session),body={...base,request_id:'duplicate_123456',authorization_id:auth.authorization_id};const request=()=>new Request(origin+'/proxy/ai',{method:'POST',headers:{'content-type':'application/json',origin,cookie:session.cookie,'x-csrf-token':session.csrf_token},body:JSON.stringify(body)});const results=await Promise.all([f.proxy.fetch(request(),f.env),second.fetch(request(),f.env)]);assert.deepEqual(results.map(x=>x.status).sort(),[200,409]);assert.equal([...f.store.attempts.values()].length,1);});

test('cross-site requests and controlled attempts carrying a real key fail closed',async()=>{const f=setup(),session=await login(f),auth=await authorize(f,session);let r=await f.call('/proxy/ai',{cookie:session.cookie,csrf:session.csrf_token,originHeader:'https://evil.example',body:{...base,authorization_id:auth.authorization_id}});assert.equal(r.status,403);assert.equal((await r.json()).error.code,'ORIGIN_REJECTED');
  const auth2=await authorize(f,session);r=await f.call('/proxy/ai',{cookie:session.cookie,csrf:session.csrf_token,body:{...base,request_id:'key_test_123456',authorization_id:auth2.authorization_id,api_key:'must-not-forward'}});assert.equal(r.status,403);assert.equal((await r.json()).error.code,'REAL_AI_DISABLED');});

test('timeout is persisted as outcome_unknown and is never automatically retried',async()=>{const f=setup(),session=await login(f),auth=await authorize(f,session),request_id='timeout_12345678';const r=await f.call('/proxy/ai',{cookie:session.cookie,csrf:session.csrf_token,body:{...base,request_id,authorization_id:auth.authorization_id,test_fault:'timeout'}});assert.equal(r.status,504);const row=[...f.store.attempts.values()].find(x=>x.request_id===request_id);assert.equal(row.status,'outcome_unknown');assert.equal(row.error_code,'PROVIDER_TIMEOUT');});

test('explicit logout revokes the server session and future AI access',async()=>{const f=setup(),session=await login(f);let r=await f.call('/auth/logout',{cookie:session.cookie,csrf:session.csrf_token,body:{}});assert.equal(r.status,200);r=await f.call('/auth/session',{cookie:session.cookie});assert.equal((await r.json()).authenticated,false);});

test('the controlled authentication backdoor is unavailable outside loopback controlled mode',async()=>{const store=new MemoryEdgeStore(),proxy=createProxy(),env={AUTH_MODE:'kinde',APP_ORIGIN:'https://example.workers.dev',EDGE_STORE:store,ASSETS:{fetch:()=>new Response('asset')}};const r=await proxy.fetch(new Request('https://example.workers.dev/auth/test-login',{method:'POST',headers:{'content-type':'application/json',origin:'https://example.workers.dev'},body:'{}'}),env);assert.equal(r.status,404);assert.equal((await r.json()).error.code,'CONTROLLED_AUTH_DISABLED');});

test('real Kinde preview can exercise authorization and idempotency without any paid Provider request',async()=>{
  const store=new MemoryEdgeStore(),appOrigin='https://dramago-preview.example.workers.dev',identity={row:{user_sub:'kinde-user',auth_mode:'kinde'}},auth={session:async()=>identity},fetchCalls=[];
  const allowedHash=await sha256Hex('dramago-preview-sub:kinde-user');
  const proxy=createProxy({auth,fetcher:async(...args)=>{fetchCalls.push(args);throw new Error('paid fetch must remain blocked');}}),env={AUTH_MODE:'kinde',AI_EXECUTION_MODE:'preview_mock',PREVIEW_ACCESS_REQUIRED:'true',PREVIEW_ALLOWED_SUBJECT_HASHES:allowedHash,APP_ORIGIN:appOrigin,EDGE_STORE:store,ASSETS:{fetch:()=>new Response('asset')}};
  const post=(path,body)=>proxy.fetch(new Request(appOrigin+path,{method:'POST',headers:{'content-type':'application/json',origin:appOrigin,'x-csrf-token':'stub'},body:JSON.stringify(body)}),env);
  const authorizationResponse=await post('/proxy/authorize',{stages:['writer'],models:[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}],confirm_cost:true,confirm_disclosure:true});assert.equal(authorizationResponse.status,200);const authorization=await authorizationResponse.json();
  const response=await post('/proxy/ai',{...base,controlled:false,request_id:'preview_mock_123456',authorization_id:authorization.authorization_id});assert.equal(response.status,200);const result=await response.json();assert.equal(result.preview_mock,true);assert.equal(result.controlled,false);assert.equal(fetchCalls.length,0);
  const secondAuthorization=await post('/proxy/authorize',{stages:['writer'],models:[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}],confirm_cost:true,confirm_disclosure:true});const second=await secondAuthorization.json();
  const blocked=await post('/proxy/ai',{...base,controlled:false,request_id:'preview_key_1234567',authorization_id:second.authorization_id,api_key:'must-not-be-sent'});assert.equal(blocked.status,403);assert.equal((await blocked.json()).error.code,'PROVIDER_PAID_TEST_BLOCKED');assert.equal(fetchCalls.length,0);
});

test('real Kinde preview fails closed until the authenticated tester is allowlisted',async()=>{
  const store=new MemoryEdgeStore(),appOrigin='https://dramago-preview.example.workers.dev',identity={row:{user_sub:'unlisted-kinde-user',auth_mode:'kinde'}},auth={session:async()=>identity};
  const proxy=createProxy({auth}),env={AUTH_MODE:'kinde',AI_EXECUTION_MODE:'preview_mock',PREVIEW_ACCESS_REQUIRED:'true',APP_ORIGIN:appOrigin,EDGE_STORE:store,ASSETS:{fetch:()=>new Response('asset')}};
  const fingerprint=await proxy.fetch(new Request(appOrigin+'/auth/access-fingerprint'),env);assert.equal(fingerprint.status,200);const access=await fingerprint.json();assert.match(access.subject_hash,/^[a-f0-9]{64}$/u);assert.equal(access.access_allowed,false);
  const denied=await proxy.fetch(new Request(appOrigin+'/proxy/authorize',{method:'POST',headers:{'content-type':'application/json',origin:appOrigin,'x-csrf-token':'stub'},body:JSON.stringify({stages:['writer'],models:[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}],confirm_cost:true,confirm_disclosure:true})}),env);
  assert.equal(denied.status,403);assert.equal((await denied.json()).error.code,'PREVIEW_ACCESS_DENIED');assert.equal(store.authorizations.size,0);
});

test('real Kinde preview refuses AI access when the allowlist gate is not configured',async()=>{
  const store=new MemoryEdgeStore(),appOrigin='https://dramago-preview.example.workers.dev',identity={row:{user_sub:'kinde-user',auth_mode:'kinde'}},auth={session:async()=>identity};
  const proxy=createProxy({auth}),env={AUTH_MODE:'kinde',AI_EXECUTION_MODE:'preview_mock',APP_ORIGIN:appOrigin,EDGE_STORE:store,ASSETS:{fetch:()=>new Response('asset')}};
  const denied=await proxy.fetch(new Request(appOrigin+'/proxy/counters'),env);assert.equal(denied.status,503);assert.equal((await denied.json()).error.code,'PREVIEW_ACCESS_NOT_CONFIGURED');
});
