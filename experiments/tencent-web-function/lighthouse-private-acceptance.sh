#!/bin/bash
# Read-only listener/service inventory. Never print process arguments,
# environment, application configuration, request headers or application logs.
set -euo pipefail
printf 'DRAMAGO_LISTENER_AUDIT=read_only\n'
python3 - <<'PY'
import json, os, re, subprocess
from pathlib import Path
for port in [80,443,9000]:
    result=subprocess.run(['ss','-H','-lntp',f'sport = :{port}'],capture_output=True,text=True,check=True)
    listeners=[]
    for row in result.stdout.splitlines():
        fields=row.split()
        processes=[]
        for pid_text in set(re.findall(r'pid=(\d+)',row)):
            pid=int(pid_text)
            try:
                executable=Path(os.readlink(f'/proc/{pid}/exe')).name
                cgroup=Path(f'/proc/{pid}/cgroup').read_text()
                units=sorted(set(re.findall(r'(?:^|/)([A-Za-z0-9_.@-]+\.service)(?:/|$)',cgroup,re.M)))
                processes.append({'pid':pid,'executable_basename':executable,'service_units':units})
            except (OSError,PermissionError):
                processes.append({'pid':pid,'identity':'unavailable'})
        listeners.append({'local_address':fields[3] if len(fields)>3 else 'unknown','processes':processes})
    print(json.dumps({'port':port,'listeners':listeners}))
PY
systemctl show dramago-preview.service --property=ActiveState,SubState,DynamicUser,NoNewPrivileges,ProtectSystem,ProtectHome,PrivateTmp,MemoryMax,TasksMax
printf 'PUBLIC_DEPLOYMENT_PERFORMED=false\n'
node --input-type=module - /opt/dramago/releases/web-318ce9a0aeb3 <<'DRAMAGO_QA_NODE'
// Standalone host QA for an existing release. All identity, authorization and
// provider responses are synthetic; network traffic is restricted to loopback.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const release=path.resolve(process.argv[2]||'');
assert.ok(process.argv[2], 'RELEASE_DIRECTORY_REQUIRED');
const quick=process.argv.includes('--quick'),delayMs=quick?25:175000;
// Pin the exact executable modules of the privately deployed archive. Do not
// import a newer checkout and report its result as a test of the deployed code.
const expected={
  'server.mjs':'72668a074e93758cd38b173912167fbe6f1771f34f9e4d61b4a73ca223a2837d',
  'handler.mjs':'57d6b78dd27752e8ef9dc62634479db2ce1f3f2ab1c9cb78e422a7734be5a388',
  'backend/gate-d-auth-bridge-core.js':'209b5b4eac8cb29e1076b2681429182aa30a98f65b9d4e9860a16932ad25a84d',
  'backend/gate-d-auth-bridge.js':'2ffff63741822a6febc039b07c76285621cc6b6c4a6ed05fc0add80f8714cc1c',
  'backend/gate-d-provider-channel-core.js':'3a9fb6a5a66adc0061fa037d76bc44a264ebf1faf8964b8bd7bbe0b9cf91615c',
  'worker/core.mjs':'297bf83b9a12db898eed7e1e7d592ef055079c2527daea966b874bf154565d66',
  'worker/content-mechanisms.mjs':'62cbc3231306d6f0d49aa5066d0897cbfa8725ca947fa4c3492dc02e3eb3b51d',
  'worker/provider-registry.mjs':'9a5d1f65a5ae52479caeb77efd0b25d0e8cc373bb9757480c4f33620baa472bf'
};
for(const [file,hash]of Object.entries(expected))assert.equal(
  createHash('sha256').update(await readFile(path.join(release,file))).digest('hex'),hash,'RELEASE_HASH_MISMATCH');
const {createWebFunctionServer}=await import(pathToFileURL(path.join(release,'server.mjs')));
const {createWebFunctionHandler}=await import(pathToFileURL(path.join(release,'handler.mjs')));
const publicOrigin='https://dramago.cc',token='synthetic_host_qa_token_not_a_real_access_token';
const writer=JSON.stringify({title:'合成验证',output_kind:'full',content:'明天再商议。'});
const input={authorization_id:'authorization_synthetic_123456',request_id:'request_host_synthetic_123',
  role:'writer',provider:'deepseek',model:'deepseek-v4-pro',confirm_cost:true,confirm_disclosure:true,
  brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'合成验证，无真实作品。',output_preferences:{target_length:100}}};
