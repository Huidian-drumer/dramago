import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createProviderChannel} from '../experiments/tencent-gate-d-preview/server/gate-d-provider-channel-core.js';

const endpoint='https://llm.example.com/v1/chat/completions';
const endpointHash=createHash('sha256').update(endpoint).digest('hex');
const brief={operation:'CREATE',target_scope:{type:'full'},user_instruction:'使用合成虚构文字完成测试。',output_preferences:{target_length:200}};
const input=(extra={})=>({authorization_id:'auth_1234567890123456',request_id:'request_custom_12345',role:'writer',provider:'custom',model:'custom-compatible-model',
  confirm_cost:true,confirm_disclosure:true,brief,source:null,candidate:null,context:'',memory:null,...extra});
function fixture(extra={}){
  const records=[],requests=[];
  const options={mode:'paid',runtimeProfile:'web_function',customEndpoint:endpoint,
    claim:async row=>{records.push(['claim',row]);return{claimed:true};},markSent:async row=>records.push(['sent',row]),finish:async row=>records.push(['finish',row]),
    resolveSecret:async provider=>{assert.equal(provider,'custom');return'synthetic-custom-key';},
    fetchImpl:async()=>assert.fail('custom must never fall back to unrestricted fetch'),
    customFetch:async(url,options)=>{requests.push({url,options});return Response.json({model:'untrusted-returned-model',choices:[{finish_reason:'stop',message:{content:JSON.stringify({title:'合成',output_kind:'full',content:'虚构测试正文。'})}}]});},...extra};
  return{channel:createProviderChannel(options),records,requests};
}

test('custom execution is opt-in to Web paid channel and never enabled by arbitrary client fields',async()=>{
  const store={claim:async()=>assert.fail('no authorization claim'),markSent:async()=>{},finish:async()=>{}};
  for(const configured of [{mode:'paid'}, {mode:'preview_mock'},{mode:'paid',runtimeProfile:'web_function'}]){
    const channel=createProviderChannel({...store,...configured});await assert.rejects(()=>channel.execute(input()),error=>error.code==='PROVIDER_NOT_ALLOWED');
  }
  for(const configured of [{mode:'preview_mock',runtimeProfile:'web_function'},{mode:'paid',runtimeProfile:'edgeone'}, {mode:'paid',runtimeProfile:'web_function',customFetch:null}]){
    assert.throws(()=>createProviderChannel({...store,customEndpoint:endpoint,customFetch:async()=>{},...configured}),/CUSTOM_PROVIDER_DISABLED/u);
  }
  for(const field of ['url','endpoint','messages','headers']){
    const f=fixture();await assert.rejects(()=>f.channel.execute(input({[field]:null})),error=>error.code==='CUSTOM_PROXY_FORBIDDEN');assert.equal(f.records.length,0);
  }
});

test('custom provider uses only its bound endpoint and safe transport and claims an endpoint-specific target',async()=>{
  const f=fixture(),result=await f.channel.execute(input());assert.equal(result.model,'custom-compatible-model');assert.equal(f.requests.length,1);
  assert.equal(f.requests[0].url,endpoint);assert.equal(f.records[0][1].endpoint_hash,endpointHash);
  assert.equal(f.records[0][1].target,`writer:custom:custom-compatible-model:${endpointHash}`);
  assert.equal(JSON.stringify(f.records).includes('https://'),false);assert.equal(JSON.stringify(f.records).includes('synthetic-custom-key'),false);
  const sent=JSON.parse(f.requests[0].options.body);assert.equal(sent.model,'custom-compatible-model');assert.deepEqual(sent.messages.map(row=>row.role),['system','user']);
  assert.equal('response_format'in sent,false);assert.equal(sent.stream,false);assert.equal(sent.max_tokens,4096);
});

test('custom model IDs are bounded, nonempty and cannot contain control characters',async()=>{
  for(const model of ['', 'x'.repeat(121),' model ', 'bad\nmodel','bad\u007fmodel']){
    const f=fixture();await assert.rejects(()=>f.channel.execute(input({model})),error=>error.code==='PROVIDER_NOT_ALLOWED');assert.equal(f.records.length,0);assert.equal(f.requests.length,0);
  }
  const f=fixture();await f.channel.execute(input({model:'organization/model:version'}));assert.equal(f.requests.length,1);
});

test('different custom endpoint grants cannot share targets and custom errors retain uncertainty without raw diagnostics',async()=>{
  const first=fixture(),second=fixture({customEndpoint:'https://other.example.com/v1/chat/completions'});
  await first.channel.execute(input());await second.channel.execute(input());assert.notEqual(first.records[0][1].target,second.records[0][1].target);
  const f=fixture({customFetch:async()=>{throw Object.assign(new Error('synthetic-untrusted-transport-message'),{code:'NETWORK_ERROR',status:504,outcomeUnknown:true});}});
  await assert.rejects(()=>f.channel.execute(input()),error=>error.code==='NETWORK_ERROR');
  assert.equal(f.records.at(-1)[1].status,'outcome_unknown');assert.equal(JSON.stringify(f.records).includes('synthetic-untrusted-transport-message'),false);
});
