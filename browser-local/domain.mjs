import {sha256,createCreativeBrief,assertOperationRoutingContract,assertSourceVersionHash,mergeModelResult,
  runDeterministicChecks,canAutoApply,normalizeStoryMemory,conservativeStoryMemoryView,
  parseSemanticValidationJson,semanticValidationFindings,semanticValidationBlocks,VALIDATOR_VERSION} from '../worker/core.mjs';
import {fail,uid,now,readWork,changeWork,newWork,blankWorkRecord,listWorks,captureStorageScope} from './store.mjs';
import {HOSTED_PROVIDER_IDS,assertProviderModel} from '../worker/provider-registry.mjs';
export {newWork,listWorks};
export const versionOf=(w,id)=>w.versions.find(v=>v.id===id)||null;
export const sourceOf=(w,v)=>v.parent_version_id?versionOf(w,v.parent_version_id):null;
export const currentOf=w=>versionOf(w,w.current_version_id);
export const versionMemory=(w,v)=>v&&w.memories[v.id]?.content_hash===v.content_hash
  ?conservativeStoryMemoryView(w.memories[v.id].memory):normalizeStoryMemory({}, {content:v?.content||'',versionId:v?.id||null});
const binding=v=>({candidate_version_id:v.id,content_hash:v.content_hash,validator_version:VALIDATOR_VERSION});
export async function requireWork(id,{scope=captureStorageScope(),allowDeleted=false}={}){const w=await readWork(id,scope);if(!w)fail('WORK_NOT_FOUND','本地作品不存在。');if(w.deleted_at&&!allowDeleted)fail('WORK_IN_RECYCLE_BIN','作品在回收站中，请先恢复后再打开。');return w;}
export async function recycleWork(id,{action,expected_revision},{scope=captureStorageScope()}={}){
  if(!['trash','restore'].includes(action))fail('RECYCLE_ACTION_INVALID','回收站操作无效。');
  if(!Number.isInteger(expected_revision)||expected_revision<1)fail('REVISION_REQUIRED','请刷新作品列表后重试。');
  await requireWork(id,{scope,allowDeleted:true});
  return changeWork(id,x=>{
    if(action==='trash'&&x.deleted_at)fail('WORK_IN_RECYCLE_BIN','作品已在回收站中。');
    if(action==='restore'&&!x.deleted_at)fail('WORK_NOT_IN_RECYCLE_BIN','作品不在回收站中。');
    if(action==='trash'&&x.tasks.some(t=>['pending','generating','validating'].includes(t.status)))fail('WORK_TASK_ACTIVE','请先停止当前创作任务，再移入回收站。');
    const at=now();x.deleted_at=action==='trash'?at:null;
    (x.recycle_history||=[]).push({id:uid('recycle'),action,at,current_version_id:x.current_version_id});return x;
  },{scope,expectedRevision:expected_revision});
}
export function formalStoryOverview(w){
  const v=currentOf(w),m=versionMemory(w,v);
  const mainline=(m.events||[]).filter(e=>e.causes?.length||e.results?.length).map(e=>({...e,event:`${e.event}${e.causes?.length?` · 起因：${e.causes.join('、')}`:''}${e.results?.length?` · 结果：${e.results.join('、')}`:''}`}));
  return {version_id:v?.id||null,content_hash:v?.content_hash||null,memory_completeness:m.completeness,
    characters:m.characters||[],important_facts:m.persistent_facts||[],
    timeline:[...(m.events||[])].sort((a,b)=>(a.sequence??Number.MAX_SAFE_INTEGER)-(b.sequence??Number.MAX_SAFE_INTEGER)),
    mainline,plot_nodes:mainline,unresolved_conflicts:(m.open_threads||[]).filter(x=>x.status!=='resolved'),
    foreshadowing:(m.open_threads||[]).filter(x=>/伏笔|承诺|秘密|线索|待回收/u.test(x.thread||'')),
    evidence_notice:'仅展示当前采用版本的保守记忆；手写版本未自动提取，记忆可能不完整。作者计划与候选提案不属于正式剧情。'};
}
export async function saveVersion(id,input,{scope=captureStorageScope()}={}){
  const create=!id,w=create?blankWorkRecord(input.title):await requireWork(id,{scope}),source=currentOf(w);
  id=w.id;
  if((input.source_version_id||null)!==(source?.id||null))fail('SOURCE_VERSION_CONFLICT','来源版本已经变化。');
  const content=String(input.content||''),title=String(input.title||w.title).trim().slice(0,160);
  if(!content.trim()||content.length>100000)fail('CONTENT_INVALID','正文需为 1–100000 字符。');
  const v={id:uid('ver'),work_id:id,parent_version_id:source?.id||null,title,content,content_hash:await sha256(content),
    operation:'MANUAL_EDIT',status:'adopted',validation_status:'pending',checks:[],created_at:now(),adopted_at:now(),can_auto_apply:false};
  const memory=normalizeStoryMemory({}, {content,versionId:v.id});
  await changeWork(id,previous=>{const x=previous||w;x.versions.push(v);x.current_version_id=v.id;x.title=title;x.memories[v.id]={content_hash:v.content_hash,memory};return x;},{scope,create,expectedRevision:create?null:w.revision});
  return {work_id:id,version:v};
}

