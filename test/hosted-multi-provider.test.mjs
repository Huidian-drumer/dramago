import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {HOSTED_PROVIDER_IDS,providerById} from '../worker/provider-registry.mjs';
import {createService} from '../browser-local/service.mjs';
import {fixedProviderRequest,validateProxyInput} from '../browser-local/proxy.mjs';
import {createProviderChannel} from '../experiments/tencent-gate-d-preview/server/gate-d-provider-channel-core.js';
const control=createRequire(import.meta.url)('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js');
const brief={operation:'CREATE',target_scope:{type:'full'},user_instruction:'合成契约测试',output_preferences:{target_length:100}};
const writer=JSON.stringify({title:'合成标题',output_kind:'full',content:'你合上日记，走向窗边。'});
const validation=JSON.stringify({findings:[],blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,
  preserve_status:{hard_met:true,soft_met:true,notes:[]},promise_payoff_status:{met:true,notes:[]},
  negative_constraint_status:{met:true,severity:'pass',notes:[]},candidate_internal_consistency:{consistent:true,notes:[]},candidate_story_memory:{}});
function input(provider,role='writer'){
  const preset=providerById(provider);
  return{provider,role,model:role==='validator'?preset.default_validator_model:preset.default_writer_model,
    request_id:`request_${provider}_${role}`,authorization_id:'authorization_123456789',brief,
    confirm_cost:true,confirm_disclosure:true,source:null,
    ...(role==='validator'?{candidate:{id:'candidate_test',title:'合成标题',content:'你合上日记。',generated_segment:'你合上日记。',output_kind:'full'}}:{})};
}
function store(){
  const attempts=new Map();
  return{attempts,claim:async row=>{if(attempts.has(row.request_id))return{claimed:false};attempts.set(row.request_id,row);return{claimed:true};},
    markSent:async()=>{},finish:async row=>attempts.set(row.request_id,row)};
}

test('网页可选平台、腾讯授权平台和固定 HTTPS 注册表保持一致',()=>{
  assert.deepEqual(HOSTED_PROVIDER_IDS,['deepseek','zhipu','qwen_bailian','siliconflow','openrouter']);
  assert.deepEqual(createService({}).provider.providers.map(item=>item.provider_id),HOSTED_PROVIDER_IDS);
  for(const provider of HOSTED_PROVIDER_IDS){
    const models=['writer','validator'].map(role=>{const value=input(provider,role);return{role,provider,model:value.model};});
    const auth=control.validateAuthorization({stages:['writer','validator'],models,confirm_cost:true,confirm_disclosure:true});
    for(const item of models)assert.ok(auth.targets.includes(`${item.role}:${provider}:${item.model}`));
  }
});

test('五个平台的 Writer / Validator 均序列化为消息数组，参数按平台能力发送',async()=>{
  for(const provider of HOSTED_PROVIDER_IDS)for(const role of ['writer','validator']){
    const request=input(provider,role),preset=providerById(provider);let calls=0;
    const fetcher=async(url,options)=>{
      calls++;assert.equal(url,preset.endpoint);assert.equal(options.redirect,'error');
      const body=JSON.parse(options.body);
      assert.deepEqual(body.messages.map(item=>item.role),['system','user']);
      assert.ok(body.messages.every(item=>typeof item.content==='string'&&item.content));
      assert.equal(body.model,request.model);
      assert.equal('response_format'in body,preset.default_request_capabilities.response_format_json_object);
      if(provider==='deepseek'&&role==='validator')assert.deepEqual(body.thinking,{type:'disabled'});
      return Response.json({choices:[{finish_reason:'stop',message:{content:role==='writer'?writer:validation}}]});
    };
    await fixedProviderRequest({...request,api_key:'synthetic-not-a-real-key'},fetcher);
    const state=store();
    const channel=createProviderChannel({mode:'paid',...state,resolveSecret:async()=> 'synthetic-not-a-real-key',fetchImpl:fetcher});
    await channel.execute(request);
    assert.equal(calls,2);
    assert.equal(state.attempts.get(request.request_id).status,'succeeded');
    assert.ok(!JSON.stringify([...state.attempts.values()]).includes('synthetic-not-a-real-key'));
    await assert.rejects(()=>channel.execute(request),error=>error.code==='DUPLICATE_REQUEST');
    assert.equal(calls,2);
  }
});

test('扩展平台的预览替身不解析密钥、不调用网络',async()=>{
  for(const provider of HOSTED_PROVIDER_IDS){
    const state=store(),channel=createProviderChannel({mode:'preview_mock',...state,
      resolveSecret:async()=>{assert.fail('preview must not access secrets');},
      fetchImpl:async()=>{assert.fail('preview must not call a provider');}});
    assert.equal((await channel.execute(input(provider))).preview_mock,true);
  }
});

test('新增平台仍拒绝自定义目标、任意消息、越权模型和客户端密钥',async()=>{
  const request=input('qwen_bailian'),state=store();let calls=0;
  const channel=createProviderChannel({mode:'preview_mock',...state,fetchImpl:async()=>{calls++;}});
  for(const [extra,code]of [[{provider:'custom'},'PROVIDER_NOT_ALLOWED'],[{endpoint:'https://evil.example'},'CUSTOM_PROXY_FORBIDDEN'],
    [{messages:[]},'CUSTOM_PROXY_FORBIDDEN']]){
    assert.throws(()=>validateProxyInput({...request,...extra}),error=>error.code===code);
  }
  await assert.rejects(()=>channel.execute({...request,model:'unregistered-model'}),error=>error.code==='PROVIDER_NOT_ALLOWED');
  await assert.rejects(()=>channel.execute({...request,api_key:'must-not-send'}),error=>error.code==='CLIENT_SECRET_FORBIDDEN');
  assert.equal(state.attempts.size,0);assert.equal(calls,0);
  assert.throws(()=>control.validateAuthorization({stages:['writer'],models:[{role:'writer',provider:'custom',model:'x'}],confirm_cost:true,confirm_disclosure:true}));
});
