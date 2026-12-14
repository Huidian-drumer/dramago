import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createProviderChannel,
  PROVIDER_CHANNEL_MAX_ERROR_RESPONSE_BYTES,
  PROVIDER_CHANNEL_MAX_MESSAGE_BYTES,
  PROVIDER_CHANNEL_MAX_OUTPUT_TOKENS,
  PROVIDER_CHANNEL_MAX_TIMEOUT_MS
} from '../experiments/tencent-gate-d-preview/server/gate-d-provider-channel-core.js';
import {providerById} from '../worker/provider-registry.mjs';
import {
  createCreativeBrief,mergeModelResult,parseContentPlanJson,parseModelJson,
  parseSemanticValidationJson,semanticValidationBlocks
} from '../worker/core.mjs';
import {isDefinitiveProviderFailure} from '../browser-local/pipeline.mjs';

const brief=()=>({operation:'CREATE',target_scope:{type:'full'},user_instruction:'使用合成短文本完成测试。',
  output_preferences:{target_length:200}});
const input=(overrides={})=>({authorization_id:'auth_1234567890123456',request_id:'request_12345678',
  role:'writer',provider:'deepseek',model:'deepseek-v4-pro',confirm_cost:true,confirm_disclosure:true,
  brief:brief(),context:'',source:null,content_plan:null,selected_mechanisms:[],memory:null,...overrides});

function store(){
  const attempts=new Map(),calls=[];
  return{
    calls,attempts,
    claim:async value=>{calls.push(['claim',value]);if(attempts.has(value.request_id))return{claimed:false};attempts.set(value.request_id,{...value,status:'prepared'});return{claimed:true};},
    markSent:async value=>{calls.push(['sent',value]);attempts.set(value.request_id,{...attempts.get(value.request_id),status:'sent'});},
    finish:async value=>{calls.push(['finish',value]);attempts.set(value.request_id,{...attempts.get(value.request_id),status:value.status,error_code:value.error_code,diagnostics:value.diagnostics||null});}
  };
}

test('受控通道构造 Writer 消息并只持久化脱敏元数据',async()=>{
  const s=store(),channel=createProviderChannel({mode:'preview_mock',...s});
  const result=await channel.execute(input());
  assert.equal(result.preview_mock,true);
  assert.equal(JSON.parse(result.content).output_kind,'full');
  assert.deepEqual(s.calls.map(item=>item[0]),['claim','sent','finish']);
  const persisted=JSON.stringify(s.calls);
  assert.equal(persisted.includes('使用合成短文本'),false);
  assert.equal(persisted.includes('api_key'),false);
  assert.equal(s.attempts.get('request_12345678').status,'succeeded');
});

test('同一 request_id 只取得一次执行权且不发生隐藏 Provider 调用',async()=>{
  const s=store();let providerCalls=0,providerBody;
  const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async(_url,options)=>{
    providerBody=JSON.parse(options.body);
    providerCalls++;
    return new Response(JSON.stringify({model:'deepseek-v4-pro',choices:[{finish_reason:'stop',message:{content:JSON.stringify({title:'合成',output_kind:'full',content:'合成正文'})}}]}),{status:200});
  }});
  await channel.execute(input());
  await assert.rejects(()=>channel.execute(input()),error=>error.code==='DUPLICATE_REQUEST');
  assert.equal(providerCalls,1);
  assert.equal(providerBody.max_tokens,PROVIDER_CHANNEL_MAX_OUTPUT_TOKENS);
  assert.deepEqual(providerBody.messages.map(({role})=>role),['system','user']);
  assert.ok(providerBody.messages.every(({content})=>typeof content==='string'&&content.length>0));
  assert.ok(Buffer.byteLength(JSON.stringify(providerBody.messages))<=PROVIDER_CHANNEL_MAX_MESSAGE_BYTES);
});

