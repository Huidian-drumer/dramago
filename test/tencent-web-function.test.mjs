import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fixture,localServer,providerInput,writerContent} from './helpers/tencent-web-fixture.mjs';
import {createProviderChannel} from '../experiments/tencent-gate-d-preview/server/gate-d-provider-channel-core.js';
import {createWebFunctionHandler,WEB_PROVIDER_TIMEOUT_MS,WEB_REQUEST_TIMEOUT_MS} from '../experiments/tencent-web-function/handler.mjs';
import {adapterFixture} from './helpers/tencent-adapter-fixture.mjs';

test('Web runtime exposes a separate 180-second profile while the EdgeOne default remains capped',()=>{
  const store={claim:async()=>({claimed:true}),markSent:async()=>{},finish:async()=>{}};
  assert.equal(WEB_PROVIDER_TIMEOUT_MS,180000);assert.ok(WEB_REQUEST_TIMEOUT_MS>WEB_PROVIDER_TIMEOUT_MS);
  assert.doesNotThrow(()=>createProviderChannel({...store,runtimeProfile:'web_function',timeoutMs:180000}));
  assert.throws(()=>createProviderChannel({...store,timeoutMs:180000}),/INVALID_PROVIDER_TIMEOUT/);
  assert.throws(()=>createProviderChannel({...store,runtimeProfile:'web_function',timeoutMs:180001}),/INVALID_PROVIDER_TIMEOUT/);
  assert.throws(()=>createProviderChannel({...store,runtimeProfile:'unverified',timeoutMs:180000}),/INVALID_PROVIDER_RUNTIME/);
});

test('Web preview uses the existing identity/CSRF/attempt chain and never contacts a real provider',async()=>{
  const f=fixture(),session=await(await f.call('/api/session')).json();
  const response=await f.call('/api/provider',{csrf:session.csrf_token,body:providerInput()}),result=await response.json();
  assert.equal(response.status,200);assert.equal(result.preview_mock,true);assert.equal(f.providerCalls,0);
  assert.equal(f.attempts.get(providerInput().request_id).status,'succeeded');
  assert.deepEqual(f.audit.slice(-3).map(row=>row.action),['provider_claim','provider_mark_sent','provider_finish']);
  const duplicate=await f.call('/api/provider',{csrf:session.csrf_token,body:providerInput()});
  assert.equal(duplicate.status,409);assert.equal(f.providerCalls,0);
  assert.ok(!JSON.stringify(f.audit).includes('本地合成验证'));
});

test('Web runtime still rejects anonymous, cross-origin and client-key requests before execution',async()=>{
  const f=fixture();
  assert.equal((await f.call('/api/provider',{authenticated:false,body:providerInput()})).status,401);
  assert.equal((await f.call('/api/provider',{origin:'https://evil.example',body:providerInput()})).status,403);
  const session=await(await f.call('/api/session')).json();
  const rejected=await f.call('/api/provider',{csrf:session.csrf_token,body:providerInput({api_key:'must-not-send'})});
  assert.equal(rejected.status,400);assert.equal((await rejected.json()).error,'CLIENT_SECRET_FORBIDDEN');
  assert.equal(f.attempts.size,0);assert.equal(f.providerCalls,0);
});

test('headers received followed by a body timeout is outcome_unknown, with no retry or sensitive diagnostics',async()=>{
  const f=fixture({mode:'paid_smoke',providerFetch:async()=>new Response(new ReadableStream({
    start(controller){controller.error(new DOMException('sensitive body timeout','TimeoutError'));}
  }))});
  const session=await(await f.call('/api/session')).json();
  const response=await f.call('/api/provider',{csrf:session.csrf_token,body:providerInput()});
  assert.equal(response.status,504);assert.equal((await response.json()).error,'PROVIDER_TIMEOUT');
  const attempt=f.attempts.get(providerInput().request_id);
  assert.equal(attempt.status,'outcome_unknown');assert.equal(attempt.diagnostics.failure_stage,'response_body');
  assert.equal(f.providerCalls,1);assert.ok(!JSON.stringify(f.audit).includes('sensitive body timeout'));
});

test('Web upstream 429 stays a deterministic failure and only records safe metadata',async()=>{
  const f=fixture({mode:'paid_smoke',providerFetch:async()=>Response.json({error:{code:'rate_limit_reached',message:'private account detail'}},
    {status:429,headers:{'retry-after':'5'}})});
  const session=await(await f.call('/api/session')).json();
  const response=await f.call('/api/provider',{csrf:session.csrf_token,body:providerInput()});
  assert.equal(response.status,502);assert.equal(f.attempts.get(providerInput().request_id).status,'failed');
  assert.equal(f.providerCalls,1);assert.ok(!JSON.stringify(f.audit).includes('private account detail'));
});

