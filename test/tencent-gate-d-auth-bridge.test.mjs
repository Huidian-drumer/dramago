import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createGateDBridge,bridgeInternals} from '../experiments/tencent-gate-d-preview/server/gate-d-auth-bridge-core.js';

const origin='https://preview.example';
const envId='dramago-v14-preview-d5bhad4950a4';
const subject='synthetic-user-001';
const bearer='synthetic_access_token_1234567890';
function request(path,{body={},csrf,cookie,token=bearer,originHeader=origin}={}){
  const headers={'content-type':'application/json',origin:originHeader,'sec-fetch-site':'same-origin'};
  if(token)headers.authorization=`Bearer ${token}`;
  if(csrf)headers['x-dramago-csrf']=csrf;
  if(cookie)headers.cookie=`${bridgeInternals.COOKIE_NAME}=${cookie}`;
  return new Request(`${origin}${path}`,{method:'POST',headers,body:JSON.stringify(body)});
}
function setup({functionResult,providerExecute,publicOrigin=null}={}){
  const calls=[];
  let tokenIndex=0;
  const fetchImpl=async(url,options)=>{
    calls.push({url,options});
    if(url.includes('/auth/v1/token/introspect'))return Response.json({token_type:'Bearer',client_id:envId,sub:subject,scope:'user sso'});
    const payload=JSON.parse(options.body);
    if(functionResult)return Response.json(functionResult(payload));
    if(payload.action==='fingerprint')return Response.json({ok:true,subject_hash:bridgeInternals.sha256(`dramago-gate-d:${subject}`),access_allowed:true});
    if(payload.action==='authorize')return Response.json({ok:true,authorization_id:'gated_auth_synthetic',max_calls:payload.stages.length});
    if(payload.action==='execute')return Response.json({ok:true,content:'{}',preview_mock:true});
    return Response.json({ok:true,attempt_count:0,attempts:[]});
  };
  return{calls,bridge:createGateDBridge({envId,functionName:'gate-d-preview-control',fetchImpl,providerExecute,publicOrigin,randomToken:()=> `synthetic_csrf_token_${String(++tokenIndex).padStart(12,'0')}`})};
}

test('Gate D bridge verifies the CloudBase user and binds a same-origin CSRF session',async()=>{
  const {bridge,calls}=setup(),response=await bridge.handle(request('/api/session'));
  assert.equal(response.status,200);const body=await response.json();
  assert.equal(body.authenticated,true);assert.equal(body.access_allowed,true);assert.equal(body.csrf_token,'synthetic_csrf_token_000000000001');
  assert.match(response.headers.get('set-cookie'),/__Host-dramago_gate_d_csrf=.*HttpOnly; Secure; SameSite=Strict/u);
  assert.equal(calls.length,2);assert.match(calls[0].url,/token\/introspect/u);assert.match(calls[1].url,/\/v1\/functions\/gate-d-preview-control$/u);
  assert.equal(calls[0].options.headers.Authorization,`Bearer ${bearer}`);assert.equal(calls[1].options.headers.Authorization,`Bearer ${bearer}`);
});

test('ordinary session reads reuse one CSRF token across tabs and explicit sign-in rotation changes it once',async()=>{
  const {bridge}=setup(),first=await bridge.handle(request('/api/session')),one=await first.json();
  const cookie=one.csrf_token;
  const [tabA,tabB]=await Promise.all([
    bridge.handle(request('/api/session',{cookie})),
    bridge.handle(request('/api/session',{cookie}))
  ]);
  const a=await tabA.json(),b=await tabB.json();
  assert.equal(a.csrf_token,cookie);assert.equal(b.csrf_token,cookie);
  assert.match(tabA.headers.get('set-cookie'),new RegExp(`${cookie}.*HttpOnly; Secure; SameSite=Strict`,'u'));
  const rotated=await bridge.handle(request('/api/session',{cookie,body:{rotate_csrf:true}})),changed=await rotated.json();
  assert.notEqual(changed.csrf_token,cookie);
  const stable=await bridge.handle(request('/api/session',{cookie:changed.csrf_token}));
  assert.equal((await stable.json()).csrf_token,changed.csrf_token);
});

test('logout clears the session CSRF cookie and old, forged or cross-site tokens remain rejected',async()=>{
  const {bridge}=setup(),established=await bridge.handle(request('/api/session')),session=await established.json(),token=session.csrf_token;
  let response=await bridge.handle(request('/api/logout',{cookie:token,csrf:token}));
  assert.equal(response.status,200);assert.match(response.headers.get('set-cookie'),/Max-Age=0; HttpOnly; Secure; SameSite=Strict/u);
  response=await bridge.handle(request('/api/inspect',{csrf:token}));
  assert.equal(response.status,403);assert.equal((await response.json()).error,'CSRF_REJECTED');
  response=await bridge.handle(request('/api/inspect',{cookie:token,csrf:'forged_csrf_token_000000000000'}));
  assert.equal(response.status,403);assert.equal((await response.json()).error,'CSRF_REJECTED');
  response=await bridge.handle(request('/api/inspect',{cookie:token,csrf:token,originHeader:'https://evil.example'}));
  assert.equal(response.status,403);assert.equal((await response.json()).error,'ORIGIN_REJECTED');
});

