import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,providerInput,writerContent} from './helpers/tencent-web-fixture.mjs';
import {createWebFunctionHandler} from '../experiments/tencent-web-function/handler.mjs';
import {adapterFixture} from './helpers/tencent-adapter-fixture.mjs';
import {contentSecurityPolicy} from '../experiments/tencent-web-function/server.mjs';
import {createHash} from 'node:crypto';

const consent={stages:['writer'],models:[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}],execution_mode:'byok',confirm_cost:true,confirm_disclosure:true};
async function authorized(f){const session=await(await f.call('/api/session')).json();assert.equal(session.ai_execution_mode,'byok');assert.match(session.subject_hash,/^[a-f0-9]{64}$/);assert.equal((await f.call('/api/authorize',{csrf:session.csrf_token,body:consent})).status,200);return session.csrf_token;}

test('public BYOK requires deliberate Web configuration and never enables EdgeOne implicitly',()=>{
  assert.throws(()=>createWebFunctionHandler({env:{DRAMAGO_PROVIDER_EXECUTION_MODE:'byok'}}),/BYOK_DISABLED/);
  assert.throws(()=>createWebFunctionHandler({env:{DRAMAGO_PROVIDER_EXECUTION_MODE:'byok',DRAMAGO_BYOK_ENABLED:'approved'}}),/PUBLIC_ORIGIN_REQUIRED/);
});

test('temporary key travels only to the selected provider after own-account consent',async()=>{
  const sent=[];const f=fixture({mode:'byok',providerFetch:async(url,options)=>{sent.push({url,options});return Response.json({choices:[{message:{content:writerContent},finish_reason:'stop'}]});}});
  const csrf=await authorized(f),body=providerInput({execution_mode:'byok'}),temporaryKey='synthetic-user-key-only-provider';
  assert.equal((await f.call('/api/provider',{csrf,body})).status,400);
  assert.equal((await f.call('/api/provider',{csrf,body,temporaryKey,accessToken:'another-user-access-token'})).status,403);
  assert.equal((await f.call('/api/provider',{csrf,body,temporaryKey,origin:'https://evil.example'})).status,403);
  assert.equal(f.providerCalls,0);
  const result=await f.call('/api/provider',{csrf,body,temporaryKey});assert.equal(result.status,200);
  assert.equal(sent[0].url,'https://api.deepseek.com/chat/completions');
  assert.equal(new Headers(sent[0].options.headers).get('authorization'),'Bearer '+temporaryKey);
  assert.equal(sent[0].options.redirect,'error');
  assert.ok(!JSON.stringify(f.audit).includes(temporaryKey));assert.ok(!JSON.stringify(f.audit).includes('本地合成验证'));
  assert.ok(!(await result.text()).includes(temporaryKey));
  assert.equal((await f.call('/api/provider',{csrf,body,temporaryKey})).status,409);assert.equal(f.providerCalls,1);
  await f.call('/api/logout',{csrf});assert.equal((await f.call('/api/provider',{csrf,body:providerInput({execution_mode:'byok',request_id:'after-logout-synthetic'}),temporaryKey})).status,403);
});

test('keys in the payload, preset override, and keys in preview are rejected',async()=>{
  const f=fixture({mode:'byok'}),csrf=await authorized(f);
  for(const extra of [{api_key:'body-secret'},{endpoint:'http://127.0.0.1/private'},{headers:{authorization:'body-secret'}}]){
    assert.equal((await f.call('/api/provider',{csrf,temporaryKey:'synthetic-key',body:providerInput({execution_mode:'byok',...extra})})).status,400);
  }
  assert.equal(f.providerCalls,0);assert.equal(f.attempts.size,0);
  const preview=fixture(),s=await(await preview.call('/api/session')).json();
  assert.equal((await preview.call('/api/provider',{csrf:s.csrf_token,temporaryKey:'synthetic-key',body:providerInput()})).status,400);
});