test('四条真实发送路径序列化为官方 OpenAI-compatible Chat Completions HTTP JSON',async()=>{
  const routes=[
    {name:'DeepSeek Writer',provider:'deepseek',model:'deepseek-v4-pro',role:'writer'},
    {name:'DeepSeek Validator',provider:'deepseek',model:'deepseek-flash',role:'validator'},
    {name:'GLM Writer',provider:'zhipu',model:'glm-4.7',role:'writer'},
    {name:'GLM Validator',provider:'zhipu',model:'glm-4.7-flash',role:'validator'}
  ];
  for(const [index,route]of routes.entries()){
    const s=store();let intercepted;
    const validatorContent=JSON.stringify({
      findings:[],blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,
      preserve_status:{hard_met:true,soft_met:true,notes:[]},promise_payoff_status:{met:true,notes:[]},
      negative_constraint_status:{met:true,severity:'pass',notes:[]},
      candidate_internal_consistency:{consistent:true,notes:[]},candidate_story_memory:{}
    });
    const writerContent=JSON.stringify({title:'合成',output_kind:'full',content:'合成正文'});
    const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async(url,options)=>{
      intercepted={url,options,body:JSON.parse(options.body)};
      return new Response(JSON.stringify({model:route.model,choices:[{finish_reason:'stop',message:{content:route.role==='validator'?validatorContent:writerContent}}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}),{status:200});
    }});
    const roleInput=route.role==='validator'?{
      source:{id:'ver_source',title:'合成来源',content:'合成来源正文。'},
      candidate:{id:'ver_candidate',title:'合成候选',content:'合成候选正文。',generated_segment:'合成候选正文。',output_kind:'full'}
    }:{};
    const requestId=`request_contract_${index}_1234`;
    await channel.execute(input({...route,...roleInput,request_id:requestId}));
    assert.equal(intercepted.url,providerById(route.provider).endpoint,route.name);
    assert.equal(intercepted.options.method,'POST',route.name);
    assert.equal(intercepted.options.redirect,'error',route.name);
    assert.equal(intercepted.options.headers['content-type'],'application/json',route.name);
    const expectedKeys=['max_tokens','messages','model','response_format','stream'];
    if(route.name==='DeepSeek Validator')expectedKeys.push('thinking');
    assert.deepEqual(Object.keys(intercepted.body).sort(),expectedKeys.sort(),route.name);
    assert.equal(intercepted.body.model,route.model,route.name);
    assert.deepEqual(intercepted.body.messages.map(({role:messageRole})=>messageRole),['system','user'],route.name);
    assert.ok(intercepted.body.messages.every(message=>typeof message.content==='string'&&message.content.length>0),route.name);
    assert.deepEqual(intercepted.body.response_format,{type:'json_object'},route.name);
    assert.equal(intercepted.body.max_tokens,PROVIDER_CHANNEL_MAX_OUTPUT_TOKENS,route.name);
    assert.equal(intercepted.body.stream,false,route.name);
    if(route.name==='DeepSeek Validator')assert.deepEqual(intercepted.body.thinking,{type:'disabled'},route.name);
    else assert.equal('thinking'in intercepted.body,false,route.name);
    assert.deepEqual(s.attempts.get(requestId).diagnostics,{
      finish_reason:'stop',has_content:true,content_length:(route.role==='validator'?validatorContent:writerContent).length,
      has_reasoning_content:false,reasoning_content_length:0,prompt_tokens:10,completion_tokens:5,reasoning_tokens:null,
      failure_stage:'completed',error_code:null
    },route.name);
  }
});

test('客户端提交 Key 在授权和 Provider 调用之前失败关闭',async()=>{
  const s=store(),channel=createProviderChannel({mode:'preview_mock',...s});
  await assert.rejects(()=>channel.execute(input({api_key:'forbidden'})),error=>error.code==='CLIENT_SECRET_FORBIDDEN');
  assert.equal(s.calls.length,0);
});

test('未知网络结果记录 outcome_unknown 且不自动重试',async()=>{
  const s=store();let providerCalls=0;
  const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async()=>{
    providerCalls++;throw new TypeError('network');
  }});
  await assert.rejects(()=>channel.execute(input()),error=>error.code==='NETWORK_ERROR');
  assert.equal(providerCalls,1);
  assert.equal(s.attempts.get('request_12345678').status,'outcome_unknown');
  assert.equal(s.attempts.get('request_12345678').error_code,'NETWORK_ERROR');
});