test('Gate D bridge rejects anonymous, cross-origin and missing-CSRF requests before authorization',async()=>{
  const {bridge}=setup();
  let response=await bridge.handle(request('/api/session',{token:''}));assert.equal(response.status,401);assert.equal((await response.json()).error,'AUTH_REQUIRED');
  response=await bridge.handle(request('/api/session',{originHeader:'https://evil.example'}));assert.equal(response.status,403);assert.equal((await response.json()).error,'ORIGIN_REJECTED');
  response=await bridge.handle(request('/api/authorize',{body:{stages:[],models:[]}}));assert.equal(response.status,403);assert.equal((await response.json()).error,'CSRF_REJECTED');
});

test('Gate D bridge forwards only operation metadata and never story or credential fields',async()=>{
  const {bridge,calls}=setup(),csrf='synthetic_csrf_token_123456789012';
  const response=await bridge.handle(request('/api/execute',{csrf,cookie:csrf,body:{authorization_id:'gated_auth_synthetic',request_id:'request_synthetic_123',role:'writer',provider:'deepseek',model:'deepseek-v4-pro',operation:'CREATE',target_scope_type:'full',expected_output_kind:'full'}}));
  assert.equal(response.status,200);const forwarded=JSON.parse(calls.at(-1).options.body);
  assert.deepEqual(forwarded,{action:'execute',authorization_id:'gated_auth_synthetic',request_id:'request_synthetic_123',role:'writer',provider:'deepseek',model:'deepseek-v4-pro',operation:'CREATE',target_scope_type:'full',expected_output_kind:'full'});
  const blocked=await bridge.handle(request('/api/execute',{csrf,cookie:csrf,body:{...forwarded,prompt:'private story'}}));
  assert.equal(blocked.status,400);assert.equal((await blocked.json()).error,'CONTENT_OR_SECRET_NOT_ALLOWED');
});

test('isolated Provider route accepts synthetic content only through the controlled executor',async()=>{
  const received=[];
  const {bridge,calls}=setup({providerExecute:async value=>{
    if(Object.hasOwn(value.body,'api_key'))throw Object.assign(new Error('CLIENT_SECRET_FORBIDDEN'),{code:'CLIENT_SECRET_FORBIDDEN',status:400});
    received.push(value);return{content:'{}',model:value.body.model,usage:null,preview_mock:true};
  }}),csrf='synthetic_csrf_token_123456789012';
  const body={authorization_id:'gated_auth_synthetic',request_id:'request_provider_123',role:'writer',provider:'deepseek',model:'deepseek-v4-pro',
    brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'仅用于合成云端验收。',output_preferences:{target_length:200}},
    context:'合成上下文',source:null,content_plan:null,selected_mechanisms:[],memory:null};
  const response=await bridge.handle(request('/api/provider',{csrf,cookie:csrf,body}));
  assert.equal(response.status,200);assert.equal((await response.json()).preview_mock,true);
  assert.equal(received.length,1);assert.equal(received[0].identity.sub,subject);assert.equal(received[0].body.brief.user_instruction,'仅用于合成云端验收。');
  assert.equal(calls.filter(item=>item.url.includes('/token/introspect')).length,1);
  const rejected=await bridge.handle(request('/api/provider',{csrf,cookie:csrf,body:{...body,api_key:'forbidden'}}));
  assert.equal(rejected.status,400);assert.equal((await rejected.json()).error,'CLIENT_SECRET_FORBIDDEN');
});

test('Provider route is disabled without an explicit controlled executor',async()=>{
  const {bridge}=setup(),csrf='synthetic_csrf_token_123456789012';
  const response=await bridge.handle(request('/api/provider',{csrf,cookie:csrf,body:{}}));
  assert.equal(response.status,503);assert.equal((await response.json()).error,'PROVIDER_CHANNEL_DISABLED');
});

