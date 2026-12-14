#!/bin/bash
set -euo pipefail
qa_work=$(mktemp -d /tmp/dramago-tls-qa.XXXXXX)
case "$qa_work" in /tmp/dramago-tls-qa.*) ;; *) exit 1 ;; esac
cleanup() { rm -f -- "$qa_work/caddy-private-transport.mjs"; rmdir -- "$qa_work"; }
trap cleanup EXIT
umask 077
cat > "$qa_work/caddy-private-transport.mjs" <<'DRAMAGO_CADDY_HELPER'
// Isolated TLS transport for host QA. Never reloads the existing Caddy service,
// uses public ports, obtains a public certificate, or installs a trust root.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,readFile,writeFile,chmod,realpath,rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {request} from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

export async function startPrivateCaddyTransport(upstreamOrigin){
  const upstream=new URL(upstreamOrigin);
  assert.equal(upstream.protocol,'http:');assert.equal(upstream.hostname,'127.0.0.1');
  assert.ok(upstream.port);assert.equal(upstream.pathname,'/');
  const directory=await mkdtemp(path.join(os.tmpdir(),'dramago-caddy-private-'));
  await chmod(directory,0o700);
  // Child programs do not inherit provider credentials or the user's config.
  const env={PATH:process.env.PATH||'',HOME:directory,XDG_CONFIG_HOME:directory,XDG_DATA_HOME:directory};
  const cert=path.join(directory,'test.crt'),key=path.join(directory,'test.key'),config=path.join(directory,'Caddyfile');
  let child;
  async function close(){
    if(child?.pid&&child.exitCode===null&&child.signalCode===null){
      await new Promise(resolve=>{
        const timer=setTimeout(()=>{child.kill('SIGKILL');},5000);timer.unref();
        child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');
      });
    }
    const resolved=await realpath(directory);
    assert.equal(resolved,path.resolve(directory),'QA_DIRECTORY_CHANGED');
    assert.ok(resolved.startsWith(path.join(os.tmpdir(),'dramago-caddy-private-')),'UNSAFE_QA_CLEANUP');
    await rm(resolved,{recursive:true,force:true});
  }
  try{
    const version=execFileSync('caddy',['version'],{env,encoding:'utf8',timeout:10000,stdio:['ignore','pipe','pipe']}).match(/v\d+\.\d+\.\d+/)?.[0];
    assert.ok(version,'CADDY_VERSION_UNAVAILABLE');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,
      '-days','1','-subj','/CN=dramago.cc','-addext','subjectAltName=DNS:dramago.cc'],
      {env,timeout:15000,stdio:['ignore','ignore','pipe']});
    await chmod(key,0o600);
    const reservation=createServer();
    await new Promise((resolve,reject)=>{reservation.once('error',reject);reservation.listen(0,'127.0.0.1',resolve);});
    const port=reservation.address().port;
    await new Promise(resolve=>reservation.close(resolve));
    const base=`{
  admin off
  persist_config off
  auto_https off
  log {
    output discard
  }
  servers {
    protocols h1
    timeouts {
      read_header 15s
      read_body 330s
      write 360s
      idle 360s
      read_body_idle 330s
      write_idle 360s
    }
  }
}
https://dramago.cc:${port} {
  bind 127.0.0.1
  tls ${JSON.stringify(cert)} ${JSON.stringify(key)}
  reverse_proxy 127.0.0.1:${upstream.port} {
    header_up Host dramago.cc
    header_up X-Forwarded-Host dramago.cc
    header_up X-Forwarded-Proto https
    header_up -Forwarded
    lb_try_duration 0s
    transport http {
      dial_timeout 5s
      response_header_timeout 360s
      read_timeout 360s
      write_timeout 330s
    }
  }
}
`;
    let configuration=base,legacyTimeoutFields=false;
    // Older Caddy releases predate the separate idle-body/write fields.
    // Remove only those explicitly reported as unsupported; retain all other
    // deadlines and prove the effective behavior with the 175-second test.
    for(let attempt=0;attempt<3;attempt++){
      await writeFile(config,configuration,{mode:0o600});
      try{
        execFileSync('caddy',['validate','--config',config,'--adapter','caddyfile'],
          {env,timeout:10000,stdio:['ignore','pipe','pipe']});
        break;
      }catch(error){
        const diagnostic=String(error.stderr||'');
        const unsupported=['read_body_idle','write_idle'].find(name=>
          configuration.includes(name)&&new RegExp('unrecognized (?:option|subdirective)[^\\n]*'+name).test(diagnostic));
        if(!unsupported||attempt===2)throw new Error('PRIVATE_CADDY_CONFIG_INVALID');
        configuration=configuration.split('\n').filter(line=>!line.trim().startsWith(unsupported+' ')).join('\n');
        legacyTimeoutFields=true;
      }
    }
    const ca=await readFile(cert);
    child=spawn('caddy',['run','--config',config,'--adapter','caddyfile'],{env,stdio:'ignore'});
    let startupError=false;child.on('error',()=>{startupError=true;});
    const fetchThroughTls=(route,options={})=>new Promise((resolve,reject)=>{
      assert.ok(route.startsWith('/')&&!route.startsWith('//'),'LOCAL_ROUTE_REQUIRED');
      const call=request({hostname:'127.0.0.1',port,path:route,servername:'dramago.cc',ca,rejectUnauthorized:true,
        method:options.method||'POST',headers:{...(options.headers||{}),host:'dramago.cc'},
        signal:AbortSignal.timeout(options.timeoutMs||330000)},response=>{
        const parts=[];let bytes=0;
        response.on('data',part=>{bytes+=part.length;if(bytes>1000000)response.destroy(new Error('QA_RESPONSE_TOO_LARGE'));else parts.push(part);});
        response.on('error',reject);
        response.on('end',()=>resolve(new Response(Buffer.concat(parts),{status:response.statusCode,
          headers:Object.fromEntries(Object.entries(response.headers).filter(([,value])=>value!==undefined)
            .map(([name,value])=>[name,Array.isArray(value)?value.join(', '):value]))})));
      });
      call.on('error',reject);call.end(options.body);
    });
    let ready=false;
    for(let attempt=0;attempt<30;attempt++){
      if(startupError||child.exitCode!==null)throw new Error('PRIVATE_CADDY_START_FAILED');
      try{const result=await fetchThroughTls('/',{method:'GET',timeoutMs:1000});if(result.status===200){ready=true;break;}}catch{}
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.ok(ready,'PRIVATE_CADDY_NOT_READY');
    return{fetch:fetchThroughTls,close,version,legacyTimeoutFields,
      configurationSha256:createHash('sha256').update(configuration).digest('hex')};
  }catch(error){await close();throw error;}
}
DRAMAGO_CADDY_HELPER
node --input-type=module - /opt/dramago/releases/web-318ce9a0aeb3 --caddy --caddy-helper "$qa_work/caddy-private-transport.mjs" <<'DRAMAGO_TLS_QA'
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
let server,tlsTransport;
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
  if(process.argv.includes('--caddy')){
    const helperIndex=process.argv.indexOf('--caddy-helper');
    const helper=helperIndex>=0?pathToFileURL(path.resolve(process.argv[helperIndex+1])):new URL('./caddy-private-transport.mjs',import.meta.url);
    const {startPrivateCaddyTransport}=await import(helper);
    tlsTransport=await startPrivateCaddyTransport(origin);
  }
  const transport=tlsTransport?tlsTransport.fetch:(route,options)=>fetch(origin+route,options);
  const call=(route,{body={},csrf,authenticated=true,requestOrigin=publicOrigin}={})=>transport(route,{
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
    transport:tlsTransport?'caddy_tls_loopback':'node_http_loopback',
    node_version:process.version,delay_ms:delayMs,elapsed_ms:elapsedMs,provider_timeout_ms:180000,
    request_status:200,inflight_duplicate_status:409,completed_duplicate_status:409,
    interrupted_body_status:504,interrupted_body_attempt:'outcome_unknown',unknown_duplicate_status:409,
    loopback_http_provider_calls:received,synthetic_provider_invocations:providerCalls,real_provider_calls:0,
    real_cloud_auth:false,public_tls_gateway_verified:false,production_service_changed:false,publicly_exposed:false}));
  if(tlsTransport)console.log(JSON.stringify({schema:'dramago-private-caddy-tls-qa-v1',pass:true,
    delay_ms:delayMs,elapsed_ms:elapsedMs,caddy_version:tlsTransport.version,
    configuration_sha256:tlsTransport.configurationSha256,legacy_timeout_fields:tlsTransport.legacyTimeoutFields,
    tls_certificate_verified:true,certificate_scope:'temporary_self_signed_host_qa_only',sni:'dramago.cc',
    loopback_only:true,existing_caddy_changed:false,public_tls_gateway_verified:false,
    real_cloud_auth:false,real_provider_calls:0}));
}finally{await tlsTransport?.close();await close(server);await close(upstream);}
DRAMAGO_TLS_QA
