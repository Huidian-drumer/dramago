const crypto=require('node:crypto');

const ROLES=new Set(['planner','writer','format_repair_1','format_repair_2','validator']);
const PROVIDERS=new Set(['deepseek','zhipu','qwen_bailian','siliconflow','openrouter']);
// Mirrored from the hosted registry and checked against it in the policy tests.
// Public callers cannot authorize arbitrary model strings as stored metadata.
const BYOK_MODELS={
  deepseek:{planner:['deepseek-v4-pro','deepseek-flash'],writer:['deepseek-v4-pro','deepseek-flash'],validator:['deepseek-flash']},
  zhipu:{planner:['glm-4.7','glm-4.7-flash'],writer:['glm-4.7','glm-4.7-flash'],validator:['glm-4.7-flash']},
  qwen_bailian:{planner:['qwen-plus'],writer:['qwen-plus'],validator:['qwen-plus']},
  siliconflow:{planner:['deepseek-ai/DeepSeek-V3.2'],writer:['deepseek-ai/DeepSeek-V3.2'],validator:['deepseek-ai/DeepSeek-V3.2']},
  openrouter:{planner:['openrouter/free'],writer:['openrouter/free'],validator:['openrouter/free']}
};
const SAFE_ID=/^[a-zA-Z0-9_-]{8,120}$/;
const CLIENT_REQUEST_ID=/^[a-zA-Z0-9_-]{8,100}$/;
const AUTHORIZATION_TTL_MS=20*60*1000;
const SAFE_HASH=/^[a-f0-9]{64}$/;
const SAFE_ERROR=/^[A-Z][A-Z0-9_]{1,80}$/;
const OPERATIONS=new Set(['CREATE','EXPAND','REWRITE','CONTINUE']);
const FINAL_ATTEMPT_STATES=new Set(['succeeded','failed','outcome_unknown']);
const SAFE_FAILURE_STAGE=/^[a-z][a-z0-9_]{1,79}$/;
const PROVIDER_DIAGNOSTIC_FIELDS=new Set(['finish_reason','has_content','content_length','has_reasoning_content','reasoning_content_length',
  'prompt_tokens','completion_tokens','reasoning_tokens','failure_stage','error_code','upstream_error_code','retry_after','error_body_truncated']);