test('Provider 失败只向浏览器返回脱敏诊断元数据',async()=>{
  const diagnostics={finish_reason:'length',has_content:true,content_length:4096,has_reasoning_content:true,
    reasoning_content_length:1200,prompt_tokens:3485,completion_tokens:4096,reasoning_tokens:1200,
    failure_stage:'output_limit',error_code:'PROVIDER_OUTPUT_TRUNCATED',upstream_error_code:'rate_limit_reached',
    retry_after:'17',error_body_truncated:true,raw_content:'forbidden'};
  const {bridge}=setup({providerExecute:async()=>{throw Object.assign(new Error('PROVIDER_OUTPUT_TRUNCATED'),{
    code:'PROVIDER_OUTPUT_TRUNCATED',status:502,diagnostics
  });}}),csrf='synthetic_csrf_token_123456789012';
  const response=await bridge.handle(request('/api/provider',{csrf,cookie:csrf,body:{synthetic:true}}));
  assert.equal(response.status,502);
  const body=await response.json();
  assert.equal(body.error,'PROVIDER_OUTPUT_TRUNCATED');
  assert.equal(body.diagnostics.finish_reason,'length');
  assert.equal(body.diagnostics.reasoning_tokens,1200);
  assert.equal(body.diagnostics.upstream_error_code,'rate_limit_reached');
  assert.equal(body.diagnostics.retry_after,'17');
  assert.equal(body.diagnostics.error_body_truncated,true);
  assert.equal(Object.hasOwn(body.diagnostics,'raw_content'),false);
});

test('Gate D bridge rejects environment and CloudBase function identity mismatches',async()=>{
  const calls=[];
  const bridge=createGateDBridge({envId,functionName:'gate-d-preview-control',fetchImpl:async(url,options)=>{
    calls.push(url);
    if(url.includes('/token/introspect'))return Response.json({token_type:'Bearer',client_id:'another-environment',sub:subject,scope:'user sso'});
    return Response.json({ok:true});
  }});
  let response=await bridge.handle(request('/api/session'));assert.equal(response.status,401);assert.equal((await response.json()).error,'AUTH_INVALID');assert.equal(calls.length,1);
  const mismatch=setup({functionResult:()=>({ok:true,subject_hash:'0'.repeat(64),access_allowed:true})});
  response=await mismatch.bridge.handle(request('/api/session'));assert.equal(response.status,403);assert.equal((await response.json()).error,'IDENTITY_BINDING_MISMATCH');
});

