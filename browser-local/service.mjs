import {HOSTED_PROVIDER_IDS,listProviders} from '../worker/provider-registry.mjs';
import {normalizeStoryMemory} from '../worker/core.mjs';
import {listWorks as storedWorks,newWork as storedNewWork,changeWork as storedChangeWork,fail,uid,now,captureStorageScope,assertStorageScope} from './store.mjs';
import {requireWork as domainWork,versionOf,currentOf,saveVersion,restoreVersion,createTask,readiness,adopt,verifyCandidate,recycleWork,formalStoryOverview,assertTaskModels,productionShots,validProductionBoard,SCREENPLAY_BREAKDOWN} from './domain.mjs';
import {executeStage,recoverInterrupted} from './pipeline.mjs';
export function createService({confirm,call}){
  const scopeCaches=new WeakMap();
  let customProvider=null,customScope=null;
  const provider={configured:true,mode:'edge_bff',writer_provider_id:'deepseek',writer_model_id:'deepseek-v4-pro',validator_provider_id:'deepseek',validator_model_id:'deepseek-flash',
    providers:listProviders().filter(p=>HOSTED_PROVIDER_IDS.includes(p.provider_id)).map(p=>({...p,configured:true,writer_model_id:p.default_writer_model,validator_model_id:p.default_validator_model}))};
  function configureCustomProvider(config){
    let next=null,nextScope=null;
    if(config!==null){
      nextScope=captureStorageScope();
      let endpoint;try{endpoint=new URL(String(config?.endpoint||'').trim());}catch{fail('CUSTOM_ENDPOINT_REJECTED','请输入完整的 HTTPS 接口地址。');}
      if(endpoint.protocol!=='https:'||endpoint.port&&endpoint.port!=='443'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.href.length>2048)fail('CUSTOM_ENDPOINT_REJECTED','接口需要 HTTPS 443 地址，不能含账号、密码、查询参数或片段。');
      const validModel=id=>{if(typeof id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,119}$/u.test(id))fail('MODEL_ID_INVALID','自定义模型 ID 需为 1–120 个有效字符。');return id;};
      next=Object.freeze({endpoint:endpoint.href,writer_model_id:validModel(config.writer_model_id),validator_model_id:validModel(config.validator_model_id)});
    }
    if(nextScope===customScope&&JSON.stringify(next)===JSON.stringify(customProvider))return;
    customProvider=next;customScope=nextScope;
    provider.providers=provider.providers.filter(p=>p.provider_id!=='custom');
    if(next)provider.providers.push({...listProviders().find(p=>p.provider_id==='custom'),...next,configured:true});
  }
  const customFor=scope=>customScope===scope?customProvider:null;
  const generationModels=selection=>({writer:{provider:selection.writer_provider_id||selection.provider_id,model:selection.writer_model_id},validator:{provider:selection.validator_provider_id,model:selection.validator_model_id},planner:{provider:selection.validator_provider_id,model:selection.validator_model_id}});
  async function payload(w,task=null){
    const t=task||w.tasks.at(-1),v=versionOf(w,t?.result_version_id);let ready=null,recheck={can_revalidate:false,reasons:[]};
    if(v){ready=await readiness(w,v);try{await verifyCandidate(w,v);recheck.can_revalidate=v.status==='candidate'&&!['generating','validating'].includes(t.status);if(w.current_version_id!==(v.parent_version_id||null))recheck.can_revalidate=false;}catch(e){recheck.reasons.push({code:e.code,message:e.message});}}
    // The existing UI numbers newest-first (V{length-index}); preserve its API order.
    const versions=w.versions.map((x,i)=>({...x,version_number:i+1,can_auto_apply:x.id===v?.id?ready?.can_adopt:false}))
      .sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
    const runs=w.validation_runs.filter(r=>r.candidate_version_id===v?.id).toReversed();
    return {work:w,current_version:versions.find(v=>v.id===w.current_version_id)||null,versions,provider,
      task:t?{...t,source_is_current:w.current_version_id===(t.source_version_id||null)}:null,
      latest_task:t?{...t,source_is_current:w.current_version_id===(t.source_version_id||null)}:null,
      candidate:versions.find(x=>x.id===v?.id),can_auto_apply:!!ready?.can_adopt,source_is_current:!v||w.current_version_id===(v.parent_version_id||null),
      adoption_readiness:ready,revalidation_readiness:recheck,available_actions:recheck.can_revalidate?['revalidate']:[],
      validation_runs:runs,current_validation_run:runs.find(r=>r.id===v?.current_validation_run_id)||null,latest_validation_run:runs[0]||null,
      memory_preview:v?{version_id:v.id,notice:'候选提案，不是正式记忆',items:normalizeStoryMemory(runs[0]?.result?.candidate_story_memory||{},{content:v.content,versionId:v.id})}:null};
  }
  async function scopedRequest(path,options,scope,cache){
    const draftRevisions=cache.draftRevisions;
    const listWorks=()=>storedWorks(scope);
    const newWork=title=>storedNewWork(title,{scope});
    const requireWork=id=>domainWork(id,{scope});
    const changeWork=(id,update,options={})=>storedChangeWork(id,x=>{if(x.deleted_at)fail('WORK_IN_RECYCLE_BIN','作品在回收站中，请先恢复。');return update(x);},{...options,scope});
    const findTask=async id=>{for(const w of await listWorks()){if(w.deleted_at)continue;const t=w.tasks.find(t=>t.id===id);if(t)return{w,t};}fail('TASK_NOT_FOUND','任务不存在。');};
    const url=new URL(path,location.origin),p=url.pathname,b=options.body?JSON.parse(options.body):{},post=options.method==='POST';
    const workId=b.work_id||url.searchParams.get('work_id')||cache.activeWork;
    if(p==='/api/local/status')return {runtime:'browser-indexeddb',provider,backups:[]};
    if(p==='/api/local/works')return {works:(await listWorks()).filter(w=>!w.deleted_at)};
    if(p==='/api/local/recycle-bin')return {works:(await listWorks()).filter(w=>w.deleted_at)};
    if(p==='/api/works'&&post){const w=await newWork(b.title);cache.activeWork=w.id;draftRevisions.set(w.id,0);return {work:w,work_id:w.id};}
    if(p==='/api/local/production/import'&&post){
      const result=await saveVersion(null,{title:b.title,content:b.content},{scope});
      cache.activeWork=result.work_id;return result;
    }
    if(p==='/api/local/production/board'){
      const versionId=b.version_id||url.searchParams.get('version_id');
      const source=w=>{
        const v=versionOf(w,versionId);
        if(v?.status!=='adopted')fail('SOURCE_VERSION_INVALID','请选择属于这部作品的正式稿。');
        return v;
      };
      if(!post){
        const w=await requireWork(workId),v=source(w),existing=w.production_boards?.[v.id],originals=productionShots(v.content,existing);
        return {originals,board:existing||{shots:originals,breakdown:SCREENPLAY_BREAKDOWN,revision:0,approved:false,sample:null}};
      }
      const saved=await changeWork(workId,w=>{
        const v=source(w),old=w.production_boards?.[v.id];
        if((old?.revision||0)!==b.revision)fail('PRODUCTION_CONFLICT','另一窗口已修改分镜。请先复制需要保留的改动，再重新打开。');
        const board={revision:b.revision+1,shots:b.shots,approved:b.approved,sample:b.sample??null};
        if(!old||old.breakdown)board.breakdown=old?.breakdown??SCREENPLAY_BREAKDOWN;
        if(!validProductionBoard(board,v))fail('PRODUCTION_INVALID','镜头不能为空，总字数最多 20 万。请核对分镜与样片。');
        if(board.sample&&(!old?.approved||JSON.stringify(old.shots)!==JSON.stringify(board.shots)))fail('PRODUCTION_APPROVAL_REQUIRED','请先确认这版分镜，再审看样片。');
        (w.production_boards||={})[v.id]=board;return w;
      });
      return {board:saved.production_boards[versionId]};
    }
    if(p==='/api/bootstrap'){
      cache.activeWork=url.searchParams.get('work_id');if(!cache.activeWork)return {work:null,current_version:null,versions:[],provider};
      await requireWork(cache.activeWork);await recoverInterrupted(cache.activeWork,{scope});const w=await requireWork(cache.activeWork);draftRevisions.set(w.id,w.edit_draft?.store_revision||0);return payload(w);
    }
    if(p==='/api/local/authoring-state'){
      const w=await requireWork(workId);if(!post)return {operation_state:w.operation_state};
      if(!['CREATE','EXPAND','REWRITE','CONTINUE'].includes(b.operation))fail('OPERATION_REQUIRED','无效操作。');
      await changeWork(w.id,x=>{x.operation_state={operation:b.operation,selected_at:b.selected_at};return x;});return{saved:true};
    }
    if(p==='/api/local/draft'){
      const w=await requireWork(workId),op=b.operation||url.searchParams.get('operation');
      if(!post){draftRevisions.set(w.id,w.edit_draft?.store_revision||0);return{edit_draft:w.edit_draft,operation_draft:w.drafts[op]||null};}
      if(typeof b.body!=='string'||b.body.length>100000)fail('DRAFT_TOO_LARGE','草稿超过上限。');
      const expected=draftRevisions.get(w.id)??0,draft_id=b.draft_id||uid('draft');
      const saved=await changeWork(w.id,x=>{if((x.edit_draft?.store_revision||0)!==expected)fail('DRAFT_REVISION_CONFLICT','另一标签页已更新草稿。本页内容仍保留，请复制后刷新核对。');
        if((b.source_version_id||null)!==x.current_version_id)fail('SOURCE_VERSION_CONFLICT','正式版本已变化，草稿未覆盖。');
        let selection=null;
        if(b.selection){
          if(!['EXPAND','REWRITE'].includes(op))fail('SELECTION_OPERATION_INVALID','当前操作不使用选区。');
          const source=x.versions.find(v=>v.id===b.selection.source_version_id),start=Number(b.selection.start),end=Number(b.selection.end),text=String(b.selection.selected_text||'');
          if(!source||source.id!==(b.source_version_id||null)||!Number.isInteger(start)||!Number.isInteger(end)||start<0||end<=start||source.content.slice(start,end)!==text)fail('SELECTION_BINDING_INVALID','选区与当前来源版本不一致。');
          selection={start,end,selected_text:text,source_version_id:source.id};
        }
        x.edit_draft={draft_id,title:b.title,body:b.body,based_on_version_id:b.source_version_id||null,revision:b.revision,store_revision:expected+1,updated_at:now()};
        x.drafts[op]={draft_id,instruction:b.instruction,form:b.form,selection,status:b.status,revision:b.revision,updated_at:now()};return x;});
      draftRevisions.set(w.id,saved.edit_draft.store_revision);return{draft_id,revision:b.revision,saved:true};
    }
    if(p==='/api/local/draft/consume'){await changeWork(workId,x=>{if(x.drafts[b.operation]?.draft_id===b.draft_id)x.drafts[b.operation].status='consumed';return x;});return{saved:true};}
    if(p==='/api/versions/save'){let id=workId;if(!id){id=(await newWork(b.title||'新作品')).id;cache.activeWork=id;}return saveVersion(id,b,{scope});}
    if(p==='/api/versions/restore')return restoreVersion(workId,b,{scope});
    if(p==='/api/versions/adopt'){const result=await adopt(workId,b.version_id||b.candidate_version_id,{scope});return{...result,...await payload(await requireWork(workId))};}
    if(p==='/api/generate'){
      // Match the frozen Windows V1.4 contract: the initial Writer response may be
      // followed by at most two format-only repair calls. Both possible calls are
      // disclosed and authorised before the task starts; each still gets its own
      // transport attempt and request id when (and only when) it is actually used.
      const repairStages=['format_repair_1','format_repair_2'];
      const usePlanner=b.brief?.operation==='CREATE'&&b.create_pipeline==='content_intelligence_v0.1';
      const stages=usePlanner?['planner','writer',...repairStages,'validator']:['writer',...repairStages,'validator'];
      const selection=b.model_selection||provider,models=generationModels(selection),custom=customFor(scope);
      assertTaskModels(models,{customProvider:custom});
      const authorization=await confirm(selection,{stages,reason:'generation'});
      assertStorageScope(scope);
      if(Object.values(models).some(model=>model.provider==='custom')&&custom!==customFor(scope))fail('CUSTOM_CONFIGURATION_CHANGED','自定义接口配置已变化，请核对后重新确认本次请求。');
      assertTaskModels(models,{customProvider:customFor(scope)});
      let id=workId;if(!id){id=(await newWork('新短剧')).id;cache.activeWork=id;}
      return createTask(id,b,{...models,authorization_id:authorization.authorization_id,execution_mode:authorization.execution_mode},{scope,customProvider:customFor(scope)});
    }
    const tm=p.match(/^\/api\/tasks\/([^/]+)(?:\/(plan|write|validate|stop|retry))?$/u);
    if(tm){const{w,t}=await findTask(tm[1]);if(!tm[2])return payload(w,t);
      if(tm[2]==='stop'){await changeWork(w.id,x=>{const a=x.tasks.find(a=>a.id===t.id);a.status='stopped';a.retry_confirmation_required=true;a.outcome_unknown=a.attempts.some(a=>['prepared','sent'].includes(a.status));return x;});return payload(await requireWork(w.id));}
      if(tm[2]==='retry')fail('EXPLICIT_NEW_TASK_REQUIRED','请保留原候选，从创作区确认费用后发起新的任务；不会自动重发。');
      const stageRole=tm[2]==='plan'?'planner':tm[2]==='write'?'writer':'validator';
      try{await executeStage(w.id,t.id,stageRole,{call,scope});}catch(e){assertStorageScope(scope);e.payload=await payload(await requireWork(w.id));throw e;}
      return payload(await requireWork(w.id));
    }
    const vm=p.match(/^\/api\/versions\/([^/]+)\/(validations|revalidate)$/u);
    if(vm){const w=await requireWork(workId),v=versionOf(w,vm[1]);if(!v)fail('VERSION_NOT_FOUND','版本不属于作品。');
      const t=w.tasks.find(t=>t.result_version_id===v.id);if(vm[2]==='validations')return payload(w,t);
      if(!b.confirm_validator_cost||!b.confirm_third_party_disclosure||b.candidate_content_hash!==v.content_hash)fail('CONSENT_OR_HASH_REQUIRED','须确认费用、第三方发送及当前候选 Hash。');
      const validatorSelection={provider_id:b.validator_selection.provider_id,writer_model_id:null,validator_provider_id:b.validator_selection.provider_id,validator_model_id:b.validator_selection.validator_model_id};
      const custom=customFor(scope),validationModels={validator:{provider:validatorSelection.validator_provider_id,model:validatorSelection.validator_model_id}};
      // Revalidation can use a different reviewer; the old Writer is not called.
      assertTaskModels(validationModels,{customProvider:custom,roles:['validator']});
      const authorization=await confirm(validatorSelection,{stages:['validator'],reason:'revalidation'});
      assertStorageScope(scope);
      if(validatorSelection.validator_provider_id==='custom'&&custom!==customFor(scope))fail('CUSTOM_CONFIGURATION_CHANGED','自定义接口配置已变化，请重新确认审核。');
      assertTaskModels(validationModels,{customProvider:customFor(scope),roles:['validator']});
      try{await executeStage(w.id,t.id,'validator',{call,scope,allowRevalidation:true,authorizationId:authorization.authorization_id,executionMode:authorization.execution_mode,selection:{provider:b.validator_selection.provider_id,model:b.validator_selection.validator_model_id}});}catch(e){assertStorageScope(scope);e.payload=await payload(await requireWork(w.id));throw e;}
      return payload(await requireWork(w.id),t);
    }
    const recycled=p.match(/^\/api\/works\/([^/]+)\/(trash|restore)$/u);
    if(recycled){
      if(!post)fail('METHOD_NOT_ALLOWED','请使用明确确认的回收站操作。');
      const work=await recycleWork(recycled[1],{action:recycled[2],expected_revision:b.expected_revision},{scope});
      if(recycled[2]==='trash'&&cache.activeWork===work.id)cache.activeWork=null;
      return{work};
    }
    const wm=p.match(/^\/api\/works\/([^/]+)\/(rename|overview|story-plan|status|memory-feedback)$/u);
    if(wm){const w=await requireWork(wm[1]);
      if(wm[2]==='rename'){if(!b.title?.trim()||b.title.length>160)fail('TITLE_REQUIRED','请输入 1–160 字作品名。');const x=await changeWork(w.id,x=>{x.title=b.title.trim();return x;});return{work:x};}
      if(wm[2]==='status'){const x=await changeWork(w.id,x=>{x.story_status=b.story_status==='completed'?'completed':'active';return x;});return{work:x};}
      if(wm[2]==='story-plan'){const plan={};for(const k of ['future_plot','ending_plan','foreshadowing'])plan[k]=String(b[k]||'').split('\n').filter(Boolean);await changeWork(w.id,x=>{x.story_plan=plan;return x;});return{future_planning:plan};}
      if(wm[2]==='memory-feedback'){
        if(!w.current_version_id||b.version_id&&b.version_id!==w.current_version_id)fail('SOURCE_VERSION_CONFLICT','仅可确认当前版本证据。');
        await changeWork(w.id,x=>{x.annotations.push({id:uid('annotation'),version_id:x.current_version_id,memory_item_id:b.memory_item_id,action:b.action,value:b.value||null,note:String(b.note||''),created_at:now()});return x;});
        // Author annotation is retained independently, not silently promoted to objective memory.
        return {saved:true,notice:'作者意见已独立记录，不作为自动核实的客观事实。'};
      }
      return{work:w,future_planning:w.story_plan,formal_story:formalStoryOverview(w),memory_history:Object.entries(w.memories).filter(([id,x])=>{const v=versionOf(w,id);return v?.status==='adopted'&&v.content_hash===x.content_hash;}).map(([id,x])=>({version_id:id,items:x.memory,created_at:versionOf(w,id).created_at,memory_status:'保守版本绑定'}))};
    }
    fail('BROWSER_CAPABILITY_UNAVAILABLE','此桌面专属操作未在浏览器中开放；已有内容未改变。');
  }
  async function request(path,options={}){
    const scope=captureStorageScope();
    if(customProvider&&customScope!==scope)configureCustomProvider(null);
    if(!scopeCaches.has(scope))scopeCaches.set(scope,{activeWork:null,draftRevisions:new Map()});
    const result=await scopedRequest(path,options,scope,scopeCaches.get(scope));assertStorageScope(scope);return result;
  }
  return {request,provider,configureCustomProvider};
}
