// Explicit synthetic IndexedDB integration suite. No real provider calls.
import * as store from './store.mjs';
import * as domain from './domain.mjs';
import {createService} from './service.mjs';
import {executeStage,recoverInterrupted} from './pipeline.mjs';
import {exportBackup,inspectBackup,importBackup} from './backup.mjs';
import {sha256,VALIDATOR_VERSION} from '../worker/core.mjs';
const assert=(v,m)=>{if(!v)throw new Error(m);};
const models={writer:{provider:'zhipu',model:'glm-4.7'},validator:{provider:'deepseek',model:'deepseek-flash'},planner:{provider:'deepseek',model:'deepseek-flash'}};
const pass={findings:[],blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,preserve_status:{hard_met:true,soft_met:true},promise_payoff_status:{met:true},negative_constraint_status:{met:true},candidate_internal_consistency:{consistent:true},candidate_story_memory:{}};
const plan={identity_fantasy:'合成身份',core_conflict:'责任与旧生活冲突',audience_expectation:'主角作出选择',primary_agency:'主角主动承担',main_payoff:'身份承诺被兑现',ending_mode:'阶段性收束',negative_constraints:[],opening_promises:['身份变化'],required_payoffs:['承担责任'],selected_mechanisms:[]};
export async function run(){
  const results=[],prefix=`隔离自动验收 ${Date.now()}`;let requests=0;
  const test=async(name,fn)=>{try{await fn();results.push({name,status:'PASS'});}catch(e){results.push({name,status:'FAIL',error:e.message,code:e.code});}};
  const rejects=async(fn,code)=>{try{await fn();throw new Error('did not reject');}catch(e){assert(e.code===code,`expected ${code}, got ${e.code}: ${e.message}`);}};
  let w=await domain.newWork(prefix),v1,v2,t,c;
  await test('匿名作品写入真实 IndexedDB',async()=>assert((await store.readWork(w.id)).id===w.id,'missing'));
  await test('V1/V2 不覆盖历史',async()=>{
    v1=(await domain.saveVersion(w.id,{title:prefix,content:'你🙂把借条放进抽屉。她没有说话。她没有说话。她没有说话。',source_version_id:null})).version;
    v2=(await domain.saveVersion(w.id,{title:prefix,content:v1.content+'\n\n你约朋友明天见面。',source_version_id:v1.id})).version;
    const x=await store.readWork(w.id);assert(x.versions.length===2&&x.versions[0].content===v1.content&&x.current_version_id===v2.id,'history overwritten');
  });
  await test('过期来源保存拒绝',()=>rejects(()=>domain.saveVersion(w.id,{title:prefix,content:'过期覆盖',source_version_id:v1.id}),'SOURCE_VERSION_CONFLICT'));
  await test('IndexedDB 事务失败回滚',async()=>{const before=await store.readWork(w.id);await rejects(()=>store.changeWork(w.id,x=>{x.current_version_id='bad';store.fail('INJECTED_FAILURE','controlled');}),'INJECTED_FAILURE');assert(JSON.stringify(before)===JSON.stringify(await store.readWork(w.id)),'partial write');});
  await test('两个存储客户端草稿冲突拒绝',async()=>{
    const a=createService({}),b=createService({});for(const client of [a,b])await client.request(`/api/local/draft?work_id=${w.id}&operation=CONTINUE`);
    const body={work_id:w.id,operation:'CONTINUE',source_version_id:v2.id,title:prefix,body:'最新草稿',form:{instruction:'次日'},instruction:'次日',revision:1,status:'active'};
    await a.request('/api/local/draft',{method:'POST',body:JSON.stringify(body)});
    await rejects(()=>b.request('/api/local/draft',{method:'POST',body:JSON.stringify({...body,body:'过期草稿'})}),'DRAFT_REVISION_CONFLICT');
    assert((await store.readWork(w.id)).edit_draft.body==='最新草稿','draft overwritten');
  });
  await test('登录跳转前的局部操作草稿保留可信选区绑定',async()=>{
    const a=await domain.newWork(prefix+' 认证选区'),source=(await domain.saveVersion(a.id,{title:a.title,content:'开场。她没有说话。结尾。',source_version_id:null})).version;
    const client=createService({});await client.request(`/api/local/draft?work_id=${a.id}&operation=REWRITE`);
    const start=source.content.indexOf('她没有说话。'),end=start+'她没有说话。'.length;
    await client.request('/api/local/draft',{method:'POST',body:JSON.stringify({work_id:a.id,operation:'REWRITE',source_version_id:source.id,title:source.title,body:source.content,instruction:'改成她冷笑了一声',form:{instruction:'改成她冷笑了一声'},selection:{start,end,selected_text:source.content.slice(start,end),source_version_id:source.id},revision:1,status:'active'})});
    const saved=await client.request(`/api/local/draft?work_id=${a.id}&operation=REWRITE`);
    assert(saved.operation_draft.selection.source_version_id===source.id&&saved.operation_draft.selection.start===start&&saved.operation_draft.selection.selected_text==='她没有说话。','selection binding lost');
  });
  const makeTask=async(operation,scope)=>{const x=await store.readWork(w.id),source=domain.currentOf(x);return(await domain.createTask(w.id,{brief:{operation,source_version_id:source?.id||null,target_scope:scope,user_instruction:'合成验收，下一天继续；保留既有事实。',output_preferences:{target_length:100}},source_hash:source?await sha256(`${source.title}\n${source.content}`):null,confirm_full_replacement:true},models)).task;};
  const call=async b=>{requests++;const content=b.role==='planner'?plan:b.role==='writer'||b.role.startsWith('format_repair')?{title:prefix,output_kind:b.brief.operation==='CONTINUE'?'continuation':b.brief.target_scope.type==='selection'?'segment':'full',content:'第二天你走出门，按约定去见朋友。'}:pass;return{content:JSON.stringify(content),controlled:true,usage:null};};
  await test('CONTINUE 真实程序追加；候选不改变正式版本',async()=>{
    t=await makeTask('CONTINUE',{type:'next_segment'});await executeStage(w.id,t.id,'writer',{call});
    const x=await store.readWork(w.id);c=domain.versionOf(x,x.tasks.at(-1).result_version_id);
    assert(x.current_version_id===v2.id&&c.content.startsWith(v2.content)&&c.generated_segment==='第二天你走出门，按约定去见朋友。'&&c.output_kind==='continuation'&&c.merge_strategy==='PROGRAM_APPEND','append invalid');
    assert(!x.memories[c.id],'candidate memory contaminated');
  });
  await test('未审核不能采用',()=>rejects(()=>domain.adopt(w.id,c.id),'VALIDATION_REQUIRED'));
  await test('一次独立 Validator；当前审核 Hash 绑定',async()=>{await executeStage(w.id,t.id,'validator',{call});const x=await store.readWork(w.id);assert((await domain.readiness(x,domain.versionOf(x,c.id))).can_adopt,'not adoptable');assert(x.validation_runs.at(-1).content_hash===c.content_hash,'binding absent');});
  await test('重复 Validator 无付费重试',async()=>{const before=requests;await rejects(()=>executeStage(w.id,t.id,'validator',{call}),'RETRY_CONFIRMATION_REQUIRED');assert(requests===before,'duplicate');});
  await test('Adopt 原子写当前指针和 Memory',async()=>{await domain.adopt(w.id,c.id);const x=await store.readWork(w.id);assert(x.current_version_id===c.id&&x.memories[c.id]&&x.adoption_history.at(-1).new_current_version_id===c.id,'atomic adopt failed');});
  await test('历史恢复产生新版本，不读未来记忆',async()=>{const r=await domain.restoreVersion(w.id,{source_version_id:v1.id,expected_current_version_id:c.id});const x=await store.readWork(w.id);assert(r.version.id!==v1.id&&r.version.content===v1.content&&x.current_version_id===r.version.id&&x.memories[r.version.id],'restore invalid');});
  for(const operation of ['REWRITE','EXPAND'])await test(`${operation} UTF-16 第二个重复句子选区外保持`,async()=>{
    const x=await store.readWork(w.id),src=domain.currentOf(x),start=src.content.indexOf('她没有说话。')+'她没有说话。'.length,end=start+'她没有说话。'.length;
    const task=await makeTask(operation,{type:'selection',start,end,selected_text:src.content.slice(start,end)});
    await executeStage(w.id,task.id,'writer',{call});const y=await store.readWork(w.id),candidate=domain.versionOf(y,y.tasks.at(-1).result_version_id);
    assert(candidate.content===src.content.slice(0,start)+candidate.generated_segment+src.content.slice(end),'out of scope changed');
  });
  await test('全篇冒充片段拒绝',async()=>{const x=await store.readWork(w.id),src=domain.currentOf(x);const task=await makeTask('REWRITE',{type:'selection',start:0,end:2,selected_text:src.content.slice(0,2)});await rejects(()=>executeStage(w.id,task.id,'writer',{call:async()=>({content:JSON.stringify({output_kind:'full',content:'不合法全文返回'})})}),'OUTPUT_KIND_MISMATCH');});
  await test('已有正文未确认 CREATE 拒绝',async()=>{const src=domain.currentOf(await store.readWork(w.id));await rejects(async()=>domain.createTask(w.id,{brief:{operation:'CREATE',source_version_id:src.id,target_scope:{type:'full'},user_instruction:'测试'},source_hash:await sha256(`${src.title}\n${src.content}`)},models),'FULL_REPLACEMENT_CONFIRMATION_REQUIRED');});
  await test('Validator timeout 保留候选且不自动重试',async()=>{const task=await makeTask('CONTINUE',{type:'next_segment'});await executeStage(w.id,task.id,'writer',{call});const before=requests;await rejects(()=>executeStage(w.id,task.id,'validator',{call:async()=>{requests++;store.fail('PROVIDER_TIMEOUT','controlled');}}),'PROVIDER_TIMEOUT');const x=await store.readWork(w.id),v=domain.versionOf(x,x.tasks.at(-1).result_version_id);assert(v&&v.validation_status==='outcome_unknown'&&requests===before+1,'candidate lost');await rejects(()=>domain.adopt(w.id,v.id),'VALIDATION_REQUIRED');});
  await test('Validator 输出截断在 IndexedDB 中与 CloudBase 一致记为确定失败',async()=>{const task=await makeTask('CONTINUE',{type:'next_segment'});await executeStage(w.id,task.id,'writer',{call});const before=requests;
    const diagnostics={finish_reason:'length',has_content:true,content_length:4096,has_reasoning_content:false,reasoning_content_length:0,prompt_tokens:100,completion_tokens:4096,reasoning_tokens:null,failure_stage:'output_limit',error_code:'PROVIDER_OUTPUT_TRUNCATED'};
    await rejects(()=>executeStage(w.id,task.id,'validator',{call:async()=>{requests++;throw Object.assign(new Error('PROVIDER_OUTPUT_TRUNCATED'),{code:'PROVIDER_OUTPUT_TRUNCATED',diagnostics});}}),'PROVIDER_OUTPUT_TRUNCATED');
    const x=await store.readWork(w.id),saved=x.tasks.find(item=>item.id===task.id),v=domain.versionOf(x,saved.result_version_id),run=x.validation_runs.find(item=>item.id===saved.active_run_id),attempt=saved.attempts.find(item=>item.role==='validator');
    assert(v.validation_status==='unavailable'&&!saved.outcome_unknown&&run.status==='unavailable'&&attempt.status==='failed','deterministic response was marked unknown');
    assert(run.diagnostics?.failure_stage==='output_limit'&&attempt.diagnostics?.completion_tokens===4096&&requests===before+1,'redacted diagnostics missing');});
  await test('候选 Hash 篡改拒绝',async()=>{const x=await store.readWork(w.id),v=x.versions.find(v=>v.status==='candidate');const fake=structuredClone(v);fake.content+='修改';await rejects(()=>domain.verifyCandidate(x,fake),'HASH_MISMATCH');});
  await test('不同作品版本不可采用',async()=>{const other=await domain.newWork(prefix+'乙');await rejects(()=>domain.adopt(other.id,c.id),'CANDIDATE_NOT_FOUND');});
  await test('完整备份含草稿/候选/历史/Memory，无凭据',async()=>{const text=await exportBackup(),{data}=await inspectBackup(text);const x=data.payload.works.find(x=>x.id===w.id);assert(x.edit_draft&&x.versions.length>3&&x.validation_runs.length&&x.memories[c.id]&&!text.includes('api_key'),'incomplete backup');});
  await test('大体量完整备份可校验且不含临时 Key',async()=>{for(let i=0;i<6;i++){const big=await domain.newWork(`${prefix} 大体量 ${i}`),content=`第${i+1}部\n`+'合成正文用于大体量备份验收。'.repeat(4000);await domain.saveVersion(big.id,{title:big.title,content,source_version_id:null});}const text=await exportBackup(),review=await inspectBackup(text);assert(new Blob([text]).size>300000&&review.data.payload.works.length>=7&&!text.includes('memory-only-9f32'),'large backup invalid');});
  await test('存储容量不足映射为明确失败且不伪装成功',async()=>{const error=store.normalizeStorageError(new DOMException('quota','QuotaExceededError'));assert(error.code==='STORAGE_QUOTA_EXCEEDED'&&error.message.includes('写入已回滚'),'quota error unclear');});
  await test('备份校验失败不写入',async()=>{const text=await exportBackup(),bad=JSON.parse(text);bad.payload.works[0].title+='篡改';await rejects(()=>importBackup(JSON.stringify(bad)),'BACKUP_HASH_MISMATCH');});
  await test('备份不能把候选伪装成当前正式版本',async()=>{const bad=JSON.parse(await exportBackup()),x=bad.payload.works.find(x=>x.id===w.id),current=x.versions.find(v=>v.id===x.current_version_id);current.status='candidate';bad.sha256=await sha256(JSON.stringify(bad.payload));await rejects(()=>inspectBackup(JSON.stringify(bad)),'BACKUP_CURRENT_VERSION_INVALID');});
  await test('重复备份必须明确选择，跳过不覆盖',async()=>{const text=await exportBackup();await rejects(()=>importBackup(text),'DUPLICATE_WORK');const before=JSON.stringify(await store.listWorks());await importBackup(text,{skipDuplicates:true});assert(JSON.stringify(await store.listWorks())===before,'duplicate overwrite');});
  await test('CREATE Planner 保持可选并与授权阶段一致',async()=>{
    const selection={writer_provider_id:'zhipu',writer_model_id:'glm-4.7',validator_provider_id:'deepseek',validator_model_id:'deepseek-flash'};
    let directStages=null,plannedStages=null;
    const directWork=await domain.newWork(prefix+' DIRECT'),direct=createService({confirm:async(_models,options)=>{directStages=options.stages;return{authorization_id:'auth_direct_create_001'};},call});
    const directCreated=await direct.request('/api/generate',{method:'POST',body:JSON.stringify({work_id:directWork.id,brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'直接创作'},model_selection:selection})});
    assert(directCreated.next_stage==='write'&&!directStages.includes('planner')&&directCreated.task.create_pipeline==='direct','direct CREATE unexpectedly used Planner');
    const plannedWork=await domain.newWork(prefix+' PLANNED'),planned=createService({confirm:async(_models,options)=>{plannedStages=options.stages;return{authorization_id:'auth_planned_create_01'};},call});
    const plannedCreated=await planned.request('/api/generate',{method:'POST',body:JSON.stringify({work_id:plannedWork.id,create_pipeline:'content_intelligence_v0.1',brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'先规划再创作'},model_selection:selection})});
    assert(plannedCreated.next_stage==='plan'&&plannedStages[0]==='planner'&&plannedCreated.task.create_pipeline==='content_intelligence_v0.1','explicit Planner was not preserved');
  });
  await test('新作品 CREATE → Planner → Writer → 受控审核 → Adopt',async()=>{const a=await domain.newWork(prefix+' CREATE');const task=(await domain.createTask(a.id,{create_pipeline:'content_intelligence_v0.1',brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'合成测试',output_preferences:{target_length:100}}},models)).task;await executeStage(a.id,task.id,'planner',{call});await executeStage(a.id,task.id,'writer',{call});await executeStage(a.id,task.id,'validator',{call});const x=await store.readWork(a.id),savedTask=x.tasks.at(-1);assert(savedTask.content_plan?.core_conflict&&savedTask.current_stage==='completed','planner not persisted');await domain.adopt(a.id,savedTask.result_version_id);assert((await store.readWork(a.id)).current_version_id,'new create adopt failed');});
  await test('Writer 两次格式无效后使用第二个已授权修复槽',async()=>{const a=await domain.newWork(prefix+' REPAIR'),task=(await domain.createTask(a.id,{create_pipeline:'content_intelligence_v0.1',brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'格式修复测试',output_preferences:{target_length:100}}},models)).task;await executeStage(a.id,task.id,'planner',{call});let invalidLeft=2;await executeStage(a.id,task.id,'writer',{call:async body=>{requests++;if((body.role==='writer'||body.role==='format_repair_1')&&invalidLeft-- >0)return{content:'not-json',controlled:true,usage:null};return call(body);}});const x=await store.readWork(a.id),saved=x.tasks.at(-1),repairs=saved.attempts.filter(item=>item.role.startsWith('format_repair'));assert(saved.result_version_id&&saved.format_repair_attempts===2&&repairs.map(x=>x.role).join(',')==='format_repair_1,format_repair_2','format repair not bounded or audited');});
  await test('Writer 与两次格式修复都无效时失败关闭且不建候选',async()=>{const a=await domain.newWork(prefix+' REPAIR FAIL'),task=(await domain.createTask(a.id,{create_pipeline:'content_intelligence_v0.1',brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'格式失败测试',output_preferences:{target_length:100}}},models)).task;await executeStage(a.id,task.id,'planner',{call});await rejects(()=>executeStage(a.id,task.id,'writer',{call:async()=>({content:'not-json',controlled:true,usage:null})}),'PROVIDER_FORMAT_INVALID');const x=await store.readWork(a.id),saved=x.tasks.at(-1);assert(saved.format_repair_attempts===2&&!saved.result_version_id&&saved.attempts.filter(item=>item.role.startsWith('format_repair')).length===2,'third repair or candidate created');});
  return {browser:navigator.userAgent,storage:'real IndexedDB',controlled_provider:true,results,passed:results.filter(r=>r.status==='PASS').length,failed:results.filter(r=>r.status==='FAIL').length,requests};
}