test('Gate D browser adapter uses same-origin bridge and does not expose tokens in request bodies or direct function calls',async()=>{
  const source=await readFile(new URL('../browser-local/tencent-cloudbase-adapter.js',import.meta.url),'utf8');
  assert.match(source,/auth\.getAccessToken\(\)/u);assert.match(source,/authorization:`Bearer \$\{token\}`/u);
  assert.match(source,/bridge\('\/api\/authorize'/u);assert.match(source,/bridge\('\/api\/execute'/u);assert.match(source,/bridge\('\/api\/provider'/u);
  assert.match(source,/navigator\.locks\?\.request/u);assert.match(source,/bridge\('\/api\/logout'/u);
  assert.match(source,/BroadcastChannel/u);assert.match(source,/dramago:auth-changed/u);
  assert.doesNotMatch(source,/app\.callFunction/u);assert.doesNotMatch(source,/body:\s*JSON\.stringify\([^)]*token/u);
});

test('logout has a dedicated POST-only EdgeOne Cloud Function entry',async()=>{
  const source=await readFile(new URL('../experiments/tencent-gate-d-preview/cloud-functions/api/logout.js',import.meta.url),'utf8');
  assert.match(source,/export function onRequestPost\(\{request,env\}\)/u);
  assert.match(source,/handleGateDRequest\(request,env\)/u);
  assert.doesNotMatch(source,/onRequestGet/u);
});

test('provider has a dedicated POST-only EdgeOne Cloud Function entry',async()=>{
  const source=await readFile(new URL('../experiments/tencent-gate-d-preview/cloud-functions/api/provider.js',import.meta.url),'utf8');
  assert.match(source,/export function onRequestPost\(\{request,env\}\)/u);
  assert.match(source,/handleGateDRequest\(request,env\)/u);
  assert.doesNotMatch(source,/onRequestGet/u);
});

test('provider runtime keeps paid_smoke locked until a separate explicit deployment gate is present',async()=>{
  const {providerRuntimeInternals}=await import('../experiments/tencent-gate-d-preview/server/gate-d-auth-bridge.js');
  assert.equal(providerRuntimeInternals.providerMode({}),'preview_mock');
  assert.equal(providerRuntimeInternals.providerMode({DRAMAGO_PROVIDER_EXECUTION_MODE:'paid_smoke'}),'preview_mock');
  assert.equal(providerRuntimeInternals.providerMode({DRAMAGO_PROVIDER_EXECUTION_MODE:'paid_smoke',DRAMAGO_PAID_SMOKE_UNLOCK:'approved'}),'paid');
  assert.throws(()=>providerRuntimeInternals.providerMode({DRAMAGO_PROVIDER_EXECUTION_MODE:'paid'}),error=>error.code==='PROVIDER_CHANNEL_DISABLED');
  assert.equal(providerRuntimeInternals.PROVIDER_PAID_SMOKE_UNLOCK_ENV,'DRAMAGO_PAID_SMOKE_UNLOCK');
  assert.deepEqual(providerRuntimeInternals.PROVIDER_SECRET_ENV,{
    deepseek:'DRAMAGO_TEST_DEEPSEEK_API_KEY',zhipu:'DRAMAGO_TEST_ZHIPU_API_KEY',
    qwen_bailian:'DRAMAGO_TEST_QWEN_API_KEY',siliconflow:'DRAMAGO_TEST_SILICONFLOW_API_KEY',openrouter:'DRAMAGO_TEST_OPENROUTER_API_KEY'
  });
});

test('Gate D bridge source contains no request logging or embedded administrator credential',async()=>{
  const source=await readFile(new URL('../experiments/tencent-gate-d-preview/server/gate-d-auth-bridge-core.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/console\.(?:log|warn|error)/u);assert.doesNotMatch(source,/(?:secretId|secretKey|TCB_SECRET|TENCENTCLOUD_SECRET)/u);
});

test('an exact configured public origin survives gateway Host rewriting without enabling real AI',async()=>{
  const publicOrigin='https://dramago.cc';
  const disabled=setup(),denied=await disabled.bridge.handle(request('/api/session',{originHeader:publicOrigin}));
  assert.equal(denied.status,403);assert.equal(disabled.calls.length,0);
  const {bridge,calls}=setup({publicOrigin});
  const response=await bridge.handle(request('/api/session',{originHeader:publicOrigin})),session=await response.json();
  assert.equal(response.status,200);assert.equal(session.authenticated,true);
  assert.equal(session.ai_execution_mode,'preview_mock');assert.equal(session.real_ai_enabled,false);
  assert.match(response.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Strict/u);
  const authorized=await bridge.handle(request('/api/authorize',{originHeader:publicOrigin,cookie:session.csrf_token,csrf:session.csrf_token,
    body:{stages:['writer'],models:[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}],confirm_cost:true,confirm_disclosure:true}}));
  assert.equal(authorized.status,200);assert.equal(JSON.parse(calls.at(-1).options.body).action,'authorize');
});

test('public-domain lookalikes, sibling hosts, cross-site requests and invalid CSRF stay rejected',async()=>{
  const {bridge,calls}=setup({publicOrigin:'https://dramago.cc'});
  for(const originHeader of ['https://dramago.cc.evil.example','https://www.dramago.cc','https://evil-dramago.cc',
    'http://dramago.cc','https://dramago.cc:8443','https://dramago.cc/','https://user@dramago.cc','null']){
    const response=await bridge.handle(request('/api/session',{originHeader}));
    assert.equal(response.status,403,originHeader);assert.equal((await response.json()).error,'ORIGIN_REJECTED');
  }
  const sameSite=request('/api/session',{originHeader:'https://dramago.cc'});sameSite.headers.set('sec-fetch-site','same-site');
  assert.equal((await bridge.handle(sameSite)).status,403);assert.equal(calls.length,0);
  const anonymous=await bridge.handle(request('/api/session',{originHeader:'https://dramago.cc',token:''}));
  assert.equal(anonymous.status,401);assert.equal(calls.length,0);
  const rejected=await bridge.handle(request('/api/authorize',{originHeader:'https://dramago.cc',
    cookie:'synthetic_csrf_token_123456789012',csrf:'forged_csrf_token_123456789012'}));
  assert.equal(rejected.status,403);assert.equal((await rejected.json()).error,'CSRF_REJECTED');
  assert.equal(calls.length,1); // Identity introspection only; no authorization or model execution.
});

test('public-origin configuration refuses wildcard, non-HTTPS, credential, path and ambiguous values',()=>{
  for(const publicOrigin of ['*','https://*.dramago.cc','http://dramago.cc','https://dramago.cc/',
    'https://dramago.cc/path','https://dramago.cc?debug=1','https://dramago.cc#fragment',
    'https://user:password@dramago.cc','https://dramago.cc:8443','https://dramago.cc:443',
    ' https://dramago.cc','https://dramago.cc\n',true,['https://dramago.cc']]){
    assert.throws(()=>setup({publicOrigin}),/INVALID_PUBLIC_ORIGIN/u,String(publicOrigin));
  }
});

test('every protected route receives the server public-origin setting',async()=>{
  for(const name of ['authorize','execute','fingerprint','inspect','logout','provider','session']){
    const route=await import(new URL(`../experiments/tencent-gate-d-preview/cloud-functions/api/${name}.js`,import.meta.url));
    assert.throws(()=>route.onRequestPost({request:request(`/api/${name}`),env:{DRAMAGO_PUBLIC_ORIGIN:'http://dramago.cc'}}),
      /INVALID_PUBLIC_ORIGIN/u,name);
  }
});