test('确定性 HTTP 401 记录 failed 且不持久化上游错误正文',async()=>{
  const s=store();let providerCalls=0;
  const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async()=>{
    providerCalls++;return new Response('sensitive upstream body',{status:401});
  }});
  await assert.rejects(()=>channel.execute(input()),error=>error.code==='PROVIDER_HTTP_401');
  assert.equal(providerCalls,1);
  assert.equal(s.attempts.get('request_12345678').status,'failed');
  assert.equal(JSON.stringify(s.attempts.get('request_12345678')).includes('sensitive upstream body'),false);
});

test('HTTP 429 仅提取有界业务错误码与 Retry-After，不保存错误正文',async()=>{
  const s=store();let providerCalls=0;
  const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async()=>{
    providerCalls++;
    return new Response(JSON.stringify({error:{code:'rate_limit_reached',message:'sensitive account detail'}}),{
      status:429,headers:{'retry-after':'17','content-type':'application/json'}
    });
  }});
  await assert.rejects(()=>channel.execute(input({request_id:'request_http_429_safe'})),error=>error.code==='PROVIDER_HTTP_429');
  const attempt=s.attempts.get('request_http_429_safe');
  assert.equal(providerCalls,1);
  assert.equal(attempt.status,'failed');
  assert.equal(attempt.diagnostics.upstream_error_code,'rate_limit_reached');
  assert.equal(attempt.diagnostics.retry_after,'17');
  assert.equal(attempt.diagnostics.error_body_truncated,false);
  assert.equal(JSON.stringify(attempt).includes('sensitive account detail'),false);

  const oversized=store();
  const oversizedChannel=createProviderChannel({mode:'paid',...oversized,resolveSecret:async()=> 'test-only-secret',fetchImpl:async()=>new Response(
    JSON.stringify({error:{code:'rate_limit_reached',message:'x'.repeat(PROVIDER_CHANNEL_MAX_ERROR_RESPONSE_BYTES+100)}}),
    {status:429,headers:{'retry-after':'Wed, 21 Oct 2026 07:28:00 GMT'}}
  )});
  await assert.rejects(()=>oversizedChannel.execute(input({request_id:'request_http_429_large'})),error=>error.code==='PROVIDER_HTTP_429');
  const largeAttempt=oversized.attempts.get('request_http_429_large');
  assert.equal(largeAttempt.diagnostics.error_body_truncated,true);
  assert.equal(largeAttempt.diagnostics.upstream_error_code,null);
  assert.equal(largeAttempt.diagnostics.retry_after,'Wed, 21 Oct 2026 07:28:00 GMT');
});

test('Validator 复用现有消息与结构解析契约',async()=>{
  const s=store(),channel=createProviderChannel({mode:'preview_mock',...s});
  const result=await channel.execute(input({request_id:'request_validator_123',role:'validator',model:'deepseek-flash',
    source:{id:'ver_source',title:'合成来源',content:'合成来源正文。'},
    candidate:{id:'ver_candidate',title:'合成候选',content:'合成候选正文。',generated_segment:'合成候选正文。',output_kind:'full'}}));
  assert.equal(JSON.parse(result.content).operation_completed,true);
});

test('受控 Preview 对 Writer 与 Validator 使用同一持久 attempt 生命周期',async()=>{
  const writerStore=store(),validatorStore=store();
  const writer=createProviderChannel({mode:'preview_mock',...writerStore});
  const validator=createProviderChannel({mode:'preview_mock',...validatorStore});
  const writerResult=await writer.execute(input({request_id:'request_writer_preview'}));
  const validatorResult=await validator.execute(input({request_id:'request_validator_preview',role:'validator',model:'deepseek-flash',
    source:{id:'ver_source',title:'合成来源',content:'合成来源正文。'},
    candidate:{id:'ver_candidate',title:'合成候选',content:'合成候选正文。',generated_segment:'合成候选正文。',output_kind:'full'}}));
  assert.equal(JSON.parse(writerResult.content).output_kind,'full');
  assert.equal(JSON.parse(validatorResult.content).operation_completed,true);
  assert.equal(writerStore.attempts.get('request_writer_preview').status,'succeeded');
  assert.equal(validatorStore.attempts.get('request_validator_preview').status,'succeeded');
});

