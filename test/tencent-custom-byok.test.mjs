import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {createWebFunctionHandler} from '../experiments/tencent-web-function/handler.mjs';
import {createSafeCustomTransport} from '../experiments/tencent-web-function/safe-custom-transport.mjs';

const require=createRequire(import.meta.url),control=require('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js');
const origin='https://dramago.cc',endpoint='https://llm.example.com/v1/chat/completions',otherEndpoint='https://other.example.com/v1/chat/completions';
const key='synthetic-custom-key-only',model='organization/custom-model:version',tokenA='synthetic_access_token_custom_account_a',tokenB='synthetic_access_token_custom_account_b';
const hash=value=>createHash('sha256').update(value).digest('hex');
const authorization=(extra={})=>({execution_mode:'byok',stages:['writer'],models:[{role:'writer',provider:'custom',model,endpoint}],confirm_cost:true,confirm_disclosure:true,...extra});
const input=(authorization_id,extra={})=>({authorization_id,request_id:'request_custom_byok_12345',execution_mode:'byok',role:'writer',provider:'custom',model,
  confirm_cost:true,confirm_disclosure:true,brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'虚构的自定义模型测试文字。',output_preferences:{target_length:100}},...extra});
function fixture({enabled=true,mode='byok',customFetch,authorizeWait=null,cloudExpiry=60000}={}){
  const audit=[],transports=[],grants=new Map(),attempts=new Map();let counter=0,presetCalls=0;
  const env={DRAMAGO_PUBLIC_ORIGIN:origin,DRAMAGO_PROVIDER_EXECUTION_MODE:mode,
    ...(mode==='byok'?{DRAMAGO_BYOK_ENABLED:'approved'}:{}),...(enabled?{DRAMAGO_CUSTOM_PROVIDER_ENABLED:'approved'}:{})};
  const handler=createWebFunctionHandler({env,customFetch:customFetch||(async(url,options)=>{transports.push({url,options});return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({title:'合成结果',output_kind:'full',content:'自定义接口返回的虚构正文。'})}}]});}),
    providerFetch:async()=>{presetCalls++;throw Error('UNEXPECTED_UNRESTRICTED_PROVIDER_FETCH');},
    cloudFetch:async(url,options)=>{
      const subject=new Headers(options.headers).get('authorization')===`Bearer ${tokenA}`?'account-a':'account-b';
      if(url.includes('/token/introspect'))return Response.json({token_type:'Bearer',client_id:'dramago-v14-preview-d5bhad4950a4',sub:subject});
      const body=JSON.parse(options.body);audit.push(body);
      if(body.action==='fingerprint')return Response.json({ok:true,subject_hash:hash(`dramago-gate-d:${subject}`),access_allowed:true});
      if(body.action==='authorize'){
        try{const checked=control.validateAuthorization(body);if(authorizeWait)await authorizeWait;const authorization_id=`authorization_custom_grant_${++counter}`;grants.set(authorization_id,{...checked,subject,used:new Set()});return Response.json({ok:true,authorization_id,expires_at:Date.now()+cloudExpiry});}
        catch(e){return Response.json({ok:false,error:e.code||'AUTHORIZATION_SCOPE_INVALID'});}
      }
      if(body.action==='provider_claim'){
        let checked;try{checked=control.validateProviderClaim(body);}catch(e){return Response.json({ok:false,error:e.code});}
        const grant=grants.get(body.authorization_id),requestKey=`${subject}:${body.request_id}`;
        if(!grant||grant.subject!==subject||!grant.targets.includes(checked.target)||grant.used.has(body.role))return Response.json({ok:false,error:'AUTHORIZATION_SCOPE_INVALID'});
        if(attempts.has(requestKey))return Response.json({ok:true,claimed:false});
        grant.used.add(body.role);attempts.set(requestKey,{...body,status:'prepared'});return Response.json({ok:true,claimed:true});
      }
      if(body.action==='provider_mark_sent')attempts.get(`${subject}:${body.request_id}`).status='sent';
      if(body.action==='provider_finish')Object.assign(attempts.get(`${subject}:${body.request_id}`),body);
      return Response.json({ok:true});
    }});
  const call=(path,{body={},csrf,token=tokenA,temporaryKey=undefined,authenticated=true,requestOrigin=origin}={})=>handler.handle(new Request(origin+path,{method:'POST',headers:{'content-type':'application/json',origin:requestOrigin,'sec-fetch-site':'same-origin',
    ...(authenticated?{authorization:`Bearer ${token}`} :{}),...(csrf?{cookie:`__Host-dramago_gate_d_csrf=${csrf}`,'x-dramago-csrf':csrf}:{}),...(temporaryKey!==undefined?{'x-dramago-provider-key':temporaryKey}:{})},body:JSON.stringify(body)}));
  const session=async(token=tokenA)=>(await call('/api/session',{token})).json();
  const authorize=async(csrf,extra={},token=tokenA)=>{const response=await call('/api/authorize',{csrf,body:authorization(extra),token});return{response,data:await response.json()};};
  return{call,session,authorize,audit,transports,attempts,get presetCalls(){return presetCalls;}};
}

