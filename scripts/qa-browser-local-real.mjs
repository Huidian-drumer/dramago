import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,writeFile,stat} from 'node:fs/promises';
import path from 'node:path';
const root=path.resolve('reports/saas-browser-local');await mkdir(root,{recursive:true});
const chrome=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(existsSync);
if(!chrome)throw new Error('System Google Chrome not found.');
const origin=process.env.DRAMAGO_BROWSER_ORIGIN||'http://127.0.0.1:8791';
const profileRoot=await mkdtemp(path.join(root,'isolated-chrome-profiles-'));
const launch=dir=>chromium.launchPersistentContext(dir,{executablePath:chrome,headless:true,viewport:{width:1024,height:768},locale:'zh-CN'});
// waitForFunction treats an async predicate's Promise as truthy in this runtime.
// Poll awaited IndexedDB results in Node so we actually wait for persistence.
async function waitForStoredValue(page,read,arg,accept){
  const deadline=Date.now()+10000;
  while(Date.now()<deadline){const value=await page.evaluate(read,arg);if(accept(value))return value;await page.waitForTimeout(50);}
  throw new Error('Timed out waiting for the expected IndexedDB state.');
}
const authCheckpointContext=await launch(path.join(profileRoot,'auth-checkpoint-profile'));const authCheckpointPage=authCheckpointContext.pages()[0]||await authCheckpointContext.newPage();await authCheckpointPage.goto(origin,{waitUntil:'networkidle'});
const authCheckpoint=await authCheckpointPage.evaluate(async()=>{const returnTo=await window.DramaGoBrowser.prepareAuthRedirect(),workId=new URL(returnTo,location.origin).searchParams.get('work_id'),work=workId?await(await import('/browser-local/store.mjs')).readWork(workId):null;return{returnTo,workId,workPersisted:Boolean(work?.id===workId),draftPersisted:Boolean(work?.edit_draft)};});
await authCheckpointContext.close();
// Fault-injection fixtures must not contaminate the independent backup export.
const suiteContext=await launch(path.join(profileRoot,'suite-profile'));
const suitePage=suiteContext.pages()[0]||await suiteContext.newPage();await suitePage.goto(origin,{waitUntil:'networkidle'});
const indexedDbSuite=await suitePage.evaluate(async()=>(await import('/browser-local/qa-browser.mjs')).run());
await suiteContext.close();
const source=await launch(path.join(profileRoot,'source-profile'));const page=source.pages()[0]||await source.newPage();await page.goto(origin,{waitUntil:'networkidle'});
const fixture=await page.evaluate(async()=>{
  const {createService}=await import('/browser-local/service.mjs');
  const service=createService({});const created=await service.request('/api/works',{method:'POST',body:JSON.stringify({title:'全新配置备份恢复验收'})});
  const saved=await service.request('/api/versions/save',{method:'POST',body:JSON.stringify({work_id:created.work_id,source_version_id:null,title:'全新配置备份恢复验收',content:'你在清晨写下第一版。'})});
  await service.request('/api/local/draft',{method:'POST',body:JSON.stringify({work_id:created.work_id,operation:'CONTINUE',source_version_id:saved.version.id,title:saved.version.title,body:saved.version.content+'\n\n这是一段未提交草稿。',instruction:'从第二天续写',form:{instruction:'从第二天续写'},revision:1,status:'active'})});
  return{workId:created.work_id,versionId:saved.version.id};
});
await page.goto(`${origin}/?work_id=${fixture.workId}`,{waitUntil:'networkidle'});
await page.getByRole('button',{name:'作品设置'}).click();
const downloadPromise=page.waitForEvent('download');await page.getByRole('button',{name:'下载完整作品备份'}).click();
const download=await downloadPromise,backupPath=path.join(root,'fresh-profile-complete-backup.json');await download.saveAs(backupPath);
await source.close();
const clean=await launch(path.join(profileRoot,'clean-profile'));const restored=clean.pages()[0]||await clean.newPage();await restored.goto(origin,{waitUntil:'networkidle'});
const before=await restored.evaluate(async()=>(await import('/browser-local/store.mjs')).listWorks().then(x=>x.length));
await restored.getByRole('button',{name:'作品设置'}).click();
const chooserPromise=restored.waitForEvent('filechooser');await restored.getByRole('button',{name:'导入完整备份'}).click();
const chooser=await chooserPromise;await chooser.setFiles(backupPath);
// Import deliberately keeps its confirmation visible; it does not navigate.
await restored.getByRole('status').filter({hasText:'导入成功：已恢复 1 部作品，跳过 0 部。'}).waitFor();
await waitForStoredValue(restored,async()=>(await import('/browser-local/store.mjs')).listWorks().then(x=>x.length),null,count=>count===1);
const imported={imported:1,skipped:0};
await restored.goto(`${origin}/?work_id=${fixture.workId}`,{waitUntil:'networkidle'});
const recovered=await restored.evaluate(async id=>{const w=await(await import('/browser-local/store.mjs')).readWork(id);return{versions:w.versions.length,current:w.current_version_id,draft:w.edit_draft?.body||'',instruction:w.drafts.CONTINUE?.instruction||''};},fixture.workId);
await restored.screenshot({path:path.join(root,'fresh-profile-restored-1024.png'),fullPage:true});
await clean.setOffline(true);
await restored.locator('#bodyEditor').fill(recovered.draft+'\n\n断网后继续编辑。');
const offline=await waitForStoredValue(restored,async id=>{const w=await(await import('/browser-local/store.mjs')).readWork(id);return{draft:w.edit_draft?.body||'',versions:w.versions.length};},fixture.workId,value=>value.draft.includes('断网后继续编辑'));
await clean.setOffline(false);
const performance=await restored.evaluate(async()=>{
  const domain=await import('/browser-local/domain.mjs');const sizes=[1000,5000,20000],rows=[];let longWork=null;
  for(const size of sizes){const w=await domain.newWork(`性能合成 ${size}`);const paragraph='这是用于浏览器本地性能测量的合成段落，不代表真实作品。';const content=Array.from({length:100},(_,i)=>`${i+1} ${paragraph.repeat(Math.ceil(size/(paragraph.length*100)))}`).join('\n\n').slice(0,size);
    let start=performance.now();const v1=(await domain.saveVersion(w.id,{title:w.title,content,source_version_id:null})).version;const v1_ms=performance.now()-start;
    start=performance.now();const v2=(await domain.saveVersion(w.id,{title:w.title,content:content+'\n\n结尾发生一次可追踪变化。',source_version_id:v1.id})).version;const v2_ms=performance.now()-start;
    rows.push({chars:size,v1_ms,v2_ms});if(size===20000)longWork=w.id;
  }return{rows,longWork};
});
await restored.setViewportSize({width:1024,height:768});await restored.goto(`${origin}/?work_id=${performance.longWork}`,{waitUntil:'networkidle'});
const compareStart=Date.now();await restored.getByRole('button',{name:'比较'}).first().click();await restored.locator('.compare-layout').waitFor();performance.compare_20000_ms=Date.now()-compareStart;
await restored.screenshot({path:path.join(root,'long-text-compare-1024.png'),fullPage:false});
await restored.setViewportSize({width:480,height:800});
await restored.screenshot({path:path.join(root,'fresh-profile-restored-offline-480.png'),fullPage:true});
await clean.close();
const report={chrome:'system Google Chrome',profile:'isolated temporary Chrome profiles',authCheckpoint,indexedDbSuite,before,backup:{path:'reports/saas-browser-local/fresh-profile-complete-backup.json',bytes:(await stat(backupPath)).size,via_browser_download:true},imported:{...imported,via_browser_file_chooser:true},recovered:{versions:recovered.versions,current_matches:recovered.current===fixture.versionId,draft_recovered:recovered.draft.includes('未提交草稿'),instruction_recovered:recovered.instruction==='从第二天续写'},offline:{draft_persisted:offline.draft.includes('断网后继续编辑'),versions_unchanged:offline.versions===1},performance,pass:authCheckpoint.workPersisted&&authCheckpoint.draftPersisted&&indexedDbSuite.failed===0&&before===0&&imported.imported===1&&recovered.current===fixture.versionId&&recovered.draft.includes('未提交草稿')&&offline.draft.includes('断网后继续编辑')};
await writeFile(path.join(root,'fresh-profile-backup-restore.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
assert.equal(report.pass,true,'浏览器备份恢复、离线编辑或 IndexedDB 合成验收失败');