test('受控 Provider 通道可串联 CREATE Planner、Writer、Validator 的浏览器流水线参数',async()=>{
  const s=store(),channel=createProviderChannel({mode:'preview_mock',...s});
  const creativeBrief=createCreativeBrief(brief());
  const planResponse=await channel.execute(input({
    request_id:'request_e1_plan_1234',role:'planner',model:'deepseek-flash',brief:creativeBrief
  }));
  const plan=parseContentPlanJson(planResponse.content,creativeBrief);
  const writerResponse=await channel.execute(input({
    request_id:'request_e1_writer_1234',brief:creativeBrief,content_plan:plan,selected_mechanisms:plan.selected_mechanisms
  }));
  const writer=parseModelJson(writerResponse.content);
  const merged=mergeModelResult({brief:creativeBrief,source:null,modelResult:writer});
  const candidate={id:'ver_e1_candidate',title:merged.title,content:merged.content,
    generated_segment:merged.generatedSegment,output_kind:merged.outputKind};
  const validatorResponse=await channel.execute(input({
    request_id:'request_e1_validator_1234',role:'validator',model:'deepseek-flash',brief:creativeBrief,source:null,candidate
  }));
  const validation=parseSemanticValidationJson(validatorResponse.content);
  assert.equal(semanticValidationBlocks(validation,creativeBrief,{source:null,candidate}),false);
  assert.deepEqual([...s.attempts.values()].map(item=>item.status),['succeeded','succeeded','succeeded']);
  assert.deepEqual(s.calls.filter(item=>item[0]==='claim').map(item=>item[1].role),['planner','writer','validator']);
});

test('受控 Preview 的确定性上游错误记录 failed，超时记录 outcome_unknown',async()=>{
  for(const [scenario,expectedStatus,expectedCode]of[
    ['http_401','failed','PROVIDER_HTTP_401'],
    ['http_422','failed','PROVIDER_HTTP_422'],
    ['http_429','failed','PROVIDER_HTTP_429'],
    ['timeout','outcome_unknown','PROVIDER_TIMEOUT']
  ]){
    const s=store(),channel=createProviderChannel({mode:'preview_mock',...s});
    const requestId=`request_${scenario}_preview`;
    await assert.rejects(()=>channel.execute(input({request_id:requestId,controlled_scenario:scenario})),error=>error.code===expectedCode);
    assert.equal(s.attempts.get(requestId).status,expectedStatus);
    assert.equal(s.attempts.get(requestId).error_code,expectedCode);
    assert.equal(s.calls.filter(item=>item[0]==='sent').length,1);
    assert.equal(s.calls.filter(item=>item[0]==='finish').length,1);
  }
});

test('发送层错误 JSON 失败关闭且不自动重试',async()=>{
  const s=store();let providerCalls=0;
  const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async()=>{
    providerCalls++;return new Response('{not-json',{status:200});
  }});
  await assert.rejects(()=>channel.execute(input({request_id:'request_invalid_json'})),error=>error.code==='PROVIDER_RESPONSE_INVALID');
  assert.equal(providerCalls,1);
  assert.equal(s.attempts.get('request_invalid_json').status,'failed');
});

test('Validator 上游输出截断、内容缺失、JSON 无效或契约不合格都精确失败关闭',async()=>{
  const cases=[
    {requestId:'request_finish_length',expectedCode:'PROVIDER_OUTPUT_TRUNCATED',stage:'output_limit',choice:{finish_reason:'length',message:{content:'{"findings":['}}},
    {requestId:'request_reasoning_only',expectedCode:'PROVIDER_CONTENT_MISSING',stage:'message_content',choice:{finish_reason:'stop',message:{content:null,reasoning_content:'synthetic reasoning'}}},
    {requestId:'request_empty_content',expectedCode:'PROVIDER_CONTENT_MISSING',stage:'message_content',choice:{finish_reason:'stop',message:{content:''}}},
    {requestId:'request_invalid_validator_json',expectedCode:'VALIDATOR_JSON_INVALID',stage:'validator_json_parse',choice:{finish_reason:'stop',message:{content:'{"findings":['}}},
    {requestId:'request_invalid_validator_contract',expectedCode:'VALIDATOR_CONTRACT_INVALID',stage:'validator_contract',choice:{finish_reason:'stop',message:{content:'{}'}}}
  ];
  for(const {requestId,expectedCode,stage,choice}of cases){
    const s=store();let providerCalls=0;
    const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async()=>{
      providerCalls++;
      return new Response(JSON.stringify({model:'deepseek-flash',choices:[choice],usage:{prompt_tokens:10,completion_tokens:4096,total_tokens:4106}}),{status:200});
    }});
    await assert.rejects(()=>channel.execute(input({
      request_id:requestId,role:'validator',model:'deepseek-flash',
      source:{id:'ver_source',title:'合成来源',content:'合成来源正文。'},
      candidate:{id:'ver_candidate',title:'合成候选',content:'合成候选正文。',generated_segment:'合成候选正文。',output_kind:'full'}
    })),error=>error.code===expectedCode);
    assert.equal(providerCalls,1);
    assert.equal(s.attempts.get(requestId).status,'failed');
    assert.equal(s.attempts.get(requestId).error_code,expectedCode);
    assert.equal(s.attempts.get(requestId).diagnostics.failure_stage,stage);
    assert.equal(s.attempts.get(requestId).diagnostics.error_code,expectedCode);
    assert.equal(JSON.stringify(s.attempts.get(requestId).diagnostics).includes('synthetic reasoning'),false);
  }
});

