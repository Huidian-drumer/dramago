import test, {before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {chromium} from 'playwright-core';

const root=path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const executable=[process.env.DRAMAGO_TEST_CHROME,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].filter(Boolean).find(existsSync);
let server,browser,origin;
before(async()=>{
  if(!executable)return;
  server=createServer(async(req,res)=>{
    if(req.url==='/'){res.setHeader('content-type','text/html');res.end('<!doctype html><title>Isolated storage regression</title>');return;}
    try{const pathname=new URL(req.url,'http://localhost').pathname,target=path.resolve(root,'.'+pathname);if(!target.startsWith(root+path.sep))throw Error('invalid path');res.setHeader('content-type','text/javascript');res.end(await readFile(target));}catch{res.statusCode=404;res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${server.address().port}`;
  browser=await chromium.launch({executablePath:executable,headless:true});
});
after(async()=>{await browser?.close();await new Promise(resolve=>server?server.close(resolve):resolve());});
async function run(fn,arg){const context=await browser.newContext();try{const page=await context.newPage();await page.goto(origin);return await page.evaluate(fn,arg);}finally{await context.close();}}
const accountTest=(name,fn)=>test(name,{skip:!executable},fn);

accountTest('account DBs isolate works and metadata, retain the untouched legacy DB, and include issuer in scope',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs');
    const legacy=await s.newWork('legacy-private-work');const legacyDb=await s.openStore();
    s.requireAccountStorage();s.bindAccountStorage({subject:'account-a',issuer:'issuer-one'});
    const a=await s.newWork('account-a-work');await s.meta('preference','account-a-private');
    const aDb=(await s.openStore()).name;
    s.bindAccountStorage({subject:'account-b',issuer:'issuer-one'});
    const bBefore=await s.listWorks(),aInB=await s.readWork(a.id),bMeta=await s.meta('preference');
    const b=await s.newWork('account-b-work');
    s.bindAccountStorage({subject:'account-a',issuer:'issuer-two'});const otherIssuer=await s.listWorks();
    s.bindAccountStorage({subject:'account-a',issuer:'issuer-one'});
    const aAgain=await s.listWorks(),aMeta=await s.meta('preference');
    const retained=await new Promise((resolve,reject)=>{const r=legacyDb.transaction('works').objectStore('works').getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
    return{bBefore,aInB,bMeta:bMeta??null,otherIssuer,aAgain:aAgain.map(w=>w.id),aMeta,retained:retained.map(w=>w.id),legacyId:legacy.id,aId:a.id,bId:b.id,separateDatabase:aDb!==s.DATABASE};
  });
  assert.deepEqual(result.bBefore,[]);assert.equal(result.aInB,null);assert.equal(result.bMeta,null);assert.deepEqual(result.otherIssuer,[]);
  assert.deepEqual(result.aAgain,[result.aId]);assert.equal(result.aMeta,'account-a-private');assert.deepEqual(result.retained,[result.legacyId]);assert.equal(result.separateDatabase,true);
});

accountTest('production storage stays locked until a valid identity is bound and logout revokes captured capabilities',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs'),code=async action=>{try{await action();return null;}catch(e){return e.code;}};
    s.requireAccountStorage();const initial=await code(()=>s.newWork('blocked'));
    const invalid=await code(()=>s.bindAccountStorage({subject:'',issuer:'issuer'}));
    const scope=s.bindAccountStorage({subject:'account-a',issuer:'issuer'});const same=s.bindAccountStorage({subject:'account-a',issuer:'issuer'});
    const work=await s.newWork('private');s.lockAccountStorage();
    const results=await Promise.all([()=>s.listWorks(),()=>s.readWork(work.id),()=>s.newWork('blocked'),()=>s.meta('x'),()=>s.openStore(),()=>s.changeWork(work.id,w=>w,{scope})].map(code));
    s.bindAccountStorage({subject:'account-a',issuer:'issuer'});const old=await code(()=>s.readWork(work.id,scope));
    return{initial,invalid,same:scope===same,results,old,count:(await s.listWorks()).length};
  });
  assert.equal(result.initial,'ACCOUNT_STORAGE_LOCKED');assert.equal(result.invalid,'ACCOUNT_STORAGE_IDENTITY_INVALID');assert.equal(result.same,true);
  assert.deepEqual(result.results,Array(6).fill('ACCOUNT_STORAGE_LOCKED'));assert.equal(result.old,'STORAGE_SCOPE_CHANGED');assert.equal(result.count,1);
});

accountTest('a scope switch while DB opening rejects pending reads, writes and metadata without writing into the new account',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs');s.requireAccountStorage();
    s.bindAccountStorage({subject:'account-a',issuer:'issuer'});
    const settle=p=>p.then(()=>null,e=>e.code);
    const pending=[settle(s.newWork('late-a')),settle(s.listWorks()),settle(s.readWork('work_missing')),settle(s.meta('private','a'))];
    s.bindAccountStorage({subject:'account-b',issuer:'issuer'});
    const codes=await Promise.all(pending),b=await s.listWorks();
    s.bindAccountStorage({subject:'account-a',issuer:'issuer'});
    return{codes,b,a:await s.listWorks(),meta:(await s.meta('private'))??null};
  });
  assert.deepEqual(result.codes,Array(4).fill('STORAGE_SCOPE_CHANGED'));assert.deepEqual(result.b,[]);assert.deepEqual(result.a,[]);assert.equal(result.meta,null);
});

accountTest('logout inside an active write aborts the transaction and preserves the committed work',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs');s.requireAccountStorage();s.bindAccountStorage({subject:'a',issuer:'issuer'});
    const work=await s.newWork('before');let code;
    try{await s.changeWork(work.id,w=>{w.title='must-rollback';s.lockAccountStorage();return w;});}catch(e){code=e.code;}
    s.bindAccountStorage({subject:'a',issuer:'issuer'});return{code,title:(await s.readWork(work.id)).title};
  });
  assert.equal(result.code,'ACCOUNT_STORAGE_LOCKED');assert.equal(result.title,'before');
});

accountTest('account backups export only current works and inspect/import duplicates only within that account',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs'),b=await import('/browser-local/backup.mjs');s.requireAccountStorage();s.bindAccountStorage({subject:'a',issuer:'issuer'});
    const a=await s.newWork('a-secret');await s.meta('api_key','never-export');
    await s.changeWork(a.id,w=>({...w,deleted_at:'2026-11-11T00:00:00.000Z',recycle_history:[{action:'trash'}]}));
    const text=await b.exportBackup();s.bindAccountStorage({subject:'b',issuer:'issuer'});await s.newWork('b-only');
    const review=await b.inspectBackup(text),imported=await b.importBackup(text),duplicate=await b.inspectBackup(text),exported=JSON.parse(await b.exportBackup());
    s.bindAccountStorage({subject:'a',issuer:'issuer'});
    return{sourceTitles:JSON.parse(text).payload.works.map(w=>w.title),containsKey:text.includes('never-export')||text.includes('api_key'),duplicates:review.duplicates,imported,afterDuplicates:duplicate.duplicates,deleted:exported.payload.works.find(w=>w.id===a.id).deleted_at,aTitles:(await s.listWorks()).map(w=>w.title),aId:a.id};
  });
  assert.deepEqual(result.sourceTitles,['a-secret']);assert.equal(result.containsKey,false);assert.deepEqual(result.duplicates,[]);assert.deepEqual(result.imported,{imported:1,skipped:0});assert.deepEqual(result.afterDuplicates,[result.aId]);assert.equal(result.deleted,'2026-11-11T00:00:00.000Z');assert.deepEqual(result.aTitles,['a-secret']);
});

for(const operation of ['exportBackup','inspectBackup','importBackup'])accountTest(`${operation} rejects an account switch during asynchronous backup hashing`,async()=>{
  const result=await run(async operation=>{
    const s=await import('/browser-local/store.mjs'),b=await import('/browser-local/backup.mjs');s.requireAccountStorage();s.bindAccountStorage({subject:'a',issuer:'issuer'});await s.newWork('private-a');
    const text=await b.exportBackup();
    let entered,release;const started=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve),original=crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest=async(...args)=>{entered();await gate;return original(...args);};
    const pending=(operation==='exportBackup'?b[operation]():b[operation](text)).then(()=>null,e=>e.code);
    await started;s.bindAccountStorage({subject:'b',issuer:'issuer'});release();const code=await pending;crypto.subtle.digest=original;
    return{code,works:await s.listWorks()};
  },operation);
  assert.equal(result.code,'STORAGE_SCOPE_CHANGED');assert.deepEqual(result.works,[]);
});

accountTest('active readonly requests reject logout before exposing their results',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs');s.requireAccountStorage();s.bindAccountStorage({subject:'a',issuer:'issuer'});await s.newWork('private');
    const original=IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll=function(...args){const r=original.apply(this,args);r.addEventListener('success',()=>s.lockAccountStorage(),{once:true});return r;};
    let code;try{await s.listWorks();}catch(e){code=e.code;}finally{IDBObjectStore.prototype.getAll=original;}
    return code;
  });
  assert.equal(result,'ACCOUNT_STORAGE_LOCKED');
});

accountTest('a scope switch during import aborts every insertion in its transaction',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs'),b=await import('/browser-local/backup.mjs');s.requireAccountStorage();s.bindAccountStorage({subject:'source',issuer:'issuer'});
    await s.newWork('one');await s.newWork('two');const text=await b.exportBackup();s.bindAccountStorage({subject:'target',issuer:'issuer'});
    const original=IDBObjectStore.prototype.add;let calls=0;
    IDBObjectStore.prototype.add=function(...args){const request=original.apply(this,args);if(++calls===2)s.bindAccountStorage({subject:'other',issuer:'issuer'});return request;};
    let code;try{await b.importBackup(text);}catch(e){code=e.code;}finally{IDBObjectStore.prototype.add=original;}
    const other=await s.listWorks();s.bindAccountStorage({subject:'target',issuer:'issuer'});return{code,other,target:await s.listWorks()};
  });
  assert.equal(result.code,'STORAGE_SCOPE_CHANGED');assert.deepEqual(result.other,[]);assert.deepEqual(result.target,[]);
});

accountTest('credential-bearing backups fail before any target work is written',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs'),b=await import('/browser-local/backup.mjs'),{sha256}=await import('/worker/core.mjs');s.requireAccountStorage();s.bindAccountStorage({subject:'source',issuer:'issuer'});
    const work=await s.newWork('source'),data=JSON.parse(await b.exportBackup());data.payload.works[0].drafts.CREATE={api_key:'must-not-import'};data.sha256=await sha256(JSON.stringify(data.payload));
    s.bindAccountStorage({subject:'target',issuer:'issuer'});let importCode;try{await b.importBackup(JSON.stringify(data));}catch(e){importCode=e.code;}
    s.bindAccountStorage({subject:'source',issuer:'issuer'});await s.changeWork(work.id,w=>{w.drafts.CREATE={apiKey:'must-not-export'};return w;});
    let exportCode;try{await b.exportBackup();}catch(e){exportCode=e.code;}
    s.bindAccountStorage({subject:'target',issuer:'issuer'});return{importCode,exportCode,target:await s.listWorks()};
  });
  assert.equal(result.importCode,'BACKUP_CREDENTIAL_FORBIDDEN');assert.equal(result.exportCode,'BACKUP_CREDENTIAL_FORBIDDEN');assert.deepEqual(result.target,[]);
});

accountTest('an IndexedDB open failure can be retried for the same account',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs');s.requireAccountStorage();s.bindAccountStorage({subject:'a',issuer:'issuer'});
    const original=indexedDB.open.bind(indexedDB);indexedDB.open=()=>{throw new DOMException('denied','SecurityError');};
    let failed;try{await s.listWorks();}catch(e){failed=e.name;}finally{indexedDB.open=original;}
    let retried,retryError;try{retried=await s.listWorks();}catch(e){retryError=e.name;}
    return{failed,retried,retryError};
  });
  assert.equal(result.failed,'SecurityError');assert.deepEqual(result.retried,[]);assert.equal(result.retryError,undefined);
});

accountTest('a Writer response arriving after an account switch cannot overwrite either account even with colliding work IDs',async()=>{
  const result=await run(async()=>{
    const s=await import('/browser-local/store.mjs'),d=await import('/browser-local/domain.mjs'),{executeStage}=await import('/browser-local/pipeline.mjs'),{sha256}=await import('/worker/core.mjs');
    s.requireAccountStorage();s.bindAccountStorage({subject:'account-a',issuer:'issuer'});
    const work=await s.newWork('A-original'),source=(await d.saveVersion(work.id,{source_version_id:null,title:'A-original',content:'A-original正文，明天才作决定。'})).version;
    const models={writer:{provider:'deepseek',model:'deepseek-v4-pro'},validator:{provider:'deepseek',model:'deepseek-flash'}};
    const task=(await d.createTask(work.id,{brief:{operation:'CONTINUE',source_version_id:source.id,target_scope:{type:'next_segment'},user_instruction:'继续第二天。',output_preferences:{target_length:100}},source_hash:await sha256(`${source.title}\n${source.content}`)},models)).task;
    const aBefore=await s.readWork(work.id);
    s.bindAccountStorage({subject:'account-b',issuer:'issuer'});
    await s.changeWork(work.id,()=>({...structuredClone(aBefore),title:'B-independent-work',versions:[],current_version_id:null,memories:{},tasks:[],drafts:{CREATE:{instruction:'B-private-draft'}}}),{create:true});
    const bBefore=JSON.stringify(await s.readWork(work.id));s.bindAccountStorage({subject:'account-a',issuer:'issuer'});
    let code,calls=0;
    try{await executeStage(work.id,task.id,'writer',{call:async()=>{calls++;s.bindAccountStorage({subject:'account-b',issuer:'issuer'});return{content:JSON.stringify({title:'late-result-marker',output_kind:'continuation',content:'late-result-marker不允许写入任何账户。'})};}});}catch(e){code=e.code;}
    const bAfter=JSON.stringify(await s.readWork(work.id));s.bindAccountStorage({subject:'account-a',issuer:'issuer'});const aAfter=await s.readWork(work.id);
    return{code,calls,bUnchanged:bBefore===bAfter,aSourcePreserved:aAfter.current_version_id===source.id&&aAfter.versions.length===1&&aAfter.versions[0].content===source.content,aNoLateContent:!JSON.stringify(aAfter).includes('late-result-marker'),bNoLateContent:!bAfter.includes('late-result-marker'),candidate:aAfter.tasks[0].result_version_id??null,adoptions:aAfter.adoption_history.length,attemptStatus:aAfter.tasks[0].attempts[0].status};
  });
  assert.equal(result.code,'STORAGE_SCOPE_CHANGED');assert.equal(result.calls,1);assert.equal(result.bUnchanged,true);assert.equal(result.aSourcePreserved,true);assert.equal(result.aNoLateContent,true);assert.equal(result.bNoLateContent,true);assert.equal(result.candidate,null);assert.equal(result.adoptions,0);assert.equal(result.attemptStatus,'sent');
});
