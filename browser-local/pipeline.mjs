import {sha256,parseModelJson,parseContentPlanJson,parseSemanticValidationJson,semanticValidationFindings,semanticValidationBlocks,VALIDATOR_VERSION} from '../worker/core.mjs';
import {changeWork as changeStoredWork,fail,uid,now,captureStorageScope,assertStorageScope} from './store.mjs';
import {requireWork as readDomainWork,versionOf,versionMemory,saveCandidate as saveDomainCandidate,verifyCandidate} from './domain.mjs';

const definitiveProviderFailurePattern=/^PROVIDER_HTTP_\d+$|AUTH_REQUIRED|CONSENT_REQUIRED|REAL_AI_DISABLED|RATE_LIMITED|TEMPORARY_KEY_REQUIRED|PROVIDER_CONCURRENCY_LIMIT|EXECUTION_MODE_CHANGED|WORKBENCH_AUTHORIZATION_REQUIRED|WORKBENCH_PROVIDER_UNAVAILABLE|PROVIDER_RESPONSE_INVALID|PROVIDER_OUTPUT_TRUNCATED|PROVIDER_CONTENT_MISSING|VALIDATOR_JSON_INVALID|VALIDATOR_CONTRACT_INVALID|FORMAT|OUTPUT|MODEL_JSON/u;

export function isDefinitiveProviderFailure(code){
  return definitiveProviderFailurePattern.test(String(code||''))||new Set(['CUSTOM_ENDPOINT_REJECTED','CUSTOM_ENDPOINT_NOT_PUBLIC','CUSTOM_REQUEST_INVALID','CUSTOM_DNS_FAILED','CUSTOM_REDIRECT_REJECTED','CUSTOM_PROVIDER_DISABLED']).has(String(code||''));
}