test('adapter forwards ephemeral key only in the Web BYOK request header',async()=>{
  const calls=[];const adapter=await adapterFixture({profile:'web_function',fetchImpl:async(path,options)=>{calls.push({path,options});return Response.json({ok:true,authenticated:true,ai_execution_mode:'byok',csrf_token:'synthetic-csrf'});}});
  await adapter.http('/auth/session');await adapter.providerPreview({execution_mode:'byok',request_id:'synthetic-byok-request'},{temporaryKey:'synthetic-ephemeral-key'});
  assert.equal(calls[1].options.headers['x-dramago-provider-key'],'synthetic-ephemeral-key');assert.ok(!calls[1].options.body.includes('synthetic-ephemeral-key'));
  const edge=await adapterFixture({profile:'edgeone',fetchImpl:async()=>Response.json({ok:true,authenticated:true,csrf_token:'synthetic-csrf'})});
  assert.throws(()=>edge.providerPreview({execution_mode:'byok'},{temporaryKey:'synthetic-ephemeral-key'}),/BYOK_WEB_ONLY/);
});

test('provider-reflected strings cannot turn diagnostics into a secret log',async()=>{
  const temporaryKey='synthetic-reflected-secret';
  const f=fixture({mode:'byok',providerFetch:async()=>Response.json({error:{code:temporaryKey,message:temporaryKey}},{status:401,headers:{'retry-after':temporaryKey}})});
  const csrf=await authorized(f),response=await f.call('/api/provider',{csrf,temporaryKey,body:providerInput({execution_mode:'byok'})});
  assert.equal(response.status,502);assert.ok(!JSON.stringify(f.audit).includes(temporaryKey));assert.ok(!(await response.text()).includes(temporaryKey));
  const success=fixture({mode:'byok',providerFetch:async()=>Response.json({choices:[{finish_reason:temporaryKey,message:{content:writerContent}}]})});
  const successCsrf=await authorized(success);await success.call('/api/provider',{csrf:successCsrf,temporaryKey,body:providerInput({execution_mode:'byok'})});
  assert.ok(!JSON.stringify(success.audit).includes(temporaryKey));
});

test('page policy pins inline configuration and disallows arbitrary scripts and external form submissions',()=>{
  const source='window.config={safe:true};',policy=contentSecurityPolicy(`<script>${source}</script><script src="/local.js"></script>`);
  assert.ok(policy.includes("'sha256-"+createHash('sha256').update(source).digest('base64')+"'"));
  assert.ok(policy.includes("form-action 'self'"));assert.ok(policy.includes("frame-ancestors 'none'"));
  assert.ok(!policy.includes("script-src 'self' 'unsafe-inline'"));assert.ok(!policy.includes("'unsafe-eval'"));assert.ok(policy.includes("'wasm-unsafe-eval'"));assert.ok(!policy.includes('https://static.cloudbase.net'));
});

test('one account cannot fill the global authorization pool',async()=>{
  const f=fixture({mode:'byok',freshGrants:true}),csrf=(await(await f.call('/api/session')).json()).csrf_token;
  const statuses=[];
  for(let i=0;i<12;i++)statuses.push((await f.call('/api/authorize',{csrf,body:consent})).status);
  assert.ok(statuses.includes(429));assert.equal(statuses.filter(s=>s===200).length,8);
  assert.equal(f.audit.filter(row=>row.action==='authorize').length,8);
  assert.equal((await f.call('/api/authorize',{csrf,body:consent,accessToken:'another-user-access-token'})).status,200);
});

test('provider concurrency is bounded per account and capacity returns after completion',async()=>{
  const releases=[];const f=fixture({mode:'byok',providerFetch:async()=>{if(releases.length<2)await new Promise(resolve=>releases.push(resolve));return Response.json({choices:[{finish_reason:'stop',message:{content:writerContent}}]});}});
  const csrf=await authorized(f),temporaryKey='synthetic-concurrency-key';
  const first=f.call('/api/provider',{csrf,temporaryKey,body:providerInput({execution_mode:'byok',request_id:'request_concurrent_one'})});
  const second=f.call('/api/provider',{csrf,temporaryKey,body:providerInput({execution_mode:'byok',request_id:'request_concurrent_two'})});
  while(releases.length<2)await new Promise(resolve=>setTimeout(resolve,1));
  try{const third=await f.call('/api/provider',{csrf,temporaryKey,body:providerInput({execution_mode:'byok',request_id:'request_concurrent_three'})});assert.equal(third.status,429);assert.equal(f.providerCalls,2);}
  finally{releases.forEach(resolve=>resolve());await Promise.all([first,second]);}
  const after=await f.call('/api/provider',{csrf,temporaryKey,body:providerInput({execution_mode:'byok',request_id:'request_concurrent_after'})});
  assert.equal(after.status,200);
});