test('DeepSeek Flash Validator 关闭思考后仍对合成冲突与非法审核结果失败关闭',async()=>{
  const source={id:'ver_source',title:'合成来源',content:'周一晚上，林溪与父亲通话。父亲明确仍在外地。旧记忆记录：林溪一直使用本名。'};
  const sourceMemory={characters:[{id:'mem_character_linxi',truth_status:'objective',certainty:'confirmed'}],events:[],persistent_facts:[],open_threads:[]};
  const makePayload=(findings=[])=>({
    findings,blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,
    preserve_status:{hard_met:true,soft_met:true,notes:[]},promise_payoff_status:{met:true,notes:[]},
    negative_constraint_status:{met:true,severity:'pass',notes:[]},
    candidate_internal_consistency:{consistent:true,notes:[]},candidate_story_memory:{}
  });
  const cases=[
    {name:'正常审核',candidate:'周二清晨，林溪按计划去上班。',findings:[],blocked:false},
    {name:'时间线冲突',candidate:'周一早晨，林溪回忆昨晚父亲已经回家。',findings:[{
      finding_type:'TIMELINE_CONFLICT',severity:'blocking',confidence:.99,source_priority:'source_version_fact',
      evidence:['周一晚上，林溪与父亲通话','周一早晨，林溪回忆昨晚父亲已经回家'],reason:'候选把来源中较晚发生的事件写成了更早时间的既成事实。'
    }],blocked:true},
    {name:'人物设定冲突',candidate:'林溪说自己从出生起就叫林海。',findings:[{
      finding_type:'STORY_FACT_CONFLICT',severity:'blocking',confidence:.99,source_priority:'source_version_fact',fact_basis:'confirmed_objective',
      evidence:['林溪一直使用本名','林溪说自己从出生起就叫林海'],reason:'候选无解释地推翻了来源中的已确认身份事实。'
    }],blocked:true},
    {name:'Story Memory 不一致',candidate:'林溪签字时改用了从未出现过的身份。',findings:[{
      finding_type:'STORY_FACT_CONFLICT',severity:'blocking',confidence:.99,source_priority:'source_version_fact',fact_basis:'confirmed_objective',
      memory_fact_ids:['mem_character_linxi'],evidence:['旧记忆记录：林溪一直使用本名','林溪签字时改用了从未出现过的身份'],reason:'候选与已确认的正式 Story Memory 身份事实冲突。'
    }],blocked:true}
  ];
  for(const [index,item]of cases.entries()){
    const s=store();let sentBody;
    const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async(_url,options)=>{
      sentBody=JSON.parse(options.body);
      return new Response(JSON.stringify({model:'deepseek-flash',choices:[{finish_reason:'stop',message:{content:JSON.stringify(makePayload(item.findings))}}]}),{status:200});
    }});
    const candidate={id:`ver_candidate_${index}`,title:'合成候选',content:item.candidate,generated_segment:item.candidate,output_kind:'full'};
    const result=await channel.execute(input({request_id:`request_validator_semantic_${index}`,role:'validator',model:'deepseek-flash',source,candidate,memory:sourceMemory}));
    assert.deepEqual(sentBody.thinking,{type:'disabled'},item.name);
    assert.deepEqual(sentBody.response_format,{type:'json_object'},item.name);
    assert.equal(sentBody.max_tokens,4_096,item.name);
    assert.equal(semanticValidationBlocks(parseSemanticValidationJson(result.content),brief(),{source,candidate,sourceMemory}),item.blocked,item.name);
  }

  for(const invalid of[
    {requestId:'request_validator_missing_evidence',content:JSON.stringify(makePayload([{
      finding_type:'TIMELINE_CONFLICT',severity:'blocking',confidence:.99,source_priority:'source_version_fact',evidence:[],reason:'声称存在冲突但没有提供证据。'
    }])),expected:'VALIDATOR_CONTRACT_INVALID'},
    {requestId:'request_validator_bad_json_case',content:'{"findings":[',expected:'VALIDATOR_JSON_INVALID'}
  ]){
    const s=store();let providerCalls=0;
    const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async()=>{
      providerCalls++;
      return new Response(JSON.stringify({model:'deepseek-flash',choices:[{finish_reason:'stop',message:{content:invalid.content}}]}),{status:200});
    }});
    await assert.rejects(()=>channel.execute(input({request_id:invalid.requestId,role:'validator',model:'deepseek-flash',source,
      candidate:{id:'ver_candidate_invalid',title:'合成候选',content:'合成候选正文。',generated_segment:'合成候选正文。',output_kind:'full'},memory:sourceMemory})),
    error=>error.code===invalid.expected);
    assert.equal(providerCalls,1,invalid.requestId);
    assert.equal(s.attempts.get(invalid.requestId).status,'failed',invalid.requestId);
  }
});