const audit=[],attempts=new Map();let received=0,providerCalls=0,readinessResolve;
const receivedFirst=new Promise(resolve=>{readinessResolve=resolve;});
const upstream=createServer((request,response)=>{
  assert.equal(request.url,'/synthetic-provider');assert.equal(request.method,'POST');
  received++;readinessResolve();request.resume();
  const timer=setTimeout(()=>response.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:writer}}]})),delayMs);
  response.setHeader('Content-Type','application/json');response.on('close',()=>clearTimeout(timer));
});
let server;
const listen=value=>new Promise((resolve,reject)=>{value.once('error',reject);value.listen(0,'127.0.0.1',resolve);});
const close=async value=>{if(value?.listening){value.closeAllConnections();await new Promise(resolve=>value.close(resolve));}};
try{
  await listen(upstream);
  const upstreamOrigin=`http://127.0.0.1:${upstream.address().port}`;
  // Explicit synthetic configuration; no process.env secrets or cloud tokens.
  const env={DRAMAGO_PUBLIC_ORIGIN:publicOrigin,DRAMAGO_PROVIDER_EXECUTION_MODE:'paid_smoke',
    DRAMAGO_PAID_SMOKE_UNLOCK:'approved',DRAMAGO_TEST_DEEPSEEK_API_KEY:'synthetic-key-not-a-real-provider-key'};
  const handler=createWebFunctionHandler({env,
    cloudFetch:async(url,options)=>{
      assert.equal(new URL(url).host,'dramago-v14-preview-d5bhad4950a4.api.tcloudbasegateway.com');
      if(url.includes('/token/introspect'))return Response.json({token_type:'Bearer',
        client_id:'dramago-v14-preview-d5bhad4950a4',sub:'synthetic-host-user'});
      const body=JSON.parse(options.body);audit.push(body);
      if(body.action==='fingerprint')return Response.json({ok:true,access_allowed:true,
        subject_hash:createHash('sha256').update('dramago-gate-d:synthetic-host-user').digest('hex')});
      if(body.action==='provider_claim'){
        if(attempts.has(body.request_id))return Response.json({ok:true,claimed:false});
        attempts.set(body.request_id,{status:'prepared'});return Response.json({ok:true,claimed:true});
      }
      if(body.action==='provider_mark_sent')attempts.get(body.request_id).status='sent';
      if(body.action==='provider_finish')Object.assign(attempts.get(body.request_id),body);
      return Response.json({ok:true});
    },
    providerFetch:async(url,options)=>{
      assert.equal(url,'https://api.deepseek.com/chat/completions');providerCalls++;
      if(providerCalls===2)return new Response(new ReadableStream({start(controller){
        controller.error(new DOMException('synthetic body interruption','TimeoutError'));
      }}));
      assert.equal(providerCalls,1,'UNEXPECTED_PROVIDER_RETRY');
      return fetch(upstreamOrigin+'/synthetic-provider',options);
    }});
  server=createWebFunctionServer({env,handler});await listen(server);
  assert.equal(server.address().address,'127.0.0.1');assert.equal(upstream.address().address,'127.0.0.1');
  const origin=`http://127.0.0.1:${server.address().port}`;
  const call=(route,{body={},csrf,authenticated=true,requestOrigin=publicOrigin}={})=>fetch(origin+route,{
    method:'POST',headers:{'content-type':'application/json',origin:requestOrigin,'sec-fetch-site':'same-origin',
      ...(authenticated?{authorization:`Bearer ${token}`} :{}),
      ...(csrf?{cookie:`__Host-dramago_gate_d_csrf=${csrf}`,'x-dramago-csrf':csrf}:{})},
    redirect:'error',body:JSON.stringify(body),signal:AbortSignal.timeout(330000)});
  assert.equal((await call('/api/session',{authenticated:false})).status,401);
  assert.equal((await call('/api/session',{requestOrigin:'https://cross-site.invalid'})).status,403);
  const session=await(await call('/api/session')).json(),csrf=session.csrf_token;
  assert.equal((await call('/api/provider',{csrf,body:{...input,api_key:'must-not-be-submitted'}})).status,400);
  assert.equal(providerCalls,0);
  const started=Date.now();
  const first=call('/api/provider',{csrf,body:input});
  await Promise.race([receivedFirst,new Promise((_,reject)=>{
    const timer=setTimeout(()=>reject(new Error('SYNTHETIC_UPSTREAM_NOT_REACHED')),10000);timer.unref();
  })]);
  assert.equal((await call('/api/provider',{csrf,body:input})).status,409);
  const response=await first,elapsedMs=Date.now()-started;
  assert.equal(response.status,200);assert.equal(JSON.parse((await response.json()).content).output_kind,'full');
  assert.ok(elapsedMs>=delayMs-10&&elapsedMs<delayMs+30000);
  assert.equal(attempts.get(input.request_id).status,'succeeded');
  assert.equal((await call('/api/provider',{csrf,body:input})).status,409);
  assert.equal(received,1);assert.equal(providerCalls,1);
  const interrupted={...input,request_id:'request_host_body_failure_123'};
  const unknown=await call('/api/provider',{csrf,body:interrupted});
  assert.equal(unknown.status,504);assert.equal(attempts.get(interrupted.request_id).status,'outcome_unknown');
  assert.equal((await call('/api/provider',{csrf,body:interrupted})).status,409);
  assert.equal(providerCalls,2);assert.equal(received,1);
  const metadata=JSON.stringify(audit);
  for(const secret of ['synthetic-key-not-a-real-provider-key',token,input.brief.user_instruction,writer,'synthetic body interruption']){
    assert.ok(!metadata.includes(secret),'SENSITIVE_AUDIT_CONTENT');
  }
  console.log(JSON.stringify({schema:'dramago-private-host-long-qa-v1',checked_at:new Date().toISOString(),
    pass:true,profile:quick?'quick_contract_only':'host_loopback_175_seconds',release_hashes_verified:true,
    executable_module_hash_count:Object.keys(expected).length,
    node_version:process.version,delay_ms:delayMs,elapsed_ms:elapsedMs,provider_timeout_ms:180000,
    request_status:200,inflight_duplicate_status:409,completed_duplicate_status:409,
    interrupted_body_status:504,interrupted_body_attempt:'outcome_unknown',unknown_duplicate_status:409,
    loopback_http_provider_calls:received,synthetic_provider_invocations:providerCalls,real_provider_calls:0,
    real_cloud_auth:false,public_tls_gateway_verified:false,production_service_changed:false,publicly_exposed:false}));
}finally{await close(server);await close(upstream);}
DRAMAGO_QA_NODE