test('custom availability requires the independent Web BYOK flag and never appears in preview or flag-off sessions',async()=>{
  for(const configuration of [{enabled:false},{mode:'preview_mock'}]){
    const f=fixture(configuration),session=await f.session();assert.ok(!session.available_providers?.includes('custom'));
    const r=await f.authorize(session.csrf_token);assert.equal(r.response.ok,false);assert.equal(f.transports.length,0);assert.equal(f.presetCalls,0);
  }
  const f=fixture(),session=await f.session();assert.ok(session.available_providers.includes('custom'));
});

test('custom consent canonicalizes the endpoint, sends only its hash to CloudBase, and uses only the dedicated transport',async()=>{
  const f=fixture(),session=await f.session(),granted=await f.authorize(session.csrf_token,{models:[{role:'writer',provider:'custom',model,endpoint:'https://LLM.EXAMPLE.COM:443/v1/chat/completions'}]});
  assert.equal(granted.response.status,200);const forwarded=f.audit.find(row=>row.action==='authorize');
  assert.deepEqual(forwarded.models,[{role:'writer',provider:'custom',model,endpoint_hash:hash(endpoint)}]);
  const response=await f.call('/api/provider',{csrf:session.csrf_token,body:input(granted.data.authorization_id),temporaryKey:key});assert.equal(response.status,200);assert.equal((await response.json()).model,model);
  assert.equal(f.transports.length,1);assert.equal(f.transports[0].url,endpoint);assert.equal(new Headers(f.transports[0].options.headers).get('authorization'),`Bearer ${key}`);
  assert.deepEqual([...new Headers(f.transports[0].options.headers).keys()].sort(),['authorization','content-type']);assert.equal(f.presetCalls,0);
  const claim=f.audit.find(row=>row.action==='provider_claim');assert.equal(claim.endpoint_hash,hash(endpoint));assert.equal(claim.target,`writer:custom:${model}:${hash(endpoint)}`);
  assert.ok(!JSON.stringify(f.audit).includes('https://'));assert.ok(!JSON.stringify(f.audit).includes(key));assert.ok(!JSON.stringify(f.audit).includes('虚构的自定义模型测试文字'));
});

test('changed endpoints require a fresh grant and neither model changes nor client routing overrides can reuse consent',async()=>{
  const f=fixture(),session=await f.session(),one=await f.authorize(session.csrf_token),two=await f.authorize(session.csrf_token,{models:[{role:'writer',provider:'custom',model,endpoint:otherEndpoint}]});
  assert.equal(one.response.status,200);assert.equal(two.response.status,200);
  for(const field of ['endpoint','url','messages','headers','endpoint_hash']){
    const response=await f.call('/api/provider',{csrf:session.csrf_token,body:input(one.data.authorization_id,{[field]:field==='headers'?{}:null}),temporaryKey:key});assert.equal(response.status,400,field);
  }
  for(const extra of [{model:'another-model'},{role:'planner'}]){
    const response=await f.call('/api/provider',{csrf:session.csrf_token,body:input(one.data.authorization_id,extra),temporaryKey:key});assert.equal(response.status,403);
  }
  assert.equal(f.transports.length,0);
  for(const [i,grant]of [one,two].entries())assert.equal((await f.call('/api/provider',{csrf:session.csrf_token,body:input(grant.data.authorization_id,{request_id:`request_custom_endpoint_${i}`}),temporaryKey:key})).status,200);
  assert.deepEqual(f.transports.map(row=>row.url),[endpoint,otherEndpoint]);
  const targets=f.audit.filter(row=>row.action==='provider_claim').map(row=>row.target);assert.notEqual(targets[0],targets[1]);
});

