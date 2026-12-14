import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {chromium} from 'playwright-core';

const root=fileURLToPath(new URL('../',import.meta.url));
const chrome=process.env.CHROME_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(existsSync);

test('V1.4 local workflows preserve data, separate memory, and require explicit Planner selection',{skip:!chrome},async t=>{
  const server=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,'http://localhost');
      if(url.pathname==='/harness.mjs'){
        res.setHeader('content-type','text/javascript');
        res.end(`import {createService} from '/browser-local/service.mjs';
          window.authorizedStages=[];window.providerCalls=0;
          window.DramaGoBrowser=createService({confirm:async(_models,options)=>{window.authorizedStages.push(options.stages);return{authorization_id:'synthetic_no_external_call'};},call:async body=>{window.providerCalls++;
            if(window.providerMode==='wait_for_account_switch'){
              if(body.role==='writer')return{content:JSON.stringify({title:'账号甲秘密候选',output_kind:'full',content:'账号甲秘密候选正文。'.repeat(50)})};
              if(body.role==='validator')return new Promise((_resolve,reject)=>{window.releaseValidation=()=>reject(Object.assign(new Error('合成审核停止'),{code:'SYNTHETIC_STOP'}));});
            }
            throw Object.assign(new Error('合成测试停止'),{code:'SYNTHETIC_STOP'});}});
          await import('/web/app.js');`);return;
      }
      const rel=url.pathname==='/'?'web/index.html':url.pathname==='/workbench.css'?'web/styles.css':url.pathname.slice(1);
      const target=path.resolve(root,rel);
      if(!target.startsWith(root)){res.writeHead(403);res.end();return;}
      let data=await readFile(target);
      if(rel==='web/index.html')data=Buffer.from(data.toString().replace('src="/workbench.js"','src="/harness.mjs"'));
      res.setHeader('content-type',rel.endsWith('.css')?'text/css':rel.endsWith('.webp')?'image/webp':/\.(?:js|mjs)$/u.test(rel)?'text/javascript':'text/html');res.end(data);
    }catch{res.writeHead(404);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({executablePath:chrome,headless:true});
  t.after(async()=>{await browser.close();await new Promise(resolve=>server.close(resolve));});
  const page=await browser.newPage({viewport:{width:1366,height:900}});
  page.setDefaultTimeout(6000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForSelector('#ideaInput');

  await t.test('existing four-operation, candidate, revalidation and backup browser contracts remain intact',async()=>{
    const isolated=await browser.newPage();
    try{
      await isolated.goto(`http://127.0.0.1:${server.address().port}/`);
      const suite=await isolated.evaluate(async()=>(await import('/browser-local/qa-browser.mjs')).run());
      assert.equal(suite.failed,0,JSON.stringify(suite.results.filter(x=>x.status==='FAIL')));
      assert.ok(suite.passed>=25);
    }finally{await isolated.close();}
  });

  await t.test('overview uses only current adopted evidence and retains causal and thread status',async()=>{
    const result=await page.evaluate(async()=>{
      const s=await import('/browser-local/store.mjs'),d=await import('/browser-local/domain.mjs'),core=await import('/worker/core.mjs');
      const w=await s.newWork('版本绑定概览');
      const content='暴雨导致封路，林舟留在车站。旧钥匙是线索。秘密已经彻底解决。';
      const v=(await d.saveVersion(w.id,{title:w.title,content,source_version_id:null})).version;
      const evidence=quote=>[{quote,start:content.indexOf(quote),end:content.indexOf(quote)+quote.length}];
      const common={truth_status:'objective',certainty:'confirmed'};
      const memory=core.normalizeStoryMemory({events:[{...common,event:'林舟留在车站',causes:['暴雨导致封路'],results:['林舟留在车站'],evidence:evidence('暴雨导致封路，林舟留在车站'),sequence:1}],open_threads:[{...common,id:'clue',thread:'旧钥匙是线索',status:'open',evidence:evidence('旧钥匙是线索')},{...common,id:'resolved',thread:'秘密已经彻底解决',status:'resolved',evidence:evidence('秘密已经彻底解决')}]},{content,versionId:v.id});
      await s.changeWork(w.id,x=>{x.memories[v.id]={content_hash:v.content_hash,memory};x.story_plan={foreshadowing:['计划中的新秘密']};x.memories.future={content_hash:'future',memory:{events:[{event:'未来候选污染'}]}};return x;});
      return window.DramaGoBrowser.request('/api/works/'+w.id+'/overview');
    });
    assert.equal(result.formal_story.mainline.length,1);
    assert.match(result.formal_story.mainline[0].event,/起因：暴雨导致封路/u);
    assert.equal(result.formal_story.foreshadowing.length,2);
    assert.equal(result.formal_story.foreshadowing.find(x=>x.id==='resolved').status,'resolved');
    assert.deepEqual(result.formal_story.unresolved_conflicts.map(x=>x.id),['clue']);
    assert.equal(result.formal_story.version_id,result.work.current_version_id);
    assert.equal(result.formal_story.timeline.some(x=>x.event.includes('未来候选')),false);
    assert.equal(result.formal_story.foreshadowing.some(x=>x.thread.includes('计划中')),false);
    assert.equal(result.memory_history.some(x=>x.version_id==='future'),false);
  });

  await t.test('recycle is revision checked, blocks normal access, and restores every retained record',async()=>{
    const result=await page.evaluate(async()=>{
      const s=await import('/browser-local/store.mjs'),d=await import('/browser-local/domain.mjs');
      const w=await s.newWork('完整回收样本');
      await d.saveVersion(w.id,{title:w.title,content:'第一稿。',source_version_id:null});
      const saved=await s.readWork(w.id);
      await s.changeWork(w.id,x=>{x.edit_draft={body:'未提交草稿',store_revision:2};x.annotations=[{id:'note',note:'作者注释'}];x.validation_runs=[{id:'review'}];x.adoption_history=[{id:'adopt'}];return x;});
      const before=await s.readWork(w.id),client=window.DramaGoBrowser;
      const post=(action,revision)=>client.request('/api/works/'+w.id+'/'+action,{method:'POST',body:JSON.stringify({expected_revision:revision})});
      const rejects=async fn=>{try{await fn();return null;}catch(e){return e.code;}};
      const stale=await rejects(()=>post('trash',saved.revision));
      await post('trash',before.revision);
      const trashed=await s.readWork(w.id),listed=await client.request('/api/local/works'),bin=await client.request('/api/local/recycle-bin');
      const access=await rejects(()=>client.request('/api/bootstrap?work_id='+w.id));
      const write=await rejects(()=>d.saveVersion(w.id,{title:w.title,content:'不应覆盖',source_version_id:before.current_version_id}));
      const wrongMethod=await rejects(()=>client.request('/api/works/'+w.id+'/restore'));
      await post('restore',trashed.revision);
      const restored=await s.readWork(w.id);
      return{before,trashed,restored,stale,access,write,wrongMethod,activeIds:listed.works.map(x=>x.id),binIds:bin.works.map(x=>x.id)};
    });
    assert.equal(result.stale,'SOURCE_VERSION_CONFLICT');
    assert.equal(result.access,'WORK_IN_RECYCLE_BIN');assert.equal(result.write,'WORK_IN_RECYCLE_BIN');
    assert.equal(result.wrongMethod,'METHOD_NOT_ALLOWED');
    assert.ok(result.trashed.deleted_at);assert.equal(result.restored.deleted_at,null);
    assert.equal(result.activeIds.includes(result.before.id),false);assert.ok(result.binIds.includes(result.before.id));
    for(const key of ['versions','memories','tasks','validation_runs','annotations','adoption_history','edit_draft','current_version_id'])assert.deepEqual(result.restored[key],result.before[key],key);
    assert.equal(result.restored.revision,result.before.revision+2);
    assert.deepEqual(result.restored.recycle_history.map(x=>x.action),['trash','restore']);
  });

  await t.test('Planner control is unchecked, only explicit CREATE adds the authorized stage',async()=>{
    await page.reload();await page.waitForSelector('#ideaInput');
    const planner=page.locator('#useContentPlanner');
    const creativeOptions=page.locator('.idea-model-row summary');
    assert.equal(await planner.isVisible(),false);
    await creativeOptions.click();
    assert.equal(await planner.isChecked(),false);
    await page.locator('#ideaInput').fill('合成剧情，先规划再创作');await planner.check();
    await page.getByRole('button',{name:'生成候选稿',exact:false}).click();
    await page.waitForFunction(()=>window.authorizedStages.length===1);
    assert.equal(await page.evaluate(()=>window.authorizedStages[0][0]),'planner');
    await page.waitForFunction(()=>window.providerCalls===1);
    await page.reload();await planner.waitFor({state:'attached'});
    assert.equal(await planner.isChecked(),false,'Planner consent must not be silently carried into another submission');
  });

  await t.test('recycle controls work on desktop and narrow mobile layouts without hiding history',async()=>{
    const id=await page.evaluate(async()=>{
      const s=await import('/browser-local/store.mjs'),d=await import('/browser-local/domain.mjs');
      const w=await s.newWork('界面回收验收');await d.saveVersion(w.id,{title:w.title,content:'应当完整保留的正式正文。',source_version_id:null});return w.id;
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/?work_id=${id}`);
    await page.waitForSelector('#bodyEditor');
    await page.locator('[data-action="open-work-switcher"]').first().click();
    await page.locator(`[data-action="request-trash-work"][data-recycle-work-id="${id}"]`).click();
    await page.locator('[data-action="confirm-trash-work"]').click();
    await page.waitForFunction(id=>!document.querySelector(`[data-work-id="${id}"]`),id);
    await page.locator('[data-action="close-overlay"]').first().click();
    await page.setViewportSize({width:390,height:844});
    await page.locator('[data-action="open-work-switcher"]').first().click();
    await page.locator('#sideSheet [data-action="open-recycle-bin"]').click();
    const restore=page.locator(`[data-action="restore-work"][data-recycle-work-id="${id}"]`);
    await restore.waitFor({state:'visible'});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await restore.click();
    await page.waitForFunction(id=>!document.querySelector(`[data-action="restore-work"][data-recycle-work-id="${id}"]`),id);
    await page.locator('[data-action="close-overlay"]').first().click();
    await page.locator('[data-action="open-work-switcher"]').first().click();
    await page.locator(`[data-work-id="${id}"]`).click();
    assert.equal(await page.locator('#bodyEditor').inputValue(),'应当完整保留的正式正文。');
    await page.setViewportSize({width:1366,height:900});
  });

  await t.test('switching account during consent cannot create a task in the next account',async()=>{
    const result=await page.evaluate(async()=>{
      const s=await import('/browser-local/store.mjs'),{createService}=await import('/browser-local/service.mjs');
      await s.bindAccountStorage({subject:'scope-a',issuer:'synthetic-local'});
      const w=await s.newWork('账号甲作品');
      const client=createService({confirm:async()=>{await s.bindAccountStorage({subject:'scope-b',issuer:'synthetic-local'});return{authorization_id:'synthetic_auth'};}});
      let code;
      try{await client.request('/api/generate',{method:'POST',body:JSON.stringify({work_id:w.id,brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'不能跨账号保存'},model_selection:{writer_provider_id:'deepseek',writer_model_id:'deepseek-v4-pro',validator_provider_id:'deepseek',validator_model_id:'deepseek-flash'}})});}catch(e){code=e.code;}
      const next=await s.listWorks();await s.bindAccountStorage({subject:'scope-a',issuer:'synthetic-local'});
      return{code,nextCount:next.length,oldTasks:(await s.readWork(w.id)).tasks.length};
    });
    assert.equal(result.code,'STORAGE_SCOPE_CHANGED');assert.equal(result.nextCount,0);assert.equal(result.oldTasks,0);
  });

  await t.test('custom models require configured exact roles before consent and never persist the endpoint in a task',async()=>{
    const result=await page.evaluate(async()=>{
      const {createService}=await import('/browser-local/service.mjs'),s=await import('/browser-local/store.mjs'),d=await import('/browser-local/domain.mjs');
      let confirmations=0;
      const client=createService({confirm:async()=>{confirmations++;return{authorization_id:'synthetic_custom_authorization'};}});
      const config={endpoint:'https://models.example.test/v1/chat/completions',writer_model_id:'sample/writer-v1',validator_model_id:'sample/reviewer-v1'};
      const selection={writer_provider_id:'custom',writer_model_id:config.writer_model_id,validator_provider_id:'custom',validator_model_id:config.validator_model_id};
      const body={brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'合成自定义接口测试'},model_selection:selection};
      const run=value=>client.request('/api/generate',{method:'POST',body:JSON.stringify(value)});
      const rejects=async fn=>{try{await fn();return null;}catch(error){return error.code;}};
      const disabled=await rejects(()=>run(body));
      client.configureCustomProvider(config);
      const mismatch=await rejects(()=>run({...body,model_selection:{...selection,validator_model_id:'other/model'}}));
      const work=await s.newWork('禁止直接放行自定义模型');
      const direct=await rejects(()=>d.createTask(work.id,body,{writer:{provider:'custom',model:config.writer_model_id},validator:{provider:'custom',model:config.validator_model_id}}));
      const before=confirmations;
      const created=await run(body),stored=await s.readWork(created.work_id),runtime=await client.request('/api/local/status');
      const runtimeCustom=structuredClone(runtime.provider.providers.find(x=>x.provider_id==='custom'));
      client.configureCustomProvider(null);
      const cleared=await client.request('/api/local/status');
      return{disabled,mismatch,direct,before,confirmations,task:created.task,stored,runtimeCustom,clearedCustom:cleared.provider.providers.some(x=>x.provider_id==='custom')};
    });
    assert.equal(result.disabled,'CUSTOM_PROVIDER_DISABLED');assert.equal(result.mismatch,'MODEL_NOT_ALLOWED');
    assert.equal(result.direct,'CUSTOM_PROVIDER_DISABLED');assert.equal(result.before,0);assert.equal(result.confirmations,1);
    assert.equal(result.task.writer_model_id,'sample/writer-v1');assert.equal(result.task.planner_model_id,'sample/reviewer-v1');
    assert.equal(JSON.stringify(result.stored).includes('models.example.test'),false);
    assert.equal(result.runtimeCustom.provider_name,'自定义 OpenAI 兼容接口');assert.equal(result.clearedCustom,false);
  });

  await t.test('an old pending validation cannot reintroduce the previous account candidate',async()=>{
    await page.evaluate(async()=>{
      const s=await import('/browser-local/store.mjs');await s.bindAccountStorage({subject:'ui-account-a',issuer:'synthetic-local'});
      window.dispatchEvent(new CustomEvent('dramago:account-storage-changed',{detail:{authenticated:true,subject_hash:'ui-account-a'}}));
      window.providerMode='wait_for_account_switch';
      const original=window.DramaGoBrowser.request;
      window.DramaGoBrowser.request=async(...args)=>{try{return await original(...args);}finally{if(args[0].endsWith('/validate'))window.validationRequestEnded=true;}};
    });
    await page.waitForSelector('#ideaInput');await page.locator('#ideaInput').fill('甲的私密故事');
    await page.getByRole('button',{name:'生成候选稿',exact:false}).click();
    await page.waitForFunction(()=>typeof window.releaseValidation==='function');
    await page.evaluate(async()=>{
      const s=await import('/browser-local/store.mjs');await s.bindAccountStorage({subject:'ui-account-b',issuer:'synthetic-local'});
      window.dispatchEvent(new CustomEvent('dramago:account-storage-changed',{detail:{authenticated:true,subject_hash:'ui-account-b'}}));
      window.releaseValidation();
    });
    await page.waitForFunction(()=>window.validationRequestEnded===true);
    await page.waitForSelector('#ideaInput');
    assert.equal((await page.locator('body').innerText()).includes('账号甲秘密'),false);
    assert.equal(await page.locator('#ideaInput').inputValue(),'');
    assert.equal(await page.evaluate(async()=>(await(await import('/browser-local/store.mjs')).listWorks()).length),0);
  });

  await t.test('logout immediately removes visible private content and old metadata',async()=>{
    await page.evaluate(()=>{
      document.querySelector('#composerInput')?.remove();
      document.querySelector('#viewRoot').insertAdjacentHTML('beforeend','<textarea id="bodyEditor">账号甲秘密正文</textarea>');
      localStorage.setItem('dramago-workbench-recent-works-v2',JSON.stringify([{title:'账号甲秘密标题'}]));
      window.dispatchEvent(new CustomEvent('dramago:account-storage-changed',{detail:{authenticated:false,subject_hash:null}}));
    });
    await page.waitForFunction(()=>!document.body.textContent.includes('账号甲秘密')&&!document.querySelector('#bodyEditor'));
    assert.equal(await page.evaluate(()=>localStorage.getItem('dramago-workbench-recent-works-v2')),null);
    assert.equal(new URL(page.url()).searchParams.has('work_id'),false);
    assert.match(await page.locator('#viewRoot').innerText(),/账号独立/u);
  });
});
