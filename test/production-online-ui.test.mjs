import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {createWebFunctionServer} from '../experiments/tencent-web-function/server.mjs';
const chrome=[process.env.CHROME_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].filter(Boolean).find(existsSync);
const publicDirectory=process.env.DRAMAGO_TEST_WEB_PACKAGE?path.join(process.env.DRAMAGO_TEST_WEB_PACKAGE,'public'):path.resolve('experiments/tencent-gate-d-preview/dist');
function setupMock() {
  const w=window,video=new Map();
  const get=()=>JSON.parse(sessionStorage.koFixtures||'{"accountMode":"zero","calls":[],"job":null}'),put=s=>sessionStorage.koFixtures=JSON.stringify(s);
  const model='kling-video-v3_0_omni',sample={id:'sample-file',kind:'clip',shotId:'H01',filename:'验收样片.mp4',contentType:'video/mp4'};
  w.DramaGoCloudAdapter={
    http:async path=>{if(path==='/auth/session')return {authenticated:true,subject_hash:'b'.repeat(64)};throw Error('unexpected route');},
    production:async(action,body)=>{
      const f=get();f.calls.push(action);put(f);
      if(action==='account'){
        if(f.accountMode==='error')throw Object.assign(Error('Unavailable'),{code:'KLING_BALANCE_UNAVAILABLE'});
        const withoutAudioSwitch=[['kling-video-v4_0',[5,15,30]],['kling-video-v4_0_flash',[5,15,20]],
          ['kling-video-v3_0_turbo',[5,15]],['kling-video-o1',[5,10]]].map(([model,durations])=>({model,arguments:[
            {name:'duration',allowedValues:durations},{name:'aspect_ratio',allowedValues:['9:16']},{name:'resolution',allowedValues:['720p']},
          ]}));
        return {mode:'web_oauth',canConnect:true,connected:f.accountMode!=='disconnected',balance:f.accountMode==='zero'?0:f.accountMode==='disconnected'?null:1000,
          generationEnabled:true,models:[model,...withoutAudioSwitch.map(item=>item.model)],referenceModels:[model],modelOptions:[{model,arguments:[
            {name:'duration',allowedValues:[5,6,10]},{name:'aspect_ratio',allowedValues:['9:16']},
            {name:'resolution',allowedValues:['720p','1080p']},{name:'enable_audio',allowedValues:[true,false]}]},...withoutAudioSwitch],checkedAt:'2026-12-02T05:00:00Z'};
      }
      if(action==='list')return {projects:f.job?[f.job]:[]};
      if(action==='get')return {project:f.job};
      if(action==='reference'){if(body.mime!=='image/png'||!body.data||body.data.startsWith('data:'))throw Error('unexpected picture');return {id:'private-reference',name:body.name};}
      if(action==='create'){f.job={id:'job-verified',title:body.title,source:body.source,shots:body.shots.map(s=>({...s,status:'idle'})),productionNotes:body.productionNotes,
        referenceIds:body.referenceIds,references:body.referenceIds.map(id=>({id,name:'面馆.png'})),assets:[],sample:{shotId:body.sampleShotId,status:'idle'},status:'draft',creditsAuthorized:0,creditsConsumed:0};put(f);return {project:f.job};}
      if(action==='quote'){return {quote:{known:true,credits:body.kind==='episode'&&f.job.shots.length===1?0:45}};}
      if(['sample','episode','redo'].includes(action)){
        const reuseSample=action==='episode'&&f.job.shots.length===1;
        if(body.approved!==true||body.maxCredits!==(reuseSample?0:45)||(!reuseSample&&body.projectBudget!==200))throw Error('missing cost approval');
        if(action==='sample'){f.job.status='sample_review';f.job.assets=[sample];f.job.sample.status='succeeded';f.job.sample.assetId=sample.id;f.job.shots[0].status='succeeded';}
        else if(action==='episode'){f.job.status='complete';f.job.episodeApproved=true;f.job.shots.forEach(s=>s.status='succeeded');f.job.assets.push({id:'episode-file',kind:'episode',filename:'成片.mp4',contentType:'video/mp4'},{id:'pack-file',kind:'pack',filename:'物料包.zip',contentType:'application/zip'});}
        f.job.creditsAuthorized+=body.maxCredits;put(f);return {project:f.job};
      }
      if(action==='download'){
        if(body.assetId==='pack-file')return new Blob(['offline fixture'],{type:'application/zip'});
        if(!video.size){
          video.set('file',new Blob([Uint8Array.from(await w.readProductionTestWebm())],{type:'video/webm'}));
        }return video.get('file');
      }throw Error('unexpected action: '+action);
    }
  };
}
async function verify(t,viewport){
  const server=createWebFunctionServer({env:{DRAMAGO_PUBLIC_ORIGIN:'https://dramago.cc'},publicDirectory,handler:{handle:async()=>Response.json({error:'UNEXPECTED_REQUEST'},{status:400})}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port,browser=await chromium.launch({executablePath:chrome,headless:true});
  t.after(async()=>{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
  const context=await browser.newContext({viewport,locale:'zh-CN'}),external=[];
  await context.exposeFunction('readProductionTestWebm',async()=>Array.from(await readFile(new URL('./fixtures/kling-playback.webm',import.meta.url))));
  await context.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin!==origin&&u.protocol!=='blob:'){external.push(u.origin);return route.abort();}
    if(u.pathname==='/tencent-cloudbase-adapter.js')return route.fulfill({contentType:'text/javascript',body:`(${setupMock.toString()})();`});
    return route.continue();
  });
  const page=await context.newPage();page.setDefaultTimeout(8000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const accountMode=async mode=>{
    await page.evaluate(mode=>{const f=JSON.parse(sessionStorage.koFixtures);f.accountMode=mode;sessionStorage.koFixtures=JSON.stringify(f);},mode);
    await page.locator('[data-ko="refresh"]').click();
  };
  const calls=()=>page.evaluate(()=>JSON.parse(sessionStorage.koFixtures).calls);
  await page.goto(origin);await page.getByRole('button',{name:'查看我的可灵余额'}).click();
  await page.waitForFunction(()=>document.querySelector('[data-private-balance]')?.textContent.includes('0 灵感值'));
  await page.getByRole('dialog').getByRole('button',{name:'关闭弹窗'}).click();
  await page.getByRole('button',{name:'导入剧本做短剧'}).click();
  await page.locator('#productionText').fill('母亲：你回来啦。\n女儿：妈，我回家了。');
  await page.getByRole('button',{name:'保存原稿并整理分镜'}).click();
  await page.getByRole('button',{name:'确认分镜',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#koBalance strong')?.textContent==='0 灵感值');
  assert.match(await page.locator('#koCosts').innerText(),/45 灵感值/);
  assert.match(await page.locator('#koCosts').innerText(),/90 灵感值/);
  assert.match(await page.locator('#koCosts').innerText(),/9:16 竖屏，每镜一条.*标准 SDR.*价格核对日期 \d{4}-\d{2}-\d{2}/u);
  assert.match(await page.locator('#koBalance').innerText(),/最近查询/u);
  assert.equal(await page.locator('#koCosts tr').filter({hasText:'可灵 2.5 Turbo'}).getByRole('link').count(),0);
  assert.equal(await page.locator('[data-ko="sample"]').isDisabled(),true);
  assert.doesNotMatch(await page.locator('#koCosts').innerText(),/¥/);
  await page.getByText('估算说明与人民币换算',{exact:true}).click();await page.locator('#koPurchasePrice').fill('12');
  assert.match(await page.locator('#koCosts').innerText(),/¥5\.40/);await page.locator('#koPurchasePrice').fill('');
  await page.getByText('逐镜调整时长',{exact:true}).click();await page.locator('[data-ko-duration="1"]').fill('6');
  await page.locator('#koSampleIndex').selectOption('1');assert.match(await page.locator('#koCosts').innerText(),/54 灵感值/);
  assert.match(await page.locator('#koCosts').innerText(),/99 灵感值/);await page.locator('[data-ko-duration="1"]').fill('');await page.locator('#koSampleIndex').selectOption('0');
  await accountMode('disconnected');await page.locator('[data-ko="connect"]:visible').waitFor();assert.doesNotMatch(await page.locator('#koBalance').innerText(),/0 灵感值/);
  await accountMode('error');await page.waitForFunction(()=>document.querySelector('#koAccountStatus').textContent==='读取失败');
  await accountMode('funded');await page.waitForFunction(()=>document.querySelector('#koAccountStatus').textContent==='已连接');
  assert.equal(await page.locator('#koModel option[value="kling-video-v3_0"]').evaluate(option=>option.disabled),true);
  await page.locator('#koBudget').fill('800');
  for(const [model,seconds,sampleCost] of [['kling-video-v4_0',30,300],['kling-video-v4_0_flash',20,120],['kling-video-v3_0_turbo',15,120]]){
    await page.locator('#koModel').selectOption(model);
    assert.equal(await page.locator('#koDuration').getAttribute('max'),String(seconds));
    assert.equal(await page.locator('[data-ko-duration="1"]').getAttribute('max'),String(seconds));
    assert.equal(await page.locator('#koAudio').inputValue(),'yes');
    assert.equal(await page.locator('#koAudio option[value="no"]').evaluate(o=>o.disabled),true);
    await page.locator('#koDuration').fill(String(seconds));
    assert.match(await page.locator('#koCosts .ko-totals').innerText(),new RegExp(sampleCost+' 灵感值'));
    assert.equal(await page.locator('[data-ko="sample"]').isEnabled(),true);
    await page.locator('#koDuration').fill(String(seconds+1));
    assert.equal(await page.locator('[data-ko="sample"]').isDisabled(),true);
  }
  await page.locator('#koModel').selectOption('kling-video-o1');await page.locator('#koDuration').fill('5');
  assert.equal(await page.locator('#koAudio').inputValue(),'no');assert.equal(await page.locator('#koAudio option[value="yes"]').evaluate(o=>o.disabled),true);
  assert.equal(await page.locator('[data-ko="sample"]').isEnabled(),true);
  await page.locator('#koModel').selectOption('kling-video-v3_0_omni');
  await page.locator('#koDuration').fill('7');assert.match(await page.locator('#koJobs').innerText(),/不支持/);await page.locator('#koDuration').fill('5');
  await page.locator('#koResolution').selectOption('1080p');await page.locator('#koAudio').selectOption('no');
  assert.match(await page.locator('#koCosts').innerText(),/40 灵感值/);
  await page.locator('#koResolution').selectOption('720p');await page.locator('#koAudio').selectOption('yes');await page.locator('#koBudget').fill('30');
  assert.equal(await page.locator('[data-ko="sample"]').isDisabled(),true);
  await page.locator('#koBudget').fill('200');
  if(viewport.width<600){
    await page.getByText('人物与场景参考（可选）',{exact:true}).click();await page.locator('#koNotes').fill('母女都穿深色外套。');
    await page.locator('#koReferences').setInputFiles({name:'面馆.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcksAAAAASUVORK5CYII=','base64')});
    assert.equal((await calls()).includes('reference'),false);
    await page.getByRole('button',{name:'保存参考并创建制作项目'}).click();
    await page.waitForFunction(()=>JSON.parse(sessionStorage.koFixtures).job?.referenceIds?.[0]==='private-reference');
    assert.equal((await calls()).includes('sample'),false);
  }
  await page.locator('[data-ko="sample"]').click();
  await page.locator('[data-ko="commit"]').waitFor();assert.equal((await calls()).includes('sample'),false);
  await page.locator('[data-ko="cancel"]').click();await page.locator('[data-ko="sample"]').click();await page.locator('[data-ko="commit"]').click();
  const review=page.getByRole('button',{name:'审看在线样片'});await review.waitFor();
  assert.equal(await page.locator('[data-ko="episode"]').isDisabled(),true);
  await review.click();await page.locator('#koPlayback video').evaluate(v=>{v.muted=true;return v.play();});
  await page.locator('[data-ko="episode"]').click();assert.equal((await calls()).includes('episode'),false);
  await page.locator('[data-ko="commit"]').click();await page.getByText('整集已完成',{exact:true}).waitFor();
  const withSettlement=viewport.width<600;
  if(withSettlement){
    await page.evaluate(()=>{const f=JSON.parse(sessionStorage.koFixtures);f.job.creditsAuthorized=240;f.job.creditsCommitted=0;f.job.creditsConsumed=0;sessionStorage.koFixtures=JSON.stringify(f);});
  }
  await page.reload();await page.getByText('整集已完成',{exact:true}).waitFor();assert.match(page.url(),/production_job=job-verified/);
  if(withSettlement){
    const totals=await page.locator('#koJobs').innerText();
    assert.match(totals,/累计已授权 240 灵感值/);
    assert.match(totals,/可灵报告实际用量 0 灵感值/);
    assert.match(totals,/当前占用预算（已结算与待结算合计） 0 灵感值/);
  }else{
    assert.match(await page.locator('#koJobs').innerText(),/按历史用量估算预算占用 90 灵感值/);
    await page.locator('#koBudget').fill('100');await page.locator('[data-ko="redo"][data-shot="H02"]').click();
    await page.waitForFunction(()=>document.querySelector('#koMessage').textContent.includes('超出项目预算'));
    assert.equal(await page.locator('[data-ko="commit"]').count(),0);
  }
  if(viewport.width<600)assert.equal(await page.locator('#koNotes').inputValue(),'母女都穿深色外套。');
  await page.locator('#koBudget').fill('200');await page.locator('[data-ko="redo"][data-shot="H02"]').click();await page.locator('[data-ko="commit"]').click();
  await page.waitForFunction(()=>JSON.parse(sessionStorage.koFixtures).calls.includes('redo'));
  const download=page.waitForEvent('download');await page.locator('[data-ko="download"][data-asset="pack-file"]').click();assert.equal((await download).suggestedFilename(),'物料包.zip');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
  assert.equal((await calls()).filter(a=>a==='sample').length,1);
  if(withSettlement){
    await page.goto(origin);await page.getByRole('button',{name:'导入剧本做短剧'}).click();
    await page.locator('#productionText').fill('母亲：回来就好。');
    await page.getByRole('button',{name:'保存原稿并整理分镜'}).click();await page.getByRole('button',{name:'确认分镜',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#koAccountStatus')?.textContent==='已连接');
    await page.locator('#koBudget').fill('200');await page.locator('[data-ko="sample"]').click();await page.locator('[data-ko="commit"]').click();
    await page.getByRole('button',{name:'审看在线样片'}).click();await page.locator('#koPlayback video').evaluate(v=>{v.muted=true;return v.play();});
    await accountMode('zero');await page.waitForFunction(()=>document.querySelector('#koBalance strong')?.textContent==='0 灵感值');
    await page.locator('#koBudget').fill('');await page.locator('[data-ko="episode"]').click();
    await page.getByRole('button',{name:'确认免费合成'}).click();await page.getByText('整集已完成',{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>JSON.parse(sessionStorage.koFixtures).job.creditsAuthorized),45);
    const finished=page.waitForEvent('download');await page.locator('[data-ko="download"][data-asset="episode-file"]').click();assert.equal((await finished).suggestedFilename(),'成片.mp4');
  }
}
for(const viewport of [{width:390,height:844},{width:1280,height:850}]){
  test('Kling balance, cost consent and resumable production UI at '+viewport.width+'px',{skip:!chrome||!existsSync(path.join(publicDirectory,'browser-local','production-ui.js')),timeout:60000},t=>verify(t,viewport));
}