function error(code){const value=new Error(code);value.code=code;throw value;}
function hash(value){return crypto.createHash('sha256').update(String(value)).digest('hex');}
function executionMode(value){
  const mode=value===undefined?'preview_mock':value;
  if(!['preview_mock','paid_smoke','byok'].includes(mode))error('EXECUTION_MODE_CHANGED');
  return mode;
}
function assertByokTarget(item){
  if(item.provider==='custom')return; // Mode, hash and model are checked by targetOf.
  const role=item.role.startsWith('format_repair')?'writer':item.role;
  if(!Object.hasOwn(BYOK_MODELS,item.provider)||!BYOK_MODELS[item.provider][role]?.includes(item.model))error('AUTHORIZATION_SCOPE_INVALID');
}
function targetOf(item,mode='preview_mock'){
  if(!item||!ROLES.has(item.role)||typeof item.model!=='string'||item.model.length<1||item.model.length>120)error('AUTHORIZATION_SCOPE_INVALID');
  if(item.provider==='custom'){
    if(mode!=='byok'||!SAFE_HASH.test(item.endpoint_hash||'')||item.model.trim()!==item.model||/[\u0000-\u001f\u007f]/.test(item.model))error('AUTHORIZATION_SCOPE_INVALID');
    return `${item.role}:custom:${item.model}:${item.endpoint_hash}`;
  }
  if(!PROVIDERS.has(item.provider))error('AUTHORIZATION_SCOPE_INVALID');
  return `${item.role}:${item.provider}:${item.model}`;
}
function validateAuthorization(input){
  const execution_mode=executionMode(input?.execution_mode);
  if(input?.confirm_cost!==true||input?.confirm_disclosure!==true)error('CONSENT_REQUIRED');
  const stages=Array.isArray(input.stages)?input.stages:[],models=Array.isArray(input.models)?input.models:[];
  if(!stages.length||stages.length>5||new Set(stages).size!==stages.length||stages.some(stage=>!ROLES.has(stage))||models.length!==stages.length)error('AUTHORIZATION_SCOPE_INVALID');
  const targets=models.map(item=>targetOf(item,execution_mode));
  if(stages.some(stage=>!models.some(model=>model.role===stage)))error('AUTHORIZATION_SCOPE_INVALID');
  if(execution_mode==='byok'){
    models.forEach(assertByokTarget);
    if(input.scenario)error('CONTROLLED_SCENARIO_FORBIDDEN');
  }
  const scenario=['','writer_invalid_once','writer_invalid_twice','writer_invalid_all'].includes(input.scenario)?input.scenario:'';
  if(input.request_id!==undefined&&(typeof input.request_id!=='string'||!CLIENT_REQUEST_ID.test(input.request_id)))error('REQUEST_ID_INVALID');
  return{stages,targets,scenario,execution_mode,request_id:input.request_id||null,has_custom:models.some(item=>item.provider==='custom')};
}
function controlPolicy(env={}){
  const limit=(name,fallback,max)=>{
    if(env[name]===undefined||env[name]==='')return fallback;
    if(!/^[1-9][0-9]*$/.test(String(env[name])))error('CONTROL_POLICY_INVALID');
    const value=Number(env[name]);if(!Number.isSafeInteger(value)||value>max)error('CONTROL_POLICY_INVALID');return value;
  };
  return{
    account_active:limit('DRAMAGO_AUTH_ACCOUNT_ACTIVE_LIMIT',8,8),
    global_active:limit('DRAMAGO_AUTH_GLOBAL_ACTIVE_LIMIT',512,512),
    account_hourly:limit('DRAMAGO_AUTH_ACCOUNT_HOURLY_LIMIT',24,1000),
    global_hourly:limit('DRAMAGO_AUTH_GLOBAL_HOURLY_LIMIT',1000,100000),
    feedback_account_daily:limit('DRAMAGO_FEEDBACK_ACCOUNT_DAILY_LIMIT',3,20),
    feedback_global_daily:limit('DRAMAGO_FEEDBACK_GLOBAL_DAILY_LIMIT',100,1000)
  };
}
function validateFeedback(input,{finish=false}={}){
  if(typeof input?.request_id!=='string'||!CLIENT_REQUEST_ID.test(input.request_id))error('REQUEST_ID_INVALID');
  if(finish){
    if(!['sent','failed','unknown'].includes(input.status))error('FEEDBACK_STATE_INVALID');
    return{request_id:input.request_id,status:input.status};
  }
  if(typeof input.message_hash!=='string'||!SAFE_HASH.test(input.message_hash))error('FEEDBACK_HASH_INVALID');
  return{request_id:input.request_id,message_hash:input.message_hash};
}
function validateExecution(input){
  if(!SAFE_ID.test(String(input?.authorization_id||''))||!SAFE_ID.test(String(input?.request_id||'')))error('REQUEST_ID_INVALID');
  const target=targetOf(input);
  if(!OPERATIONS.has(input.operation))error('OPERATION_REQUIRED');
  const expected=input.operation==='CONTINUE'?'continuation':input.target_scope_type==='selection'?'segment':'full';
  if(input.expected_output_kind!==expected)error('OUTPUT_KIND_MISMATCH');
  return{authorization_id:input.authorization_id,request_id:input.request_id,role:input.role,target,operation:input.operation,expected_output_kind:expected};
}
function validateProviderClaim(input){
  if(!SAFE_ID.test(String(input?.authorization_id||''))||!SAFE_ID.test(String(input?.request_id||'')))error('REQUEST_ID_INVALID');
  const execution_mode=executionMode(input.execution_mode),target=targetOf(input,execution_mode);
  if(input.target!==target||!SAFE_HASH.test(String(input.owner_hash||''))||!SAFE_HASH.test(String(input.request_hash||'')))error('PROVIDER_BINDING_INVALID');
  if(execution_mode==='byok')assertByokTarget(input);
  return{authorization_id:input.authorization_id,request_id:input.request_id,role:input.role,provider:input.provider,model:input.model,target,owner_hash:input.owner_hash,request_hash:input.request_hash,execution_mode,
    ...(input.provider==='custom'?{endpoint_hash:input.endpoint_hash}:{})};
}
function validateProviderTransition(input,{finish=false}={}){
  if(!SAFE_ID.test(String(input?.request_id||''))||!SAFE_HASH.test(String(input.owner_hash||'')))error('PROVIDER_BINDING_INVALID');
  if(!finish)return{request_id:input.request_id,owner_hash:input.owner_hash};
  if(!FINAL_ATTEMPT_STATES.has(input.status))error('ATTEMPT_STATE_INVALID');
  const errorCode=input.error_code==null?null:String(input.error_code);
  if(input.status==='succeeded'&&errorCode!==null)error('ATTEMPT_STATE_INVALID');
  if(input.status!=='succeeded'&&!SAFE_ERROR.test(errorCode||''))error('ATTEMPT_STATE_INVALID');
  const diagnostics=validateProviderDiagnostics(input.diagnostics,errorCode);
  return{request_id:input.request_id,owner_hash:input.owner_hash,status:input.status,error_code:errorCode,diagnostics};
}
function validateProviderDiagnostics(value,errorCode){
  if(value==null)return null;
  if(!value||typeof value!=='object'||Array.isArray(value))error('ATTEMPT_DIAGNOSTICS_INVALID');
  if(Object.keys(value).some(key=>!PROVIDER_DIAGNOSTIC_FIELDS.has(key)))error('ATTEMPT_DIAGNOSTICS_INVALID');
  const integer=key=>{
    const item=value[key];
    if(item==null)return null;
    if(!Number.isSafeInteger(item)||item<0||item>1000000000)error('ATTEMPT_DIAGNOSTICS_INVALID');
    return item;
  };
  const finishReason=value.finish_reason==null?null:String(value.finish_reason);
  const failureStage=value.failure_stage==null?null:String(value.failure_stage);
  const diagnosticError=value.error_code==null?null:String(value.error_code);
  if(finishReason!==null&&!/^[a-zA-Z0-9_-]{1,40}$/.test(finishReason))error('ATTEMPT_DIAGNOSTICS_INVALID');
  if(failureStage!==null&&!SAFE_FAILURE_STAGE.test(failureStage))error('ATTEMPT_DIAGNOSTICS_INVALID');
  if(diagnosticError!==errorCode)error('ATTEMPT_DIAGNOSTICS_INVALID');
  const result={
    finish_reason:finishReason,
    has_content:value.has_content===true,content_length:integer('content_length')||0,
    has_reasoning_content:value.has_reasoning_content===true,reasoning_content_length:integer('reasoning_content_length')||0,
    prompt_tokens:integer('prompt_tokens'),completion_tokens:integer('completion_tokens'),reasoning_tokens:integer('reasoning_tokens'),
    failure_stage:failureStage,error_code:diagnosticError
  };
  if(value.upstream_error_code!=null){
    const upstream=String(value.upstream_error_code);
    if(!/^[a-zA-Z0-9_.:-]{1,80}$/.test(upstream))error('ATTEMPT_DIAGNOSTICS_INVALID');
    result.upstream_error_code=upstream;
  }
  if(value.retry_after!=null){
    const retryAfter=String(value.retry_after);
    if(retryAfter.length>120||!/^[a-zA-Z0-9,: +\-]+$/.test(retryAfter))error('ATTEMPT_DIAGNOSTICS_INVALID');
    result.retry_after=retryAfter;
  }
  if(value.error_body_truncated===true)result.error_body_truncated=true;
  return result;
}
function controlledResult(input,scenario=''){
  if(input.role==='planner')return{identity_fantasy:'在作者指定身份中承担真实选择',core_conflict:'既有生活与新责任发生冲突',audience_expectation:'看见主角以行动回应冲突',primary_agency:'主角主动完成关键决定',main_payoff:'核心承诺形成可观察结果',ending_mode:'按作者要求收束',negative_constraints:[],opening_promises:['开头身份承诺获得后续回应'],required_payoffs:['主角以行动兑现选择'],selected_mechanisms:[]};
  if(input.role==='writer'&&['writer_invalid_once','writer_invalid_twice','writer_invalid_all'].includes(scenario))return'not-json';
  if(input.role==='format_repair_1'&&['writer_invalid_twice','writer_invalid_all'].includes(scenario))return'not-json';
  if(input.role==='format_repair_2'&&scenario==='writer_invalid_all')return'not-json';
  if(input.role==='writer'||input.role.startsWith('format_repair'))return{title:'腾讯 Preview 受控合成短剧',output_kind:input.expected_output_kind,content:'【腾讯 Preview 受控 Provider 输出，非真实 AI 创作】\n\n第二天清晨，你整理好桌上的信件，把尚未完成的事逐项记下。\n\n你推开门，按照昨天的约定去见朋友。问题尚未结束，但下一步已经清楚。'};
  return{findings:[],blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,preserve_status:{hard_met:true,soft_met:true,notes:[]},promise_payoff_status:{met:true,notes:[]},negative_constraint_status:{met:true,notes:[]},candidate_internal_consistency:{consistent:true,notes:[]},candidate_story_memory:{completeness:'incomplete',characters:[],events:[],persistent_facts:[],open_threads:[]}};
}

module.exports={ROLES,SAFE_ID,AUTHORIZATION_TTL_MS,error,hash,executionMode,targetOf,validateAuthorization,validateExecution,validateProviderClaim,validateProviderTransition,validateProviderDiagnostics,controlledResult,controlPolicy,validateFeedback};
