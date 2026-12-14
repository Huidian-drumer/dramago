import {chromium} from 'playwright-core';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const previewUrl=process.env.DRAMAGO_PREVIEW_ACCESS_URL;
if(!previewUrl)throw new Error('DRAMAGO_PREVIEW_ACCESS_URL is required.');
const backupPath=path.resolve(process.env.DRAMAGO_BACKUP_PATH||'reports/tencent-gate-d/final-preview-complete-backup.json');
const reportDir=path.resolve('reports/tencent-gate-d/closure');
await mkdir(reportDir,{recursive:true});
const chrome=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(existsSync);
if(!chrome)throw new Error('System Google Chrome not found.');
const profile=await mkdtemp(path.join(os.tmpdir(),'dramago-gate-d-import-'));
const context=await chromium.launchPersistentContext(profile,{executablePath:chrome,headless:true,viewport:{width:1366,height:900},locale:'zh-CN'});
const page=context.pages()[0]||await context.newPage();
page.setDefaultTimeout(15000);
console.log(JSON.stringify({step:'navigate',host:new URL(previewUrl).host}));
await page.goto(previewUrl,{waitUntil:'networkidle'});
console.log(JSON.stringify({step:'opened_preview',title:await page.title()}));
const before=await page.evaluate(async()=>(await import('/browser-local/store.js')).listWorks().then(items=>items.length));
await page.getByRole('button',{name:'作品设置'}).click();
console.log(JSON.stringify({step:'settings_opened',before_work_count:before}));
const chooserPromise=page.waitForEvent('filechooser');
await page.getByRole('button',{name:'导入完整备份'}).click();
const chooser=await chooserPromise;
await chooser.setFiles(backupPath);
await page.waitForFunction(()=>document.body.innerText.includes('导入成功：已恢复'));
console.log(JSON.stringify({step:'import_complete'}));
const successText=await page.locator('text=导入成功：已恢复').first().textContent().catch(()=>null);
const expected=JSON.parse(await readFile(backupPath,'utf8')).payload.works;
const structural=await page.evaluate(async()=>{
  const store=await import('/browser-local/store.js');
  const summaries=[];
  for(const item of await store.listWorks()){
    const work=await store.readWork(item.id);
    summaries.push({
      id:work.id,
      current_version_id:work.current_version_id,
      revision:work.revision,
      versions:work.versions.map(v=>({id:v.id,parent_version_id:v.parent_version_id,status:v.status,content_hash:v.content_hash,validation_status:v.validation_status})),
      candidates:work.versions.filter(v=>v.status==='candidate').map(v=>({id:v.id,content_hash:v.content_hash,validation_status:v.validation_status})),
      memory_version_ids:Object.keys(work.memories||{}).sort(),
      validation_run_count:work.validation_runs.length,
      task_count:work.tasks.length,
      adoption_history_count:work.adoption_history.length,
      draft_operations:Object.keys(work.drafts||{}).sort()
    });
  }
  return summaries.sort((a,b)=>a.id.localeCompare(b.id));
});
const expectedStructural=expected.map(work=>({
  id:work.id,
  current_version_id:work.current_version_id,
  revision:work.revision,
  versions:work.versions.map(v=>({id:v.id,parent_version_id:v.parent_version_id,status:v.status,content_hash:v.content_hash,validation_status:v.validation_status})),
  candidates:work.versions.filter(v=>v.status==='candidate').map(v=>({id:v.id,content_hash:v.content_hash,validation_status:v.validation_status})),
  memory_version_ids:Object.keys(work.memories||{}).sort(),
  validation_run_count:work.validation_runs.length,
  task_count:work.tasks.length,
  adoption_history_count:work.adoption_history.length,
  draft_operations:Object.keys(work.drafts||{}).sort()
})).sort((a,b)=>a.id.localeCompare(b.id));
const exactStructuralMatch=JSON.stringify(structural)===JSON.stringify(expectedStructural);
await page.screenshot({path:path.join(reportDir,'backup-import-success-1366.png'),fullPage:true});
await page.reload({waitUntil:'networkidle'});
const afterRefresh=await page.evaluate(async()=>{
  const store=await import('/browser-local/store.js');
  const works=await store.listWorks();
  return{work_count:works.length,current_version_ids:(await Promise.all(works.map(w=>store.readWork(w.id)))).map(w=>w.current_version_id).sort()};
});
const expectedCurrentIds=expected.map(w=>w.current_version_id).sort();
const refreshMatch=afterRefresh.work_count===expected.length&&JSON.stringify(afterRefresh.current_version_ids)===JSON.stringify(expectedCurrentIds);
await page.screenshot({path:path.join(reportDir,'backup-restored-after-refresh-1366.png'),fullPage:true});
await context.close();
const report={
  environment:'real EdgeOne Preview in isolated system Chrome profile',
  preview_host:new URL(previewUrl).host,
  profile_isolated:true,
  browser_file_chooser:true,
  before_work_count:before,
  explicit_success_message:Boolean(successText),
  imported_work_count:structural.length,
  expected_work_count:expected.length,
  structural_match:exactStructuralMatch,
  versions_by_work:structural.map(w=>({id:w.id,version_count:w.versions.length,candidate_count:w.candidates.length,memory_snapshot_count:w.memory_version_ids.length,validation_run_count:w.validation_run_count,task_count:w.task_count,adoption_history_count:w.adoption_history_count,current_version_id:w.current_version_id})),
  after_refresh:afterRefresh,
  refresh_match:refreshMatch,
  pass:before===0&&Boolean(successText)&&exactStructuralMatch&&refreshMatch
};
await writeFile(path.join(reportDir,'backup-restore-result.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
if(!report.pass)process.exitCode=1;