export async function recoverInterrupted(id,{scope=captureStorageScope()}={}){
  const requireWork=id=>readDomainWork(id,{scope});
  const changeWork=(id,update,options={})=>changeStoredWork(id,update,{...options,scope});
  const w=await requireWork(id);
  for(const t of w.tasks.filter(t=>['generating','validating'].includes(t.status))){
    await navigator.locks.request(`dramago-task:${t.id}`,{ifAvailable:true},async lock=>{
      if(!lock)return;await changeWork(id,x=>{const task=x.tasks.find(a=>a.id===t.id);if(!['generating','validating'].includes(task.status))return x;
        task.status='failed';task.outcome_unknown=true;task.retry_confirmation_required=true;task.error_code='OUTCOME_UNKNOWN';
        task.error_message='上次 AI 请求可能已发送并产生费用，但本地未收到最终结果；没有自动重发。';
        for(const a of task.attempts)if(a.status==='prepared'||a.status==='sent'){a.status='outcome_unknown';a.finished_at=now();}
        const run=x.validation_runs.find(r=>r.id===task.active_run_id);if(run&&run.status==='running'){run.status='outcome_unknown';run.finished_at=now();}
        const v=versionOf(x,task.result_version_id);if(v&&run){v.validation_status='outcome_unknown';v.can_auto_apply=false;}return x;});
    });
  }
}
export async function executeStage(workId,taskId,role,{call,selection=null,allowRevalidation=false,authorizationId=null,executionMode=null,scope=captureStorageScope()}={}){
  const requireWork=id=>readDomainWork(id,{scope});
  const changeWork=(id,update,options={})=>changeStoredWork(id,update,{...options,scope});
  const saveCandidate=(id,taskId,result)=>saveDomainCandidate(id,taskId,result,{scope});
  return navigator.locks.request(`dramago-task:${taskId}`,{ifAvailable:true},async lock=>{
    if(!lock)fail('TASK_BUSY','另一标签页正在处理此任务；没有重复调用。');
    let w=await requireWork(workId),task=w.tasks.find(t=>t.id===taskId);
    if(!task)fail('TASK_NOT_FOUND','任务不属于此作品。');
    const candidate=versionOf(w,task.result_version_id),source=versionOf(w,task.source_version_id);
    if(role==='planner'&&(task.current_stage!=='pending_plan'||task.attempts.some(a=>a.role==='planner')))fail('RETRY_CONFIRMATION_REQUIRED','Planner 不会自动重发；请确认费用后新建任务。');
    if(role==='writer'&&(task.current_stage!=='pending_write'||task.attempts.some(a=>a.role==='writer')))fail('RETRY_CONFIRMATION_REQUIRED','Writer 不会自动重发；请确认费用后新建任务。');
    if(role==='validator'){
      await verifyCandidate(w,candidate);
      if(!allowRevalidation&&task.attempts.some(a=>a.role==='validator'))fail('RETRY_CONFIRMATION_REQUIRED','请主动重新检查，不会自动重试。');
    }
    if(w.current_version_id!==(task.source_version_id||null))fail('SOURCE_VERSION_CONFLICT','来源已变化，不发送请求。');
    const roleProvider=role==='planner'?task.planner_provider_id:task[`${role}_provider_id`];
    const roleModel=role==='planner'?task.planner_model_id:task[`${role}_model_id`];
    const provider=selection?.provider||roleProvider,model=selection?.model||roleModel;
    const run=role==='validator'?{id:uid('validation'),candidate_version_id:candidate.id,content_hash:candidate.content_hash,
      source_version_id:source?.id||null,source_content_hash:source?.content_hash||null,brief_hash:await sha256(JSON.stringify(task.creative_brief)),
      validator_version:VALIDATOR_VERSION,provider,model,status:'running',created_at:now(),result:null}:null;
    await changeWork(workId,x=>{const t=x.tasks.find(t=>t.id===taskId);if(['generating','validating'].includes(t.status))fail('TASK_BUSY','任务正在执行。');
      t.status=role==='validator'?'validating':'generating';t.current_stage=role==='planner'?'planning':role==='writer'?'write':'validate';t.outcome_unknown=false;
      if(run){x.validation_runs.push(run);t.active_run_id=run.id;const v=versionOf(x,candidate.id);v.current_validation_run_id=run.id;v.validation_status='running';v.can_auto_apply=false;}return x;},{expectedRevision:w.revision});
    let activeAttempt=null;
    const finishAttempt=async(attempt,status,errorCode=null,usage=null,diagnostics=null)=>changeWork(workId,x=>{const t=x.tasks.find(t=>t.id===taskId),a=t.attempts.find(a=>a.id===attempt.id);Object.assign(a,{status,error_code:errorCode,finished_at:now(),usage,diagnostics});return x;});
    const invoke=async(attemptRole,attemptProvider,attemptModel,extra={})=>{
      const attempt={id:uid('attempt'),role:attemptRole,provider:attemptProvider,model:attemptModel,status:'prepared',prepared_at:now(),sent_at:null,finished_at:null};
      activeAttempt=attempt;
      await changeWork(workId,x=>{const t=x.tasks.find(t=>t.id===taskId);t.attempts.push(attempt);t.transport_attempts=Number(t.transport_attempts||0)+1;if(attemptRole.startsWith('format_repair'))t.format_repair_attempts=Number(t.format_repair_attempts||0)+1;return x;});
      await changeWork(workId,x=>{const t=x.tasks.find(t=>t.id===taskId),a=t.attempts.find(a=>a.id===attempt.id);if(!['generating','validating'].includes(t.status))fail('TASK_STOPPED','任务已停止。');Object.assign(a,{status:'sent',sent_at:now()});return x;});
      const latest=await requireWork(workId),latestTask=latest.tasks.find(t=>t.id===taskId);
      try{
        assertStorageScope(scope);
        const response=await call({request_id:attempt.id,authorization_id:authorizationId||latestTask.edge_authorization_id,role:attemptRole,provider:attemptProvider,model:attemptModel,
          execution_mode:executionMode||latestTask.edge_execution_mode||undefined,
          brief:latestTask.creative_brief,context:latestTask.context,source,candidate,memory:versionMemory(latest,source),content_plan:latestTask.content_plan,
          selected_mechanisms:latestTask.selected_mechanisms||[],...extra});
        assertStorageScope(scope);
        return{response,attempt};
      }catch(error){const known=isDefinitiveProviderFailure(error.code);await finishAttempt(attempt,known?'failed':'outcome_unknown',error.code||'NETWORK_ERROR',null,error.diagnostics||null);throw error;}
    };
    try{
      if(role==='planner'){
        const{response,attempt}=await invoke('planner',provider,model),plan=parseContentPlanJson(response.content,task.creative_brief);
        await changeWork(workId,x=>{const t=x.tasks.find(t=>t.id===taskId);t.content_plan=plan;t.selected_mechanisms=plan.selected_mechanisms;t.creative_brief={...t.creative_brief,create_pipeline:'content_intelligence_v0.1',content_plan:plan,selected_mechanisms:plan.selected_mechanisms};t.status='pending';t.current_stage='pending_write';return x;});
        await finishAttempt(attempt,'succeeded',null,response.usage||null,response.diagnostics||null);activeAttempt=null;
      }else if(role==='writer'){
        let invocation=await invoke('writer',provider,model),parsed,lastFormatError=null;
        for(let repairIndex=0;repairIndex<=2;repairIndex++){
          try{
            parsed=parseModelJson(invocation.response.content);
            await finishAttempt(invocation.attempt,'succeeded',null,invocation.response.usage||null,invocation.response.diagnostics||null);activeAttempt=null;lastFormatError=null;break;
          }catch(error){
            await finishAttempt(invocation.attempt,'failed',error.code||'PROVIDER_FORMAT_INVALID',invocation.response.usage||null,invocation.response.diagnostics||null);activeAttempt=null;
            if(error.code!=='PROVIDER_FORMAT_INVALID')throw error;
            lastFormatError=error;
            if(repairIndex===2)break;
            invocation=await invoke(`format_repair_${repairIndex+1}`,provider,model,{previous_response:invocation.response.content});
          }
        }
        if(lastFormatError)throw lastFormatError;
        await saveCandidate(workId,taskId,parsed);
      }else{
        const{response,attempt}=await invoke('validator',provider,model);
        const parsed=parseSemanticValidationJson(response.content);
        const {deterministic}=await verifyCandidate(await requireWork(workId),candidate);
        const checks=[...deterministic,...semanticValidationFindings(parsed,{candidate_version_id:candidate.id,content_hash:candidate.content_hash,validator_version:VALIDATOR_VERSION},task.creative_brief,{source,candidate,sourceMemory:versionMemory(w,source)})];
        const blocked=semanticValidationBlocks(parsed,task.creative_brief,{source,candidate,sourceMemory:versionMemory(w,source)})||checks.some(c=>c.status==='fail');
        await changeWork(workId,x=>{const t=x.tasks.find(t=>t.id===taskId),v=versionOf(x,candidate.id),r=x.validation_runs.find(r=>r.id===run.id);
          if(t.status!=='validating'||v.content_hash!==candidate.content_hash)fail('VALIDATION_STALE','候选已变化，结果不能放行。');
          r.result=JSON.parse(response.content);r.status=blocked?'blocked':'passed';r.finished_at=now();r.usage=response.usage;r.diagnostics=response.diagnostics||null;r.controlled=response.controlled===true;
          v.checks=checks;v.validation_status=r.status;v.validator_version=VALIDATOR_VERSION;v.can_auto_apply=!blocked;t.status='completed';t.current_stage='completed';t.validation_status=r.status;return x;});
        await finishAttempt(attempt,'succeeded',null,response.usage||null,response.diagnostics||null);activeAttempt=null;
      }
    }catch(e){
      const known=isDefinitiveProviderFailure(e.code);
      const errorCode=e.code||'NETWORK_ERROR';
      await changeWork(workId,x=>{const t=x.tasks.find(t=>t.id===taskId);
        if(activeAttempt){const a=t.attempts.find(a=>a.id===activeAttempt.id);if(a&&!a.finished_at){a.status=known?'failed':'outcome_unknown';a.error_code=e.code||'NETWORK_ERROR';a.diagnostics=e.diagnostics||null;a.finished_at=now();}}
        t.status='failed';t.error_code=errorCode;t.outcome_unknown=!known;t.retry_confirmation_required=true;
        t.error_message=known?`请求未成功（${errorCode}），没有自动重试。`:'远端结果无法确认，可能已产生费用；没有自动重发。';
        if(run){const r=x.validation_runs.find(r=>r.id===run.id);r.status=known?'unavailable':'outcome_unknown';r.error_code=errorCode;r.diagnostics=e.diagnostics||null;r.finished_at=now();const v=versionOf(x,candidate.id);v.validation_status=r.status;v.can_auto_apply=false;}return x;});
      throw e;
    }
    return requireWork(workId);
  });
}
