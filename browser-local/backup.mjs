import {sha256} from '../worker/core.mjs';
import {validProductionBoard} from './domain.mjs';
import {listWorks,withStorageTransaction,captureStorageScope,assertStorageScope,fail} from './store.mjs';
const FORMAT='dramago-browser-backup',VERSION=1,MAX_BYTES=25*1024*1024;
// Fixed schema: credentials/session state are not part of a work aggregate.
const WORK_FIELDS=new Set('id title current_version_id created_at updated_at revision versions tasks validation_runs memories annotations story_plan adoption_history drafts operation_state edit_draft story_status deleted_at recycle_history production_boards'.split(' '));
async function scopedHash(value,scope){assertStorageScope(scope);const hash=await sha256(value);assertStorageScope(scope);return hash;}
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const string=value=>typeof value==='string';
const integer=value=>Number.isSafeInteger(value)&&value>=0&&value<Number.MAX_SAFE_INTEGER;
const date=value=>string(value)&&value.length<=64&&/^\d{4}-\d\d-\d\dT/u.test(value)&&Number.isFinite(Date.parse(value));
const hash=value=>string(value)&&/^[a-f0-9]{64}$/u.test(value);
const identifier=(value,prefix)=>string(value)&&new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,120}$`,'u').test(value);
const nullable=predicate=>value=>value===null||predicate(value);
const strings=value=>Array.isArray(value)&&value.every(string);
const OPERATIONS=new Set(['CREATE','EXPAND','REWRITE','CONTINUE','MANUAL_EDIT','RESTORE']);
const ROLES=new Set(['planner','writer','format_repair_1','format_repair_2','validator']);
function check(ok,code='BACKUP_SCHEMA_INVALID',message='备份字段类型、范围或结构不受支持，未导入任何作品。'){if(!ok)fail(code,message);}
// JSON omits optional undefined properties produced by earlier local writers.
function optional(value,key,predicate){if(Object.hasOwn(value,key)&&value[key]!==undefined)check(predicate(value[key]));}
function fields(value,required){check(record(value));for(const [key,predicate]of Object.entries(required))check(Object.hasOwn(value,key)&&predicate(value[key]));}
function uniqueRecords(items,prefix,seen=new Set()){
  check(Array.isArray(items));const result=new Map();
  for(const item of items){check(record(item)&&identifier(item.id,prefix)&&!seen.has(item.id));seen.add(item.id);result.set(item.id,item);}
  return result;
}
function reference(value,versions,code='BACKUP_SOURCE_MISSING'){check(value===null||identifier(value,'ver')&&versions.has(value),code,'备份关联的来源版本缺失或无效。');}
function selection(value,versions){
  fields(value,{source_version_id:v=>identifier(v,'ver'),start:integer,end:integer,selected_text:string});
  const source=versions.get(value.source_version_id);check(source&&value.end>value.start&&value.end<=source.content.length&&source.content.slice(value.start,value.end)===value.selected_text);
}
function brief(value,versions){
  fields(value,{operation:v=>['CREATE','EXPAND','REWRITE','CONTINUE'].includes(v),source_version_id:nullable(v=>identifier(v,'ver')),target_scope:record,user_instruction:string,output_preferences:record});reference(value.source_version_id,versions);
  check(['full','selection','next_segment'].includes(value.target_scope.type));
  if(value.target_scope.type==='selection')selection({...value.target_scope,source_version_id:value.source_version_id},versions);
  for(const key of ['required_outcomes','hard_preserve','soft_preserve','preserve','negative_constraints'])optional(value,key,strings);
  fields(value.output_preferences,{target_length:v=>typeof v==='number'&&Number.isFinite(v),person:string,tone:string});optional(value.output_preferences,'series_opening',v=>typeof v==='boolean');
}
function finding(value,version){
  check(record(value));
  for(const key of ['finding_type','check','message','validator_version'])optional(value,key,string);
  optional(value,'status',x=>['pass','warning','fail','unassessed','unavailable','pending','unknown'].includes(x));
  optional(value,'candidate_version_id',id=>id===version.id);optional(value,'content_hash',value=>value===version.content_hash);
}
function memoryEntry(value,version){
  check(record(value));
  for(const key of ['id','name','identity','state','event','fact','thread','status','truth_status','certainty','time_context'])optional(value,key,string);
  optional(value,'sequence',nullable(integer));
  for(const key of ['aliases','relationships','causes','results'])optional(value,key,strings);
  for(const key of ['evidence','status_evidence']){
    optional(value,key,Array.isArray);
    for(const e of value[key]||[]){fields(e,{quote:string,start:integer,end:integer,version_id:id=>id===version.id});check(e.end>e.start&&e.end<=version.content.length&&version.content.slice(e.start,e.end)===e.quote);}
  }
}
function noCredentials(value,depth=0){
  if(depth>40)fail('BACKUP_SCHEMA_INVALID','备份结构嵌套过深。');
  if(typeof value==='number')check(Number.isFinite(value));
  if(!value||typeof value!=='object')return;
  for(const [key,child]of Object.entries(value)){
    if(/^(api[_-]?key|authorization|password|cookie|secret|access_token|refresh_token|credential|session_token)$/iu.test(key))fail('BACKUP_CREDENTIAL_FORBIDDEN','备份不能包含凭据字段。');
    check(!['__proto__','prototype','constructor'].includes(key));
    noCredentials(child,depth+1);
  }
}
async function validateWorks(works,scope){
  const seen={works:new Set(),versions:new Set(),tasks:new Set(),runs:new Set(),attempts:new Set()};
  uniqueRecords(works,'work',seen.works);
  for(const w of works){
    assertStorageScope(scope);
    check(Object.keys(w).every(key=>WORK_FIELDS.has(key)));
    fields(w,{id:v=>identifier(v,'work'),title:v=>string(v)&&v.length<=160,revision:v=>integer(v)&&v>=1,created_at:date,updated_at:date,current_version_id:nullable(v=>identifier(v,'ver')),memories:record,drafts:record,story_plan:record});
    for(const key of ['versions','tasks','validation_runs','annotations','adoption_history'])check(Array.isArray(w[key]));
    optional(w,'deleted_at',nullable(date));optional(w,'story_status',v=>['active','completed'].includes(v));optional(w,'recycle_history',Array.isArray);
    optional(w,'operation_state',nullable(record));optional(w,'edit_draft',nullable(record));
    for(const key of ['future_plot','ending_plan','foreshadowing'])optional(w.story_plan,key,strings);
    const versions=uniqueRecords(w.versions,'ver',seen.versions),tasks=uniqueRecords(w.tasks,'task',seen.tasks),runs=uniqueRecords(w.validation_runs,'validation',seen.runs);
    if(w.production_boards!==undefined){
      check(record(w.production_boards));
      for(const [id,board] of Object.entries(w.production_boards)){
        const v=versions.get(id);check(v?.status==='adopted'&&validProductionBoard(board,v));
      }
    }
    for(const v of versions.values()){
      fields(v,{work_id:id=>id===w.id,parent_version_id:nullable(id=>identifier(id,'ver')),title:x=>string(x)&&x.length<=160,content:string,content_hash:hash,operation:x=>OPERATIONS.has(x),status:x=>['candidate','adopted'].includes(x),validation_status:x=>['pending','running','passed','blocked','unavailable','outcome_unknown'].includes(x),checks:Array.isArray,created_at:date,can_auto_apply:x=>typeof x==='boolean'});
      check(await scopedHash(v.content,scope)===v.content_hash,'BACKUP_VERSION_INVALID','版本归属或正文 Hash 校验失败。');
      for(const item of v.checks)finding(item,v);
      reference(v.parent_version_id,versions);check(v.parent_version_id!==v.id);
      optional(v,'adopted_at',date);optional(v,'source_content_hash',nullable(hash));optional(v,'generated_segment',nullable(string));optional(v,'model_name',string);optional(v,'validator_version',string);
      optional(v,'output_kind',x=>['full','segment','continuation'].includes(x));optional(v,'merge_strategy',string);
      if(v.restored_from!==undefined){reference(v.restored_from,versions);check(v.operation==='RESTORE'&&v.restored_from!==v.id&&versions.get(v.restored_from).content_hash===v.content_hash);}
      // RESTORE copies the old version's generation provenance. Its new parent
      // is the version displaced by restoration, not the historical brief source.
      if(v.creative_brief!==undefined){brief(v.creative_brief,versions);if(v.operation!=='RESTORE')check(v.creative_brief.operation===v.operation&&v.creative_brief.source_version_id===v.parent_version_id);}
      if(v.source_content_hash!==undefined&&v.operation!=='RESTORE')check(v.source_content_hash===(v.parent_version_id?versions.get(v.parent_version_id).content_hash:null),'BACKUP_VERSION_INVALID');
      if(v.current_validation_run_id!==undefined&&v.current_validation_run_id!==null){const run=runs.get(v.current_validation_run_id);check(run&&run.candidate_version_id===v.id,'BACKUP_RUN_INVALID');}
    }
    // Iterative traversal rejects cycles without recursion or a quadratic walk.
    const visited=new Set();for(const v of versions.values()){const chain=new Set();let id=v.id;while(id&&!visited.has(id)){check(!chain.has(id));chain.add(id);id=versions.get(id).parent_version_id;}for(const item of chain)visited.add(item);}
    reference(w.current_version_id,versions);
    if(w.current_version_id)check(versions.get(w.current_version_id).status==='adopted','BACKUP_CURRENT_VERSION_INVALID','当前正式版本必须是已采用版本。');
    for(const t of tasks.values()){
      fields(t,{work_id:id=>id===w.id,operation:x=>['CREATE','EXPAND','REWRITE','CONTINUE'].includes(x),source_version_id:nullable(id=>identifier(id,'ver')),status:x=>['pending','generating','validating','failed','stopped','completed'].includes(x),current_stage:string,created_at:date,creative_brief:record,contract:record,attempts:Array.isArray,transport_attempts:integer,format_repair_attempts:integer,outcome_unknown:x=>typeof x==='boolean'});
      reference(t.source_version_id,versions,'BACKUP_TASK_INVALID');brief(t.creative_brief,versions);check(t.creative_brief.operation===t.operation&&t.creative_brief.source_version_id===t.source_version_id,'BACKUP_TASK_INVALID');
      check(['pending_plan','planning','pending_write','write','pending_validate','validate','completed'].includes(t.current_stage));
      fields(t.contract,{operation:x=>x===t.operation,source_version_id:id=>id===t.source_version_id,target_scope:record,merge_strategy:string,expected_output_kind:x=>['full','segment','continuation'].includes(x)});
      check(t.contract.target_scope.type===t.creative_brief.target_scope.type);
      optional(t,'validation_status',x=>['pending','running','passed','blocked','unavailable','outcome_unknown'].includes(x));
      for(const key of ['writer_provider_id','writer_model_id','validator_provider_id','validator_model_id'])check(string(t[key])&&t[key].length>0);
      optional(t,'source_hash',nullable(hash));optional(t,'retry_confirmation_required',x=>typeof x==='boolean');optional(t,'content_plan',nullable(record));optional(t,'selected_mechanisms',Array.isArray);
      if(t.result_version_id!==undefined&&t.result_version_id!==null){const v=versions.get(t.result_version_id);check(v&&v.parent_version_id===t.source_version_id&&v.operation===t.operation,'BACKUP_TASK_INVALID','任务关联的候选或来源不一致。');}
      if(t.active_run_id!==undefined&&t.active_run_id!==null){const run=runs.get(t.active_run_id);check(run&&run.candidate_version_id===t.result_version_id,'BACKUP_RUN_INVALID');}
      const attempts=uniqueRecords(t.attempts,'attempt',seen.attempts);check(t.transport_attempts===attempts.size&&t.format_repair_attempts===[...attempts.values()].filter(a=>string(a.role)&&a.role.startsWith('format_repair')).length);
      for(const a of attempts.values()){
        fields(a,{role:x=>ROLES.has(x),provider:string,model:string,status:x=>['prepared','sent','succeeded','failed','outcome_unknown'].includes(x),prepared_at:date});
        optional(a,'sent_at',nullable(date));optional(a,'finished_at',nullable(date));optional(a,'usage',nullable(record));optional(a,'diagnostics',nullable(record));optional(a,'error_code',nullable(string));
      }
    }
    for(const r of runs.values()){
      fields(r,{candidate_version_id:id=>identifier(id,'ver'),content_hash:hash,source_version_id:nullable(id=>identifier(id,'ver')),source_content_hash:nullable(hash),brief_hash:hash,validator_version:string,provider:string,model:string,status:x=>['running','passed','blocked','unavailable','outcome_unknown'].includes(x),created_at:date,result:nullable(record)});
      const candidate=versions.get(r.candidate_version_id);reference(r.source_version_id,versions,'BACKUP_RUN_INVALID');
      check(candidate&&candidate.content_hash===r.content_hash&&candidate.parent_version_id===r.source_version_id&&r.source_content_hash===(r.source_version_id?versions.get(r.source_version_id).content_hash:null),'BACKUP_RUN_INVALID','检查记录与候选或来源绑定不一致。');
      check(record(candidate.creative_brief)&&await scopedHash(JSON.stringify(candidate.creative_brief),scope)===r.brief_hash,'BACKUP_RUN_INVALID','审核记录与创作契约 Hash 不一致。');
      optional(r,'finished_at',date);optional(r,'usage',nullable(record));optional(r,'diagnostics',nullable(record));optional(r,'controlled',x=>typeof x==='boolean');
    }
    for(const [id,m]of Object.entries(w.memories)){
      const v=versions.get(id);check(v&&v.status==='adopted'&&record(m)&&m.content_hash===v.content_hash&&record(m.memory),'BACKUP_MEMORY_INVALID','正式记忆必须绑定已采用版本及正文 Hash。');
      for(const key of ['schema_version','completeness','evidence_policy_version','status_policy_version'])optional(m.memory,key,string);
      for(const key of ['characters','events','persistent_facts','open_threads']){optional(m.memory,key,Array.isArray);for(const item of m.memory[key]||[])memoryEntry(item,v);}
      if(m.validation_run_id!==undefined){const r=runs.get(m.validation_run_id);check(r&&r.candidate_version_id===id,'BACKUP_MEMORY_INVALID');}
    }
    if(w.edit_draft){fields(w.edit_draft,{draft_id:id=>identifier(id,'draft'),body:string,based_on_version_id:nullable(id=>identifier(id,'ver')),store_revision:integer,updated_at:date});optional(w.edit_draft,'title',string);optional(w.edit_draft,'revision',integer);reference(w.edit_draft.based_on_version_id,versions);}
    for(const [operation,draft]of Object.entries(w.drafts)){
      check([...OPERATIONS].includes(operation));fields(draft,{draft_id:id=>identifier(id,'draft'),updated_at:date});optional(draft,'revision',integer);optional(draft,'instruction',string);optional(draft,'form',record);optional(draft,'status',x=>['active','consumed'].includes(x));
      if(draft.selection!==undefined&&draft.selection!==null)selection(draft.selection,versions);
    }
    if(w.operation_state){fields(w.operation_state,{operation:x=>['CREATE','EXPAND','REWRITE','CONTINUE'].includes(x)});optional(w.operation_state,'selected_at',date);}
    for(const a of w.annotations){fields(a,{id:id=>identifier(id,'annotation'),version_id:id=>identifier(id,'ver'),created_at:date});reference(a.version_id,versions);optional(a,'memory_item_id',string);optional(a,'action',string);optional(a,'note',string);}
    for(const a of w.adoption_history){check(record(a)&&string(a.id)&&/^(?:adopt|restore)_[A-Za-z0-9_-]{1,120}$/u.test(a.id)&&date(a.at));for(const key of ['source_version_id','candidate_version_id','previous_current_version_id','new_current_version_id'])if(a[key]!==undefined)reference(a[key],versions);}
    for(const r of w.recycle_history||[]){fields(r,{action:x=>['trash','restore'].includes(x)});optional(r,'id',id=>identifier(id,'recycle'));optional(r,'at',date);if(r.current_version_id!==undefined)reference(r.current_version_id,versions);}
  }
  assertStorageScope(scope);
}
function capacity(text){check(new TextEncoder().encode(text).length<=MAX_BYTES,'BACKUP_TOO_LARGE','完整备份超过 25 MiB（26,214,400 字节）上限，未生成或导入备份；已有作品未改变。');}
export async function exportBackup({scope=captureStorageScope()}={}){
  const payload={works:await listWorks(scope)};assertStorageScope(scope);
  noCredentials(payload);await validateWorks(payload.works,scope);
  const hash=await scopedHash(JSON.stringify(payload),scope);assertStorageScope(scope);
  const text=JSON.stringify({format:FORMAT,version:VERSION,created_at:new Date().toISOString(),sha256:hash,payload},null,2);capacity(text);assertStorageScope(scope);return text;
}
export async function inspectBackup(text,{scope=captureStorageScope()}={}){
  assertStorageScope(scope);
  check(string(text),'BACKUP_INVALID','备份不是合法 JSON 文本。');capacity(text);
  let data;try{data=JSON.parse(text);}catch{fail('BACKUP_INVALID','备份不是合法 JSON。');}
  if(data?.format!==FORMAT||data.version!==VERSION||!record(data.payload)||!Array.isArray(data.payload.works))fail('BACKUP_INVALID','仅支持浏览器备份格式 v1（不是 Windows SQLite 备份）。');
  check(date(data.created_at)&&hash(data.sha256)&&Object.keys(data.payload).every(key=>key==='works'));
  if(data.sha256!==await scopedHash(JSON.stringify(data.payload),scope))fail('BACKUP_HASH_MISMATCH','备份完整性校验不通过，未导入任何作品。');
  noCredentials(data.payload);await validateWorks(data.payload.works,scope);
  // One readonly request keeps inspection bounded when a legal file has many works.
  const existing=await withStorageTransaction(scope,'works','readonly',({store,guard,setResult})=>{const r=store.getAllKeys();r.onsuccess=guard(()=>setResult(new Set(r.result)));});
  const duplicates=data.payload.works.filter(w=>existing.has(w.id)).map(w=>w.id);assertStorageScope(scope);
  return {data,duplicates};
}
export async function importBackup(text,{skipDuplicates=false,scope=captureStorageScope()}={}){
  const {data,duplicates}=await inspectBackup(text,{scope});assertStorageScope(scope);
  if(duplicates.length&&!skipDuplicates)fail('DUPLICATE_WORK','发现同一作品，须明确选择跳过或取消；不覆盖已有内容。');
  return withStorageTransaction(scope,'works','readwrite',({store,guard,setResult})=>{
    let count=0,skipped=0;setResult({imported:count,skipped});
    for(const w of data.payload.works){const r=store.get(w.id);r.onsuccess=guard(()=>{if(r.result){if(skipDuplicates){skipped++;setResult({imported:count,skipped});return;}fail('DUPLICATE_WORK','导入期间出现同名作品，已全部回滚。');}
      // A backup cannot restart a remote request on import. Keep every recorded attempt.
      for(const t of w.tasks)if(['generating','validating'].includes(t.status)){t.status='failed';t.outcome_unknown=true;t.error_code='OUTCOME_UNKNOWN';t.retry_confirmation_required=true;}
      store.add(w);count++;setResult({imported:count,skipped});});}
  });
}