test('浏览器将已收到的 Provider 无效响应归为确定失败而非 outcome_unknown',()=>{
  assert.equal(isDefinitiveProviderFailure('PROVIDER_RESPONSE_INVALID'),true);
  assert.equal(isDefinitiveProviderFailure('PROVIDER_OUTPUT_TRUNCATED'),true);
  assert.equal(isDefinitiveProviderFailure('PROVIDER_CONTENT_MISSING'),true);
  assert.equal(isDefinitiveProviderFailure('VALIDATOR_JSON_INVALID'),true);
  assert.equal(isDefinitiveProviderFailure('VALIDATOR_CONTRACT_INVALID'),true);
  assert.equal(isDefinitiveProviderFailure('PROVIDER_HTTP_502'),true);
  assert.equal(isDefinitiveProviderFailure('PROVIDER_TIMEOUT'),false);
  assert.equal(isDefinitiveProviderFailure('NETWORK_ERROR'),false);
});

test('受控故障标志不能进入付费通道且未知场景在发送前失败关闭',async()=>{
  let s=store(),channel=createProviderChannel({mode:'preview_mock',...s});
  await assert.rejects(()=>channel.execute(input({controlled_scenario:'unknown_scenario'})),error=>error.code==='CONTROLLED_SCENARIO_INVALID');
  assert.equal(s.attempts.get('request_12345678').status,'failed');
  s=store();channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret'});
  await assert.rejects(()=>channel.execute(input({controlled_scenario:'http_401'})),error=>error.code==='CONTROLLED_SCENARIO_FORBIDDEN');
  assert.equal(s.calls.length,0);
});

test('通道超时上限为平台 120 秒保留至少 10 秒收尾空间',()=>{
  assert.equal(PROVIDER_CHANNEL_MAX_TIMEOUT_MS,110_000);
  const s=store();
  assert.throws(()=>createProviderChannel({mode:'paid',...s,timeoutMs:110_001}),/INVALID_PROVIDER_TIMEOUT/u);
});

test('真实烟雾通道在 Provider 调用前拒绝超出预算的消息体',async()=>{
  const s=store();let providerCalls=0;
  const channel=createProviderChannel({mode:'paid',...s,resolveSecret:async()=> 'test-only-secret',fetchImpl:async()=>{
    providerCalls++;throw new Error('不应调用');
  }});
  await assert.rejects(()=>channel.execute(input({brief:{...brief(),user_instruction:'合'.repeat(PROVIDER_CHANNEL_MAX_MESSAGE_BYTES)}})),
    error=>error.code==='PROVIDER_SMOKE_INPUT_TOO_LARGE');
  assert.equal(providerCalls,0);
  assert.equal(s.attempts.get('request_12345678').status,'failed');
});
