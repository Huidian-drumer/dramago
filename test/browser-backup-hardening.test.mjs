import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root=fileURLToPath(new URL('../',import.meta.url));
const executable=[process.env.DRAMAGO_TEST_CHROME,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe','/usr/bin/chromium'].filter(Boolean).find(existsSync);
const harness=`
import * as s from '/browser-local/store.mjs';
import * as b from '/browser-local/backup.mjs';
import * as d from '/browser-local/domain.mjs';
import {executeStage} from '/browser-local/pipeline.mjs';
import {createService} from '/browser-local/service.mjs';
import {sha256} from '/worker/core.mjs';
import {exportSourceBackupV1} from '/test/fixtures/browser-backup-v1.mjs';
export {s,b,d,sha256};
export const issuer='isolated-backup-hardening';
export const legacyBackup=()=>exportSourceBackupV1(issuer);
export const bind=subject=>s.bindAccountStorage({subject,issuer});
export const code=async action=>{try{await action();return null;}catch(e){return e.code||e.name;}};
export async function text(works){const payload={works};return JSON.stringify({format:'dramago-browser-backup',version:1,created_at:new Date().toISOString(),sha256:await sha256(JSON.stringify(payload)),payload});}
export async function seed(full=false){
  const w=await s.newWork('合法旧版作品');if(!full)return w;
  const source=(await d.saveVersion(w.id,{content:'你把旧信收好。第二天你去车站。',source_version_id:null})).version;
  const models={writer:{provider:'deepseek',model:'deepseek-flash'},validator:{provider:'deepseek',model:'deepseek-flash'}};
  const task=(await d.createTask(w.id,{brief:{operation:'CONTINUE',source_version_id:source.id,target_scope:{type:'next_segment'},user_instruction:'合成续写'},source_hash:await sha256(source.title+'\\n'+source.content)},models)).task;
  const result={findings:[],blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,preserve_status:{hard_met:true,soft_met:true},promise_payoff_status:{met:true},negative_constraint_status:{met:true},candidate_internal_consistency:{consistent:true},candidate_story_memory:{}};
  await executeStage(w.id,task.id,'writer',{call:async()=>({content:JSON.stringify({title:w.title,output_kind:'continuation',content:'你在车站见到了朋友。'})})});
  await executeStage(w.id,task.id,'validator',{call:async()=>({content:JSON.stringify(result)})});
  let saved=await s.readWork(w.id);await d.adopt(w.id,saved.tasks[0].result_version_id);
  saved=await s.readWork(w.id);const service=createService({});await service.request('/api/local/draft?work_id='+w.id+'&operation=REWRITE');
  await service.request('/api/local/draft',{method:'POST',body:JSON.stringify({work_id:w.id,operation:'REWRITE',source_version_id:saved.current_version_id,title:w.title,body:'尚未正式保存的草稿',instruction:'合成改写',form:{instruction:'合成改写',targetLength:'2000'},revision:1,status:'active'})});
  await s.changeWork(w.id,x=>{x.annotations.push({id:s.uid('annotation'),version_id:x.current_version_id,memory_item_id:'events_1',action:'confirm',value:null,note:'作者备注',created_at:s.now()});return x;});
  saved=await s.readWork(w.id);await d.recycleWork(w.id,{action:'trash',expected_revision:saved.revision});
  return s.readWork(w.id);
}
s.requireAccountStorage();bind('source');
`;
let server,browser,origin;
before(async()=>{
  if(!executable)return;
  server=createServer(async(req,res)=>{
    try{
      const pathname=new URL(req.url,'http://localhost').pathname;
      if(pathname==='/'){res.setHeader('content-type','text/html');res.end('<!doctype html><title>Isolated backup hardening</title>');return;}
      if(pathname==='/harness.mjs'){res.setHeader('content-type','text/javascript');res.end(harness);return;}
      const target=path.resolve(root,'.'+pathname);if(!target.startsWith(root))throw Error('path');
      res.setHeader('content-type','text/javascript');res.end(await readFile(target));
    }catch{res.writeHead(404);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${server.address().port}`;
  browser=await chromium.launch({executablePath:executable,headless:true});
});
after(async()=>{await browser?.close();server?.closeAllConnections();await new Promise(resolve=>server?server.close(resolve):resolve());});
async function run(fn,arg){const context=await browser.newContext();try{const page=await context.newPage();await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());await page.goto(origin);await page.evaluate(async()=>{window.h=await import('/harness.mjs');});return await page.evaluate(fn,arg);}finally{await context.close();}}
const backupTest=(name,fn)=>test(name,{skip:!executable,timeout:60000},fn);

backupTest('invalid work revisions are rejected before any work is imported',async()=>{
  const result=await run(async()=>{
    const {s,b,seed,bind,text,code}=h,original=await seed();bind('target');const existing=await s.newWork('原有作品'),before=JSON.stringify(await s.listWorks());
    const values=[0,-1,1.5,'1','1\" data-injected=\"yes',null,{},[],Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1];const results=[];
    for(const revision of values)results.push(await code(async()=>b.importBackup(await text([{...original,revision}]))));
    const missing=structuredClone(original);delete missing.revision;results.push(await code(async()=>b.importBackup(await text([missing]))));
    return {existing:existing.id,before,results,after:JSON.stringify(await s.listWorks())};
  });
  assert.ok(result.results.every(code=>code==='BACKUP_SCHEMA_INVALID'),JSON.stringify(result.results));
  assert.equal(result.after,result.before);
});

for(const count of [100,101])backupTest(`${count} works export and restore without an import-only count limit`,async()=>{
  const result=await run(async count=>{const {s,b,bind}=h;for(let i=0;i<count;i++)await s.newWork('作品 '+i);const text=await b.exportBackup();bind('restore');const imported=await b.importBackup(text);return{imported,count:(await s.listWorks()).length};},count);
  assert.deepEqual(result,{imported:{imported:count,skipped:0},count});
});

backupTest('a frozen v1 backup retains versions, drafts, attempts, adopted memory and recycle history',async()=>{
  const result=await run(async()=>{
    const {s,b,seed,bind,legacyBackup}=h,original=await seed(true);
    const text=await legacyBackup();
    bind('restored');
    const imported=await b.importBackup(text);
    const restored=await s.readWork(original.id);
    return {imported,equal:JSON.stringify(restored)===JSON.stringify(original),revisionType:typeof restored.revision};
  });
  assert.deepEqual(result,{imported:{imported:1,skipped:0},equal:true,revisionType:'number'});
});

backupTest('restoring a generated version retains its historical brief without treating it as a new generation',async()=>{
  const result=await run(async()=>{
    const {s,b,d,seed,bind,legacyBackup}=h,work=await seed(true),generated=work.current_version_id;
    await d.recycleWork(work.id,{action:'restore',expected_revision:work.revision});
    const edited=(await d.saveVersion(work.id,{content:'作者手写的新稿。',source_version_id:generated})).version;
    const restored=(await d.restoreVersion(work.id,{source_version_id:generated,expected_current_version_id:edited.id})).version;
    const expected=await s.readWork(work.id),text=await legacyBackup();
    bind('restore');await b.importBackup(text);
    return{equal:JSON.stringify(await s.readWork(work.id))===JSON.stringify(expected),operation:restored.operation,historicalOperation:restored.creative_brief.operation};
  });
  assert.deepEqual(result,{equal:true,operation:'RESTORE',historicalOperation:'CONTINUE'});
});

backupTest('invalid scalar, collection and nested relation types reject the whole batch',async()=>{
  const result=await run(async()=>{
    const {s,b,seed,bind,text,code,sha256}=h,original=await seed(true),valid=await s.newWork('合法先导入作品');bind('target');await s.newWork('原有目标作品');const before=JSON.stringify(await s.listWorks());
    const mutations=[
      w=>{w.title={text:'bad'};},w=>{w.updated_at=5;},w=>{w.created_at='invalid';},w=>{w.memories=[];},w=>{w.drafts=[];},w=>{w.story_plan=[];},w=>{w.deleted_at=4;},w=>{w.current_version_id=7;},
      w=>{w.versions[0].id='ver_\" attribute=\"x';},w=>{w.versions[0].checks={};},w=>{w.versions[0].status={};},w=>{w.versions.push(structuredClone(w.versions[0]));},w=>{w.versions[0].parent_version_id=w.versions[0].id;},
      w=>{w.tasks[0].attempts={};},w=>{w.tasks[0].transport_attempts='2';},w=>{w.tasks[0].attempts[0].role=[];},w=>{w.tasks[0].active_run_id='validation_missing';},w=>{w.tasks[0].result_version_id=w.versions[0].id;},
      w=>{w.validation_runs[0].id={};},w=>{w.validation_runs[0].source_version_id='ver_missing';},w=>{w.validation_runs[0].content_hash='0'.repeat(64);},w=>{w.memories[w.current_version_id].memory=[];},
      w=>{w.edit_draft.store_revision='1';},w=>{w.drafts.REWRITE.revision='1';},w=>{w.drafts.REWRITE.selection={start:'0',end:1,selected_text:'你',source_version_id:w.current_version_id};},
      w=>{w.adoption_history[0].new_current_version_id='ver_missing';},w=>{w.recycle_history[0].action={};},w=>{w.annotations[0].version_id='ver_missing';},w=>{w.revision=Infinity;},
    ];
    const results=[];for(const mutate of mutations){const work=structuredClone(original);mutate(work);results.push(await code(async()=>b.importBackup(await text([valid,work]))));}
    // A correctly rehashed malicious payload is not made trustworthy by its checksum.
    const prototype=JSON.parse(await text([valid,original]));prototype.payload.works[1].story_plan=JSON.parse('{"__proto__":{"injected":true}}');prototype.sha256=await sha256(JSON.stringify(prototype.payload));results.push(await code(()=>b.importBackup(JSON.stringify(prototype))));
    return{results,before,after:JSON.stringify(await s.listWorks())};
  });
  assert.equal(result.before===result.after,true,'no valid prefix or invalid record may be committed');
  assert.ok(result.results.every(code=>/^BACKUP_/u.test(code||'')),JSON.stringify(result.results));
});

backupTest('nested checks, task contracts, memory evidence and validation bindings remain typed',async()=>{
  const result=await run(async()=>{
    const {s,b,seed,bind,text,code}=h,original=await seed(true);bind('target');const before=JSON.stringify(await s.listWorks());
    const mutations=[
      w=>{w.versions[1].checks[0].candidate_version_id='ver_missing';},w=>{w.versions[1].checks[0].status={};},
      w=>{w.tasks[0].contract.source_version_id='ver_missing';},w=>{w.tasks[0].contract.target_scope=[];},w=>{w.tasks[0].current_stage='unknown';},w=>{w.tasks[0].validation_status={};},
      w=>{w.validation_runs[0].brief_hash='0'.repeat(64);},
      w=>{w.memories[w.current_version_id].memory.events=[{event:'已发生',sequence:'1',causes:[],results:[],evidence:[]}];},
      w=>{w.memories[w.current_version_id].memory.characters=[{name:'角色',aliases:{},evidence:[]}];},
      w=>{w.memories[w.current_version_id].memory.events=[{event:'已发生',causes:[],results:[],evidence:[{version_id:w.current_version_id,quote:'你',start:'0',end:1}]}];},
      w=>{w.annotations[0].note=[];},w=>{w.adoption_history[0].id='adopt_\" injected=\"x';},
    ];
    const results=[];for(const mutate of mutations){const work=structuredClone(original);mutate(work);results.push(await code(async()=>b.importBackup(await text([work]))));}
    return{results,unchanged:before===JSON.stringify(await s.listWorks())};
  });
  assert.ok(result.results.every(code=>/^BACKUP_/u.test(code||'')),JSON.stringify(result.results));assert.equal(result.unchanged,true);
});

backupTest('25 MiB UTF-8 file capacity is inclusive and identical on export and import',async()=>{
  const result=await run(async()=>{
    const {s,b,seed,bind,code}=h,max=25*1024*1024,w=await seed();
    await s.changeWork(w.id,x=>{x.story_plan={future_plot:['']};return x;});const base=await b.exportBackup(),free=max-new TextEncoder().encode(base).length;
    const filler='界'.repeat(Math.floor(free/3))+'x'.repeat(free%3);
    await s.changeWork(w.id,x=>{x.story_plan.future_plot=[filler.slice(0,-1)];return x;});const below=await b.exportBackup();await b.inspectBackup(below);
    await s.changeWork(w.id,x=>{x.story_plan.future_plot=[filler];return x;});const exact=await b.exportBackup(),exactBytes=new TextEncoder().encode(exact).length;
    const tooLargeImport=await code(()=>b.inspectBackup(exact+' '));
    await s.changeWork(w.id,x=>{x.story_plan.future_plot=[filler+'x'];return x;});const before=JSON.stringify(await s.readWork(w.id));let exported=false;const tooLargeExport=await code(async()=>{await b.exportBackup();exported=true;});
    const untouched=before===JSON.stringify(await s.readWork(w.id));bind('restore');const imported=await b.importBackup(exact);
    return{belowBytes:new TextEncoder().encode(below).length,exactBytes,max,tooLargeImport,tooLargeExport,exported,untouched,imported,restored:(await s.readWork(w.id)).story_plan.future_plot[0]===filler};
  });
  assert.ok(result.belowBytes<result.max);assert.equal(result.exactBytes,result.max);assert.equal(result.tooLargeImport,'BACKUP_TOO_LARGE');assert.equal(result.tooLargeExport,'BACKUP_TOO_LARGE');assert.equal(result.exported,false);assert.equal(result.untouched,true);assert.deepEqual(result.imported,{imported:1,skipped:0});assert.equal(result.restored,true);
});

backupTest('scope changes during hashing and insertion cannot import into either account',async()=>{
  const result=await run(async()=>{
    const {s,b,seed,bind,code}=h;await seed(true);const text=await b.exportBackup();bind('target');let enter,release;const entered=new Promise(r=>enter=r),gate=new Promise(r=>release=r),digest=crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest=async(...args)=>{enter();await gate;return digest(...args);};const pending=code(()=>b.importBackup(text));await entered;bind('other');release();const hashCode=await pending;crypto.subtle.digest=digest;
    bind('target');const add=IDBObjectStore.prototype.add;IDBObjectStore.prototype.add=function(...args){const r=add.apply(this,args);bind('other');return r;};const insertCode=await code(()=>b.importBackup(text));IDBObjectStore.prototype.add=add;
    const other=(await s.listWorks()).length;bind('target');return{hashCode,insertCode,other,target:(await s.listWorks()).length};
  });
  assert.deepEqual(result,{hashCode:'STORAGE_SCOPE_CHANGED',insertCode:'STORAGE_SCOPE_CHANGED',other:0,target:0});
});