test('custom authorization rejects incomplete consent, stage mismatches, unsafe URLs and client header/hash substitutions',async()=>{
  const f=fixture(),session=await f.session();
  for(const extra of [{confirm_cost:false},{confirm_disclosure:false},{stages:['validator']},{models:[{role:'writer',provider:'custom',model}]},
    ...['http://llm.example.com/v1','https://169.254.169.254/v1','https://user:key@llm.example.com/v1','https://llm.example.com/v1?key=secret'].map(endpoint=>({models:[{role:'writer',provider:'custom',model,endpoint}]})),
    ...['headers','endpoint_hash','url','messages'].map(field=>({models:[{role:'writer',provider:'custom',model,endpoint,[field]:field==='headers'?{authorization:'secret-header'}:'caller-controlled'}]}))]){
    const grant=await f.authorize(session.csrf_token,extra);assert.equal(grant.response.ok,false);
  }
  assert.equal(f.transports.length,0);assert.equal(f.presetCalls,0);assert.ok(!JSON.stringify(f.audit).includes('secret-header'));assert.ok(!JSON.stringify(f.audit).includes('169.254.169.254'));
});

test('DNS and transport start only after identity, CSRF, same-account consent and header-key validation',async()=>{
  let dnsCalls=0;const customFetch=createSafeCustomTransport({resolveAll:async()=>{dnsCalls++;return[{address:'127.0.0.1',family:4}];},request:()=>assert.fail('private DNS must never connect')});
  const f=fixture({customFetch}),session=await f.session(),grant=await f.authorize(session.csrf_token);assert.equal(grant.response.status,200);assert.equal(dnsCalls,0);
  for(const options of [{authenticated:false},{csrf:undefined},{token:tokenB},{temporaryKey:undefined},{requestOrigin:'https://evil.example'}]){
    const response=await f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grant.data.authorization_id),...options});assert.equal(response.ok,false);assert.equal(dnsCalls,0);
  }
  const response=await f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grant.data.authorization_id)});assert.equal(response.ok,false);assert.equal(dnsCalls,1);
});

test('body credentials and client-selected transport metadata never reach custom transport or CloudBase claims',async()=>{
  const f=fixture(),session=await f.session(),grant=await f.authorize(session.csrf_token);assert.equal(grant.response.status,200);
  const response=await f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grant.data.authorization_id,{api_key:'do-not-forward-body-secret'})});assert.equal(response.status,400);assert.equal(f.transports.length,0);assert.equal(f.audit.filter(row=>row.action==='provider_claim').length,0);
  assert.ok(!JSON.stringify(f.audit).includes('do-not-forward-body-secret'));
});

test('logout revokes custom grants and a late authorization response cannot restore a revoked grant',async()=>{
  const f=fixture(),session=await f.session(),grant=await f.authorize(session.csrf_token);assert.equal(grant.response.status,200);
  assert.equal((await f.call('/api/logout',{csrf:session.csrf_token})).status,200);
  assert.equal((await f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grant.data.authorization_id)})).status,403);assert.equal(f.transports.length,0);
  let release;const gate=new Promise(resolve=>release=resolve),late=fixture({authorizeWait:gate}),lateSession=await late.session(),pending=late.authorize(lateSession.csrf_token);
  while(!late.audit.some(row=>row.action==='authorize'))await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal((await late.call('/api/logout',{csrf:lateSession.csrf_token})).status,200);release();const old=await pending;
  assert.equal(old.response.status,403);assert.equal(old.data.error,'WORKBENCH_AUTHORIZATION_REQUIRED');
  assert.equal(late.transports.length,0);
});

test('custom endpoint grants expire within the BFF TTL even when CloudBase grants a longer lifetime',async t=>{
  let time=Date.now();t.mock.method(Date,'now',()=>time);
  const f=fixture({cloudExpiry:60*60*1000}),session=await f.session(),grant=await f.authorize(session.csrf_token);assert.equal(grant.response.status,200);time+=20*60*1000+1;
  assert.equal((await f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grant.data.authorization_id)})).status,403);assert.equal(f.transports.length,0);
});