import {SCREENPLAY_BREAKDOWN,productionShots} from './production-breakdown.mjs';
export {SCREENPLAY_BREAKDOWN,productionShots};
export function validProductionBoard(board,source){
  if(typeof source?.content!=='string'||!board||typeof board!=='object'||!Number.isSafeInteger(board.revision)||board.revision<1||
     Object.keys(board).some(key=>!['revision','shots','approved','sample','breakdown'].includes(key))||
     (Object.hasOwn(board,'breakdown')&&board.breakdown!==SCREENPLAY_BREAKDOWN)||
     !Array.isArray(board.shots)||board.shots.length!==productionShots(source.content,board).length||
     !board.shots.every(shot=>typeof shot==='string'&&shot.trim())||board.shots.join('').length>200000||
     typeof board.approved!=='boolean')return false;
  return board.sample===null||(board.approved&&typeof board.sample?.name==='string'&&board.sample.name.length<=255&&
    typeof board.sample.digest==='string'&&/^[a-f0-9]{64}$/u.test(board.sample.digest)&&
    Object.keys(board.sample).every(key=>['name','digest','seconds'].includes(key))&&Number.isFinite(board.sample.seconds)&&board.sample.seconds>0);
}
export async function restoreVersion(id,input,{scope=captureStorageScope()}={}){
  const w=await requireWork(id,{scope}),source=versionOf(w,input.source_version_id);
  if(!source||input.expected_current_version_id!==w.current_version_id)fail('SOURCE_VERSION_CONFLICT','历史来源不属于作品或当前版本已变化。');
  if(await sha256(source.content)!==source.content_hash)fail('HASH_MISMATCH','历史正文 Hash 不匹配。');
  const v={...source,id:uid('ver'),parent_version_id:w.current_version_id,operation:'RESTORE',status:'adopted',
    validation_status:'pending',current_validation_run_id:null,checks:[],can_auto_apply:false,created_at:now(),adopted_at:now(),restored_from:source.id};
  const memory=normalizeStoryMemory(versionMemory(w,source),{content:v.content,versionId:v.id});
  await changeWork(id,x=>{x.versions.push(v);x.current_version_id=v.id;x.title=v.title;x.memories[v.id]={content_hash:v.content_hash,memory};
    x.adoption_history.push({id:uid('restore'),source_version_id:source.id,new_current_version_id:v.id,previous_current_version_id:w.current_version_id,operation:'RESTORE',at:now()});return x;},{scope,expectedRevision:w.revision});
  return {version:v,work_id:id};
}
export async function verifyCandidate(w,v){
  if(!v||v.work_id!==w.id)fail('CANDIDATE_NOT_FOUND','候选不存在。');
  if(await sha256(v.content)!==v.content_hash)fail('HASH_MISMATCH','候选正文 Hash 不匹配。');
  const source=sourceOf(w,v),brief=v.creative_brief;
  if(!brief||brief.operation!==v.operation||brief.source_version_id!==(v.parent_version_id||null))fail('CONTRACT_MISMATCH','候选任务契约不完整。');
  if(v.parent_version_id&&!source)fail('SOURCE_NOT_FOUND','来源版本缺失。');
  if(source&&(await sha256(source.content)!==source.content_hash||source.content_hash!==v.source_content_hash))fail('SOURCE_HASH_MISMATCH','来源正文 Hash 不一致。');
  const contract=assertOperationRoutingContract(brief);
  if(v.output_kind!==contract.expected_output_kind||v.merge_strategy!==contract.merge_strategy)fail('OUTPUT_KIND_MISMATCH','输出或合并契约不一致。');
  const reconstructed=mergeModelResult({brief,source,modelResult:{title:v.title,content:v.output_kind==='full'?v.content:v.generated_segment,outputKind:v.output_kind}});
  if(reconstructed.content!==v.content)fail('MERGE_MISMATCH','完整候选与程序合并结果不一致。');
  return {brief,source,deterministic:runDeterministicChecks({brief,source,candidate:reconstructed,binding:binding(v)})};
}
export async function readiness(w,v){
  const reasons=[];let checks=[];
  try{
    const {brief,source,deterministic}=await verifyCandidate(w,v);checks=deterministic;
    const runs=w.validation_runs.filter(r=>r.candidate_version_id===v.id);
    const run=runs.at(-1);
    if(!run||run.id!==v.current_validation_run_id||run.status!=='passed')fail('VALIDATION_REQUIRED','当前检查不是通过状态；可查看历史或主动重新检查。');
    if(run.content_hash!==v.content_hash||run.source_version_id!==(source?.id||null)||run.source_content_hash!==(source?.content_hash||null)
      ||run.validator_version!==VALIDATOR_VERSION||!run.provider||!run.model||run.brief_hash!==await sha256(JSON.stringify(brief)))fail('VALIDATION_STALE','审核与候选、来源或任务绑定不一致。');
    const parsed=parseSemanticValidationJson(JSON.stringify(run.result));
    if(semanticValidationBlocks(parsed,brief,{source,candidate:v}))fail('VALIDATION_BLOCKED','内容检查仍有硬性阻断。');
    checks.push(...semanticValidationFindings(parsed,binding(v),brief,{source,candidate:v}));
    if(!canAutoApply(checks))fail('DETERMINISTIC_BLOCKED','确定性检查未通过。');
    if(w.current_version_id!==(v.parent_version_id||null))fail('SOURCE_VERSION_CONFLICT','当前正式版本已变化；候选不得覆盖新正文。');
    if(v.status!=='candidate')fail('NOT_CANDIDATE','此版本不是待采用候选。');
  }catch(error){reasons.push({code:error.code||'VALIDATION_INVALID',message:error.message});}
  return {can_adopt:!reasons.length,reasons,checks};
}
export async function adopt(id,versionId,{scope=captureStorageScope()}={}){
  const w=await requireWork(id,{scope}),v=versionOf(w,versionId),ready=await readiness(w,v);
  if(!ready.can_adopt)fail(ready.reasons[0].code,ready.reasons[0].message);
  const run=w.validation_runs.find(r=>r.id===v.current_validation_run_id);
  const memory=normalizeStoryMemory(run.result.candidate_story_memory||{}, {content:v.content,versionId:v.id});
  await changeWork(id,x=>{const target=versionOf(x,v.id);target.status='adopted';target.adopted_at=now();target.checks=ready.checks;
    x.current_version_id=v.id;x.title=v.title;x.memories[v.id]={content_hash:v.content_hash,memory,validation_run_id:run.id};
    x.adoption_history.push({id:uid('adopt'),candidate_version_id:v.id,previous_current_version_id:w.current_version_id,new_current_version_id:v.id,at:now()});return x;},{scope,expectedRevision:w.revision});
  return {version:{...v,status:'adopted'},work_id:id};
}
export function assertTaskModels(models,{customProvider=null,roles=['writer','validator','planner']}={}){
  for(const role of roles){
    const target=models[role]||(role==='planner'?models.validator:null);
    if(target?.provider==='custom'){
      if(!customProvider)fail('CUSTOM_PROVIDER_DISABLED','请先在设置中启用并保存自定义接口和模型。');
      const expected=customProvider[role==='writer'?'writer_model_id':'validator_model_id'];
      if(typeof target.model!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,119}$/u.test(target.model))fail('MODEL_ID_INVALID','自定义模型 ID 需为 1–120 个有效字符。');
      if(target.model!==expected)fail('MODEL_NOT_ALLOWED','所选自定义模型与已保存的角色配置不一致，请重新选择。');
    }else{
      if(!HOSTED_PROVIDER_IDS.includes(target?.provider))fail('PROVIDER_NOT_ALLOWED','请选择已配置的模型平台。');
      assertProviderModel(target.provider,target.model,role);
    }
  }
}
export async function createTask(id,input,models,{scope=models.storageScope||captureStorageScope(),customProvider=null}={}){
  assertTaskModels(models,{customProvider});
  const w=await requireWork(id,{scope});
  if(!['CREATE','EXPAND','REWRITE','CONTINUE'].includes(input.brief?.operation))fail('OPERATION_REQUIRED','请明确选择创作操作。');
  const brief=createCreativeBrief(input.brief),source=versionOf(w,brief.source_version_id),contract=assertOperationRoutingContract(brief);
  if(brief.source_version_id!==(w.current_version_id||null))fail('SOURCE_VERSION_CONFLICT','来源必须是当前正式版本。');
  if(brief.operation==='CREATE'&&w.current_version_id&&input.confirm_full_replacement!==true)fail('FULL_REPLACEMENT_CONFIRMATION_REQUIRED','请明确确认整篇重新生成。');
  if(source)await assertSourceVersionHash(source,input.source_hash);
  if(brief.operation!=='CREATE'&&!source)fail('SOURCE_REQUIRED','请先保存来源正文。');
  // Match the frozen Windows contract: Planner is an explicit CREATE option,
  // never an implicit extra model call.
  const useContentIntelligence=brief.operation==='CREATE'&&input.create_pipeline==='content_intelligence_v0.1';
  const task={id:uid('task'),work_id:id,operation:brief.operation,source_version_id:source?.id||null,source_hash:input.source_hash||null,
    creative_brief:brief,context:String(input.context||'').slice(0,10000),status:'pending',current_stage:useContentIntelligence?'pending_plan':'pending_write',created_at:now(),
    create_pipeline:useContentIntelligence?'content_intelligence_v0.1':'direct',content_plan:null,selected_mechanisms:[],
    writer_provider_id:models.writer.provider,writer_model_id:models.writer.model,validator_provider_id:models.validator.provider,validator_model_id:models.validator.model,
    planner_provider_id:models.planner?.provider||models.validator.provider,planner_model_id:models.planner?.model||models.validator.model,
    edge_authorization_id:models.authorization_id||null,
    edge_execution_mode:models.execution_mode||null,
    contract:{...contract,operation:brief.operation,source_version_id:source?.id||null,target_scope:brief.target_scope,writer_provider_id:models.writer.provider,writer_model_id:models.writer.model,validator_provider_id:models.validator.provider,validator_model_id:models.validator.model},attempts:[],transport_attempts:0,format_repair_attempts:0,outcome_unknown:false};
  await changeWork(id,x=>{if(x.deleted_at)fail('WORK_IN_RECYCLE_BIN','作品已移入回收站。');if(x.current_version_id!==(source?.id||null))fail('SOURCE_VERSION_CONFLICT','来源已变化。');x.tasks.push(task);return x;},{scope,expectedRevision:w.revision});
  return {work_id:id,task,next_stage:useContentIntelligence?'plan':'write'};
}
export async function saveCandidate(id,taskId,result,{scope=captureStorageScope()}={}){
  const w=await requireWork(id,{scope}),task=w.tasks.find(t=>t.id===taskId),source=versionOf(w,task.source_version_id);
  const merged=mergeModelResult({brief:task.creative_brief,source,modelResult:result});
  const v={id:uid('ver'),work_id:id,parent_version_id:task.source_version_id,operation:task.operation,status:'candidate',title:merged.title,
    content:merged.content,generated_segment:merged.generatedSegment,output_kind:merged.outputKind,merge_strategy:task.contract.merge_strategy,
    content_hash:await sha256(merged.content),source_content_hash:source?.content_hash||null,creative_brief:task.creative_brief,
    validation_status:'pending',validator_version:VALIDATOR_VERSION,created_at:now(),checks:[],can_auto_apply:false,model_name:task.writer_model_id};
  v.checks=runDeterministicChecks({brief:task.creative_brief,source,candidate:merged,binding:binding(v)});
  await changeWork(id,x=>{const t=x.tasks.find(t=>t.id===taskId);if(t.status!=='generating'||t.result_version_id)fail('TASK_STOPPED','任务不再允许写入；不会自动重发。');
    x.versions.push(v);t.result_version_id=v.id;t.status='pending';t.current_stage='pending_validate';return x;},{scope});
  return v;
}