test('HTTP server serves only the static allowlist and keeps backend code, config and logs private',async()=>{
  const f=fixture(),app=await localServer(f,path.resolve('experiments/tencent-gate-d-preview/server'));
  try{
    for(const name of ['/server.mjs','/gate-d-auth-bridge.js','/server/gate-d-auth-bridge.js','/edgeone.json','/.env','/reports/log']){
      assert.equal((await fetch(app.origin+name)).status,404,name);
    }
    const wrongMethod=await fetch(app.origin+'/api/session');assert.equal(wrongMethod.status,405);
    assert.equal(f.cloudCalls,0);
  }finally{await app.close();}
});

test('Web smoke mode has no new way to unlock paid execution',()=>{
  assert.equal(createWebFunctionHandler({}).executionMode,'preview_mock');
  assert.equal(createWebFunctionHandler({env:{DRAMAGO_PROVIDER_EXECUTION_MODE:'paid_smoke'}}).executionMode,'preview_mock');
  assert.equal(createWebFunctionHandler({env:{DRAMAGO_PAID_WORKBENCH_ENABLED:'approved'}}).executionMode,'preview_mock');
  assert.throws(()=>createWebFunctionHandler({env:{DRAMAGO_PROVIDER_EXECUTION_MODE:'paid_smoke',DRAMAGO_PAID_SMOKE_UNLOCK:'approved',DRAMAGO_PAID_WORKBENCH_ENABLED:'approved'}}),/WORKBENCH_PROVIDER_REQUIRED/u);
  assert.throws(()=>createWebFunctionHandler({env:{DRAMAGO_PROVIDER_EXECUTION_MODE:'paid'}}),/PROVIDER_CHANNEL_DISABLED/);
});

test('real workbench requires current consent from the same account before calling the model',async()=>{
  const f=fixture({mode:'paid_smoke',workbenchPaid:true,providerFetch:async()=>Response.json({
    choices:[{finish_reason:'stop',message:{content:writerContent}}]
  })});
  const session=await(await f.call('/api/session')).json();
  assert.equal(session.ai_execution_mode,'paid_smoke');
  assert.equal(session.real_ai_enabled,true);
  assert.deepEqual(session.available_providers,['deepseek']);
  const csrf=session.csrf_token;
  const liveBody=providerInput({execution_mode:'paid_smoke'});
  const authorization={stages:['writer'],models:[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}],
    execution_mode:'paid_smoke',confirm_cost:true,confirm_disclosure:true};
  assert.equal((await f.call('/api/provider',{csrf,body:providerInput()})).status,409);
  assert.equal((await f.call('/api/provider',{csrf,body:liveBody})).status,403);
  assert.equal((await f.call('/api/authorize',{csrf,body:{...authorization,confirm_cost:false}})).status,403);
  assert.equal((await f.call('/api/authorize',{csrf,body:{...authorization,execution_mode:'preview_mock'}})).status,409);
  assert.equal((await f.call('/api/authorize',{csrf,body:{...authorization,models:[{role:'writer',provider:'zhipu',model:'glm-4.7'}]}})).status,409);
  assert.equal(f.providerCalls,0);
  assert.equal(f.audit.filter(event=>event.action==='authorize').length,0);
  assert.equal((await f.call('/api/authorize',{csrf,body:authorization})).status,200);
  assert.equal((await f.call('/api/provider',{csrf,body:liveBody,accessToken:'different-synthetic-access-token'})).status,403);
  assert.equal(f.providerCalls,0);
  const sent=await f.call('/api/provider',{csrf,body:liveBody});
  assert.equal(sent.status,200);
  assert.equal((await sent.json()).content,writerContent);
  assert.equal((await f.call('/api/provider',{csrf,body:liveBody})).status,409);
  assert.equal((await f.call('/api/logout',{csrf})).status,200);
  assert.equal((await f.call('/api/provider',{csrf,body:{...liveBody,request_id:'another-request-after-logout'}})).status,403);
  assert.equal(f.providerCalls,1);
});

test('shipped adapter waits through Web long tasks while EdgeOne and unknown profiles keep their limits',async()=>{
  for(const [profile,expected]of [[undefined,120000],['edgeone',120000],['unverified',120000],['web_function',330000]]){
    const waits=[],calls=[];
    const adapter=await adapterFixture({profile,abortSignal:{timeout:ms=>{waits.push(ms);return undefined;}},
      fetchImpl:async(route,options)=>{calls.push({route,options});return Response.json({ok:true,authenticated:true,csrf_token:'synthetic-csrf'});}});
    await adapter.http('/auth/session');await adapter.providerPreview({request_id:'synthetic-preview'});
    await adapter.http('/proxy/ai',{brief:{operation:'CREATE'}});
    assert.deepEqual(waits,[30000,expected,expected]);
    assert.equal(calls[1].options.headers['x-dramago-csrf'],'synthetic-csrf');
    assert.equal(calls[1].options.credentials,'same-origin');assert.equal(calls[1].options.redirect,'error');
    assert.throws(()=>adapter.providerPreview({api_key:'must-not-send'}),/BYOK_EDGE_PRIVACY_NOT_VERIFIED/);
    assert.equal(calls.length,3);
  }
});