test('custom authorization retains account grant budgets and a different account gets an independent budget',async()=>{
  const f=fixture(),session=await f.session();for(let i=0;i<8;i++)assert.equal((await f.authorize(session.csrf_token)).response.status,200);
  assert.equal((await f.authorize(session.csrf_token)).response.status,429);const other=await f.session(tokenB);assert.equal((await f.authorize(other.csrf_token,{},tokenB)).response.status,200);assert.equal(f.transports.length,0);
});

test('custom transport errors return safe codes without endpoint, key or upstream body diagnostics',async()=>{
  const f=fixture({customFetch:async()=>{throw Object.assign(Error(`untrusted ${endpoint} ${key}`),{code:'NETWORK_ERROR',status:504,outcomeUnknown:true});}}),session=await f.session(),grant=await f.authorize(session.csrf_token);assert.equal(grant.response.status,200);
  const response=await f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grant.data.authorization_id)}),text=await response.text();assert.equal(response.status,504);assert.match(text,/NETWORK_ERROR/u);assert.ok(!text.includes(endpoint));assert.ok(!text.includes(key));assert.ok(!JSON.stringify(f.audit).includes(key));
});

test('custom requests retain the two-in-flight account limit while another account can execute independently',{timeout:10000},async()=>{
  let release,calls=0;const gate=new Promise(resolve=>release=resolve),f=fixture({customFetch:async()=>{calls++;await gate;return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({title:'合成',output_kind:'full',content:'虚构并发结果。'})}}]});}});
  const session=await f.session(),other=await f.session(tokenB),grants=[];for(let i=0;i<3;i++)grants.push(await f.authorize(session.csrf_token));const bGrant=await f.authorize(other.csrf_token,{},tokenB);
  const pending=grants.slice(0,2).map((grant,i)=>f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grant.data.authorization_id,{request_id:`request_custom_parallel_${i}`})}));
  try{
    while(calls<2)await new Promise(resolve=>setTimeout(resolve,1));
    assert.equal((await f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grants[2].data.authorization_id,{request_id:'request_custom_parallel_blocked'})})).status,429);
    pending.push(f.call('/api/provider',{csrf:other.csrf_token,token:tokenB,temporaryKey:key,body:input(bGrant.data.authorization_id,{request_id:'request_custom_parallel_b'})}));
    while(calls<3)await new Promise(resolve=>setTimeout(resolve,1));assert.equal(calls,3);
  }finally{release();}
  assert.ok((await Promise.all(pending)).every(response=>response.status===200));assert.equal(f.audit.filter(row=>row.action==='provider_claim').length,3);
});

test('custom planner, repair and review routes each retain their separately consented endpoint',{timeout:10000},async()=>{
  const f=fixture(),session=await f.session(),routes=[{role:'planner',provider:'custom',model,endpoint},
    {role:'writer',provider:'custom',model,endpoint}, {role:'format_repair_1',provider:'custom',model,endpoint:otherEndpoint},
    {role:'format_repair_2',provider:'custom',model,endpoint:otherEndpoint},{role:'validator',provider:'deepseek',model:'deepseek-flash'}];
  const grant=await f.authorize(session.csrf_token,{stages:routes.map(row=>row.role),models:routes});assert.equal(grant.response.status,200);
  const forwarded=f.audit.find(row=>row.action==='authorize');assert.equal(forwarded.models[0].endpoint_hash,hash(endpoint));assert.equal(forwarded.models[2].endpoint_hash,hash(otherEndpoint));assert.equal(Object.hasOwn(forwarded.models[4],'endpoint_hash'),false);
  const response=await f.call('/api/provider',{csrf:session.csrf_token,temporaryKey:key,body:input(grant.data.authorization_id,{role:'format_repair_1',previous_response:'invalid-json',request_id:'request_custom_repair_route'})});assert.equal(response.status,200);assert.equal(f.transports[0].url,otherEndpoint);
  const claim=f.audit.find(row=>row.action==='provider_claim');assert.equal(claim.target,`format_repair_1:custom:${model}:${hash(otherEndpoint)}`);assert.ok(!JSON.stringify(f.audit).includes(otherEndpoint));
});
