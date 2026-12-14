import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,writeFile} from 'node:fs/promises';
import {fixture,localServer,providerInput,writerContent,publicOrigin,token} from '../test/helpers/tencent-web-fixture.mjs';
import {adapterFixture} from '../test/helpers/tencent-adapter-fixture.mjs';

// Explicit slow QA, never part of the normal fast test suite. Both HTTP servers,
// all identity/authorization substitutes and the synthetic key are local-only.
const delayMs=175000;
let received=0;
const upstream=createServer((request,response)=>{
  assert.equal(request.url,'/synthetic-provider');received++;request.resume();
  const timer=setTimeout(()=>{response.setHeader('content-type','application/json');response.end(JSON.stringify({
    model:'synthetic-local-only',choices:[{finish_reason:'stop',message:{content:writerContent}}]
  }));},delayMs);
  response.on('close',()=>clearTimeout(timer));
});
await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
const upstreamOrigin=`http://127.0.0.1:${upstream.address().port}`;
const f=fixture({mode:'paid_smoke',providerFetch:async(url,options)=>{
  assert.equal(url,'https://api.deepseek.com/chat/completions');
  return fetch(upstreamOrigin+'/synthetic-provider',options);
}});
const app=await localServer(f);
const statuses=[];
const adapter=await adapterFixture({profile:'web_function',fetchImpl:async(route,options)=>{
  const csrf=options.headers['x-dramago-csrf'];
  const response=await fetch(app.origin+route,{...options,headers:{...options.headers,
    origin:publicOrigin,'sec-fetch-site':'same-origin',authorization:`Bearer ${token}`,
    ...(csrf?{cookie:`__Host-dramago_gate_d_csrf=${csrf}`}:{})}});
  statuses.push(response.status);return response;
}});
try{
  await adapter.http('/auth/session');
  const started=Date.now();console.log('Starting 175-second local HTTP provider test; real model calls: 0.');
  const result=await adapter.providerPreview(providerInput());
  const elapsedMs=Date.now()-started;
  assert.equal(statuses.at(-1),200);assert.equal(JSON.parse(result.content).output_kind,'full');
  assert.ok(elapsedMs>=delayMs-1000&&elapsedMs<205000);assert.equal(received,1);
  assert.equal(f.attempts.get(providerInput().request_id).status,'succeeded');
  await assert.rejects(adapter.providerPreview(providerInput()));assert.equal(statuses.at(-1),409);assert.equal(received,1);
  const serialized=JSON.stringify(f.audit);assert.ok(!serialized.includes('synthetic-key-not-a-real-provider-key'));
  assert.ok(!serialized.includes('本地合成验证'));
  const report={schema:'dramago-web-local-long-qa-v1',checked_at:new Date().toISOString(),pass:true,delay_ms:delayMs,elapsed_ms:elapsedMs,
    provider_timeout_ms:180000,browser_adapter_timeout_ms:330000,adapter_executed_in:'node_vm',real_browser:false,
    request_status:statuses.at(-2),duplicate_status:statuses.at(-1),provider_calls:received,
    real_provider_calls:0,real_cloud_auth:false,deployed:false,cloud_gateway_verified:false,content_persisted:false};
  await mkdir('reports/tencent-v14',{recursive:true});
  await writeFile('reports/tencent-v14/web-local-long-qa.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}finally{
  await app.close();upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));
}
